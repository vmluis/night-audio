/**
 * Background beds ("profiles").
 *
 * A profile is a stationary-ish noise floor plus optional mains hum and, for
 * the `mixed` profile, deterministic HVAC / distant-traffic sections. Levels
 * are calibrated at runtime so that the measured broadband RMS matches the
 * nominal floor of the profile (e.g. -70 dBFS for a quiet room), no matter the
 * sample rate or the filter colouration.
 *
 * A slow amplitude drift of +/-3 dB rides on top of every bed. Its purpose is
 * explicit: a fixed absolute threshold cannot work across the file, so the
 * analyser must track an adaptive noise floor.
 */

import { clamp, dbToGain, dbToGainApprox, sineLookup, OnePole } from "./dsp";
import { XorShift32, mixSeeds, seedRng } from "./rng";
import type { ProfileName } from "./types";

export interface ProfileConfig {
  /** Nominal broadband RMS of the finished background, dBFS. */
  floorDb: number;
  /** Mains hum fundamental (50/60 Hz); 0 disables the tonal part. */
  humHz: number;
  /** Hum fundamental amplitude relative to the uncalibrated noise RMS. */
  humDb: number;
  /** Third harmonic level relative to the fundamental. */
  humThirdDb: number;
  /** Pink / white noise mix. The sum is calibrated, not normalised here. */
  pinkMix: number;
  whiteMix: number;
  /** Low-frequency rumble relative to the noise RMS (air handling, traffic). */
  rumbleDb: number;
  rumbleHz: number;
  /** Slow amplitude drift, peak deviation in dB. */
  driftDb: number;
  /** Add the deterministic mixed-night HVAC / traffic sections. */
  sections: boolean;
  /** Emit TPDF dither at -90 dBFS instead of noise (digital silence). */
  dither: boolean;
}

export const PROFILES: Record<ProfileName, ProfileConfig> = {
  "digital-silence": {
    floorDb: -90,
    humHz: 0,
    humDb: -999,
    humThirdDb: -999,
    pinkMix: 0,
    whiteMix: 0,
    rumbleDb: -999,
    rumbleHz: 120,
    driftDb: 0,
    sections: false,
    dither: true,
  },
  "quiet-room": {
    floorDb: -70,
    humHz: 50,
    humDb: -32,
    humThirdDb: -14,
    pinkMix: 0.8,
    whiteMix: 0.2,
    rumbleDb: -30,
    rumbleHz: 110,
    driftDb: 3,
    sections: false,
    dither: false,
  },
  "room-tone": {
    floorDb: -55,
    humHz: 60,
    humDb: -8,
    humThirdDb: -12,
    pinkMix: 0.85,
    whiteMix: 0.15,
    rumbleDb: -18,
    rumbleHz: 140,
    driftDb: 3,
    sections: false,
    dither: false,
  },
  "noisy-room": {
    floorDb: -40,
    humHz: 60,
    humDb: -20,
    humThirdDb: -15,
    pinkMix: 0.65,
    whiteMix: 0.35,
    rumbleDb: -8,
    rumbleHz: 160,
    driftDb: 3,
    sections: false,
    dither: false,
  },
  mixed: {
    floorDb: -70,
    humHz: 50,
    humDb: -14,
    humThirdDb: -14,
    pinkMix: 0.8,
    whiteMix: 0.2,
    rumbleDb: -22,
    rumbleHz: 120,
    driftDb: 3,
    sections: true,
    dither: false,
  },
};

export function profileConfig(profile: ProfileName): ProfileConfig {
  const cfg = PROFILES[profile];
  if (!cfg) throw new Error(`Unknown profile: ${profile}`);
  return cfg;
}

export function profileFloorDb(profile: ProfileName): number {
  return profileConfig(profile).floorDb;
}

/**
 * Pink-ish noise, Paul Kellet's economy filter. Each line is a one-pole
 * section fed by the same white sample; the weighted sum approximates a
 * -3 dB/octave slope. The coefficients were tuned near 44.1 kHz, so at 16 kHz
 * the result is a little darker than true pink, which is fine for a noise bed.
 */
class NoiseCore {
  private readonly rng: XorShift32;
  private b0 = 0;
  private b1 = 0;
  private b2 = 0;
  private b3 = 0;
  private b4 = 0;
  private b5 = 0;
  private b6 = 0;
  private readonly pinkMix: number;
  private readonly whiteMix: number;
  private readonly rumble: OnePole | null;
  private readonly rumbleAmp: number;
  private readonly humAmp: number;
  private readonly humThirdGain: number;
  private humPhase: number;
  private humThirdPhase: number;
  private readonly humInc: number;
  private readonly humThirdInc: number;

