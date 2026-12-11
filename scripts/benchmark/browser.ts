/**
 * Headless-browser benchmark: the only way to measure the real decode path.
 *
 *   npm run benchmark:browser -- test-audio/synthetic-1h.m4a
 *
 * Starts the Vite dev server, opens bench.html in Chrome, feeds the file to the
 * real analysis worker and reports decode/gate/ML timings plus the Chrome
 * process-tree RSS (a coarse proxy — Safari exposes no per-tab memory API).
 */
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createServer } from "vite";
import puppeteer, { type ElementHandle } from "puppeteer-core";

const CHROME =
  process.env.CHROME_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

interface BenchPayload {
  file: string;
  durationSec: number;
  decodeMs: number;
  gateMs: number;
  mlMs: number;
  totalMs: number;
  mediaOpenSec: number;
  decodeRealtime: number;
  candidates: number;
  inferences: number;
  mlAudioSec: number;
  discardedFraction: number;
  events: number;
  hardwareDecode?: boolean;
  container?: string;
  codec?: string;
  eventTypes: Record<string, number>;
}

function processTreeRss(rootPid: number): number {
  try {
    const output = execSync("ps -axo pid=,ppid=,rss=", { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
    const rows = output
      .trim()
      .split("\n")
      .map((line) => line.trim().split(/\s+/).map(Number) as [number, number, number]);
    const children = new Map<number, number[]>();
    const rss = new Map<number, number>();
    for (const [pid, ppid, kb] of rows) {
      rss.set(pid, kb);
      const list = children.get(ppid) ?? [];
      list.push(pid);
      children.set(ppid, list);
    }
    let total = 0;
    const stack = [rootPid];
    while (stack.length > 0) {
      const pid = stack.pop()!;
      total += rss.get(pid) ?? 0;
      for (const child of children.get(pid) ?? []) stack.push(child);
    }
    return total * 1024;
  } catch {
    return 0;
  }
}

async function main(): Promise<void> {
  const file = process.argv[2];
  const jsonOut = process.argv.includes("--json")
    ? process.argv[process.argv.indexOf("--json") + 1]
    : undefined;

  if (!file || !existsSync(file)) {
    console.error("Usage: npm run benchmark:browser -- <audio-file> [--json out.json]");
    process.exitCode = 2;
    return;
  }
  if (!existsSync(CHROME)) {
    console.error(`Chrome not found at ${CHROME}`);
    process.exitCode = 1;
    return;
  }

  const server = await createServer({
    server: { host: "127.0.0.1", port: 5199, strictPort: true },
    logLevel: "warn",
  });
  await server.listen();
  const url = "http://127.0.0.1:5199/bench.html";

  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    args: ["--no-first-run", "--no-default-browser-check", "--disable-extensions"],
  });

  let peakRss = 0;
  let timer: NodeJS.Timeout | null = null;
  const pid0 = browser.process()?.pid;
  // Baseline before any page is loaded: Chrome's own processes are a large
  // constant, so the meaningful number is the delta during the analysis.
  await new Promise((resolve) => setTimeout(resolve, 600));
  const baselineRss = pid0 ? processTreeRss(pid0) : 0;
  try {
    const pid = pid0;
    timer = setInterval(() => {
      const rss = pid ? processTreeRss(pid) : 0;
      if (rss > peakRss) peakRss = rss;
    }, 250);

    const page = await browser.newPage();
    page.on("console", (message) => {
      const text = message.text();
      if (text.startsWith("{")) return; // final payload is read from the DOM
      if (text.startsWith("Wrote")) return;
      process.stdout.write(`  [page] ${text}\n`);
    });
    page.on("requestfailed", (request) =>
      console.error(`  [request failed] ${request.url()} ${request.failure()?.errorText ?? ""}`),
    );
    page.on("response", (response) => {
      if (response.status() >= 400) {
        console.error(`  [http ${response.status()}] ${response.url()}`);
      }
    });
    page.on("pageerror", (error: unknown) =>
      console.error(`  [page error] ${(error as Error).message}`),
    );

    await page.goto(url, { waitUntil: "networkidle0", timeout: 60_000 });
    const input = (await page.$("#file")) as ElementHandle<HTMLInputElement> | null;
    if (!input) throw new Error("bench.html did not render the file input");

    const uploadStart = Date.now();
    await input.uploadFile(file);
    await page.click("#run");
    console.log(`Running ${file} in headless Chrome…`);

    await page.waitForFunction(
      () => window.__BENCH__?.status === "done" || window.__BENCH__?.status === "error",
      { timeout: 30 * 60_000, polling: 500 },
    );

    const state = await page.evaluate(() => window.__BENCH__);
    if (state?.status === "error") throw new Error(state.error);
    const payload = state?.result as BenchPayload;

    const summary = {
      ...payload,
      wallSecIncludingUpload: (Date.now() - uploadStart) / 1000,
      baselineBrowserRssBytes: baselineRss,
      peakBrowserRssBytes: peakRss,
      peakRssDeltaBytes: Math.max(0, peakRss - baselineRss),
      measuredAt: new Date().toISOString(),
      userAgent: await page.evaluate(() => navigator.userAgent),
    };

    console.log("\nBrowser benchmark");
    console.log(`  file              ${summary.file}`);
    console.log(`  duration          ${(summary.durationSec / 3600).toFixed(2)} h`);
    console.log(`  container         ${summary.container}/${summary.codec} webcodecs=${summary.hardwareDecode}`);
    console.log(`  media open        ${summary.mediaOpenSec.toFixed(2)} s`);
    console.log(`  decode + energy   ${(summary.decodeMs / 1000).toFixed(1)} s  (×${summary.decodeRealtime.toFixed(0)} realtime)`);
    console.log(`  gating            ${(summary.gateMs / 1000).toFixed(2)} s`);
    console.log(`  ML                ${(summary.mlMs / 1000).toFixed(1)} s  (${summary.inferences} windows, ${summary.mlAudioSec.toFixed(0)} s audio)`);
    console.log(`  total             ${(summary.totalMs / 1000).toFixed(1)} s`);
    console.log(`  candidates        ${summary.candidates}`);
    console.log(`  discarded         ${(summary.discardedFraction * 100).toFixed(1)}%`);
    console.log(`  events            ${summary.events}  ${JSON.stringify(summary.eventTypes)}`);
    console.log(
      `  browser RSS       ${(summary.peakBrowserRssBytes / 1e6).toFixed(0)} MB peak ` +
        `(+${(summary.peakRssDeltaBytes / 1e6).toFixed(0)} MB over the ${(summary.baselineBrowserRssBytes / 1e6).toFixed(0)} MB idle baseline, whole process tree)`,
    );

    if (jsonOut) {
      mkdirSync(join(jsonOut, ".."), { recursive: true });
      writeFileSync(jsonOut, JSON.stringify(summary, null, 2));
      console.log(`  wrote             ${jsonOut}`);
    }
  } finally {
    if (timer) clearInterval(timer);
    await browser.close();
    await server.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
