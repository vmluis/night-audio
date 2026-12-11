import type { AnalysisOptions, AnalysisProgress, AnalysisResult } from "../types/analysis";
import type { ClipRequestResult, WorkerRequest, WorkerResponse } from "../types/worker";
import type { AudioEvent } from "../types/audio";

export interface AnalysisClientHandlers {
  onReady?: (info: import("../types/analysis").DecodeInfo) => void;
  onProgress?: (progress: AnalysisProgress) => void;
  onEvent?: (event: AudioEvent) => void;
  onResult?: (result: AnalysisResult) => void;
  onError?: (message: string) => void;
  onCancelled?: () => void;
}

export class AnalysisClient {
  private worker: Worker | null = null;
  private handlers: AnalysisClientHandlers = {};
  private clipResolvers = new Map<
    string,
    { resolve: (value: ClipRequestResult) => void; reject: (error: Error) => void }
  >();
  private jobId = "";

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const worker = new Worker(new URL("../workers/analysis.worker.ts", import.meta.url), {
      type: "module",
      name: "analysis",
    });
    worker.onmessage = (event: MessageEvent<WorkerResponse>) => this.handle(event.data);
    worker.onerror = (event) => {
      this.handlers.onError?.(event.message || "The analysis worker crashed.");
    };
    this.worker = worker;
    return worker;
  }

  private handle(message: WorkerResponse): void {
    switch (message.type) {
      case "ready":
        this.handlers.onReady?.(message.decodeInfo);
        break;
      case "progress":
        if (message.jobId === this.jobId) this.handlers.onProgress?.(message.progress);
        break;
      case "event":
        if (message.jobId === this.jobId) this.handlers.onEvent?.(message.event);
        break;
      case "result":
        if (message.jobId === this.jobId) this.handlers.onResult?.(message.result);
        break;
      case "cancelled":
        if (message.jobId === this.jobId) this.handlers.onCancelled?.();
        break;
      case "clip": {
        const pending = this.clipResolvers.get(message.requestId);
        if (pending) {
          this.clipResolvers.delete(message.requestId);
          pending.resolve({
            blob: message.blob,
            mimeType: message.mimeType,
            fileName: message.fileName,
            durationSec: message.durationSec,
          });
        }
        break;
      }
      case "error": {
        if (message.requestId) {
          const pending = this.clipResolvers.get(message.requestId);
          if (pending) {
            this.clipResolvers.delete(message.requestId);
            pending.reject(new Error(message.message));
          }
        } else {
          this.handlers.onError?.(message.message);
        }
        break;
      }
    }
  }

  analyze(
    file: File,
    options: AnalysisOptions,
    handlers: AnalysisClientHandlers,
  ): string {
    this.handlers = handlers;
    this.jobId = `job-${Date.now().toString(36)}`;
    const request: WorkerRequest = { type: "analyze", jobId: this.jobId, file, options };
    this.ensureWorker().postMessage(request);
    return this.jobId;
  }

  cancel(): void {
    this.worker?.postMessage({ type: "cancel" } satisfies WorkerRequest);
  }

  async requestClip(
    file: File,
    startTime: number,
    endTime: number,
  ): Promise<ClipRequestResult> {
    const requestId = `clip-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    const promise = new Promise<ClipRequestResult>((resolve, reject) => {
      this.clipResolvers.set(requestId, { resolve, reject });
    });
    this.ensureWorker().postMessage({
      type: "clip",
      requestId,
      file,
      startTime,
      endTime,
    } satisfies WorkerRequest);
    return promise;
  }

  dispose(): void {
    this.worker?.terminate();
    this.worker = null;
    for (const pending of this.clipResolvers.values()) {
      pending.reject(new Error("The analysis worker was closed."));
    }
    this.clipResolvers.clear();
  }
}
