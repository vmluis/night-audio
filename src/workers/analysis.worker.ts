/// <reference lib="webworker" />
/**
 * Analysis worker: a thin message shell around the analysis core.
 *
 * Everything expensive happens here — demuxing, decoding, the energy scan and
 * the model. The main thread only receives progress numbers, events, and (on
 * demand) clip blobs. Nothing performs a network request except fetching the
 * already-cached model.
 */

import {
  DEFAULT_OPTIONS,
  type AnalysisOptions,
  type AnalysisProgress,
} from "../types/analysis";
import type { WorkerRequest, WorkerResponse } from "../types/worker";
import { createPcmSource } from "../audio/decode/create";
import { runAnalysis, ANALYSIS_RATE } from "../analysis/analyze";
import { EventClassifier } from "../ml/classifier";
import { browserWasmPaths } from "../ml/runtime/wasmPaths";
import { setWasmPathOverride } from "../ml/models/yamnet";
import { encodeWav, wavFileName } from "../clips/wav";

const ctx = self as unknown as {
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
  postMessage: (message: WorkerResponse, transfer?: Transferable[]) => void;
};

const CLIP_PADDING_SEC = 2;

// Must happen before the first model load; the wasm binary lives in the
// offline asset cache, not on a CDN.
setWasmPathOverride(browserWasmPaths);

let controller: AbortController | null = null;

function describeError(error: unknown): string {
  if (error instanceof DOMException && error.name === "AbortError") {
    return "Analysis cancelled";
  }
  const message = error instanceof Error ? error.message : String(error);
  if (/out of memory|allocation/i.test(message)) {
    return "The device ran out of memory while reading this recording. Try a shorter file.";
  }
  return message;
}

async function analyzeFile(jobId: string, file: File, options: AnalysisOptions): Promise<void> {
  controller = new AbortController();
  const signal = controller.signal;
  const startedAt = performance.now();

  let last: AnalysisProgress = {
    phase: "preparing",
    analyzedSec: 0,
    totalSec: 0,
    progress: 0,
    candidates: 0,
    discardedFraction: 0,
    speedFactor: 0,
    elapsedMs: 0,
    decodeMs: 0,
    gateMs: 0,
    mlMs: 0,
    strip: [],
  };

  const emit = (patch: Partial<AnalysisProgress>) => {
    last = { ...last, ...patch, elapsedMs: performance.now() - startedAt };
    ctx.postMessage({ type: "progress", jobId, progress: last });
  };

  const classifierRef: { current: EventClassifier | null } = { current: null };
  let source;
  try {
    source = await createPcmSource(file);
    emit({ phase: "preparing", progress: 0.01, totalSec: source.info.durationSec });

    const result = await runAnalysis({
      source,
      file,
      options,
      signal,
      classifierFactory: async () => {
        classifierRef.current = await EventClassifier.load();
        return classifierRef.current;
      },
      onReady: (readySource) => {
        ctx.postMessage({ type: "ready", decodeInfo: readySource.info });
      },
      onProgress: emit,
      onEvent: (event) => ctx.postMessage({ type: "event", jobId, event }),
      onPhase: (phase, ms) => {
        if (phase === "decode") emit({ decodeMs: ms });
        if (phase === "gate") emit({ gateMs: ms });
        if (phase === "ml") emit({ mlMs: ms });
      },
    });

    ctx.postMessage({ type: "result", jobId, result });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      ctx.postMessage({ type: "cancelled", jobId });
    } else {
      ctx.postMessage({ type: "error", jobId, message: describeError(error) });
    }
  } finally {
    await classifierRef.current?.dispose().catch(() => {});
    source?.close();
    controller = null;
  }
}

async function makeClip(request: {
  requestId: string;
  file: File;
  startTime: number;
  endTime: number;
}): Promise<void> {
  const source = await createPcmSource(request.file);
  try {
    const start = Math.max(0, request.startTime - CLIP_PADDING_SEC);
    const end = Math.min(source.info.durationSec, request.endTime + CLIP_PADDING_SEC);
    const range = await source.readRange(start, end);
    const blob = encodeWav(range.pcm, range.sampleRate);
    const baseName = request.file.name.replace(/\.[^.]+$/, "") || "clip";
    ctx.postMessage({
      type: "clip",
      requestId: request.requestId,
      blob,
      mimeType: "audio/wav",
      fileName: wavFileName(baseName, request.startTime),
      durationSec: range.pcm.length / range.sampleRate,
    });
  } finally {
    source.close();
  }
}

ctx.onmessage = (event: MessageEvent<WorkerRequest>) => {
  const message = event.data;

  if (message.type === "analyze") {
    controller?.abort();
    const options: AnalysisOptions = {
      ...DEFAULT_OPTIONS,
      ...message.options,
      sampleRate: ANALYSIS_RATE,
    };
    void analyzeFile(message.jobId, message.file, options);
    return;
  }

  if (message.type === "cancel") {
    controller?.abort();
    return;
  }

  if (message.type === "clip") {
    void makeClip(message).catch((error: unknown) => {
      ctx.postMessage({
        type: "error",
        requestId: message.requestId,
        message: describeError(error),
      });
    });
  }
};

export {};
