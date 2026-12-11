#!/usr/bin/env tsx
/**
 * Self-test for the synthetic fixture generator.
 *
 *   tsx scripts/synthetic/selftest.ts          full run (includes 9 h streaming)
 *   tsx scripts/synthetic/selftest.ts --quick  skip the 9 h pass while iterating
 *
 * Checks:
 *   1. determinism: same seed + different chunk sizes -> identical PCM hash
 *   2. no clipping: peak |x| <= 0.99 on every scenario
 *   3. level margins: RMS of each event vs the local background, in dB
 *   4. 9 h streaming: frame count, wall time, peak RSS (bounded memory)
 *   5. ground truth: in range, non-overlapping, documented event counts
 *   6. gate sanity: a simplified energy gate implementing DEFAULT_OPTIONS finds
 *      the expected detect events and rejects the ignore ones (this is a check
 *      on the fixtures, not on the real analyser)
 */

import { DEFAULT_OPTIONS } from "../../src/types/analysis";
import { gainToDb } from "./dsp";
import {
  getScenario,
  scenarioNames,
  seedRng,
  synthesizeScenario,
  synthesizeScenarioStreaming,
} from "./index";
import type { GroundTruthEvent, Scenario } from "./index";

const SAMPLE_RATE = 16000;
const PEAK_LIMIT = 0.99;
const QUICK = process.argv.includes("--quick");

let failures = 0;

function check(ok: boolean, label: string, detail = ""): void {
  if (!ok) failures++;
  const status = ok ? "PASS" : "FAIL";
  console.log(`${status}  ${label}${detail ? `  [${detail}]` : ""}`);
}

function section(title: string): void {
  console.log(`\n== ${title} ==`);
}

