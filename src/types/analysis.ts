import type { AudioEvent, Candidate } from "./audio";

export interface AnalysisOptions {
  /** Internal analysis rate. 16 kHz matches YAMNet and halves the DSP cost. */
  sampleRate: number;
  /** Energy window length. 20 ms -> 50 values per second. */
  frameMs: number;
  /** Which quantile of the energy histogram is taken as the noise floor. */
  noisePercentile: number;
  /** dB above the noise floor required to open an event. */
  enterDeltaDb: number;
  /** dB above the noise floor required to keep an event open (hysteresis). */
  exitDeltaDb: number;
  /** Runs shorter than this are discarded as clicks/glitches. */
  minActiveMs: number;
  /** A run shorter than this whose crest factor exceeds crestRejectDb is a click. */
  clickMaxMs: number;
  crestRejectDb: number;
  /** Runs separated by less than this are merged into one candidate. */
  mergeGapMs: number;
  /** Context added around a candidate before the ML model sees it. */
  preContextSec: number;
  postContextSec: number;
  /** Hard cap on a single candidate handed to the model. */
  maxCandidateSec: number;
  /** Candidates shorter than this (including context) are dropped. */
  minCandidateSec: number;
  /** Minimum confidence for a non-`other` label. */
  minConfidence: number;
  /** Model windows per candidate (energy-ranked). */
  mlWindowsPerCandidate: number;
  /** When true the worker stops after the energy scan (Phase 1 benchmark). */
  energyOnly: boolean;
}

export const DEFAULT_OPTIONS: AnalysisOptions = {
  sampleRate: 16000,
  frameMs: 20,
  noisePercentile: 0.2,
  enterDeltaDb: 9,
  exitDeltaDb: 5,
  minActiveMs: 250,
  clickMaxMs: 400,
  crestRejectDb: 32,
  mergeGapMs: 700,
  preContextSec: 5,
  postContextSec: 5,
  maxCandidateSec: 120,
  minCandidateSec: 1,
  minConfidence: 0.45,
  mlWindowsPerCandidate: 6,
  energyOnly: false,
};

export type AnalysisPhase =
  | "preparing"
  | "scanning"
  | "gating"
  | "classifying"
  | "done";

export interface AnalysisProgress {
  phase: AnalysisPhase;
  /** Seconds of source audio already scanned by the energy gate. */
  analyzedSec: number;
  totalSec: number;
  /** 0..1 overall (decode+gate is 0..0.9, classification 0.9..1). */
  progress: number;
  candidates: number;
  /** Share of the recording the gate threw away, 0..1. */
  discardedFraction: number;
  /** How many times faster than real time we are scanning. */
  speedFactor: number;
  elapsedMs: number;
  decodeMs: number;
  gateMs: number;
  mlMs: number;
  /** Live energy envelope for the scanning visual, 0..1, ~8 values/sec. */
  strip?: number[];
}

export interface DecodeInfo {
  container: "m4a" | "wav" | "mp3" | "unknown";
  codec: string;
  sampleRate: number;
  channels: number;
  durationSec: number;
  sizeBytes: number;
  /** True when the native WebCodecs decoder was used. */
  hardwareDecode: boolean;
}

export interface AnalysisSummary {
  decodeMs: number;
  gateMs: number;
  mlMs: number;
  totalMs: number;
  candidates: number;
  classifiedCandidates: number;
  inferences: number;
  /** Seconds of audio that reached the model. */
  mlAudioSec: number;
  discardedFraction: number;
  noiseFloorDb: number;
  enterThresholdDb: number;
  decodeInfo: DecodeInfo | null;
  peakHeapBytes?: number;
  options: AnalysisOptions;
}

export interface AnalysisResult {
  id: string;
  fileSignature: string;
  fileName: string;
  fileSize: number;
  durationSec: number;
  createdAt: number;
  events: AudioEvent[];
  candidates: Candidate[];
  summary: AnalysisSummary;
}

export function fileSignature(file: {
  name: string;
  size: number;
  lastModified: number;
}): string {
  return `${file.name}:${file.size}:${file.lastModified}`;
}

export function eventDuration(event: AudioEvent): number {
  return event.endTime - event.startTime;
}
