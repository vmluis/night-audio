/**
 * Demo mode — ?demo=1
 *
 * Replays a scripted nine-hour analysis so the interface can be reviewed
 * without a real recording, without the worker, and without any audio file.
 * This module is only ever reached through a dynamic import from App when the
 * `demo` search param is present; it is not part of the normal path.
 *
 * Optional `&step=home|analyzing|classifying|results|player|empty|error`
 * freezes the replay at a useful point for screenshots.
 */

import type { AnalysisClientHandlers } from "../lib/analysisClient";
import type {
  AnalysisProgress,
  AnalysisResult,
  DecodeInfo,
} from "../types/analysis";
import { DEFAULT_OPTIONS } from "../types/analysis";
import type { AudioEvent, Candidate, EventType } from "../types/audio";
import type { ClipRequestResult } from "../types/worker";
import { formatClock } from "../lib/format";
import type { RecordingInfo } from "./types";

export type DemoStep =
  | "auto"
  | "home"
  | "analyzing"
  | "classifying"
  | "results"
  | "player"
  | "empty"
  | "error";

const STEPS: DemoStep[] = [
  "auto",
  "home",
  "analyzing",
  "classifying",
  "results",
  "player",
  "empty",
  "error",
];

export function readDemoStep(): DemoStep {
  const raw = new URLSearchParams(window.location.search).get("step");
  return STEPS.includes(raw as DemoStep) ? (raw as DemoStep) : "auto";
}

export interface DemoController {
  step: DemoStep;
  recording: RecordingInfo;
  openFirstEvent: boolean;
  featuredEventId: string | null;
  start: (handlers: AnalysisClientHandlers) => void;
  stop: () => void;
  requestClip: (startSec: number, endSec: number) => Promise<ClipRequestResult>;
  dispose: () => void;
}

const TOTAL_SEC = 9 * 3600 + 3 * 60 + 42;
const GATE_MS = 26_000;
const CLASSIFY_MS = 8_000;
const STRIP_RATE = 2;
const TOTAL_CANDIDATES = 37;

const RECORDING: RecordingInfo = {
  name: "20261210 231842.m4a",
  size: 287_432_112,
  lastModified: Date.UTC(2026, 11, 10, 23, 18, 42),
  durationSec: TOTAL_SEC,
};

const DECODE_INFO: DecodeInfo = {
  container: "m4a",
  codec: "mp4a.40.2",
  sampleRate: 48_000,
  channels: 2,
  durationSec: TOTAL_SEC,
  sizeBytes: RECORDING.size,
  hardwareDecode: true,
};

interface DemoSpec {
  type: EventType;
  start: number;
  dur: number;
  confidence: number;
  peakDb: number;
}

const SPECS: DemoSpec[] = [
  { type: "abnormal_snoring", start: 1152, dur: 46, confidence: 0.91, peakDb: -6.4 },
  { type: "loud_noise", start: 1895, dur: 9, confidence: 0.72, peakDb: -4.8 },
  { type: "abnormal_snoring", start: 2614, dur: 38, confidence: 0.88, peakDb: -7.2 },
  { type: "cough", start: 3390, dur: 6, confidence: 0.81, peakDb: -8.9 },
  { type: "possible_night_talk", start: 4108, dur: 14, confidence: 0.76, peakDb: -11.3 },
  { type: "abnormal_snoring", start: 5102, dur: 52, confidence: 0.93, peakDb: -5.9 },
  { type: "loud_noise", start: 6144, dur: 12, confidence: 0.79, peakDb: -5.2 },
  { type: "abnormal_snoring", start: 7042, dur: 34, confidence: 0.9, peakDb: -6.8 },
  { type: "possible_night_talk", start: 8048, dur: 18, confidence: 0.87, peakDb: -10.1 },
  { type: "cough", start: 8705, dur: 7, confidence: 0.84, peakDb: -9.4 },
  { type: "abnormal_snoring", start: 9328, dur: 41, confidence: 0.92, peakDb: -6.1 },
  { type: "loud_noise", start: 10_310, dur: 14, confidence: 0.7, peakDb: -4.6 },
  { type: "possible_night_talk", start: 11_260, dur: 22, confidence: 0.79, peakDb: -10.8 },
  { type: "abnormal_snoring", start: 12_190, dur: 28, confidence: 0.86, peakDb: -7.5 },
  { type: "cough", start: 13_045, dur: 5, confidence: 0.77, peakDb: -9.9 },
  { type: "loud_noise", start: 14_080, dur: 16, confidence: 0.82, peakDb: -4.9 },
  { type: "abnormal_snoring", start: 15_110, dur: 44, confidence: 0.95, peakDb: -5.4 },
  { type: "possible_night_talk", start: 16_040, dur: 12, confidence: 0.71, peakDb: -12.2 },
  { type: "loud_noise", start: 17_120, dur: 8, confidence: 0.75, peakDb: -6.2 },
  { type: "abnormal_snoring", start: 18_010, dur: 36, confidence: 0.89, peakDb: -6.7 },
  { type: "cough", start: 19_160, dur: 6, confidence: 0.8, peakDb: -10.4 },
  { type: "abnormal_snoring", start: 20_390, dur: 31, confidence: 0.9, peakDb: -7.1 },
  { type: "other", start: 21_510, dur: 13, confidence: 0.68, peakDb: -15.6 },
  { type: "possible_night_talk", start: 22_620, dur: 16, confidence: 0.83, peakDb: -10.9 },
  { type: "abnormal_snoring", start: 23_870, dur: 29, confidence: 0.87, peakDb: -7.8 },
];

