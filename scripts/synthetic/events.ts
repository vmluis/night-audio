/**
 * Event synthesis.
 *
 * Each renderer fills exactly the ground-truth interval `[start, end)` (plus a
 * short, deliberately silent pre-roll for bangs so the transient has air
 * around it). Internal structure — number of cough bursts, snore period,
 * syllable rate, grain positions — is drawn from an event-local deterministic
 * stream, so the truth file only needs the interval and the kind.
 *
 * A note on levels: peaks are specified in dB above the profile's noise floor.
 * A bang is additionally clamped to the mandated absolute window of -10..-3
 * dBFS, because in a -70 dBFS quiet room a +35 dB bang would otherwise be a
 * whisper. For the louder profiles the relative rule dominates.
 *
 * `speech-like` is a PROXY, not speech. It is a harmonic glottal source with
 * vibrato/drift through moving formant resonators with syllable-rate AM. That
 * is enough to exercise VAD/classification paths and to look like speech on a
 * spectrogram; it carries no words and must never be used to validate a
 * speech *recogniser*.
 */

import type { EventType } from "../../src/types/audio";
import {
  Biquad,
  DcBlocker,
  OnePole,
  applyFades,
  clamp,
  dbToGain,
  normalizeToPeak,
  raisedCosine,
  sineLookup,
  TWO_PI,
} from "./dsp";
import { XorShift32, hashString, mixSeeds, seedRng } from "./rng";
import { profileFloorDb } from "./profiles";
import type { GroundTruthEvent, Scenario } from "./types";

/** Default peak level per kind, in dB above the background floor. */
export const KIND_RELATIVE_PEAK_DB: Record<string, number> = {
  bang: 35,
  cough: 30,
  snore: 26,
  "speech-like": 32,
  rustle: 38,
  click: 38,
  glitch: 18,
  "silence-gap": 0,
};

export interface RenderedEvent {
  /** Samples of this event. `pcm[0]` belongs to absolute frame `startFrame`. */
  pcm: Float32Array;
  /** Absolute frame of `pcm[0]` (may precede the truth start for bangs). */
  startFrame: number;
  /** Absolute frame just after the last sample. */
  endFrame: number;
  /** How many leading samples are the intentional pre-transient silence. */
  preRollFrames: number;
}

/** Stable per-event seed, independent of the order the events are rendered in. */
export function eventSeed(scenario: Scenario, index: number, kind: string): number {
  return mixSeeds(mixSeeds(scenario.seed, index + 1), hashString(kind));
}

/** Pre-transient silence length for a bang; image of the renderer's choice. */
export function bangPreRollSec(seed: number): number {
  const rng = seedRng(mixSeeds(seed, 0xba46));
  return 0.02 + rng() * 0.015;
}

/** Peak sample level (dBFS) that an event should hit. */
export function targetPeakDb(event: GroundTruthEvent, floorDb: number): number {
  const relative = event.levelDb ?? KIND_RELATIVE_PEAK_DB[event.kind] ?? 20;
  const target = floorDb + relative;
  if (event.kind === "bang") {
    // A bang is a real acoustic transient: always visible in the -10..-3 dBFS
    // window, even when the room is extremely quiet.
    return clamp(target, -10, -3);
  }
  // Never push anything else above -3 dBFS no matter how hot the floor is.
  return Math.min(target, -3);
}

function spanSamples(event: GroundTruthEvent, sampleRate: number): number {
  return Math.max(1, Math.round((event.end - event.start) * sampleRate));
}

/* -------------------------------------------------------------------------- */
/* bang: exponentially decaying broadband burst + low thump                    */
/* -------------------------------------------------------------------------- */

