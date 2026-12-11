/**
 * Public data model of the app.
 *
 * An analysis produces only timestamps and scores. No audio is written or
 * copied during the scan; clips are materialised on demand from the original
 * file the user picked.
 */

export type EventType =
  | "possible_night_talk"
  | "abnormal_snoring"
  | "loud_noise"
  | "cough"
  | "other";

export interface AudioEvent {
  id: string;
  type: EventType;
  /** Seconds from the start of the recording. */
  startTime: number;
  /** Seconds from the start of the recording. */
  endTime: number;
  /** 0..1, how much we trust the label. */
  confidence: number;
  metadata?: {
    /** Peak sample level inside the event, dBFS (negative). */
    peakDb?: number;
    /** RMS level inside the active region, dBFS (negative). */
    rmsDb?: number;
    /** endTime - startTime, seconds. */
    duration?: number;
    /** Seconds above the enter threshold (excludes context padding). */
    activeDuration?: number;
    /** Expressed as a 0..1 probability from the VAD head, when available. */
    speechProbability?: number;
    /** Fraction of the event where energy stayed above threshold. */
    energyOccupancy?: number;
    /** Top AudioSet labels that drove the decision (diagnostics only). */
    labels?: Array<{ name: string; score: number }>;
    /** Number of 0.96 s model windows that were classified. */
    windowsClassified?: number;
    /** Energy envelope in dBFS, downsampled for the UI sparkline (0..1). */
    envelope?: number[];
  };
}

/** A candidate region produced by the cheap gate, before ML. */
export interface Candidate {
  id: string;
  /** Start of the active (above-threshold) region, seconds. */
  activeStart: number;
  activeEnd: number;
  /** Start including context padding, seconds. */
  start: number;
  /** End including context padding, seconds. */
  end: number;
  /** Peak level of the active region, dBFS. */
  peakDb: number;
  /** RMS of the active region, dBFS. */
  rmsDb: number;
  /** Number of 20 ms frames above the exit threshold. */
  activeFrames: number;
}

export const EVENT_LABELS: Record<EventType, string> = {
  possible_night_talk: "Possible night talk",
  abnormal_snoring: "Abnormal snoring",
  loud_noise: "Loud noise",
  cough: "Cough",
  other: "Other",
};

export const EVENT_SHORT_LABELS: Record<EventType, string> = {
  possible_night_talk: "Night talk",
  abnormal_snoring: "Snoring",
  loud_noise: "Loud noise",
  cough: "Cough",
  other: "Other",
};
