# Benchmarks

All numbers are measured, not projected, and every run is reproducible with
`npm run benchmark` (Node) or `npm run benchmark:browser` (real decode path).

## Machine and method

| | |
|---|---|
| Device | MacBook Pro, Apple M1 Pro, 32 GB |
| OS | macOS 27.2 |
| Node | 22.23.3 |
| Chrome | 154 (headless, for WebCodecs) |
| Audio | synthetic fixtures (`test-audio/`), 16 kHz mono WAV, 64 kbps AAC M4A |

Two harnesses, because no single one measures the whole product:

- **`scripts/benchmark/cli.ts`** runs the real analysis core in Node: WAV/MP3
  decoding, the energy scan, gating, and YAMNet through onnxruntime-web's wasm
  backend. It also scores detections against the generator's ground truth.
  Node has no WebCodecs, so M4A is demuxed/decoded with ffmpeg here and that time
  is reported separately.
- **`scripts/benchmark/browser.ts`** runs the *actual app worker* in headless
  Chrome, including the WebCodecs AAC decoder — the same code path an iPhone runs.
  RAM is the whole Chrome process tree (Safari exposes no per-tab memory API), so
  it is a coarse upper bound, not the tab's heap.

Both harnesses count network calls during analysis and fail loudly if the count is
not 0. **All runs below report 0.**

## Headline: 9 hours

**Browser, real decode path (Chrome 154, M1 Pro). Two runs gave 16.8 s and
16.5 s; the numbers below are from the recorded run in `bench-results/`:**

```
File: synthetic-9h.m4a            (194 MB, 48 kHz mono AAC, 9h 00m)
media open          0.29 s
decode + energy    15.50 s   (×2089 realtime)
gating              0.02 s
ML                  1.20 s   (108 windows, 335 s of audio)
TOTAL              16.80 s
candidates              18    events 18
audio discarded       99.5 %
browser RSS      +590 MB over the 529 MB idle baseline (process tree)
network calls           0
```

**Node, same file as WAV (isolates the non-decode pipeline):**

```
decode + energy     2.90 s   (×11 345 realtime — WAV is just file reads)
gating              0.01 s
ML                  1.20 s
TOTAL               4.10 s
discarded           99.5 %
peak process RSS     268 MB
```

The 120 s target is met with ~7× headroom on this machine. A modern iPhone is
expected to be 2–4× slower in wasm/decoder throughput, which lands at
**≈ 35–70 s** for 9 h — still inside the target. That projection is explicitly a
projection; §"What is not measured" says why.

## Scaling matrix

Browser (M4A, real WebCodecs path):

| File | Size | Decode + energy | ML | Total | Candidates | Discarded |
|---|---:|---:|---:|---:|---:|---:|
| 1 h | 22 MB | 1.9 s | 0.6 s | **2.5 s** | 8 | 97.6 % |
| 3 h | 64 MB | 5.3 s | 0.5 s | **5.7 s** | 6 | 99.3 % |
| 6 h | 129 MB | 10.3 s | 0.9 s | **11.2 s** | 12 | 99.4 % |
| 9 h | 194 MB | 15.3–15.5 s | 1.2 s | **16.5–16.8 s** | 18 | 99.5 % |

Throughput is flat across the range (2 057–2 097× realtime), i.e. the analysis is
linear in duration with no memory growth: RSS delta stays at 562–590 MB for 3 h
through 9 h, so the working set does not scale with file length.

Node (WAV, ground-truth scored):

| Fixture | Duration | Decode + energy | ML | Total | Candidates | Recall | Precision | Mean start error |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| `synthetic-1h` | 1 h | 0.4 s | 0.6 s | **1.0 s** | 8 | 7/8 (88 %) | 100 % | 0.22 s |
| `synthetic-3h` | 3 h | 1.0 s | 0.5 s | **1.5 s** | 6 | 6/6 (100 %) | 100 % | — |
| `synthetic-6h` | 6 h | 2.0 s | 0.8 s | **2.8 s** | 12 | 12/12 (100 %) | 100 % | — |
| `synthetic-9h` | 9 h | 2.9 s | 1.2 s | **4.1 s** | 18 | 18/18 (100 %) | 100 % | 0.2 s |
| `synthetic-1h.mp3` | 1 h | 2.6 s (total) | | **2.6 s** | 8 | 8/8 (100 %) | 100 % | 0.21 s |

