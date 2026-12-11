/**
 * End-to-end PWA check against the production build.
 *
 *   npm run build
 *   npm run test:pwa -- test-audio/synthetic-1h.m4a
 *
 * What it proves:
 *  1. the app boots and finishes "prepare offline" (assets in Cache Storage)
 *  2. a real M4A is analysed by the real worker
 *  3. an event can be opened and its clip generated locally
 *  4. the app still boots with the network disabled
 *  5. no cross-origin request is made at any point
 */
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { preview } from "vite";
import puppeteer, { type ElementHandle } from "puppeteer-core";

const CHROME =
  process.env.CHROME_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = 4291;

function log(step: string, detail = ""): void {
  console.log(`${step.padEnd(28)}${detail}`);
}

async function main(): Promise<void> {
  const file = process.argv[2] ?? "test-audio/synthetic-1h.m4a";
  if (!existsSync(file)) {
    console.error(`Audio file not found: ${file}`);
    process.exitCode = 2;
    return;
  }
  if (!existsSync("dist/index.html")) {
    console.error("No dist/ found — run `npm run build` first.");
    process.exitCode = 2;
    return;
  }

  const server = await preview({
    preview: { host: "127.0.0.1", port: PORT, strictPort: true },
    logLevel: "warn",
  });
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    args: ["--no-first-run", "--no-default-browser-check"],
  });

  const failures: string[] = [];
  const requests: string[] = [];
  const crossOrigin: string[] = [];

  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    const networkRequests: string[] = [];
    page.on("request", (request) => {
      const url = request.url();
      requests.push(url);
      if (!url.startsWith(`http://127.0.0.1:${PORT}`) && !url.startsWith("data:") && !url.startsWith("blob:")) {
        crossOrigin.push(url);
      }
    });
    // Only requests that actually leave the device count: a cache hit served by
    // the service worker still shows up as a request in the page.
    page.on("response", (response) => {
      const request = response.request();
      if (response.fromServiceWorker()) return;
      if (request.url().startsWith("data:") || request.url().startsWith("blob:")) return;
      networkRequests.push(request.url());
    });
    page.on("pageerror", (error: unknown) =>
      failures.push(`page error: ${(error as Error).message}`),
    );
    page.on("console", (message) => {
      if (message.type() === "error") console.log(`  [console.error] ${message.text()}`);
    });
    page.on("requestfailed", (request) =>
      console.log(`  [requestfailed] ${request.url()} ${request.failure()?.errorText ?? ""}`),
    );
    page.on("error", (error) => console.log(`  [page crashed] ${error.message}`));

    const t0 = Date.now();
    await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: "domcontentloaded", timeout: 60_000 });
    log("document loaded", `${Date.now() - t0} ms`);
    await page.waitForFunction(() => document.querySelector(".app") !== null, {
      timeout: 30_000,
      polling: 100,
    });
    log("app mounted", `${Date.now() - t0} ms, text="${(await page.evaluate(() => document.body.innerText)).slice(0, 60).replace(/\n/g, " / ")}"`);

    // --- 1. offline prepare -------------------------------------------------
    await page.waitForFunction(
      () => document.body.innerText.toLowerCase().includes("offline ready"),
      { timeout: 120_000, polling: 250 },
    );
    const cacheState = await page.evaluate(async () => {
      const keys = await caches.keys();
      const assetsCache = keys.find((key) => key.startsWith("snorec-assets-"));
      const assets = assetsCache ? (await (await caches.open(assetsCache)).keys()).length : 0;
      const shell = keys.find((key) => key.startsWith("snorec-shell-"));
      const shellEntries = shell ? (await (await caches.open(shell)).keys()).length : 0;
      return { keys, assets, shellEntries, controlled: Boolean(navigator.serviceWorker.controller) };
    });
    log("offline ready", `assets=${cacheState.assets} shell=${cacheState.shellEntries} controlled=${cacheState.controlled}`);
    if (!cacheState.controlled) failures.push("service worker is not controlling the page");
    if (cacheState.assets < 5) failures.push(`expected model assets in cache, found ${cacheState.assets}`);

    await page.screenshot({ path: "docs/screenshots/e2e-home.png" });

    // --- 2. analyse a real M4A ---------------------------------------------
    const beforeAnalysis = networkRequests.length;
    const input = (await page.$("input[type=file]")) as ElementHandle<HTMLInputElement> | null;
    if (!input) throw new Error("file input not found");
    await input.uploadFile(file);
    log("file selected", file);

    // The home screen also says "interesting moments" in its promise line, so
    // wait for the actual results screen element, not for the copy.
    const started = Date.now();
    await page.waitForFunction(
      () => document.querySelector(".screen--results") !== null,
      { timeout: 15 * 60_000, polling: 500 },
    );
    const elapsed = (Date.now() - started) / 1000;
    const resultsText = await page.evaluate(
      () => document.querySelector(".results__title")?.textContent?.replace(/\s+/g, " ").trim() ?? "",
    );
    const momentCount = await page.evaluate(() => document.querySelectorAll(".event-row, .results__list > li").length);
    log("analysis finished", `${elapsed.toFixed(1)} s, "${resultsText}"`);
    if (/no interesting/i.test(resultsText)) failures.push("analysis found no moments");
    if (elapsed > 120) failures.push(`analysis took ${elapsed.toFixed(1)} s (> 120 s)`);

    await page.screenshot({ path: "docs/screenshots/e2e-results.png" });

    // --- 3. open an event and generate its clip -----------------------------
    const row = await page.$(".event-row, [aria-label^='Possible night talk'], [aria-label*='Open clip']");
    if (row) {
      await row.click();
      await page.waitForFunction(
        () => Boolean(document.querySelector("audio")?.getAttribute("src")),
        { timeout: 120_000, polling: 250 },
      );
      const audioInfo = await page.evaluate(() => {
        const audio = document.querySelector("audio")!;
        return { src: audio.getAttribute("src")?.slice(0, 24), duration: audio.duration };
      });
      log("clip generated", `${audioInfo.src}… duration=${Number(audioInfo.duration).toFixed(1)}s`);
      // Let the sheet's entrance animation settle so the screenshot is honest.
      await new Promise((resolve) => setTimeout(resolve, 700));
      await page.screenshot({ path: "docs/screenshots/e2e-player.png" });
      if (!audioInfo.src?.startsWith("blob:")) failures.push("clip is not a local blob URL");
    } else {
      failures.push(`no event row to open (${momentCount} rows found)`);
    }

    const analysisRequests = networkRequests
      .slice(beforeAnalysis)
      .filter((url) => !url.includes("/favicon"));
    log("network fetches during analysis", `${analysisRequests.length}`);
    if (analysisRequests.length > 0) {
      failures.push(`network requests during analysis: ${analysisRequests.join(", ")}`);
    }

    // --- 4. boot with the network off --------------------------------------
    await page.setOfflineMode(true);
    await page.reload({ waitUntil: "domcontentloaded", timeout: 60_000 });
    await page.waitForFunction(
      () =>
        document.body.innerText.toLowerCase().includes("offline ready") &&
        document.body.innerText.toLowerCase().includes("select"),
      { timeout: 30_000, polling: 250 },
    );
    const offlineText = await page.evaluate(() => document.body.innerText.slice(0, 200));
    log("offline boot", offlineText.split("\n").filter(Boolean).slice(0, 2).join(" | "));
    if (!offlineText.toLowerCase().includes("offline ready")) {
      failures.push("offline boot did not report offline-ready");
    }
    await page.screenshot({ path: "docs/screenshots/e2e-offline.png" });

    // --- 5. analyse again with the network still off ------------------------
    const offlineInput = (await page.$("input[type=file]")) as ElementHandle<HTMLInputElement> | null;
    if (!offlineInput) throw new Error("file input missing after offline boot");
    const offlineStart = Date.now();
    await offlineInput.uploadFile(file);
    // The app remembers the previous analysis of the same file and offers to
    // reopen it; choose "Analyze again" so this run exercises a real offline scan.
    await new Promise((resolve) => setTimeout(resolve, 400));
    const choseAgain = await page.evaluate(() => {
      const button = Array.from(document.querySelectorAll("button")).find((element) =>
        /analyze again/i.test(element.textContent ?? ""),
      );
      button?.click();
      return Boolean(button);
    });
    log("offline flow", choseAgain ? "re-analyze (previous result offered)" : "straight to analysis");
    await page.waitForFunction(() => document.querySelector(".screen--results") !== null, {
      timeout: 15 * 60_000,
      polling: 500,
    });
    const offlineElapsed = (Date.now() - offlineStart) / 1000;
    const offlineTitle = await page.evaluate(
      () => document.querySelector(".results__title")?.textContent?.replace(/\s+/g, " ").trim() ?? "",
    );
    log("offline analysis", `${offlineElapsed.toFixed(1)} s, "${offlineTitle}"`);
    if (offlineElapsed > 120) failures.push(`offline analysis took ${offlineElapsed.toFixed(1)} s`);
    await page.screenshot({ path: "docs/screenshots/e2e-offline-results.png" });
    await page.setOfflineMode(false);

    log("cross-origin requests", `${crossOrigin.length}`);
    if (crossOrigin.length > 0) failures.push(`cross-origin requests: ${crossOrigin.slice(0, 3).join(", ")}`);
  } catch (error) {
    failures.push(`exception: ${(error as Error).message.split("\n")[0]}`);
    try {
      const pages = await browser.pages();
      const page = pages[pages.length - 1];
      if (page) {
        console.log("\n--- page text at failure ---");
        console.log((await page.evaluate(() => document.body.innerText)).slice(0, 800));
        await page.screenshot({ path: "docs/screenshots/e2e-failure.png" });
      }
    } catch {
      /* page is gone */
    }
  } finally {
    await browser.close();
    await server.close();
  }

  mkdirSync("docs/screenshots", { recursive: true });
  console.log("");
  if (failures.length === 0) {
    console.log("PWA CHECK PASSED");
  } else {
    console.log("PWA CHECK FAILED");
    for (const failure of failures) console.log(`  ✗ ${failure}`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
