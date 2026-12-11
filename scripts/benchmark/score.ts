import { existsSync, readFileSync } from "node:fs";
import type { AudioEvent, EventType } from "../../src/types/audio";

export interface TruthEvent {
  type: EventType;
  start: number;
  end: number;
  kind: string;
  expected: "detect" | "ignore";
  note?: string;
}

export interface Truth {
  scenario: string;
  durationSec: number;
  events: TruthEvent[];
}

export interface Match {
  truth: TruthEvent;
  event?: AudioEvent;
}

export interface Score {
  truthDetect: number;
  truthIgnore: number;
  truePositives: number;
  falseNegatives: number;
  falsePositives: number;
  ignoreHits: number;
  precision: number;
  recall: number;
  categoryAccuracy: number;
  meanStartErrorSec: number;
  matches: Match[];
  unmatchedEvents: AudioEvent[];
}

export function loadTruth(audioPath: string): Truth | null {
  const candidate = audioPath.replace(/\.[^.]+$/, ".truth.json");
  if (!existsSync(candidate)) return null;
  try {
    return JSON.parse(readFileSync(candidate, "utf8")) as Truth;
  } catch {
    return null;
  }
}

/**
 * A detection counts for a truth event when it overlaps it and starts within
 * `toleranceSec`. The gate deliberately pads candidates, and events are clipped
 * to the above-threshold region, so ~1 s of slop is normal.
 */
export function scoreEvents(
  events: AudioEvent[],
  truth: Truth,
  toleranceSec = 2,
): Score {
  const detect = truth.events.filter((event) => event.expected === "detect");
  const ignore = truth.events.filter((event) => event.expected === "ignore");
  const used = new Set<number>();

  const matches: Match[] = [];
  let truePositives = 0;
  let categoryHits = 0;
  let errorSum = 0;

  for (const event of detect) {
    let best: { index: number; event: AudioEvent } | null = null;
    let bestDistance = Infinity;
    events.forEach((detection, index) => {
      if (used.has(index)) return;
      const overlap = Math.min(detection.endTime, event.end) - Math.max(detection.startTime, event.start);
      const distance = Math.abs(detection.startTime - event.start);
      if (overlap > 0 && distance <= toleranceSec && distance < bestDistance) {
        best = { index, event: detection };
        bestDistance = distance;
      }
    });
    if (best) {
      const found = best as { index: number; event: AudioEvent };
      used.add(found.index);
      truePositives += 1;
      if (found.event.type === event.type) categoryHits += 1;
      errorSum += bestDistance;
      matches.push({ truth: event, event: found.event });
    } else {
      matches.push({ truth: event });
    }
  }

  const unmatchedEvents = events.filter((_, index) => !used.has(index));
  const ignoreHits = ignore.filter((event) =>
    events.some(
      (detection) =>
        Math.min(detection.endTime, event.end) - Math.max(detection.startTime, event.start) > 0,
    ),
  ).length;

  const falsePositives = unmatchedEvents.length;
  const precision =
    truePositives + falsePositives === 0 ? 0 : truePositives / (truePositives + falsePositives);
  const recall = detect.length === 0 ? 1 : truePositives / detect.length;

  return {
    truthDetect: detect.length,
    truthIgnore: ignore.length,
    truePositives,
    falseNegatives: detect.length - truePositives,
    falsePositives,
    ignoreHits,
    precision,
    recall,
    categoryAccuracy: truePositives === 0 ? 0 : categoryHits / truePositives,
    meanStartErrorSec: truePositives === 0 ? 0 : errorSum / truePositives,
    matches,
    unmatchedEvents,
  };
}

export function formatScore(score: Score): string[] {
  const lines = [
    `Recall: ${score.truePositives}/${score.truthDetect}  (${(score.recall * 100).toFixed(0)}%)   ` +
      `Precision: ${(score.precision * 100).toFixed(0)}%   ` +
      `Category: ${(score.categoryAccuracy * 100).toFixed(0)}%`,
    `False positives: ${score.falsePositives}   ` +
      `Ignored events detected: ${score.ignoreHits}/${score.truthIgnore}   ` +
      `Mean start error: ${score.meanStartErrorSec.toFixed(2)} s`,
  ];
  for (const match of score.matches) {
    if (match.event) {
      const delta = match.event.startTime - match.truth.start;
      const flag = match.event.type === match.truth.type ? " " : "~";
      lines.push(
        `  ${flag} ${match.truth.kind.padEnd(12)} truth ${match.truth.start.toFixed(1).padStart(7)}s → ` +
          `${match.event.type.padEnd(19)} ${match.event.startTime.toFixed(1).padStart(7)}s ` +
          `(${delta >= 0 ? "+" : ""}${delta.toFixed(1)}s, conf ${match.event.confidence.toFixed(2)})`,
      );
    } else {
      lines.push(`  ✗ MISS ${match.truth.kind.padEnd(12)} truth ${match.truth.start.toFixed(1)}s`);
    }
  }
  for (const event of score.unmatchedEvents) {
    lines.push(
      `  + extra ${event.type} ${event.startTime.toFixed(1)}s–${event.endTime.toFixed(1)}s ` +
        `(conf ${event.confidence.toFixed(2)})`,
    );
  }
  return lines;
}