const FEATURED_INDEX = SPECS.findIndex((spec) => spec.start === 8048);

/* ------------------------------------------------------------------ */
/* Deterministic synthesis                                             */
/* ------------------------------------------------------------------ */

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function eventEnvelope(spec: DemoSpec, seed: number): number[] {
  const random = mulberry32(seed);
  const count = Math.max(16, Math.min(48, Math.round(spec.dur * 1.1)));
  const points: number[] = [];

  for (let index = 0; index < count; index += 1) {
    const t = index / (count - 1);
    const shape = Math.sin(Math.PI * Math.pow(t, 0.85));

    let movement: number;
    switch (spec.type) {
      case "abnormal_snoring":
        movement =
          0.3 + 0.7 * (0.5 + 0.5 * Math.cos(t * Math.PI * 13 + 0.4));
        break;
      case "possible_night_talk":
        movement =
          0.22 + 0.78 * Math.abs(Math.sin(t * Math.PI * 16 + 1)) ** 1.6;
        break;
      case "cough":
        movement =
          t < 0.16
            ? 0.5 + t * 3
            : Math.max(0.1, 1 - (t - 0.16) * 1.15) *
              (0.8 + 0.2 * Math.cos(t * Math.PI * 22));
        break;
      case "loud_noise":
        movement = 0.55 + 0.45 * Math.abs(Math.sin(t * Math.PI * 7));
        break;
      default:
        movement = 0.4 + 0.35 * Math.abs(Math.sin(t * Math.PI * 5));
    }

    const value = Math.max(
      0.04,
      Math.min(1, shape * movement * 0.96 + (random() - 0.5) * 0.18),
    );
    points.push(Math.round(value * 100) / 100);
  }

  return points;
}

const EVENTS: AudioEvent[] = SPECS.map((spec, index) => ({
  id: `demo-${index + 1}`,
  type: spec.type,
  startTime: spec.start,
  endTime: spec.start + spec.dur,
  confidence: spec.confidence,
  metadata: {
    peakDb: spec.peakDb,
    rmsDb: spec.peakDb - 14 - (index % 5),
    duration: spec.dur,
    activeDuration: Math.round(spec.dur * 0.72),
    energyOccupancy: Math.round((0.52 + ((index * 7) % 30) / 100) * 100) / 100,
    windowsClassified: 6,
    envelope: eventEnvelope(spec, 9000 + index * 31),
  },
}));

const CANDIDATES: Candidate[] = [
  ...EVENTS.map((event, index) => ({
    id: `demo-candidate-${index + 1}`,
    activeStart: event.startTime,
    activeEnd: event.endTime,
    start: Math.max(0, event.startTime - 5),
    end: Math.min(TOTAL_SEC, event.endTime + 5),
    peakDb: event.metadata?.peakDb ?? -8,
    rmsDb: event.metadata?.rmsDb ?? -22,
    activeFrames: Math.round((event.endTime - event.startTime) * 50 * 0.72),
  })),
  ...Array.from({ length: TOTAL_CANDIDATES - EVENTS.length }, (_, index) => {
    const start = 2900 + index * 1470;
    return {
      id: `demo-click-${index + 1}`,
      activeStart: start,
      activeEnd: start + 1.2,
      start: start - 5,
      end: start + 6.2,
      peakDb: -18.4 - (index % 6),
      rmsDb: -34 - (index % 5),
      activeFrames: 24,
    };
  }),
];