Ground-truth scoring (`scripts/benchmark/score.ts`) matches each truth event to a
detection that overlaps it and starts within 2 s; it reports recall, precision,
category agreement, ignored-event hits and timestamp error.

### What the ground-truth runs show

- **Gate recall is the thing that matters, and it is 100 %** on the fixtures: every
  synthetic event above the noise floor produced a candidate. Clicks and the
  −2 dB rustle produced none, which is exactly what the second filter is for.
- **Timestamp accuracy ≈ 0.2 s**, comfortably inside the ±5 s context window.
- **Category agreement is only 50–57 %** on synthetic audio. This is expected and
  is *not* a product failure: the fixtures' "speech-like" proxy is a formant-
  modulated harmonic source, not speech, so YAMNet (correctly) does not call it
  Speech; coughs are short broadband bursts and often land as `loud_noise`.
  Synthetic audio validates the *pipeline*, never the semantics of "night talk".
  Real-recording validation is the next phase (`docs/pwa-test-plan.md`).

## Budget accounting (9 h)

| Item | Budget | Measured / planned |
|---|---|---|
| Model download | < 100 MB | **31.0 MB** (16.1 MB model + 14.8 MB ORT wasm + 24 KB glue) |
| gzip transfer | — | ≈ 19 MB |
| Peak RAM | < 500 MB | 268 MB process RSS (Node); +590 MB process-tree delta in Chrome (upper bound, includes GPU process) |
| Runtime network | 0 | **0** (counted) |
| ML audio coverage | 1–3 % | **1.03 %** (335 s of 32 400 s) |
| Inferences | — | 108 (6 × 18 candidates) |

## Decode throughput, measured three ways

| Path | Throughput | 9 h decodes in |
|---|---:|---:|
| WebCodecs AAC (Chrome, M1) | 2 089× realtime | 15.5 s |
| WAV file reads (Node, M1) | 11 345× realtime | 2.9 s |
| Native AudioToolbox AAC (research probe, M1) | ~1 860× realtime | 17.4 s |
| A naive `decodeAudioData` on 9 h | n/a | does not fit in 2 GB |

All three independent measurements agree on the order of magnitude: hardware AAC
decoding is not the bottleneck. The gate is.

## What is not measured (and why)

1. **Real iPhone numbers.** No device was available in this environment. The
   projection (35–70 s for 9 h) applies a 2–4× factor to wasm/decoder throughput
   and should be replaced by the in-app benchmark on a device.
2. **Per-tab RAM on iOS Safari.** Safari exposes no `performance.memory`, no
   `deviceMemory`, and `measureUserAgentSpecificMemory()` requires cross-origin
   isolation. We report Node process RSS and the Chrome process-tree delta as
   proxies and keep the design bounded by construction (13 MB energy series,
   ≤ 24 MB sample index, one candidate's PCM at a time).
3. **Accuracy on real sleep audio.** No recordings were available. The
   classification head is deliberately naive and untrained; see the ADR §4.

## Reproducing

```bash
npm run fetch:models                     # model + wasm, sha256 verified
npm run generate:audio -- --all          # 1 min … 9 h fixtures + ground truth
ffmpeg -i test-audio/synthetic-9h.wav -c:a aac -b:a 64k test-audio/synthetic-9h.m4a

npm run benchmark -- test-audio/synthetic-9h.wav --json bench-results/9h.json
npm run benchmark -- test-audio/synthetic-9h.m4a          # ffmpeg decode reference
npm run benchmark:browser -- test-audio/synthetic-9h.m4a  # real WebCodecs path
```

Raw JSON for every run in this document lives in `bench-results/`.
