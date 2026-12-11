import { describe, expect, it } from "vitest";
import { EnergySeries } from "../../src/audio/energyGate/series";
import { detectRuns, mergeRuns, type Run } from "../../src/audio/energyGate/detector";
import type { ThresholdMap } from "../../src/audio/energyGate/thresholds";

const FRAME_SEC = 0.02;

function map(enterDb: number, exitDb: number): ThresholdMap {
  return {
    frameSec: FRAME_SEC,
    blockFrames: 100_000,
    enterDb: Float32Array.of(enterDb),
    exitDb: Float32Array.of(exitDb),
    globalFloorDb: exitDb - 5,
    medianFloorDb: exitDb - 5,
    maxLocalRiseDb: 0,
    estimate: {
      floorDb: exitDb - 5,
      p10Db: exitDb - 5,
      p50Db: exitDb - 5,
      p90Db: enterDb,
      silentFraction: 0,
      spreadDb: 5,
    },
  };
}

/** Build a series from a list of [seconds, rmsDb, peakDb?] segments. */
function build(segments: Array<[number, number, number?]>): EnergySeries {
  const series = new EnergySeries(FRAME_SEC);
  for (const [seconds, rmsDb, peakDb] of segments) {
    const frames = Math.round(seconds / FRAME_SEC);
    for (let i = 0; i < frames; i++) series.push(rmsDb, peakDb ?? rmsDb + 6);
  }
  return series;
}

const options = { minActiveMs: 250, clickMaxMs: 400, crestRejectDb: 32 };

describe("detectRuns", () => {
  it("finds a single event between quiet stretches", () => {
    const series = build([
      [2, -80],
      [1, -30],
      [2, -80],
    ]);
    const { runs, stats } = detectRuns(series, map(-50, -55), options);
    expect(runs).toHaveLength(1);
    expect(stats.tooShort).toBe(0);
    expect(runs[0]!.startFrame * FRAME_SEC).toBeCloseTo(2, 1);
    expect(runs[0]!.peakDb).toBeGreaterThan(-31);
  });

  it("keeps a run open through a dip above the exit threshold", () => {
    const series = build([
      [1, -80],
      [0.3, -40], // above enter
      [0.4, -52], // between exit and enter: hysteresis holds it open
      [0.3, -40],
      [1, -80],
    ]);
    const { runs } = detectRuns(series, map(-50, -55), options);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.activeFrames).toBeCloseTo(50, 0);
  });

  it("splits when the signal drops below the exit threshold", () => {
    const series = build([
      [1, -80],
      [0.5, -40],
      [1, -80],
      [0.5, -40],
      [1, -80],
    ]);
    const { runs } = detectRuns(series, map(-50, -55), options);
    expect(runs).toHaveLength(2);
  });

  it("rejects single-frame clicks as too short", () => {
    const series = build([
      [1, -80],
      [0.02, -20],
      [1, -80],
    ]);
    const { runs, stats } = detectRuns(series, map(-50, -55), options);
    expect(runs).toHaveLength(0);
    expect(stats.tooShort).toBe(1);
  });

  it("rejects short high-crest events as clicks", () => {
    const series = build([
      [1, -80],
      [0.3, -45, -5], // 40 dB crest, 300 ms
      [1, -80],
    ]);
    const { runs, stats } = detectRuns(series, map(-50, -55), options);
    expect(runs).toHaveLength(0);
    expect(stats.clicks).toBe(1);
  });

  it("keeps a longer high-crest event (a real bang)", () => {
    const series = build([
      [1, -80],
      [0.6, -35, -5],
      [1, -80],
    ]);
    const { runs } = detectRuns(series, map(-50, -55), options);
    expect(runs).toHaveLength(1);
  });

  it("handles silence-only input", () => {
    const series = build([[5, -120]]);
    const { runs } = detectRuns(series, map(-60, -65), options);
    expect(runs).toHaveLength(0);
  });
});

describe("mergeRuns", () => {
  const run = (startSec: number, endSec: number): Run => ({
    startFrame: Math.round(startSec / FRAME_SEC),
    endFrame: Math.round(endSec / FRAME_SEC),
    peakDb: -30,
    meanDb: -35,
    activeFrames: Math.round((endSec - startSec) / FRAME_SEC) + 1,
    powerSum: 1,
  });

  it("merges events separated by less than the gap", () => {
    const merged = mergeRuns([run(0, 1), run(1.5, 2)], 700, FRAME_SEC);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.startFrame).toBe(0);
    expect(merged[0]!.endFrame).toBe(Math.round(2 / FRAME_SEC));
  });

  it("keeps events that are far apart", () => {
    const merged = mergeRuns([run(0, 1), run(3, 4)], 700, FRAME_SEC);
    expect(merged).toHaveLength(2);
  });

  it("merges a chain of close events", () => {
    const merged = mergeRuns([run(0, 0.5), run(0.8, 1.2), run(1.5, 2)], 700, FRAME_SEC);
    expect(merged).toHaveLength(1);
  });
});
