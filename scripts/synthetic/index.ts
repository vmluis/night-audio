/**
 * SnoRec synthetic-audio fixture generator.
 *
 * Public API:
 *   scenarioNames()                    list of built-in scenarios
 *   getScenario(name, durationSec?)    resolve / regenerate a scenario
 *   synthesizeScenario(scenario)       whole-file Float32 render (short files)
 *   synthesizeScenarioStreaming(...)   chunked render (long files)
 *   seedRng(seed)                      deterministic PRNG used everywhere
 *
 * Extras used by the CLI and the self-test:
 *   createSynthesisStream(...)         pull-based chunk iterator with backpressure
 *   profileFloorDb(profile)            nominal background RMS for a profile
 *   ambientSections(profile, ...)      deterministic mixed-night ambience schedule
 *
 * All audio is deterministic given the scenario seed: no Math.random(), no
 * timestamps, no platform-dependent math beyond IEEE-754 doubles.
 *
 * `speech-like` events are a SPEECH PROXY (harmonic glottal source + moving
 * formants + syllable envelope). They are not intelligible and must not be
 * used to validate speech recognition, only VAD/classification plumbing.
 */

export type { ProfileName, GroundTruthEvent, Scenario, SynthOptions } from "./types";
export {
  DEFAULT_CHANNELS,
  DEFAULT_CHUNK_SECONDS,
  DEFAULT_SAMPLE_RATE,
  MIN_SAMPLE_RATE,
  MAX_SAMPLE_RATE,
} from "./types";

export { seedRng } from "./rng";

export { scenarioNames, getScenario, scenarioFloorDb } from "./scenarios";
export { profileConfig, profileFloorDb, ambientSections } from "./profiles";
export type { ProfileConfig, AmbientSection } from "./profiles";

export {
  synthesizeScenario,
  synthesizeScenarioStreaming,
  createSynthesisStream,
  resolveOptions,
  ScenarioEngine,
} from "./synth";
export type { SynthesisStream, ResolvedSynthOptions } from "./synth";

export { KIND_RELATIVE_PEAK_DB, targetPeakDb } from "./events";
export {
  encodeWavHeader,
  pcmToInt16Buffer,
  WAV_HEADER_BYTES,
} from "./wav";
