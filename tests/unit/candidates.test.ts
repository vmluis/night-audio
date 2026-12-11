import { describe, expect, it } from "vitest";
import { EnergySeries } from "../../src/audio/energyGate/series";
import { buildCandidates } from "../../src/audio/energyGate/candidates";
import type { Run } from "../../src/audio/energyGate/detector";

const FRAME_SEC = 0.02;

function series(seconds: number, level = (i: number) => -70): EnergySeries {
  const s = new EnergySeries(FRAME_SEC);
  const frames = Math.round(seconds / FRAME_SEC);
  for (let i = 0; i < frames; i++) {
    const db = level(i);
    s.push(db, db + 6);
  }
  return s;
}

function run(startSec: number, endSec: number, peakDb = -30): Run {
  return {
    startFrame: Math.round(startSec / FRAME_SEC),
    endFrame: Math.round(endSec / FRAME_SEC),
    peakDb,
    meanDb: peakDb - 5,
    activeFrames: Math.round((endSec - startSec) / FRAME_SEC),
    powerSum: 1,
  };
}

const options = {
  preContextSec: 5,
  postContextSec: 5,
  maxCandidateSec: 120,
  minCandidateSec: 1,
};

describe("buildCandidates", () => {
  it("adds context around the active region", () => {
    const s = series(60);
    const { candidates } = buildCandidates(s, [run(20, 25)], options, 60);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.activeStart).toBeCloseTo(20, 2);
    expect(candidates[0]!.activeEnd).toBeCloseTo(25, 1);
    expect(candidates[0]!.start).toBeCloseTo(15, 2);
    expect(candidates[0]!.end).toBeCloseTo(30, 1);
  });

  it("clamps context at the start and end of the recording", () => {
    const s = series(30);
    const { candidates } = buildCandidates(s, [run(0.5, 2), run(28, 29.8)], options, 30);
    expect(candidates[0]!.start).toBe(0);
    expect(candidates[1]!.end).toBe(30);
  });

  it("drops candidates shorter than the minimum once context is included", () => {
    const s = series(30);
    const tight = { ...options, preContextSec: 0, postContextSec: 0, minCandidateSec: 1 };
    const dropped = buildCandidates(s, [run(10, 10.2)], tight, 30);
    expect(dropped.candidates).toHaveLength(0);
    expect(dropped.stats.tooShort).toBe(1);

    const kept = buildCandidates(s, [run(10, 10.2)], options, 30);
    expect(kept.candidates).toHaveLength(1);
  });

  it("caps long runs on their loudest window", () => {
    const s = series(300, (i) => {
      const sec = i * FRAME_SEC;
      return sec > 150 && sec < 170 ? -15 : -40;
    });
    const { candidates, stats } = buildCandidates(s, [run(30, 280)], options, 300);
    expect(candidates).toHaveLength(1);
    expect(stats.capped).toBe(1);
    const candidate = candidates[0]!;
    expect(candidate.activeEnd - candidate.activeStart).toBeLessThanOrEqual(120.5);
    // The capped window must still contain the loudest part of the run.
    expect(candidate.activeStart).toBeLessThan(170);
    expect(candidate.activeEnd).toBeGreaterThan(150);
  });

  it("sorts candidates chronologically and ids them", () => {
    const s = series(120);
    const { candidates } = buildCandidates(s, [run(90, 95), run(10, 12)], options, 120);
    expect(candidates[0]!.start).toBeLessThan(candidates[1]!.start);
    expect(candidates[0]!.id).toMatch(/^c\d+-\d+$/);
    expect(candidates[0]!.id).not.toBe(candidates[1]!.id);
  });

  it("produces no candidates when everything was discarded", () => {
    const s = series(60);
    const { candidates } = buildCandidates(s, [], options, 60);
    expect(candidates).toHaveLength(0);
  });
});
