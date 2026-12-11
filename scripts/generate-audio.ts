#!/usr/bin/env tsx
/**
 * Synthetic-audio fixture CLI.
 *
 *   npm run generate:audio -- --scenario smoke --duration 60 \
 *     --out test-audio/synthetic-1min.wav
 *   npm run generate:audio -- --all
 *   npm run generate:audio -- --scenario night-9h --format m4a --bitrate 64k
 *
 * WAV output is written with synchronous writes and a 16-bit PCM header, so a
 * 9 h file never exists in RAM. m4a/mp3 output pipes the same WAV byte stream
 * into ffmpeg's stdin; backpressure is respected by awaiting `drain` between
 * chunks instead of letting Node buffer gigabytes.
 *
 * Every audio file gets a sibling `<name>.truth.json` describing the scenario,
 * format and ground-truth events. That file is what the benchmark scores
 * against.
 */

import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";

import {
  createSynthesisStream,
  encodeWavHeader,
  getScenario,
  pcmToInt16Buffer,
  scenarioNames,
} from "./synthetic/index";
import type { GroundTruthEvent, Scenario } from "./synthetic/index";

type OutputFormat = "wav" | "m4a" | "mp3";

interface CliOptions {
  all: boolean;
  scenario?: string;
  duration?: number;
  out?: string;
  format: OutputFormat;
  bitrate?: string;
  sampleRate: number;
  channels: number;
  seed?: number;
}

interface SummaryRow {
  scenario: string;
  durationSec: number;
  events: number;
  detect: number;
  ignore: number;
  file: string;
  bytes: number;
  synthMs: number;
}

const ALL_FILES: Array<{ scenario: string; file: string }> = [
  { scenario: "smoke", file: "synthetic-1min" },
  { scenario: "dense-events", file: "synthetic-10min" },
  { scenario: "night-1h", file: "synthetic-1h" },
  { scenario: "night-3h", file: "synthetic-3h" },
  { scenario: "night-6h", file: "synthetic-6h" },
  { scenario: "night-9h", file: "synthetic-9h" },
];

const USAGE = `Usage:
  npm run generate:audio -- --scenario <name> [options]
  npm run generate:audio -- --all [options]

Scenarios: ${scenarioNames().join(", ")}

Options:
  --scenario <name>      Scenario to synthesize (required unless --all)
  --all                  Write the standard set (1 min, 10 min, 1 h, 3 h, 6 h, 9 h)
  --duration <seconds>   Override the scenario duration
  --out <path>           Output file (default: test-audio/synthetic-<scenario>.<format>)
  --format <wav|m4a|mp3> Output container (default: wav)
  --bitrate <64k|96k>    Lossy bitrate for m4a/mp3 (default: 96k AAC, 128k MP3)
  --sample-rate <hz>     16000 | 44100 | 48000 (default: 16000)
  --channels <1|2>       Output channels (default: 1)
  --seed <n>             Override the scenario seed
  --help                 Show this help
`;

function fail(message: string): never {
  console.error(`\nError: ${message}\n`);
  process.exit(1);
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    all: false,
    format: "wav",
    sampleRate: 16000,
    channels: 1,
  };
  const allowedRate = new Set([16000, 44100, 48000]);

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    const eq = raw.indexOf("=");
    const flag = eq >= 0 ? raw.slice(0, eq) : raw;
    const inline = eq >= 0 ? raw.slice(eq + 1) : undefined;
    const take = (): string => {
      if (inline !== undefined) return inline;
      const value = argv[++i];
      if (value === undefined || value.startsWith("--")) {
        fail(`missing value for ${flag}`);
      }
      return value;
    };

    switch (flag) {
      case "--help":
      case "-h":
        console.log(USAGE);
        process.exit(0);
      case "--all":
        options.all = true;
        break;
      case "--scenario":
        options.scenario = take();
        break;
      case "--duration": {
        const value = Number(take());
        if (!Number.isFinite(value) || value <= 0) fail("--duration must be a positive number");
        options.duration = value;
        break;
      }
      case "--out":
        options.out = take();
        break;
      case "--format": {
        const value = take().toLowerCase();
        if (value !== "wav" && value !== "m4a" && value !== "mp3") {
          fail(`unsupported --format "${value}" (expected wav, m4a or mp3)`);
        }
        options.format = value;
        break;
      }
      case "--bitrate": {
        const value = take();
        if (!/^\d+[kK]$/.test(value)) fail(`--bitrate must look like 64k, 96k, 128k (got "${value}")`);
        options.bitrate = value.toLowerCase();
        break;
      }
      case "--sample-rate": {
        const value = Number(take());
        if (!allowedRate.has(value)) fail("--sample-rate must be 16000, 44100 or 48000");
        options.sampleRate = value;
        break;
      }
      case "--channels": {
        const value = Number(take());
        if (value !== 1 && value !== 2) fail("--channels must be 1 or 2");
        options.channels = value;
        break;
      }
      case "--seed": {
        const value = Number(take());
        if (!Number.isInteger(value)) fail("--seed must be an integer");
        options.seed = value;
        break;
      }
      default:
        fail(`unknown option "${raw}"\n\n${USAGE}`);
    }
  }

  if (options.all) {
    if (options.scenario || options.out || options.duration !== undefined) {
      fail("--all cannot be combined with --scenario, --out or --duration");
    }
  } else if (!options.scenario) {
    fail(`one of --scenario or --all is required\n\n${USAGE}`);
  }
  return options;
}

