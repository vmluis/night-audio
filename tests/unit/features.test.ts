import { describe, expect, it } from "vitest";
import { extractAcousticFeatures, fft } from "../../src/ml/features";

const SR = 16000;

function tone(frequency: number, seconds = 2, amplitude = 0.5): Float32Array {
  const out = new Float32Array(Math.round(SR * seconds));
  for (let i = 0; i < out.length; i++) {
    out[i] = amplitude * Math.sin((2 * Math.PI * frequency * i) / SR);
  }
  return out;
}

function noise(seconds = 2): Float32Array {
  const out = new Float32Array(Math.round(SR * seconds));
  let state = 12345;
  for (let i = 0; i < out.length; i++) {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    out[i] = (state / 0x7fffffff - 0.5) * 0.6;
  }
  return out;
}

describe("fft", () => {
  it("puts a sine's energy in the right bin", () => {
    const size = 1024;
    const re = new Float32Array(size);
    const im = new Float32Array(size);
    for (let i = 0; i < size; i++) {
      re[i] = Math.sin((2 * Math.PI * 64 * i) / size);
    }
    fft(re, im);

    let peakBin = 0;
    let peak = -1;
    for (let bin = 1; bin < size / 2; bin++) {
      const magnitude = Math.hypot(re[bin]!, im[bin]!);
      if (magnitude > peak) {
        peak = magnitude;
        peakBin = bin;
      }
    }
    expect(peakBin).toBe(64);
  });
});

describe("extractAcousticFeatures", () => {
  it("measures duration, level and peak", () => {
    const features = extractAcousticFeatures(tone(500, 1, 0.5), SR, { floorDb: -80 });
    expect(features.durationSec).toBeCloseTo(1, 1);
    expect(features.peakDb).toBeCloseTo(-6, 0);
    expect(features.crestDb).toBeGreaterThan(2);
    expect(features.silenceRatio).toBeLessThan(0.1);
  });

  it("locates a 1 kHz tone in the spectrum", () => {
    const features = extractAcousticFeatures(tone(1000), SR, { floorDb: -80 });
    expect(features.centroidHz).toBeGreaterThan(850);
    expect(features.centroidHz).toBeLessThan(1150);
    expect(features.lowBandRatio).toBeLessThan(0.2);
    expect(features.flatness).toBeLessThan(0.2);
  });

  it("recognises a low periodic tone as low-band and harmonic", () => {
    const features = extractAcousticFeatures(tone(110), SR, { floorDb: -80 });
    expect(features.centroidHz).toBeLessThan(400);
    expect(features.lowBandRatio).toBeGreaterThan(0.4);
    expect(features.harmonicity).toBeGreaterThan(0.2);
  });

  it("recognises broad-band noise as flat", () => {
    const features = extractAcousticFeatures(noise(), SR, { floorDb: -80 });
    expect(features.flatness).toBeGreaterThan(0.2);
    expect(features.centroidHz).toBeGreaterThan(1500);
  });

  it("reports silence", () => {
    const features = extractAcousticFeatures(new Float32Array(SR), SR, { floorDb: -80 });
    expect(features.rmsDb).toBeLessThan(-100);
    expect(features.silenceRatio).toBeGreaterThan(0.9);
  });

  it("detects fast amplitude modulation", () => {
    // 25 Hz flutter on a 200 Hz carrier (the rate a snore vibrates at).
    const pcm = new Float32Array(SR * 3);
    for (let i = 0; i < pcm.length; i++) {
      const t = i / SR;
      const envelope = 0.5 + 0.5 * Math.sin(2 * Math.PI * 25 * t);
      pcm[i] = 0.4 * envelope * Math.sin(2 * Math.PI * 200 * t);
    }
    const features = extractAcousticFeatures(pcm, SR, { floorDb: -80 });
    expect(features.periodicity).toBeGreaterThan(0.3);
  });

  it("detects a slow breathing-rate rhythm", () => {
    // 0.5 Hz pulses over 12 s: one snore every two seconds.
    const pcm = new Float32Array(SR * 12);
    for (let i = 0; i < pcm.length; i++) {
      const t = i / SR;
      const envelope = 0.5 + 0.5 * Math.sin(2 * Math.PI * 0.5 * t);
      pcm[i] = 0.3 * envelope * Math.sin(2 * Math.PI * 180 * t);
    }
    const features = extractAcousticFeatures(pcm, SR, { floorDb: -80 });
    expect(features.pulsePeriodicity).toBeGreaterThan(0.3);
  });

  it("finds a fast onset", () => {
    const pcm = new Float32Array(SR); // 1 s
    for (let i = 8000; i < pcm.length; i++) {
      pcm[i] = 0.6 * Math.sin((2 * Math.PI * 700 * i) / SR);
    }
    const features = extractAcousticFeatures(pcm, SR, { floorDb: -80 });
    expect(features.onsetMs).toBeLessThan(120);
  });
});
