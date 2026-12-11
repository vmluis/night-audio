/**
 * Cheap acoustic features, computed only on candidate audio.
 *
 * These exist because YAMNet is weak exactly where the product needs it most
 * (snoring, coughs inside sleep) and because a learned classifier needs a
 * little physical context: how loud, how clicky, how periodic, how tonal.
 */

export interface AcousticFeatures {
  durationSec: number;
  rmsDb: number;
  peakDb: number;
  /** peakDb - rmsDb: high for clicks, low for sustained noise. */
  crestDb: number;
  /** Mean zero-crossing rate, 0..1. */
  zcr: number;
  centroidHz: number;
  /** Spectral flatness, 0..1 (1 = white noise). */
  flatness: number;
  /** Share of spectral energy below 300 Hz. */
  lowBandRatio: number;
  /** Fraction of 10 ms frames below the noise floor + 6 dB. */
  silenceRatio: number;
  /** 10% -> 90% envelope rise before the loudest point, ms. */
  onsetMs: number;
  /** Fast amplitude modulation (10-50 Hz), 0..1. */
  periodicity: number;
  /** Slow rhythm (0.2-2 Hz): the breathing rate of a snore, 0..1. */
  pulsePeriodicity: number;
  /** Strength of a 60-300 Hz harmonic stack, 0..1. */
  harmonicity: number;
  envP10Db: number;
  envP50Db: number;
  envP90Db: number;
  envVariationDb: number;
}

interface Tables {
  reverse: Uint32Array;
  cos: Float32Array;
  sin: Float32Array;
}

const tableCache = new Map<number, Tables>();

function tables(size: number): Tables {
  const cached = tableCache.get(size);
  if (cached) return cached;
  const reverse = new Uint32Array(size);
  const bits = Math.log2(size);
  for (let i = 0; i < size; i++) {
    let value = 0;
    let x = i;
    for (let b = 0; b < bits; b++) {
      value = (value << 1) | (x & 1);
      x >>= 1;
    }
    reverse[i] = value;
  }
  const cos = new Float32Array(size / 2);
  const sin = new Float32Array(size / 2);
  for (let i = 0; i < size / 2; i++) {
    const angle = (-2 * Math.PI * i) / size;
    cos[i] = Math.cos(angle);
    sin[i] = Math.sin(angle);
  }
  const built = { reverse, cos, sin };
  tableCache.set(size, built);
  return built;
}

/** In-place radix-2 FFT. `size` must be a power of two. */
export function fft(re: Float32Array, im: Float32Array): void {
  const size = re.length;
  const { reverse, cos, sin } = tables(size);

  for (let i = 0; i < size; i++) {
    const j = reverse[i]!;
    if (j > i) {
      let tmp = re[i]!;
      re[i] = re[j]!;
      re[j] = tmp;
      tmp = im[i]!;
      im[i] = im[j]!;
      im[j] = tmp;
    }
  }

  for (let length = 2; length <= size; length <<= 1) {
    const half = length >> 1;
    const step = size / length;
    for (let start = 0; start < size; start += length) {
      for (let k = 0; k < half; k++) {
        const angleIndex = k * step;
        const wr = cos[angleIndex]!;
        const wi = sin[angleIndex]!;
        const a = start + k;
        const b = a + half;
        const xr = re[b]! * wr - im[b]! * wi;
        const xi = re[b]! * wi + im[b]! * wr;
        re[b] = re[a]! - xr;
        im[b] = im[a]! - xi;
        re[a] = re[a]! + xr;
        im[a] = im[a]! + xi;
      }
    }
  }
}

const FFT_SIZE = 1024;
const RE = new Float32Array(FFT_SIZE);
const IM = new Float32Array(FFT_SIZE);
const HANN = Float32Array.from({ length: FFT_SIZE }, (_, i) =>
  0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FFT_SIZE - 1)),
);

export interface FeatureOptions {
  /** Noise floor of the recording, dBFS (used for silenceRatio). */
  floorDb?: number;
}