function renderBang(
  event: GroundTruthEvent,
  sampleRate: number,
  seed: number,
  peakAmp: number,
): RenderedEvent {
  const span = Math.max(event.end - event.start, 0.05);
  const preSec = bangPreRollSec(seed);
  const preRollFrames = Math.max(1, Math.round(preSec * sampleRate));
  const n = Math.max(1, Math.round(span * sampleRate));
  const pcm = new Float32Array(preRollFrames + n);

  const rnd = seedRng(mixSeeds(seed, 0x1));
  const noise = new XorShift32(mixSeeds(seed, 0x2));
  const burstLp = new OnePole();
  burstLp.setCutoff(5000 + rnd() * 7000, sampleRate); // broadband, mic-dependent top end
  const thumpLp = new OnePole();
  thumpLp.setCutoff(180, sampleRate);
  const dc = new Biquad();
  dc.setHighpass(30, 0.7, sampleRate);

  const thumpHz = 55 + rnd() * 80;
  const thumpGain = 0.5 + rnd() * 0.6;
  const tau = Math.max(span / 3.4, 0.02); // ~3.4 time constants across the event
  const attack = 0.0015 + rnd() * 0.002;
  let phase = rnd();

  for (let i = 0; i < n; i++) {
    const t = i / sampleRate;
    const env = Math.exp(-t / tau) * (t < attack ? t / attack : 1);
    const w = noise.next();
    const shaped = burstLp.process(w);
    const thump = thumpLp.process(w);
    phase += thumpHz / sampleRate;
    if (phase >= 1) phase -= 1;
    const body = sineLookup(phase) * Math.exp(-t / 0.09);
    pcm[preRollFrames + i] = dc.process(shaped * 0.85 + thump * 1.4 + body * thumpGain) * env;
  }
  normalizeToPeak(pcm, peakAmp);
  return { pcm, startFrame: 0, endFrame: 0, preRollFrames };
}

/* -------------------------------------------------------------------------- */
/* cough: 2-4 noise bursts through a formant-ish band-pass                     */
/* -------------------------------------------------------------------------- */

function renderCough(
  event: GroundTruthEvent,
  sampleRate: number,
  seed: number,
  peakAmp: number,
): RenderedEvent {
  const n = spanSamples(event, sampleRate);
  const pcm = new Float32Array(n);
  const rnd = seedRng(mixSeeds(seed, 0x3));
  const noise = new XorShift32(mixSeeds(seed, 0x4));

  const span = event.end - event.start;
  // Two bursts (three for long coughs). Keeping each burst >= ~250 ms matters:
  // the energy gate discards shorter runs as clicks, so a 4-burst 300 ms cough
  // would deliberately disappear.
  const burstCount = span >= 0.85 ? 3 : 2;
  const gapShare = 0.12;
  const usable = Math.max(0.08, span) * (1 - gapShare);
  const weights: number[] = [];
  let weightSum = 0;
  for (let b = 0; b < burstCount; b++) {
    const w = 0.7 + rnd() * 0.6;
    weights.push(w);
    weightSum += w;
  }

  const bp1 = new Biquad();
  bp1.setBandpass(450 + rnd() * 500, 1.8 + rnd() * 1.8, sampleRate);
  const bp2 = new Biquad();
  bp2.setBandpass(1100 + rnd() * 900, 2.5 + rnd() * 2, sampleRate);
  const lp = new OnePole();
  lp.setCutoff(2600, sampleRate);
  const dc = new Biquad();
  dc.setHighpass(60, 0.7, sampleRate);
  const bedBp1 = new Biquad();
  bedBp1.setBandpass(650 + rnd() * 250, 1.4, sampleRate);
  const bedBp2 = new Biquad();
  bedBp2.setBandpass(1700 + rnd() * 500, 2.0, sampleRate);

  // A quiet continuous breath bed under the bursts keeps 20 ms frames above the
  // gate's exit threshold between huffs, so the cough reads as one event.
  for (let i = 0; i < n; i++) {
    const w = noise.next();
    pcm[i] = 0.22 * (bedBp1.process(w) + 0.6 * bedBp2.process(w));
  }

  let cursor = 0;
  for (let b = 0; b < burstCount; b++) {
    const burstSec = (usable * weights[b]) / weightSum;
    const gapSec = b === burstCount - 1 ? 0 : (span * gapShare) / Math.max(1, burstCount - 1);
    const start = Math.round(cursor * sampleRate);
    const burstFrames = Math.max(1, Math.round(burstSec * sampleRate));
    const attack = Math.round((0.006 + rnd() * 0.012) * sampleRate);
    for (let i = 0; i < burstFrames; i++) {
      const idx = start + i;
      if (idx >= n) break;
      const u = i / burstFrames;
      // Fast rise, slower fall: the classic glottal "huff" shape.
      const env = i < attack ? i / attack : Math.pow(1 - u, 1.3);
      const w = noise.next();
      const x = bp1.process(w) + 0.6 * bp2.process(w) + 0.15 * lp.process(w);
      pcm[idx] += dc.process(x) * env;
    }
    cursor += burstSec + gapSec;
  }
  applyFades(pcm, sampleRate, 0.004, 0.004);
  normalizeToPeak(pcm, peakAmp);
  return { pcm, startFrame: 0, endFrame: 0, preRollFrames: 0 };
}

