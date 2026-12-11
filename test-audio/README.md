# SnoRec synthetic audio fixtures

Long overnight recordings with known ground truth, so the analyser can be
validated before real audio exists. Everything here is generated locally,
deterministically and without third-party runtime dependencies.

Each audio file has a sibling `<name>.truth.json` listing the events it
contains. The benchmark scores candidate intervals against that file.

> Audio files (`.wav`, `.m4a`, `.mp3`) are ignored by git; the small
> `.truth.json` files are not. Never commit the 1 GB nine-hour WAV.

## Generate

```bash
# one scenario, explicit output
npm run generate:audio -- --scenario smoke --duration 60 \
  --out test-audio/synthetic-1min.wav

# the standard set: 1 min, 10 min, 1 h, 3 h, 6 h, 9 h
npm run generate:audio -- --all

# lossy output (m4a/mp3 are encoded by the ffmpeg binary, not a JS library)
npm run generate:audio -- --scenario night-9h --format m4a --bitrate 64k

# self-check (add --quick to skip the 9 h streaming pass)
npx tsx scripts/synthetic/selftest.ts
```

Options: `--sample-rate 16000|44100|48000`, `--channels 1|2`,
`--format wav|m4a|mp3`, `--bitrate 64k`, `--seed N`, `--out <path>`.
Without `--out`, files go to `test-audio/synthetic-<scenario>.<format>`.
`--all` always uses 16 kHz mono and the standard names below.

### Standard set (`--all`, 16 kHz mono, 16-bit)

| file | scenario | duration | size | synth time |
| --- | --- | ---: | ---: | ---: |
| `synthetic-1min.wav` | `smoke` | 1 min | 1.92 MB | 0.09 s |
| `synthetic-10min.wav` | `dense-events` | 10 min | 19.20 MB | 0.67 s |
| `synthetic-1h.wav` | `night-1h` | 1 h | 115.20 MB | 4.61 s |
| `synthetic-3h.wav` | `night-3h` | 3 h | 345.60 MB | 12.46 s |
| `synthetic-6h.wav` | `night-6h` | 6 h | 691.20 MB | 24.42 s |
| `synthetic-9h.wav` | `night-9h` | 9 h | 1.04 GB | 36.34 s |

Measured on an M1 Pro / Node 22. The full set takes 79 s on disk, dominated by
writing 2.2 GB of PCM. Streaming synthesis alone does 9 h at ~970x realtime
(33 s) with a peak RSS delta of 8.4 MB.

## Scenarios

| scenario | duration | profile | events | detect | ignore | purpose |
| --- | --- | --- | ---: | ---: | ---: | --- |
| `smoke` | 60 s | quiet-room | 6 | 3 | 3 | hand-placed sanity check |
| `night-1h` | 1 h | mixed | 13 | 8 | 5 | fixed overnight example |
| `night-3h` | 3 h | mixed | 11 | 6 | 5 | scaled night |
| `night-6h` | 6 h | mixed | 21 | 12 | 9 | scaled night |
| `night-9h` | 9 h | mixed | 32 | 18 | 14 | full-night realistic density |
| `dense-events` | 10 min | room-tone | 36 | 30 | 6 | one event every ~20 s |
| `silence-only` | 5 min | digital-silence | 0 | 0 | 0 | must yield zero candidates |
| `constant-noise` | 5 min | noisy-room | 0 | 0 | 0 | stationary HVAC, no events |

`night-1h` contains exactly 2 snores, 2 speech-like bursts, 2 bangs, 1 cough and
1 detectable rustle, plus 3 clicks and 2 sub-100 ms glitches. The long nights
place one detectable event every ~30 minutes (kind cycling through snore,
speech, bang, cough, rustle) and ~one click/glitch every 40 minutes. The 9 h
file has 18 interesting events: within the 5-20 target.

Counts are asserted by the self-test. `getScenario(name, durationSec)` can
regenerate the grid scenarios for another length; for `smoke` and `night-1h`
the fixed events are clipped to the requested duration.

## Ground truth

```json
{
  "format": "snorec-synthetic-truth@1",
  "scenario": "smoke",
  "profile": "quiet-room",
  "seed": 94420993,
  "sampleRate": 16000,
  "channels": 1,
  "durationSec": 60,
  "audioFile": "synthetic-1min.wav",
  "counts": { "total": 6, "detect": 3, "ignore": 3 },
  "events": [
    { "type": "loud_noise", "start": 6, "end": 6.35, "kind": "bang", "expected": "detect" },
    { "type": "other", "start": 14, "end": 14.012, "kind": "click", "expected": "ignore" }
  ]
}
```

* `start` / `end` are seconds from the beginning of the file and describe the
  **audible** event. Bangs render ~20-35 ms of silence *before* `start`.
* `type` is the app's `EventType`; `kind` is the physical family.
* `expected` is the ground truth for the **energy gate**, not for the ML
  classifier: `ignore` events must not become candidates, while `detect`
  events must be seen by the gate (the classifier may still label them
  `other`).
* `levelDb` (optional) overrides the peak in dB above the profile floor;
  `note` is free-form provenance.
* Extra `glitch` kind covers the sub-100 ms dropouts that the duration/crest
  filter must reject. Clicks and glitches are audible on purpose: they test
  that "short and loud" is not enough to become an event.

The truth file is derived from the output basename, so `foo.wav` and `foo.m4a`
share `foo.truth.json`. Give WAV and lossy variants different stems.

## Profiles

