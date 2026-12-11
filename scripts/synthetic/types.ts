/**
 * Shared types for the synthetic-audio fixture generator.
 *
 * The CLI, the self-test and any benchmark harness all consume the same
 * `Scenario` shape, so the ground truth written to `*.truth.json` is exactly
 * the list of `GroundTruthEvent`s that was handed to the synthesizer.
 */

import type { EventType } from "../../src/types/audio";

export type ProfileName =
  | "digital-silence"
  | "quiet-room" // very low constant noise floor (~-70 dBFS)
  | "room-tone" // low fan/HVAC hum, ~-55 dBFS, slight drift
  | "noisy-room" // louder broadband noise ~-40 dBFS
  | "mixed"; // a realistic night: quiet room + occasional HVAC + distant traffic

export interface GroundTruthEvent {
  type: EventType;
  /** Start of the *audible* event, seconds from the beginning of the file. */
  start: number;
  /** End of the audible event, seconds. */
  end: number;
  /**
   * Physical family that produced the samples. Canonical values:
   * "bang" | "cough" | "snore" | "speech-like" | "rustle" | "click" |
   * "glitch" | "silence-gap". `glitch` is the sub-100 ms dropout family that
   * the duration/crest filters must throw away. Typed as `string` on purpose
   * so external scenario builders can introduce their own families.
   */
  kind: string;
  /** What the energy gate is expected to do with this region. */
  expected: "detect" | "ignore";
  /**
   * Optional override for the peak level, expressed in dB above the profile's
   * nominal noise floor (see `profiles.ts`). When omitted the per-kind default
   * is used. This is how the same `rustle` kind can be audible in a night file
   * and deliberately sub-threshold in the smoke file.
   */
  levelDb?: number;
  /** Human-readable provenance. Not used for scoring. */
  note?: string;
}

export interface Scenario {
  name: string;
  durationSec: number;
  profile: ProfileName;
  seed: number;
  events: GroundTruthEvent[];
}

export interface SynthOptions {
  /** Output sample rate. 16 kHz is the analysis rate; 44.1/48 kHz for playback tests. */
  sampleRate?: number;
  /** 1 = mono, 2 = stereo (the mono programme is duplicated to both channels). */
  channels?: number;
  /** Frames per streamed chunk. Defaults to 5 seconds at the output sample rate. */
  chunkFrames?: number;
}

export const DEFAULT_SAMPLE_RATE = 16000;
export const DEFAULT_CHANNELS = 1;
/** 5 s chunks at the output rate, i.e. 80 000 frames at 16 kHz. */
export const DEFAULT_CHUNK_SECONDS = 5;

/** Everything below is intentionally conservative and deterministic. */
export const MIN_SAMPLE_RATE = 8000;
export const MAX_SAMPLE_RATE = 192000;
