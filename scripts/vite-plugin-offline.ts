import { build as esbuild } from "esbuild";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { Plugin, ResolvedConfig } from "vite";
import { ASSETS_CACHE, ASSETS_VERSION } from "../src/offline/constants.ts";

const SW_ENTRY = "src/offline/serviceWorker/sw.ts";

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

const sha256 = (data: Buffer | string) =>
  createHash("sha256").update(data).digest("hex");

/**
 * A tiny hand-rolled asset split:
 *  - shell: html/js/css/icons/fonts/manifest -> precached during SW install
 *  - assets: versioned models + wasm -> downloaded explicitly by the app with
 *    progress, then served cache-first. Model URLs carry a version segment.
 */
function classify(relUrl: string): "model" | "wasm" | "data" | null {
  if (/^\/models\/.+\/v\d+\//.test(relUrl)) return "model";
  if (/^\/wasm\/.+\/v?\d+/.test(relUrl)) return "wasm";
  return null;
}

export function offlinePlugin(): Plugin {
  let config: ResolvedConfig;
  return {
    name: "snorec:offline",
    apply: "build",
    configResolved(resolved) {
      config = resolved;
    },
    async generateBundle(_options, bundle) {
      const base = config.base.endsWith("/") ? config.base : `${config.base}/`;
      const withBase = (url: string) => (base === "/" ? url : `${base}${url.slice(1)}`);
      const fromBundle = Object.keys(bundle)
        .filter((file) => !file.endsWith(".map"))
        .map((file) => "/" + file.split(sep).join("/"));

      const publicFiles = walk(config.publicDir)
        .map((file) => "/" + relative(config.publicDir, file).split(sep).join("/"))
        .filter((url) => !url.endsWith(".DS_Store"));

      const assetUrls = publicFiles.filter((url) => classify(url) !== null);
      // ONNX Runtime's bundle references its .wasm through `new URL(…, import.meta.url)`,
      // so Vite emits a 14.8 MB copy under /assets. We point `wasmPaths` at the
      // versioned public file instead (so it downloads with progress and lives in
      // the asset cache), so this copy must never enter the shell precache: it
      // would double the first-visit download and defeat the prepare step.
      const isPrecacheable = (url: string) => !url.endsWith(".wasm");

      const shellUrls = [
        ...new Set([
          "/",
          ...fromBundle.filter(isPrecacheable),
          ...publicFiles.filter((url) => classify(url) === null && isPrecacheable(url)),
          "/assets-manifest.json",
        ]),
      ].sort().map(withBase);

      const assets = assetUrls
        .sort()
        .map((url) => {
          const absolute = join(config.publicDir, url);
          const bytes = statSync(absolute).size;
          const kind = classify(url) as "model" | "wasm" | "data";
          return { url: withBase(url), bytes, sha256: sha256(readFileSync(absolute)), kind };
        });

      if (assets.length === 0) {
        this.warn(
          "No model/wasm assets found under public/models or public/wasm. " +
            "Run `npm run fetch:models` before building, otherwise the app has nothing to prepare offline.",
        );
      }

      const buildId = sha256(
        JSON.stringify([shellUrls, config.command, Date.now()]),
      ).slice(0, 10);

      this.emitFile({
        type: "asset",
        fileName: "assets-manifest.json",
        source: JSON.stringify(
          {
            version: ASSETS_VERSION,
            buildId,
            generatedAt: new Date().toISOString(),
            assets,
          },
          null,
          2,
        ),
      });

      const result = await esbuild({
        entryPoints: [SW_ENTRY],
        bundle: true,
        format: "iife",
        target: "es2020",
        write: false,
        minify: true,
        legalComments: "none",
        define: {
          __BUILD_ID__: JSON.stringify(buildId),
          __PRECACHE__: JSON.stringify(shellUrls),
          __ASSETS_CACHE__: JSON.stringify(ASSETS_CACHE),
          __ASSETS_MANIFEST__: JSON.stringify(withBase("/assets-manifest.json")),
        },
      });

      const source = result.outputFiles[0]?.text ?? "";
      if (!source) throw new Error("Failed to build service worker");

      this.emitFile({ type: "asset", fileName: "sw.js", source });

      const totalBytes = assets.reduce((sum, a) => sum + a.bytes, 0);
      config.logger.info(
        `offline: ${shellUrls.length} shell entries, ${assets.length} model/wasm assets ` +
          `(${(totalBytes / 1e6).toFixed(1)} MB), build ${buildId}`,
      );
    },
  };
}