| profile | nominal floor | content |
| --- | ---: | --- |
| `digital-silence` | -90 dBFS | TPDF dither only (no tones, no noise) |
| `quiet-room` | -70 dBFS | pink/white bed, very faint 50 Hz hum + 3rd harmonic |
| `room-tone` | -55 dBFS | fan/HVAC hum at 60 Hz + 3rd harmonic, pink bed |
| `noisy-room` | -40 dBFS | louder broadband pink/white plus low rumble |
| `mixed` | -70 dBFS | quiet room plus deterministic HVAC and traffic sections |

Every noise bed has a slow amplitude drift of +/-3 dB (two LFOs with periods of
minutes), so an absolute threshold calibrated once cannot work; an adaptive
noise floor is required. The `mixed` sections add at most ~4 dB and stay below
the 9 dB enter threshold, so they do not masquerade as events.

Event peaks are expressed **relative to the profile floor**, then calibrated at
runtime so the measured RMS matches the nominal floor. Defaults: bang +35 dB
(additionally clamped to the -10..-3 dBFS absolute window a real transient
occupies), cough +30, snore +26, speech-like +32, rustle +38, click +38,
glitch +18. `smoke` overrides its rustle to +2 dB, which keeps it deliberately
below the gate. Measured RMS deltas in the self-test range from ~13 dB (cough)
to ~45 dB (bang); the faint rustle is +0.4 dB.

## Event synthesis

* **bang** — broadband noise through a time-varying low-pass with a decaying
  low-frequency thump, 0.3-0.6 s in generated scenarios (the renderer supports
  0.15 s when a scenario asks for it), exponential decay, 20-35 ms of pre-roll
  silence cut from the bed.
* **cough** — 2-3 band-passed noise bursts with a formant-ish spectrum, a
  continuous breath bed underneath so the region stays above the gate's exit
  threshold, 0.65-1.0 s.
* **snore** — 60-200 Hz harmonic buzz (6 harmonics, 1/h^1.2) with a periodic
  inhalation envelope (0.9-2.5 s), breath noise, 6-12 s bouts separated by
  0.4-0.58 s pauses, repeated over 20-60 s. The pauses are shorter than the
  700 ms merge gap, so a bout merges into one candidate.
* **speech-like** — harmonic glottal saw at 100-220 Hz with vibrato and drift,
  through three moving formant band-passes (F1-F3), with 3-6 Hz syllable AM and
  explicit 0.25-0.55 s pauses. 2-8 s bursts.
* **rustle** — high-passed noise (1.8-3.2 kHz) shaped by 8-20 overlapping
  grains, 1-3 s.
* **click** — 5-20 ms damped 2-4.5 kHz impulse. Loud enough to open the gate,
  too short for `minActiveMs` (and crest-heavy for the crest filter).
* **glitch** — 30-80 ms band-passed burst, above the threshold but rejected by
  the duration filter.
* **silence-gap** — the background is multiplied down to zero (8 ms ramps)
  rather than adding a signal. It must not produce a candidate.

**The `speech-like` events are a speech proxy, not speech.** There are no
words, no phonemes and no recognisable language; it is a glottal pulse train
with moving formants. It is suitable for validating VAD, energy gating and
classifier plumbing, and for checking that speech-shaped audio is routed to the
right label. It must not be used to validate or benchmark speech recognition.

## Determinism

No `Math.random()` anywhere. Background noise, drift phases, HVAC/traffic
placement, event parameters and event samples all come from seeded
mulberry32/xorshift32 streams. Concatenating chunks of any size produces
bit-identical audio, because drift phases and envelopes are functions of the
absolute frame index. The self-test hashes the 16-bit output of two runs with
different chunk sizes and compares them sample by sample.

## Self-test

`scripts/synthetic/selftest.ts` verifies:

1. `seedRng` reproducibility and chunk-size-independent PCM hashes.
2. No clipping (`|x| <= 0.99`) on every scenario.
3. Measured RMS margin between each event and its local background, in dB.
4. The 9 h streaming pass: frame count, 5 s chunks, wall time, peak RSS delta.
5. Ground truth: in range, sorted, non-overlapping, documented counts, plus a
   regenerated 2 h variant of `night-9h`.
6. A simplified energy gate built from `DEFAULT_OPTIONS`: every `detect` event
   must produce an overlapping candidate, `ignore` events must not, and
   `silence-only` / `constant-noise` must produce zero candidates. Current
   results: smoke 3, night-1h 8, dense-events 30; zero ignore hits.

## ffmpeg

WAV needs nothing. `--format m4a` and `--format mp3` require the `ffmpeg`
binary (checked at `ffmpeg` on PATH, `/opt/homebrew/bin/ffmpeg`,
`/usr/local/bin/ffmpeg`). The streaming WAV is piped into ffmpeg's stdin, so no
temporary WAV is created; if ffmpeg is missing the CLI prints an actionable
message and exits non-zero. The 16 kHz mono channel layout is preserved by
default, which keeps the 9 h m4a around 260 MB at 64 kbps.

## Adding scenarios

Scenarios live in `scripts/synthetic/scenarios.ts`. Add a builder, register it
in `DEFINITIONS` and `ORDER`, and (if it is part of the contract) add its counts
to `EXPECTED_COUNTS` in the self-test and to the table above. Event rendering is
in `events.ts`; every renderer receives the exact truth interval and must fill
it without changing the boundaries. Public types are in `types.ts` and are
re-exported from `scripts/synthetic/index.ts`.
