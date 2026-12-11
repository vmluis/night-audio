# ML / Audio Model Survey for SnoRec

**Status:** research complete · **Date:** 2026-12-11 · **Author:** ML/audio research
**Scope:** which model + runtime to ship for the "find the few interesting moments in
9 h of overnight audio" feature, entirely offline in Safari/iOS.

All sizes and hashes below were **measured in this session** on the artefacts actually
downloaded, not copied from documentation, except where explicitly marked *(cited)*.
Every command is in [Appendix A](#appendix-a--reproducible-commands).

---

## 1. Bottom line

| | Primary | Fallback |
|---|---|---|
| **Model** | **YAMNet ONNX fp32** (4,009,547 params, 16.09 MB) | **YAMNet Lite TFLite** via MediaPipe `tasks-audio` (4.13 MB) |
| **Runtime** | **onnxruntime-web** 1.31.1, self-hosted (wasm 14.85 MB → 3.84 MB gzip) | `@mediapipe/tasks-audio` 1.3.0 (wasm 23.06 MB) |
| **Contract** | 16 kHz mono float32, 0.96 s window / 0.48 s hop, → `scores[521]` + `embeddings[1024]` + `mel[96,64]` | → `[521]` |
| **Per-window (this Mac, 1 thread)** | **4.40 ms** | not benchmarked (no tflite runtime on this host) |
| **Per-window (iPhone, projected)** | **≈18 ms** (range 11–26) | ≈20–30 ms |
| **One extra dependency** | Silero VAD 16k, 1.25 MB, MIT (2.89 ms per 1 s of audio here) | same |

**The single most important number is not a model number.** Running YAMNet over all
67,500 windows of a 9 h recording costs ≈20 min on an iPhone. The 120 s target is met
only because the energy gate cuts the ML input to **≤2 % of the timeline** (≤1,350
windows → ≈24 s). The ML budget is therefore *not* the binding constraint — the
**audio decode + energy gate** is. See [§8](#8-budget-math-and-the-real-bottleneck).

---

## 2. Machine, tooling, and what "verified" means here

```
$ sysctl -n machdep.cpu.brand_string   →  Apple M1 Pro      ($ sysctl -n hw.ncpu → 10)
$ sw_vers                             →  macOS 27.2.1 (26B131)
$ python3 --version                   →  Python 3.10.13
$ python3 -c "import onnxruntime"     →  ort 1.23.2  (already present)
$ python3 -c "import onnx"            →  ModuleNotFoundError  → installed in venv: onnx 1.23.2
$ python3 -c "import tensorflow"      →  ModuleNotFoundError  → TF is NOT available here
```

Consequences for this survey:

- **No TensorFlow, no `tf2onnx`, no `onnx2tf`** on this host, so I could not convert the
  TFLite myself. I found and verified a **pre-converted ONNX** instead, and proved it is
  a faithful conversion of the official weights (§4.2). This is stronger evidence than a
  local conversion would have been.
- I benchmarked with **native** `onnxruntime` CPU EP, not `onnxruntime-web`. Native is
  the right reference point: it isolates the model's cost, and the wasm multiplier is
  then applied explicitly and honestly in §7.
- `pip`/`venv` **works** (PyPI reachable), which is why `onnx` and `h5py` could be added.

---

## 3. The one broken URL in the brief

The canonical TF-Hub Lite URL **no longer works**:

```
$ curl -sSI "https://storage.googleapis.com/tfhub-lite-models/google/lite-model/yamnet/classification/tflite/1.tflite"
HTTP/2 403
<Error><Code>AccessDenied</Code>...
```

Confirmed with `GET` too (`http=403`, 428-byte XML error body). The bucket has been
locked down; `tfhub.dev` now 302-redirects to Kaggle (`www.kaggle.com/models/google/yamnet`).
So `storage.googleapis.com/tfhub-lite-models/...` must **not** be used as a download URL in
any build script — it will fail closed.

**Working replacements for the TFLite, both verified today:**

| Source | HTTP | Bytes | sha256 |
|---|---|---|---|
| `https://storage.googleapis.com/mediapipe-models/audio_classifier/yamnet/float32/1/yamnet.tflite` | 200 | 4,126,810 | `4d8b4a53282dc83ef04e3e7dbc4fbc98082e34e44ed798e16c3a0cdd4c584faf` |
| `https://www.kaggle.com/models/google/yamnet/tfLite/classification-tflite/1/download` | 200 | 3,240,957 **gzip** → 4,136,960 | `57345bb58e587ea35c94a399e8bb6d68a638e3bae54da3652456c9f8c59462a1` |

Caveat on the Kaggle one: it is gzip-wrapped **and** carries a 512-byte `1.tflite`
header before the flatbuffer root (magic `TFL3` at byte 516). The MediaPipe copy is a
clean flatbuffer (`TFL3` at byte 4). **Use the MediaPipe copy** for any TFLite runtime —
it is the one that loads.

> The `thelou1s/yamnet` HF mirror's `lite-model_yamnet_classification_tflite_1.tflite`
> is 4,126,810 B — the same size as MediaPipe's but a different hash
> (`10c95ea3…`), i.e. a re-pack, not a byte-identical copy. Prefer the MediaPipe URL
> (first-party, stable) over third-party mirrors.

---

## 4. Candidate-by-candidate

### 4.1 YAMNet — TNFR Hub Lite TFLite (baseline, and the reference everyone cites)

- 4,009,547 params, 4.13 MB TFLite, 521 AudioSet classes, 1024-d embedding.
- Input `audio_clip` — the flatbuffer's own embedded description reads:
  *"Input audio clip to be classified (16 kHz float32 waveform samples in range
  -1.0..1.0)."* Outputs `log_mel_spectrogram` and `yamnet/classification` (confirmed by
  `strings` on the flatbuffer).
- **Licence: Apache-2.0** (code + weights). Commercial: **yes**.
- **Runtime problem:** there is no first-party, maintained browser TFLite runtime.
  `@tensorflow/tfjs-tflite` is still `0.0.1-alpha.10` and semi-abandoned;
  `@mediapipe/tasks-audio` works but is a 23 MB wasm blob and gives you less control than
  ORT. See §6.
- **I could not introspect the TFLite tensors.** The `tflite` PyPI package's generated
  flatbuffer schema is version-incompatible with the installed `flatbuffers`, giving
  `bad number … for type uint32`; pinning `flatbuffers==23.5.26` did not fix it. Reported
  honestly rather than guessed — the IO contract above comes from the model's own
  embedded strings, and is independently confirmed by the ONNX export in §4.2.

