/**
 * The energy series: the only thing the first pass keeps from 9 hours of audio.
 *
 * One entry per decoded frame (20 ms for WAV, 1024/48000 s for AAC). Two
 * Float32 arrays for 9 hours is ~13 MB, versus ~2 GB of PCM.
 */

const INITIAL_CAPACITY = 1 << 16;

export class EnergySeries {
  private dbBuffer: Float32Array;
  private peakBuffer: Float32Array;
  private count = 0;

  constructor(public frameSec: number) {
    this.dbBuffer = new Float32Array(INITIAL_CAPACITY);
    this.peakBuffer = new Float32Array(INITIAL_CAPACITY);
  }

  /** The scan reports the nominal frame length once the format is known. */
  setFrameSec(frameSec: number): void {
    this.frameSec = frameSec;
  }

  push(rmsDb: number, peakDb: number): void {
    if (this.count === this.dbBuffer.length) this.grow();
    this.dbBuffer[this.count] = rmsDb;
    this.peakBuffer[this.count] = peakDb;
    this.count += 1;
  }

  private grow(): void {
    const next = new Float32Array(Math.min(this.dbBuffer.length * 2, 1 << 24));
    next.set(this.dbBuffer);
    this.dbBuffer = next;
    const nextPeak = new Float32Array(next.length);
    nextPeak.set(this.peakBuffer);
    this.peakBuffer = nextPeak;
  }

  get length(): number {
    return this.count;
  }

  get durationSec(): number {
    return this.count * this.frameSec;
  }

  get db(): Float32Array {
    return this.dbBuffer.subarray(0, this.count);
  }

  get peakDb(): Float32Array {
    return this.peakBuffer.subarray(0, this.count);
  }

  dbAt(index: number): number {
    return this.dbBuffer[index] ?? -120;
  }

  peakDbAt(index: number): number {
    return this.peakBuffer[index] ?? -120;
  }

  /** Linear power of a frame, from its dB value. */
  powerAt(index: number): number {
    return 10 ** (this.dbAt(index) / 10);
  }

  timeAt(index: number): number {
    return index * this.frameSec;
  }
}

// ---------------------------------------------------------------------------
// Histogram percentile: O(n), allocation-light, and robust against outliers.
// ---------------------------------------------------------------------------

const HIST_MIN = -120;
const HIST_MAX = 0;
const HIST_STEP = 0.25;
const HIST_BINS = Math.round((HIST_MAX - HIST_MIN) / HIST_STEP) + 1;

export function dbToBin(db: number): number {
  const clamped = Math.min(HIST_MAX, Math.max(HIST_MIN, db));
  return Math.min(HIST_BINS - 1, Math.floor((clamped - HIST_MIN) / HIST_STEP));
}

export function binToDb(bin: number): number {
  return HIST_MIN + bin * HIST_STEP;
}

export interface Histogram {
  bins: Uint32Array;
  total: number;
}

export function buildHistogram(
  values: Float32Array,
  from = 0,
  to = values.length,
  minDb = -Infinity,
): Histogram {
  const bins = new Uint32Array(HIST_BINS);
  let total = 0;
  for (let i = from; i < to; i++) {
    const value = values[i]!;
    if (value < minDb) continue;
    bins[dbToBin(value)]! += 1;
    total += 1;
  }
  return { bins, total };
}

export function percentileFromHistogram(hist: Histogram, quantile: number): number {
  if (hist.total === 0) return HIST_MIN;
  const target = Math.max(1, Math.round(quantile * hist.total));
  let seen = 0;
  for (let bin = 0; bin < hist.bins.length; bin++) {
    seen += hist.bins[bin]!;
    if (seen >= target) return binToDb(bin) + HIST_STEP / 2;
  }
  return HIST_MAX;
}

export interface FloorEstimate {
  floorDb: number;
  p10Db: number;
  p50Db: number;
  p90Db: number;
  /** Fraction of frames that are effectively digital silence. */
  silentFraction: number;
  spreadDb: number;
}

/** Frames quieter than this are treated as gaps/muted audio, not background. */
const DIGITAL_SILENCE_DB = -98;
const FLOOR_CLAMP_MIN = -90;
const FLOOR_CLAMP_MAX = -25;

/**
 * Noise floor = a low quantile of the frame levels.
 *
 * Recordings often start with a muted stretch, which would drag the floor to
 * -120 dB and make ordinary room tone look like an event. When most frames are
 * digital silence we measure the quantile on the audible frames only.
 */
export function estimateNoiseFloor(
  values: Float32Array,
  quantile = 0.2,
): FloorEstimate {
  const all = buildHistogram(values);
  const silentFractions = countSilent(values) / Math.max(1, values.length);

  // Digital silence is not background noise: a muted intro or a paused recorder
  // must not drag the floor to -120 dB and turn ordinary room tone into an
  // event. Measure the floor on audible frames when there are enough of them.
  const audible = buildHistogram(values, 0, values.length, DIGITAL_SILENCE_DB);
  const hist =
    audible.total >= Math.max(64, values.length * 0.05) ? audible : all;

  const floorDb = clamp(
    percentileFromHistogram(hist, quantile),
    FLOOR_CLAMP_MIN,
    FLOOR_CLAMP_MAX,
  );

  return {
    floorDb,
    p10Db: percentileFromHistogram(hist, 0.1),
    p50Db: percentileFromHistogram(hist, 0.5),
    p90Db: percentileFromHistogram(hist, 0.9),
    silentFraction: silentFractions,
    spreadDb: percentileFromHistogram(hist, 0.9) - percentileFromHistogram(hist, 0.1),
  };
}

function countSilent(values: Float32Array): number {
  let count = 0;
  for (let i = 0; i < values.length; i++) {
    if (values[i]! < DIGITAL_SILENCE_DB) count += 1;
  }
  return count;
}

export function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

export { HIST_BINS, HIST_MIN, HIST_STEP };
