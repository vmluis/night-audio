/**
 * Reproducible benchmark harness.
 *
 *   npm run benchmark -- test-audio/synthetic-1h.wav
 *   npm run benchmark -- test-audio/synthetic-9h.m4a --no-ml
 *   npm run benchmark -- test-audio/night.wav --json bench-results/night.json
 *
 * It runs the exact analysis core used by the browser worker (energy scan,
 * gate, candidate build, YAMNet + fusion), and reports the numbers the product
 * promise depends on: seconds per hour, candidates, ML seconds, discarded
 * audio, peak RSS, and network calls.
 *
 * Two honest caveats, printed with the results:
 *  - Node cannot decode M4A through WebCodecs, so M4A is demuxed/decoded via
 *    ffmpeg here. That time is reported separately and is NOT the browser path.
 *  - Peak RSS is the process RSS, not the tab's memory; iOS Safari does not
 *    expose per-tab memory at all (see docs/pwa-test-plan.md).
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";

import { DiskFile } from "./diskFile";
import { WavSource } from "../../src/audio/decode/wav";
import { Mp3Source } from "../../src/audio/decode/mp3";
import { M4aSource } from "../../src/audio/decode/m4a";
import { detectContainer, type ContainerKind } from "../../src/audio/decode/create";
import { runAnalysis } from "../../src/analysis/analyze";
import { DEFAULT_OPTIONS, type AnalysisOptions } from "../../src/types/analysis";
import { EventClassifier } from "../../src/ml/classifier";
import { ClassMap } from "../../src/ml/models/classMap";
import { setWasmPathOverride } from "../../src/ml/models/yamnet";
import { formatClock, formatDuration } from "../../src/lib/format";
import { formatScore, loadTruth, scoreEvents } from "./score";

interface Args {
  file: string;
  ml: boolean;
  json?: string;
  enterDeltaDb?: number;
  noisePercentile?: number;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { file: "", ml: true };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--no-ml") args.ml = false;
    else if (arg === "--ml") args.ml = true;
    else if (arg === "--json") args.json = argv[++i];
    else if (arg === "--enter-delta") args.enterDeltaDb = Number(argv[++i]);
    else if (arg === "--noise-percentile") args.noisePercentile = Number(argv[++i]);
    else if (!arg.startsWith("-")) args.file = arg;
  }
  return args;
}

function convertWithFfmpeg(path: string): { path: string; ms: number; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "snorec-bench-"));
  const target = join(dir, "decoded.wav");
  const started = performance.now();
  execFileSync(
    "ffmpeg",
    ["-hide_banner", "-loglevel", "error", "-y", "-i", path, "-ac", "1", "-c:a", "pcm_s16le", target],
    { stdio: ["ignore", "ignore", "inherit"] },
  );
  const ms = performance.now() - started;
  return {
    path: target,
    ms,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function sampleRss(stop: () => void): () => number {
  let peak = process.memoryUsage().rss;
  const timer = setInterval(() => {
    const current = process.memoryUsage().rss;
    if (current > peak) peak = current;
  }, 100);
  timer.unref();
  return () => {
    clearInterval(timer);
    stop();
    return peak;
  };
}

function countFetch(): { stop: () => number } {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = ((...args: Parameters<typeof fetch>) => {
    calls += 1;
    return original(...args);
  }) as typeof fetch;
  return {
    stop: () => {
      globalThis.fetch = original;
      return calls;
    },
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (!args.file || !existsSync(args.file)) {
    console.error("Usage: npm run benchmark -- <audio-file> [--no-ml] [--json out.json]");
    process.exitCode = 2;
    return;
  }

  const disk = new DiskFile(args.file);
  const container: ContainerKind = await detectContainer(disk.asBlob());
  const sizeMb = disk.size / 1e6;
  const options: AnalysisOptions = {
    ...DEFAULT_OPTIONS,
    energyOnly: !args.ml,
    enterDeltaDb: args.enterDeltaDb ?? DEFAULT_OPTIONS.enterDeltaDb,
    noisePercentile: args.noisePercentile ?? DEFAULT_OPTIONS.noisePercentile,
  };

  console.log(`\nFile: ${args.file}`);
  console.log(`Container: ${container}   Size: ${sizeMb.toFixed(1)} MB`);

  let externalDecodeMs = 0;
  let externalNote = "";
  let cleanup: (() => void) | null = null;
  let source;

  if (container === "m4a") {
    if (typeof (globalThis as { AudioDecoder?: unknown }).AudioDecoder !== "undefined") {
      source = await M4aSource.create(disk.asBlob());
    } else {
      const converted = convertWithFfmpeg(args.file);
      externalDecodeMs = converted.ms;
      externalNote = "ffmpeg (Node has no WebCodecs; the browser path is faster)";
      cleanup = converted.cleanup;
      source = await WavSource.create(new DiskFile(converted.path).asBlob());
    }
  } else if (container === "mp3") {
    source = await Mp3Source.create(disk.asBlob());
  } else if (container === "wav") {
    source = await WavSource.create(disk.asBlob());
  } else {
    throw new Error("Unsupported container for the benchmark.");
  }

  const duration = source.info.durationSec;
  console.log(
    `Format: ${source.info.codec} ${source.info.sampleRate} Hz ${source.info.channels} ch   ` +
      `Duration: ${formatClock(duration)} (${formatDuration(duration)})`,
  );
  if (externalNote) {
    console.log(`External decode: ${(externalDecodeMs / 1000).toFixed(1)} s — ${externalNote}`);
  }

  // --- classifier -----------------------------------------------------------
  let classifier = null as EventClassifier | null;
  let modelBytes = 0;
  let runtimeBytes = 0;
  if (args.ml) {
    const modelPath = "public/models/yamnet/v1/yamnet.onnx";
    const classMapPath = "public/models/yamnet/v1/class-map.json";
    const wasmPath = "node_modules/onnxruntime-web/dist/";
    modelBytes = statSync(modelPath).size;
    runtimeBytes = statSync(join(wasmPath, "ort-wasm-simd-threaded.wasm")).size;
    setWasmPathOverride(pathToFileURL(wasmPath).href);
    const entries = JSON.parse(readFileSync(classMapPath, "utf8"));
    const modelBuffer = readFileSync(modelPath);
    const modelArrayBuffer = modelBuffer.buffer.slice(
      modelBuffer.byteOffset,
      modelBuffer.byteOffset + modelBuffer.byteLength,
    ) as ArrayBuffer;
    const loadStart = performance.now();
    classifier = await EventClassifier.load({
      model: modelArrayBuffer,
      classMap: new ClassMap(entries),
    });
    console.log(`Model load: ${(performance.now() - loadStart).toFixed(0)} ms`);
  }

  // --- run ------------------------------------------------------------------
  const stopFetchCounter = countFetch();
  const peakRss = sampleRss(() => {});

  const started = performance.now();
  const result = await runAnalysis({
    source,
    file: { name: disk.name, size: disk.size, lastModified: disk.lastModified },
    options,
    classifierFactory: async () => classifier,
    onEvent: () => {},
  });
  const wallMs = performance.now() - started;
  const networkCalls = stopFetchCounter.stop();
  const peakBytes = peakRss();
  await classifier?.dispose();
  source.close();
  cleanup?.();

  const summary = result.summary;
  const decodeMs = summary.decodeMs + externalDecodeMs;
  const realtime = duration / (decodeMs / 1000);
  const totalMs = summary.totalMs;

  const lines: string[] = [];
  const row = (label: string, value: string) =>
    lines.push(`${label.padEnd(22)}${value}`);

  row("Duration:", `${formatClock(duration)}  (${formatDuration(duration)})`);
  row("Decode + energy:", `${(decodeMs / 1000).toFixed(1)} s  (×${realtime.toFixed(0)} realtime)`);
  if (externalNote) row("  of which external:", `${(externalDecodeMs / 1000).toFixed(1)} s`);
  row("Gating:", `${(summary.gateMs / 1000).toFixed(2)} s`);
  row("Candidates:", `${summary.candidates}`);
  row(
    "ML:",
    args.ml
      ? `${(summary.mlMs / 1000).toFixed(1)} s  (${summary.inferences} windows, ${summary.mlAudioSec.toFixed(0)} s of audio)`
      : "skipped (--no-ml)",
  );
  row("Total:", `${(totalMs / 1000).toFixed(1)} s  (wall ${(wallMs / 1000).toFixed(1)} s)`);
  row("Audio discarded:", `${(summary.discardedFraction * 100).toFixed(1)}%`);
  row("Noise floor:", `${summary.noiseFloorDb.toFixed(1)} dBFS`);
  row("Enter threshold:", `${summary.enterThresholdDb.toFixed(1)} dBFS`);
  row("Events:", `${result.events.length}`);
  if (args.ml) {
    row("Model:", `${(modelBytes / 1e6).toFixed(1)} MB (+${(runtimeBytes / 1e6).toFixed(1)} MB runtime)`);
  }
  row("Network calls:", `${networkCalls}`);
  row("Peak RSS:", `${(peakBytes / 1e6).toFixed(0)} MB`);

  console.log("\n" + lines.join("\n") + "\n");

  const truth = loadTruth(args.file);
  const score = truth ? scoreEvents(result.events, truth) : null;
  if (score) {
    console.log("Ground truth");
    console.log(formatScore(score).join("\n"));
    console.log("");
  }

  if (args.json) {
    mkdirSync(join(args.json, ".."), { recursive: true });
    writeFileSync(
      args.json,
      JSON.stringify(
        {
          file: args.file,
          container,
          durationSec: duration,
          sizeBytes: disk.size,
          decodeMs,
          externalDecodeMs,
          gateMs: summary.gateMs,
          mlMs: summary.mlMs,
          totalMs,
          wallMs,
          candidates: summary.candidates,
          inferences: summary.inferences,
          mlAudioSec: summary.mlAudioSec,
          discardedFraction: summary.discardedFraction,
          noiseFloorDb: summary.noiseFloorDb,
          enterThresholdDb: summary.enterThresholdDb,
          eventCount: result.events.length,
          modelBytes,
          runtimeBytes,
          networkCalls,
          peakRssBytes: peakBytes,
          decodeInfo: summary.decodeInfo,
          options: summary.options,
          truth: truth ? { scenario: truth.scenario, ...score, matches: undefined, unmatchedEvents: undefined } : null,
          events: result.events.map((event) => ({
            type: event.type,
            start: event.startTime,
            end: event.endTime,
            confidence: event.confidence,
            labels: event.metadata?.labels?.slice(0, 2),
          })),
          measuredAt: new Date().toISOString(),
        },
        null,
        2,
      ),
    );
    console.log(`Wrote ${args.json}`);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