/* -------------------------------------------------------------------------- */
/* snore: periodic inhalation pulses, 60-200 Hz buzz with harmonics            */
/* -------------------------------------------------------------------------- */

function renderSnore(
  event: GroundTruthEvent,
  sampleRate: number,
  seed: number,
  peakAmp: number,
): RenderedEvent {
  const span = event.end - event.start;
  const n = Math.max(1, Math.round(span * sampleRate));
  const pcm = new Float32Array(n);
  const rnd = seedRng(mixSeeds(seed, 0x5));
  const noise = new XorShift32(mixSeeds(seed, 0x6));

  // Build bouts of 6-12 s. Gaps are kept at 0.4-0.58 s so that the analysis
  // merge window (700 ms by default) keeps the whole snore span as one region.
  const bouts: Array<{ start: number; end: number }> = [];
  let t = 0;
  while (t < span - 1) {
    const length = Math.min(6 + rnd() * 6, span - t);
    bouts.push({ start: t, end: t + length });
    t += length;
    if (t >= span - 1) break;
    t += 0.4 + rnd() * 0.18;
  }
  if (bouts.length === 0) bouts.push({ start: 0, end: span });
  const last = bouts[bouts.length - 1];
  if (span - last.end <= 1.2) last.end = span;

  const breathBp = new Biquad();
  breathBp.setBandpass(650, 1.1, sampleRate);
  const bodyLp = new Biquad();
  bodyLp.setLowpass(900 + rnd() * 500, 0.8, sampleRate);

  for (const bout of bouts) {
    const startFrame = Math.round(bout.start * sampleRate);
    const endFrame = Math.min(n, Math.round(bout.end * sampleRate));
    const f0Base = 65 + rnd() * 80;
    const period = 0.9 + rnd() * 1.6;
    const driftPhase = rnd();
    const pulsePhase = rnd();
    let phase = rnd();
    for (let i = startFrame; i < endFrame; i++) {
      const local = (i - startFrame) / sampleRate;
      const f0 = f0Base * (1 + 0.03 * sineLookup(driftPhase + local * 0.25));
      phase += f0 / sampleRate;
      if (phase >= 1) phase -= 1;

      // Buzzy glottal source: harmonics weighted 1/h^1.2 up to ~6*f0.
      let buzz = 0;
      for (let h = 1; h <= 6; h++) {
        buzz += sineLookup((phase * h) % 1) / Math.pow(h, 1.2);
      }

      // Inhalation pulse, 60% duty, smooth raised-sine shape.
      const u = (((local / period + pulsePhase) % 1) + 1) % 1;
      const pulse = u < 0.65 ? Math.sin((Math.PI * u) / 0.65) ** 2 : 0;

      const breath = breathBp.process(noise.next()) * pulse * 0.35;
      const wobble = 1 + 0.03 * sineLookup(driftPhase + local * 0.12);
      const body = (buzz * (0.3 + 0.7 * pulse) + breath) * wobble;
      pcm[i] = bodyLp.process(body);
    }
    // Soften the bout edges; the inter-bout gap stays well under 700 ms.
    applyFades(pcm, sampleRate, 0.012, 0.012, startFrame, endFrame);
  }

  normalizeToPeak(pcm, peakAmp);
  return { pcm, startFrame: 0, endFrame: 0, preRollFrames: 0 };
}

