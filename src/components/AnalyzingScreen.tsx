import type { CSSProperties } from "react";
import type { AnalysisPhase, AnalysisProgress } from "../types/analysis";
import type { AudioEvent } from "../types/audio";
import {
  formatDuration,
  formatPercent,
  formatSpeed,
} from "../lib/format";
import type { RecordingInfo } from "../app/types";
import { NightStrip } from "./NightStrip";
import { IconLock } from "./Icons";

interface AnalyzingScreenProps {
  recording: RecordingInfo;
  progress: AnalysisProgress | null;
  events: AudioEvent[];
  totalSecFallback?: number;
  onCancel: () => void;
}

const PHASE_COPY: Record<AnalysisPhase, string> = {
  preparing: "Reading the recording",
  scanning: "Scanning the night",
  gating: "Choosing candidates",
  classifying: "Classifying sounds",
  done: "Finishing up",
};

export function AnalyzingScreen({
  recording,
  progress,
  events,
  totalSecFallback,
  onCancel,
}: AnalyzingScreenProps) {
  const phase = progress?.phase ?? "preparing";
  const total = progress?.totalSec || totalSecFallback || 0;
  const analyzed = progress?.analyzedSec ?? 0;
  const candidates = progress?.candidates ?? 0;
  const percent = Math.round(
    Math.max(0, Math.min(1, progress?.progress ?? 0)) * 100,
  );
  const classifying = phase === "classifying" && progress !== null;

  // The client reserves 0.9..1 of the overall progress for classification, so
  // this is the honest count of candidates handed to the model so far.
  const classified = classifying && progress
    ? Math.max(
        0,
        Math.min(
          candidates,
          Math.round(((progress.progress - 0.9) / 0.1) * candidates),
        ),
      )
    : 0;

  const stripAnalyzed = classifying && total > 0 ? total : analyzed;
  const stripEvents = events.map((event) => ({
    id: event.id,
    startTime: event.startTime,
    endTime: event.endTime,
    type: event.type,
  }));

  return (
    <section
      className="screen screen--analyzing analyzing"
      aria-labelledby="analyzing-title"
    >
      <header className="analyzing__head rise" style={{ "--i": 0 } as CSSProperties}>
        <p className="eyebrow eyebrow--amber">Analyzing</p>
        <div className="analyzing__file">
          <h1 id="analyzing-title" className="analyzing__name">
            {recording.name}
          </h1>
          <span className="analyzing__duration mono">
            {total > 0 ? formatDuration(total) : "—"}
          </span>
        </div>
      </header>

      <div className="analyzing__readout rise" style={{ "--i": 1 } as CSSProperties}>
        <p className="analyzing__phase serif">{PHASE_COPY[phase]}</p>
        <div
          className="analyzing__percent"
          role="progressbar"
          aria-label="Analysis progress"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
        >
          <span>{percent}</span>
          <span className="analyzing__unit" aria-hidden="true">
            %
          </span>
        </div>
      </div>

      <div className="analyzing__strip rise" style={{ "--i": 2 } as CSSProperties}>
        <NightStrip
          variant="hero"
          totalSec={total || 1}
          analyzedSec={stripAnalyzed}
          strip={progress?.strip}
          events={stripEvents}
        />
      </div>

      <div className="analyzing__stats rise" style={{ "--i": 3 } as CSSProperties}>
        <dl className="stats">
          {classifying ? (
            <div className="stat stat--live">
              <dt className="stat__label">Classifying</dt>
              <dd className="stat__value">
                {classified} <span className="stat__of">/ {candidates}</span>
              </dd>
            </div>
          ) : (
            <div className="stat">
              <dt className="stat__label">Analyzed</dt>
              <dd className="stat__value">
                {progress ? formatDuration(analyzed) : "—"}
              </dd>
            </div>
          )}
          <div className="stat">
            <dt className="stat__label">Candidates</dt>
            <dd className="stat__value">{progress ? candidates : "—"}</dd>
          </div>
          <div className="stat">
            <dt className="stat__label">Discarded</dt>
            <dd className="stat__value">
              {/* Only known once the gate has run over the whole recording. */}
              {progress && progress.phase !== "scanning" && progress.phase !== "preparing"
                ? formatPercent(progress.discardedFraction)
                : "—"}
            </dd>
          </div>
          <div className="stat">
            <dt className="stat__label">Speed</dt>
            <dd className="stat__value">
              {progress ? formatSpeed(progress.speedFactor) : "—"}
            </dd>
          </div>
        </dl>
      </div>

      <p className="sr-only" role="status">
        {PHASE_COPY[phase]}
      </p>

      <div className="analyzing__foot rise" style={{ "--i": 4 } as CSSProperties}>
        <p className="analyzing__note">
          <IconLock size={12} strokeWidth={1.4} />
          <span>Nothing leaves this device.</span>
        </p>
        <button
          type="button"
          className="btn btn--ghost btn--block analyzing__cancel"
          onClick={onCancel}
        >
          Cancel analysis
        </button>
      </div>
    </section>
  );
}