const SUMMARY: AnalysisResult["summary"] = {
  decodeMs: 4120,
  gateMs: 22_480,
  mlMs: 47_611,
  totalMs: 74_211,
  candidates: TOTAL_CANDIDATES,
  classifiedCandidates: TOTAL_CANDIDATES,
  inferences: 222,
  mlAudioSec: 213.4,
  discardedFraction: 0.978,
  noiseFloorDb: -52.3,
  enterThresholdDb: -43.3,
  decodeInfo: DECODE_INFO,
  peakHeapBytes: 184_320_000,
  options: DEFAULT_OPTIONS,
};

/* ------------------------------------------------------------------ */
/* The night, as energy                                                */
/* ------------------------------------------------------------------ */

const NIGHT_STRIP: number[] = (() => {
  const count = Math.ceil(TOTAL_SEC * STRIP_RATE);
  const random = mulberry32(20261210);
  const values = new Float32Array(count);

  for (let index = 0; index < count; index += 1) {
    const t = index / STRIP_RATE;
    const drift =
      0.045 +
      0.018 * Math.sin(t / 1400) +
      0.012 * Math.sin(t / 211 + 1.7);
    values[index] = Math.max(0.008, drift + (random() - 0.5) * 0.03);
  }

  for (const event of EVENTS) {
    const envelope = event.metadata?.envelope;
    if (!envelope || envelope.length < 2) continue;
    const first = Math.max(0, Math.floor(event.startTime * STRIP_RATE) - 3);
    const last = Math.min(
      count - 1,
      Math.ceil(event.endTime * STRIP_RATE) + 3,
    );
    for (let index = first; index <= last; index += 1) {
      const t = index / STRIP_RATE;
      const progress = (t - event.startTime) / (event.endTime - event.startTime);
      let value = 0;
      if (progress >= 0 && progress <= 1) {
        const envIndex = Math.min(
          envelope.length - 1,
          Math.max(0, Math.round(progress * (envelope.length - 1))),
        );
        value = envelope[envIndex] * 0.94;
      } else {
        value = 0.18 * Math.max(0, 1 - Math.abs(progress) * 4);
      }
      if (value > values[index]) values[index] = value;
    }
  }

  return Array.from(values);
})();

function stripSlice(analyzedSec: number): number[] {
  const length = Math.max(
    0,
    Math.min(NIGHT_STRIP.length, Math.round(analyzedSec * STRIP_RATE)),
  );
  return NIGHT_STRIP.slice(0, length);
}

function progressAt(elapsed: number): {
  progress: AnalysisProgress;
  reveal: number;
} {
  if (elapsed < GATE_MS) {
    const fraction = Math.max(0, elapsed / GATE_MS);
    const scanned = fraction * TOTAL_SEC;
    return {
      reveal: 0,
      progress: {
        phase: fraction > 0.9 ? "gating" : "scanning",
        analyzedSec: scanned,
        totalSec: TOTAL_SEC,
        progress: 0.9 * fraction,
        candidates: Math.min(
          TOTAL_CANDIDATES,
          Math.round(TOTAL_CANDIDATES * Math.pow(fraction, 1.35)),
        ),
        discardedFraction: 0.94 + 0.038 * fraction,
        speedFactor: 318 + 26 * Math.sin(fraction * 9),
        elapsedMs: elapsed,
        decodeMs: Math.min(4120, elapsed),
        gateMs: Math.max(0, elapsed - 4120),
        mlMs: 0,
        strip: stripSlice(scanned),
      },
    };
  }

  const classifiedFraction = Math.min(
    1,
    Math.max(0, (elapsed - GATE_MS) / CLASSIFY_MS),
  );
  return {
    reveal: Math.round(classifiedFraction * EVENTS.length),
    progress: {
      phase: "classifying",
      analyzedSec: TOTAL_SEC,
      totalSec: TOTAL_SEC,
      progress: 0.9 + 0.1 * classifiedFraction,
      candidates: TOTAL_CANDIDATES,
      discardedFraction: 0.978,
      speedFactor: 342,
      elapsedMs: elapsed,
      decodeMs: 4120,
      gateMs: 22_480,
      mlMs: elapsed - GATE_MS,
      strip: NIGHT_STRIP,
    },
  };
}

/* ------------------------------------------------------------------ */
/* Clip synthesis: a real WAV, generated locally, so share works.      */
/* ------------------------------------------------------------------ */

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let index = 0; index < text.length; index += 1) {
    view.setUint8(offset + index, text.charCodeAt(index));
  }
}

