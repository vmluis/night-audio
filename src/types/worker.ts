import type {
  AnalysisOptions,
  AnalysisProgress,
  AnalysisResult,
  DecodeInfo,
} from "./analysis";
import type { AudioEvent } from "./audio";

/** Everything the main thread sends to the analysis worker. */
export type WorkerRequest =
  | {
      type: "analyze";
      jobId: string;
      file: File;
      options: AnalysisOptions;
    }
  | { type: "cancel" }
  | {
      type: "clip";
      requestId: string;
      file: File;
      startTime: number;
      endTime: number;
    };

/** Everything the analysis worker sends back. */
export type WorkerResponse =
  | { type: "ready"; decodeInfo: DecodeInfo }
  | { type: "progress"; jobId: string; progress: AnalysisProgress }
  | { type: "event"; jobId: string; event: AudioEvent }
  | { type: "result"; jobId: string; result: AnalysisResult }
  | {
      type: "clip";
      requestId: string;
      blob: Blob;
      mimeType: string;
      fileName: string;
      durationSec: number;
    }
  | { type: "cancelled"; jobId: string }
  | { type: "error"; jobId?: string; requestId?: string; message: string };

export interface ClipRequestResult {
  blob: Blob;
  mimeType: string;
  fileName: string;
  durationSec: number;
}
