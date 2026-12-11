import type { Candidate } from "../../types/audio";
import type { AnalysisOptions } from "../../types/analysis";
import type { EnergySeries } from "./series";
import type { Run } from "./detector";

export interface CandidateStats {
  capped: number;
  tooShort: number;
}

/**
 * Turn merged runs into padded candidates.
 *
 * Context padding is what makes the ML stage useful: the model never sees a
 * naked 300 ms burst, it sees five seconds either side, like a person would.
 */
export function buildCandidates(
  series: EnergySeries,
  runs: Run[],
  options: Pick<
    AnalysisOptions,
    | "preContextSec"
    | "postContextSec"
    | "maxCandidateSec"
    | "minCandidateSec"
  >,
  totalDurationSec = series.durationSec,
): { candidates: Candidate[]; stats: CandidateStats } {
  const stats: CandidateStats = { capped: 0, tooShort: 0 };
  const candidates: Candidate[] = [];

  for (const run of runs) {
    let activeStartFrame = run.startFrame;
    let activeEndFrame = run.endFrame;

    const activeSeconds = (activeEndFrame - activeStartFrame + 1) * series.frameSec;
    if (activeSeconds > options.maxCandidateSec) {
      const window = loudestWindow(series, run, options.maxCandidateSec);
      activeStartFrame = window.start;
      activeEndFrame = window.end;
      stats.capped += 1;
    }

    const activeStart = activeStartFrame * series.frameSec;
    const activeEnd = (activeEndFrame + 1) * series.frameSec;
    const start = Math.max(0, activeStart - options.preContextSec);
    const end = Math.min(totalDurationSec, activeEnd + options.postContextSec);

    if (end - start < options.minCandidateSec) {
      stats.tooShort += 1;
      continue;
    }

    candidates.push({
      id: `c${candidates.length}-${Math.round(activeStart * 1000)}`,
      activeStart,
      activeEnd,
      start,
      end,
      peakDb: run.peakDb,
      rmsDb: run.meanDb,
      activeFrames: run.activeFrames,
    });
  }

  candidates.sort((a, b) => a.start - b.start);
  return { candidates, stats };
}

/** Slide a window of `windowSec` over a long run and keep the loudest part. */
function loudestWindow(
  series: EnergySeries,
  run: Run,
  windowSec: number,
): { start: number; end: number } {
  const frames = run.endFrame - run.startFrame + 1;
  const windowFrames = Math.min(frames, Math.max(1, Math.round(windowSec / series.frameSec)));
  if (windowFrames >= frames) return { start: run.startFrame, end: run.endFrame };

  let sum = 0;
  for (let i = 0; i < windowFrames; i++) sum += series.powerAt(run.startFrame + i);
  let bestSum = sum;
  let bestStart = run.startFrame;
  for (let i = windowFrames; i < frames; i++) {
    sum += series.powerAt(run.startFrame + i);
    sum -= series.powerAt(run.startFrame + i - windowFrames);
    if (sum > bestSum) {
      bestSum = sum;
      bestStart = run.startFrame + i - windowFrames + 1;
    }
  }
  return { start: bestStart, end: bestStart + windowFrames - 1 };
}
