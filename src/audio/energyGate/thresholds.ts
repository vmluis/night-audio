import type { AnalysisOptions } from "../../types/analysis";
import {
  buildHistogram,
  clamp,
  estimateNoiseFloor,
  percentileFromHistogram,
  type EnergySeries,
  type FloorEstimate,
} from "./series";

/**
 * A time-varying threshold map.
 *
 * A single global threshold fails when the background changes (an air
 * conditioner switches on at 2am, a fan oscillates, the phone's AGC drifts).
 * We therefore compute a quiet quantile per block and smooth it across
 * neighbouring blocks, so a short event cannot raise its own threshold.
 */
export interface ThresholdMap {
  frameSec: number;
  blockFrames: number;
  /** Enter threshold per block, dBFS. */
  enterDb: Float32Array;
  /** Exit threshold per block (lower: hysteresis), dBFS. */
  exitDb: Float32Array;
  globalFloorDb: number;
  /** Median of the smoothed block floors, for display/diagnostics. */
  medianFloorDb: number;
  /** How much the loudest block floor sits above the global floor. */
  maxLocalRiseDb: number;
  estimate: FloorEstimate;
}

export interface ThresholdOptions
  extends Pick<
    AnalysisOptions,
    "enterDeltaDb" | "exitDeltaDb" | "noisePercentile"
  > {
  /** Length of the local noise estimate. */
  blockSec?: number;
  /** Local floors are never allowed further than this above the global one. */
  maxLocalRiseDb?: number;
}

export function buildThresholdMap(
  series: EnergySeries,
  options: ThresholdOptions,
): ThresholdMap {
  const db = series.db;
  const estimate = estimateNoiseFloor(db, options.noisePercentile);
  const blockSec = options.blockSec ?? 300;
  const maxLocalRiseDb = options.maxLocalRiseDb ?? 15;
  const blockFrames = Math.max(1, Math.round(blockSec / series.frameSec));
  const blockCount = Math.max(1, Math.ceil(series.length / blockFrames));

  const rawFloor = new Float32Array(blockCount);
  for (let block = 0; block < blockCount; block++) {
    const from = block * blockFrames;
    const to = Math.min(series.length, from + blockFrames);
    const hist = buildHistogram(db, from, to);
    // A low quantile of the block: the level the block spends most of its time
    // at, ignoring the events themselves.
    let floor = percentileFromHistogram(hist, 0.1);
    if (!Number.isFinite(floor)) floor = estimate.floorDb;
    rawFloor[block] = floor;
  }

  // Median-of-three smoothing: one loud block cannot move its own threshold.
  const smoothed = new Float32Array(blockCount);
  for (let block = 0; block < blockCount; block++) {
    const prev = rawFloor[Math.max(0, block - 1)]!;
    const current = rawFloor[block]!;
    const next = rawFloor[Math.min(blockCount - 1, block + 1)]!;
    smoothed[block] = median3(prev, current, next);
  }

  const enterDb = new Float32Array(blockCount);
  const exitDb = new Float32Array(blockCount);
  let maxLocalRise = 0;
  for (let block = 0; block < blockCount; block++) {
    const raised = clamp(
      smoothed[block]!,
      estimate.floorDb - 12,
      estimate.floorDb + maxLocalRiseDb,
    );
    const floor = Math.max(estimate.floorDb, raised);
    maxLocalRise = Math.max(maxLocalRise, floor - estimate.floorDb);
    enterDb[block] = floor + options.enterDeltaDb;
    exitDb[block] = floor + options.exitDeltaDb;
  }

  const sorted = Float32Array.from(smoothed).sort();

  return {
    frameSec: series.frameSec,
    blockFrames,
    enterDb,
    exitDb,
    globalFloorDb: estimate.floorDb,
    medianFloorDb: sorted[Math.floor(sorted.length / 2)] ?? estimate.floorDb,
    maxLocalRiseDb: maxLocalRise,
    estimate,
  };
}

function median3(a: number, b: number, c: number): number {
  if (a > b) [a, b] = [b, a];
  if (b > c) [b, c] = [c, b];
  if (a > b) [a, b] = [b, a];
  return b;
}

export function thresholdAt(map: ThresholdMap, frameIndex: number): {
  enterDb: number;
  exitDb: number;
} {
  const block = Math.min(
    map.enterDb.length - 1,
    Math.floor(frameIndex / map.blockFrames),
  );
  return { enterDb: map.enterDb[block]!, exitDb: map.exitDb[block]! };
}
