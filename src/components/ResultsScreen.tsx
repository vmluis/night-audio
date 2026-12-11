import { useCallback, useRef, useState } from "react";
import type { CSSProperties, MouseEvent } from "react";
import type { AnalysisResult } from "../types/analysis";
import { eventDuration } from "../types/analysis";
import { EVENT_LABELS, type AudioEvent } from "../types/audio";
import {
  formatClock,
  formatDuration,
  formatEventLength,
  formatPercent,
} from "../lib/format";
import { usePrefersReducedMotion } from "../app/useMediaQuery";
import { NightStrip } from "./NightStrip";
import { ConfidenceArc } from "./ConfidenceArc";
import { Sparkline } from "./Sparkline";
import { IconPlus } from "./Icons";

interface ResultsScreenProps {
  result: AnalysisResult;
  onNewRecording: () => void;
  onOpenEvent: (event: AudioEvent) => void;
}

const analyzedSeconds = (result: AnalysisResult): number =>
  Math.max(1, Math.round(result.summary.totalMs / 1000));

export function ResultsScreen({
  result,
  onNewRecording,
  onOpenEvent,
}: ResultsScreenProps) {
  const events = result.events;
  const count = events.length;
  const reduced = usePrefersReducedMotion();
  const rowRefs = useRef(new Map<string, HTMLLIElement>());
  const [flashId, setFlashId] = useState<string | null>(null);

  const jumpToNearest = useCallback(
    (fraction: number) => {
      if (events.length === 0) return;
      const total = Math.max(1, result.durationSec);
      let nearest = events[0];
      let best = Number.POSITIVE_INFINITY;
      for (const event of events) {
        const distance = Math.abs(event.startTime / total - fraction);
        if (distance < best) {
          best = distance;
          nearest = event;
        }
      }
      const row = rowRefs.current.get(nearest.id);
      if (!row) return;
      row.scrollIntoView({
        behavior: reduced ? "auto" : "smooth",
        block: "center",
      });
      setFlashId(nearest.id);
      window.setTimeout(
        () => setFlashId((current) => (current === nearest.id ? null : current)),
        1500,
      );
    },
    [events, reduced, result.durationSec],
  );

  const handleStripClick = useCallback(
    (event: MouseEvent<HTMLButtonElement>) => {
      const rect = event.currentTarget.getBoundingClientRect();
      // Keyboard activation has no pointer position: land in the middle.
      const fraction =
        event.detail === 0
          ? 0.5
          : Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
      jumpToNearest(fraction);
    },
    [jumpToNearest],
  );

  const markAnalyzedIn = analyzedSeconds(result);
  const summary = result.summary;

  return (
    <section
      className="screen screen--results results"
      aria-labelledby="results-title"
    >
      <header className="results__head">
        <div className="results__top">
          <p className="eyebrow">Night Audio</p>
          <button
            type="button"
            className="results__new"
            onClick={onNewRecording}
          >
            <span>New recording</span>
            <IconPlus size={14} />
          </button>
        </div>

        {count > 0 ? (
          <h1 id="results-title" className="results__title">
            <span className="results__count">{count}</span>
            <span className="results__words">
              interesting
              <br />
              {count === 1 ? "moment" : "moments"}
            </span>
          </h1>
        ) : (
          <h1 id="results-title" className="results__title results__title--plain">
            <span className="results__words results__words--plain">
              No interesting
              <br />
              moments
            </span>
          </h1>
        )}

        <p className="results__meta mono">
          <span>{formatDuration(result.durationSec)} recording</span>
          <span className="results__dot" aria-hidden="true">
            ·
          </span>
          <span>Analyzed in {markAnalyzedIn} s</span>
        </p>

        <div className="results__stripcap">
          <span className="mono">Night strip</span>
          <span className="mono">{count > 0 ? "Tap to jump" : "No moments"}</span>
        </div>

        {count > 0 ? (
          <button
            type="button"
            className="strip-button results__strip"
            onClick={handleStripClick}
            aria-label="Night strip: jump to the moment nearest to where you tap"
          >
            <NightStrip
              variant="compact"
              totalSec={Math.max(1, result.durationSec)}
              analyzedSec={Math.max(1, result.durationSec)}
              events={events.map((event) => ({
                id: event.id,
                startTime: event.startTime,
                endTime: event.endTime,
                type: event.type,
              }))}
            />
          </button>
        ) : (
          <div className="results__strip">
            <NightStrip
              variant="compact"
              totalSec={Math.max(1, result.durationSec)}
              analyzedSec={Math.max(1, result.durationSec)}
            />
          </div>
        )}
      </header>

      <div className="results__list">
        {count === 0 ? (
          <div className="results__empty">
            <p className="empty__lead serif">
              Nothing in {formatDuration(result.durationSec)} sounded like night
              talk, snoring or a cough.
            </p>
            <p className="empty__note">
              Clicks, rustles and the room settling were ignored. The scan still
              looked at every second of the recording.
            </p>

            <dl className="stats empty__stats">
              <div className="stat">
                <dt className="stat__label">Analyzed</dt>
                <dd className="stat__value">
                  {formatDuration(result.durationSec)}
                </dd>
              </div>
              <div className="stat">
                <dt className="stat__label">Candidates</dt>
                <dd className="stat__value">{summary.candidates}</dd>
              </div>
              <div className="stat">
                <dt className="stat__label">Discarded</dt>
                <dd className="stat__value">
                  {formatPercent(summary.discardedFraction)}
                </dd>
              </div>
              <div className="stat">
                <dt className="stat__label">Classified</dt>
                <dd className="stat__value">{summary.classifiedCandidates}</dd>
              </div>
            </dl>

            <button
              type="button"
              className="btn btn--ghost btn--block empty__action"
              onClick={onNewRecording}
            >
              Choose another recording
            </button>
          </div>
        ) : (
          <>
            <ul className="events">
              {events.map((event, index) => {
                const duration = eventDuration(event);
                const percent = Math.round(
                  Math.max(0, Math.min(1, event.confidence)) * 100,
                );
                const label = EVENT_LABELS[event.type];
                return (
                  <li
                    key={event.id}
                    className="events__item"
                    ref={(element) => {
                      if (element) rowRefs.current.set(event.id, element);
                      else rowRefs.current.delete(event.id);
                    }}
                  >
                    <button
                      type="button"
                      className={`event-row${flashId === event.id ? " event-row--flash" : ""}`}
                      style={{ "--i": Math.min(index, 12) } as CSSProperties}
                      onClick={() => onOpenEvent(event)}
                      aria-label={`${label} at ${formatClock(event.startTime)}, ${formatEventLength(duration)}, ${percent}% confidence. Open clip.`}
                    >
                      <span className="event-row__time">
                        {formatClock(event.startTime)}
                      </span>
                      <span className="event-row__main">
                        <span className="event-row__label">{label}</span>
                        <span className="event-row__meta">
                          <span className="event-row__length">
                            {formatEventLength(duration)}
                          </span>
                          <Sparkline values={event.metadata?.envelope} />
                        </span>
                      </span>
                      <span className="event-row__score">
                        <ConfidenceArc value={event.confidence} />
                        <span className="event-row__confidence">
                          {percent}%
                        </span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>

            <p className="results__footnote mono">
              {summary.candidates} candidates · {count} kept
            </p>
          </>
        )}
      </div>
    </section>
  );
}
