/**
 * Scenario mixer.
 *
 * The background is generated sample-by-sample by a stateful source; events are
 * rendered lazily, as soon as a chunk overlaps them, and dropped once the write
 * head has passed. Peak memory is therefore bounded by the sum of the events
 * that are simultaneously in flight, not by the length of the file.
 *
 * Chunking is a pure I/O concern: drift phases, section envelopes and event
 * placement all live on absolute frame indices, so concatenating chunks of any
 * size produces bit-identical audio for the same seed.
 */

import { bangPreRollSec, eventSeed, renderEventPcm } from "./events";
import { BackgroundSource } from "./profiles";
import {
  DEFAULT_CHANNELS,
  DEFAULT_CHUNK_SECONDS,
  DEFAULT_SAMPLE_RATE,
  MAX_SAMPLE_RATE,
  MIN_SAMPLE_RATE,
} from "./types";
import type { GroundTruthEvent, Scenario, SynthOptions } from "./types";

const PEAK_LIMIT = 0.99;
/** Short fade at the very start/end of the file so the WAV does not click. */
const EDGE_FADE_SEC = 0.05;

export interface ResolvedSynthOptions {
  sampleRate: number;
  channels: number;
  chunkFrames: number;
}

export function resolveOptions(scenario: Scenario, opts: SynthOptions = {}): ResolvedSynthOptions {
  const sampleRate = opts.sampleRate ?? DEFAULT_SAMPLE_RATE;
  if (!Number.isInteger(sampleRate) || sampleRate < MIN_SAMPLE_RATE || sampleRate > MAX_SAMPLE_RATE) {
    throw new Error(
      `Invalid sampleRate ${sampleRate}: expected an integer between ${MIN_SAMPLE_RATE} and ${MAX_SAMPLE_RATE}`,
    );
  }
  const channels = opts.channels ?? DEFAULT_CHANNELS;
  if (channels !== 1 && channels !== 2) {
    throw new Error(`Invalid channels ${channels}: expected 1 or 2`);
  }
  const chunkFrames = opts.chunkFrames ?? sampleRate * DEFAULT_CHUNK_SECONDS;
  if (!Number.isInteger(chunkFrames) || chunkFrames < 1) {
    throw new Error(`Invalid chunkFrames ${chunkFrames}: expected a positive integer`);
  }
  if (!Number.isFinite(scenario.durationSec) || scenario.durationSec <= 0) {
    throw new Error(`Scenario "${scenario.name}" has an invalid duration`);
  }
  return { sampleRate, channels, chunkFrames };
}

interface EventPlan {
  truth: GroundTruthEvent;
  index: number;
  /** Absolute frame of pcm[0], including any pre-roll. */
  startFrame: number;
  /** Absolute frame just past the last sample. */
  endFrame: number;
  pcm: Float32Array | null;
}

interface Duck {
  startFrame: number;
  endFrame: number;
  fadeInFrames: number;
  fadeOutFrames: number;
}

export class ScenarioEngine {
  readonly scenario: Scenario;
  readonly sampleRate: number;
  readonly channels: number;
  readonly totalFrames: number;
  readonly background: BackgroundSource;

  private readonly plans: EventPlan[] = [];
  private readonly ducks: Duck[] = [];
  private scratch = new Float32Array(0);

  constructor(scenario: Scenario, options: ResolvedSynthOptions) {
    this.scenario = scenario;
    this.sampleRate = options.sampleRate;
    this.channels = options.channels;
    this.totalFrames = Math.max(1, Math.round(scenario.durationSec * this.sampleRate));
    this.background = new BackgroundSource(
      scenario.profile,
      this.sampleRate,
      scenario.seed,
      this.totalFrames,
    );

    scenario.events.forEach((truth, index) => {
      const seed = eventSeed(scenario, index, truth.kind);
      const truthStart = Math.round(truth.start * this.sampleRate);
      const preRollFrames =
        truth.kind === "bang" ? Math.round(bangPreRollSec(seed) * this.sampleRate) : 0;

      if (truth.kind === "silence-gap") {
        // Silence gaps are a multiplicative cut on the background.
        this.ducks.push({
          startFrame: truthStart,
          endFrame: Math.round(truth.end * this.sampleRate),
          fadeInFrames: Math.max(1, Math.round(0.008 * this.sampleRate)),
          fadeOutFrames: Math.max(1, Math.round(0.008 * this.sampleRate)),
        });
        return;
      }

      const plan: EventPlan = {
        truth,
        index,
        startFrame: truthStart - preRollFrames,
        endFrame: Math.round(truth.end * this.sampleRate),
        pcm: null,
      };
      this.plans.push(plan);

      if (truth.kind === "bang" && preRollFrames > 0) {
        // The pre-transient air before a bang: cut the bed so the attack has
        // real silence in front of it, then let the burst itself carry the level.
        this.ducks.push({
          startFrame: truthStart - preRollFrames,
          endFrame: truthStart,
          fadeInFrames: Math.max(1, Math.round(0.003 * this.sampleRate)),
          fadeOutFrames: Math.max(1, Math.round(0.002 * this.sampleRate)),
        });
      }
    });

    this.ducks.sort((a, b) => a.startFrame - b.startFrame);
  }

