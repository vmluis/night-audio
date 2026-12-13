import type { CSSProperties } from "react";
import type { AnalysisResult } from "../types/analysis";
import type { OfflineView } from "../app/useOffline";
import type { RecordingInfo } from "../app/types";
import { OfflineChip } from "./OfflineChip";
import { NightStrip } from "./NightStrip";
import { CrescentMark, IconImport, IconLock } from "./Icons";

const RULER_SECONDS = 9 * 3600;

const delay = (index: number): CSSProperties =>
  ({ "--i": index }) as CSSProperties;

export interface PendingChoice {
  recording: RecordingInfo;
  previous: AnalysisResult;
}

interface HomeScreenProps {
  offline: OfflineView;
  demo: boolean;
  onRetryOffline: () => void;
  onSelectRecording: () => void;
  onSelectSample: () => void;
  pending: PendingChoice | null;
  onOpenPrevious: () => void;
  onAnalyzeAgain: () => void;
  onDismissPending: () => void;
}

export function HomeScreen({
  offline,
  demo,
  onRetryOffline,
  onSelectRecording,
  onSelectSample,
  pending,
  onOpenPrevious,
  onAnalyzeAgain,
  onDismissPending,
}: HomeScreenProps) {
  // Exactly the check the decoder makes: iOS 26+ exposes AudioDecoder.
  const canDecodeM4a = typeof AudioDecoder !== "undefined";
  const analyzedOn = pending
    ? new Date(pending.previous.createdAt).toLocaleDateString(undefined, {
        day: "numeric",
        month: "short",
      })
    : "";

  return (
    <section className="screen screen--home home" aria-labelledby="home-title">
      <div className="rise" style={delay(0)}>
        <OfflineChip state={offline} demo={demo} onRetry={onRetryOffline} />
      </div>

      <div className="home__hero">
        <p className="eyebrow rise" style={delay(1)}>
          Overnight audio
        </p>

        <h1 id="home-title" className="wordmark rise" style={delay(2)}>
          <span className="wordmark__line">Night</span>
          <span className="wordmark__line wordmark__line--italic">
            Audio
            <CrescentMark size={24} className="wordmark__mark" />
          </span>
        </h1>

        <p className="home__promise rise" style={delay(3)}>
          Find the <em>interesting</em> moments in last night’s recording.
        </p>
      </div>

      <div className="home__ruler rise" style={delay(4)}>
        <div className="ruler__cap">
          <span className="ruler__title serif">a night, measured</span>
          <span className="ruler__span mono">0 — 9 h</span>
        </div>
        <NightStrip variant="idle" totalSec={RULER_SECONDS} />
      </div>

      <div className="home__foot rise" style={delay(5)}>
        {pending ? (
          <div className="home__pending" aria-label="Previous analysis found">
            <p className="eyebrow eyebrow--amber">Previous analysis</p>
            <p className="pending__file mono">{pending.recording.name}</p>
            <p className="pending__meta">
              You analyzed this recording on {analyzedOn}. Open the saved result
              instead of scanning the night again?
            </p>
            <div className="pending__actions">
              <button
                type="button"
                className="btn btn--amber"
                onClick={onOpenPrevious}
              >
                Open last analysis
              </button>
              <button
                type="button"
                className="btn btn--ghost"
                onClick={onAnalyzeAgain}
              >
                Analyze again
              </button>
            </div>
            <button
              type="button"
              className="pending__dismiss"
              onClick={onDismissPending}
            >
              Choose a different file
            </button>
          </div>
        ) : (
          <>
            <p className="home__privacy">
              <IconLock size={13} strokeWidth={1.4} />
              <span>Everything is processed on this device.</span>
            </p>

            <button
              type="button"
              className="btn btn--amber btn--block btn--select"
              onClick={onSelectRecording}
            >
              <span className="btn__label">Select recording</span>
              <IconImport size={19} className="btn__icon" />
            </button>

            <div className="home__formats">
              <span className="mono">M4A · WAV · MP3 · MP4</span>
              <span className="mono home__formats-side">No upload</span>
            </div>

            <p className="home__sample">
              No recording at hand?{" "}
              <button type="button" onClick={onSelectSample}>
                Analyse a one-minute sample
              </button>
            </p>

            {!canDecodeM4a ? (
              <p className="home__codec">
                M4A files need iOS 26 or newer. WAV and MP3 work on this iPhone.
              </p>
            ) : null}
          </>
        )}
      </div>
    </section>
  );
}