function hashPcm(pcm: Float32Array): string {
  // FNV-1a over the 16-bit values that actually reach the WAV file.
  let h = 0x811c9dc5;
  for (let i = 0; i < pcm.length; i++) {
    let sample = Math.round(pcm[i] * 32767);
    if (sample > 32767) sample = 32767;
    else if (sample < -32768) sample = -32768;
    h ^= sample & 0xff;
    h = Math.imul(h, 0x01000193);
    h ^= (sample >>> 8) & 0xff;
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

function formatSec(seconds: number): string {
  if (seconds >= 3600) return `${(seconds / 3600).toFixed(2)} h`;
  if (seconds >= 60) return `${(seconds / 60).toFixed(1)} min`;
  return `${seconds.toFixed(1)} s`;
}

/* -------------------------------------------------------------------------- */
/* 1. determinism                                                              */
/* -------------------------------------------------------------------------- */

function testDeterminism(): void {
  section("Determinism");
  const rngA = seedRng(123456789);
  const rngB = seedRng(123456789);
  let equal = true;
  for (let i = 0; i < 10_000; i++) {
    if (rngA() !== rngB()) {
      equal = false;
      break;
    }
  }
  check(equal, "seedRng(seed) repeats identically (10 000 draws)");

  const scenario = getScenario("smoke");
  const a = synthesizeScenario(scenario, { sampleRate: SAMPLE_RATE, chunkFrames: 4096 });
  const b = synthesizeScenario(scenario, { sampleRate: SAMPLE_RATE, chunkFrames: 16_384 });
  const hashA = hashPcm(a.pcm);
  const hashB = hashPcm(b.pcm);
  check(
    hashA === hashB,
    "smoke: 4 096-frame chunks == 16 384-frame chunks",
    `${hashA} vs ${hashB}`,
  );

  const c = synthesizeScenario(scenario, { sampleRate: SAMPLE_RATE, chunkFrames: 4096 });
  check(hashPcm(c.pcm) === hashA, "smoke: second run is bit-identical", hashA);

  let sameSamples = a.pcm.length === b.pcm.length;
  if (sameSamples) {
    for (let i = 0; i < a.pcm.length; i++) {
      if (a.pcm[i] !== b.pcm[i]) {
        sameSamples = false;
        break;
      }
    }
  }
  check(sameSamples, "smoke: chunk-size independence holds sample by sample");
}

/* -------------------------------------------------------------------------- */
/* 2. clipping                                                                 */
/* -------------------------------------------------------------------------- */

function scanPeak(scenario: Scenario): { peak: number; frames: number } {
  let peak = 0;
  let frames = 0;
  synthesizeScenarioStreaming(
    scenario,
    (pcm) => {
      frames += pcm.length;
      for (let i = 0; i < pcm.length; i++) {
        const a = Math.abs(pcm[i]);
        if (a > peak) peak = a;
      }
    },
    { sampleRate: SAMPLE_RATE, channels: 1 },
  );
  return { peak, frames };
}

function testClipping(): void {
  section("Clipping");
  for (const name of ["smoke", "dense-events", "night-1h", "silence-only", "constant-noise"]) {
    const scenario = getScenario(name);
    const { peak, frames } = scanPeak(scenario);
    const expectedFrames = Math.round(scenario.durationSec * SAMPLE_RATE);
    check(
      peak <= PEAK_LIMIT && frames === expectedFrames,
      `${name}: peak ${peak.toFixed(4)} <= ${PEAK_LIMIT}, ${frames} frames`,
    );
  }
}

/* -------------------------------------------------------------------------- */
/* 3. level margins                                                            */
/* -------------------------------------------------------------------------- */

interface LevelRow {
  scenario: string;
  kind: string;
  expected: GroundTruthEvent["expected"];
  durationSec: number;
  bgDb: number;
  eventDb: number;
  deltaDb: number;
}

function measureLevels(scenario: Scenario): LevelRow[] {
  const events = scenario.events;
  const picks: Array<{
    event: GroundTruthEvent;
    bgFrom: number;
    bgTo: number;
    evFrom: number;
    evTo: number;
    bgSum: number;
    evSum: number;
    bgCount: number;
    evCount: number;
  }> = [];

  for (const event of events) {
    if (event.kind === "silence-gap") continue;
    const bgFrom = Math.max(0, event.start - 4);
    const bgTo = Math.max(bgFrom, event.start - 1.5);
    if (bgTo - bgFrom < 0.5) continue;
    // Reject a background window that contains another event.
    const dirty = events.some(
      (other) =>
        other !== event &&
        Math.min(bgTo, other.end) - Math.max(bgFrom, other.start) > 0.005,
    );
    if (dirty) continue;
    picks.push({
      event,
      bgFrom,
      bgTo,
      evFrom: event.start,
      evTo: event.end,
      bgSum: 0,
      evSum: 0,
      bgCount: 0,
      evCount: 0,
    });
  }

  synthesizeScenarioStreaming(
    scenario,
    (pcm, startFrame) => {
      const endFrame = startFrame + pcm.length;
      for (const pick of picks) {
        const bgFrom = Math.max(startFrame, Math.round(pick.bgFrom * SAMPLE_RATE));
        const bgTo = Math.min(endFrame, Math.round(pick.bgTo * SAMPLE_RATE));
        if (bgTo > bgFrom) {
          for (let f = bgFrom; f < bgTo; f++) {
            const v = pcm[f - startFrame];
            pick.bgSum += v * v;
          }
          pick.bgCount += bgTo - bgFrom;
        }
        const evFrom = Math.max(startFrame, Math.round(pick.evFrom * SAMPLE_RATE));
        const evTo = Math.min(endFrame, Math.round(pick.evTo * SAMPLE_RATE));
        if (evTo > evFrom) {
          for (let f = evFrom; f < evTo; f++) {
            const v = pcm[f - startFrame];
            pick.evSum += v * v;
          }
          pick.evCount += evTo - evFrom;
        }
      }
    },
    { sampleRate: SAMPLE_RATE, channels: 1 },
  );

  const rows: LevelRow[] = [];
  for (const pick of picks) {
    if (!pick.bgCount || !pick.evCount) continue;
    const bgDb = gainToDb(Math.sqrt(pick.bgSum / pick.bgCount));
    const eventDb = gainToDb(Math.sqrt(pick.evSum / pick.evCount));
    rows.push({
      scenario: scenario.name,
      kind: pick.event.kind,
      expected: pick.event.expected,
      durationSec: pick.event.end - pick.event.start,
      bgDb,
      eventDb,
      deltaDb: eventDb - bgDb,
    });
  }
  return rows;
}

function testLevels(): void {
  section("Level margins (RMS over the event vs local background)");
  const scenarios = ["smoke", "night-1h", "dense-events"].map((name) => getScenario(name));
  const rows: LevelRow[] = [];
  for (const scenario of scenarios) {
    const measured = measureLevels(scenario);
    for (const row of measured) rows.push(row);
  }

  for (const row of rows) {
    const tag =
      row.expected === "detect"
        ? "detect"
        : row.kind === "click" || row.kind === "glitch"
          ? "ignore/click"
          : "ignore";
    console.log(
      `  ${row.scenario.padEnd(13)} ${row.kind.padEnd(12)} ${tag.padEnd(12)} ` +
        `bg ${row.bgDb.toFixed(1).padStart(6)} dBFS  ` +
        `event ${row.eventDb.toFixed(1).padStart(6)} dBFS  ` +
        `delta +${row.deltaDb.toFixed(1).padStart(5)} dB`,
    );
    if (row.expected === "detect") {
      check(
        row.deltaDb >= 10,
        `${row.scenario}/${row.kind}: detectable margin`,
        `${row.deltaDb.toFixed(1)} dB`,
      );
    } else if (row.kind !== "click" && row.kind !== "glitch") {
      check(
        row.deltaDb < 9,
        `${row.scenario}/${row.kind}: ignore margin below gate`,
        `${row.deltaDb.toFixed(1)} dB`,
      );
    }
  }

  const faintRustle = rows.find((r) => r.scenario === "smoke" && r.kind === "rustle");
  check(!!faintRustle, "smoke: faint rustle was measured");
}

/* -------------------------------------------------------------------------- */
/* 3b. background drift: a fixed absolute threshold must be impossible         */
/* -------------------------------------------------------------------------- */

function testDrift(): void {
  section("Background drift (constant-noise, 1 s RMS windows)");
  const scenario = getScenario("constant-noise");
  const sr = 16_000;
  const windowFrames = sr;
  const levels: number[] = [];
  let sum = 0;
  let count = 0;
  synthesizeScenarioStreaming(
    scenario,
    (pcm) => {
      for (let i = 0; i < pcm.length; i++) {
        sum += pcm[i] * pcm[i];
        count++;
        if (count === windowFrames) {
          levels.push(gainToDb(Math.sqrt(sum / count)));
          sum = 0;
          count = 0;
        }
      }
    },
    { sampleRate: sr, channels: 1 },
  );
  const min = Math.min(...levels);
  const max = Math.max(...levels);
  check(
    max - min >= 3,
    "background level varies by at least 3 dB across minutes",
    `${min.toFixed(1)} .. ${max.toFixed(1)} dBFS (spread ${(max - min).toFixed(1)} dB)`,
  );
}

/* -------------------------------------------------------------------------- */
/* 4. ground truth validity + documented counts                                */
/* -------------------------------------------------------------------------- */

const EXPECTED_COUNTS: Record<string, { total: number; detect: number; ignore: number }> = {
  smoke: { total: 6, detect: 3, ignore: 3 },
  "night-1h": { total: 13, detect: 8, ignore: 5 },
  "night-3h": { total: 11, detect: 6, ignore: 5 },
  "night-6h": { total: 21, detect: 12, ignore: 9 },
  "night-9h": { total: 32, detect: 18, ignore: 14 },
  "dense-events": { total: 36, detect: 30, ignore: 6 },
  "silence-only": { total: 0, detect: 0, ignore: 0 },
  "constant-noise": { total: 0, detect: 0, ignore: 0 },
};

function testTruth(): void {
  section("Ground truth");
  for (const name of scenarioNames()) {
    const scenario = getScenario(name);
    const events = scenario.events;
    let sorted = true;
    let inRange = true;
    let noOverlap = true;
    for (let i = 0; i < events.length; i++) {
      const event = events[i];
      if (event.end <= event.start || event.start < 0 || event.end > scenario.durationSec + 1e-9) {
        inRange = false;
      }
      if (i > 0) {
        if (event.start < events[i - 1].start) sorted = false;
        if (events[i - 1].end > event.start + 1e-9) noOverlap = false;
      }
    }
    const detect = events.filter((e) => e.expected === "detect").length;
    const expected = EXPECTED_COUNTS[name];
    check(
      sorted && inRange && noOverlap,
      `${name}: ${events.length} events in range, sorted, non-overlapping`,
    );
    check(
      detect === expected.detect && events.length === expected.total,
      `${name}: documented counts`,
      `detect ${detect}/${expected.detect}, total ${events.length}/${expected.total}`,
    );
  }

  const shortened = getScenario("night-9h", 7200);
  check(
    shortened.events.every(
      (e) => e.start >= 0 && e.end <= shortened.durationSec + 1e-9 && e.end > e.start,
    ),
    "night-9h @ 2 h: regenerated events stay inside the duration",
    `${shortened.events.length} events`,
  );
  for (let i = 1; i < shortened.events.length; i++) {
    if (shortened.events[i - 1].end > shortened.events[i].start + 1e-9) {
      check(false, "night-9h @ 2 h: regenerated events overlap");
      return;
    }
  }
  check(true, "night-9h @ 2 h: regenerated events do not overlap");
}

/* -------------------------------------------------------------------------- */
/* 5. simplified gate sanity                                                   */
/* -------------------------------------------------------------------------- */

interface GateRun {
  startSec: number;
  endSec: number;
}

function frameDbSeries(scenario: Scenario): { db: Float32Array; frameMs: number } {
  const frameMs = DEFAULT_OPTIONS.frameMs;
  const frameLen = Math.round((SAMPLE_RATE * frameMs) / 1000);
  const totalFrames = Math.round(scenario.durationSec * SAMPLE_RATE);
  const db = new Float32Array(Math.ceil(totalFrames / frameLen) + 1);
  let count = 0;
  let fill = 0;
  const carry = new Float32Array(frameLen);
  synthesizeScenarioStreaming(
    scenario,
    (pcm) => {
      for (let i = 0; i < pcm.length; i++) {
        carry[fill++] = pcm[i];
        if (fill === frameLen) {
          let sum = 0;
          for (let k = 0; k < frameLen; k++) sum += carry[k] * carry[k];
          db[count++] = 10 * Math.log10(Math.max(sum / frameLen, 1e-20));
          fill = 0;
        }
      }
    },
    { sampleRate: SAMPLE_RATE, channels: 1 },
  );
  return { db: db.subarray(0, count), frameMs };
}

function runGate(series: { db: Float32Array; frameMs: number }): {
  runs: GateRun[];
  floorDb: number;
  enterDb: number;
} {
  const sorted = Float32Array.from(series.db).sort();
  const floorDb =
    sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * DEFAULT_OPTIONS.noisePercentile))] ??
    -120;
  const enterDb = floorDb + DEFAULT_OPTIONS.enterDeltaDb;
  const exitDb = floorDb + DEFAULT_OPTIONS.exitDeltaDb;

  const raw: Array<{ start: number; end: number }> = [];
  let open = false;
  let start = 0;
  let lastAbove = 0;
  for (let i = 0; i < series.db.length; i++) {
    const db = series.db[i];
    if (!open) {
      if (db > enterDb) {
        open = true;
        start = i;
        lastAbove = i;
      }
    } else if (db > exitDb) {
      lastAbove = i;
    } else {
      open = false;
      raw.push({ start, end: lastAbove + 1 });
    }
  }
  if (open) raw.push({ start, end: lastAbove + 1 });

  const runs: GateRun[] = [];
  for (const run of raw) {
    const activeMs = (run.end - run.start) * series.frameMs;
    if (activeMs < DEFAULT_OPTIONS.minActiveMs) continue;
    const previous = runs[runs.length - 1];
    const gapMs = previous ? (run.start * series.frameMs) - previous.endSec * 1000 : Infinity;
    if (previous && gapMs <= DEFAULT_OPTIONS.mergeGapMs) {
      previous.endSec = (run.end * series.frameMs) / 1000;
    } else {
      runs.push({
        startSec: (run.start * series.frameMs) / 1000,
        endSec: (run.end * series.frameMs) / 1000,
      });
    }
  }
  return { runs, floorDb, enterDb };
}