  private ensureScratch(frames: number): void {
    if (this.scratch.length < frames) this.scratch = new Float32Array(frames);
  }

  /**
   * Fill `out` (interleaved if `channels === 2`) with the mixed audio starting
   * at absolute frame `startFrame`. Calls must be sequential.
   */
  render(startFrame: number, frames: number, out: Float32Array): void {
    this.ensureScratch(frames);
    const mono = this.scratch;

    // 1. Background bed (noise, hum, drift, HVAC/traffic sections).
    this.background.fill(mono.subarray(0, frames), startFrame);

    // 2. Background cuts (silence gaps and bang pre-rolls).
    for (const duck of this.ducks) {
      const from = Math.max(startFrame, duck.startFrame);
      const to = Math.min(startFrame + frames, duck.endFrame);
      if (to <= from) continue;
      const fadeIn = Math.max(1, duck.fadeInFrames);
      const fadeOut = Math.max(1, duck.fadeOutFrames);
      for (let f = from; f < to; f++) {
        const gain = Math.min(1, (f - duck.startFrame) / fadeIn, (duck.endFrame - f) / fadeOut);
        mono[f - startFrame] *= gain > 0 ? gain : 0;
      }
    }

    // 3. Additive events, rendered on first overlap.
    for (const plan of this.plans) {
      if (plan.endFrame <= startFrame || plan.startFrame >= startFrame + frames) continue;
      if (!plan.pcm) {
        const rendered = renderEventPcm(plan.truth, plan.index, this.scenario, this.sampleRate);
        plan.pcm = rendered.pcm;
        plan.startFrame = rendered.startFrame;
        plan.endFrame = rendered.endFrame;
      }
      const from = Math.max(startFrame, plan.startFrame);
      const to = Math.min(startFrame + frames, plan.endFrame);
      if (to <= from) continue;
      const src = from - plan.startFrame;
      const dst = from - startFrame;
      const count = to - from;
      const pcm = plan.pcm;
      for (let i = 0; i < count; i++) mono[dst + i] += pcm[src + i];
    }

    // 4. Drop event buffers that are fully behind the write head.
    for (const plan of this.plans) {
      if (plan.pcm && plan.endFrame <= startFrame) plan.pcm = null;
    }

    // 5. Edge fades on the whole file.
    const fadeFrames = Math.min(
      Math.round(EDGE_FADE_SEC * this.sampleRate),
      Math.floor(this.totalFrames / 2),
    );
    if (fadeFrames > 0 && startFrame < fadeFrames) {
      const to = Math.min(frames, fadeFrames - startFrame);
      for (let i = 0; i < to; i++) {
        const f = startFrame + i;
        const w = 0.5 - 0.5 * Math.cos((Math.PI * f) / fadeFrames);
        mono[i] *= w;
      }
    }
    const fadeStart = this.totalFrames - fadeFrames;
    if (fadeFrames > 0 && startFrame + frames > fadeStart) {
      const from = Math.max(0, fadeStart - startFrame);
      for (let i = from; i < frames; i++) {
        const f = startFrame + i;
        const w = 0.5 - 0.5 * Math.cos((Math.PI * (this.totalFrames - f)) / fadeFrames);
        mono[i] *= w;
      }
    }

    // 6. Safety clamp + interleave. The design keeps peaks below -3 dBFS but a
    //    hard ceiling guarantees |x| <= 0.99 for any scenario the caller cooks up.
    if (this.channels === 1) {
      for (let i = 0; i < frames; i++) {
        const v = mono[i];
        out[i] = v > PEAK_LIMIT ? PEAK_LIMIT : v < -PEAK_LIMIT ? -PEAK_LIMIT : v;
      }
    } else {
      for (let i = 0; i < frames; i++) {
        const v = mono[i];
        const clamped = v > PEAK_LIMIT ? PEAK_LIMIT : v < -PEAK_LIMIT ? -PEAK_LIMIT : v;
        out[i * 2] = clamped;
        out[i * 2 + 1] = clamped;
      }
    }
  }
}