function extensionFor(format: OutputFormat): string {
  return format;
}

function resolveOutputPath(options: CliOptions, scenarioName: string, fileStem?: string): string {
  if (options.out) {
    const ext = path.extname(options.out).toLowerCase().replace(".", "");
    if (ext && ext !== options.format) {
      fail(`--out "${options.out}" does not match --format ${options.format}`);
    }
    return options.out.toLowerCase().endsWith(`.${options.format}`)
      ? options.out
      : `${options.out}.${options.format}`;
  }
  const stem = fileStem ?? `synthetic-${scenarioName}`;
  return path.join("test-audio", `${stem}.${extensionFor(options.format)}`);
}

function truthPathFor(audioPath: string): string {
  const dir = path.dirname(audioPath);
  const base = path.basename(audioPath).replace(/\.(wav|m4a|mp3)$/i, "");
  return path.join(dir, `${base}.truth.json`);
}

function resolveScenario(name: string, options: CliOptions): Scenario {
  const scenario = getScenario(name, options.duration);
  if (options.seed !== undefined) scenario.seed = options.seed;
  return scenario;
}

/** Verify ffmpeg exists before spending a minute synthesizing. */
function findFfmpeg(): string | null {
  for (const candidate of ["ffmpeg", "/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"]) {
    const probe = spawnSync(candidate, ["-version"], { stdio: "ignore" });
    if (!probe.error && probe.status === 0) return candidate;
  }
  return null;
}

function writeWavFile(scenario: Scenario, outPath: string, options: CliOptions): void {
  const stream = createSynthesisStream(scenario, {
    sampleRate: options.sampleRate,
    channels: options.channels,
  });
  const tmpPath = `${outPath}.part`;
  const fd = fs.openSync(tmpPath, "w");
  let closed = false;
  try {
    fs.writeSync(
      fd,
      encodeWavHeader({
        sampleRate: stream.sampleRate,
        channels: stream.channels,
        totalFrames: stream.totalFrames,
      }),
    );
    for (let chunk = stream.next(); chunk !== null; chunk = stream.next()) {
      fs.writeSync(fd, pcmToInt16Buffer(chunk));
    }
  } catch (error) {
    if (!closed) fs.closeSync(fd);
    closed = true;
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // best effort
    }
    throw error;
  } finally {
    if (!closed) fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, outPath);
}

/**
 * Pipe the streaming WAV into ffmpeg. No temporary WAV is written: the header
 * has exact sizes, so ffmpeg can demux a non-seekable pipe.
 */
async function writeLossyFile(
  scenario: Scenario,
  outPath: string,
  options: CliOptions,
  ffmpeg: string,
): Promise<void> {
  const stream = createSynthesisStream(scenario, {
    sampleRate: options.sampleRate,
    channels: options.channels,
  });
  const codec = options.format === "m4a" ? "aac" : "libmp3lame";
  const bitrate = options.bitrate ?? (options.format === "m4a" ? "96k" : "128k");

  const child = spawn(
    ffmpeg,
    [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "wav",
      "-i",
      "-",
      "-c:a",
      codec,
      "-b:a",
      bitrate,
      outPath,
    ],
    { stdio: ["pipe", "inherit", "inherit"] },
  );

  let spawnError: Error | null = null;
  child.on("error", (error) => {
    spawnError = error;
  });
  // An ffmpeg failure closes the pipe; swallow the resulting EPIPE, the exit
  // code check below reports the real problem.
  child.stdin.on("error", () => {});

  try {
    child.stdin.write(
      encodeWavHeader({
        sampleRate: stream.sampleRate,
        channels: stream.channels,
        totalFrames: stream.totalFrames,
      }),
    );
    for (let chunk = stream.next(); chunk !== null; chunk = stream.next()) {
      if (spawnError) throw spawnError;
      if (!child.stdin.write(pcmToInt16Buffer(chunk))) {
        await once(child.stdin, "drain");
      }
    }
    child.stdin.end();
    const [code] = (await once(child, "close")) as [number | null, NodeJS.Signals | null];
    if (code !== 0) {
      throw new Error(`ffmpeg exited with code ${code ?? "unknown"}`);
    }
  } catch (error) {
    child.kill();
    try {
      fs.unlinkSync(outPath);
    } catch {
      // best effort
    }
    throw error;
  }
}