  constructor(
    cfg: ProfileConfig,
    sampleRate: number,
    seed: number,
    humAmp: number,
    rumbleAmp: number,
  ) {
    this.rng = new XorShift32(seed);
    this.pinkMix = cfg.pinkMix;
    this.whiteMix = cfg.whiteMix;
    this.humAmp = humAmp;
    this.humThirdGain = dbToGain(cfg.humThirdDb);
    if (rumbleAmp !== 0) {
      this.rumble = new OnePole();
      this.rumble.setCutoff(cfg.rumbleHz, sampleRate);
      this.rumbleAmp = rumbleAmp;
    } else {
      this.rumble = null;
      this.rumbleAmp = 0;
    }
    // Random starting phases decorrelate files that share a profile but not a seed.
    this.humPhase = this.rng.next01();
    this.humThirdPhase = this.rng.next01();
    this.humInc = cfg.humHz > 0 ? cfg.humHz / sampleRate : 0;
    this.humThirdInc = cfg.humHz > 0 ? (cfg.humHz * 3) / sampleRate : 0;
  }

  next(): number {
    const w = this.rng.next();
    let s = 0;
    if (this.pinkMix !== 0 || this.whiteMix !== 0) {
      this.b0 = 0.99886 * this.b0 + w * 0.0555179;
      this.b1 = 0.99332 * this.b1 + w * 0.0750759;
      this.b2 = 0.969 * this.b2 + w * 0.153852;
      this.b3 = 0.8665 * this.b3 + w * 0.3104856;
      this.b4 = 0.55 * this.b4 + w * 0.5329522;
      this.b5 = -0.7616 * this.b5 - w * 0.016898;
      const pink =
        this.b0 + this.b1 + this.b2 + this.b3 + this.b4 + this.b5 + this.b6 + w * 0.5362;
      this.b6 = w * 0.115926;
      s = pink * this.pinkMix + w * this.whiteMix;
    }

    if (this.rumbleAmp !== 0 && this.rumble) {
      s += this.rumble.process(w) * this.rumbleAmp;
    }
    if (this.humAmp !== 0) {
      s +=
        this.humAmp *
        (sineLookup(this.humPhase) + this.humThirdGain * sineLookup(this.humThirdPhase));
      this.humPhase += this.humInc;
      this.humThirdPhase += this.humThirdInc;
      if (this.humPhase >= 1) this.humPhase -= 1;
      if (this.humThirdPhase >= 1) this.humThirdPhase -= 1;
    }
    return s;
  }
}

interface Calibration {
  /** Multiplier that brings the uncalibrated bed to the nominal floor RMS. */
  gain: number;
  /** Hum amplitude in uncalibrated units. */
  humAmp: number;
  /** Rumble amplitude in uncalibrated units. */
  rumbleAmp: number;
}

const calibrationCache = new Map<string, Calibration>();

function measureRms(gen: NoiseCore, frames: number): number {
  let sum = 0;
  for (let i = 0; i < frames; i++) {
    const v = gen.next();
    sum += v * v;
  }
  return Math.sqrt(sum / frames);
}

function calibrationFor(profile: ProfileName, sampleRate: number): Calibration {
  const key = `${profile}@${sampleRate}`;
  const cached = calibrationCache.get(key);
  if (cached) return cached;

  const cfg = profileConfig(profile);
  if (cfg.dither) {
    const cal = { gain: 0, humAmp: 0, rumbleAmp: 0 };
    calibrationCache.set(key, cal);
    return cal;
  }

  // Pass 1: noise only, measured with a fixed calibration seed so the result
  // does not depend on the scenario seed.
  const calSeed = 0x51ed270b;
  const frames = Math.max(2048, Math.round(sampleRate * 1.5));
  const noiseOnly = new NoiseCore(cfg, sampleRate, calSeed, 0, 0);
  const noiseRms = Math.max(measureRms(noiseOnly, frames), 1e-9);

  // One-pole white-noise RMS gain is sqrt(a / (2 - a)); normalise the rumble
  // so cfg.rumbleDb is really relative to the noise RMS.
  let rumbleAmp = 0;
  if (cfg.rumbleDb > -900) {
    const a =
      1 - Math.exp((-2 * Math.PI * clamp(cfg.rumbleHz, 1, sampleRate * 0.45)) / sampleRate);
    const onePoleRms = Math.sqrt(a / (2 - a));
    rumbleAmp = (dbToGain(cfg.rumbleDb) * noiseRms) / Math.max(onePoleRms, 1e-6);
  }

  // Pass 2: full bed including hum and rumble.
  const humAmp = cfg.humHz > 0 ? dbToGain(cfg.humDb) * noiseRms : 0;
  const full = new NoiseCore(cfg, sampleRate, calSeed, humAmp, rumbleAmp);
  const fullRms = Math.max(measureRms(full, frames), 1e-9);
  const gain = dbToGain(cfg.floorDb) / fullRms;

  const cal = { gain, humAmp, rumbleAmp };
  calibrationCache.set(key, cal);
  return cal;
}