function synthesizeWav(durationSec: number, seedValue: number): Blob {
  const sampleRate = 48_000;
  const frames = Math.max(1, Math.floor(durationSec * sampleRate));
  const buffer = new ArrayBuffer(44 + frames * 2);
  const view = new DataView(buffer);
  const random = mulberry32(seedValue);

  writeAscii(view, 0, "RIFF");
  view.setUint32(4, 36 + frames * 2, true);
  writeAscii(view, 8, "WAVE");
  writeAscii(view, 12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(view, 36, "data");
  view.setUint32(40, frames * 2, true);

  let filtered = 0;
  let offset = 44;
  for (let frame = 0; frame < frames; frame += 1) {
    const t = frame / sampleRate;
    const breath = 0.5 + 0.5 * Math.sin(2 * Math.PI * 0.38 * t + 0.7);
    const tone = Math.sin(
      2 * Math.PI * (72 + 6 * Math.sin(2 * Math.PI * 0.12 * t)) * t,
    );
    filtered += 0.08 * (random() * 2 - 1 - filtered);
    const edge = Math.min(1, t / 0.6, (durationSec - t) / 0.6);
    const envelope = 0.16 + 0.45 * Math.pow(Math.max(0, breath), 2.2);
    const sample =
      (tone * 0.22 + filtered * 0.75 + (random() * 2 - 1) * 0.05) *
      envelope *
      Math.max(0, edge) *
      0.72;
    view.setInt16(
      offset,
      Math.round(Math.max(-1, Math.min(1, sample)) * 32767),
      true,
    );
    offset += 2;
  }

  return new Blob([buffer], { type: "audio/wav" });
}

/* ------------------------------------------------------------------ */
/* Controller                                                          */
/* ------------------------------------------------------------------ */

export function createDemo(): DemoController {
  const step = readDemoStep();
  let handlers: AnalysisClientHandlers | null = null;
  let timer = 0;
  let run = 0;
  let revealed = 0;

  const stop = () => {
    if (timer) {
      window.clearTimeout(timer);
      timer = 0;
    }
    run += 1;
  };

  const emitResult = () => {
    const result: AnalysisResult = {
      id: `demo-${Date.now()}`,
      fileSignature: `demo:${TOTAL_SEC}`,
      fileName: RECORDING.name,
      fileSize: RECORDING.size,
      durationSec: TOTAL_SEC,
      createdAt: Date.now(),
      events: step === "empty" ? [] : EVENTS,
      candidates: CANDIDATES,
      summary: SUMMARY,
    };
    handlers?.onResult?.(result);
  };

  const start = (next: AnalysisClientHandlers) => {
    stop();
    const currentRun = run;
    handlers = next;
    revealed = 0;
    next.onReady?.(DECODE_INFO);

    if (step === "error") {
      timer = window.setTimeout(() => {
        if (run !== currentRun) return;
        next.onError?.(
          "Could not decode this M4A: AudioDecoder is not available on this device.",
        );
      }, 500);
      return;
    }

    if (step === "results" || step === "player" || step === "empty") {
      next.onProgress?.(progressAt(GATE_MS + CLASSIFY_MS * 0.6).progress);
      timer = window.setTimeout(() => {
        if (run !== currentRun) return;
        emitResult();
      }, 520);
      return;
    }

    const offset =
      step === "classifying"
        ? GATE_MS
        : step === "analyzing"
          ? GATE_MS * 0.42
          : 0;
    const began = performance.now();

    const loop = () => {
      if (run !== currentRun) return;
      const elapsed = offset + (performance.now() - began);
      if (elapsed >= GATE_MS + CLASSIFY_MS) {
        emitResult();
        return;
      }

      const snapshot = progressAt(elapsed);
      next.onProgress?.(snapshot.progress);

      if (snapshot.reveal > revealed) {
        for (let index = revealed; index < snapshot.reveal; index += 1) {
          next.onEvent?.(EVENTS[index]);
        }
        revealed = snapshot.reveal;
      }

      timer = window.setTimeout(loop, 90);
    };

    loop();
  };

  const requestClip = async (
    startSec: number,
    endSec: number,
  ): Promise<ClipRequestResult> => {
    const durationSec = Math.max(1, Math.min(30, endSec - startSec));
    await new Promise((resolve) => window.setTimeout(resolve, 380));
    const blob = synthesizeWav(durationSec, Math.round(startSec * 1000));
    return {
      blob,
      mimeType: "audio/wav",
      fileName: `night-audio-${formatClock(startSec).replaceAll(":", "")}.wav`,
      durationSec,
    };
  };

  return {
    step,
    recording: RECORDING,
    openFirstEvent: step === "player",
    featuredEventId:
      FEATURED_INDEX >= 0 ? EVENTS[FEATURED_INDEX]?.id ?? null : null,
    start,
    stop,
    requestClip,
    dispose: stop,
  };
}
