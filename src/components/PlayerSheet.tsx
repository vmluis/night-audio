import {
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import type { ChangeEvent, CSSProperties } from "react";
import {
  EVENT_LABELS,
  type AudioEvent,
} from "../types/audio";
import { eventDuration } from "../types/analysis";
import {
  formatBytes,
  formatClock,
  formatEventLength,
} from "../lib/format";
import type { CachedClip } from "../app/types";
import {
  IconClose,
  IconPause,
  IconPlay,
  IconShare,
} from "./Icons";

/** Clip time, native-player style: 00:18, not 00:00:18. */
function playTime(seconds: number): string {
  const total = Math.max(0, Math.round(Number.isFinite(seconds) ? seconds : 0));
  const minutes = Math.floor(total / 60);
  return `${String(minutes).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

interface PlayerSheetProps {
  event: AudioEvent;
  clips: Record<string, CachedClip>;
  ensureClip: (event: AudioEvent) => Promise<void>;
  onClose: () => void;
}

/**
 * Bottom sheet player. The clip is materialised lazily on first open; the
 * sheet never waits for it before opening (no modal spinner), it just shows a
 * quiet "Preparing clip…" line.
 */
export function PlayerSheet({
  event,
  clips,
  ensureClip,
  onClose,
}: PlayerSheetProps) {
  const clip = clips[event.id];
  const songDuration = Math.max(
    0.1,
    clip?.durationSec || eventDuration(event),
  );

  const audioRef = useRef<HTMLAudioElement>(null);
  const sheetRef = useRef<HTMLElement>(null);
  const closeHandler = useRef(onClose);
  closeHandler.current = onClose;

  const [playing, setPlaying] = useState(false);
  const [current, setCurrent] = useState(0);
  const [audioDuration, setAudioDuration] = useState(0);
  const [preparing, setPreparing] = useState(!clip);
  const [failure, setFailure] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  const duration = audioDuration > 0 ? audioDuration : songDuration;
  const progress = Math.max(0, Math.min(1, current / duration));

  // Lazy clip creation, retried by `attempt` after a failure.
  useEffect(() => {
    if (clip) {
      setPreparing(false);
      setFailure(null);
      return;
    }
    let alive = true;
    let timeout = 0;
    setPreparing(true);
    setFailure(null);
    const guard = new Promise<never>((_, reject) => {
      timeout = window.setTimeout(
        () => reject(new Error("The clip took too long to prepare.")),
        20_000,
      );
    });
    Promise.race([ensureClip(event), guard])
      .then(() => {
        if (alive) setPreparing(false);
      })
      .catch((error: unknown) => {
        if (!alive) return;
        setPreparing(false);
        setFailure(
          error instanceof Error && error.message
            ? error.message
            : "This clip could not be prepared.",
        );
      })
      .finally(() => window.clearTimeout(timeout));
    return () => {
      alive = false;
      window.clearTimeout(timeout);
    };
  }, [clip, ensureClip, event, attempt]);

  // Wire the blob URL to the audio element; pause if the sheet closes.
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    if (!clip) {
      audio.removeAttribute("src");
      return;
    }
    audio.src = clip.url;
    audio.load();
    setCurrent(0);
    setPlaying(false);
    setAudioDuration(clip.durationSec > 0 ? clip.durationSec : 0);
    return () => {
      audio.pause();
    };
  }, [clip]);

  // Dialog behaviour: lock the page, focus the sheet, close on Escape,
  // restore focus to the row that opened the player.
  useEffect(() => {
    const previousFocus =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    document.body.classList.add("is-locked");
    const timer = window.setTimeout(() => sheetRef.current?.focus(), 80);
    const onKeyDown = (keyboardEvent: KeyboardEvent) => {
      if (keyboardEvent.key === "Escape") closeHandler.current();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("keydown", onKeyDown);
      document.body.classList.remove("is-locked");
      if (previousFocus && document.contains(previousFocus)) {
        previousFocus.focus({ preventScroll: true });
      }
    };
  }, []);

  const togglePlayback = useCallback(() => {
    const audio = audioRef.current;
    if (!audio || !clip) return;
    if (audio.paused) {
      void audio.play().catch(() => {
        /* autoplay policies: stay paused, the button is still there */
      });
    } else {
      audio.pause();
    }
  }, [clip]);

  const handleSeek = useCallback((seekEvent: ChangeEvent<HTMLInputElement>) => {
    const audio = audioRef.current;
    const next = Number(seekEvent.target.value);
    setCurrent(next);
    if (audio && Number.isFinite(next)) audio.currentTime = next;
  }, []);

  const handleShare = useCallback(() => {
    const shareable = clips[event.id];
    if (!shareable) return;

    // Must run synchronously inside the click: no await before share().
    const navigatorWithShare = navigator as Navigator & {
      canShare?: (data: ShareData) => boolean;
      share?: (data: ShareData) => Promise<void>;
    };
    const canShare =
      typeof navigatorWithShare.canShare === "function" &&
      typeof navigatorWithShare.share === "function" &&
      navigatorWithShare.canShare({ files: [shareable.file] });

    if (canShare) {
      void navigatorWithShare
        .share({
          files: [shareable.file],
          title: EVENT_LABELS[event.type],
        })
        .catch(() => {
          /* the user closed the share sheet */
        });
      return;
    }

    const anchor = document.createElement("a");
    anchor.href = shareable.url;
    anchor.download = shareable.file.name;
    anchor.rel = "noopener";
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
  }, [clips, event.id, event.type]);

  const envelope = event.metadata?.envelope ?? [];
  const barCount = 64;
  const bars =
    envelope.length >= 2
      ? Array.from({ length: barCount }, (_, index) => {
          const position = (index / (barCount - 1)) * (envelope.length - 1);
          const low = Math.floor(position);
          const high = Math.min(envelope.length - 1, low + 1);
          const mix = position - low;
          return (envelope[low] ?? 0) * (1 - mix) + (envelope[high] ?? 0) * mix;
        })
      : [];
  const playedBars = Math.round(progress * bars.length);

  return (
    <div className="sheet-layer">
      <button
        type="button"
        className="sheet-layer__backdrop"
        onClick={onClose}
        aria-label="Close player"
        tabIndex={-1}
      />

      <section
        className="sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="player-title"
        tabIndex={-1}
        ref={sheetRef}
      >
        <div className="sheet__grab" aria-hidden="true" />

        <div className="sheet__top">
          <div className="sheet__heading">
            <h2 className="sheet__title" id="player-title">
              {EVENT_LABELS[event.type]}
            </h2>
            <p className="sheet__range">
              {formatClock(event.startTime)} — {formatClock(event.endTime)}
            </p>
          </div>
          <button
            type="button"
            className="sheet__close"
            onClick={onClose}
            aria-label="Close player"
          >
            <IconClose size={19} />
          </button>
        </div>

        {preparing ? <p className="sheet__loading">Preparing clip…</p> : null}

        {failure ? (
          <div className="sheet__error">
            <span>This clip could not be prepared. The recording may have moved.</span>
            <button type="button" onClick={() => setAttempt((value) => value + 1)}>
              Try again
            </button>
          </div>
        ) : null}

        {bars.length > 0 ? (
          <div className="wave" aria-hidden="true">
            {bars.map((value, index) => (
              <span
                key={index}
                className={`wave__bar${index < playedBars ? " wave__bar--played" : ""}`}
                style={{
                  height: `${Math.round(8 + Math.max(0, Math.min(1, value)) * 92)}%`,
                }}
              />
            ))}
          </div>
        ) : (
          <div className="wave wave--empty" aria-hidden="true" />
        )}

        <div className="player__transport">
          <button
            type="button"
            className="transport__play"
            onClick={togglePlayback}
            disabled={!clip || Boolean(failure)}
            aria-label={playing ? "Pause clip" : "Play clip"}
          >
            {playing ? <IconPause size={20} /> : <IconPlay size={20} />}
          </button>

          <div className="transport__seek">
            <input
              type="range"
              className="seek"
              min={0}
              max={duration}
              step={0.1}
              value={Math.min(current, duration)}
              onChange={handleSeek}
              disabled={!clip || Boolean(failure)}
              aria-label="Seek within clip"
              aria-valuetext={`${playTime(current)} of ${playTime(duration)}`}
              style={{ "--p": `${Math.round(progress * 1000) / 10}%` } as CSSProperties}
            />
            <div className="seek__times">
              <span>{playTime(current)}</span>
              <span>{playTime(duration)}</span>
            </div>
          </div>
        </div>

        <div className="player__foot">
          <p className="player__clip">
            {clip
              ? `Clip is ${formatEventLength(clip.durationSec || duration)} · WAV · ${formatBytes(clip.file.size)}`
              : "Prepared on this device"}
          </p>
          <button
            type="button"
            className="btn btn--amber player__share"
            onClick={handleShare}
            disabled={!clip || Boolean(failure)}
          >
            <IconShare size={17} className="btn__icon" />
            Share
          </button>
        </div>

        <audio
          ref={audioRef}
          preload="metadata"
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onTimeUpdate={(audioEvent) =>
            setCurrent(audioEvent.currentTarget.currentTime)
          }
          onLoadedMetadata={(audioEvent) => {
            const value = audioEvent.currentTarget.duration;
            if (Number.isFinite(value) && value > 0) setAudioDuration(value);
          }}
          onEnded={() => {
            const audio = audioRef.current;
            setPlaying(false);
            setCurrent(0);
            if (audio) {
              audio.pause();
              audio.currentTime = 0;
            }
          }}
        />
      </section>
    </div>
  );
}
