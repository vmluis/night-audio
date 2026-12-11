/**
 * Scenario catalogue.
 *
 * Fixed scenarios (`smoke`, `night-1h`) have hand-placed events so the expected
 * outcome is obvious. The long nights and the stress scenarios are generated
 * from their seed on a spacing grid, and `getScenario(name, durationSec)`
 * regenerates them for a different length while keeping determinism.
 *
 * Event counts (default durations):
 *   smoke            60 s    6 events   3 detect /  3 ignore
 *   night-1h       3600 s   13 events   8 detect /  5 ignore
 *   night-3h      10800 s   11 events   6 detect /  5 ignore
 *   night-6h      21600 s   21 events  12 detect /  9 ignore
 *   night-9h      32400 s   32 events  18 detect / 14 ignore
 *   dense-events    600 s   36 events  30 detect /  6 ignore
 *   silence-only    300 s    0 events
 *   constant-noise  300 s    0 events
 */

import type { EventType } from "../../src/types/audio";
import { profileFloorDb, ambientSections } from "./profiles";
import { mixSeeds, seedRng } from "./rng";
import type { GroundTruthEvent, ProfileName, Scenario } from "./types";

const TYPE_BY_KIND: Record<string, EventType> = {
  bang: "loud_noise",
  cough: "cough",
  snore: "abnormal_snoring",
  "speech-like": "possible_night_talk",
  rustle: "other",
  click: "other",
  glitch: "other",
  "silence-gap": "other",
};

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function event(
  kind: GroundTruthEvent["kind"],
  expected: GroundTruthEvent["expected"],
  start: number,
  end: number,
  extra?: Pick<GroundTruthEvent, "levelDb" | "note">,
): GroundTruthEvent {
  return {
    type: TYPE_BY_KIND[kind] ?? "other",
    start: round3(start),
    end: round3(end),
    kind,
    expected,
    ...extra,
  };
}

/* -------------------------------------------------------------------------- */
/* Fixed scenarios                                                             */
/* -------------------------------------------------------------------------- */

function buildSmoke(): Scenario {
  return {
    name: "smoke",
    durationSec: 60,
    profile: "quiet-room",
    seed: 0x5a0c001,
    events: [
      event("bang", "detect", 6.0, 6.35),
      event("click", "ignore", 14.0, 14.012, { note: "single-sample-ish click" }),
      event("bang", "detect", 22.0, 22.5),
      event("cough", "detect", 37.0, 37.75),
      event("rustle", "ignore", 47.0, 48.2, {
        levelDb: 2,
        note: "deliberately sub-threshold rustle (+2 dB over the floor)",
      }),
      event("silence-gap", "ignore", 52.0, 57.0, { note: "background cut" }),
    ],
  };
}

function buildNight1h(): Scenario {
  return {
    name: "night-1h",
    durationSec: 3600,
    profile: "mixed",
    seed: 0x5a0c002,
    events: [
      event("click", "ignore", 120.0, 120.012),
      event("snore", "detect", 300.0, 332.0),
      event("glitch", "ignore", 450.2, 450.26, { note: "sub-100 ms glitch" }),
      event("bang", "detect", 601.0, 601.4),
      event("speech-like", "detect", 900.0, 905.5, { note: "speech proxy, no words" }),
      event("bang", "detect", 1500.5, 1500.95),
      event("click", "ignore", 1800.4, 1800.415),
      event("speech-like", "detect", 2100.0, 2106.0, { note: "speech proxy, no words" }),
      event("cough", "detect", 2400.3, 2400.95),
      event("snore", "detect", 2700.0, 2744.0),
      event("glitch", "ignore", 2900.1, 2900.145, { note: "sub-100 ms glitch" }),
      event("rustle", "detect", 3200.0, 3202.0),
      event("click", "ignore", 3300.0, 3300.01),
    ],
  };
}

/* -------------------------------------------------------------------------- */
/* Generated scenarios                                                         */
/* -------------------------------------------------------------------------- */

interface Occupied {
  start: number;
  end: number;
}

function overlaps(aStart: number, aEnd: number, bStart: number, bEnd: number, gap: number): boolean {
  return aStart < bEnd + gap && aEnd > bStart - gap;
}

function fits(
  start: number,
  end: number,
  duration: number,
  occupied: Occupied[],
  sections: Occupied[],
  gap: number,
): boolean {
  if (start < 5 || end > duration - 5) return false;
  for (const o of occupied) {
    if (overlaps(start, end, o.start, o.end, gap)) return false;
  }
  for (const s of sections) {
    if (overlaps(start, end, s.start, s.end, 10)) return false;
  }
  return true;
}

