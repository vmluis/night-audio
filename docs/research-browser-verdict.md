# Verdict — decoding, worker & storage architecture

**Date:** 2026-12-11 · Detailed evidence: [`research-browser-ios.md`](./research-browser-ios.md)

---

## 1. Decoding architecture

**Chunked, index-driven, two-pass. No WASM audio decoder on the critical path.**

```
File (Blob, never fully in memory)
  │
  ├─ 1. PROBE  ── top-level box scan (64 KB) → locate moov
  │               faststart: slice ftyp+moov (9 h ⇒ moov = 5.58 MB)
  │               moov-at-end: scan last 24 MB for moov FourCC, slice that box
  │
  ├─ 2. INDEX  ── mp4box createFile(false) parses ONLY the moov,
  │               extraction OFF → compress to Uint32Array(offset)
  │               + Uint16Array(size) + constant cts.  8.4 MB for 1.39 M AUs.
  │               ⚠ drop trak.samples immediately (459 B/sample ⇒ 1.0 GB RSS)
  │
  ├─ 3. GATE   ── 60 s chunks, AAC AUs → ADTS headers → 
  │               new OfflineAudioContext(1,1,16000).decodeAudioData(chunk)
  │               → 16 kHz mono Float32 (3.8 MB/chunk), energy/VAD/zcr only,
  │               discard PCM, yield to the event loop, persist progress.
  │               540 chunks for 9 h ⇒ ~30–50 s on device.
  │
  └─ 4. PASS2  ── candidates → AU offsets → File.slice() direct reads
                  (8 ms per 3,101 AUs) → decode → YAMNet.
```

Decisions inside this:

| | choice | why |
|---|---|---|
| Transport | `File.slice()` per range | 9 h = 267 MB; never `arrayBuffer()` the file |
| Demux | `mp4box@2.6.0` (BSD-3) for structural parse, **typed-array index** | only demuxer with a permissive licence + maintenance; streaming extraction loses AUs on trailing `moov` |
| Gate decode | **`decodeAudioData` on ADTS chunks** (all iOS ≥15.2) | system AAC decoder, ~1,600× realtime measured on the same AudioToolbox path; resamples to 16 kHz for free |
| Fast decode (iOS 26+) | `AudioDecoder` in a **module worker**, `mp4a.40.2` + ASC description | keeps main thread free; same system decoder |
| Selective pass | direct byte-range reads, one `AudioDecoder` per ~10 s cluster | 2 % decode = <0.2 s |
| MP3 | `decodeAudioData` on MP3 chunks (WebKit supports `kAudioFileMP3Type`) | `mpg123-decoder` stays as fallback only |
| WAV | RIFF header parse + slice per chunk | trivial, no whole-file memory |
| Never | `decodeAudioData(whole 9 h file)` | 5.72 GB f32 PCM → `EncodingError` or silent jetsam |
| Never | WASM AAC/MP3 on the full pass | 30–80× realtime ⇒ ~10 min for 9 h |

**Correction to `research-ml-verdict.md`:** its "100–150× realtime ⇒ 215–325 s" decode estimate is ~10× too pessimistic. Measured: 9 h AAC-LC decoded in **17.4 s** (1,862× realtime) with Apple's decoder on an M1 Pro, PCM byte-count verified. Projected iPhone: **25–43 s** for a full decode. Decode is not the binding constraint; **per-call overhead and the gate's ML cost are**.

## 2. Module worker / COOP-COEP

- **Worker: yes, on iOS 26+** — `AudioDecoder` is `Exposed=(Window,DedicatedWorker)`; `AudioData` is `Transferable`. Post features/embeddings, not PCM.
- **Worker: not possible for the gate on 17.4–18.x** — Web Audio (`OfflineAudioContext`) is Window-only. Gate runs chunked on the main thread with `await` yields.
- **COOP/COEP: NO.** We do not need `SharedArrayBuffer`: ML is 4.40 ms/window on **one** wasm thread, 2 % coverage ≈ 24 s, already inside budget; 8 threads only bought 3.5×. Enable isolation only as an optional speed-up when `crossOriginIsolated` is already true (never set the headers to get it). Benefits forgone: thread scaling on the ML pass. Costs avoided: CORP/CORS on every asset, broken third-party embeds, header-only-in-installed-context failure modes we cannot debug.
- `ort.env.wasm.numThreads = 1`, SIMD build, `wasmPaths` local, `proxy = true`.

## 3. WebGPU

**No.** Shipped in Safari 26.0 and it does work on iPhone (ORT WebGPU measured on iPhone 16 Pro Max, iOS 27.2), but: YAMNet is 4.40 ms/window on one CPU thread, so device init + first-dispatch shader compilation costs more than the model saves; and WebGPU buffers count against the **2,048 MB per-tab jetsam limit** (a documented ORT case: 1,219 MB GPU + 407 MB wasm → immediate kill). Revisit only if a model becomes ≥50× heavier, iOS 26+ only.

## 4. Memory & background

