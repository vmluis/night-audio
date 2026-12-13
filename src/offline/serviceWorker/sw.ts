/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * SnoRec service worker.
 *
 * Strategy (explicit, no "cache: true" magic):
 *  - shell-<buildId>  : html/js/css/icons/fonts, precached atomically on install.
 *                       Old shells are deleted on activate. A new build never
 *                       reuses a previous shell.
 *  - <assetsCache>    : models + wasm, written by the app's "prepare offline"
 *                       step, cache-first forever. URLs are versioned
 *                       (/models/yamnet/v1/...), so bumping a model means a new
 *                       URL and old + new caches can coexist during an update.
 *  - navigation       : cache-first from the shell, network fallback, and a
 *                       final fallback to the cached index.html when offline.
 *  - everything else  : network, quietly falling back to cache.
 *
 * There is no cross-origin runtime dependency: third-party requests are never
 * cached and are not required by the app.
 */

declare const __BUILD_ID__: string;
declare const __PRECACHE__: string[];
declare const __ASSETS_CACHE__: string;
declare const __ASSETS_MANIFEST__: string;

const BUILD_ID = __BUILD_ID__;
const PRECACHE = __PRECACHE__;
const ASSETS_CACHE = __ASSETS_CACHE__;
const ASSETS_MANIFEST = __ASSETS_MANIFEST__;
const SHELL_CACHE = `snorec-shell-${BUILD_ID}`;

interface ExtendableEventLike {
  waitUntil(promise: Promise<unknown>): void;
}
interface FetchEventLike extends ExtendableEventLike {
  request: Request;
  respondWith(response: Promise<Response> | Response): void;
}
interface MessageEventLike {
  data: any;
  source?: any;
  ports?: any[];
}
interface PushLike {}

const sw = self as unknown as {
  addEventListener: (type: string, cb: (event: any) => void) => void;
  skipWaiting: () => Promise<void>;
  clients: {
    claim: () => Promise<void>;
    matchAll: (options?: any) => Promise<any[]>;
  };
  location: Location;
};

const scopeUrl = new URL(sw.location.href);
const scopePath = scopeUrl.pathname.replace(/sw\.js$/, "");
const SHELL_INDEX = `${scopePath}index.html`;

function broadcast(message: unknown): void {
  sw.clients
    .matchAll({ includeUncontrolled: true, type: "window" })
    .then((clients: any[]) => {
      for (const client of clients) {
        try {
          client.postMessage(message);
        } catch {
          /* a closed tab is not an error */
        }
      }
    })
    .catch(() => {});
}

async function precacheShell(): Promise<void> {
  const cache = await caches.open(SHELL_CACHE);
  let done = 0;
  const failures: string[] = [];
  const total = PRECACHE.length;
  broadcast({ type: "SHELL_PRECACHE_PROGRESS", done, total });

  for (const url of PRECACHE) {
    try {
      const existing = await cache.match(url);
      if (!existing) {
        const request = new Request(url, { cache: "reload" });
        const response = await fetch(request);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        await cache.put(url, response);
      }
    } catch (error) {
      failures.push(`${url} (${(error as Error).message})`);
    }
    done += 1;
    broadcast({ type: "SHELL_PRECACHE_PROGRESS", done, total });
  }

  if (failures.length > 0) {
    // Do not keep a half-precached shell: offline boot would break silently.
    await caches.delete(SHELL_CACHE);
    throw new Error(`Shell precache failed for: ${failures.join(", ")}`);
  }
  broadcast({ type: "SHELL_PRECACHED", total });
}

sw.addEventListener("install", (event: ExtendableEventLike) => {
  event.waitUntil(
    precacheShell().then(() => sw.skipWaiting()),
  );
});

sw.addEventListener("activate", (event: ExtendableEventLike) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(
        names
          .filter(
            (name) =>
              (name.startsWith("snorec-shell-") && name !== SHELL_CACHE) ||
              // Legacy caches from an older asset scheme.
              name.startsWith("snorec-legacy-"),
          )
          .map((name) => caches.delete(name)),
      );
      await sw.clients.claim();
      broadcast({ type: "SHELL_ACTIVE", buildId: BUILD_ID });
    })(),
  );
});

sw.addEventListener("message", (event: MessageEventLike) => {
  const data = event.data;
  if (data?.type === "SKIP_WAITING") {
    void sw.skipWaiting();
  } else if (data?.type === "PING") {
    event.ports?.[0]?.postMessage({ buildId: BUILD_ID, assetsCache: ASSETS_CACHE });
  }
});

function isNavigation(request: Request): boolean {
  return request.mode === "navigate";
}

function isImmutableAsset(url: URL): boolean {
  return (
    url.pathname.includes("/assets/") ||
    url.pathname.startsWith(`${scopePath}models/`) ||
    url.pathname.startsWith(`${scopePath}wasm/`) ||
    url.pathname.startsWith(`${scopePath}icons/`) ||
    url.pathname.startsWith(`${scopePath}fonts/`)
  );
}

async function handleNavigation(request: Request): Promise<Response> {
  const cache = await caches.open(SHELL_CACHE);
  const cached = await cache.match(SHELL_INDEX);
  if (cached) {
    // Refresh the shell in the background for the next visit, never blocking
    // the current one (and never failing when offline).
    void fetch(request)
      .then(async (response) => {
        if (response.ok) await cache.put(SHELL_INDEX, response.clone());
      })
      .catch(() => {});
    return cached;
  }
  try {
    return await fetch(request);
  } catch {
    return new Response(
      "<!doctype html><meta charset=utf-8><title>Offline</title><p>Night Audio is not ready offline yet. Open it once with a connection.",
      { status: 503, headers: { "Content-Type": "text/html; charset=utf-8" } },
    );
  }
}

async function handleAsset(request: Request): Promise<Response> {
  const assets = await caches.open(ASSETS_CACHE);
  const cached = await assets.match(request.url);
  if (cached) return cached;
  const shell = await caches.open(SHELL_CACHE);
  const shellHit = await shell.match(request);
  if (shellHit) return shellHit;
  return fetch(request);
}

sw.addEventListener("fetch", (event: FetchEventLike) => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== sw.location.origin) {
    // No third-party runtime dependency by design. Let it through so failures
    // are visible rather than silently swallowed.
    return;
  }

  if (isNavigation(request)) {
    event.respondWith(handleNavigation(request));
    return;
  }

  if (isImmutableAsset(url) || url.pathname === ASSETS_MANIFEST) {
    event.respondWith(handleAsset(request));
    return;
  }

  // Shell resources (hashed JS/CSS, manifest, sw itself) come from the shell
  // cache first so a cold, offline start never touches the network.
  event.respondWith(
    (async () => {
      const shell = await caches.open(SHELL_CACHE);
      const hit = await shell.match(request);
      if (hit) return hit;
      try {
        return await fetch(request);
      } catch (error) {
        const cached = await caches.match(request);
        if (cached) return cached;
        throw error;
      }
    })(),
  );
});
