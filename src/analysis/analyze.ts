import type { AudioEvent } from "../types/audio";
import type {
  AnalysisOptions,
  AnalysisProgress,
  AnalysisResult,
  AnalysisSummary,
} from "../types/analysis";
import type { PcmSource } from "../audio/decode/source";
import { EnergySeries } from "../audio/energyGate/series";
import { buildThresholdMap, type ThresholdMap } from "../audio/energyGate/thresholds";
import { detectRuns, mergeRuns } from "../audio/energyGate/detector";
import { buildCandidates } from "../audio/energyGate/candidates";
import { resampleMono } from "../audio/dsp/resample";
import type { ClassifiedEvent } from "../ml/classifier";

export const ANALYSIS_RATE = 16000;
export const MAX_EVENTS = 24;
const MERGE_SAME_TYPE_SEC = 3;

/**
 * The classifier is injected so the analysis core stays testable and can run in
 * Node (benchmarks) with the same code path as the browser worker.
 */
export interface EventClassifierLike {
  classify(
    pcm: Float32Array,
    options: {
      floorDb: number;
      activeStartSec: number;
      activeEndSec: number;
      maxWindows: number;
    },
  ): Promise<ClassifiedEvent>;
}

export interface RunAnalysisDeps {
  source: PcmSource;
  file: { name: string; size: number; lastModified: number };
  options: AnalysisOptions;
  signal?: AbortSignal;
  classifierFactory?: () => Promise<EventClassifierLike | null>;
  onReady?: (source: PcmSource) => void;
  onProgress?: (progress: Partial<AnalysisProgress>) => void;
  onEvent?: (event: AudioEvent) => void;
  /** Extra timings only the worker needs (model load, etc.). */
  onPhase?: (phase: "decode" | "gate" | "ml", ms: number) => void;
}

function abortIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException("Analysis cancelled", "AbortError");
}

function buildStrip(series: EnergySeries, maxPoints = 360): number[] {
  const length = series.length;
  if (length === 0) return [];
  const stride = Math.max(1, Math.floor(length / maxPoints));
  const values: number[] = [];
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < length; i += stride) {
    const value = series.dbAt(i);
    values.push(value);
    if (value < min) min = value;
    if (value > max) max = value;
  }
  const span = Math.max(6, max - min);
  return values.map((value) => Math.min(1, Math.max(0, (value - min) / span)));
}

function envelopeFor(
  series: EnergySeries,
  start: number,
  end: number,
  floorDb: number,
  points = 28,
): number[] {
  const from = Math.max(0, Math.floor(start / series.frameSec));
  const to = Math.min(series.length, Math.ceil(end / series.frameSec));
  if (to <= from) return [];
  const step = Math.max(1, Math.floor((to - from) / points));
  const values: number[] = [];
  let peak = floorDb + 6;
  for (let i = from; i < to; i += step) {
    const value = series.dbAt(i);
    if (value > peak) peak = value;
    values.push(value);
  }
  const span = Math.max(6, peak - floorDb);
  return values.map((value) => Math.min(1, Math.max(0, (value - floorDb) / span)));
}

function overlapRatio(a: AudioEvent, b: AudioEvent): number {
  const overlap = Math.min(a.endTime, b.endTime) - Math.max(a.startTime, b.startTime);
  if (overlap <= 0) return 0;
  const shortest = Math.min(a.endTime - a.startTime, b.endTime - b.startTime);
  return shortest <= 0 ? 0 : overlap / shortest;
}

/** Join two events of the same type that are less than 3 s apart. */
export function mergeSameType(events: AudioEvent[], gapSec = MERGE_SAME_TYPE_SEC): AudioEvent[] {
  const sorted = [...events].sort((a, b) => a.startTime - b.startTime);
  const merged: AudioEvent[] = [];
  for (const event of sorted) {
    const previous = merged[merged.length - 1];
    if (
      previous &&
      previous.type === event.type &&
      event.startTime - previous.endTime <= gapSec
    ) {
      previous.endTime = Math.max(previous.endTime, event.endTime);
      previous.confidence = Math.max(previous.confidence, event.confidence);
      previous.metadata = {
        ...previous.metadata,
        duration: previous.endTime - previous.startTime,
      };
      continue;
    }
    merged.push({ ...event, metadata: { ...event.metadata } });
  }
  return merged;
}

