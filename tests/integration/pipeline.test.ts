import { describe, expect, it } from "vitest";
import { getScenario, synthesizeScenario } from "../../scripts/synthetic/index";
import { encodeWav } from "../../src/clips/wav";
import { WavSource } from "../../src/audio/decode/wav";
import { runAnalysis, mergeSameType, selectBestEvents } from "../../src/analysis/analyze";
import { DEFAULT_OPTIONS, type AnalysisOptions } from "../../src/types/analysis";
import { extractAcousticFeatures } from "../../src/ml/features";
import type { EventClassifierLike } from "../../src/analysis/analyze";
import type { AudioEvent } from "../../src/types/audio";

function buildFixture(seconds = 60) {
  const scenario = getScenario("smoke", seconds);
  const synth = synthesizeScenario(scenario);
  const blob = encodeWav(synth.pcm, synth.sampleRate);
  return { scenario, blob, sampleRate: synth.sampleRate };
}

/** Stand-in for YAMNet: returns a fixed label so the pipeline is deterministic. */
const stubClassifier: EventClassifierLike = {
  async classify(pcm, options) {
    const features = extractAcousticFeatures(pcm, 16000, { floorDb: options.floorDb });
    return {
      type: "loud_noise",
      confidence: 0.8,
      scores: { talk: 0, snore: 0, cough: 0, noise: 0.8, speech: 0.02 },
      labels: [{ name: "Bang", score: 0.8 }],
      reason: "stub",
      windowsClassified: 2,
      features,
    };
  },
};

const options: AnalysisOptions = { ...DEFAULT_OPTIONS, mlWindowsPerCandidate: 2 };

describe("end-to-end analysis (synthetic audio)", () => {
  it("finds the known events and ignores clicks", async () => {
    const { scenario, blob } = buildFixture(60);
    const source = await WavSource.create(blob);

    const result = await runAnalysis({
      source,
      file: { name: "smoke.wav", size: blob.size, lastModified: 0 },
      options,
      classifierFactory: async () => stubClassifier,
    });

    const detect = scenario.events.filter((event) => event.expected === "detect");
    expect(detect.length).toBe(3);

    // Every known event must produce a candidate whose active region overlaps it.
    for (const event of detect) {
      const matches = result.candidates.filter(
        (candidate) =>
          candidate.activeStart < event.end + 1 && candidate.activeEnd > event.start - 1,
      );
      expect(matches.length, `no candidate for ${event.kind} at ${event.start}s`).toBeGreaterThan(0);
    }

    // The click and the sub-threshold rustle must not become candidates.
    const click = scenario.events.find((event) => event.kind === "click")!;
    const clickCandidates = result.candidates.filter(
      (candidate) =>
        candidate.activeStart < click.end + 0.5 && candidate.activeEnd > click.start - 0.5,
    );
    expect(clickCandidates).toHaveLength(0);

    expect(result.candidates.length).toBeLessThanOrEqual(5);
    expect(result.events.length).toBeGreaterThanOrEqual(3);
    expect(result.summary.discardedFraction).toBeGreaterThan(0.9);
    expect(result.summary.inferences).toBeGreaterThan(0);
    expect(result.summary.totalMs).toBeGreaterThanOrEqual(0);
    expect(result.summary.decodeInfo?.container).toBe("wav");
  });

  it("extracts a clip for an event without touching the rest of the file", async () => {
    const { blob } = buildFixture(60);
    const source = await WavSource.create(blob);
    const result = await runAnalysis({
      source,
      file: { name: "smoke.wav", size: blob.size, lastModified: 0 },
      options,
      classifierFactory: async () => stubClassifier,
    });

    const event = result.events[0]!;
    const clip = await source.readRange(event.startTime - 2, event.endTime + 2);
    expect(clip.pcm.length).toBeGreaterThan(16000);
    expect(clip.pcm.length).toBeLessThan(16000 * 30);
    let peak = 0;
    for (const value of clip.pcm) peak = Math.max(peak, Math.abs(value));
    expect(peak).toBeGreaterThan(0.05);

    const wav = encodeWav(clip.pcm, clip.sampleRate);
    expect(wav.size).toBe(44 + clip.pcm.length * 2);
  });

  it("stops cleanly when cancelled", async () => {
    const { blob } = buildFixture(60);
    const source = await WavSource.create(blob);
    const controller = new AbortController();
    controller.abort();
    await expect(
      runAnalysis({
        source,
        file: { name: "smoke.wav", size: blob.size, lastModified: 0 },
        options,
        signal: controller.signal,
        classifierFactory: async () => stubClassifier,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  it("report zero candidates for silence-only audio", async () => {
    const scenario = getScenario("silence-only", 30);
    const synth = synthesizeScenario(scenario);
    const blob = encodeWav(synth.pcm, synth.sampleRate);
    const source = await WavSource.create(blob);
    const result = await runAnalysis({
      source,
      file: { name: "silence.wav", size: blob.size, lastModified: 0 },
      options,
      classifierFactory: async () => stubClassifier,
    });
    expect(result.candidates).toHaveLength(0);
    expect(result.events).toHaveLength(0);
  });
});

describe("event post-processing", () => {
  const event = (type: AudioEvent["type"], start: number, end: number, confidence = 0.7): AudioEvent => ({
    id: `${type}-${start}`,
    type,
    startTime: start,
    endTime: end,
    confidence,
  });

  it("merges same-type events within three seconds", () => {
    const merged = mergeSameType([
      event("cough", 10, 11),
      event("cough", 13, 14),
      event("loud_noise", 20, 21),
    ]);
    expect(merged).toHaveLength(2);
    expect(merged[0]!.endTime).toBe(14);
    expect(merged[1]!.type).toBe("loud_noise");
  });

  it("does not merge different types", () => {
    const merged = mergeSameType([event("cough", 10, 11), event("possible_night_talk", 11.5, 14)]);
    expect(merged).toHaveLength(2);
  });

  it("drops heavily overlapping duplicates and caps the list", () => {
    const events = Array.from({ length: 40 }, (_, i) =>
      event("loud_noise", i * 2, i * 2 + 5, 0.5 + (i % 10) / 20),
    );
    const best = selectBestEvents(events, 24);
    expect(best.length).toBeLessThanOrEqual(24);
    // Chronological throughout.
    for (let i = 1; i < best.length; i++) {
      expect(best[i]!.startTime).toBeGreaterThanOrEqual(best[i - 1]!.startTime);
    }
  });
});