/**
 * Streaming synthesis. The callback receives interleaved Float32 samples and
 * the absolute start frame of the chunk. The chunk buffer is REUSED between
 * calls — copy it if you need to keep it.
 *
 * A 9 h / 16 kHz mono file is ~518 M samples; with 5 s chunks only ~80 k
 * mono floats plus in-flight events are alive at any time.
 */
export function synthesizeScenarioStreaming(
  scenario: Scenario,
  onChunk: (pcm: Float32Array, startFrame: number) => void,
  opts: SynthOptions = {},
): void {
  const resolved = resolveOptions(scenario, opts);
  const engine = new ScenarioEngine(scenario, resolved);
  const buffer = new Float32Array(resolved.chunkFrames * resolved.channels);

  for (let start = 0; start < engine.totalFrames; start += resolved.chunkFrames) {
    const frames = Math.min(resolved.chunkFrames, engine.totalFrames - start);
    const view = buffer.subarray(0, frames * resolved.channels);
    engine.render(start, frames, view);
    onChunk(view, start);
  }
}

export interface SynthesisStream {
  readonly scenario: Scenario;
  readonly sampleRate: number;
  readonly channels: number;
  readonly durationSec: number;
  readonly totalFrames: number;
  readonly chunkFrames: number;
  readonly events: GroundTruthEvent[];
  /** Next chunk (freshly allocated, interleaved) or null at the end. */
  next(): Float32Array | null;
}

/**
 * Pull-based variant used by the CLI: `next()` can be awaited on between
 * writes, which lets ffmpeg's stdin apply backpressure instead of buffering an
 * entire 9 h WAV in memory.
 */
export function createSynthesisStream(
  scenario: Scenario,
  opts: SynthOptions = {},
): SynthesisStream {
  const resolved = resolveOptions(scenario, opts);
  const engine = new ScenarioEngine(scenario, resolved);
  let start = 0;
  return {
    scenario,
    sampleRate: resolved.sampleRate,
    channels: resolved.channels,
    durationSec: engine.totalFrames / resolved.sampleRate,
    totalFrames: engine.totalFrames,
    chunkFrames: resolved.chunkFrames,
    events: scenario.events,
    next(): Float32Array | null {
      if (start >= engine.totalFrames) return null;
      const frames = Math.min(resolved.chunkFrames, engine.totalFrames - start);
      const out = new Float32Array(frames * resolved.channels);
      engine.render(start, frames, out);
      start += frames;
      return out;
    },
  };
}

/**
 * Render a whole scenario into one Float32Array. Convenient for short files and
 * tests; for multi-hour scenarios use the streaming API (9 h at 16 kHz mono is
 * ~2 GB of Float32 and is not something you want in RAM).
 */
export function synthesizeScenario(
  scenario: Scenario,
  opts: SynthOptions = {},
): {
  pcm: Float32Array;
  sampleRate: number;
  channels: number;
  durationSec: number;
  events: GroundTruthEvent[];
} {
  const resolved = resolveOptions(scenario, opts);
  const engine = new ScenarioEngine(scenario, resolved);
  const pcm = new Float32Array(engine.totalFrames * resolved.channels);
  const chunk = new Float32Array(resolved.chunkFrames * resolved.channels);
  for (let start = 0; start < engine.totalFrames; start += resolved.chunkFrames) {
    const frames = Math.min(resolved.chunkFrames, engine.totalFrames - start);
    const view = chunk.subarray(0, frames * resolved.channels);
    engine.render(start, frames, view);
    pcm.set(view, start * resolved.channels);
  }
  return {
    pcm,
    sampleRate: resolved.sampleRate,
    channels: resolved.channels,
    durationSec: engine.totalFrames / resolved.sampleRate,
    events: scenario.events.map((e) => ({ ...e })),
  };
}