export function extractAcousticFeatures(
  pcm: Float32Array,
  sampleRate: number,
  options: FeatureOptions = {},
): AcousticFeatures {
  const frameSize = Math.max(32, Math.round(sampleRate * 0.02));
  const hop = Math.max(16, Math.round(sampleRate * 0.01));
  const frameCount = Math.max(1, Math.floor((pcm.length - frameSize) / hop) + 1);

  const envelope = new Float32Array(frameCount);
  let totalPeak = 0;
  let sumPower = 0;
  let zcrTotal = 0;
  let framesUsed = 0;
  const floorDb = options.floorDb ?? -120;

  for (let f = 0; f < frameCount; f++) {
    const start = f * hop;
    let sumSq = 0;
    let crossings = 0;
    let previous = pcm[start] ?? 0;
    for (let i = 0; i < frameSize; i++) {
      const value = pcm[start + i] ?? 0;
      sumSq += value * value;
      if ((value >= 0 && previous < 0) || (value < 0 && previous >= 0)) crossings += 1;
      previous = value;
      const abs = value < 0 ? -value : value;
      if (abs > totalPeak) totalPeak = abs;
    }
    const meanSquare = sumSq / frameSize;
    sumPower += meanSquare;
    envelope[f] = 10 * Math.log10(meanSquare + 1e-12);
    zcrTotal += crossings / frameSize;
    framesUsed += 1;
  }

  const rmsDb = 10 * Math.log10(sumPower / Math.max(1, framesUsed) + 1e-12);
  const peakDb = totalPeak > 0 ? 20 * Math.log10(totalPeak) : -120;

  // --- spectral shape on a sample of frames ---------------------------------
  let centroidSum = 0;
  let flatnessSum = 0;
  let lowBandSum = 0;
  let spectralFrames = 0;
  const averageSpectrum = new Float32Array(FFT_SIZE / 2);
  const stride = Math.max(1, Math.floor(frameCount / 256));

  for (let f = 0; f < frameCount; f += stride) {
    const start = Math.min(f * hop, Math.max(0, pcm.length - FFT_SIZE));
    let energy = 0;
    for (let i = 0; i < FFT_SIZE; i++) {
      const value = (pcm[start + i] ?? 0) * HANN[i]!;
      RE[i] = value;
      IM[i] = 0;
      energy += value * value;
    }
    if (energy < 1e-10) continue;
    fft(RE, IM);

    let magnitudeSum = 0;
    let weighted = 0;
    let logSum = 0;
    let lowEnergy = 0;
    let totalEnergy = 0;
    for (let bin = 1; bin < FFT_SIZE / 2; bin++) {
      const re = RE[bin]!;
      const im = IM[bin]!;
      const magnitude = Math.sqrt(re * re + im * im) / (FFT_SIZE / 4);
      const frequency = (bin * sampleRate) / FFT_SIZE;
      magnitudeSum += magnitude;
      weighted += magnitude * frequency;
      logSum += Math.log(magnitude + 1e-9);
      const power = magnitude * magnitude;
      totalEnergy += power;
      if (frequency < 300) lowEnergy += power;
      averageSpectrum[bin]! += magnitude;
    }
    if (magnitudeSum > 1e-9) {
      centroidSum += weighted / magnitudeSum;
      const arithmetic = magnitudeSum / (FFT_SIZE / 2 - 1);
      flatnessSum += Math.exp(logSum / (FFT_SIZE / 2 - 1)) / (arithmetic + 1e-12);
      lowBandSum += totalEnergy > 0 ? lowEnergy / totalEnergy : 0;
      spectralFrames += 1;
    }
  }

  const centroidHz = spectralFrames > 0 ? centroidSum / spectralFrames : 0;
  const flatness = spectralFrames > 0 ? clamp01(flatnessSum / spectralFrames) : 0;
  const lowBandRatio = spectralFrames > 0 ? clamp01(lowBandSum / spectralFrames) : 0;

  // --- harmonicity from the average spectrum --------------------------------
  const harmonicity = harmonicityOf(averageSpectrum, sampleRate);

  // --- envelope statistics --------------------------------------------------
  const sorted = Float32Array.from(envelope).sort();
  const quantile = (q: number) =>
    sorted[Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1)))] ?? -120;
  const p10 = quantile(0.1);
  const p50 = quantile(0.5);
  const p90 = quantile(0.9);

  let silentFrames = 0;
  for (let i = 0; i < envelope.length; i++) {
    if (envelope[i]! < floorDb + 6) silentFrames += 1;
  }

  const peakIndex = indexOfMax(envelope);
  const onsetMs = onsetRiseMs(envelope, peakIndex, 10);

  const periodicity = autocorrelationPeak(envelope, 2, 12);
  const pulsePeriodicity = envelope.length > 400 ? autocorrelationPeak(envelope, 50, 500) : 0;

  return {
    durationSec: pcm.length / sampleRate,
    rmsDb,
    peakDb,
    crestDb: peakDb - rmsDb,
    zcr: zcrTotal / Math.max(1, framesUsed),
    centroidHz,
    flatness,
    lowBandRatio,
    silenceRatio: silentFrames / Math.max(1, envelope.length),
    onsetMs,
    periodicity,
    pulsePeriodicity,
    harmonicity,
    envP10Db: p10,
    envP50Db: p50,
    envP90Db: p90,
    envVariationDb: p90 - p10,
  };
}