/**
 * Long-night generator. One detectable event is placed per slot on a seeded
 * grid, and the event kind cycles through the realistic families. Ignore-level
 * events (clicks/glitches) are placed afterwards in the gaps.
 */
function buildLongNight(name: string, durationSec: number, seed: number): Scenario {
  const profile: ProfileName = "mixed";
  const rng = seedRng(seed);
  const sections = ambientSections(profile, seed, durationSec).map((s) => ({
    start: s.start,
    end: s.end,
  }));

  // ~1 detectable event every 30 minutes: 18 in 9 h, 6 in 3 h.
  const detectCount = Math.max(1, Math.round(durationSec / 1800));
  const kindCycle: Array<GroundTruthEvent["kind"]> = [
    "snore",
    "speech-like",
    "bang",
    "cough",
    "rustle",
  ];

  const events: GroundTruthEvent[] = [];
  const occupied: Occupied[] = [];

  const durationFor = (kind: GroundTruthEvent["kind"]): number => {
    switch (kind) {
      case "snore":
        return 20 + rng() * 40;
      case "speech-like":
        return 2.5 + rng() * 4.5;
      case "bang":
        return 0.32 + rng() * 0.28;
      case "cough":
        return 0.65 + rng() * 0.35;
      case "rustle":
        return 1.2 + rng() * 1.8;
      default:
        return 1;
    }
  };

  for (let i = 0; i < detectCount; i++) {
    const kind = kindCycle[i % kindCycle.length];
    // Keep a short --duration override from generating an event that cannot
    // fit between the 5 s margins at both ends of the file.
    const length = Math.min(durationFor(kind), Math.max(1, durationSec - 12));
    const slotStart = (i * durationSec) / detectCount;
    const slotEnd = ((i + 1) * durationSec) / detectCount;
    let placed: Occupied | null = null;

    // Preferred: stay inside this slot, with a little jitter.
    for (let attempt = 0; attempt < 40 && !placed; attempt++) {
      const jitter = rng() * Math.max(0.001, slotEnd - slotStart - length - 4);
      const start = slotStart + 2 + jitter;
      if (fits(start, start + length, durationSec, occupied, sections, 90)) {
        placed = { start, end: start + length };
      }
    }
    // Fallback: deterministic scan of the whole file, still seeded.
    if (!placed) {
      for (let start = 5 + ((i * 997) % 977); start < durationSec - length - 5; start += 97) {
        if (fits(start, start + length, durationSec, occupied, sections, 90)) {
          placed = { start, end: start + length };
          break;
        }
      }
    }
    if (!placed) continue;
    occupied.push(placed);
    events.push(event(kind, "detect", placed.start, placed.end));
  }

  // Sub-threshold distractors: clicks and short glitches, spaced from events.
  const ignoreCount = Math.max(1, Math.round(durationSec / 2400));
  for (let i = 0; i < ignoreCount; i++) {
    const kind: GroundTruthEvent["kind"] = i % 2 === 0 ? "click" : "glitch";
    const length = kind === "click" ? 0.012 : 0.05;
    let placed: Occupied | null = null;
    for (let attempt = 0; attempt < 80 && !placed; attempt++) {
      const start = 10 + rng() * (durationSec - length - 20);
      if (fits(start, start + length, durationSec, occupied, sections, 45)) {
        placed = { start, end: start + length };
      }
    }
    if (!placed) continue;
    occupied.push(placed);
    events.push(event(kind, "ignore", placed.start, placed.end));
  }

  events.sort((a, b) => a.start - b.start);
  return { name, durationSec, profile, seed, events };
}

function buildDenseEvents(): Scenario {
  const durationSec = 600;
  const seed = 0x5a0c00d;
  const profile: ProfileName = "room-tone";
  const rng = seedRng(mixSeeds(seed, 0xdead));
  const events: GroundTruthEvent[] = [];
  const kinds: Array<GroundTruthEvent["kind"]> = ["bang", "cough", "speech-like", "rustle"];

  // One detectable event every ~20 s.
  for (let i = 0; i < 30; i++) {
    const kind = kinds[i % kinds.length];
    let length: number;
    switch (kind) {
      case "bang":
        length = 0.32 + rng() * 0.28;
        break;
      case "cough":
        length = 0.65 + rng() * 0.35;
        break;
      case "speech-like":
        length = 2 + rng() * 3;
        break;
      default:
        length = 1.2 + rng() * 1.2;
        break;
    }
    const start = i * 20 + 3 + rng() * 4;
    events.push(event(kind, "detect", start, start + length));
  }

  // A few ignore-level clicks/glitches in the gaps (17 s, 117 s, ...).
  for (let k = 0; k < 6; k++) {
    const kind: GroundTruthEvent["kind"] = k % 2 === 0 ? "click" : "glitch";
    const length = kind === "click" ? 0.012 : 0.05;
    const start = 17 + k * 100;
    events.push(event(kind, "ignore", start, start + length));
  }

  events.sort((a, b) => a.start - b.start);
  return { name: "dense-events", durationSec, profile, seed, events };
}

