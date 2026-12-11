# Verdict — model & runtime for SnoRec

**Date:** 2026-12-11 · Detailed evidence: [`research-ml-models.md`](./research-ml-models.md)

---

## Decision

### Primary

**YAMNet ONNX fp32 + onnxruntime-web 1.31.1, both self-hosted.**

- 4,009,547 params · **16,093,603 B**
- Input `waveform` f32 `[N]` @ 16 kHz mono · window **0.96 s** · hop **0.48 s**
- Outputs `output_0 [k,521]` scores · `output_1 [k,1024]` embedding · `output_2 [k,64]` log-mel
  (feed exactly **15,360 samples** → k=1)
- Licence **Apache-2.0** — commercial + static-asset redistribution OK

Why: it's the only option that hits all four constraints at once — 16 MB model, verified
IO, published accuracy, and a browser runtime that doesn't need a CDN. The 1024-d
embedding is the thing that lets us upgrade to a trained classifier later without
changing the model at all.

### Fallback

**YAMNet Lite TFLite + `@mediapipe/tasks-audio` 1.3.0** — 4.13 MB model, Apache-2.0,
first-party Google, handles resampling/framing itself. Costs a 23 MB wasm and locks away
the embedding, which is why it's second.

### Supporting (needed either way)

**Silero VAD 16k** — 1,250,932 B, **MIT**, 309,633 params. Streaming, 512-sample (32 ms)
chunks, `state [2,1,128]`. Used as a *feature inside candidates*, **never as a pre-gate**
(see below).

---

## Download manifests

### Primary

```
https://huggingface.co/rostrumstudios/yamnet/resolve/main/yamnet.onnx
  16,093,603 B
  sha256 1510041dce24a2e9e84ec546807ac408ae496da6d1ed41bc3ccba649623f8e19
  → tf2onnx 1.16.1 export of Google's YAMNet; weights verified 1:1 against
    https://storage.googleapis.com/audioset/yamnet.h5
  ← Apache-2.0

https://raw.githubusercontent.com/tensorflow/models/master/research/audioset/yamnet/yamnet_class_map.csv
  14,096 B
  sha256 cdf24d193e196d9e95912a2667051ae203e92a2ba09449218ccb40ef787c6df2
  ← class NAMES are CC BY-SA 4.0 (see yamnet-class-map.NOTICE.md), NOT CC-BY

https://raw.githubusercontent.com/snakers4/silero-vad/master/src/silero_vad/data/silero_vad_16k_op15.onnx
  1,250,932 B
  sha256 59892301a48e373121ff29ef512598b4e5ff7ebba1a461e05d490fb3c21b354b
  ← MIT

onnxruntime-web@1.31.1  (MIT)
  dist/ort.wasm.min.mjs                53,725 B  (gzip 17,226)
  dist/ort-wasm-simd-threaded.wasm 14,848,852 B  (gzip 3,836,894)
```

**Shipping total: 32,261,208 B (32.26 MB) raw · ≈19.3 MB gzip**
— of which 16.09 MB is the model and 1.25 MB the VAD. Comfortably under the 100 MB budget.

### Fallback

```
https://storage.googleapis.com/mediapipe-models/audio_classifier/yamnet/float32/1/yamnet.tflite
  4,126,810 B
  sha256 4d8b4a53282dc83ef04e3e7dbc4fbc98082e34e44ed798e16c3a0cdd4c584faf
  ← Apache-2.0

@mediapipe/tasks-audio@1.3.0  (Apache-2.0)
  wasm/audio_wasm_internal.wasm     23,062,221 B
```

### ⚠️ URL that no longer works — do not use

```
https://storage.googleapis.com/tfhub-lite-models/google/lite-model/yamnet/classification/tflite/1.tflite
  → HTTP 403 AccessDenied (HEAD and GET, verified 2026-12-11)
```
`tfhub.dev` now 302-redirects to Kaggle. Use the MediaPipe URL above instead.

---

## Numbers that justify it

| | measured (M1 Pro, native ORT, 1 thread) | projected iPhone (F=4×, range 2.5–6) |
|---|---:|---:|
| YAMNet fp32, 1 window | **4.40 ms** | **≈18 ms** |
| Silero VAD | 0.093 ms/chunk (2.89 ms per 1 s) | ≈0.4 ms/chunk |
| session init | 33.0 ms | — |
| peak RSS | +42 MB (→87 MB) | ≈2× model + ~50 MB |

**9 h = 67,500 windows @ 0.48 s hop:**

| scope | YAMNet fp32 |
|---|---:|
| all 9 h (naive) | ≈1,190 s ≈ **20 min** ❌ |
| **2 % of timeline (1,350 win)** | **≈24 s** ✅ |
| 5 % of timeline | ≈61 s |

**Therefore: the gate is mandatory, and its recall is the product's recall.** At the 1–3 %
design target the ML fits in ~12–36 s, leaving 2–4× headroom inside a 60 s ML allowance.
Only 1 thread is needed; 8 threads gave 1.26 ms here (3.5×), so threads are upside, not a
requirement.

---

## Blocker (raises outside my lane, but it dominates the budget)

**Audio decode, not ML, is the binding constraint.** Decoding 9 h of AAC runs at roughly
100–150× realtime on a phone core ⇒ **≈215–325 s**, i.e. **already ~2× the 120 s target
before any model runs**. This is an estimate — I did not benchmark `decodeAudioData` on
iOS — but it is arithmetic, not a detail, and it must be measured before the 120 s target
is taken as achievable.

Mitigations to evaluate (audio/browser agent): fuse the energy gate into a **streaming
decode loop** (one pass, never materialise 9 h of PCM — 9 h @16 k mono would be ~1.1 GB),
decode at a low sample rate directly, or gate on compressed-domain features first.

Secondary blockers / outstanding work:

1. **No real recordings** ⇒ the thresholds in §9.3 of the survey are reasoned, not
   validated. Ship them as constants in one file and expect to retune after night one.
2. **iPhone latency is a projection.** Re-measure ORT-web on a device before committing to
   the 120 s claim.
3. **Class map is CC BY-SA 4.0** (ShareAlike), not CC-BY-4.0. Commercial use is fine; ship
   `docs/yamnet-class-map.NOTICE.md` alongside the CSV and keep the file separable.
4. **ORT-web defaults to a CDN** if `wasmPaths` is unset — in an offline PWA that becomes a
   hang, not an error. Set `ort.env.wasm.wasmPaths` to a local path, `numThreads = 1`,
   `proxy = true`. Threads need COOP/COEP (service worker can inject them) — optional.

---

## Not chosen, briefly

| | why not |
|---|---|
| PANNs Cnn14_16k | **358.7 MB** (3.6× total budget); only 16 k variant. mAP 0.438 is real but not worth 2,100 % size. |
| PANNs Cnn10 | 25 MB and **32 kHz** → resampling 9 h of audio. |
| AST / PaSST | ~350 MB. |
| YAMNet int8 (built here, works) | 5.16 MB / 1.44 ms — **3.1× faster** but accuracy unverified; fp32 already fits. Phase 2. |
| tfjs-tflite | alpha since forever, drags in 13–147 MB of tfjs. |
| BC-ResNet | **no LICENSE file → all rights reserved.** Blocked. Also KWS-only, not AudioSet. |
| MediaPipe | good fallback; 23 MB wasm, no embedding access. |
| RNNoise / DTLN | denoisers, not detectors. Not needed. |

Full table with licences, params, IO and mAP: [`research-ml-models.md` §5](./research-ml-models.md#5-master-comparison-table).
