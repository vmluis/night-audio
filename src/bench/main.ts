/**
 * Browser benchmark page (development only).
 *
 * This is the only place where the real decode path can be measured, because
 * WebCodecs exists in the browser and not in Node. It is loaded by
 * scripts/benchmark/browser.ts (headless Chrome) and also works by hand at
 * http://127.0.0.1:5173/bench.html
 */
import { AnalysisClient } from "../lib/analysisClient";
import { DEFAULT_OPTIONS, type AnalysisProgress } from "../types/analysis";
import { formatClock } from "../lib/format";

declare global {
  interface Window {
    __BENCH__?: {
      status: "idle" | "running" | "done" | "error";
      result?: unknown;
      error?: string;
    };
    __BENCH_SET_FILE__?: (file: File) => void;
  }
}

const fileInput = document.querySelector<HTMLInputElement>("#file")!;
const runButton = document.querySelector<HTMLButtonElement>("#run")!;
const cancelButton = document.querySelector<HTMLButtonElement>("#cancel")!;
const bar = document.querySelector<HTMLElement>("#bar > i")!;
const out = document.querySelector<HTMLElement>("#out")!;

let selected: File | null = null;
let client: AnalysisClient | null = null;

window.__BENCH__ = { status: "idle" };

function log(line: string): void {
  out.textContent += `${line}\n`;
  console.log(line);
}

fileInput.addEventListener("change", () => {
  selected = fileInput.files?.[0] ?? null;
  runButton.disabled = !selected;
  out.textContent = selected
    ? `${selected.name} — ${(selected.size / 1e6).toFixed(1)} MB\n`
    : "";
});

window.__BENCH_SET_FILE__ = (file: File) => {
  selected = file;
  runButton.disabled = false;
  out.textContent = `${file.name} — ${(file.size / 1e6).toFixed(1)} MB\n`;
};

runButton.addEventListener("click", () => {
  if (!selected) return;
  void run(selected);
});

cancelButton.addEventListener("click", () => {
  client?.cancel();
});

async function run(file: File): Promise<void> {
  out.textContent = `${file.name} — ${(file.size / 1e6).toFixed(1)} MB\n`;
  window.__BENCH__ = { status: "running" };
  runButton.disabled = true;
  cancelButton.disabled = false;

  client?.dispose();
  client = new AnalysisClient();
  const started = performance.now();
  let lastProgress: AnalysisProgress | null = null;
  let readyAt = 0;

  await new Promise<void>((resolve) => {
    client!.analyze(file, DEFAULT_OPTIONS, {
      onReady: (info) => {
        readyAt = performance.now();
        log(
          `decode: ${info.container}/${info.codec} ${info.sampleRate} Hz ${info.channels} ch ` +
            `${formatClock(info.durationSec)} (webcodecs=${info.hardwareDecode})`,
        );
        log(`media open: ${((readyAt - started) / 1000).toFixed(2)} s`);
      },
      onProgress: (progress) => {
        lastProgress = progress;
        bar.style.width = `${Math.round(progress.progress * 100)}%`;
        if (progress.phase === "scanning" && progress.analyzedSec > 0) {
          document.title =
            `${formatClock(progress.analyzedSec)} / ${formatClock(progress.totalSec)} ` +
            `×${progress.speedFactor.toFixed(0)}`;
        }
      },
      onResult: (result) => {
        const wall = (performance.now() - started) / 1000;
        const summary = result.summary;
        const payload = {
          file: file.name,
          sizeBytes: file.size,
          container: summary.decodeInfo?.container,
          codec: summary.decodeInfo?.codec,
          hardwareDecode: summary.decodeInfo?.hardwareDecode,
          sampleRate: summary.decodeInfo?.sampleRate,
          channels: summary.decodeInfo?.channels,
          durationSec: result.durationSec,
          decodeMs: summary.decodeMs,
          gateMs: summary.gateMs,
          mlMs: summary.mlMs,
          totalMs: summary.totalMs,
          wallSec: wall,
          mediaOpenSec: (readyAt - started) / 1000,
          decodeRealtime: result.durationSec / (summary.decodeMs / 1000),
          candidates: summary.candidates,
          inferences: summary.inferences,
          mlAudioSec: summary.mlAudioSec,
          discardedFraction: summary.discardedFraction,
          events: result.events.length,
          noiseFloorDb: summary.noiseFloorDb,
          peakHeapBytes: summary.peakHeapBytes,
          eventTypes: result.events.reduce<Record<string, number>>((acc, event) => {
            acc[event.type] = (acc[event.type] ?? 0) + 1;
            return acc;
          }, {}),
          phaseSeen: lastProgress?.phase,
        };
        log("");
        log(JSON.stringify(payload, null, 2));
        window.__BENCH__ = { status: "done", result: payload };
        runButton.disabled = false;
        cancelButton.disabled = true;
        resolve();
      },
      onError: (message) => {
        log(`ERROR: ${message}`);
        window.__BENCH__ = { status: "error", error: message };
        runButton.disabled = false;
        cancelButton.disabled = true;
        resolve();
      },
      onCancelled: () => {
        log("CANCELLED");
        window.__BENCH__ = { status: "error", error: "cancelled" };
        runButton.disabled = false;
        cancelButton.disabled = true;
        resolve();
      },
    });
  });
}