function writeTruth(
  scenario: Scenario,
  audioPath: string,
  options: CliOptions,
): { events: number; detect: number; ignore: number } {
  const events: GroundTruthEvent[] = scenario.events.map((event) => ({ ...event }));
  const detect = events.filter((event) => event.expected === "detect").length;
  const ignore = events.length - detect;
  const truth = {
    format: "snorec-synthetic-truth@1",
    scenario: scenario.name,
    profile: scenario.profile,
    seed: scenario.seed,
    sampleRate: options.sampleRate,
    channels: options.channels,
    durationSec: scenario.durationSec,
    audioFile: path.basename(audioPath),
    counts: { total: events.length, detect, ignore },
    events,
  };
  fs.writeFileSync(truthPathFor(audioPath), `${JSON.stringify(truth, null, 2)}\n`, "utf8");
  return { events: events.length, detect, ignore };
}

function formatBytes(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(2)} GB`;
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(2)} MB`;
  if (bytes >= 1e3) return `${(bytes / 1e3).toFixed(1)} KB`;
  return `${bytes} B`;
}

function formatDuration(seconds: number): string {
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function printSummary(rows: SummaryRow[]): void {
  const header = ["scenario", "duration", "events", "detect", "ignore", "size", "synth", "throughput"];
  const body = rows.map((row) => [
    row.scenario,
    formatDuration(row.durationSec),
    String(row.events),
    String(row.detect),
    String(row.ignore),
    formatBytes(row.bytes),
    `${(row.synthMs / 1000).toFixed(2)} s`,
    `${Math.round(row.durationSec / (row.synthMs / 1000)).toLocaleString("en-US")}x`,
  ]);
  const widths = header.map((cell, column) =>
    Math.max(cell.length, ...body.map((row) => row[column].length)),
  );
  const line = (cells: string[]): string =>
    cells.map((cell, column) => cell.padEnd(widths[column])).join("  ");

  console.log(`\n${line(header)}`);
  console.log(widths.map((width) => "-".repeat(width)).join("  "));
  for (const row of body) console.log(line(row));
  console.log("");
}

async function generateOne(
  scenarioName: string,
  options: CliOptions,
  outPath: string,
  ffmpeg: string | null,
): Promise<SummaryRow> {
  const scenario = resolveScenario(scenarioName, options);
  const actualOut = outPath;
  const dir = path.dirname(actualOut);
  fs.mkdirSync(dir, { recursive: true });

  if (options.format !== "wav" && !ffmpeg) {
    fail(
      "ffmpeg was not found on PATH (or at /opt/homebrew/bin/ffmpeg). Install it with `brew install ffmpeg`, or use --format wav.",
    );
  }

  console.log(
    `Generating ${scenario.name} (${formatDuration(scenario.durationSec)}, ${options.format.toUpperCase()}) -> ${actualOut}`,
  );
  const started = performance.now();
  if (options.format === "wav") {
    writeWavFile(scenario, actualOut, options);
  } else {
    await writeLossyFile(scenario, actualOut, options, ffmpeg!);
  }
  const synthMs = performance.now() - started;

  const counts = writeTruth(scenario, actualOut, options);
  const bytes = fs.statSync(actualOut).size;
  return {
    scenario: scenario.name,
    durationSec: scenario.durationSec,
    events: counts.events,
    detect: counts.detect,
    ignore: counts.ignore,
    file: actualOut,
    bytes,
    synthMs,
  };
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const ffmpeg = options.format === "wav" ? null : findFfmpeg();
  const rows: SummaryRow[] = [];

  if (options.all) {
    for (const entry of ALL_FILES) {
      const outPath = resolveOutputPath(options, entry.scenario, entry.file);
      rows.push(await generateOne(entry.scenario, options, outPath, ffmpeg));
    }
  } else {
    rows.push(
      await generateOne(
        options.scenario!,
        options,
        resolveOutputPath(options, options.scenario!),
        ffmpeg,
      ),
    );
  }

  printSummary(rows);
  for (const row of rows) {
    console.log(`truth: ${truthPathFor(row.file)}`);
  }
}

main().catch((error: unknown) => {
  console.error(`\nError: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
