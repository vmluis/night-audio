import { formatBytes } from "../lib/format";
import type { OfflineView } from "../app/useOffline";
import { IconCheck } from "./Icons";

interface OfflineChipProps {
  state: OfflineView;
  demo?: boolean;
  onRetry: () => void;
}

/**
 * One quiet line of offline state. It never blocks the app: analysis can start
 * while the models download, and a failed download only offers a retry.
 */
export function OfflineChip({ state, demo = false, onRetry }: OfflineChipProps) {
  const dot =
    state.kind === "ready"
      ? "offline__dot--ready"
      : state.kind === "error"
        ? "offline__dot--error"
        : state.kind === "preparing"
          ? "offline__dot--progress"
          : "";

  const label =
    state.kind === "checking"
      ? "Checking offline"
      : state.kind === "preparing"
        ? "Preparing offline…"
        : state.kind === "ready"
          ? "Offline ready"
          : state.kind === "unsupported"
            ? "Offline setup unavailable"
            : "Offline setup failed";

  return (
    <div className="offline">
      <div className="offline__row">
        <p className="offline__status">
          <span className={`offline__dot ${dot}`} aria-hidden="true" />
          <span className="offline__state" role="status" aria-live="polite">
            {label}
          </span>
          {state.kind === "ready" ? (
            <IconCheck size={11} strokeWidth={1.8} className="offline__check" />
          ) : null}
          {demo ? <span className="offline__demo">Demo</span> : null}
        </p>

        {state.kind === "preparing" ? (
          <span className="offline__meta">
            {state.totalBytes > 0 ? (
              <>
                {formatBytes(state.loadedBytes)}
                <span aria-hidden="true">/</span>
                {formatBytes(state.totalBytes)}
              </>
            ) : (
              <span aria-hidden="true">…</span>
            )}
          </span>
        ) : state.kind === "ready" && state.status.totalBytes > 0 ? (
          <span className="offline__meta">
            {formatBytes(state.status.cachedBytes)} cached
          </span>
        ) : state.kind === "error" ? (
          <button type="button" className="offline__retry" onClick={onRetry}>
            Retry
          </button>
        ) : null}
      </div>

      {state.kind === "preparing" ? (
        <div
          className="offline__track"
          role="progressbar"
          aria-label="Preparing offline"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(state.progress * 100)}
        >
          <span
            className="offline__fill"
            style={{ width: `${Math.max(1, Math.min(100, state.progress * 100))}%` }}
          />
        </div>
      ) : null}
    </div>
  );
}
