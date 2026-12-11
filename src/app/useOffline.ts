import { useCallback, useEffect, useRef, useState } from "react";
import { checkOfflineStatus, prepareOffline } from "../offline/assets";
import { registerServiceWorker, waitForController } from "../offline/register";
import type { OfflineStatus } from "../offline/constants";

/**
 * Offline readiness, separated from the UI.
 *
 * Flow: register the worker, wait for it to control the page, check whether
 * every model/wasm asset is already cached, and only download what is missing.
 * The status is intentionally coarse at the top level so the chip can stay a
 * single quiet line.
 */
export type OfflineView =
  | { kind: "checking" }
  | {
      kind: "preparing";
      loadedBytes: number;
      totalBytes: number;
      progress: number;
    }
  | { kind: "ready"; status: OfflineStatus }
  | { kind: "error"; message: string }
  | { kind: "unsupported" };

export interface OfflineController {
  state: OfflineView;
  retry: () => void;
}

export function useOffline(): OfflineController {
  const [state, setState] = useState<OfflineView>({ kind: "checking" });
  const started = useRef(false);
  const runId = useRef(0);

  const run = useCallback(() => {
    const id = ++runId.current;
    const alive = () => runId.current === id;
    setState({ kind: "checking" });

    void (async () => {
      if (
        typeof navigator === "undefined" ||
        !("serviceWorker" in navigator) ||
        !("caches" in window)
      ) {
        if (alive()) setState({ kind: "unsupported" });
        return;
      }

      const registered = await registerServiceWorker();
      if (!alive()) return;
      await waitForController(2500);
      if (!alive()) return;

      const existing = await checkOfflineStatus();
      if (!alive()) return;
      if (existing.ready) {
        setState({ kind: "ready", status: existing });
        return;
      }

      try {
        const status = await prepareOffline({
          onProgress: (progress) => {
            if (!alive()) return;
            setState({
              kind: "preparing",
              loadedBytes: progress.loadedBytes,
              totalBytes: progress.totalBytes,
              progress: progress.progress,
            });
          },
        });
        if (!alive()) return;
        if (status.ready) {
          setState({ kind: "ready", status });
        } else {
          setState({
            kind: "error",
            message:
              registered.state === "error"
                ? (registered.error ?? "The offline worker did not start.")
                : "The offline copy is incomplete.",
          });
        }
      } catch (error) {
        if (!alive()) return;
        setState({
          kind: "error",
          message:
            error instanceof Error ? error.message : "Could not prepare offline.",
        });
      }
    })();
  }, []);

  useEffect(() => {
    // StrictMode double-mounts effects; preparing twice would download twice.
    if (started.current) return;
    started.current = true;
    run();
  }, [run]);

  return { state, retry: run };
}