function overlapSec(aStart: number, aEnd: number, bStart: number, bEnd: number): number {
  return Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart));
}

function testGate(): void {
  section("Gate sanity (simplified DEFAULT_OPTIONS energy gate)");
  const cases: Array<{ name: string; expectCandidates: "all" | "none" | "few" }> = [
    { name: "smoke", expectCandidates: "all" },
    { name: "night-1h", expectCandidates: "all" },
    { name: "dense-events", expectCandidates: "all" },
    { name: "silence-only", expectCandidates: "none" },
    { name: "constant-noise", expectCandidates: "few" },
  ];

  for (const testCase of cases) {
    const scenario = getScenario(testCase.name);
    const series = frameDbSeries(scenario);
    const gate = runGate(series);
    const detectEvents = scenario.events.filter(
      (e) => e.expected === "detect" && e.kind !== "silence-gap",
    );
    const ignoreEvents = scenario.events.filter((e) => e.expected === "ignore");

    let detected = 0;
    for (const event of detectEvents) {
      const best = gate.runs.reduce(
        (max, run) => Math.max(max, overlapSec(run.startSec, run.endSec, event.start, event.end)),
        0,
      );
      if (best >= Math.min(0.2 * (event.end - event.start), 0.2)) detected++;
    }
    let ignoreHits = 0;
    for (const event of ignoreEvents) {
      if (
        gate.runs.some(
          (run) => overlapSec(run.startSec, run.endSec, event.start, event.end) > 0.02,
        )
      ) {
        ignoreHits++;
      }
    }

    console.log(
      `  ${testCase.name.padEnd(13)} candidates ${String(gate.runs.length).padStart(3)}  ` +
        `floor ${gate.floorDb.toFixed(1)} dBFS  enter ${gate.enterDb.toFixed(1)} dBFS  ` +
        `detected ${detected}/${detectEvents.length}  ignore-hits ${ignoreHits}`,
    );

    if (testCase.expectCandidates === "all") {
      check(
        detected === detectEvents.length,
        `${testCase.name}: every detect event produced an overlapping candidate`,
        `${detected}/${detectEvents.length}`,
      );
      check(ignoreHits === 0, `${testCase.name}: no ignore event survived the gate`, `${ignoreHits}`);
    } else if (testCase.expectCandidates === "none") {
      check(gate.runs.length === 0, `${testCase.name}: zero candidates`, `${gate.runs.length}`);
    } else {
      check(
        gate.runs.length <= 2,
        `${testCase.name}: at most a couple of candidates from stationary noise`,
        `${gate.runs.length}`,
      );
    }
  }
}

