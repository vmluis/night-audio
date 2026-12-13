/**
 * Service worker registration and update plumbing.
 *
 * We register only in production builds: a dev server with a stale shell cache
 * is a debugging trap. `updateViaCache: "none"` makes the browser revalidate
 * sw.js itself, so a new deploy is picked up on the next visit.
 */

export type WorkerState =
  | "unsupported"
  | "installing"
  | "waiting"
  | "active"
  | "error";

export interface RegistrationResult {
  state: WorkerState;
  error?: string;
}

let registrationPromise: Promise<ServiceWorkerRegistration | null> | null = null;

function activationComplete(registration: ServiceWorkerRegistration): Promise<void> {
  if (registration.active) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const worker = registration.installing ?? registration.waiting;
    if (!worker) {
      reject(new Error("No installing worker"));
      return;
    }
    worker.addEventListener("statechange", () => {
      if (worker.state === "activated") resolve();
      if (worker.state === "redundant") reject(new Error("Worker became redundant"));
    });
  });
}

export async function registerServiceWorker(): Promise<RegistrationResult> {
  if (!("serviceWorker" in navigator)) return { state: "unsupported" };
  if (import.meta.env.DEV && !import.meta.env.VITE_ENABLE_SW) {
    return { state: "unsupported" };
  }

  try {
    const base = import.meta.env.BASE_URL;
    const registration = await navigator.serviceWorker.register(`${base}sw.js`, {
      scope: base,
      updateViaCache: "none",
    });
    registrationPromise = Promise.resolve(registration);

    if (registration.waiting) {
      // A previous build is waiting: activate it immediately, caches are
      // versioned and user data lives in IndexedDB.
      registration.waiting.postMessage({ type: "SKIP_WAITING" });
    }

    await activationComplete(registration);

    if (registration.active && !navigator.serviceWorker.controller) {
      // First install: the page is not controlled until reload. `claim()` in
      // the worker's activate handler normally handles this; wait briefly.
      await new Promise((resolve) => setTimeout(resolve, 300));
    }

    return { state: "active" };
  } catch (error) {
    return { state: "error", error: (error as Error).message };
  }
}

export function waitForController(timeoutMs = 4000): Promise<boolean> {
  if (!("serviceWorker" in navigator)) return Promise.resolve(false);
  if (navigator.serviceWorker.controller) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      navigator.serviceWorker.removeEventListener("controllerchange", onChange);
      resolve(false);
    }, timeoutMs);
    function onChange() {
      clearTimeout(timer);
      navigator.serviceWorker.removeEventListener("controllerchange", onChange);
      resolve(true);
    }
    navigator.serviceWorker.addEventListener("controllerchange", onChange);
  });
}

export async function getRegistration(): Promise<ServiceWorkerRegistration | null> {
  if (!("serviceWorker" in navigator)) return null;
  if (registrationPromise) return registrationPromise;
  try {
    return (await navigator.serviceWorker.getRegistration()) ?? null;
  } catch {
    return null;
  }
}