/* -------------------------------------------------------------------------- */
/* speech-like proxy: glottal saw -> 3 moving formants, syllable AM with pauses */
/* -------------------------------------------------------------------------- */

function renderSpeechLike(
  event: GroundTruthEvent,
  sampleRate: number,
  seed: number,
  peakAmp: number,
): RenderedEvent {
  const span = event.end - event.start;
  const n = Math.max(1, Math.round(span * sampleRate));
  const pcm = new Float32Array(n);
  const rnd = seedRng(mixSeeds(seed, 0x7));
  const noise = new XorShift32(mixSeeds(seed, 0x8));

  const f0Base = 100 + rnd() * 120;
  const vibratoHz = 4.5 + rnd() * 1.0;
  const driftHz = 0.2 + rnd() * 0.3;
  const syllableHz = 3 + rnd() * 3;
  const phaseV = rnd();
  const phaseD = rnd();
  const phaseS = rnd();

  const f1Base = 480 + rnd() * 380;
  const f2Base = 1150 + rnd() * 900;
  const f3Base = 2400 + rnd() * 800;
  const f1Move = rnd();
  const f2Move = rnd();
  const f3Move = rnd();

  const formant1 = new Biquad();
  const formant2 = new Biquad();
  const formant3 = new Biquad();
  const glottalLp = new OnePole();
  glottalLp.setCutoff(3600, sampleRate);
  const dc = new DcBlocker(sampleRate);

  // Pauses: 1-3 of them, 0.25-0.55 s, at least 0.8 s apart. Shorter than the
  // 700 ms merge gap plus hysteresis so the burst stays a single candidate.
  const pauseGate = new Float32Array(n);
  pauseGate.fill(1);
  const pauseCount = span > 3 ? 1 + Math.floor(rnd() * 3) : 1;
  const pauseCenters: number[] = [];
  for (let p = 0; p < pauseCount; p++) {
    for (let attempt = 0; attempt < 12; attempt++) {
      const center = 0.25 * span + rnd() * span * 0.6;
      const ok = pauseCenters.every((c) => Math.abs(c - center) > 1.0);
      if (ok) {
        pauseCenters.push(center);
        const half = (0.25 + rnd() * 0.3) / 2;
        const a = Math.round((center - half) * sampleRate);
        const b = Math.round((center + half) * sampleRate);
        const fade = Math.round(0.015 * sampleRate);
        for (let i = Math.max(0, a); i < Math.min(n, b); i++) {
          const inRamp = Math.min(1, (i - a) / fade);
          const outRamp = Math.min(1, (b - i) / fade);
          pauseGate[i] *= Math.min(inRamp, outRamp);
        }
        break;
      }
    }
  }

  let phase = rnd();
  for (let i = 0; i < n; i++) {
    const t = i / sampleRate;
    const f0 =
      f0Base *
      (1 +
        0.015 * sineLookup(phaseV + vibratoHz * t) +
        0.04 * sineLookup(phaseD + driftHz * t));
    phase += f0 / sampleRate;
    if (phase >= 1) phase -= 1;

    // Naive saw is fine: it is low-passed before the formants and only needs to
    // behave like a glottal pulse train, not like a high-fidelity oscillator.
    const saw = 2 * phase - 1;
    const source = glottalLp.process(saw);

    if (i % 64 === 0) {
      // Formants wander slowly, as if the (non-existent) talker changed vowels.
      formant1.setBandpass(
        f1Base * (1 + 0.18 * sineLookup(f1Move + t * 0.37)),
        6,
        sampleRate,
      );
      formant2.setBandpass(
        f2Base * (1 + 0.22 * sineLookup(f2Move + t * 0.29)),
        7,
        sampleRate,
      );
      formant3.setBandpass(
        f3Base * (1 + 0.15 * sineLookup(f3Move + t * 0.23)),
        8,
        sampleRate,
      );
    }

    const formants =
      formant1.process(source) +
      0.55 * formant2.process(source) +
      0.3 * formant3.process(source);
    // Syllable-rate AM: a raised sine at 3-6 Hz, leaving a low floor so the
    // envelope does not fully close between syllables.
    const syllable = 0.5 + 0.5 * Math.sin(TWO_PI * syllableHz * t + TWO_PI * phaseS);
    // Floor at 0.4 (-8 dB): 20 ms frames stay above the 5 dB exit threshold
    // between syllables, while still sounding amplitude-modulated.
    const am = 0.4 + 0.6 * Math.pow(syllable, 1.6);
    // A touch of fricative noise keeps the top end from looking synthetic.
    const breath = noise.next() * 0.02;
    pcm[i] = dc.process(formants + source * 0.06 + breath) * am * pauseGate[i];
  }
  applyFades(pcm, sampleRate, 0.02, 0.02);
  normalizeToPeak(pcm, peakAmp);
  return { pcm, startFrame: 0, endFrame: 0, preRollFrames: 0 };
}

