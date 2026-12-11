import type { DecodeInfo } from "../../types/analysis";

/** dBFS from a mean-square value (or -120 when effectively silent). */
export function dbFromMeanSquare(meanSquare: number): number {
  if (!(meanSquare > 1e-12)) return -120;
  return 10 * Math.log10(meanSquare);
}

export function rmsDbFromSumOfSquares(sumSq: number, sampleCount: number): number {
  if (sampleCount <= 0) return -120;
  return dbFromMeanSquare(sumSq / sampleCount);
}

export function peakDbFromPeak(peak: number): number {
  if (!(peak > 1e-6)) return -120;
  return 20 * Math.log10(peak);
}

/** Energy of a block of interleaved or planar samples, across all channels. */
export function blockEnergy(
  planes: Float32Array[],
  start: number,
  count: number,
): { rmsDb: number; peakDb: number } {
  let sumSq = 0;
  let peak = 0;
  for (const plane of planes) {
    for (let i = start, end = start + count; i < end; i++) {
      const value = plane[i] ?? 0;
      sumSq += value * value;
      const abs = value < 0 ? -value : value;
      if (abs > peak) peak = abs;
    }
  }
  const n = count * Math.max(1, planes.length);
  return {
    rmsDb: rmsDbFromSumOfSquares(sumSq, n),
    peakDb: peakDbFromPeak(peak),
  };
}

export interface ScanOptions {
  signal?: AbortSignal;
  onProgress?: (analyzedSec: number) => void;
}

export interface ScanResult {
  /** Nominal length of one energy frame, seconds. */
  frameSec: number;
  sampleRate: number;
  channels: number;
}

/**
 * A file the analysis worker can stream twice:
 *  1. `scanEnergy` walks the whole recording without keeping PCM in memory.
 *  2. `readRange` materialises a short, bounded slice (a candidate or a clip).
 */
export interface PcmSource {
  readonly info: DecodeInfo;
  scanEnergy(
    sink: (rmsDb: number, peakDb: number) => void,
    options?: ScanOptions,
  ): Promise<ScanResult>;
  readRange(
    startSec: number,
    endSec: number,
    options?: { signal?: AbortSignal },
  ): Promise<{ pcm: Float32Array; sampleRate: number }>;
  close(): void;
}

export class UnsupportedAudioError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "UnsupportedAudioError";
    this.code = code;
  }
}

export function abortIfNeeded(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException("Analysis cancelled", "AbortError");
}
