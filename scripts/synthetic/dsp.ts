/**
 * Small, dependency-free DSP toolbox used by the synthetic generator.
 *
 * Everything is scalar / allocation-free in the hot path, because a 9-hour
 * file is 518 M samples at 16 kHz and each sample must cost tens of
 * nanoseconds, not microseconds.
 */

export const TWO_PI = Math.PI * 2;

/**
 * 4096-entry sine table with linear interpolation. The per-sample cost is a
 * multiply, a floor, two array reads and a lerp, which is several times faster
 * than `Math.sin` while being accurate enough for hum, LFOs and glottal buzz.
 */
export const SINE_TABLE_SIZE = 4096;
export const SINE_TABLE = new Float32Array(SINE_TABLE_SIZE);
for (let i = 0; i < SINE_TABLE_SIZE; i++) {
  SINE_TABLE[i] = Math.sin((i / SINE_TABLE_SIZE) * TWO_PI);
}

/** `phase` is in turns: 0..1 = one full cycle. */
export function sineLookup(phase: number): number {
  const x = phase * SINE_TABLE_SIZE;
  const i = x | 0;
  const frac = x - i;
  const a = SINE_TABLE[i & (SINE_TABLE_SIZE - 1)];
  const b = SINE_TABLE[(i + 1) & (SINE_TABLE_SIZE - 1)];
  return a + (b - a) * frac;
}

export function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

/** Amplitude ratio <-> decibels. 0 dB = 1.0 full scale. */
export function dbToGain(db: number): number {
  return Math.pow(10, db / 20);
}

export function gainToDb(gain: number): number {
  return 20 * Math.log10(Math.max(gain, 1e-12));
}

/** Cheap `10^(db/20)` for |db| <= 6 dB, used for the slow drift LFO. */
export function dbToGainApprox(db: number): number {
  // ln(10)/20 = 0.115129..., (ln(10)/20)^2 / 2 = 0.006627...
  return 1 + 0.115129 * db + 0.006627 * db * db;
}

/**
 * RBJ audio-EQ-cookbook biquad in transposed direct form II.
 *
 *   y[n]   = b0*x[n] + z1
 *   z1[n+1] = b1*x[n] - a1*y[n] + z2
 *   z2[n+1] = b2*x[n] - a2*y[n]
 *
 * The coefficients are normalised by a0 when they are set, so `process()`
 * only does two multiply-accumulates per state.
 */
export class Biquad {
  private b0 = 1;
  private b1 = 0;
  private b2 = 0;
  private a1 = 0;
  private a2 = 0;
  private z1 = 0;
  private z2 = 0;

  reset(): void {
    this.z1 = 0;
    this.z2 = 0;
  }

  private set(b0: number, b1: number, b2: number, a0: number, a1: number, a2: number): void {
    const inv = 1 / a0;
    this.b0 = b0 * inv;
    this.b1 = b1 * inv;
    this.b2 = b2 * inv;
    this.a1 = a1 * inv;
    this.a2 = a2 * inv;
  }

  /** Constant 0 dB peak band-pass (RBJ). */
  setBandpass(freqHz: number, q: number, sampleRate: number): void {
    const f = clamp(freqHz, 10, sampleRate * 0.45);
    const w0 = (TWO_PI * f) / sampleRate;
    const cosW = Math.cos(w0);
    const alpha = Math.sin(w0) / (2 * Math.max(q, 0.05));
    this.set(alpha, 0, -alpha, 1 + alpha, -2 * cosW, 1 - alpha);
  }

  setLowpass(freqHz: number, q: number, sampleRate: number): void {
    const f = clamp(freqHz, 10, sampleRate * 0.45);
    const w0 = (TWO_PI * f) / sampleRate;
    const cosW = Math.cos(w0);
    const alpha = Math.sin(w0) / (2 * Math.max(q, 0.05));
    const b1 = 1 - cosW;
    this.set(b1 / 2, b1, b1 / 2, 1 + alpha, -2 * cosW, 1 - alpha);
  }

