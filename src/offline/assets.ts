import {
  ASSETS_CACHE,
  type AssetManifest,
  type AssetManifestEntry,
  type OfflineStatus,
} from "./constants";

export interface PrepareProgress {
  stage: "manifest" | "downloading" | "verifying" | "done";
  /** 0..1 */
  progress: number;
  loadedBytes: number;
  totalBytes: number;
  filesDone: number;
  filesTotal: number;
  currentUrl?: string;
}

interface PrepareOptions {
  onProgress?: (progress: PrepareProgress) => void;
  signal?: AbortSignal;
}

export async function fetchManifest(): Promise<AssetManifest> {
  const response = await fetch(`${import.meta.env.BASE_URL}assets-manifest.json`, { cache: "no-cache" });
  if (!response.ok) {
    throw new Error(`Asset manifest unavailable (HTTP ${response.status})`);
  }
  return (await response.json()) as AssetManifest;
}

async function downloadToCache(
  entry: AssetManifestEntry,
  cache: Cache,
  onBytes: (bytes: number) => void,
  signal?: AbortSignal,
): Promise<void> {
  const existing = await cache.match(entry.url);
  if (existing) {
    const size = Number(existing.headers.get("content-length") ?? "0");
    if (size === entry.bytes) {
      onBytes(entry.bytes);
      return;
    }
    await cache.delete(entry.url);
  }

  const response = await fetch(entry.url, { cache: "no-store", signal });
  if (!response.ok || !response.body) {
    throw new Error(`Could not download ${entry.url} (HTTP ${response.status})`);
  }

  const chunks: Uint8Array[] = [];
  const reader = response.body.getReader();
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      received += value.byteLength;
      onBytes(value.byteLength);
    }
  }

  if (received !== entry.bytes) {
    throw new Error(
      `Size mismatch for ${entry.url}: got ${received}, expected ${entry.bytes}`,
    );
  }

  const blob = new Blob(chunks as BlobPart[], {
    type: response.headers.get("content-type") ?? "application/octet-stream",
  });
  await cache.put(
    entry.url,
    new Response(blob, {
      headers: {
        "Content-Type": response.headers.get("content-type") ?? "application/octet-stream",
        "Content-Length": String(received),
      },
    }),
  );
}

/**
 * Download every model/wasm asset into the versioned cache.
 *
 * Idempotent: assets already cached with the right size are skipped, so the
 * second call after a partial download only fetches what is missing.
 */
export async function prepareOffline(
  options: PrepareOptions = {},
): Promise<OfflineStatus> {
  const { onProgress, signal } = options;
  const report = (progress: PrepareProgress) => onProgress?.(progress);

  report({
    stage: "manifest",
    progress: 0,
    loadedBytes: 0,
    totalBytes: 0,
    filesDone: 0,
    filesTotal: 0,
  });

  const manifest = await fetchManifest();
  const totalBytes = manifest.assets.reduce((sum, a) => sum + a.bytes, 0);
  const cache = await caches.open(ASSETS_CACHE);

  let loadedBytes = 0;
  let filesDone = 0;

  for (const entry of manifest.assets) {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    await downloadToCache(
      entry,
      cache,
      (bytes) => {
        loadedBytes += bytes;
        report({
          stage: "downloading",
          progress: totalBytes === 0 ? 1 : loadedBytes / totalBytes,
          loadedBytes,
          totalBytes,
          filesDone,
          filesTotal: manifest.assets.length,
          currentUrl: entry.url,
        });
      },
      signal,
    );
    filesDone += 1;
  }

  report({
    stage: "verifying",
    progress: 1,
    loadedBytes: totalBytes,
    totalBytes,
    filesDone,
    filesTotal: manifest.assets.length,
  });

  // Ask the platform not to evict us. iOS may ignore this; Cache Storage is
  // still safer than the alternative because the assets are re-downloadable.
  try {
    await navigator.storage?.persist?.();
  } catch {
    /* not supported: ignore */
  }

  const status = await checkOfflineStatus();
  report({
    stage: "done",
    progress: 1,
    loadedBytes: totalBytes,
    totalBytes,
    filesDone,
    filesTotal: manifest.assets.length,
  });
  return status;
}

export async function checkOfflineStatus(): Promise<OfflineStatus> {
  let workerActive = false;
  let controlled = false;
  try {
    const registration = await navigator.serviceWorker?.getRegistration();
    workerActive = Boolean(registration?.active);
    controlled = Boolean(navigator.serviceWorker?.controller);
  } catch {
    /* Safari private mode etc. */
  }

  let totalBytes = 0;
  let cachedBytes = 0;
  let assetsCached = false;
  try {
    const manifest = await fetchManifest();
    totalBytes = manifest.assets.reduce((sum, a) => sum + a.bytes, 0);
    const cache = await caches.open(ASSETS_CACHE);
    let all = true;
    for (const entry of manifest.assets) {
      const hit = await cache.match(entry.url);
      if (!hit) {
        all = false;
        continue;
      }
      cachedBytes += Number(hit.headers.get("content-length") ?? entry.bytes);
    }
    assetsCached = all && manifest.assets.length > 0;
  } catch {
    assetsCached = false;
  }

  return {
    workerActive,
    controlled,
    assetsCached,
    cachedBytes,
    totalBytes,
    ready: workerActive && controlled && assetsCached,
  };
}

export const hasCachedAssets = async (): Promise<boolean> => {
  try {
    const manifest = await fetchManifest();
    const cache = await caches.open(ASSETS_CACHE);
    for (const entry of manifest.assets) {
      if (!(await cache.match(entry.url))) return false;
    }
    return manifest.assets.length > 0;
  } catch {
    return false;
  }
};