/** Keep the most informative moments, avoid duplicates, cap the list. */
export function selectBestEvents(
  events: AudioEvent[],
  maxEvents = MAX_EVENTS,
): AudioEvent[] {
  const ranked = [...events].sort(
    (a, b) =>
      b.confidence * (b.endTime - b.startTime) -
      a.confidence * (a.endTime - a.startTime),
  );
  const kept: AudioEvent[] = [];
  for (const event of ranked) {
    if (kept.length >= maxEvents) break;
    if (kept.some((other) => overlapRatio(other, event) > 0.6)) continue;
    kept.push(event);
  }
  return kept.sort((a, b) => a.startTime - b.startTime);
}

export async function runAnalysis(
  deps: RunAnalysisDeps,
): Promise<AnalysisResult> {
  const { source, options, signal, onProgress, onEvent, onReady, onPhase } = deps;
  const file = deps.file;
  const startedAt = performance.now();

  let classifierError: Error | null = null;
  const classifierPromise = deps.classifierFactory
    ? deps.classifierFactory().catch((error: unknown) => {
        classifierError = error instanceof Error ? error : new Error(String(error));
        return null;
      })
    : Promise.resolve(null);

  onReady?.(source);

  const series = new EnergySeries(0.02);
  const totalSec = source.info.durationSec || 1;

  // --- pass 1: decode + energy ---------------------------------------------
  let lastPost = 0;
  const scanStart = performance.now();
  const scan = await source.scanEnergy(
    (rmsDb, peakDb) => series.push(rmsDb, peakDb),
    {
      signal,
      onProgress: (analyzedSec) => {
        const now = performance.now();
        if (now - lastPost < 250) return;
        lastPost = now;
        const elapsed = (now - scanStart) / 1000;
        onProgress?.({
          phase: "scanning",
          analyzedSec,
          totalSec,
          progress: 0.02 + 0.82 * Math.min(1, analyzedSec / totalSec),
          speedFactor: elapsed > 0 ? analyzedSec / elapsed : 0,
          strip: buildStrip(series),
        });
      },
    },
  );
  series.setFrameSec(scan.frameSec);
  const decodeMs = performance.now() - scanStart;
  onPhase?.("decode", decodeMs);
  abortIfAborted(signal);

  // --- pass 2: gate ---------------------------------------------------------
  const gateStart = performance.now();
  onProgress?.({ phase: "gating", progress: 0.85, analyzedSec: totalSec });
  const thresholds: ThresholdMap = buildThresholdMap(series, {
    enterDeltaDb: options.enterDeltaDb,
    exitDeltaDb: options.exitDeltaDb,
    noisePercentile: options.noisePercentile,
  });
  const detected = detectRuns(series, thresholds, {
    minActiveMs: options.minActiveMs,
    clickMaxMs: options.clickMaxMs,
    crestRejectDb: options.crestRejectDb,
  });
  const mergedRuns = mergeRuns(detected.runs, options.mergeGapMs, series.frameSec);
  const { candidates } = buildCandidates(series, mergedRuns, options, totalSec);
  const gateMs = performance.now() - gateStart;
  onPhase?.("gate", gateMs);

  const activeSeconds = mergedRuns.reduce(
    (sum, run) => sum + run.activeFrames * series.frameSec,
    0,
  );
  const discardedFraction = Math.max(0, Math.min(1, 1 - activeSeconds / totalSec));

  onProgress?.({
    phase: "classifying",
    candidates: candidates.length,
    progress: 0.87,
    discardedFraction,
    strip: buildStrip(series),
  });

  abortIfAborted(signal);

  const baseSummary: Omit<AnalysisSummary, "mlMs" | "inferences" | "mlAudioSec"> = {
    decodeMs,
    gateMs,
    totalMs: 0,
    candidates: candidates.length,
    classifiedCandidates: 0,
    discardedFraction,
    noiseFloorDb: thresholds.globalFloorDb,
    enterThresholdDb: thresholds.globalFloorDb + options.enterDeltaDb,
    decodeInfo: source.info,
    options,
  };

  let events: AudioEvent[] = [];
  let mlMs = 0;
  let inferences = 0;
  let mlAudioSec = 0;

  if (!options.energyOnly) {
    const classifier = await classifierPromise;
    if (!classifier) {
      throw new Error(
        "The offline model could not be loaded. " +
          (classifierError ? `${(classifierError as Error).message} ` : "") +
          "Open the app once with a connection and wait for “Offline ready”.",
      );
    }

    const mlStart = performance.now();
    const classified: AudioEvent[] = [];
    const otherEvents: AudioEvent[] = [];

    for (let index = 0; index < candidates.length; index++) {
      abortIfAborted(signal);
      const candidate = candidates[index]!;
      const range = await source.readRange(candidate.start, candidate.end, { signal });
      const pcm =
        range.sampleRate === ANALYSIS_RATE
          ? range.pcm
          : resampleMono(range.pcm, range.sampleRate, ANALYSIS_RATE);
      mlAudioSec += pcm.length / ANALYSIS_RATE;

      const activeStartSec = Math.max(0, candidate.activeStart - candidate.start);
      const activeEndSec = Math.min(
        pcm.length / ANALYSIS_RATE,
        candidate.activeEnd - candidate.start,
      );

      const result = await classifier.classify(pcm, {
        floorDb: thresholds.globalFloorDb,
        activeStartSec,
        activeEndSec,
        maxWindows: options.mlWindowsPerCandidate,
      });
      inferences += result.windowsClassified;

      const activeDuration = candidate.activeEnd - candidate.activeStart;
      let start = candidate.activeStart;
      let end = candidate.activeEnd;
      if (activeDuration < 1.5) {
        const pad = (1.5 - activeDuration) / 2;
        start = Math.max(0, start - pad);
        end = Math.min(series.durationSec, end + pad);
      }

      const event: AudioEvent = {
        id: `ev${index}-${Math.round(start * 1000)}`,
        type: result.type,
        startTime: Number(start.toFixed(3)),
        endTime: Number(end.toFixed(3)),
        confidence: Number(result.confidence.toFixed(3)),
        metadata: {
          peakDb: Number(candidate.peakDb.toFixed(1)),
          rmsDb: Number(candidate.rmsDb.toFixed(1)),
          duration: Number((end - start).toFixed(2)),
          activeDuration: Number(activeDuration.toFixed(2)),
          speechProbability: Number(result.scores.speech.toFixed(3)),
          energyOccupancy: Number(
            Math.min(
              1,
              (candidate.activeFrames * series.frameSec) / Math.max(0.1, activeDuration),
            ).toFixed(2),
          ),
          labels: result.labels,
          windowsClassified: result.windowsClassified,
          envelope: envelopeFor(series, start, end, thresholds.globalFloorDb),
        },
      };

      if (result.type === "other") {
        otherEvents.push(event);
      } else if (result.confidence >= options.minConfidence) {
        classified.push(event);
        onEvent?.(event);
      }

      onProgress?.({
        phase: "classifying",
        candidates: candidates.length,
        progress: 0.87 + 0.12 * ((index + 1) / Math.max(1, candidates.length)),
        analyzedSec: totalSec,
      });
    }

    mlMs = performance.now() - mlStart;
    onPhase?.("ml", mlMs);

    events = mergeSameType(classified);
    if (events.length < 3) {
      // Be useful on a quiet night: show the loudest leftovers as "other"
      // rather than an empty screen.
      const fallback = otherEvents
        .sort((a, b) => b.confidence - a.confidence)
        .slice(0, 3 - events.length)
        .map((event) => ({ ...event, type: "other" as const }));
      events = [...events, ...fallback];
    }
    events = selectBestEvents(events);
  }

  const summary: AnalysisSummary = {
    ...baseSummary,
    mlMs,
    inferences,
    mlAudioSec,
    classifiedCandidates: options.energyOnly ? 0 : candidates.length,
    totalMs: performance.now() - startedAt,
    peakHeapBytes: readHeap(),
  };

  const createdAt = Date.now();
  const result: AnalysisResult = {
    id: `analysis-${createdAt}`,
    fileSignature: `${file.name}:${file.size}:${file.lastModified}`,
    fileName: file.name,
    fileSize: file.size,
    durationSec: totalSec,
    createdAt,
    events,
    candidates,
    summary,
  };

  onProgress?.({
    phase: "done",
    progress: 1,
    analyzedSec: totalSec,
    candidates: candidates.length,
    discardedFraction,
  });

  return result;
}

function readHeap(): number | undefined {
  const perf = performance as unknown as { memory?: { usedJSHeapSize: number } };
  return perf.memory?.usedJSHeapSize;
}