/* -------------------------------------------------------------------------- */
/* 6. 9 h streaming: time, frames, bounded memory                              */
/* -------------------------------------------------------------------------- */

interface StreamReport {
  frames: number;
  peak: number;
  chunks: number;
  elapsedMs: number;
  baselineRss: number;
  peakRss: number;
  finalRss: number;
}

function streamNineHours(): StreamReport {
  const scenario = getScenario("night-9h");
  const chunkFrames = SAMPLE_RATE * 5;
  let frames = 0;
  let peak = 0;
  let chunks = 0;
  let peakRss = 0;
  const baseline = process.memoryUsage();
  peakRss = baseline.rss;
  const started = performance.now();
  synthesizeScenarioStreaming(
    scenario,
    (pcm) => {
      frames += pcm.length;
      chunks++;
      for (let i = 0; i < pcm.length; i++) {
        const a = Math.abs(pcm[i]);
        if (a > peak) peak = a;
      }
      if ((chunks & 7) === 0) {
        const usage = process.memoryUsage();
        if (usage.rss > peakRss) peakRss = usage.rss;
      }
    },
    { sampleRate: SAMPLE_RATE, channels: 1, chunkFrames },
  );
  const elapsedMs = performance.now() - started;
  const final = process.memoryUsage();
  return {
    frames,
    peak,
    chunks,
    elapsedMs,
    baselineRss: baseline.rss,
    peakRss: Math.max(peakRss, final.rss),
    finalRss: final.rss,
  };
}

