import type { EnergySeries } from "./series";
import { thresholdAt, type ThresholdMap } from "./thresholds";

/** A contiguous stretch of frames that stayed above the exit threshold. */
export interface Run {
  startFrame: number;
  endFrame: number;
  peakDb: number;
  /** Mean power of the active frames, dB. */
  meanDb: number;
  activeFrames: number;
  /** Total linear power, used when merging runs. */
  powerSum: number;
}

export interface DetectOptions {
  minActiveMs: number;
  clickMaxMs: number;
  crestRejectDb: number;
}

export interface DetectStats {
  rawRuns: number;
  tooShort: number;
  clicks: number;
}

export interface DetectResult {
  runs: Run[];
  stats: DetectStats;
}

/**
 * Two-threshold state machine (hysteresis).
 *
 * A run opens when a frame crosses the enter threshold and only closes when a
 * frame drops below the (lower) exit threshold. That single decision replaces
 * hundreds of micro-candidates per event.
 */
export function detectRuns(
  series: EnergySeries,
  map: ThresholdMap,
  options: DetectOptions,
): DetectResult {
  const runs: Run[] = [];
  const db = series.db;
  const peaks = series.peakDb;
  let open = false;
  let startFrame = 0;
  let lastAbove = 0;
  let peakDb = -120;
  let powerSum = 0;
  let activeFrames = 0;

  const close = () => {
    if (!open) return;
    const meanDb =
      activeFrames > 0 ? 10 * Math.log10(powerSum / activeFrames + 1e-12) : -120;
    runs.push({
      startFrame,
      endFrame: lastAbove,
      peakDb,
      meanDb,
      activeFrames,
      powerSum,
    });
    open = false;
    powerSum = 0;
    activeFrames = 0;
    peakDb = -120;
  };

  for (let i = 0; i < series.length; i++) {
    const { enterDb, exitDb } = thresholdAt(map, i);
    const level = db[i]!;
    const framePeak = peaks[i]!;

    if (!open) {
      if (level >= enterDb) {
        open = true;
        startFrame = i;
        lastAbove = i;
        peakDb = framePeak;
        powerSum = 10 ** (level / 10);
        activeFrames = 1;
      }
    } else if (level >= exitDb) {
      lastAbove = i;
      activeFrames += 1;
      powerSum += 10 ** (level / 10);
      if (framePeak > peakDb) peakDb = framePeak;
    } else {
      close();
    }
  }
  close();

  const stats: DetectStats = { rawRuns: runs.length, tooShort: 0, clicks: 0 };
  const kept: Run[] = [];
  for (const run of runs) {
    const activeMs = run.activeFrames * series.frameSec * 1000;
    if (activeMs < options.minActiveMs) {
      stats.tooShort += 1;
      continue;
    }
    const crest = run.peakDb - run.meanDb;
    if (activeMs < options.clickMaxMs && crest > options.crestRejectDb) {
      stats.clicks += 1;
      continue;
    }
    kept.push(run);
  }

  return { runs: kept, stats };
}

/** Merge runs separated by less than `mergeGapMs` (cough bursts, snores). */
export function mergeRuns(
  runs: Run[],
  mergeGapMs: number,
  frameSec: number,
): Run[] {
  if (runs.length <= 1) return runs.slice();
  const merged: Run[] = [];
  let current = { ...runs[0]! };

  for (let i = 1; i < runs.length; i++) {
    const next = runs[i]!;
    const gapMs = (next.startFrame - current.endFrame - 1) * frameSec * 1000;
    if (gapMs < mergeGapMs) {
      current.endFrame = next.endFrame;
      current.peakDb = Math.max(current.peakDb, next.peakDb);
      current.powerSum += next.powerSum;
      current.activeFrames += next.activeFrames;
      current.meanDb =
        10 * Math.log10(current.powerSum / Math.max(1, current.activeFrames) + 1e-12);
    } else {
      merged.push(current);
      current = { ...next };
    }
  }
  merged.push(current);
  return merged;
}
