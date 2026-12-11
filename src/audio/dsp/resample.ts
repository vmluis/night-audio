/**
 * Streaming-friendly monophonic resampler.
 *
 * Candidates are short (seconds), so a windowed-sinc polyphase kernel is cheap
 * enough and much cleaner than decimating by averaging. Quality matters here:
 * aliasing folds high-frequency noise into the band YAMNet listens to.
 */

const TAPS = 16;
const HALF = TAPS / 2; // 8
const PHASES = 64;

let cacheKey = "";
let kernelCache: Float32Array | null = null;

function buildKernel(ratio: number): Float32Array {
  const key = `${ratio.toFixed(6)}`;
  if (kernelCache && cacheKey === key) return kernelCache;

  const cutoff = Math.min(1, ratio) * 0.95; // relative to input Nyquist
  const kernel = new Float32Array(PHASES * (TAPS + 1));

  for (let phase = 0; phase < PHASES; phase++) {
    const frac = phase / PHASES;
    let sum = 0;
    for (let j = 0; j <= TAPS; j++) {
      const lag = j - HALF + 1 - frac;
      const x = lag * cutoff;
      const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
      // Blackman-ish window over the kernel support.
      const windowPosition = (lag + HALF) / TAPS;
      const window =
        windowPosition <= 0 || windowPosition >= 1
          ? 0
          : 0.42 - 0.5 * Math.cos(2 * Math.PI * windowPosition) + 0.08 * Math.cos(4 * Math.PI * windowPosition);
      const value = cutoff * sinc * window;
      kernel[phase * (TAPS + 1) + j] = value;
      sum += value;
    }
    // Unity DC gain per phase.
    if (Math.abs(sum) > 1e-9) {
      for (let j = 0; j <= TAPS; j++) kernel[phase * (TAPS + 1) + j]! /= sum;
    }
  }

  cacheKey = key;
  kernelCache = kernel;
  return kernel;
}

export function resampleMono(
  input: Float32Array,
  inputRate: number,
  outputRate: number,
): Float32Array {
  if (inputRate === outputRate || input.length === 0) return input;
  const ratio = outputRate / inputRate;
  const outputLength = Math.max(1, Math.floor(input.length * ratio));
  const kernel = buildKernel(ratio);
  const output = new Float32Array(outputLength);
  const last = input.length - 1;

  for (let n = 0; n < outputLength; n++) {
    const position = n / ratio;
    const base = Math.floor(position);
    const frac = position - base;
    const phase = Math.min(PHASES - 1, Math.floor(frac * PHASES));
    const offset = phase * (TAPS + 1);
    let sum = 0;
    const start = base - HALF + 1;
    for (let j = 0; j <= TAPS; j++) {
      const index = start + j;
      if (index < 0) continue;
      if (index > last) break;
      sum += input[index]! * kernel[offset + j]!;
    }
    output[n] = sum;
  }

  return output;
}
