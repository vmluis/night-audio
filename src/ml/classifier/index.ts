import type { AcousticFeatures } from "../features";
import { extractAcousticFeatures } from "../features";
import { ClassMap } from "../models/classMap";
import { YamnetModel, YAMNET_SAMPLE_RATE, YAMNET_WINDOW } from "../models/yamnet";
import {
  aggregateScores,
  classifyCandidate,
  type ClassificationResult,
} from "./fusion";

/** Copy up to `count` of the loudest 0.96 s windows out of a candidate. */
export function selectEnergyWindows(
  pcm: Float32Array,
  maxWindows: number,
  window = YAMNET_WINDOW,
): Float32Array[] {
  if (pcm.length <= window) {
    const padded = new Float32Array(window);
    const offset = Math.floor((window - pcm.length) / 2);
    padded.set(pcm, Math.max(0, offset));
    return [padded];
  }

  const hop = window / 2;
  const frames = Math.floor((pcm.length - window) / hop) + 1;
  const energies = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    const start = f * hop;
    let sum = 0;
    for (let i = 0; i < window; i += 8) {
      const value = pcm[start + i] ?? 0;
      sum += value * value;
    }
    energies[f] = sum;
  }

  const order = Array.from({ length: frames }, (_, i) => i).sort(
    (a, b) => energies[b]! - energies[a]!,
  );

  const picked: number[] = [];
  for (const frame of order) {
    if (picked.length >= maxWindows) break;
    // Keep windows at least one full window apart so a single transient is not
    // classified three times.
    if (picked.every((other) => Math.abs(other - frame) >= 2)) picked.push(frame);
  }
  picked.sort((a, b) => a - b);

  return picked.map((frame) => pcm.slice(frame * hop, frame * hop + window));
}

export interface ClassifyOptions {
  floorDb: number;
  /** Active region start, seconds relative to the supplied PCM. */
  activeStartSec: number;
  activeEndSec: number;
  maxWindows: number;
}

export interface ClassifiedEvent extends ClassificationResult {
  windowsClassified: number;
  features: AcousticFeatures;
}

export class EventClassifier {
  private constructor(
    private readonly model: YamnetModel,
    private readonly classMap: ClassMap,
  ) {}

  static async load(options: {
    model?: string | ArrayBuffer;
    classMap?: ClassMap;
  } = {}): Promise<EventClassifier> {
    const [model, classMap] = await Promise.all([
      YamnetModel.load(options.model ?? undefined),
      options.classMap ? Promise.resolve(options.classMap) : ClassMap.load(),
    ]);
    return new EventClassifier(model, classMap);
  }

  async classify(pcm: Float32Array, options: ClassifyOptions): Promise<ClassifiedEvent> {
    const windows = selectEnergyWindows(pcm, options.maxWindows);
    const scores: Float32Array[] = [];
    for (const window of windows) {
      const output = await this.model.run(window);
      // 15,360 samples -> exactly one 521-class row.
      const row = output.scores.length >= 521 ? output.scores.slice(0, 521) : output.scores;
      scores.push(row);
    }

    const aggregate = aggregateScores(scores);
    const activeDurationSec = Math.max(
      0.05,
      options.activeEndSec - options.activeStartSec,
    );

    const margin = 0.15;
    const from = Math.max(0, Math.floor((options.activeStartSec - margin) * YAMNET_SAMPLE_RATE));
    const to = Math.min(
      pcm.length,
      Math.ceil((options.activeEndSec + margin) * YAMNET_SAMPLE_RATE),
    );
    const featurePcm = from < to ? pcm.subarray(from, to) : pcm;
    const features = extractAcousticFeatures(featurePcm, YAMNET_SAMPLE_RATE, {
      floorDb: options.floorDb,
    });

    const classification = classifyCandidate({
      aggregate,
      features,
      classMap: this.classMap,
      activeDurationSec,
    });

    return {
      ...classification,
      windowsClassified: windows.length,
      features,
    };
  }

  async dispose(): Promise<void> {
    await this.model.dispose();
  }
}
