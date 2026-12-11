import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  aggregateScores,
  classifyCandidate,
  type Aggregate,
} from "../../src/ml/classifier/fusion";
import { ClassMap, type ClassEntry } from "../../src/ml/models/classMap";
import type { AcousticFeatures } from "../../src/ml/features";

const entries = JSON.parse(
  readFileSync(new URL("../../public/models/yamnet/v1/class-map.json", import.meta.url), "utf8"),
) as ClassEntry[];
const classMap = new ClassMap(entries);

function indexOf(name: string): number {
  return entries.find((entry) => entry.name === name)?.index ?? -1;
}

function aggregateWith(scores: Record<string, number>): Aggregate {
  const values = new Float32Array(521);
  for (const [name, value] of Object.entries(scores)) {
    const index = indexOf(name);
    if (index >= 0) values[index] = value;
  }
  return { max: values, mean: values, windows: 3 };
}

const baseFeatures: AcousticFeatures = {
  durationSec: 4,
  rmsDb: -40,
  peakDb: -20,
  crestDb: 20,
  zcr: 0.12,
  centroidHz: 1800,
  flatness: 0.3,
  lowBandRatio: 0.1,
  silenceRatio: 0.1,
  onsetMs: 200,
  periodicity: 0.1,
  pulsePeriodicity: 0.1,
  harmonicity: 0.1,
  envP10Db: -60,
  envP50Db: -45,
  envP90Db: -30,
  envVariationDb: 30,
};

describe("aggregateScores", () => {
  it("computes max and mean across windows", () => {
    const a = new Float32Array(521);
    const b = new Float32Array(521);
    a[3] = 0.4;
    a[7] = 0.9;
    b[3] = 0.8;
    const aggregate = aggregateScores([a, b]);
    expect(aggregate.max[3]).toBeCloseTo(0.8);
    expect(aggregate.mean[3]).toBeCloseTo(0.6);
    expect(aggregate.max[7]).toBeCloseTo(0.9);
    expect(aggregate.windows).toBe(2);
  });

  it("survives empty input", () => {
    const aggregate = aggregateScores([]);
    expect(aggregate.windows).toBe(0);
    expect(aggregate.max.every((value) => value === 0)).toBe(true);
  });
});

describe("classifyCandidate", () => {
  it("labels clear speech as possible night talk", () => {
    const result = classifyCandidate({
      aggregate: aggregateWith({ Speech: 0.85, Conversation: 0.9, Music: 0.02 }),
      features: { ...baseFeatures, durationSec: 5, silenceRatio: 0.1 },
      classMap,
      activeDurationSec: 5,
    });
    expect(result.type).toBe("possible_night_talk");
    expect(result.confidence).toBeGreaterThan(0.5);
  });

  it("labels a low periodic rumble as abnormal snoring", () => {
    const result = classifyCandidate({
      aggregate: aggregateWith({ Snoring: 0.8, Wheeze: 0.2, Speech: 0.01 }),
      features: {
        ...baseFeatures,
        centroidHz: 160,
        lowBandRatio: 0.7,
        harmonicity: 0.7,
        periodicity: 0.6,
        pulsePeriodicity: 0.5,
        silenceRatio: 0.2,
      },
      classMap,
      activeDurationSec: 6,
    });
    expect(result.type).toBe("abnormal_snoring");
  });

  it("labels a sharp transient with cough evidence as a cough", () => {
    const result = classifyCandidate({
      aggregate: aggregateWith({ Cough: 0.75, Speech: 0.02 }),
      features: {
        ...baseFeatures,
        durationSec: 0.5,
        crestDb: 20,
        zcr: 0.2,
        onsetMs: 10,
        peakDb: -18,
      },
      classMap,
      activeDurationSec: 0.5,
    });
    expect(result.type).toBe("cough");
  });

  it("labels a very loud short bang as loud noise", () => {
    const result = classifyCandidate({
      aggregate: aggregateWith({ Bang: 0.7, Speech: 0.01 }),
      features: { ...baseFeatures, durationSec: 0.4, peakDb: -3, onsetMs: 10, silenceRatio: 0.5 },
      classMap,
      activeDurationSec: 0.4,
    });
    expect(result.type).toBe("loud_noise");
  });

  it("returns other when nothing is convincing", () => {
    const result = classifyCandidate({
      aggregate: aggregateWith({ Speech: 0.05, Music: 0.6 }),
      features: { ...baseFeatures, silenceRatio: 0.9, peakDb: -60 },
      classMap,
      activeDurationSec: 4,
    });
    expect(result.type).toBe("other");
    expect(result.confidence).toBeLessThan(0.5);
  });

  it("does not call two seconds of talking at 3am snoring", () => {
    const result = classifyCandidate({
      aggregate: aggregateWith({ Speech: 0.8, Conversation: 0.9, Snoring: 0.3 }),
      features: { ...baseFeatures, centroidHz: 200, periodicity: 0.5, harmonicity: 0.6 },
      classMap,
      activeDurationSec: 2,
    });
    expect(result.type).not.toBe("abnormal_snoring");
  });

  it("is deterministic", () => {
    const input = {
      aggregate: aggregateWith({ Speech: 0.6, Conversation: 0.5 }),
      features: baseFeatures,
      classMap,
      activeDurationSec: 3,
    };
    const first = classifyCandidate(input);
    const second = classifyCandidate(input);
    expect(second).toEqual(first);
  });
});
