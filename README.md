# Night Audio

A phone records eight or ten hours of a bedroom while its owner sleeps. The
interesting part — a cough, talking, a noise outside — is a few minutes of it.
Night Audio is an installable PWA that scans the whole recording on the device
and lists only those moments, with a timestamp, a category and a clip you can
play and share.

**Nine hours of M4A analysed in about 17 s on an M1 Pro, with zero network
requests and no upload.** Nothing leaves the phone: no account, no backend, no
analytics, no cloud inference.

[Live demo](https://vmluis.github.io/night-audio/) — pick **Analyse a one-minute
sample** if you have no recording at hand. [Scripted demo](https://vmluis.github.io/night-audio/?demo=1)
· [Benchmarks](docs/benchmarks.md) · [Tests](https://github.com/vmluis/night-audio/actions/workflows/ci.yml)

<p align="center">
  <img src="docs/screenshots/e2e-home.png" alt="Home screen" width="330">
  <img src="docs/screenshots/e2e-results.png" alt="Detected moments" width="330">
  <img src="docs/screenshots/e2e-player.png" alt="Clip player" width="330">
</p>

## What it does

- Takes M4A/AAC (Voice Memos), WAV and MP3, up to about 10 hours.
- Decodes and scans the recording with an adaptive energy gate that discards
  97–99.5 % of it, then classifies only the surviving candidates with a small
  AudioSet model (YAMNet) plus cheap acoustic features.
- Lists the moments in order — `possible_night_talk`, `abnormal_snoring`,
  `loud_noise`, `cough`, `other` — each with timestamp, duration and confidence.
- Extracts a clip on demand with ±2 s padding and exports it as WAV through the
  iOS share sheet.
- Works offline after a one-time 31 MB asset download, and can be installed to
  the home screen.

Deliberate limits: no diagnosis, no transcription, no cloud, no login.

## How it works

```
File (never loaded whole)
  │
  ├─ M4A: ISO-BMFF index (typed arrays) ──► WebCodecs AudioDecoder
  ├─ WAV: direct 20 ms windows
  └─ MP3: mpg123 wasm + frame index
  │
  ▼
Pass 1  decode → per-frame RMS and peak only (PCM released)
  ▼
Adaptive gate: 5-minute noise floor → enter/exit thresholds → hysteresis
  │  ~99 % of the audio is discarded here
  ▼
Clicks and glitches removed, gaps under 700 ms merged, ±5 s of context
  ▼
Pass 2  decode only the candidate byte ranges
  ▼
6 loudest 0.96 s windows → YAMNet (ONNX, wasm) → 521 scores
  ▼
Noisy-OR per category + acoustic features (periodicity, harmonicity, crest,
zero-crossing rate, spectral centroid) → label, confidence, ranking
```

The energy gate is what makes a 9-hour file possible on a phone: the expensive
model only sees a few hundred seconds of audio. The full reasoning, including
the alternatives that were rejected, is in
[`docs/architecture-decision.md`](docs/architecture-decision.md).

## Running it

Requires Node 22.

```sh
npm install
npm run fetch:models      # 16.1 MB YAMNet + 14.8 MB ONNX Runtime wasm, sha256 verified
npm run dev               # http://127.0.0.1:5173
```

The service worker only exists in the production build:

```sh
npm run build
npm run preview           # http://127.0.0.1:4173
```

First visit: wait for **Offline ready**, install from the share menu, then the
app opens and works in airplane mode.

## Measured performance

Analysing synthetic recordings with known event positions, in headless Chrome
through the real WebCodecs decode path:

| | 1 h | 3 h | 6 h | 9 h |
|---|---:|---:|---:|---:|
| Decode and energy scan | 1.9 s | 5.3 s | 10.3 s | **15.5 s** |
| Gating | 0.00 s | 0.01 s | 0.01 s | 0.02 s |
| Model | 0.6 s | 0.5 s | 0.9 s | 1.2 s |
| **Total** | **2.5 s** | **5.7 s** | **11.2 s** | **16.8 s** |
| Audio discarded | 97.6 % | 99.3 % | 99.4 % | 99.5 % |

The target was 120 s for nine hours. An iPhone is expected to be 2–4× slower,
which is a projection, not a measurement. Method, caveats and peak memory are in
[`docs/benchmarks.md`](docs/benchmarks.md); the raw runs are in
[`bench-results/`](bench-results).

## Tests and benchmarks

```sh
npm test                                  # 82 unit and integration tests
npm run typecheck
npm run build && npm run test:pwa -- test-audio/synthetic-1h.m4a
```

`test:pwa` is the offline acceptance test: prepare the app, analyse a real M4A,
generate a clip, reload with the network disabled, analyse again and assert zero
cross-origin requests. It is described in
[`docs/pwa-test-plan.md`](docs/pwa-test-plan.md).

The recordings used for benchmarking are generated, not recorded:

```sh
npm run generate:audio -- --all            # 1 min … 9 h with ground truth
npm run benchmark -- test-audio/synthetic-9h.wav
npm run benchmark:browser -- test-audio/synthetic-9h.m4a
```

The generator marks where every event is, so the benchmark reports recall,
precision, category agreement and timestamp error instead of just "it ran".

## Privacy

- No audio, timestamps, file names or results leave the device.
- No analytics, telemetry, accounts or remote inference.
- The service worker never caches or proxies a third-party origin.
- The only network activity is the explicit first-visit download of the model
  and runtime; every benchmark asserts zero requests during analysis.

## iOS notes

- iOS 26+ is needed for M4A, because decoding uses WebCodecs `AudioDecoder`.
  On iOS 17–18 WAV and MP3 work and M4A explains why it does not.
- Analysis runs in a Web Worker; iOS suspends workers when the app is
  backgrounded or the screen locks. The work is chunked and cancellable, so
  nothing is corrupted if that happens.
- Sharing uses the Web Share API with a real `File`, so the system sheet offers
  Messages, Mail, Files and AirDrop.

## License

The code is AGPL-3.0, so anyone who distributes it or runs it as a network
service has to publish their changes under the same terms. YAMNet weights are
Apache-2.0, ONNX Runtime is MIT, the mpg123 decoder is LGPL-2.1 and the AudioSet
class names are CC BY-SA 4.0; the notices ship with the app in
`public/models/THIRD-PARTY-NOTICES.md`.
