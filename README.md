# Night Audio (SnoRec)

An installable, offline-first PWA that finds **only the interesting moments** in
long overnight recordings — 8–10 hours from Apple Voice Memos — and does it
entirely on the device.

```
9 h recording  →  analyse  →  5–20 moments  →  play  →  share
                        ↑
              nothing leaves the phone
```

**Measured on an M1 Pro, real browser decode path: 9 hours of M4A in 16.8 s.**
No upload, no account, no backend, no analytics, no LLM. See
[`docs/benchmarks.md`](docs/benchmarks.md) for the full tables and method.

---

## What it does

- Takes M4A/AAC (Voice Memos), WAV and MP3.
- Scans the whole recording with an adaptive energy gate that throws away
  97–99.5 % of the audio, then classifies **only** the surviving candidates with
  a small AudioSet model (YAMNet) plus cheap acoustic features.
- Shows a chronological list of moments: `possible_night_talk`,
  `abnormal_snoring`, `loud_noise`, `cough`, `other` — each with a timestamp,
  duration and confidence.
- Plays a clip with ±2 s padding, extracted on demand, and exports it as a WAV
  through the iOS Share Sheet.
- Works with the network off after a one-time 31 MB prepare step.

Deliberate limits: no diagnosis, no transcription, no cloud, no login.

## Quick start

```bash
npm install
npm run fetch:models      # 16.1 MB YAMNet + 14.8 MB ORT wasm, sha256 verified
npm run dev               # http://127.0.0.1:5173
```

Production build (this is what enables the service worker):

```bash
npm run build
npm run preview           # http://127.0.0.1:4173
```

First visit: wait for **Offline ready ✓**, install from Safari's Share menu, then
the app launches and works in airplane mode.

## Screens

| Home | Results | Player |
|---|---|---|
| ![Home](docs/screenshots/e2e-home.png) | ![Results](docs/screenshots/e2e-results.png) | ![Player](docs/screenshots/e2e-player.png) |

The UI is a single scrolling flow on a near-black "night instrument": serif
display type, mono timestamps, one amber accent, and a Night Strip that draws the
whole recording as the scan progresses. `?demo=1` replays a scripted 9 h analysis
for design review without audio.

## End-to-end proof (production build, headless Chrome)

```
npm run build && npm run test:pwa -- test-audio/synthetic-1h.m4a

document loaded             50 ms
app mounted                 89 ms
offline ready               assets=6 shell=22 controlled=true
file selected               test-audio/synthetic-1h.m4a
analysis finished           3.0 s, "8 interesting moments"
clip generated              blob:… duration=36.2s
network fetches during analysis 0
offline boot                OFFLINE READY | 29.5 MB cached
offline flow                re-analyze (previous result offered)
offline analysis            3.4 s, "8 interesting moments"
cross-origin requests       0
PWA CHECK PASSED
```

That is the acceptance criterion in `docs/pwa-test-plan.md`, automated: prepare
offline → analyse a real M4A → open an event → generate a clip locally → boot with
the network disabled → analyse again with the network still disabled → zero
cross-origin traffic.

## Try it without an iPhone

```bash
npm run generate:audio -- --all        # 1 min … 9 h synthetic night + ground truth
npm run benchmark -- test-audio/synthetic-9h.wav
npm run benchmark:browser -- test-audio/synthetic-9h.m4a
```

The synthetic generator produces recordings with known event timestamps, so the
benchmark reports recall, precision, category agreement, timestamp error and the
share of audio discarded — not just "it ran".

## Measured performance

| | 1 h | 3 h | 6 h | 9 h |
|---|---:|---:|---:|---:|
| Decode + energy (browser, M4A) | 1.9 s | 5.3 s | 10.3 s | **15.5 s** |
| Gating | 0.00 s | 0.01 s | 0.01 s | 0.02 s |
| ML | 0.6 s | 0.5 s | 0.9 s | 1.2 s |
| **Total** | **2.5 s** | **5.7 s** | **11.2 s** | **16.8 s** |
| Audio discarded | 97.6 % | 99.3 % | 99.4 % | 99.5 % |
| Candidates | 8 | 6 | 12 | 18 |

Target was ≤ 120 s for 9 h: met with ~7× headroom on this machine. An iPhone is
expected to be 2–4× slower (≈ 35–70 s); that projection is not a measurement and
should be confirmed with the in-app benchmark. Download 31 MB, runtime network
requests **0**, peak process RSS 268 MB (Node) / +590 MB process-tree delta
(Chrome, coarse upper bound).

