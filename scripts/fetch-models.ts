/**
 * Fetches and vendors everything the app needs offline.
 *
 * Everything is written under public/ with a version in the path, so a model
 * upgrade is a new URL (and therefore a new cache entry) rather than a mutation
 * of an existing one. Re-running is a no-op when files are already correct.
 *
 *   npm run fetch:models
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseCsv } from "./lib/csv";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PUBLIC = join(ROOT, "public");

interface Download {
  url: string;
  dest: string;
  sha256: string;
  /** Human readable, written into the manifest. */
  label: string;
}

const DOWNLOADS: Download[] = [
  {
    url: "https://huggingface.co/rostrumstudios/yamnet/resolve/main/yamnet.onnx",
    dest: "models/yamnet/v1/yamnet.onnx",
    sha256: "1510041dce24a2e9e84ec546807ac408ae496da6d1ed41bc3ccba649623f8e19",
    label: "YAMNet (AudioSet) — Apache-2.0",
  },
];

const ORT_DIR = join(ROOT, "node_modules/onnxruntime-web/dist");
const ORT_WASM = ["ort-wasm-simd-threaded.wasm", "ort-wasm-simd-threaded.mjs"];

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  hash.update(readFileSync(path));
  return hash.digest("hex");
}

async function download(entry: Download): Promise<void> {
  const dest = join(PUBLIC, entry.dest);
  if (existsSync(dest) && (await sha256File(dest)) === entry.sha256) {
    console.log(`✓ ${entry.dest} (already present)`);
    return;
  }
  mkdirSync(join(dest, ".."), { recursive: true });
  console.log(`↓ ${entry.label}\n  ${entry.url}`);
  const response = await fetch(entry.url, { redirect: "follow" });
  if (!response.ok || !response.body) {
    throw new Error(`Download failed (${response.status}) for ${entry.url}`);
  }
  const chunks: Uint8Array[] = [];
  const reader = response.body.getReader();
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.byteLength;
  }
  const buffer = Buffer.concat(chunks.map((c) => Buffer.from(c)));
  const hash = createHash("sha256").update(buffer).digest("hex");
  if (hash !== entry.sha256) {
    throw new Error(
      `Checksum mismatch for ${entry.dest}\n  expected ${entry.sha256}\n  got      ${hash}`,
    );
  }
  writeFileSync(dest, buffer);
  console.log(`  ${(received / 1e6).toFixed(1)} MB, sha256 ok`);
}

function copyOrt(): void {
  const targetDir = join(PUBLIC, "wasm/ort/1.31.1");
  mkdirSync(targetDir, { recursive: true });
  for (const file of ORT_WASM) {
    const source = join(ORT_DIR, file);
    if (!existsSync(source)) throw new Error(`Missing ${source}; run npm install.`);
    const target = join(targetDir, file);
    copyFileSync(source, target);
    console.log(`✓ wasm/ort/1.31.1/${file} (${(statSync(target).size / 1e6).toFixed(1)} MB)`);
  }
}

function vendorGlue(): void {
  const source = join(ORT_DIR, "ort-wasm-simd-threaded.mjs");
  const target = join(ROOT, "src/ml/runtime/ort-glue.mjs");
  if (!existsSync(source)) throw new Error(`Missing ${source}; run npm install.`);
  copyFileSync(source, target);
  console.log(`✓ src/ml/runtime/ort-glue.mjs (${(statSync(target).size / 1024).toFixed(0)} KB)`);
}

function vendorClassMap(): void {
  const source = join(ROOT, "docs/yamnet-class-map.csv");
  const rows = parseCsv(readFileSync(source, "utf8"));
  const header = rows.shift();
  if (!header || header[0] !== "index") {
    throw new Error("Unexpected class map format");
  }
  const dir = join(PUBLIC, "models/yamnet/v1");
  mkdirSync(dir, { recursive: true });
  copyFileSync(source, join(dir, "class-map.csv"));
  copyFileSync(join(ROOT, "docs/yamnet-class-map.NOTICE.md"), join(dir, "class-map.NOTICE.md"));

  const entries = rows
    .filter((row) => row.length >= 5)
    .map((row) => ({
      index: Number(row[0]),
      name: row[2]!,
      category: row[3]!,
      weight: Number(row[4]),
    }));
  writeFileSync(join(dir, "class-map.json"), JSON.stringify(entries, null, 0));
  console.log(`✓ models/yamnet/v1/class-map.json (${entries.length} curated classes)`);
}

function writeNotices(): void {
  const notices = `# Model and runtime notices

## YAMNet

- Model: YAMNet (AudioSet sound event classifier), Google LLC.
- Weights licence: Apache License 2.0 — https://www.apache.org/licenses/LICENSE-2.0
- Source of this ONNX export: https://huggingface.co/rostrumstudios/yamnet
  (tf2onnx export of Google's \`audioset/yamnet.h5\`; weights verified 1:1).
- Input: mono 16 kHz float32 waveform. Outputs: 521 AudioSet class scores,
  1024-d embedding, log-mel spectrogram.

## AudioSet ontology labels

- The class names in \`class-map.csv\` / \`class-map.json\` come from the AudioSet
  ontology, licensed CC BY-SA 4.0 — https://creativecommons.org/licenses/by-sa/4.0/
- Attribution: "Sound event labels from the AudioSet ontology (Google), CC BY-SA 4.0."
- These files are separate data assets, shipped unmodified apart from selecting
  and annotating 92 of the 521 rows. The application code is not derived from them.

## ONNX Runtime Web

- Copyright (c) Microsoft Corporation. MIT License.
- https://github.com/microsoft/onnxruntime

## mpg123 (MP3 decoding)

- The MP3 decoder WebAssembly module bundled by \`mpg123-decoder\` is built from
  mpg123, licensed LGPL-2.1. It is loaded as a separate, unmodified module.
- https://www.mpg123.de/
`;
  const dir = join(PUBLIC, "models");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "THIRD-PARTY-NOTICES.md"), notices);
}

async function main(): Promise<void> {
  for (const entry of DOWNLOADS) await download(entry);
  copyOrt();
  vendorGlue();
  vendorClassMap();
  writeNotices();
  console.log("\nOffline assets ready.");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