- Hard ceiling **2,048 MB per tab** on a modern iPhone (`Memory Limits: active 2048`, jetsam `per-process-limit`), lower on older devices; **no API to read it**.
- Target working set **<150 MB**: 8.4 MB index + 3.8 MB chunk + 16 MB model. Forbidden: 9 h PCM (5.72 GB), whole-file `arrayBuffer`, `trak.samples`.
- Kill is **silent** (no error, no `beforeunload`). Therefore: persist `{runId, chunkIndex, candidates}` to IndexedDB **every chunk**; on start, offer resume.
- Background = suspended: timers throttle, workers freeze. The run must be foreground. `navigator.wakeLock` works from **16.4 in a Safari tab**, but **not in standalone Home Screen apps until 18.4** (WebKit bug 254545, fixed). Re-acquire on `visibilitychange`; always show "keep this screen open".
- RAM measurement: **not measurable in a PWA** (no `performance.memory`, no `deviceMemory`, no `measureUserAgentSpecificMemory`). Use the chunk heartbeat as the proxy; real numbers only via Xcode Web Inspector over USB.

## 5. Storage strategy

| Layer | Content | Policy |
|---|---|---|
| Cache Storage | app shell + wasm + model (32 MB) | **trickle** `cache.put` one asset at a time with sha256 verify; never `cache.addAll` for the big assets (one 404 kills install) |
| IndexedDB | run progress, candidate list, embeddings | write per chunk; `navigator.storage.persist()` at first run |
| Never | audio blobs | 267 MB × N would eat the quota and the tab |

Quota (Safari 17+): origin **60 % of disk** for a browser app / 15 % for other apps, overall 80 %/20 %; **installed PWA gets the same quota as the browser**. ITP deletes script-writable storage after 7 days of no interaction **in Safari** — an installed Home Screen web app is *not* Safari and keeps its own counter, so **installing is a data-durability requirement, not a nicety**. `persist()` is granted on a heuristic that includes being installed.

## 6. Share strategy

- Export **WAV 16-bit mono** (clamp Float32 → `Int16Array` → `File`). Universal on iOS, no encoder, no muxer. Clips ≤2 min (≤21 MB) keep the share sheet fast.
- Build the `File` **before** the tap: `navigator.share({files})` requires transient activation, so awaiting an encode first throws `NotAllowedError`. Guard with `navigator.canShare?.({files:[f]})`.
- Optional on iOS 26+: `AudioEncoder` `mp4a.40.2` (`AacBitstreamFormat 'aac'|'adts'`) → mp4box mux → `.m4a` (~10× smaller). Never the only option.
- Fallback: `<a download>` + `URL.createObjectURL`. Not available in workers — main thread only.

## 7. Feature-detection matrix to ship

| Probe | Meaning | Fallback |
|---|---|---|
| `typeof AudioDecoder === 'function'` | iOS 26+ (nothing else implies it) | chunked `decodeAudioData` gate |
| `AudioDecoder.isConfigSupported({codec:'mp4a.40.2', sampleRate, numberOfChannels})` | AAC-LC decode (also `mp3`) — both fields are **mandatory** in WebKit | WASM decode (slow, warn) |
| worker probe: `new Worker(…,{type:'module'})` + `AudioDecoder` inside | worker streaming decode | main-thread gate |
| `OfflineAudioContext` + 1-frame **ADTS** decode round-trip | the gate primitive actually works | WASM AAC (accept ~10 min) |
| `typeof AudioEncoder === 'function'` + `isConfigSupported('mp4a.40.2')` | `.m4a` export | WAV only |
| `WebAssembly.validate(simd bytes)` | ORT SIMD build | scalar build |
| `self.crossOriginIsolated === true` | optional `numThreads = 4` | `numThreads = 1` |
| `'wakeLock' in navigator` **and** `display-mode: standalone` | keep screen on (18.4+) | "keep screen open" banner |
| `navigator.storage?.estimate` / `.persist` | quota meter / durability | hide, call nothing |
| `navigator.canShare?.({files:[f]})` with a real `File` | share sheet | `<a download>` |
| `'gpu' in navigator` | informational only | — |

Never branch on user-agent or iOS version.

## 8. Biggest risk to the 120 s target

**Not decode throughput — `decodeAudioData` accepting hand-built ADTS on iOS 17/18, and per-call overhead.**

1. If `decodeAudioData` **rejects** our ADTS chunks, the 17.4–18.x gate falls back to a WASM AAC decoder at ~50× realtime ⇒ 9 h in ~11 min ⇒ **SnoRec is iOS 26+ only**. Spike this on a real iPhone 17.4/18.x **before** any other work (one 60 s chunk, assert `sampleRate === 16000`).
2. If 540 `decodeAudioData` calls cost 60 ms each instead of 25 ms, the gate alone is 32 s and the budget gets tight (~95–105 s total). Mitigate by 120 s chunks (270 calls) and by moving the gate to a worker `AudioDecoder` on 26+.
3. Everything else has ≥2× headroom: demux 2.6 s, index <1 s of real work, second-pass decode <1 s, YAMNet ~24 s at 2 % coverage.
