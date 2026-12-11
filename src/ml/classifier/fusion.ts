import type { EventType } from "../../types/audio";
import type { AcousticFeatures } from "../features";
import type { ClassEntry, ClassMap } from "../models/classMap";

export interface Aggregate {
  /** Per-class maximum over the candidate's windows. */
  max: Float32Array;
  /** Per-class mean over the candidate's windows. */
  mean: Float32Array;
  windows: number;
}

export interface CategoryScores {
  talk: number;
  snore: number;
  cough: number;
  noise: number;
  speech: number;
}

export interface ClassificationResult {
  type: EventType;
  confidence: number;
  scores: CategoryScores;
  labels: Array<{ name: string; score: number }>;
  reason: string;
}

export function aggregateScores(windows: Float32Array[], classes = 521): Aggregate {
  const max = new Float32Array(classes);
  const mean = new Float32Array(classes);
  if (windows.length === 0) return { max, mean, windows: 0 };

  for (const scores of windows) {
    const limit = Math.min(classes, scores.length);
    for (let i = 0; i < limit; i++) {
      const value = scores[i] ?? 0;
      if (value > max[i]!) max[i] = value;
      mean[i]! += value;
    }
  }
  for (let i = 0; i < classes; i++) mean[i]! /= windows.length;
  return { max, mean, windows: windows.length };
}

const clamp01 = (value: number) =>
  Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;

/**
 * Noisy-OR over the classes that belong to a category.
 *
 * A single class with a high score already carries the category; several
 * moderate cues compound, which is what we want for "Talk + Conversation" or
 * "Cough + Sneeze".
 */
function categoryScore(scores: Float32Array, entries: ClassEntry[]): number {
  let keep = 1;
  for (const entry of entries) {
    const score = clamp01(scores[entry.index] ?? 0);
    if (score <= 0) continue;
    const contribution = 1 - Math.pow(1 - score, Math.max(0.05, entry.weight));
    keep *= 1 - clamp01(contribution);
  }
  return clamp01(1 - keep);
}

/** Silence/music/hum multiply a category down. */
function applyNegatives(scores: Float32Array, entries: ClassEntry[]): number {
  let keep = 1;
  for (const entry of entries) {
    const score = clamp01(scores[entry.index] ?? 0);
    if (score <= 0) continue;
    keep *= 1 - Math.min(0.98, Math.abs(entry.weight) * score);
  }
  return clamp01(keep);
}

export interface ClassifyInput {
  aggregate: Aggregate;
  features: AcousticFeatures;
  classMap: ClassMap;
  /** Duration of the above-threshold region, seconds. */
  activeDurationSec: number;
}

/**
 * Fuse YAMNet's 521 scores with physical features into one of our five labels.
 *
 * Design bias: when the model and the acoustics disagree, the acoustics usually
 * win for coughs and snoring (the model is weakest there), and the model wins
 * for speech. Anything unconvincing stays `other` on purpose — a wrong label is
 * worse than a vague one.
 */