/* -------------------------------------------------------------------------- */
/* rustle: high-frequency noise, 1-3 s of irregular grains                     */
/* -------------------------------------------------------------------------- */

function renderRustle(
  event: GroundTruthEvent,
  sampleRate: number,
  seed: number,
  peakAmp: number,
): RenderedEvent {
  const n = spanSamples(event, sampleRate);
  const pcm = new Float32Array(n);
  const rnd = seedRng(mixSeeds(seed, 0x9));
  const noise = new XorShift32(mixSeeds(seed, 0xa));

  const hp = new Biquad();
  hp.setHighpass(1800 + rnd() * 1400, 0.8, sampleRate);
  const lp = new Biquad();
  lp.setLowpass(Math.min(6800, sampleRate * 0.42), 0.7, sampleRate);

  const grainEnv = new Float32Array(n);
  grainEnv.fill(0.18 + rnd() * 0.06);
  const grainCount = 8 + Math.floor(rnd() * 12);
  for (let g = 0; g < grainCount; g++) {
    const center = Math.floor(rnd() * n);
    const width = Math.max(2, Math.round((0.03 + rnd() * 0.13) * sampleRate));
    const amp = 0.25 + rnd() * 0.75;
    const from = Math.max(0, center - (width >> 1));
    const to = Math.min(n, from + width);
    for (let i = from; i < to; i++) {
      grainEnv[i] += raisedCosine((i - from) / width) * amp;
    }
  }

  for (let i = 0; i < n; i++) {
    const w = noise.next();
    pcm[i] = lp.process(hp.process(w)) * grainEnv[i];
  }
  applyFades(pcm, sampleRate, 0.05, 0.08);
  normalizeToPeak(pcm, peakAmp);
  return { pcm, startFrame: 0, endFrame: 0, preRollFrames: 0 };
}

/* -------------------------------------------------------------------------- */
/* click: 5-20 ms impulse, huge crest factor, must die in the duration filter  */
/* -------------------------------------------------------------------------- */