### 4.2 YAMNet ONNX fp32 — **the recommended artefact**

`https://huggingface.co/rostrumstudios/yamnet/resolve/main/yamnet.onnx`
16,093,603 B · sha256 `1510041dce24a2e9e84ec546807ac408ae496da6d1ed41bc3ccba649623f8e19` · Apache-2.0

Provenance (from the mirror's README, which is unusually well documented): a
`tf2onnx 1.16.1` export — originally by **zeropointnine**, mirrored unchanged.

**Verified IO** (`onnx.load` + `onnxruntime`):

```
INPUT
  waveform        float32  [ 'unk__413' ]        ← 1-D PCM, 16 kHz, dynamic length
OUTPUT
  output_0        float32  [ 'unk__414', 521 ]   ← per-patch class scores
  output_1        float32  [ 'unk__415', 1024 ]  ← per-patch embeddings
  output_2        float32  [ 'unk__416', 64 ]    ← per-patch log-mel
graph: 152 nodes, 27 Conv / 27 Relu / 3 MatMul / 91 initializers, opset 15 (+ai.onnx.ml 2)
```

Feed exactly **15,360 samples (0.96 s)** and the patch dims resolve to 1:
scores `(1,521)`, embedding `(1,1024)`, log-mel `(96,64)`. Feed 230,400 samples (7.68 s)
and you get 15 patches. That is *one score vector per 0.48 s*, matching the documented
0.96 s window / 0.48 s hop.

**Faithfulness check against Google's official weights.** Downloaded
`https://storage.googleapis.com/audioset/yamnet.h5` (15,296,092 B, sha256
`13c3308955bbfaef262f175ac9c40e47b134573a93984f009220dd7cc12a1744`, HDF5) and compared
tensors:

| | elements |
|---|---|
| h5, all tensors | 3,751,369 |
| h5, batch-norm tensors only | 32,832 |
| ONNX initializers | 4,009,547 |
| ONNX extra: `cst_rfft_512__56` `[2,257,512]` | 263,168 |

Top kernels match 1:1 — `layer14/pointwise_conv [1024,1024,1,1]`, `dense [1024,521]`,
`layer13 [1024,512,1,1]`, `layer9 [512,512,1,1]` … The 263,168-element extra is the
**RFFT basis matrix** that `tf2onnx` materialises (TF does the STFT internally; ONNX has
to express it as a MatMul). The remainder is the folded BN constants. **Conclusion: this
is Google's YAMNet, not a re-train or a lookalike.**

**Functional validation** (synthetic probes, no real audio needed — this is the part that
catches a silently-broken graph, e.g. wrong mel scale or wrong normalisation):

```
silence                        -> Silence(494) 1.00
pure 1 kHz sine                -> Beep,bleep(475) 0.86 | Sine wave(495) 0.10
white noise                    -> White noise(514) 0.46 | Noise(507) 0.34
speech-like harmonic stack     -> Music(132) 0.94 | Synthesizer(153) 0.87
sine AM @25 Hz (snore-like)    -> Music(132) 0.58
```

Silence→`Silence`=1.000 and tone→`Beep`+`Sine wave` is exactly the expected behaviour.
The last two lines are a useful caution, not a defect: **synthetic harmonic tones read as
"Music"**, so nothing about snoring can be validated without real recordings — which is
precisely why §9 ships a hand-tuned mapping plus acoustic features rather than trusting
class 38.

### 4.3 YAMNet ONNX int8 — built and measured here (optional optimisation)

No trustworthy pre-quantised int8 YAMNet exists for x86/wasm: HF has `chayuto/yamnet-mel-int8-tflm`
(TFLM) and `Arm/yamnet-int8-xnnpack-executorch-raspberrypi5` (ExecuTorch), neither usable
in a browser. So I quantised it myself and hit two real traps worth recording:

1. **`quantize_dynamic` produces a model that cannot run.** It emits `ConvInteger`, and
   ORT has no CPU/wasm kernel for it:
   `NOT_IMPLEMENTED: Could not find an implementation for ConvInteger(10) node … Conv2D_quant`.
   Model is 4,981,476 B — but it fails at session init. Do not ship dynamic-quantised convnets.
2. **`quantize_static` (QDQ) breaks the STFT.** The FFT is expressed as a complex
   `MatMul`; per-channel quantisation of it fails at runtime:
   `QLinearMatMul … IsScalarOr1ElementVector(a_offset) was false`.

Working recipe — QDQ, per-channel, **excluding the 3 FFT nodes**:

```python
ex = [n.name for n in g.node if 'RFFT' in n.name]
quantize_static(src, dst, CalibReader(), quant_format=QuantFormat.QDQ, per_channel=True,
                weight_type=QuantType.QInt8, activation_type=QuantType.QInt8,
                op_types_to_quantize=['Conv','MatMul','Gemm'], nodes_to_exclude=ex)
```

Result: **5,160,087 B** (sha256 `51b9a3edf0b2d58be07eb6a11008c525bd3f8d66487b85d1ad8ac718641e5837`),
silence still → `Silence` 0.94, **1.44 ms/window vs 4.40 ms fp32 — 3.1× faster, 3.1× smaller.**

Honest caveat: I calibrated on synthetic noise (no real corpus here) and I have **no way
to measure mAP degradation**. A 6 % absolute drop on the `Silence` logit is small, but
"small on one synthetic probe" is not "safe". Treat int8 as a **phase-2 optimisation**,
validate against a labelled set first. fp32 fits the budget with room to spare, so there
is no reason to take the risk now.

### 4.4 Silero VAD — the cheap second opinion

`https://raw.githubusercontent.com/snakers4/silero-vad/master/src/silero_vad/data/silero_vad_16k_op15.onnx`
1,250,932 B · sha256 `59892301a48e373121ff29ef512598b4e5ff7ebba1a461e05d490fb3c21b354b` · **MIT**

The repo ships several variants; the repo `master` is now **v6, 16 kHz-only**:

| file | bytes | note |
|---|---|---|
| `silero_vad_16k_op15.onnx` | **1,250,932** | **pick this** — 16 kHz only, opset 15, monolithic graph |
| `silero_vad_16k_sequence.onnx` | 1,246,164 | batched/seq variant (LSTM), for offline batch |
| `silero_vad.onnx` | 2,204,103 | multi-sample-rate, wrapped in `If` nodes (opset 16) |
| `silero_vad_16k.safetensors` | 1,239,740 | weights only |
| `silero_vad.jit` | 2,241,404 | TorchScript (not for browser) |

The 2.2 MB one is only bigger because of the `If` dispatcher; it has 0 initializers and
3 nodes. **Don't ship it** — the 1.25 MB 16 k model is the same weights without the
dispatch, and 309,633 params vs the same.

Verified IO:

```
INPUT  input  float32 [batch, sequence]     ← 'sequence' = 512 samples @16 kHz (32 ms)
       state  float32 [2, batch, 128]       ← recurrent state, persist across chunks, init 0
       sr     int64   scalar                 ← 16000
OUTPUT output float32 [batch, 1]            ← speech probability
       stateN float32 [2, batch, 128]       ← feed back next call
```

Note the API shape: it is **streaming**, one `state` per stream. If you run it on
disjoint candidate clips, reset `state` per clip (you lose ~1 chunk of context, fine).
Do not share one state across non-contiguous jumps in time.

Benchmark: **93.2 µs per 512-sample chunk**, 1 thread → 31 chunks per second of audio →
**2.89 ms per 1 second of audio** (RTF 0.0029).

**Design consequence, and it is a strong one:** 2.89 ms/s × 32,400 s = **94 s** if you run
Silero on all 9 h — on *this Mac*, before the mobile multiplier (→ ~6 min). **Silero must
not run on the full timeline either.** It belongs *inside* the candidate path, as a
feature, not as a pre-gate. See §8.

### 4.5 PANNs (Cnn14 / Cnn10) — disqualified on size, before latency even matters

Code: **MIT** (`qiuqiangkong/audioset_tagging_cnn`). Weights: Zenodo record 3987831,
**CC BY 4.0** — commercially fine, attribution required. So the licence is *not* the problem.

The problem is the numbers:

| checkpoint | bytes | mAP | sample rate |
|---|---:|---:|---|
| `Cnn14_16k_mAP=0.438.pth` | **358,668,570** | 0.438 | 16 k |
| `Cnn14_mAP=0.431.pth` | 327,428,481 | 0.431 | 32 k |
| `Cnn14_DecisionLevelMax_mAP=0.385.pth` | 327,428,481 | 0.385 | 32 k |
| `Cnn10_mAP=0.380.pth` | 25,237,595 | 0.380 | 32 k |
| `MobileNetV2_mAP=0.383.pth` | 20,834,417 | 0.383 | 32 k |
| `LeeNet11_mAP=0.266.pth` | 3,012,373 | 0.266 | 32 k |

**The only 16 kHz Cnn14 is 358.7 MB.** That alone is 3.6× the entire 100 MB model+runtime
budget, and it is a PyTorch checkpoint that needs an ONNX conversion nobody has published.
Every other variant is **32 kHz**, which forces a resample of the whole timeline
(16 k → 32 k doubles the samples and adds a polyphase filter pass over 9 h of audio —
absurd when the energy gate is meant to be near-free). Add a 10 s window / 5 s hop
architecture that is wrong for 0.96 s events, and you also lose the per-event time
resolution YAMNet gives for free.

Its one genuine advantage is mAP: **0.438 vs YAMNet's 0.306**. That is a real gap, but it
buys you +43 % relative mAP for +2,100 % size and an unusable sample rate. **Rejected.**

### 4.6 MediaPipe AudioClassifier (YAMNet) — the fallback, not the primary

- `@mediapipe/tasks-audio` **1.3.0**, **Apache-2.0**, unpacked 48,950,966 B.
- Measured wasm: `audio_wasm_internal.wasm` = **23,062,221 B** (`vision_wasm_internal.wasm`
  404s in the audio package — it ships audio-only, as expected).
- Model: the MediaPipe YAMNet tflite above (4,126,810 B, Apache-2.0).

It is a *good* fallback: first-party Google, batteries-included (it does the resampling,
the 0.96 s framing and the hop for you), Apache-2.0 throughout, and one `classify()`
call. It is not the primary because 23 MB of wasm is 1.5× the model it runs, you cannot
reach the 1024-d embedding or the log-mel through the stable `AudioClassifier` API
(blocking the embedding-based classifier in §9), and you inherit MediaPipe's Graph
machinery instead of a plain tensor contract.

### 4.7 BC-ResNet — tempting, but **licence unknown → blocked**

`github.com/hyperconnect/BCResNet` is the reference implementation of *Broadcasted
Residual Learning for Efficient Keyword Spotting* (BC-ResNet, Interspeech 2021): tiny
(~0.3 M params class), high accuracy, and exactly the "tiny conv over log-mel" shape we'd
want for a bespoke `cough`/`loud_disturbance` head.

**`https://raw.githubusercontent.com/hyperconnect/BCResNet/master/LICENSE` → HTTP 404.**
The GitHub API reports `license: null`. **No licence file = all rights reserved by default.**
Trained only on Speech Commands v2 (12 keyword classes), so it cannot detect coughs or
snoring out of the box anyway — you'd need your own labels. Cheap idea if we ever build a
custom head on our own data (architecture is MIT-clean in the papers, and there are
permissively-licensed reimplementations), but **do not ship these weights**.

### 4.8 Others considered and rejected

| Candidate | Verdict |
|---|---|
| **AST** (0.485 mAP) | 87 M params, ~350 MB; needs 10 s @16 k patches. Out on size. |
| **PaSST** (0.471 mAP) | ~340 MB, patchout inference tricks assume batched GPU. Out. |
| **LEAF / OpenL3** | OpenL3 weights CC-BY-4.0 but embeddings are not a classifier and it's slower than YAMNet. No advantage. |
| **`mobilenet_v1_yamnet_…` (degirum, HF)** | The `.n2x` container is a vendor format with a **missing licence field**; it is a quantised YAMNet derivative with extra conversion risk. Skip. |
| **`qualcomm/YamNet`** (MIT tag) | Real ONNX + TFLite assets behind `qaihub-public-assets` zips, but built for Qualcomm NPU (QNN/DLC). The ONNX float zip is plausible but the repo is a vendor demo with no versioned file — unverified, no advantage over the rostrum file. Skip. |
| **`Arm/yamnet-int8-xnnpack-executorch-raspberrypi5`** | Apache-2.0 but **ExecuTorch/XNNPACK** runtime — not loadable in a browser. |
| **DTLN / RNNoise / MS-SNSD** | **Noise suppression, not detection.** RNNoise is ~85 KB and BSD-3 — genuinely lovely — but denoising 9 h of audio would *cost* more than the gate and we do not need clean audio, we need to find events. Explicitly **not needed**; note only. |
| **DeepFilterNet / Demucs** | Orders of magnitude too big/slow. No. |

---

## 5. Master comparison table

Latency = **one 0.96 s window → one score vector**, i.e. one 0.48 s advance.
"Mac" = measured here, 1 thread, native ORT. "iPhone" = projected (§7).

| Model | Params | Size fp32 / int8 | Input (sr · window · hop) | Output | Licence (SPDX) | Comm. | Runtime | Mac 1-thr | **iPhone est.** | AudioSet mAP | Suitability |
|---|---:|---|---|---|---|---|---:|---:|---:|---:|---|
| **YAMNet ONNX fp32** | 4.01 M | **16.09 MB** / 5.16 MB¹ | 16 k · 0.96 s · 0.48 s | `[*,521]`,`[*,1024]`,`[*,64]` | **Apache-2.0** · [link](https://huggingface.co/rostrumstudios/yamnet) | ✅ | ORT-web | **4.40 ms** | **≈18 ms** | **0.306** *(cited)* | **PRIMARY** — best size/accuracy/embeddings |
| YAMNet Lite TFLite | 4.01 M | 4.13 MB / — | 16 k · 0.96 s · 0.48 s | `[521]` + mel | **Apache-2.0** · [link](https://storage.googleapis.com/mediapipe-models/audio_classifier/yamnet/float32/1/yamnet.tflite) | ✅ | MediaPipe / tfjs-tflite | —² | ≈20–30 ms (est.) | 0.306 | **FALLBACK** — smaller asset, clumsier runtime |
| YAMNet int8 QDQ¹ | 4.01 M | 5.16 MB | 16 k · 0.96 s · 0.48 s | same | Apache-2.0 (derivative) | ✅ | ORT-web | **1.44 ms** | **≈6 ms** | unverified | Phase-2 speed-up; needs accuracy validation |
| **Silero VAD 16k** | 0.31 M | **1.25 MB** / — | 16 k · 32 ms chunks · streaming | `[batch,1]` prob + state | **MIT** · [link](https://github.com/snakers4/silero-vad) | ✅ | ORT-web | 0.093 ms/chunk (2.89 ms per 1 s) | ≈0.4 ms/chunk | n/a | **Required** supporting signal |
| PANNs Cnn14_16k | ~80 M | **358.7 MB** / — | 16 k · 10 s · 5 s | `[527]` | MIT code, **CC-BY-4.0 weights** · [link](https://zenodo.org/record/3987831) | ✅ | ORT-web (no export) | — | — | **0.438** | **Rejected** — 3.6× whole budget |
| PANNs Cnn10 | ~5 M | 25.2 MB / — | **32 k** · 10 s · 5 s | `[527]` | MIT / CC-BY-4.0 | ✅ | ORT-web (no export) | — | ≈40 ms + resample | 0.380 | Rejected — 32 kHz resample of 9 h |
| MediaPipe AudioClassifier | 4.01 M | 4.13 MB model + **23.06 MB wasm** | 16 k · 0.96 s · 0.48 s | label+score | **Apache-2.0** · [link](https://www.npmjs.com/package/@mediapipe/tasks-audio) | ✅ | MediaPipe | —² | ≈20–30 ms | 0.306 | Fallback only |
| BC-ResNet | ~0.3 M | ~1 MB | 16 k · 1 s · — | 12 KWS classes | **UNKNOWN (no LICENSE)** · [link](https://github.com/hyperconnect/BCResNet) | ⚠️ **no** | ONNX/TFLite | — | <1 ms | n/a (KWS) | **Blocked** on licence + no AudioSet |
| AST / PaSST | 87 M / 34 M | ~350 MB | 16 k · 10 s | `[527]` | various | ✅ | — | — | — | 0.485 / 0.471 | Rejected — size |
| RNNoise / DTLN | 0.06 M | 85 KB / 1 MB | 48 k / 16 k | denoised PCM | BSD-3 / MIT | ✅ | wasm | fast | fast | n/a | **Not needed** (denoiser ≠ detector) |

¹ built in this session from the fp32 ONNX — see §4.3. ² no TFLite runtime on this host; not benchmarked rather than guessed.

**The only licence flags in the whole survey:** BC-ResNet (**no licence file → all rights
reserved**), and the YAMNet **class map text is CC BY-SA 4.0, not CC-BY-4.0** — see
`yamnet-class-map.NOTICE.md`. Everything we actually ship is Apache-2.0 + MIT.

On that second flag, Google's AudioSet page is the primary source:

> "The dataset is made available … under a Creative Commons Attribution 4.0 International
> (**CC BY 4.0**) license, while **the ontology is available under a Creative Commons
> Attribution-ShareAlike 4.0 International (CC BY-SA 4.0) license**."
> — https://research.google.com/audioset/download.html

The class map reproduces the ontology, hence **CC BY-SA 4.0**: commercial use is allowed,
ShareAlike applies to the data file. It does not reach the app's own code as long as the
CSV stays a separable, correctly-labelled asset.

---

## 6. Runtimes (sizes measured from the npm CDN; all must be **self-hosted**)

The product has **zero runtime network**, so any runtime that defaults to a CDN fetch must
be reconfigured. Good news: every option below supports it.

### 6.1 onnxruntime-web — recommended

Latest **1.31.1** (published 2026-10-26), **MIT**. The npm package unpacks to 150.6 MB,
but you ship **two files**:

| artefact | raw | **gzip** |
|---|---:|---:|
| `ort.wasm.min.mjs` (ESM glue) | 53,725 B | **17,226 B** |
| `ort-wasm-simd-threaded.wasm` | 14,848,852 B | **3,836,894 B** |
| **total to self-host** | | **≈3.85 MB** |

Plus the model: **16.09 MB** (fp32 ONNX) or 5.16 MB (int8), and Silero VAD 1.25 MB.
Measured totals for the whole shipping set (runtime + model + VAD + class map):

| | raw | gzip |
|---|---:|---:|
| runtime (wasm + glue) | 14,902,577 | 3,854,120 |
| YAMNet fp32 ONNX | 16,093,603 | 14,204,254 |
| Silero VAD 16k | 1,250,932 | 1,082,489 |
| class map | 14,096 | ~6,000 |
| **total** | **32,261,208 (32.26 MB)** | **≈19.3 MB** |

Version size drift is worth knowing — older is meaningfully smaller:

| ort-web | `ort-wasm-simd-threaded.wasm` |
|---|---:|
| 1.17.3 | 10,647,985 |
| 1.18.0 | 10,684,943 |
| 1.19.2 | 11,018,731 |
| 1.20.1 | 11,246,032 |
| 1.21.0 | 12,666,427 |
| 1.22.0 | 11,210,254 |
| 1.23.0 | 11,815,498 |
| **1.31.1** | **14,848,852** |

Avoid the other wasm flavours — they are much larger and you don't need them:
`ort-wasm-simd-threaded.jsep.wasm` (WebGPU) = **29,520,971 B**;
`.asyncify.wasm` = 28,747,738 B; `.jspi.wasm` = 17,920,659 B.

Self-hosting is a documented, supported path — the package's `exports` map exposes
`./ort-wasm-simd-threaded.mjs` and `./ort-wasm-simd-threaded.wasm` directly, and you point
the runtime at your local copies with `ort.env.wasm.wasmPaths = '/assets/ort/'`.
**Set that string explicitly.** The default behaviour is to infer a path from
`document.currentScript` and, failing that, fall back to a **CDN** — which in an offline
PWA is a hang, not an error.

Threading, from ORT's own source (`js/web/lib/wasm/wasm-factory.ts`), is gated on:

```js
if (typeof SharedArrayBuffer === 'undefined') return false;   // threads need SAB
new MessageChannel().port1.postMessage(new SharedArrayBuffer(1)); // transferability
WebAssembly.validate(/* threaded opcode probe */);              // real capability test
```

So multi-threaded wasm needs **cross-origin isolation** (`Cross-Origin-Opener-Policy:
same-origin` + `Cross-Origin-Embedder-Policy: require-corp`). In an installed PWA a
**service worker can synthesise those headers**, so it is achievable — but it is a real
platform risk (it can break third-party subresources and it affects the whole origin).
**Design for `numThreads = 1`** and treat threads as a bonus. On the numbers in §7 we do
not need them.

Also: `ort.env.wasm.proxy = true` runs inference in a Web Worker. Strongly recommended —
it keeps the UI thread free during a 20 s analysis burst, at the cost of transferring
tensor data. For 15,360 samples (61 KB) that cost is negligible.

**Op support:** our graph uses Conv, Relu, MatMul, Add, Mul, Sub, Div, Max, Pad, Slice,
Gather, Shape, Range, Reshape, Transpose, Cast, Concat, Split, Squeeze, Unsqueeze — all
core WASM-EP ops. Opset 15 is comfortably within 1.31.1's range. No dynamic-op risk.

### 6.2 TFJS-TFLite — not recommended

`@tensorflow/tfjs-tflite` **0.0.1-alpha.10**, Apache-2.0, unpacks to 41,784,650 B — and it
is an alpha that has not graduated in years. It drags in `tfjs` (**147,474,474 B** unpacked
for 4.22.0) or at minimum `tfjs-backend-wasm` (13,203,441 B). You'd ship more runtime than
model, to run a 4 MB tflite. **No reason to prefer this over ORT.**

### 6.3 MediaPipe tasks-audio — fine, but heavy

`@mediapipe/tasks-audio` 1.3.0, Apache-2.0, 48,950,966 B unpacked, **23,062,221 B wasm**.
Self-hosting works (`FilesetResolver.forAudioTasks('/assets/mediapipe/wasm')`) — do not use
the default jsDelivr URL. Higher-level API, less control, ~1.5× the model size in runtime.
Fallback-tier.

### 6.4 TVM / WebGPU — out of scope, noted

TVM's wasm+webgpu path needs a compiled artifact per model and a build toolchain we don't
have; WebGPU in Safari is present but its coverage of depthwise-conv (which is what YAMNet
*is*) is exactly where it's weakest, and the WebGPU wasm flavour costs 29.5 MB. **Not worth
it for a 4 ms model.** The model is already ~5 % of the frame budget in scalar wasm.

---

## 7. Benchmarks and the iPhone projection

Raw measurements, Apple M1 Pro, native ORT 1.23.2 CPU EP, warm, median of 60 runs:

| Model | threads | 1 window (0.96 s) | 15 windows batched |
|---|---:|---:|---:|
| YAMNet fp32 | 1 | **4.40 ms** (min 4.08) | 109.04 ms → 7.27 ms/win |
| YAMNet fp32 | 2 | 2.55 ms | 56.87 ms → 3.79 ms/win |
| YAMNet fp32 | 4 | 1.56 ms | 31.02 ms → 2.07 ms/win |
| YAMNet fp32 | 8 | **1.26 ms** (min 1.03) | 19.60 ms → 1.31 ms/win |
| YAMNet int8 QDQ | 1 | **1.44 ms** (min 1.34) | — |
| Silero VAD 16k | 1 | 0.093 ms per 512-sample chunk | 2.89 ms per 1 s of audio |

Two non-obvious results worth acting on:

- **Batching is counter-productive per window.** 15 windows in one call costs 7.27 ms/win
  at 1 thread vs 4.40 ms fed singly — the activations don't fit cache. **Feed one window at
  a time** (or 2–4 max). This also keeps cancellation latency low.
- **Threads scale well but we don't need them.** 8 threads is 3.5× faster; at 1 thread we
  are already inside budget, so threads are pure upside, not a requirement.

Other measured overheads: session creation **33.0 ms** (fp32) / 24.5 ms (int8) /
4.8 ms (Silero); peak RSS **+42 MB** for the fp32 model (45 MB → 87 MB process). Both are
comfortably inside a 500 MB RAM budget, and this is a *native* process — the wasm heap
will be somewhat larger but the 16 MB model is the dominant term, so ≤100 MB is a safe
planning number. Note it repeats the weights into the wasm heap, so budget **≈2× model
size + ~50 MB working set**.

### The projection

```
F = wasm penalty × core penalty
  wasm (SIMD128 vs native NEON, ORT-web)   ≈ 1.5–2.5×
  M1 Pro single-core → A16/A17 single-core ≈ 1.15–1.55× (A17 ≈ 0.8–0.9× M1 Pro)
  ⇒ F ≈ 1.7–3.9×, central estimate F = 4× (deliberately conservative)
```

| | fp32 | int8 |
|---|---:|---:|
| Mac 1-thread | 4.40 ms | 1.44 ms |
| **iPhone per window** | **≈18 ms** (11–26) | **≈6 ms** (4–9) |
| per second of audio (÷0.48) | ≈37 ms | ≈12 ms |
| **all 9 h = 67,500 windows** | **≈20 min** ❌ | ≈6.5 min ❌ |
| 2 % of timeline (1,350 win) | **≈24 s** ✅ | ≈8 s ✅ |
| 5 % of timeline (3,375 win) | ≈61 s | ≈20 s |

**Read the third row carefully.** YAMNet cannot touch the whole file, and neither can
Silero (§4.4). The architecture *requires* the cheap gate. That is not a compromise, it is
the design — and it means the gate's recall is the product's recall. A missed event is
gone; no model downstream can recover it.

> These are **estimates**, built from measured native numbers and an explicit, stated
> multiplier. They are not iPhone measurements. They must be re-measured on a real device
> with ORT-web before being treated as fact. The range 11–26 ms is wide on purpose.

---

## 8. Budget math, and the real bottleneck

9 h = 32,400 s. 120 s wall clock.

| stage | 9 h of audio | note |
|---|---|---|
| **AAC decode** | **≈215–325 s (est.)** | **THE BLOCKER** — see below |
| energy gate (JS, 10 ms frames) | not measured here | browser agent's remit |
| YAMNet @ 2 % | ≈24 s | measured + F=4 |
| Silero @ candidates only | ≈1–2 s | 2.89 ms/s × ~600 s of candidates |
| fusion + JS | <1 s | trivial |

**The decode estimate is the finding that matters most.** AAC/m4a decode runs at roughly
100–150× realtime on a modern phone core, i.e. 32,400 s / 130 ≈ **250 s**. That is already
**2× the entire budget before a single model runs**, and it is unavoidable for any
full-file scan. Even the most optimistic 200× gives 162 s.

I am flagging this as an **estimate that needs measurement** — it is the audio/browser
agent's territory and I have not benchmarked `decodeAudioData` on iOS. But it is
arithmetically large enough that it must be settled **before** any ML work is scheduled,
because it invalidates the 120 s target on its own. Options if it holds: decode *once* and
persist 16 kHz mono PCM (9 h @16 k mono = ~1.1 GB — too big), decode at low sample rate
directly, chunked streaming decode with the gate fused into the decode loop (best), or
decode only an energy pre-pass over compressed-domain features.

**ML is not the bottleneck.** The correct framing for the 120 s target is: *the gate and the
decoder are the budget; the ML is a rounding error on top.* That is a good position to be
in — it means we can afford the accurate model (fp32, 1024-d embeddings) rather than
scraping by with int8.

Reference: at 18 ms/window, the number of YAMNet windows we can afford inside a 60 s ML
allowance is **3,300 ≈ 4.9 % of the timeline**. At the design target of 1–3 % we have
**2–4× headroom**, which is exactly where you want to be for a device you can't test on
every iOS release.

---

## 9. Classification design — 521 AudioSet classes → our 5

Ship file: **`docs/yamnet-class-map.csv`** — 92 curated classes with `index,mid,display_name,category,weight,notes`,
generated programmatically from the authoritative 521-row map (never retyped). Licence
notice: `docs/yamnet-class-map.NOTICE.md` (the labels are **CC BY-SA 4.0**).

Exact indices below are read from `yamnet_class_map.csv` (`index` is the tensor position,
0-based, 521 classes).

### 9.1 The indices that matter

| Group | Indices |
|---|---|
| **Speech / talk** | **0** Speech · **2** Conversation · **3** Narration, monologue · 1 Child speech · 4 Babbling · 63 Chatter · 64 Crowd · 65 Hubbub, speech noise, speech babble · 6 Shout · 9 Yell · 10 Children shouting · 11 Screaming · **12** Whispering · 13 Laughter · 15 Giggle · 18 Chuckle · 19 Crying, sobbing · 22 Wail, moan · 23 Sigh · 33 Groan · 34 Grunt · 24 Singing · 27 Chant |
| **Snoring / breathing** | **38** Snoring · **37** Wheeze · 36 Breathing · 39 Gasp · 40 Pant · **41** Snort · 45 Sniff · 43 Throat clearing · 51 Gargling |
| **Cough** | **42** Cough · 44 Sneeze · 43 Throat clearing · 45 Sniff · 54 Hiccup |
| **Impact / loud** | **460** Bang · **454** Thump, thud · 455 Thunk · **352** Slam · 461 Slap, smack · 462 Whack, thwack · 463 Smash, crash · 464 Breaking · 434 Crack · 420 Explosion · 421 Gunshot, gunfire · 353 Knock · 354 Tap · 348 Door · 465 Bouncing · 483 Clatter · 481 Rustle · 489 Jingle, tinkle · 373 Keys jangling · 437 Shatter · 435 Glass · 472 Crushing · 473 Crumpling · 487 Rumble · 480 Creak · 355 Squeak · 453 Whoosh · 59 Heart sounds · 60 Heart murmur |
| **Context / negatives** | **494** Silence · 500 Inside, small room · 501 Inside, large room or hall · 503 Outside, urban · 504 Outside, rural · **132** Music · 510 Mains hum · 507 Noise · 508 Environmental noise · 509 Static · **514** White noise · 515 Pink noise · 518 Television · 519 Radio · 68 Domestic animals · 69 Dog · 70 Bark · 76 Cat · 48 Walk, footsteps · 46 Run · 58 Clapping · 57 Finger snapping |

Notes: **37 is `Wheeze`, not "Wheezing"** (the brief's label doesn't exist). There is no
"Thud" class — it's `454 Thump, thud`. `43 Throat clearing` and `45 Sniff` legitimately
belong to two categories; the CSV assigns each class one primary category, and the fusion
below uses the shared ones explicitly.

### 9.2 Score aggregation over a candidate

YAMNet outputs **independent per-class probabilities** (sigmoid, multi-label — they do
**not** sum to 1). For a candidate clip with patches `w = 1..k` (k ≈ duration/0.48):

```js
// weighted noisy-OR: a class with weight w pulls harder; several weak cues compound
g_c(w) = 1 - Π_{i ∈ K_c} (1 - s_i(w))^{weight_i}

// peak for transient events, mean for sustained ones
G_c = max_w g_c(w)        // cough, loud_noise, snoring (bursty)
G_c = mean_w g_c(w)       // possible_night_talk (sustained)

// negatives multiply the score down (silence / music / hum)
Y_c = G_c × Π_{j ∈ N_c} (1 - n_j × s_j)
```

Using `max` for transients matters: a 0.3 s cough inside a 3 s clip must not be averaged
away by 2.7 s of silence. Using `mean` for talk matters: one stray "Speech" patch in an
otherwise silent clip is a false positive.

### 9.3 Fusion with cheap acoustic features

Features (10 ms hop, 20 ms frames, computed **only** on candidates):
`rms_dbfs`, `peak_dbfs`, `crest = peak/rms`, `zcr`, `spectral_centroid_hz` (256-pt Hann),
`flatness`, `p10/p50/p90` of the local envelope, `env_periodicity P ∈ [0,1]` (autocorrelation
of the 100 Hz RMS envelope, peak lag 20–100 ms ⇒ 10–50 Hz), `harmonicity` (harmonic product
spectrum peak in 60–300 Hz), `vad_speech ∈ [0,1]` (Silero, reset state per clip),
`onset_ms` (10 %→90 % envelope rise), `dur_s`, `silence_ratio`.

**possible_night_talk**
```
score = 0.55 × Y_talk + 0.45 × vad_speech
gate  : vad_speech ≥ 0.35  AND  dur_s ≥ 1.5  AND  silence_ratio ≤ 0.7
emit  : score ≥ 0.45        (strong ≥ 0.65)
```
VAD is a *co-equal* term, not a tiebreaker: YAMNet's "Speech" fires on music and on
harmonic tones (§4.2 probes: a harmonic stack scored `Music 0.94`), and Silero is far
better at "is a human actually talking". `Conversation` at weight **1.4** is the highest in
the whole map — two voices at night is the single most diagnostic cue.

**abnormal_snoring**
```
period_score = clamp((P − 0.25) / 0.50, 0, 1) × harmonicity × clamp((1500 − centroid)/1500, 0, 1)
score = 0.45 × Y_snore + 0.55 × period_score
gate  : vad_speech ≤ 0.40  AND  dur_s ≥ 0.3
emit  : score ≥ 0.40
```
Acoustic periodicity outweighs YAMNet **on purpose**. Class 38 has weak per-class AP, real
snoring is often labelled "Breathing", and 20–45 Hz envelope modulation plus low centroid is
physically what snoring *is*. Trusting the classifier here would be trusting the weakest
part of the model.

*"Abnormal"* (vs ordinary snoring) = `score ≥ 0.40` **AND** at least one of:
(a) `37 Wheeze` or `39 Gasp` ≥ 0.15 co-occurring; (b) peak envelope varies > 12 dB across
the clip; (c) a ≥ 8 s stretch between two snore events sits below the noise floor
(apnoea-style gap). Label it **"possible"** in the UI.
⚠️ **Not a medical device.** Frame as "sounds worth listening to", never as a diagnosis or
an apnoea detector.

**cough**
```
transient = clamp((onset_ms<50 ? 1 : 0) × clamp((crest−3)/5,0,1) × clamp((zcr−0.05)/0.20,0,1), 0, 1)
score = 0.50 × Y_cough + 0.50 × transient
gate  : peak_dbfs ≥ −35  AND  0.12 ≤ dur_s ≤ 0.8
emit  : score ≥ 0.45
```
A cough is a sharp broadband burst: fast onset, high crest, high ZCR, 150–700 ms. This is
where the acoustic term most reliably beats the classifier — and `42 Cough` still carries
weight 2.0 because when YAMNet *is* confident it is very reliable.

**loud_noise**
```
loud = clamp((peak_dbfs + 45) / 40, 0, 1)            // −45 dBFS → 0, −5 dBFS → 1
novelty = clamp((peak_dbfs − p50_local_dbfs) / 18, 0, 1)
score = 0.35 × Y_noise + 0.65 × max(loud, novelty)
gate  : peak_dbfs ≥ −20  OR  novelty ≥ 0.7
emit  : score ≥ 0.50
```
`novelty` (vs a slowly-adapting local floor) is what separates a real slam from a loud fan
that's been running all night. Without it, any loud-but-constant source — aircon, traffic,
a partner's fan — saturates the category on night one.

**other** — everything unmatched. `Silence(494)` at **weight −1.0** is a hard negative, and
`Music(132)` at −0.4 deliberately suppresses talk/snoring false positives.

### 9.4 Post-processing

1. Merge same-category events within **3 s**; keep the max score.
2. Allow at most **2 categories** per merged event (a cough during talking is both).
3. Cross-category suppression: if `night_talk ≥ 0.7`, cut `abnormal_snoring` by 50 %
   (snoring rarely co-occurs with clear conversation, and talking-through-sleep is the
   thing users actually want to hear).
4. Emit **at most 20 events** for a night, ranked by score × duration; ties broken by
   peak loudness. A "few interesting moments" UI that shows 300 items has failed.
5. Keep ±3 s of pre-roll/quiet lead-in on each clip so the user hears the onset, not
   mid-event.

---

## 10. Two ways to use the model — and the recommendation

| | **A. 521-score → 5 classes** (ship now) | **B. 1024-d embedding → tiny classifier** (train later) |
|---|---|---|
| Asset | 92-row CSV, ~6 KB | logistic-regression JSON, ~20–60 KB |
| Works with zero data | ✅ | ❌ needs labels |
| Failure mode | AudioSet taxonomy mismatch; weak classes (snoring) | overfit if <~300 labels |
| Debuggable | ✅ human-readable weights | opaque |
| Ceiling | ~YAMNet's own accuracy | **higher** — learns *our* definition |

**Ship A now, design for B.** The hand-tuned mapping is the only defensible cold start —
we have no recordings and inventing weights from a paper would be fiction. But A's ceiling
is YAMNet's, and our 5 classes are *not* AudioSet's classes; "abnormal snoring" is a
domain judgement no AudioSet label encodes.

The 1024-d `output_1` is the asset that makes B cheap: it is a free, already-computed
feature vector. So **log the embeddings from day one** (with consent), and B becomes a
5×1024 matrix multiply that costs microseconds.

**Training plan (later):**
1. Collect: for each candidate, store the `[k,1024]` patch embeddings, the cheap acoustic
   features, the YAMNet scores, and the user's thumb up/down.
2. Pool: `mean` and `max` over patches → 2048 dims, plus ~15 acoustic features = 2063.
3. Model: **multinomial logistic regression** (start here; 5×2063 floats) or a 1-hidden-layer
   MLP (64 units) if LR underfits. Standardise with stored `mean`/`scale`.
4. Validate: hold out whole nights, not windows — windows within a night are correlated and
   a random split will lie to you about performance.
5. Ship as **JSON** (`{version, classes[], mean[], scale[], W[5][2063], b[5], thresholds[]}`),
   ~40–80 KB, gzip ~15–30 KB. No ONNX needed — it's a dot product in JS.
6. Bump `version`; keep A as a fallback if the user has no labels yet.

Why not fine-tune YAMNet itself: no TF in the browser, 4 M params on maybe a few thousand
labels will overfit, and you'd have to re-export ONNX for every model iteration. Embedding
+ LR gets most of the benefit for a fraction of the complexity.

---

## 11. Risks, ranked

| # | Risk | Severity | Mitigation |
|---|---|---|---|
| 1 | **Decode cost ≈250 s already exceeds 120 s** (est., unmeasured) | **Critical** | Measure on device *first*. Fuse gate into a streaming decode loop. |
| 2 | Gate recall = product recall; ML cannot recover a missed window | **Critical** | Tune the gate for recall (≥99 %), let ML do precision. Cheap to over-trigger. |
| 3 | iPhone latency projection is F=4 from a desktop native number | High | Re-measure with ORT-web on a real device before committing. |
| 4 | No real audio ⇒ thresholds in §9.3 are unvalidated | High | Ship as constants in one file; expect to retune on night one. |
| 5 | Class map is **CC BY-SA 4.0** (not CC-BY) | Medium | Ship `NOTICE`; keep CSV separable. Legal review if ever inlined. |
| 6 | `storage.googleapis.com/tfhub-lite-models/…` dead (403) | Medium | Use MediaPipe URL; pin sha256. |
| 7 | ORT-web needs COOP/COEP for threads; breaks with CDN defaults | Medium | `wasmPaths` local, `numThreads=1`, `proxy=true`. Threads optional. |
| 8 | int8 accuracy unverified | Low | fp32 fits budget; int8 is phase 2. |
| 9 | Model is Apache-2.0 but trained on AudioSet (YouTube audio) | Low | Weights are Apache-2.0 per Google; that's the redistribution grant. Don't redistribute AudioSet audio itself — we don't. |

**Nothing here needs a licence we can't use commercially.** PAPERWORK: keep
`docs/yamnet-class-map.NOTICE.md` shipped with the CSV, and add the one-line attribution to
Settings → About.

---

## Appendix A — reproducible commands

```bash
# ---- environment ----
sysctl -n machdep.cpu.brand_string   # Apple M1 Pro
sw_vers                              # macOS 27.2.1
python3 -m venv /tmp/snore_venv
/tmp/snore_venv/bin/pip install onnx onnxruntime h5py "flatbuffers==23.5.26" tflite

# ---- the broken canonical URL ----
curl -sSI "https://storage.googleapis.com/tfhub-lite-models/google/lite-model/yamnet/classification/tflite/1.tflite"
#   → HTTP/2 403  <Code>AccessDenied</Code>      (also 403 on GET)

# ---- YAMNet ONNX (primary) ----
curl -sSL -o yamnet.onnx \
  "https://huggingface.co/rostrumstudios/yamnet/resolve/main/yamnet.onnx"
#   → 16,093,603 B
shasum -a 256 yamnet.onnx
#   → 1510041dce24a2e9e84ec546807ac408ae496da6d1ed41bc3ccba649623f8e19

# ---- class map ----
curl -sSL -o yamnet_class_map.csv \
  "https://raw.githubusercontent.com/tensorflow/models/master/research/audioset/yamnet/yamnet_class_map.csv"
#   → 14,096 B, 521 rows, index 0..520
shasum -a 256 yamnet_class_map.csv
#   → cdf24d193e196d9e95912a2667051ae203e92a2ba09449218ccb40ef787c6df2

# ---- official weights, for provenance check ----
curl -sSL -o yamnet.h5 "https://storage.googleapis.com/audioset/yamnet.h5"
#   → 15,296,092 B, sha256 13c3308955bbfaef262f175ac9c40e47b134573a93984f009220dd7cc12a1744

# ---- canonical TFLite (MediaPipe copy is the working one) ----
curl -sSL -o yamnet.tflite \
  "https://storage.googleapis.com/mediapipe-models/audio_classifier/yamnet/float32/1/yamnet.tflite"
#   → 4,126,810 B, sha256 4d8b4a53282dc83ef04e3e7dbc4fbc98082e34e44ed798e16c3a0cdd4c584faf

# ---- Silero VAD ----
curl -sSL -o silero_vad.onnx \
  "https://raw.githubusercontent.com/snakers4/silero-vad/master/src/silero_vad/data/silero_vad_16k_op15.onnx"
#   → 1,250,932 B, sha256 59892301a48e373121ff29ef512598b4e5ff7ebba1a461e05d490fb3c21b354b

# ---- IO + validation + benchmark: see §4.2, §7, /tmp/bench2.py ----
```

Benchmark harness (verbatim, `/tmp/bench2.py`):

```python
import numpy as np, onnxruntime as ort, time, statistics
m='/tmp/snore_dl/rostrum_yamnet.onnx'
rng=np.random.default_rng(0)
def sig(n, fs=16000):
    t=np.arange(n)/fs
    x=0.02*rng.standard_normal(n)+0.05*np.sin(2*np.pi*200*t)
    for k in range(0,n,4000): x[k:k+40]+=0.4
    return np.clip(x,-1,1).astype(np.float32)
for nthr in (1,2,4,8):
    so=ort.SessionOptions(); so.intra_op_num_threads=nthr; so.inter_op_num_threads=1
    s=ort.InferenceSession(m,so,providers=['CPUExecutionProvider'])
    for label,n,reps in (("1 window",15360,60),("15 windows",230400,10)):
        x=sig(n); nm=s.get_inputs()[0].name
        for _ in range(5): s.run(None,{nm:x})
        ts=[]
        for _ in range(reps):
            t0=time.perf_counter(); s.run(None,{nm:x}); ts.append((time.perf_counter()-t0)*1000)
        print(nthr,label,statistics.median(ts))
```

Notes on what was **not** measured, stated plainly: iPhone ORT-web latency (no device),
TFLite model IO (schema/version conflict, §4.1), `decodeAudioData` throughput (out of
scope, §8), int8 mAP (no labelled set).