function harmonicityOf(spectrum: Float32Array, sampleRate: number): number {
  const binHz = sampleRate / FFT_SIZE; // bin b covers b * sr / N Hz
  let best = 0;
  let mean = 0;
  let count = 0;
  for (let bin = 4; bin < spectrum.length; bin++) {
    mean += spectrum[bin]!;
    count += 1;
  }
  mean /= Math.max(1, count);
  if (mean <= 1e-9) return 0;

  for (let f0 = 60; f0 <= 300; f0 += 5) {
    const baseBin = f0 / binHz;
    let sum = 0;
    let harmonics = 0;
    for (let k = 1; k <= 5; k++) {
      const bin = Math.round(baseBin * k);
      if (bin >= spectrum.length) break;
      // Local maximum around the harmonic peak (pitch jitter tolerance).
      let localMax = spectrum[bin]!;
      if (bin + 1 < spectrum.length) localMax = Math.max(localMax, spectrum[bin + 1]!);
      if (bin > 0) localMax = Math.max(localMax, spectrum[bin - 1]!);
      sum += localMax;
      harmonics += 1;
    }
    if (harmonics === 0) continue;
    const ratio = sum / harmonics / mean;
    if (ratio > best) best = ratio;
  }
  return clamp01((best - 1) / 3);
}

/** Normalised autocorrelation peak in [minLag, maxLag]; 0 if not periodic. */
function autocorrelationPeak(values: Float32Array, minLag: number, maxLag: number): number {
  const n = values.length;
  if (n < maxLag + 2) return 0;
  let mean = 0;
  for (let i = 0; i < n; i++) mean += values[i]!;
  mean /= n;

  let variance = 0;
  for (let i = 0; i < n; i++) {
    const d = values[i]! - mean;
    variance += d * d;
  }
  if (variance <= 1e-9) return 0;

  let best = 0;
  for (let lag = minLag; lag <= Math.min(maxLag, n - 2); lag += 1) {
    let sum = 0;
    for (let i = 0; i + lag < n; i++) {
      sum += (values[i]! - mean) * (values[i + lag]! - mean);
    }
    const normalised = sum / variance;
    if (normalised > best) best = normalised;
  }
  return clamp01(best);
}

function onsetRiseMs(envelope: Float32Array, peakIndex: number, hopMs: number): number {
  if (envelope.length < 3) return 0;
  const peak = envelope[peakIndex] ?? -120;
  if (!Number.isFinite(peak)) return 0;
  const target = peak - 20; // 10% in amplitude
  let start = peakIndex;
  while (start > 0 && envelope[start - 1]! > target) start -= 1;
  return (peakIndex - start) * hopMs;
}

function indexOfMax(values: Float32Array): number {
  let index = 0;
  let best = -Infinity;
  for (let i = 0; i < values.length; i++) {
    if (values[i]! > best) {
      best = values[i]!;
      index = i;
    }
  }
  return index;
}

function clamp01(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
}
