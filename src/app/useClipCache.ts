import { useCallback, useEffect, useRef, useState } from "react";
import type { AudioEvent } from "../types/audio";
import type { ClipRequestResult } from "../types/worker";
import type { CachedClip } from "./types";

/**
 * Clip cache for one result set.
 *
 * `requestClip` is expensive and asynchronous, so clips are materialised once
 * per event, kept as blob URLs while the results are open, and revoked when
 * the results unmount or a new recording starts.
 */
export function useClipCache(
  requestClip: (startSec: number, endSec: number) => Promise<ClipRequestResult>,
) {
  const [clips, setClips] = useState<Record<string, CachedClip>>({});
  const clipsRef = useRef(clips);
  clipsRef.current = clips;

  const urls = useRef<string[]>([]);
  const inflight = useRef(new Map<string, Promise<void>>());
  const requestRef = useRef(requestClip);
  requestRef.current = requestClip;

  const revokeAll = useCallback(() => {
    for (const url of urls.current) URL.revokeObjectURL(url);
    urls.current = [];
  }, []);

  const clear = useCallback(() => {
    inflight.current.clear();
    revokeAll();
    setClips({});
  }, [revokeAll]);

  useEffect(() => revokeAll, [revokeAll]);

  const ensureClip = useCallback((event: AudioEvent): Promise<void> => {
    if (clipsRef.current[event.id]) return Promise.resolve();
    const pending = inflight.current.get(event.id);
    if (pending) return pending;

    const promise = requestRef
      .current(event.startTime, event.endTime)
      .then((result) => {
        const url = URL.createObjectURL(result.blob);
        urls.current.push(url);
        const file = new File([result.blob], result.fileName, {
          type: result.mimeType || "audio/wav",
        });
        setClips((current) => ({
          ...current,
          [event.id]: { url, file, durationSec: result.durationSec },
        }));
      })
      .finally(() => {
        inflight.current.delete(event.id);
      });

    inflight.current.set(event.id, promise);
    return promise;
  }, []);

  return { clips, ensureClip, clear };
}
