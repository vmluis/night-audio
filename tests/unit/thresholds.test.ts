import { describe, expect, it } from "vitest";
import { EnergySeries } from "../../src/audio/energyGate/series";
import { buildThresholdMap, thresholdAt } from "../../src/audio/energyGate/thresholds";

function seriesFrom(generate: (index: number) => number, seconds = 600, frameSec = 0.02) {
  const series = new EnergySeries(frameSec);
  const frames = Math.round(seconds / frameSec);
  for (let i = 0; i < frames; i++) {
    const db = generate(i);
    series.push(db, db + 6);
  }
  return series;
}

describe("buildThresholdMap", () => {
  it("places hysteresis between enter and exit", () => {
    const series = seriesFrom(() => -70);
    const map = buildThresholdMap(series, { enterDeltaDb: 9, exitDeltaDb: 5, noisePercentile: 0.2 });
    const { enterDb, exitDb } = thresholdAt(map, 10);
    expect(enterDb - exitDb).toBeCloseTo(4, 5);
    expect(enterDb).toBeCloseTo(map.globalFloorDb + 9, 5);
  });

  it("raises the threshold when an air conditioner starts", () => {
    // 5 minutes of quiet, then a constant fan 14 dB louder for 5 minutes.
    const series = seriesFrom((i) => (i < 15_000 ? -72 : -58));
    const map = buildThresholdMap(
      series,
      { enterDeltaDb: 9, exitDeltaDb: 5, noisePercentile: 0.2 },
    );
    const quiet = thresholdAt(map, 1000).enterDb;
    const fan = thresholdAt(map, 20_000).enterDb;
    expect(fan).toBeGreaterThan(quiet + 10);
    // The fan itself must not be reported as an event: its level stays below
    // the raised enter threshold.
    expect(-58).toBeLessThan(fan);
  });

  it("does not let a short event raise its own threshold", () => {
    const series = seriesFrom((i) => (i >= 5000 && i < 5300 ? -20 : -70));
    const map = buildThresholdMap(
      series,
      { enterDeltaDb: 9, exitDeltaDb: 5, noisePercentile: 0.2 },
    );
    expect(thresholdAt(map, 5100).enterDb).toBeLessThan(-50);
  });

  it("caps how far the local floor can drift", () => {
    const series = seriesFrom((i) => (i < 4000 ? -75 : -10), 300);
    const map = buildThresholdMap(
      series,
      { enterDeltaDb: 9, exitDeltaDb: 5, noisePercentile: 0.2, maxLocalRiseDb: 15 },
    );
    expect(map.maxLocalRiseDb).toBeLessThanOrEqual(15.5);
  });

  it("keeps one block for very short recordings", () => {
    const series = seriesFrom(() => -60, 3);
    const map = buildThresholdMap(series, { enterDeltaDb: 9, exitDeltaDb: 5, noisePercentile: 0.2 });
    expect(map.enterDb.length).toBe(1);
  });
});
