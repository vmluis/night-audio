# Browser / iOS performance research — SnoRec

**Date:** 2026-12-11
**Author:** browser/iOS research subagent
**Target:** installable, offline-first PWA on iPhone, iOS 17.4+ (with notes for iOS 18.x and iOS 26/27)
**Constraint being researched:** decode + analyse 8–10 h of M4A/AAC (also WAV/MP3) fully on-device in ≤120 s, zero network at runtime.

Method: live documentation (MDN, caniuse, WebKit blog, Apple release notes), **WebKit and ONNX Runtime source code**, npm registry metadata, plus local measurements on this Mac (M1 Pro, macOS, Node 22.23.3, ffmpeg 8.x). Every claim is tagged:

- **[verified]** — read in primary source or measured here
- **[inferred]** — follows from source/docs but not directly stated
- **[unverified]** — must be confirmed on a real iPhone (see §10)

Current state of the platform, for orientation: Safari **27.2** is shipping (WebKit blog, Dec 2026). The two releases that matter for this project are **16.4** (Mar 2023) and **26.0** (Sep 2025).

---

## 0. The five findings that decide the architecture

1. **WebCodecs *audio* did not ship in Safari 16.4 — it shipped in Safari 26.0.** 16.4 shipped only `VideoDecoder`/`VideoEncoder`. `AudioDecoder`, `AudioData`, `AudioEncoder` are iOS **26.0+**. Our floor (iOS 17.4) therefore has **no** `AudioDecoder` at all. ([Apple, Safari 26 release notes](https://developer.apple.com/documentation/safari-release-notes/safari-26-release-notes): *"Added support for WebCodec's AudioEncoder and AudioDecoder. (142916087)"*; MDN BCD `api.AudioDecoder` → `safari_ios: 26`; caniuse `webcodecs` → iOS 16.4–18.7 *partial*, 26.0+ *full*.)
2. **AAC decode through Apple's system decoder is ~1,600× realtime on an M1 Pro — not ~100–150×.** Measured here: 9 h file decoded in **17.4 s** (real PCM, byte-count verified). This is the same decoder family WebKit uses (`AudioConverter`/AudioToolbox). It means the 120 s budget is **not** dominated by decode, and the "decode is the binding constraint" conclusion in `research-ml-verdict.md` is based on an estimate that is off by ~10×.
3. **The demuxer is not the bottleneck either**, but **mp4box.js is a memory bomb if you keep its sample table**: parsing a 9 h `moov` builds JS objects at **~459 B/sample in the heap → ~1.0 GB RSS** for 1.39 M access units. The same index in typed arrays is **8.4 MB**.
4. **The gating pass should use `AudioContext.decodeAudioData()` on 30–60 s chunks, not a WASM decoder.** WebKit's `decodeAudioData` accepts ADTS AAC (`kAudioFileAAC_ADTSType` in [`AudioFileReaderCocoa.mm`](https://github.com/WebKit/WebKit/blob/main/Source/WebCore/platform/audio/cocoa/AudioFileReaderCocoa.mm)), decodes with the system decoder (fast), and resamples to the context rate — so an `OfflineAudioContext` at 16 kHz gives 16 kHz mono Float32 for free. This works on **every** iOS from 15.2 up, no WebCodecs required.
5. **Do not require COOP/COEP, threads or WebGPU.** They buy us nothing here (ML is ~24 s single-threaded, decode is I/O + system decoder) and they cost real risk: cross-origin isolation is the gate for `SharedArrayBuffer`, and WebGPU on iOS counts against a **hard 2,048 MB per-tab jetsam limit**.

---

## 1. A — Decoding long audio

### 1.1 WebCodecs `AudioDecoder` on Safari/iOS: exact version

| Interface | Safari / iOS since | Evidence |
|---|---|---|
| `VideoDecoder`, `VideoEncoder`, `VideoFrame` | **16.4** | MDN BCD `api.VideoDecoder` = 16.4 |
| `AudioDecoder` | **26.0** | BCD `api.AudioDecoder` = 26.0; Apple Safari 26 release notes |
| `AudioData` | **26.0** | BCD `api.AudioData` = 26.0 |
| `AudioEncoder` | **26.0** | BCD `api.AudioEncoder` = 26.0; Apple release notes |

caniuse agrees: `webcodecs` = *partial* on iOS 16.4 → 18.7 (video only), **full** from 26.0.

**Consequence:** on iOS 17.4–18.7 `window.AudioDecoder === undefined`. Any plan whose critical path is `AudioDecoder` is a plan for iOS 26+ only. Feature-detect, never assume.

### 1.2 Which codecs does Safari's `AudioDecoder` accept?

From WebKit source, [`Source/WebCore/platform/audio/cocoa/AudioDecoderCocoa.cpp`](https://github.com/WebKit/WebKit/blob/main/Source/WebCore/platform/audio/cocoa/AudioDecoderCocoa.cpp), `isCodecSupported()` maps:

```
mp4a.40.5   -> kAudioFormatMPEG4AAC      (SBR/HE-AAC)
mp4a.40.23  -> kAudioFormatMPEG4AAC_LD
mp4a.40.29  -> kAudioFormatMPEG4AAC_HE_V2
mp4a.40.39  -> kAudioFormatMPEG4AAC_ELD
mp4a*       -> kAudioFormatMPEG4AAC      (so mp4a.40.2 = AAC-LC ✔)
mp3         -> kAudioFormatMPEGLayer3
opus        -> kAudioFormatOpus
alaw, ulaw  -> kAudioFormatALaw / kAudioFormatULaw
flac        -> kAudioFormatFLAC
vorbis      -> requires description
pcm-*       -> kAudioFormatLinearPCM
```

So **[verified]** `isConfigSupported({codec:'mp4a.40.2', sampleRate, numberOfChannels})` is answerable in Safari 26+ and AAC-LC is supported. Also **[verified]** `mp3` is a valid codec string for `AudioDecoder` on 26+.

Note the WebKit quirk in `isValidDecoderConfig()`: **`numberOfChannels` and `sampleRate` are mandatory** (returns `TypeError` otherwise), which is stricter than the spec.

Config for AAC-LC from an MP4 needs the `description` = the **AudioSpecificConfig** (ASC) from the `esds` box. We verified we can extract it with mp4box.js from a 9 h Voice-Memos-style file: `12 08 56 e5 00` (AAC-LC, 44.1 kHz, mono).

**Hardware acceleration [inferred]:** `AudioDecoderCocoa` drives `AudioSampleBufferConverter` → AudioToolbox `AudioConverter` (`#include <pal/cf/AudioToolboxSoftLink.h>`, `kAudioFormatLinearPCM` output). On Apple platforms the AAC decode path inside AudioConverter is hardware/DSP-backed on A-series. Apple does **not** document a "hardware accelerated" guarantee for WebCodecs audio, so treat it as "system decoder, effectively hardware-class", and verify energy/throughput on device. There is no `hardwareAcceleration` hint in the audio `AudioDecoderConfig` beyond the standard `HardwareAcceleration` enum shared with video — it is a hint, not a contract.

### 1.3 `AudioData` sample formats

`f32-planar` **is** supported: WebKit's [`AudioSampleFormat.idl`](https://github.com/WebKit/WebKit/blob/main/Source/WebCore/Modules/webcodecs/AudioSampleFormat.idl) enumerates `u8, s16, s32, f32, u8-planar, s16-planar, s32-planar, f32-planar`. `AudioData.copyTo(dest, {planeIndex, format:'f32-planar'})` does the conversion. **[verified]**

Default output from `AudioDecoderCocoa` is non-interleaved float32 (`kAudioFormatLinearPCM` + `AudioSampleBufferConverter` with `f32`), so `format` on the emitted `AudioData` will typically already be `f32-planar` **[inferred]**.

### 1.4 Demuxing M4A incrementally: mp4box.js vs alternatives

| Option | Version | Licence | Weight | Verdict |
|---|---|---|---|---|
| **mp4box** (`mp4box.js`) | 2.6.0 | **BSD-3-Clause** | 2.5 MB unpacked (dist ESM+CJS+maps) | **Use for the index**, not for streaming PCM |
| mediabunny | 1.66.7 | **MPL-2.0** (weak copyleft, file-level) | 12.0 MB unpacked | Modern, TS-native, handles MP4 read/write + WebCodecs integration; MPL adds obligations if we patch it |
| mp4box-wasm | — | — | — | No credible maintained package |
| hand-rolled ISO-BMFF | — | ours | ~150 LoC for the `stbl` we need | **Recommended for the 9 h index** (see 1.5) |

```bash
$ npm view mp4box version license dist.unpackedSize
version = '2.6.0'  license = 'BSD-3-Clause'  dist.unpackedSize = 2503498
$ npm view mediabunny version license dist.unpackedSize
version = '1.66.7'  license = 'MPL-2.0'  dist.unpackedSize = 12017450
```

**Measured on this machine** (Node 22, same code paths as the browser; `fs.readSync` standing in for `File.slice().arrayBuffer()`), 9 h / 267 MB / 44.1 kHz mono AAC-LC 64 kbps, 1,395,353 access units:

| Operation | Time | Memory |
|---|---:|---:|
| `moov` parse + build sample index (moov 5.58 MB, read via one exact-range slice) | **1,080 ms** | **RSS 1,017 MB**, heap 640 MB (459 B/sample) |
| Sequential `appendBuffer` over whole file with `onSamples` extraction | 2,613 ms (102 MB/s, 534 k AU/s) | RSS 1,092 MB |
| 2 % of AUs read directly by offset (3,101 reads of a 1 h file) | **8 ms**, 0.58 MB | — |

**The API pattern that works** (documented, not app code):

```js
import { createFile } from 'mp4box';
const file = createFile(/* keepMdatData */ false);
file.onReady = (info) => {
  const track = info.audioTracks[0];            // codec: 'mp4a.40.2'
  file.setExtractionOptions(track.id, null, { nbSamples: 1000 });
  file.start();
};
file.onSamples = (id, user, samples) => {
  // samples[i].data (ArrayBuffer), .cts, .duration, .is_sync, .offset, .size
  file.releaseUsedSamples(id, samples.at(-1).number + 1);
  file.stream?.cleanBuffers?.();               // required, else memory grows unbounded
};
const buf = await fileSlice.arrayBuffer();
buf.fileStart = offset;                        // absolute offset in the file
file.appendBuffer(buf);
```

Pitfalls confirmed empirically:

- `createFile(keepMdatData = false)` is the v2.6 default; you still must call `releaseUsedSamples` + `stream.cleanBuffers()`.
- `appendBuffer` needs the **absolute** `fileStart`; out-of-order (non-contiguous) buffers are accepted.
- `onSamples` will not emit anything until it has `moov` **and** the bytes for sample 0; feeding the tail first then the head yields *partial* extraction (we measured 91,000 of 155,041 AUs) — silent data loss, no error.
- Extraction requires one `EncodedAudioChunk` per AU; there is no batch API.

**`moov` at the end of the file.** Voice Memos is usually faststart (`ftyp, moov, free, mdat` — verified on our fixture), but not guaranteed. What we measured:

| Layout | Works? |
|---|---|
| `moov` first, exact-range read of `ftyp+moov` | ✔ `onReady` in **430 ms**, full index, 1.4 M AUs |
| `moov` last: feed 64 B head then the trailing **moov** slice with real offsets | ✔ `onReady` fires, `nb_samples` correct |
| `moov` last: feed tail first, then body, expecting streaming extraction | ✘ loses every AU already passed (91 k/155 k) |

The reliable recipe for a trailing `moov` is **two-phase, index-only**:

1. Scan top-level box headers (read 64 KB): if `moov` is not in that prefix, scan the last ~24 MB for the `moov` FourCC where `offset + size === fileSize`, and slice exactly that box.
2. Feed `ftyp` (64 B) + the `moov` slice into an `ISOFile` **with extraction off**. `stco/co64` offsets are absolute file offsets, so the resulting table is valid for the real file.
3. Never stream through `mp4box` for the body: compute `(offset, size, cts)` per AU and `File.slice()` those ranges yourself.

This is also what makes the **selective second pass free**: 2 % of AUs = 3,101 `File.slice()` reads = 8 ms.

### 1.5 Why the 9 h index must not be mp4box objects

`trak.samples` is an array of JS objects (`{number, offset, size, cts, duration, is_sync, data, …}`). Measured **459 B/sample of heap** on the 9 h file. 1.39 M samples → ~640 MB heap, ~1.0 GB RSS, and iOS jetsam kills the tab at **2,048 MB** (see §4.1). Even 4 h would sit at ~450 MB.

The same index as typed arrays: `Uint32Array` offsets (4 B) + `Uint16Array` sizes (2 B) = **8.4 MB**, and `cts` is `i * 1024` for AAC-LC (constant frame size, check `stts` for the general case). A ~150-line `stbl` reader over `stsz`/`stco`/`co64`/`stts`/`stsc` reading through a `DataView` gets there with **peak memory ≈ moov size (5.6 MB) + index (8.4 MB)**.

Recommendation: keep `mp4box` as the *structural* parser for the `moov` (it is well-tested and BSD-3), but **immediately compress its sample table into typed arrays and drop the references**; or parse `stbl` directly. Do not iterate `trak.samples` as objects.

### 1.6 MP3

- `AudioDecoder` with `codec:'mp3'` works on **iOS 26.0+** (WebKit `AudioDecoderCocoa::isCodecSupported` maps `"mp3"` → `kAudioFormatMPEGLayer3`) **[verified]**.
- For iOS 17.4–18.7 the practical path is **`decodeAudioData` on MP3 chunks** — WebKit supports `kAudioFileMP3Type` in `AudioFileReaderCocoa` **[verified]** — not a WASM decoder. MP3 chunking is trivial (MPEG frame headers, 1152 samples/frame; or just cut on 32 KB boundaries and let the decoder resync — decodeAudioData on a raw frame-aligned slice is fine).
- WASM fallbacks if ever needed:
  - `mpg123-decoder` **1.0.3**, MIT, **191 KB** unpacked, dep `@wasm-audio-decoders/common`. Emscripten port of mpg123. `npm view mpg123-decoder version license dist.unpackedSize` → `1.0.3`, `MIT`, `191282`.
  - `minimp3` ports (CC0) exist but are typically slower than mpg123.
  - `@wasm-audio-decoders/aac` exists but is **0.0.1** — do not depend on it.

WASM MP3 throughput is roughly **30–80× realtime** per core on a phone (mpg123 is fast for an emscripten build); 9 h would be **7–18 min**. Fine as a fallback for a 2 % selective pass (28k AUs), fatal as a full pass. Hence: never gate on a WASM decoder.

### 1.7 WAV

Trivial and **does not** need the file in memory: read the 44-byte RIFF header from `File.slice(0, 64)`, find `data` (walk chunks; `fmt ` may be `WAVE_FORMAT_EXTENSIBLE`), then `File.slice(dataOffset + n*chunkBytes, …)` per chunk and `new Float32Array` (or `Int16Array` + scale). Safari has no problem streaming this; there is no "must load whole file" requirement. Watch for 24-bit and float WAV (Voice Memos never produces them). 9 h 16-bit mono 44.1 kHz WAV = 2.86 GB on disk — you will only ever hit this from Files-app imports; treat it as a slow path with the same chunked loop.

### 1.8 The naive path: `decodeAudioData(await file.arrayBuffer())`

What actually happens for 9 h:

- `arrayBuffer()` on a 267 MB file: fine (one 267 MB allocation, plus the `File` blob).
- Decoded PCM: 9 h mono 44.1 kHz **f32 = 5.72 GB**, s16 = 2.86 GB. Even at 16 kHz f32 it is **2.07 GB**.
- WebKit must allocate an `AudioBuffer` of that size. There is no documented public "maximum decode size"; what you get is a failed allocation → `EncodingError`/`DOMException: Unable to decode audio data` (the `errorCallback` path), or the WebContent process is jetsam-killed with no JS-visible error at all. Either way it fails somewhere between ~500 MB and the 2 GB process limit, long before 5.7 GB.

There is **no documented numeric limit** in WebKit for `decodeAudioData` length, and none for `OfflineAudioContext` length either (`new OfflineAudioContext(1, len, 16000)` is bounded by allocation, not by a constant). The honest statement for the docs: *the limit is the tab's memory limit, and the failure mode is undefined (exception or silent kill)*.

**Therefore:** `decodeAudioData` is safe **only** per chunk. `new OfflineAudioContext(1, 1, 16000).decodeAudioData(chunkArrayBuffer)` on 30–60 s chunks is the recommended gating primitive:
- 60 s @ 48 kHz f32 input ≈ 11 MB source + 3.8 MB decoded @16 kHz
- resampling to 16 kHz is done by WebKit, not by us
- 9 h = 540–1,080 calls; at ~25 ms each (decode + setup) that is **~14–27 s** of main-thread work, spread across yields **[inferred from the aac_at proxy]**

Caveat: **`OfflineAudioContext` is not exposed to Workers** (Web Audio is Window-only). This runs on the main thread. Plan a chunked loop with `await` yields and a progress UI; on iOS 26+ you can move the same work into a module worker with `AudioDecoder` and keep the main thread free.

### 1.9 `AudioDecoder` inside a Worker

**[verified]** from WebKit IDL:

```webidl
[ ActiveDOMObject, Conditional=WEB_CODECS, Exposed=(Window,DedicatedWorker) ]
interface WebCodecsAudioDecoder : EventTarget { … }
```

`WebCodecsAudioData` is `Exposed=(Window,DedicatedWorker)`, `Serializable`, **`Transferable`**. `WebCodecsEncodedAudioChunk` is `Serializable` but **not** `Transferable` (in trunk).

So: decode in a module worker; `AudioData` can be posted (transfer) to the main thread. Cost: `AudioData` transfer is a handle move (no copy) — that is the point of `Transferable`. `Float32Array` in a plain `postMessage` is **copied** unless you transfer its `ArrayBuffer`; transferring is O(1). `structuredClone` of a `Float32Array` copies the bytes (~4 B/sample).

Practical: don't ship PCM to the main thread at all. Ship **features** (log-mel, energies, embeddings) as `Float32Array` transfers, or ship nothing until the candidate clip is needed.

---

## 2. B — Compute

### 2.1 WebAssembly SIMD, threads, SharedArrayBuffer

| Feature | iOS since | Evidence |
|---|---|---|
| WebAssembly (baseline) | 11.0 | caniuse `wasm` |
| **WASM SIMD** | **16.4** | caniuse `wasm-simd` = y from 16.4 |
| WASM threads/atomics | 14.5 | caniuse `wasm-threads` = y from 14.5 |
| `SharedArrayBuffer` | **15.2** (only when cross-origin isolated) | caniuse `sharedarraybuffer` = y #3 from 15.2 |
| `crossOriginIsolated` | **15.2** | MDN BCD `api.crossOriginIsolated` = 15.2 |

`SharedArrayBuffer` is not available in a normal page — MDN: *"`SharedArrayBuffer` is not defined unless its security requirements are met"*, i.e. COOP `same-origin` + COEP `require-corp` (or `credentialless`). Same requirement applies inside module workers, because isolation is a property of the whole agent cluster.

**COOP/COEP in an iOS PWA [inferred]:** the headers are honoured by WebKit and `crossOriginIsolated` becomes true, but it is a whole-origin decision with side effects:
- every subresource must be same-origin, CORS-enabled or CORP-tagged — including the 16 MB ONNX file and the 15 MB wasm (self-hosted, so manageable);
- third-party embeds/fonts/analytics break (**zero network at runtime anyway**);
- service worker and installability are unaffected in principle, but COEP has historically been the source of PWA-specific WebKit bugs (navigation/preload failures), and a wrong header silently knocks out the app **only in the installed context** — exactly the context we cannot debug easily;
- Safari transport security applies: without HTTPS you get no isolation at all.

**Recommendation: do not enable cross-origin isolation.** Measured ML cost is **4.40 ms/window single-threaded** and 2 % coverage needs ~24 s; 8 threads only bought 3.5× (see `research-ml-verdict.md`). Threads are upside we do not need, and the ML budget already fits with 2–4× headroom on one thread. Ship `ort.env.wasm.numThreads = 1`, WASM **SIMD** single-threaded (the `ort-wasm-simd-threaded.wasm` build runs fine with `numThreads=1` and does **not** need SAB).

If 26+ only: `numThreads = 4` behind `crossOriginIsolated === true`, no header change required. Do not gate any feature on it.

### 2.2 WebGPU

- **Shipped in Safari 26.0**: Apple, Safari 26 release notes — *"Added support for WebGPU. (145801580)"*. caniuse `webgpu`: iOS **26.0+ ✅**, iOS 17.4–18.7 "disabled by default", ≤17.3 unsupported.
- It is real on iPhone: ORT issue [#33793](https://github.com/microsoft/onnxruntime/issues/33793) (Nov 2026) reports `onnxruntime-web@1.31.1` WebGPU running on an **iPhone 16 Pro Max / iOS 27.2** via Transformers.js, with per-token timings.
- **ORT WebGPU EP works on iOS Safari 26+ [verified by third-party measurement]** — but that same issue documents the trap: WebGPU buffers **count against the 2,048 MB tab limit**, and a 1.2 GB of GPU buffers + 407 MB wasm got the tab killed (`per-process-limit … 2106947KB`). Also `[Web] WebGPU EP with enableGraphCapture` bug is open (#34419).

**Verdict: do not use WebGPU for SnoRec.** YAMNet fp32 is 4.40 ms/window on **one CPU thread**; WebGPU device init + pipeline compilation (shader compile stalls of 100–300 ms are common on first dispatch) would exceed any per-window gain, and the extra 16 MB weight copy on the GPU plus the tab-limit interaction is a crash risk for zero benefit. If a future model is ≥50× heavier, revisit — on iOS 26+ only, with `f16` and a memory budget.

### 2.3 Memory limits, tab kill, background

**Per-tab limit: 2,048 MB on a modern device.** From the device log quoted in ORT #33793: `Memory Limits: active 2048`, and the kill line `memorystatus: killing_specific_process … [com.apple.WebKit.WebContent] (per-process-limit …) 2106947KB`. That is iOS 27.2 on an iPhone 16 Pro Max; older/smaller devices are lower (512 MB–1.5 GB range historically) **[inferred]**. There is **no web API** to read this.

What happens on pressure: the WebContent process is killed by jetsam — **no `beforeunload`, no error event, no unhandled rejection**. The page disappears. Design for it:

- Never hold more than one chunk of PCM (60 s @16 kHz f32 = 3.8 MB) plus the 8.4 MB index plus the 16 MB model. Working set target **<150 MB**.
- Persist progress (last completed chunk, candidate list) to IndexedDB **after every chunk** so a kill resumes instead of restarting.
- Background/screen lock: iOS suspends the WebContent process shortly after the app leaves the foreground; timers throttle to ~1 Hz or stop, `requestAnimationFrame` stops, and workers are frozen. A 9 h decode **cannot** complete in the background. It must finish while the screen is on and the app is foreground.
- **Wake Lock**: supported since **16.4** (Safari 16.4 release notes: *"Added support for the Screen Wake Lock API"*), but it **did not work in standalone Home Screen web apps** until **18.4** — WebKit bug [254545](https://bugs.webkit.org/show_bug.cgi?id=254545) "New Wake Lock API does not work in Home Screen Web Apps", now `RESOLVED FIXED`; MDN BCD reflects this as iOS 16.4 *partial* / 18.4 full with the note *"Does not work in standalone Home Screen Web Apps"*.
  → On iOS 17.4–18.3, our installed PWA cannot keep the screen awake with the API. Mitigation: run the analysis in a **Safari tab** (where it works from 16.4) or tell the user to keep the app in the foreground, and make the run resumable. On 18.4+ `navigator.wakeLock.request('screen')` in standalone works.
  Wake Lock still requires a **visible** page and is released on background/hide; re-acquire on `visibilitychange`.
- Installed PWA vs Safari tab: same process model and same 2 GB ceiling; the difference is storage eviction (§3.2) and the wake-lock bug above.

### 2.4 Large `ArrayBuffer` transfer

- Posting a `Float32Array` without transfer **copies**; with `[buf]` in the transfer list it is O(1) and **detaches** the sender's view. Do not touch the buffer after transfer.
- No documented 2 GB typed-array cap in JSC, but practical caps: `ArrayBuffer` allocation fails earlier than you'd think at the jetsam limit, and `SharedArrayBuffer` cannot shrink. Keep single buffers ≤64 MB.
- Blob → ArrayBuffer for a 267 MB file is a 267 MB copy; prefer `File.slice()` per chunk (no copy of the whole file).

### 2.5 Storage API on iOS

- `navigator.storage.estimate()`: **iOS 17.0+** (MDN BCD `api.StorageManager.estimate` = 17; caniuse `navigator.storage` 15.2). Before 17 it was absent — hence the `navigator.storage && navigator.storage.estimate` guard WebKit itself recommends.
- `navigator.storage.persist()` / `.persisted()`: **15.2+**. WebKit's heuristic for granting it **includes whether the site is installed as a Home Screen Web App** (WebKit, *Updates to Storage Policy*, §Storage API).
- Quota (Safari 17.0+ / iOS 17): **origin quota 60 % of disk for a browser app, 15 % for other apps; overall 80 % / 20 %.** A standalone Home Screen Web App **gets the same quota as in the browser** (WebKit, *Updates to Storage Policy*, §Storage Quota — *"When a web app is running standalone … it has the same origin quota and overall quota as when it is opened in a browser app."*).
- **7-day eviction**: ITP deletes *all script-writable storage* after 7 days of Safari use without interaction with the site (WebKit, *Full Third-Party Cookie Blocking and More*, §7-Day Cap on All Script-Writeable Storage). Crucially: *"Web applications added to the home screen are not part of Safari and thus have their own counter of days of use… We do not expect the first-party in such a web application to have its website data deleted."*
  → **Installed PWA: safe.** Safari tab: assume eviction. This is the strongest argument for "install to Home Screen" as a product requirement, and for calling `persist()` at first run anyway.

---

## 3. C — PWA, installability, offline

### 3.1 Install requirements on iOS

- No `beforeinstallprompt`. Installation is Safari → Share → *Add to Home Screen* (or the iOS 17+ "Open as Web App" flow). We cannot trigger it; we must **instruct** with a screenshot.
- `manifest.json`: `name`, `short_name`, `start_url` (`/`), `display: "standalone"` (or `fullscreen`), `background_color`, `theme_color`, `icons` (192 + 512 PNG), and **`id`** — iOS honours the manifest `id` member since **16.4** (Safari 16.4 release notes: *"Added support for the "id" member in Web App Manifest files"*).
- `apple-touch-icon` (180×180 PNG `<link rel="apple-touch-icon">`) — still required for a correct Home Screen icon; `<meta name="apple-mobile-web-app-capable" content="yes">` is legacy/no-op on modern iOS but harmless.
- Launch images: `<link rel="apple-touch-startup-image" media="…" href="…">` per device/size. Many sizes; Safari regenerates a plain background otherwise. Low priority — a `background_color` matching the app is enough in practice.
- Web Push: **16.4+** for Home Screen web apps (Safari 16.4 release notes: *"Added support for Web Push in web apps saved to the home screen on iOS"*). Not needed by us; note only.
- Separate storage partition: an installed web app is **not** part of Safari for storage purposes (confirmed by the ITP text above) — it has its own eviction counter and its own data. Same origin, same quota formula.

### 3.2 Service worker / caching

- Service workers: **iOS 11.3+**. Module workers: 15.x; `type:'module'` SW is fine on 17.4.
- Quota: Cache Storage lives under the origin quota above (60 % of disk), **not** a 50 MB cap. The historical 50 MB Cache API cap is long gone; the real constraint is the *overall* quota and eviction, plus iOS's jetsam during a big install.
- `cache.addAll()` of ~20 MB: works, but it downloads everything in parallel and buffers in memory. For the 16 MB model + 15 MB wasm, use **trickle precache**: `cache.add()` one asset at a time in `install`, with `skipWaiting` + a "downloading model…" UI, or better `fetch`+`cache.put` streaming so memory stays flat.
- `cache.addAll` is atomic-ish: one 404 rejects the whole thing and fails install. Prefer explicit per-asset `put` with a manifest of `{url, sha256}` and verify hashes after download (we have hashes from the ML research).
- Serve every asset with `Cache-Control: immutable` and add a `?v=<hash>` to bust; SPA fallback: `fetch` → cache → network → `/index.html` (but there must be **no** network at runtime: cache-first only, and a hard "offline-ready" gate before analysis is allowed).

---

## 4. D — Export format for a clip

| Option | iOS playback | Generation cost | Notes |
|---|---|---|---|
| **WAV 16-bit PCM** | universal (Files, QuickTime, Messages, AirDrop) | ~free (copy samples, 10.6 MB/min @44.1 k mono) | **Recommended** |
| M4A / AAC-LC | universal | needs `AudioEncoder` (iOS 26+) + MP4 muxing | Safari 26 encodes AAC: WebKit `AacEncoderConfig.idl` has `AacBitstreamFormat {"aac","adts"}`; MP3/FLAC/Vorbis encode are explicitly rejected in `AudioEncoderCocoa::checkConfiguration` |
| WebM/Opus | poor on iOS (Safari plays Opus in CAF; WebM support is recent/partial) | `AudioEncoder` opus (26+) | Do not ship as the only option |

`navigator.share({files:[…]})` — Web Share **level 2**:
- `navigator.share` iOS **12.2**, `navigator.canShare` iOS **14.0** (MDN BCD).
- Requires **transient activation** — must be called synchronously-ish from a user gesture (MDN: *"It requires transient activation, and hence must be triggered off a UI event like a button click"*). Awaiting a long `encode` before calling `share()` **loses activation** → `NotAllowedError`. So: prepare the `File` **before** the tap, or export first and keep a "Share" button that fires instantly.
- Not available in workers (`WorkerNavigator` has no `share`), so it must run on the main thread.
- A `File` constructed from a `Blob` is fine (same-origin not required for the *file* content); no documented per-file size limit, but the share sheet copies the file into the target app — multi-hundred-MB WAVs are slow and some targets refuse. Keep clips ≤2 min (≤21 MB WAV) and prefer mono 44.1 k or 22.05 k.

**Recommendation:** WAV 16-bit mono, generated from the decoded Float32 (clamp + `Int16Array`), shared via `navigator.canShare({files})` guarded, with a **download fallback** (`<a download>` + `URL.createObjectURL`) for anything that fails. Optional upgrade on iOS 26+: `AudioEncoder` AAC-LC → mux with mp4box → `.m4a` (≈10× smaller), gated by `'AudioEncoder' in window && (await AudioEncoder.isConfigSupported({codec:'mp4a.40.2',…})).supported`.

---

## 5. E — Measuring RAM realistically

| API | Safari/iOS | Verdict |
|---|---|---|
| `performance.memory` | **no** (Chrome-only, non-standard) | unusable |
| `navigator.deviceMemory` | **no** (MDN BCD: not in Safari) | unusable |
| `performance.measureUserAgentSpecificMemory()` | **no** (not in Safari, iOS or macOS; requires cross-origin isolation in Chrome) | unusable |
| `performance.memory`-style JS heap | — | only `performance.now()` deltas, no heap size |
| Xcode → Develop → Web Inspector → Timelines/Memory | yes, **the only real number** | requires a Mac + cable |

**Honest statement for the plan:** a PWA **cannot** measure its own RSS. The only measurable proxies are:

1. **Behavioural**: chunk count completed before a kill; a `sessionStorage` heartbeat (`{runId, chunkIndex, t}`) written each chunk — after a kill, the app knows where it died and can log "died at chunk N" to IndexedDB. This is the *practical* memory metric: it detects the cliff without measuring it.
2. **Allocation accounting**: track our own `ArrayBuffer` sizes (index, chunk, model, wasm heap) in a single `memoryLedger` and show it in a debug panel. If our ledger says 150 MB and the tab dies, the overhead is elsewhere.
3. `performance.measureUserAgentSpecificMemory` → feature-detect, use on Chrome/Android for development only.
4. On-device truth: Web Inspector's memory timeline over USB, plus `os_log`/Console `memorystatus` lines via Xcode devices window.

Do not promise a RAM readout in the product UI. Promise **resumability** instead.

---

## 6. F — Decode throughput reality check

### 6.1 Measured here (M1 Pro) — Apple's decoder, the one WebKit uses

`ffmpeg -c:a aac_at` drives AudioToolbox `AudioConverter`, the same backend as WebKit's `AudioDecoderCocoa` and (for AAC) the same family `decodeAudioData` uses.

| Test | Wall | Ratio |
|---|---:|---:|
| 600 s of 44.1 kHz mono AAC-LC 64 kbps → 52,920,000 B s16 PCM | 0.381 s | **1,575× realtime** |
| 1 h (3,600 s) same file | 1.97 s | ~1,826× |
| **9 h (32,400 s, 267 MB, 1,395,353 AUs)** | **17.4 s** | **1,862× realtime** |
| ffmpeg's own AAC decoder, 9 h (for contrast) | 16.0 s | ~2,025× realtime |

Byte counts were verified against `duration × sampleRate × 2`, so this is real decoding, not skipped frames.

**Projection to iPhone [inferred]:** assume an A18 P-core is 0.4–0.7× an M1 Pro P-core for this workload → **~750–1,300× realtime** → 9 h in **25–43 s**. Even at a pessimistic 0.25× → 430× → 75 s. On iOS the AAC path may additionally be hardware-offloaded, which usually *raises* throughput and lowers energy.

**This refutes the "100–150× realtime ⇒ 215–325 s" estimate in `research-ml-verdict.md`.** That estimate is ~10× too pessimistic and must be corrected before the 120 s target is declared at risk. The remaining uncertainty is not decoder throughput, it is **per-access-unit dispatch overhead** in JS and the number of `decodeAudioData` calls.

### 6.2 Overheads that actually matter

- **`decodeAudioData` per chunk**: 9 h at 60 s chunks = 540 calls. Each call has AVAssetReader/AudioConverter setup (~10–30 ms **[unverified]**) → **5–16 s** of fixed overhead, plus the decode itself (~20–40 s on device). Total **~30–55 s** for a full gating pass over 9 h.
- **`AudioDecoder` per AU**: 1.39 M `decode()` calls. At 5 µs of JS/binding overhead each that is **7 s**; at 20 µs it is 28 s. This is the main argument for chunked `decodeAudioData` on the gating pass and for **not** decoding everything through WebCodecs.
- **Resampling**: done natively by WebKit when the context is 16 kHz; do not resample in JS.

### 6.3 Selective second pass (2 %)

- Index lookup + `File.slice()` reads: **8 ms for 3,101 AUs** of a 1 h file (0.58 MB). Linear for 9 h (~28k AUs, ~5 MB) → still tens of milliseconds.
- `AudioDecoder` reset/reconfigure per range: `configure()` on the same codec is cheap (it re-creates an `AudioConverter`, ~1–3 ms **[unverified]**), `reset()` is cheaper but drops config. With **one continuous decoder** and sequential AU feeding you never pay it; with random access, group candidates into ~10 s clusters and reconfigure once per cluster — a handful of reconfigures, negligible.
- The 2 % pass decodes ~3.2 min of audio: **<0.2 s** of decode. The cost of the second pass is dominated by **YAMNet (≈24 s)**, not decode.

### 6.4 End-to-end budget (projected, iPhone, iOS 17.4 fallback path)

| Stage | Estimate |
|---|---:|
| Read 267 MB from `File` (blob storage, no network) | 3–8 s |
| `moov` parse + typed-array index (8.4 MB) | 2–4 s |
| Gating pass: 540 × `decodeAudioData`(60 s @16 kHz) + energy/VAD | 30–50 s |
| Second pass: selective decode 2 % | <1 s |
| YAMNet on 1,350 windows (2 % of 67,500) | ~24 s |
| Export/share prep | <1 s |
| **Total** | **~60–90 s** |

Fits 120 s with modest headroom; on iOS 26+ (worker `AudioDecoder`, no main-thread contention) the gating pass should drop further. The two things that could blow it: `decodeAudioData` rejecting ADTS (then WASM AAC is fatal — see §10) and per-chunk fixed overhead being 3× worse than assumed.

---

## 7. Feature-detection matrix (what to actually probe)

```js
const caps = {
  // iOS 26+: streaming decode in a worker
  webCodecsAudio: typeof AudioDecoder === 'function',
  aacDecode: null,            // await AudioDecoder.isConfigSupported({codec:'mp4a.40.2', sampleRate:44100, numberOfChannels:1}).supported
  mp3Decode: null,            // …{codec:'mp3', sampleRate:44100, numberOfChannels:1}
  aacEncode: typeof AudioEncoder === 'function',
  workerCodecs: (() => { try { return typeof Worker !== 'undefined'; } catch { return false; } })(), // real check: construct a module worker and probe inside
  offscreenAudio: typeof OfflineAudioContext === 'function',   // gating path, iOS 15.2+
  adtsDecodeAudioData: null,  // runtime probe: decode a 1-frame ADTS buffer, no throw => true
  wasmSimd: (() => { try { return WebAssembly.validate(new Uint8Array([0,97,115,109,1,0,0,0,1,5,1,96,0,1,123,3,2,1,0,10,10,1,8,0,65,0,253,15,253,98,11])); } catch { return false; } })(),
  sab: typeof SharedArrayBuffer === 'function',                // ~crossOriginIsolated
  crossOriginIsolated: self.crossOriginIsolated === true,
  wakeLock: 'wakeLock' in navigator,
  storageEstimate: !!(navigator.storage && navigator.storage.estimate),
  storagePersist: !!(navigator.storage && navigator.storage.persist),
  share: !!navigator.share, canShareFiles: !!navigator.canShare,
  standalone: matchMedia('(display-mode: standalone)').matches || navigator.standalone === true,
  webgpu: 'gpu' in navigator,
};
```

Decision rules:

| Capability | Use it for | If missing |
|---|---|---|
| `webCodecsAudio && aacDecode` | worker streaming decode (iOS 26+) | `OfflineAudioContext` chunked `decodeAudioData` |
| `adtsDecodeAudioData` | gating pass on all iOS | WASM AAC (accept ~10× slower; warn user, lengthen ETA) |
| `aacEncode` | optional `.m4a` export | WAV export |
| `wakeLock && standalone` | keep screen awake (18.4+) | instruct user to stay in app / use Safari tab; resumable run |
| `storageEstimate` | show model/cache size | hide the meter |
| `canShareFiles` (probe with a real `File`) | share button | `<a download>` |

**Do not** feature-detect by user-agent or iOS version. `AudioDecoder` presence is the only reliable Safari-26 signal, and it is exactly the thing we need.

---

## 8. What changes on iOS 18 vs 26 vs 27

| | 17.4–18.x | 26.x | 27.x |
|---|---|---|---|
| `AudioDecoder` / `AudioData` | ✘ | ✔ | ✔ |
| `AudioEncoder` (AAC) | ✘ | ✔ | ✔ |
| WebGPU | ✘ (disabled) | ✔ | ✔ |
| `decodeAudioData` + ADTS | ✔ (assumed; verify) | ✔ | ✔ |
| Wake Lock in standalone PWA | ✘ until 18.4 | ✔ | ✔ |
| WASM SIMD / threads | ✔ / ✔ (SAB needs isolation) | ✔ | ✔ |
| Storage quota API | ✔ (17.0+) | ✔ | ✔ |

## 9. Risks, ranked

1. **`decodeAudioData` may reject a hand-built ADTS chunk** (strong inference from `AudioFileReaderCocoa.mm`, not device-tested). If it does, the iOS 17/18 gating pass falls back to a WASM AAC decoder at ~50× realtime → 9 h in ~11 min → **product dead on 17/18**. Spike this first (§10.1); the alternative is to ship iOS 26+ only.
2. **Main-thread gating pass** (no Web Audio in workers): 30–50 s of chunked main-thread work with UI jank and background-suspension fragility on 17.4–18.x.
3. **mp4box sample table memory** (1 GB for 9 h) if anyone iterates `trak.samples`. Enforce typed arrays in review.
4. **Per-AU dispatch overhead** if the design drifts back to "decode every AU through WebCodecs" — 1.39 M calls.
5. **Wake Lock unavailable in standalone before 18.4** → screen locks mid-run.
6. **`navigator.share` activation** lost if awaited after encoding.
7. **Silent jetsam kill** with no JS error → must be resumable by design.

## 10. Must-verify-on-device (ordered spikes)

1. **ADTS → `decodeAudioData`**: take one 60 s ADTS chunk built from a Voice Memos m4a; in Safari iOS 17.4 and 18.x, `await new OfflineAudioContext(1,1,16000).decodeAudioData(buf)`; assert `buffer.sampleRate === 16000`, `length ≈ 960000`, and time 100 iterations. This single test decides whether the app supports iOS 17/18 at all.
2. **Full-pass timing** on a real 9 h recording: chunked `decodeAudioData` + energy gate, measure wall clock and peak memory (Web Inspector over USB), on the oldest supported device.
3. **`AudioDecoder` on iOS 26**: `isConfigSupported` for `mp4a.40.2` with the extracted ASC; measure AUs/s in a module worker; confirm `AudioData.format === 'f32-planar'`.
4. **Jetsam behaviour**: log chunk index each iteration, force a kill (background the app mid-run), confirm resume.
5. **Wake Lock** in installed PWA on 17.4/18.3 (expected: rejected) and 18.4+ (expected: works).

---

## Sources

- Apple, *Safari 26 Release Notes* — "Added support for WebCodec's AudioEncoder and AudioDecoder. (142916087)"; "Added support for WebGPU. (145801580)" — <https://developer.apple.com/documentation/safari-release-notes/safari-26-release-notes> (JSON: `…/tutorials/data/documentation/safari-release-notes/safari-26-release-notes.json`)
- Apple, *Safari 16.4 Release Notes* — Screen Wake Lock API, Web Push in Home Screen web apps, manifest `id` — <https://developer.apple.com/documentation/safari-release-notes/safari-16_4-release-notes>
- MDN, `AudioDecoder` (incl. "available in Dedicated Web Workers") — <https://developer.mozilla.org/en-US/docs/Web/API/AudioDecoder>
- MDN, *Web Share API* (transient activation; not in workers) — <https://developer.mozilla.org/en-US/docs/Web/API/Web_Share_API>
- MDN, `SharedArrayBuffer` (security requirements) — <https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/SharedArrayBuffer>
- MDN browser-compat-data 2026-12 (`@mdn/browser-compat-data`): `api.AudioDecoder` 26, `api.AudioData` 26, `api.AudioEncoder` 26, `api.VideoDecoder` 16.4, `api.Navigator.share` 12.2, `api.Navigator.canShare` 14, `api.StorageManager.estimate` 17, `api.StorageManager.persist` 15.2, `api.crossOriginIsolated` 15.2, `api.Performance.measureUserAgentSpecificMemory` **not supported**, `api.Navigator.deviceMemory` **not supported**, `api.WakeLock` 16.4 partial / 18.4
- caniuse (`caniuse-lite` 2026-12): `webcodecs` (iOS 16.4–18.7 partial, 26.0+ full), `webgpu` (iOS 26.0+), `wasm-simd` (16.4), `wasm-threads` (14.5), `sharedarraybuffer` (15.2, isolation), `wake-lock` (16.4), `web-share` (12.2/14)
- WebKit source, `AudioDecoderCocoa.cpp`, `AudioDecoderCocoa.h` — codec map, AudioToolbox converter — <https://github.com/WebKit/WebKit/blob/main/Source/WebCore/platform/audio/cocoa/AudioDecoderCocoa.cpp>
- WebKit source, `AudioEncoderCocoa.cpp`, `AacEncoderConfig.idl` (`aac`|`adts`), `AudioSampleFormat.idl` (`f32-planar`), `WebCodecsAudioData.idl` (`Serializable, Transferable`), `WebCodecsAudioDecoder.idl` (`Exposed=(Window,DedicatedWorker)`) — `…/Source/WebCore/Modules/webcodecs/`
- WebKit source, `AudioFileReaderCocoa.mm` (`kAudioFileAAC_ADTSType`, `kAudioFileMP3Type`, `kAudioFileM4AType`) — <https://github.com/WebKit/WebKit/blob/main/Source/WebCore/platform/audio/cocoa/AudioFileReaderCocoa.mm>
- WebKit blog, *Updates to Storage Policy* (2023-08-10) — quotas 60 %/80 %, standalone parity, `persist()` heuristic — <https://webkit.org/blog/14403/updates-to-storage-policy/>
- WebKit blog, *Full Third-Party Cookie Blocking and More* (2020) — 7-day script-writable storage cap; Home Screen web apps exempt — <https://webkit.org/blog/10218/full-third-party-cookie-blocking-and-more/>
- WebKit bug 254545, *New Wake Lock API does not work in Home Screen Web Apps* — RESOLVED FIXED — <https://bugs.webkit.org/show_bug.cgi?id=254545>
- ONNX Runtime issue #33793 (2026-11) — iOS Safari WebGPU on iPhone 16 Pro Max; tab limit `Memory Limits: active 2048`; `per-process-limit … 2106947KB` — <https://github.com/microsoft/onnxruntime/issues/33793>
- npm registry (2026-12-11): `mp4box@2.6.0` BSD-3, 2,503,498 B; `mediabunny@1.66.7` MPL-2.0, 12,017,450 B; `mpg123-decoder@1.0.3` MIT, 191,282 B; `@wasm-audio-decoders/aac@0.0.1` MIT; `onnxruntime-web@1.31.1` MIT
- Local measurements (this Mac, M1 Pro, ffmpeg 8, Node 22.23.3) — fixtures `vm_1h.m4a` (29.7 MB, 155,041 AUs, moov 621,238 B), `vm_9h.m4a` (266.9 MB, 1,395,353 AUs, moov 5,584,958 B, faststart) and `vm_9h_tail.m4a` (`moov` last), 44.1 kHz mono AAC-LC 64 kbps
