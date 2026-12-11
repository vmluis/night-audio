import { describe, expect, it } from "vitest";
import {
  buildHistogram,
  dbToBin,
  estimateNoiseFloor,
  percentileFromHistogram,
} from "../../src/audio/energyGate/series";

function constant(value: number, count: number): Float32Array {
  return new Float32Array(count).fill(value);
}

describe("histogram percentile", () => {
  it("bins dB values and reports quantiles", () => {
    const values = Float32Array.from([-80, -70, -60, -50, -40]);
    const hist = buildHistogram(values);
    expect(hist.total).toBe(5);
    expect(percentileFromHistogram(hist, 0.5)).toBeGreaterThan(-60);
    expect(percentileFromHistogram(hist, 0.5)).toBeLessThan(-50);
    expect(dbToBin(-60)).toBe(240);
  });

  it("returns the bin centre, not the bin edge", () => {
    const hist = buildHistogram(constant(-60, 100));
    expect(percentileFromHistogram(hist, 0.5)).toBeCloseTo(-60 + 0.125, 1);
  });
});

describe("estimateNoiseFloor", () => {
  it("finds a stable background", () => {
    const values = constant(-62, 5000);
    const floor = estimateNoiseFloor(values);
    expect(floor.floorDb).toBeCloseTo(-62, 0);
    expect(floor.silentFraction).toBe(0);
  });

  it("is not dragged down by a muted intro", () => {
    // 40% digital silence, then a -55 dB room tone: the floor must stay in the
    // audible band, otherwise every room-tone frame would look like an event.
    const values = new Float32Array(10_000);
    values.fill(-120, 0, 4000);
    values.fill(-55, 4000);
    const floor = estimateNoiseFloor(values, 0.2);
    expect(floor.floorDb).toBeGreaterThan(-65);
    expect(floor.floorDb).toBeLessThan(-45);
  });

  it("tracks a quiet recording", () => {
    const values = new Float32Array(4000);
    for (let i = 0; i < values.length; i++) {
      values[i] = -78 + Math.sin(i / 40) * 1.5;
    }
    const floor = estimateNoiseFloor(values, 0.2);
    expect(floor.floorDb).toBeCloseTo(-79, 0);
  });

  it("clamps implausibly low floors", () => {
    const values = constant(-119, 1000);
    const floor = estimateNoiseFloor(values);
    expect(floor.floorDb).toBeGreaterThanOrEqual(-90);
  });

  it("reports spread for diagnostics", () => {
    const values = new Float32Array(1000);
    for (let i = 0; i < 700; i++) values[i] = -70;
    for (let i = 700; i < 1000; i++) values[i] = -35;
    const floor = estimateNoiseFloor(values);
    expect(floor.spreadDb).toBeGreaterThan(20);
    expect(floor.p90Db).toBeGreaterThan(-40);
  });
});
