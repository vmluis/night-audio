/**
 * Shared, build-time constants for the offline layer.
 *
 * The service worker is a separate bundle, so it receives ASSETS_CACHE via a
 * build-time `define` (see scripts/vite-plugin-offline.ts). Keep the two in
 * sync by bumping ASSETS_VERSION here; model paths carry the same version in
 * their URL (models/<name>/v1/...), so a cache and its URLs can never drift.
 */

export const ASSETS_VERSION = "v1";
export const ASSETS_CACHE = `snorec-assets-${ASSETS_VERSION}`;
export const SHELL_CACHE_PREFIX = "snorec-shell-";
export const MANIFEST_URL = "/assets-manifest.json";

export interface AssetManifestEntry {
  url: string;
  bytes: number;
  sha256: string;
  kind: "model" | "wasm" | "data";
}

export interface AssetManifest {
  version: string;
  buildId: string;
  generatedAt: string;
  assets: AssetManifestEntry[];
}

export interface OfflineStatus {
  /** A service worker is installed and active. */
  workerActive: boolean;
  /** The current page is controlled by the service worker (offline boot works). */
  controlled: boolean;
  /** Every asset in the manifest is present in Cache Storage. */
  assetsCached: boolean;
  /** bytes / totalBytes for the model + wasm payload. */
  cachedBytes: number;
  totalBytes: number;
  /** Everything needed to work with the network off. */
  ready: boolean;
}

export const EMPTY_STATUS: OfflineStatus = {
  workerActive: false,
  controlled: false,
  assetsCached: false,
  cachedBytes: 0,
  totalBytes: 0,
  ready: false,
};