export function classifyCandidate(input: ClassifyInput): ClassificationResult {
  const { aggregate, features, classMap, activeDurationSec } = input;
  const negatives = applyNegatives(aggregate.max, classMap.negatives());

  const talkModel =
    0.6 * categoryScore(aggregate.max, classMap.positives("possible_night_talk")) +
    0.4 * categoryScore(aggregate.mean, classMap.positives("possible_night_talk"));

  const snoreModel = categoryScore(aggregate.max, classMap.positives("abnormal_snoring"));
  const coughModel = categoryScore(aggregate.max, classMap.positives("cough"));
  const noiseModel = categoryScore(aggregate.max, classMap.positives("loud_noise"));

  const speechIndex = classMap.indexOfName("Speech");
  const conversationIndex = classMap.indexOfName("Conversation");
  const rawSpeech = Math.max(
    speechIndex >= 0 ? aggregate.max[speechIndex]! : 0,
    conversationIndex >= 0 ? aggregate.max[conversationIndex]! : 0,
  );
  const speech = clamp01(0.7 * rawSpeech + 0.3 * talkModel);

  const talk = clamp01(talkModel * negatives);
  const snore = clamp01(snoreModel * (0.4 + 0.6 * negatives));
  const cough = clamp01(coughModel);
  const noise = clamp01(noiseModel);

  const scores: CategoryScores = { talk, snore, cough, noise, speech };

  // --- acoustic support -----------------------------------------------------
  const lowTone =
    clamp01((2000 - features.centroidHz) / 2000) * (0.55 + 0.45 * features.harmonicity);
  const periodSupport = clamp01(
    0.55 * features.periodicity + 0.45 * features.pulsePeriodicity,
  );
  const snoreAcoustic = clamp01(0.45 * lowTone + 0.55 * periodSupport);

  const sharpness = clamp01((70 - features.onsetMs) / 70);
  const crestSupport = clamp01((features.crestDb - 5) / 14);
  const zcrSupport = clamp01((features.zcr - 0.02) / 0.14);
  const transient = clamp01(sharpness * crestSupport * zcrSupport);

  const loud = clamp01((features.peakDb + 45) / 40);
  const novelty = clamp01((features.peakDb - features.envP50Db) / 18);

  const options: Array<{ type: EventType; confidence: number; reason: string }> = [];

  // Night talk: sustained, speech-like, not mostly silence.
  if (activeDurationSec >= 1.2 && features.silenceRatio <= 0.8) {
    const confidence = clamp01(
      0.45 * talk + 0.35 * speech + 0.2 * (1 - features.silenceRatio),
    );
    if (confidence >= 0.42 && speech >= 0.2) {
      options.push({
        type: "possible_night_talk",
        confidence,
        reason: `speech=${speech.toFixed(2)} talk=${talk.toFixed(2)}`,
      });
    }
  }

  // Snoring: low, periodic, not speech.
  if (activeDurationSec >= 0.4 && speech <= 0.55) {
    const confidence = clamp01(
      0.4 * snore + 0.4 * snoreAcoustic + 0.2 * Math.min(1, activeDurationSec / 3),
    );
    if (confidence >= 0.4 && snoreAcoustic >= 0.25) {
      options.push({
        type: "abnormal_snoring",
        confidence,
        reason: `snore=${snore.toFixed(2)} periodic=${snoreAcoustic.toFixed(2)}`,
      });
    }
  }

  // Cough: a sharp, brief, broadband transient.
  if (activeDurationSec <= 1.5 && features.peakDb >= -40) {
    const durationFit = activeDurationSec >= 0.1 && activeDurationSec <= 1.0 ? 1 : 0.55;
    const confidence = clamp01(
      0.55 * cough + 0.45 * transient * durationFit,
    );
    if (confidence >= 0.42) {
      options.push({
        type: "cough",
        confidence,
        reason: `cough=${cough.toFixed(2)} transient=${transient.toFixed(2)}`,
      });
    }
  }

  // Loud noise: genuinely loud, or a big jump above the local background.
  {
    const confidence = clamp01(0.4 * noise + 0.6 * Math.max(loud, novelty));
    if ((features.peakDb >= -30 || novelty >= 0.75) && confidence >= 0.5) {
      options.push({
        type: "loud_noise",
        confidence,
        reason: `peak=${features.peakDb.toFixed(0)}dB novelty=${novelty.toFixed(2)}`,
      });
    }
  }

  // Prefer a specific label over "loud noise" when both pass: a cough is not
  // just a loud noise.
  const priority: EventType[] = ["cough", "possible_night_talk", "abnormal_snoring", "loud_noise"];
  options.sort((a, b) => {
    const pa = priority.indexOf(a.type);
    const pb = priority.indexOf(b.type);
    if (a.confidence === b.confidence) return pa - pb;
    return b.confidence - a.confidence;
  });

  const best = options[0];
  if (!best) {
    return {
      type: "other",
      confidence: clamp01(Math.max(talk, snore, cough, noise) * 0.5),
      scores,
      labels: classMap.topLabels(aggregate.max, 3),
      reason: "no category passed its gate",
    };
  }

  return {
    type: best.type,
    confidence: best.confidence,
    scores,
    labels: classMap.topLabels(aggregate.max, 4),
    reason: best.reason,
  };
}
