# Architecture decision record — SnoRec / Night Audio

**Status:** accepted · **Date:** 2026-12-11 · **Decide by:** benchmarks, not intuition.

The product constraint that drives everything:

> A 9-hour overnight recording, on an iPhone, analysed in ≤ 120 s, offline,
> with zero audio leaving the device.

Every decision below was taken to protect that budget. Where a decision is a
compromise, it says so, and says what would change it.

---

## 1. Summary of decisions

| Area | Decision | Why |
|---|---|---|
| Decoding (M4A/AAC) | **ISO-BMFF index written by us** + **WebCodecs `AudioDecoder`** | Only way to decode 9 h by byte range without holding PCM; measured **~1 900× realtime** |
| Decoding (WAV) | Native parser, `File.slice()` per block | No runtime needed, sample-exact |
| Decoding (MP3) | `mpg123-decoder` (WASM), frame-index seeking | Works on every iOS version; LGPL — see §9 |
| Model | **YAMNet (ONNX, fp32) + onnxruntime-web (wasm-only build)** | 16.1 MB, Apache-2.0, 521 AudioSet classes, exposes embeddings for a future trained head |
| Runtime config | Single wasm thread, no COOP/COEP, no WebGPU | Threads need cross-origin isolation; the model only sees 1–3 % of audio, so one thread is enough |
| Gate | Adaptive per-block noise floor + hysteresis + merge | Makes the ML budget possible: 97–99.5 % of audio is discarded before any inference |
| Classifier head | Hand-tuned fusion of AudioSet scores + acoustic features (no training) | No real recordings exist yet; a trained head is the next step (§10) |
| Export | WAV 16-bit mono, generated on demand | Universal on iOS, no encoder, Share Sheet accepts `File` |
| Offline | Versioned URL paths + two explicit caches + progress-driven prepare | Models can be upgraded without a broken first paint |

---

## 2. The decoding problem (and why the obvious approach fails)

9 hours of audio is **~518 M samples** at 16 kHz mono (1.04 GB as `Float32`), and
**5.7 GB** at 48 kHz stereo. The common recipe:

```js
const buffer = await file.arrayBuffer();          // 250 MB – 1 GB
const audio = await context.decodeAudioData(buffer); // 2–11 GB of PCM
```

fails three ways on iOS: it materialises the whole decode, Safari caps a tab's
memory at roughly **2 GB** (documented jetsam behaviour), and `decodeAudioData`
cannot run in a Worker, so the main thread would stall for minutes.

We therefore read the file in byte ranges and decode in a worker:

```
File.slice(offset, offset+n)  →  demux  →  AudioDecoder  →  per-frame energy
        (never the whole file)                  (WebCodecs, hardware-backed)
```

### 2.1 M4A: our own ISO-BMFF index

A 9-hour Voice Memos export has ~1.5 M AAC access units. Full demuxers build one
JS object per sample (~459 B/sample → **1 GB RSS** for a 9 h file, measured by the
browser-research pass). Instead we parse only the `moov` box and flatten the
sample tables into typed arrays:

| Array | Type | 9 h size |
|---|---|---|
| `offsets` | `Float64Array` | 12.2 MB |
| `sizes` | `Uint32Array` | 6.1 MB |
| `times` | `Float32Array` | 6.1 MB |

**≈ 24 MB total**, versus ≈ 1 GB. `moov` can sit before or after `mdat`; we walk
top-level box headers (8–16 bytes each) and read exactly one box, so a 600 MB
`mdat` is never touched. MP4 access units are independent enough to decode by
range: pass two reads only the byte ranges of candidates. The AAC
`AudioSpecificConfig` is extracted from the `esds` descriptor and passed to
`AudioDecoder` as `description`, so HE-AAC/SBR is handled too.

### 2.2 WebCodecs availability

`AudioDecoder` shipped in **Safari 26** (iOS 26). Safari 16.4–18.x advertised
"WebCodecs partial", but that was video only. This is the one hard platform
requirement of the product; it is detected at runtime and surfaced honestly:

- iOS 26+: M4A/MP3/WAV all work, M4A at ~1 900× realtime.
- iOS 17–18: WAV and MP3 still work; M4A shows a precise message ("needs iOS 26
  or later; export as WAV") instead of a generic failure.

Measured on this machine (Chrome 154, M1 Pro): **1 h of 48 kHz mono AAC decoded,
down to per-frame energy, in 1.9 s — 1 897× realtime.** Extrapolated to 9 h:
**≈ 17 s of decode**, leaving > 100 s of the 120 s budget for ML on a device
that is 2–4× slower.

### 2.3 Rejected decoding paths

| Option | Why not |
|---|---|
| `decodeAudioData` on 60 s ADTS chunks (works on iOS 17/18) | Web Audio is not available in a Worker → the UI stalls for every chunk; also unverified whether iOS accepts hand-built ADTS |
| ffmpeg.wasm / fdk-aac wasm | 50× realtime at best (≈ 11 min for 9 h); fdk-aac is not OSI-licensed; ffmpeg static wasm raises LGPL relinking questions |
| mp4box.js sample extraction | 459 B/sample ≈ 1 GB RSS on 9 h (measured) |
| `arrayBuffer()` + full decode | 1–11 GB PCM; exceeds the iOS tab limit |

---

## 3. The model

Candidates are classified with **YAMNet**, exported to ONNX:

- **16.09 MB**, 4.01 M parameters, Apache-2.0 weights, self-hosted.
- Input `waveform` `float32[N]` at 16 kHz; it frames internally at 0.96 s / 0.48 s
  hop and returns `[frames, 521]` scores plus a 1024-d embedding.
- Verified provenance: the ONNX top kernels match Google's official
  `audioset/yamnet.h5`; sha256 pinned in `scripts/fetch-models.ts`.

| Measurement | Value |
|---|---|
| 0.96 s window, native ORT (M1, 1 thread) | 4.4 ms |
| 0.96 s window, ORT-web WASM (M1, 1 thread) | 15.2 ms |
| Projected iPhone (2.5–4× wasm slowdown) | 18–26 ms |
| 9 h at 100 % coverage | 20 min ❌ |
| 9 h at 1–3 % coverage (the gate's job) | 12–36 s ✅ |

The runtime is **onnxruntime-web 1.31.1** (MIT), wasm-only entry point, 14.8 MB
binary + 24 KB glue. We vendor the glue module into `src/` so Vite emits it as an
app asset; the binary is fetched from a versioned public path and cached by the
service worker. **No CDN**: `ort.env.wasm.wasmPaths` is always set explicitly.

Single thread, no SharedArrayBuffer, no COOP/COEP. Threads would require
cross-origin isolation, which complicates installability and the service worker;
at 1–3 % coverage one thread already fits the budget with headroom.

### 3.1 Alternatives considered

| Model | Size | Verdict |
|---|---|---|
| **YAMNet** (chosen) | 16.1 MB | Apache-2.0, 16 kHz, 521 classes + embeddings |
| PANNs CNN14 | 358.7 MB | Rejected: 3.6× the whole download budget |
| PANNs CNN10 | 25 MB | Rejected: 32 kHz input → resampling 9 h |
| AST / PaSST | ~350 MB | Rejected: size and latency |
| MediaPipe YAMNet TFLite | 4.1 MB + 23 MB wasm | Viable fallback; no embedding access, bigger runtime |
| YAMNet int8 (built during research) | 5.2 MB, 3.1× faster | Not shipped: accuracy drop unmeasured; headroom makes it unnecessary |
| Silero VAD | 1.25 MB, MIT | **Not shipped.** Measured 0.093 ms per 32 ms chunk; running it over candidate audio costs ~18 s on 9 h for a feature YAMNet's `Speech` score approximates. Revisit with real data. |
| BC-ResNet | small | Rejected: no LICENSE file (all rights reserved) |
| tfjs-tflite | — | Rejected: alpha, drags in 13–147 MB of tfjs |

WebGPU was rejected for v1: it ships in Safari 26 and runs on iPhone, but GPU
buffers count against the same 2 GB tab limit, and a 4 ms CPU inference does not
benefit from device initialisation and upload overhead.

### 3.2 Licences

- YAMNet weights: **Apache-2.0** — commercial redistribution allowed.
- ONNX Runtime: **MIT**.
- mpg123 (compiled into `mpg123-decoder`): **LGPL-2.1** — shipped as a separate
  unmodified module, loaded lazily; documented in `public/models/THIRD-PARTY-NOTICES.md`.
  If that is unacceptable for a future commercial build, MP3 can be routed through
  WebCodecs on iOS 26+ and the dependency removed.
- AudioSet class names: **CC BY-SA 4.0** (the *ontology*, not the weights).
  Shipped as a separable data asset (`class-map.csv/json`) with attribution and
  its own notice; application code is not derived from it.
- No GPL/AGPL/non-commercial model is used.

---

## 4. Classification: 521 classes → 5 labels

YAMNet's scores are multi-label probabilities. We combine them per category with
a weighted noisy-OR, apply negative classes (Silence, Music, Mains hum, …), then
fuse with cheap acoustic features computed on the active region only:

- energy/crest, zero-crossing rate, spectral centroid, flatness, low-band ratio,
  onset rise time, 60–300 Hz harmonicity, fast (10–50 Hz) and slow (0.2–2 Hz)
  amplitude-modulation periodicity, silence ratio.

Rules (all in `src/ml/classifier/fusion.ts`, tunable constants):

| Label | Signal |
|---|---|
| `possible_night_talk` | sustained, speech/conversation scores, low silence ratio |
| `abnormal_snoring` | low centroid + harmonicity + periodicity, speech absent |
| `cough` | 0.1–1.5 s, sharp onset, high crest and ZCR, cough/sneeze scores |
| `loud_noise` | high peak or high novelty against the local envelope |
| `other` | nothing passed its gate — deliberately not forced |

The label is **"possible night talk"**, never a diagnosis, and events are ranked
by `confidence × duration` with the list capped at 24 so the screen stays honest.

**This head is not trained.** With no real recordings, tuning it against synthetic
proxies would be self-deception. The 1024-d embedding exposed by YAMNet is the
upgrade path: once real audio exists, a tiny logistic regression over embeddings
plus these features can be trained offline and shipped as a small asset
(`models/classifier/v1/…`) without touching the model or the pipeline.

---

## 5. The gate (why the ML budget works)

1. **Pass 1** decodes the whole file and keeps only two numbers per frame
   (RMS dB and peak dB). 9 h at 20 ms frames = **13 MB**, not 2 GB.
2. **Noise floor**: a low quantile (default p20) of the energy histogram,
   measured on audible frames — digital silence is ignored so a muted intro does
   not drag the floor to −120 dB.
3. **Time-varying threshold**: a p10 quantile per 5-minute block, median-smoothed
   across neighbours, clamped to +15 dB above the global floor. This is what makes
   an air conditioner at 2 a.m. not an event, and it cannot raise its own threshold
   during a short event.
4. **Hysteresis**: open at `floor + 9 dB`, close at `floor + 5 dB`. One event, one
   candidate, instead of hundreds of micro-blips.
5. **Second filter**: drop runs under 250 ms (clicks) and sub-400 ms runs whose
   crest factor exceeds 32 dB (glitches).
6. **Merge** runs separated by < 700 ms (cough bursts, snores).
7. **Context**: ±5 s around the active region (configurable), clamped to the file;
   runs longer than 120 s are capped to their loudest 120 s window.
8. **ML only here**: per candidate, the 6 loudest 0.96 s windows are classified
   (energy-ranked, non-overlapping). A 20 s candidate costs 6 inferences, not 42.

Measured discard rates: **97.6 % (1 h) → 99.5 % (9 h synthetic)**.

---

## 6. iOS constraints that shaped the design

| Constraint | Consequence |
|---|---|
| ~2 GB per-tab memory limit, silent jetsam kill | stream everything; the energy series is the only retained audio representation |
| Workers are suspended when the tab backgrounds; screen lock kills analysis | analysis is chunked and cancellable; the UI asks the user to keep the screen on (Wake Lock where available) |
| No per-tab RAM API in Safari | RAM is documented, not measured on device; Node RSS + Chrome process-tree RSS are proxies (see `docs/benchmarks.md`) |
| Web Audio unavailable in Workers | decode happens through WebCodecs in the worker, not `decodeAudioData` |
| Share Sheet requires a user gesture | the WAV `File` is built before `navigator.share` is called, never after an await |
| Installed PWA storage is separate from Safari | the first online visit must complete the "prepare offline" step inside the installed app |

---

## 7. Offline architecture

```
shell cache (per build id)      → html, js, css, fonts, icons
assets cache (per version)      → /models/<name>/v1/…, /wasm/ort/1.31.1/…
```

- Model URLs **contain their version**; changing a model means a new URL, so old
  and new caches can coexist during an update without a mixed state.
- The app downloads assets itself (`prepareOffline`) with byte progress and caches
  them, so "Offline ready" is a real check: worker active **and** every manifest
  asset present **and** sizes verified.
- The service worker precaches the shell atomically (all or nothing): a partial
  shell would break offline boot, so a failure deletes the cache and retries later.
- Old shell caches are deleted on activation; the assets cache is kept.

---

## 8. What is intentionally not here

No login, accounts, backend, analytics, telemetry, LLM, chat, cloud sync,
transcription, or remote inference. The app makes **zero network requests during
analysis**, verified programmatically in every benchmark run (`Network calls: 0`).

---

## 9. Known limitations

1. **M4A needs iOS 26+** (WebCodecs `AudioDecoder`). WAV/MP3 work on older iOS.
   A WASM AAC decoder is not shipped: every permissive option has licensing
   problems, and the ones that don't are ~50× realtime (11 min for 9 h).
2. **No mid-scan resume.** The decoded energy series would have to be persisted
   and the user would still have to re-select the file (iOS cannot keep `File`
   handles across reloads), so the feature would be half-broken. Results *are*
   persisted and re-openable.
3. **Classification is unvalidated on real sleep audio.** Synthetic fixtures
   validate the pipeline, timestamps, thresholds and performance — not the
   semantics of "night talk". `docs/pwa-test-plan.md` describes the real-audio
   validation phase.
4. **MP3 uses mpg123 (LGPL)**, see §3.2.
5. **RAM on iPhone is not measured**, only bounded by design.

---

## 10. Next steps (in order)

1. `real-world-audio-validation`: collect 10+ real recordings, measure candidate
   distribution, confidence distribution, false positives/negatives, then tune
   thresholds — not from a single file.
2. Train the tiny head on YAMNet embeddings (logistic regression / 1-hidden-layer
   MLP), ship as `models/classifier/v1/*.json`.
3. Optional: Silero VAD as a *feature inside candidates* if real data shows talk
   false positives driven by music/TV.
4. Optional: 4-way parallel decoding across workers if a device with a slow
   `AudioDecoder` misses the 120 s target; the index makes the split trivial.
