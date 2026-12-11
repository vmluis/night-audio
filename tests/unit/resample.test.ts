import { describe, expect, it } from "vitest";
import { resampleMono } from "../../src/audio/dsp/resample";

function sine(frequency: number, sampleRate: number, seconds: number): Float32Array {
  const out = new Float32Array(Math.round(sampleRate * seconds));
  for (let i = 0; i < out.length; i++) {
    out[i] = Math.sin((2 * Math.PI * frequency * i) / sampleRate);
  }
  return out;
}

function zeroCrossings(pcm: Float32Array): number {
  let count = 0;
  for (let i = 1; i < pcm.length; i++) {
    if ((pcm[i]! >= 0) !== (pcm[i - 1]! >= 0)) count += 1;
  }
  return count;
}

describe("resampleMono", () => {
  it("returns the input unchanged when rates match", () => {
    const input = sine(440, 16000, 0.5);
    expect(resampleMono(input, 16000, 16000)).toBe(input);
  });

  it("preserves the frequency when downsampling 48k -> 16k", () => {
    const input = sine(440, 48000, 1);
    const output = resampleMono(input, 48000, 16000);
    expect(output.length).toBeCloseTo(16000, -1);
    // Crossings ~ 2 * f * duration.
    expect(zeroCrossings(output)).toBeCloseTo(880, -1);
  });

  it("handles the awkward 44.1k -> 16k ratio", () => {
    const input = sine(1000, 44100, 1);
    const output = resampleMono(input, 44100, 16000);
    expect(output.length).toBeCloseTo(16000, -1);
    expect(zeroCrossings(output)).toBeCloseTo(2000, -1);
  });

  it("keeps amplitude roughly constant", () => {
    const input = sine(200, 48000, 0.5);
    const output = resampleMono(input, 48000, 16000);
    let peak = 0;
    for (const value of output) peak = Math.max(peak, Math.abs(value));
    expect(peak).toBeGreaterThan(0.9);
    expect(peak).toBeLessThanOrEqual(1.01);
  });

  it("never emits NaN or Infinity", () => {
    const input = sine(300, 48000, 0.2);
    const output = resampleMono(input, 48000, 16000);
    for (const value of output) expect(Number.isFinite(value)).toBe(true);
  });

  it("handles tiny inputs without throwing", () => {
    expect(resampleMono(new Float32Array(1), 48000, 16000).length).toBeGreaterThan(0);
    expect(resampleMono(new Float32Array(0), 48000, 16000).length).toBe(0);
  });
});