## How it works

```
File (never loaded whole)
  │
  ├─ M4A: ISO-BMFF index (typed arrays, ~24 MB) ──► WebCodecs AudioDecoder
  ├─ WAV: direct 20 ms windows
  └─ MP3: mpg123 wasm + frame index
  │
  ▼
Pass 1  decode → per-frame RMS/peak only (13 MB for 9 h, PCM released)
  │
  ▼
Adaptive gate: per-5-min noise floor → enter/exit thresholds → hysteresis
  │  discard ~99 %
  ▼
Second filter (clicks, glitches) → merge gaps < 700 ms → ±5 s context
  │
  ▼
Pass 2  decode only candidate byte ranges (never the whole file again)
  │
  ▼
6 loudest 0.96 s windows → YAMNet (ONNX, wasm) → 521 scores
  │
  ▼
Noisy-OR per category + acoustic features (periodicity, harmonicity, crest,
ZCR, centroid…) → 5 labels, confidence, ranking, cap at 24 events
```

Design documents:

- [`docs/architecture-decision.md`](docs/architecture-decision.md) — every
  technology choice, alternatives, licences, and what would change the decision.
- [`docs/benchmarks.md`](docs/benchmarks.md) — measurements, method, caveats.
- [`docs/pwa-test-plan.md`](docs/pwa-test-plan.md) — offline acceptance test,
  device matrix, real-audio validation plan.
- [`docs/research-ml-models.md`](docs/research-ml-models.md) and
  [`docs/research-browser-ios.md`](docs/research-browser-ios.md) — raw research.
- [`docs/research-ml-verdict.md`](docs/research-ml-verdict.md) and
  [`docs/research-browser-verdict.md`](docs/research-browser-verdict.md) — summaries.

## Project layout

```
src/
  analysis/        the whole analysis core (shared by worker and benchmarks)
  audio/
    decode/        ISO-BMFF index, M4A/WebCodecs, WAV, MP3, container detection
    dsp/           polyphase resampler
    energyGate/    energy series, noise floor, thresholds, hysteresis, candidates
  ml/
    models/        YAMNet session, AudioSet class map
    classifier/    energy-ranked window selection + score fusion
    features.ts    FFT-based acoustic features
  workers/         analysis.worker.ts (thin message shell)
  clips/           WAV encoder
  offline/         service worker, asset prepare, registration
  storage/         IndexedDB results, preferences
  app/, components/, styles/   the UI
scripts/
  benchmark/       Node + headless-Chrome harnesses, ground-truth scoring
  synthetic/       deterministic audio fixture generator
  fetch-models.ts  sha256-verified asset vendoring
tests/             unit + integration
```

## Privacy

- No audio, timestamps, file names or results leave the device.
- No analytics, telemetry, accounts or remote inference.
- The service worker never caches or proxies a third-party origin.
- The only network activity is the explicit first-visit asset download; every
  benchmark asserts zero requests during analysis.

## iOS notes

- **iOS 26+** is required for M4A, because decoding uses WebCodecs
  `AudioDecoder` (hardware-backed, ~2 000× realtime). On iOS 17–18, WAV and MP3
  work and M4A shows a specific explanation.
- Analysis runs in a Worker, but iOS suspends it if the app goes to the
  background or the screen locks. Keep the screen on; the app is chunked and
  cancellable so nothing is corrupted if it stops.
- Share uses the Web Share API with a real `File`, so iOS offers Messages,
  WhatsApp, Files, AirDrop, etc.

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` / `npm run build` / `npm run preview` | Vite dev / production build (emits `sw.js`) / serve `dist` |
| `npm test` | 82 unit + integration tests |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run fetch:models` | Download + verify model, vendor wasm + class map |
| `npm run generate:audio -- --all` | Synthetic fixtures 1 min – 9 h with ground truth |
| `npm run benchmark -- <file>` | Node harness, ground-truth scored |
| `npm run benchmark:browser -- <file>` | Real worker in headless Chrome (WebCodecs) |

## Licences and attribution

YAMNet weights Apache-2.0; ONNX Runtime MIT; mpg123 (inside `mpg123-decoder`)
LGPL-2.1; AudioSet class names CC BY-SA 4.0. Full notices ship with the app in
`public/models/THIRD-PARTY-NOTICES.md`, and the reasoning is in the ADR §3.2.
