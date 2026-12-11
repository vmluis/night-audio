/** Shared UI-side view models. Not part of the analysis data model. */

export interface RecordingInfo {
  name: string;
  size: number;
  lastModified: number;
  /** Known duration in seconds, when the picker or demo can supply it. */
  durationSec?: number;
}

export interface CachedClip {
  url: string;
  file: File;
  durationSec: number;
}