function renderClick(
  event: GroundTruthEvent,
  sampleRate: number,
  seed: number,
  peakAmp: number,
): RenderedEvent {
  const n = spanSamples(event, sampleRate);
  const pcm = new Float32Array(n);
  const rnd = seedRng(mixSeeds(seed, 0xb));
  const noise = new XorShift32(mixSeeds(seed, 0xc));
  const freq = 2000 + rnd() * 2500;
  const tau = Math.max((event.end - event.start) / 3, 0.0005);
  for (let i = 0; i < n; i++) {
    const t = i / sampleRate;
    const env = Math.exp(-t / tau);
    pcm[i] = (0.9 * Math.sin(TWO_PI * freq * t) + 0.6 * noise.next()) * env;
  }
  normalizeToPeak(pcm, peakAmp);
  return { pcm, startFrame: 0, endFrame: 0, preRollFrames: 0 };
}

/* -------------------------------------------------------------------------- */
/* glitch: sub-100 ms band-limited burst, above threshold but too short        */
/* -------------------------------------------------------------------------- */

function renderGlitch(
  event: GroundTruthEvent,
  sampleRate: number,
  seed: number,
  peakAmp: number,
): RenderedEvent {
  const n = spanSamples(event, sampleRate);
  const pcm = new Float32Array(n);
  const rnd = seedRng(mixSeeds(seed, 0xd));
  const noise = new XorShift32(mixSeeds(seed, 0xe));
  const bp = new Biquad();
  bp.setBandpass(800 + rnd() * 2000, 1.2, sampleRate);
  const fade = Math.max(1, Math.round(0.002 * sampleRate));
  for (let i = 0; i < n; i++) {
    const edge = Math.min(1, Math.min(i, n - i) / fade);
    pcm[i] = bp.process(noise.next()) * edge;
  }
  normalizeToPeak(pcm, peakAmp);
  return { pcm, startFrame: 0, endFrame: 0, preRollFrames: 0 };
}

/* -------------------------------------------------------------------------- */

export function renderEventPcm(
  event: GroundTruthEvent,
  index: number,
  scenario: Scenario,
  sampleRate: number,
): RenderedEvent {
  const seed = eventSeed(scenario, index, event.kind);
  const peakDb = targetPeakDb(event, profileFloorDb(scenario.profile));
  const peakAmp = dbToGain(peakDb);
  let rendered: RenderedEvent;
  switch (event.kind) {
    case "bang":
      rendered = renderBang(event, sampleRate, seed, peakAmp);
      break;
    case "cough":
      rendered = renderCough(event, sampleRate, seed, peakAmp);
      break;
    case "snore":
      rendered = renderSnore(event, sampleRate, seed, peakAmp);
      break;
    case "speech-like":
      rendered = renderSpeechLike(event, sampleRate, seed, peakAmp);
      break;
    case "rustle":
      rendered = renderRustle(event, sampleRate, seed, peakAmp);
      break;
    case "click":
      rendered = renderClick(event, sampleRate, seed, peakAmp);
      break;
    case "glitch":
      rendered = renderGlitch(event, sampleRate, seed, peakAmp);
      break;
    case "silence-gap":
      // Silence gaps are not additive: the mixer cuts the background instead.
      rendered = {
        pcm: new Float32Array(0),
        startFrame: 0,
        endFrame: 0,
        preRollFrames: 0,
      };
      break;
    default:
      throw new Error(`Unknown event kind "${event.kind}" in scenario "${scenario.name}"`);
  }

  const truthStartFrame = Math.round(event.start * sampleRate);
  rendered.startFrame = truthStartFrame - rendered.preRollFrames;
  rendered.endFrame = rendered.startFrame + rendered.pcm.length;
  return rendered;
}

/** Convenience for tests/tools: EventType mapping documented in one place. */
export const KIND_TO_EVENT_TYPE: Record<string, EventType> = {
  bang: "loud_noise",
  cough: "cough",
  snore: "abnormal_snoring",
  "speech-like": "possible_night_talk",
  rustle: "other",
  click: "other",
  glitch: "other",
  "silence-gap": "other",
};