  setHighpass(freqHz: number, q: number, sampleRate: number): void {
    const f = clamp(freqHz, 10, sampleRate * 0.45);
    const w0 = (TWO_PI * f) / sampleRate;
    const cosW = Math.cos(w0);
    const alpha = Math.sin(w0) / (2 * Math.max(q, 0.05));
    const b0 = (1 + cosW) / 2;
    this.set(b0, -(1 + cosW), b0, 1 + alpha, -2 * cosW, 1 - alpha);
  }

  process(x: number): number {
    const y = this.b0 * x + this.z1;
    this.z1 = this.b1 * x - this.a1 * y + this.z2;
    this.z2 = this.b2 * x - this.a2 * y;
    return y;
  }
}

/**
 * One-pole low-pass: y[n] = y[n-1] + a*(x[n] - y[n-1]) with
 * a = 1 - exp(-2*pi*fc/fs). Used for spectral shaping and rumble.
 */
export class OnePole {
  private a = 0;
  private y = 0;

  setCutoff(freqHz: number, sampleRate: number): void {
    const f = clamp(freqHz, 0.1, sampleRate * 0.45);
    this.a = 1 - Math.exp((-TWO_PI * f) / sampleRate);
  }

  process(x: number): number {
    this.y += this.a * (x - this.y);
    return this.y;
  }

  reset(): void {
    this.y = 0;
  }
}

/**
 * DC blocker (one-pole high-pass at ~5 Hz):
 *   y[n] = x[n] - x[n-1] + R*y[n-1], R = 0.995 at 44.1 kHz.
 * Scaling R with the sample rate keeps the corner roughly constant.
 */
export class DcBlocker {
  private x1 = 0;
  private y1 = 0;
  private r: number;

  constructor(sampleRate: number) {
    const tau = 1 / (TWO_PI * 5);
    this.r = Math.exp(-1 / (tau * sampleRate));
  }

  process(x: number): number {
    const y = x - this.x1 + this.r * this.y1;
    this.x1 = x;
    this.y1 = y;
    return y;
  }
}

/**
 * Peak-normalise `pcm[from..to)` to `targetAmp`, returning the scale that was
 * applied. Events are built at an arbitrary internal gain, then normalised to
 * the level prescribed by the profile floor.
 */
export function normalizeToPeak(
  pcm: Float32Array,
  targetAmp: number,
  from = 0,
  to = pcm.length,
): number {
  let peak = 0;
  for (let i = from; i < to; i++) {
    const a = Math.abs(pcm[i]);
    if (a > peak) peak = a;
  }
  if (peak <= 1e-12) return 1;
  const scale = targetAmp / peak;
  for (let i = from; i < to; i++) pcm[i] *= scale;
  return scale;
}

/** Multiplicative window: cosine fade-in, flat body, cosine fade-out. */
export function applyFades(
  pcm: Float32Array,
  sampleRate: number,
  fadeInSec: number,
  fadeOutSec: number,
  from = 0,
  to = pcm.length,
): void {
  const inN = Math.min(Math.round(fadeInSec * sampleRate), to - from);
  for (let i = 0; i < inN; i++) {
    const w = 0.5 - 0.5 * Math.cos((Math.PI * i) / inN);
    pcm[from + i] *= w;
  }
  const outN = Math.min(Math.round(fadeOutSec * sampleRate), to - from);
  for (let i = 0; i < outN; i++) {
    const w = 0.5 - 0.5 * Math.cos((Math.PI * (outN - i)) / outN);
    pcm[to - outN + i] *= w;
  }
}

/**
 * Raised-cosine pulse over 0..1, useful for grains and breath envelopes.
 * Returns 1 in the middle, 0 at both edges.
 */
export function raisedCosine(u: number): number {
  if (u <= 0 || u >= 1) return 0;
  return 0.5 - 0.5 * Math.cos(TWO_PI * u);
}

/** RMS of a Float32 buffer region. */
export function rms(pcm: Float32Array, from = 0, to = pcm.length): number {
  let sum = 0;
  for (let i = from; i < to; i++) sum += pcm[i] * pcm[i];
  const n = to - from;
  return n > 0 ? Math.sqrt(sum / n) : 0;
}