function testNineHours(): void {
  section("9 h streaming (night-9h, 16 kHz mono)");
  const scenario = getScenario("night-9h");
  const report = streamNineHours();
  const expectedFrames = Math.round(scenario.durationSec * SAMPLE_RATE);
  const mb = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

  check(report.frames === expectedFrames, "frame count matches duration", `${report.frames}`);
  check(report.peak <= PEAK_LIMIT, "no clipping while streaming", `peak ${report.peak.toFixed(4)}`);
  check(
    report.chunks === Math.ceil(expectedFrames / (SAMPLE_RATE * 5)),
    "chunk count matches 5 s chunks",
    `${report.chunks}`,
  );
  check(
    report.elapsedMs < 90_000,
    "synthesis well under a minute",
    `${(report.elapsedMs / 1000).toFixed(2)} s, ${Math.round(
      scenario.durationSec / (report.elapsedMs / 1000),
    )}x realtime`,
  );
  const rssDelta = report.peakRss - report.baselineRss;
  check(
    rssDelta < 512 * 1024 * 1024,
    "bounded memory (peak RSS delta < 512 MB)",
    `before ${mb(report.baselineRss)}, peak ${mb(report.peakRss)}, after ${mb(
      report.finalRss,
    )}, delta ${mb(rssDelta)}`,
  );

  console.log(
    `  ${formatSec(scenario.durationSec)} audio, ${report.frames.toLocaleString("en-US")} frames, ` +
      `${report.chunks} chunks, ${(report.elapsedMs / 1000).toFixed(2)} s, ` +
      `peak RSS delta ${mb(rssDelta)} (baseline ${mb(report.baselineRss)})`,
  );
}

/* -------------------------------------------------------------------------- */

function main(): void {
  console.log("SnoRec synthetic-audio self-test");
  console.log(
    `sample rate ${SAMPLE_RATE} Hz, peak limit ${PEAK_LIMIT}, ${
      QUICK ? "quick (9 h pass skipped)" : "full"
    }`,
  );

  testDeterminism();
  testClipping();
  testLevels();
  testDrift();
  testTruth();
  testGate();
  if (QUICK) {
    section("9 h streaming");
    console.log("  skipped (--quick)");
  } else {
    testNineHours();
  }

  section("Result");
  if (failures === 0) {
    console.log("All checks passed.");
    process.exit(0);
  }
  console.log(`${failures} check(s) failed.`);
  process.exit(1);
}

main();