export interface AmbientSection {
  kind: "hvac" | "traffic";
  start: number;
  end: number;
  /** Relative amplitude multiplier for the section (0..1.2). */
  gain: number;
}

/**
 * Deterministic HVAC and distant-traffic schedule for the `mixed` profile.
 *
 * Sedate on purpose: an HVAC block raises the bed by ~1.5-3 dB and traffic by
 * ~1-1.6 dB, always below the energy gate's 9 dB enter threshold. They are
 * there to make a fixed threshold fail and an adaptive floor necessary, not to
 * masquerade as events. The long-night scenario builder also reads this list
 * to keep labelled events away from ambience.
 */
export function ambientSections(
  profile: ProfileName,
  seed: number,
  durationSec: number,
): AmbientSection[] {
  const cfg = profileConfig(profile);
  if (!cfg.sections || durationSec <= 0) return [];

  const sections: AmbientSection[] = [];
  const hvacRng = seedRng(mixSeeds(seed, 0x1a2b3c4d));
  let t = 90 + hvacRng() * 300;
  while (t < durationSec - 60) {
    const len = Math.min(240 + hvacRng() * 660, durationSec - t);
    sections.push({ kind: "hvac", start: t, end: t + len, gain: 0.18 + hvacRng() * 0.22 });
    t += len + 240 + hvacRng() * 900;
  }

  const trafficRng = seedRng(mixSeeds(seed, 0x5eaf00d));
  t = 45 + trafficRng() * 220;
  while (t < durationSec - 30) {
    const len = Math.min(20 + trafficRng() * 70, durationSec - t);
    sections.push({ kind: "traffic", start: t, end: t + len, gain: 0.5 + trafficRng() * 0.7 });
    t += len + 180 + trafficRng() * 600;
  }

  sections.sort((a, b) => a.start - b.start);
  return sections;
}

/**
 * Streaming background source. `fill()` must be called with consecutive
 * absolute frame positions; drift and section envelopes are derived from the
 * absolute frame index, so the audio does not depend on the chunk size.
 */
export class BackgroundSource {
  readonly profile: ProfileName;
  readonly sampleRate: number;
  readonly totalFrames: number;
  readonly sections: AmbientSection[];
  private readonly cfg: ProfileConfig;
  private readonly cal: Calibration;
  private readonly core: NoiseCore;
  private readonly ditherRng: XorShift32 | null;
  private readonly driftPhase1: number;
  private readonly driftPhase2: number;
  private readonly driftInc1: number;
  private readonly driftInc2: number;
  /** Extra low-passed source used by traffic sections. */
  private readonly trafficRng: XorShift32 | null;
  private readonly trafficLp: OnePole | null;
  private readonly trafficNorm: number;
  private hvacEnv = new Float32Array(0);
  private trafficEnv = new Float32Array(0);
  private driftP1: number;
  private driftP2: number;
  private position = 0;

  constructor(profile: ProfileName, sampleRate: number, seed: number, totalFrames: number) {
    this.profile = profile;
    this.sampleRate = sampleRate;
    this.totalFrames = totalFrames;
    this.cfg = profileConfig(profile);
    this.cal = calibrationFor(profile, sampleRate);
    this.core = new NoiseCore(
      this.cfg,
      sampleRate,
      mixSeeds(seed, 0x0f1e2d3c),
      this.cal.humAmp,
      this.cal.rumbleAmp,
    );
    this.ditherRng = this.cfg.dither
      ? new XorShift32(mixSeeds(seed, 0x2b2b2b2b))
      : null;

    // Two very slow LFOs (periods of minutes) sum to the +/-3 dB drift.
    const driftRng = seedRng(mixSeeds(seed, 0x7700aa11));
    this.driftPhase1 = driftRng();
    this.driftPhase2 = driftRng();
    this.driftP1 = this.driftPhase1;
    this.driftP2 = this.driftPhase2;
    this.driftInc1 = (0.0025 + driftRng() * 0.004) / sampleRate;
    this.driftInc2 = (0.0008 + driftRng() * 0.0012) / sampleRate;

    const trafficRng = new XorShift32(mixSeeds(seed, 0x1234abcd));
    this.trafficRng = this.cfg.sections ? trafficRng : null;
    if (this.cfg.sections) {
      const lp = new OnePole();
      lp.setCutoff(150, sampleRate);
      this.trafficLp = lp;
      const a = 1 - Math.exp((-2 * Math.PI * 150) / sampleRate);
      this.trafficNorm = 1 / Math.sqrt(a / (2 - a));
    } else {
      this.trafficLp = null;
      this.trafficNorm = 0;
    }

    this.sections = ambientSections(profile, seed, totalFrames / sampleRate);
  }