function buildSilenceOnly(): Scenario {
  return {
    name: "silence-only",
    durationSec: 300,
    profile: "digital-silence",
    seed: 0x5a0c0f0,
    events: [],
  };
}

function buildConstantNoise(): Scenario {
  return {
    name: "constant-noise",
    durationSec: 300,
    profile: "noisy-room",
    seed: 0x5a0c0c0,
    events: [],
  };
}

/* -------------------------------------------------------------------------- */
/* Registry                                                                    */
/* -------------------------------------------------------------------------- */

interface ScenarioDefinition {
  naturalDuration: number;
  profile: ProfileName;
  /** `durationSec` is only meaningful for the generated scenarios. */
  build: (durationSec: number) => Scenario;
}

const DEFINITIONS: Record<string, ScenarioDefinition> = {
  smoke: {
    naturalDuration: 60,
    profile: "quiet-room",
    build: () => buildSmoke(),
  },
  "night-1h": {
    naturalDuration: 3600,
    profile: "mixed",
    build: () => buildNight1h(),
  },
  "night-3h": {
    naturalDuration: 10800,
    profile: "mixed",
    build: (durationSec) => buildLongNight("night-3h", durationSec, 0x5a0c003),
  },
  "night-6h": {
    naturalDuration: 21600,
    profile: "mixed",
    build: (durationSec) => buildLongNight("night-6h", durationSec, 0x5a0c006),
  },
  "night-9h": {
    naturalDuration: 32400,
    profile: "mixed",
    build: (durationSec) => buildLongNight("night-9h", durationSec, 0x5a0c009),
  },
  "dense-events": {
    naturalDuration: 600,
    profile: "room-tone",
    build: (durationSec) => {
      if (Math.abs(durationSec - 600) < 1e-9) return buildDenseEvents();
      // Scaling the stress test is allowed, but the standard file is 10 min.
      const base = buildDenseEvents();
      return {
        ...base,
        durationSec,
        events: base.events
          .filter((e) => e.start < durationSec)
          .map((e) => ({ ...e, end: Math.min(e.end, durationSec) })),
      };
    },
  },
  "silence-only": {
    naturalDuration: 300,
    profile: "digital-silence",
    build: (durationSec) => ({ ...buildSilenceOnly(), durationSec }),
  },
  "constant-noise": {
    naturalDuration: 300,
    profile: "noisy-room",
    build: (durationSec) => ({ ...buildConstantNoise(), durationSec }),
  },
};

const ORDER = [
  "smoke",
  "night-1h",
  "night-3h",
  "night-6h",
  "night-9h",
  "dense-events",
  "silence-only",
  "constant-noise",
];

export function scenarioNames(): string[] {
  return ORDER.slice();
}

/**
 * Resolve a scenario. For generated scenarios `durationSec` regenerates the
 * timeline; for the two fixed scenarios the events are clipped to fit (and a
 * longer duration simply adds more background after the last event).
 */
export function getScenario(name: string, durationSec?: number): Scenario {
  const definition = DEFINITIONS[name];
  if (!definition) {
    throw new Error(`Unknown scenario "${name}". Available: ${ORDER.join(", ")}`);
  }
  const requested = durationSec ?? definition.naturalDuration;
  if (!Number.isFinite(requested) || requested <= 0) {
    throw new Error(`Invalid duration: ${durationSec}`);
  }
  const scenario = definition.build(requested);
  scenario.name = name;
  scenario.durationSec = requested;
  scenario.profile = definition.profile;

  if (requested === definition.naturalDuration) return scenario;

  if (name === "smoke" || name === "night-1h") {
    scenario.events = scenario.events
      .filter((e) => e.start < requested)
      .map((e) => ({ ...e, end: Math.min(e.end, requested) }))
      .filter((e) => e.end - e.start > 0.005);
  }
  return scenario;
}

/** Floor of a scenario's profile, re-exported for tooling. */
export function scenarioFloorDb(scenario: Scenario): number {
  return profileFloorDb(scenario.profile);
}