  /** Absolute frame index of the next sample that `fill()` will produce. */
  get nextFrame(): number {
    return this.position;
  }

  private ensureScratch(frames: number): void {
    if (this.hvacEnv.length < frames) {
      this.hvacEnv = new Float32Array(frames);
      this.trafficEnv = new Float32Array(frames);
    }
  }

  private fillSectionEnvelope(
    kind: AmbientSection["kind"],
    target: Float32Array,
    frames: number,
    startFrame: number,
  ): void {
    target.fill(0, 0, frames);
    const ramp = Math.max(1, Math.round(4 * this.sampleRate));
    for (const section of this.sections) {
      if (section.kind !== kind) continue;
      const a = Math.round(section.start * this.sampleRate);
      const b = Math.round(section.end * this.sampleRate);
      const from = Math.max(a, startFrame);
      const to = Math.min(b, startFrame + frames);
      if (to <= from) continue;
      for (let f = from; f < to; f++) {
        const w = Math.min(1, (f - a) / ramp, (b - f) / ramp);
        const value = w > 0 ? w * section.gain : 0;
        const i = f - startFrame;
        if (value > target[i]) target[i] = value;
      }
    }
  }

  fill(out: Float32Array, startFrame: number): void {
    const frames = out.length;
    if (startFrame !== this.position) {
      throw new Error(
        `BackgroundSource is sequential: expected frame ${this.position}, got ${startFrame}`,
      );
    }
    if (startFrame + frames > this.totalFrames) {
      throw new Error("BackgroundSource.fill() past the end of the scenario");
    }

    if (this.cfg.dither) {
      // TPDF dither at -90 dBFS RMS: the sum of two uniform randoms in [-1,1]
      // has RMS 1/sqrt(6), so scale by sqrt(6) to hit the target RMS.
      const rng = this.ditherRng!;
      const amp = dbToGain(this.cfg.floorDb) * Math.sqrt(6);
      for (let i = 0; i < frames; i++) {
        out[i] = (rng.next() + rng.next()) * 0.5 * amp;
      }
      this.position += frames;
      return;
    }

    const useSections = this.cfg.sections;
    if (useSections) {
      this.ensureScratch(frames);
      this.fillSectionEnvelope("hvac", this.hvacEnv, frames, startFrame);
      this.fillSectionEnvelope("traffic", this.trafficEnv, frames, startFrame);
    }

    const cal = this.cal.gain;
    const driftAmp = this.cfg.driftDb;
    let p1 = this.driftP1;
    let p2 = this.driftP2;
    const inc1 = this.driftInc1;
    const inc2 = this.driftInc2;
    const trafficRng = this.trafficRng;
    const trafficLp = this.trafficLp;
    const trafficNorm = this.trafficNorm;
    const hvac = this.hvacEnv;
    const traffic = this.trafficEnv;

    for (let i = 0; i < frames; i++) {
      let s = this.core.next() * cal;
      if (driftAmp > 0) {
        // Quadratic approximation of 10^(db/20) for |db| <= 3, ~0.01 dB error.
        const db = (driftAmp * (sineLookup(p1) + 0.5 * sineLookup(p2))) / 1.5;
        s *= dbToGainApprox(db);
        p1 += inc1;
        p2 += inc2;
        if (p1 >= 1) p1 -= 1;
        if (p2 >= 1) p2 -= 1;
      }
      if (useSections && trafficRng && trafficLp) {
        const trafficSample = trafficLp.process(trafficRng.next()) * trafficNorm;
        s = s * (1 + hvac[i]) + trafficSample * traffic[i] * cal;
      }
      out[i] = s;
    }
    this.driftP1 = p1;
    this.driftP2 = p2;
    this.position += frames;
  }
}
