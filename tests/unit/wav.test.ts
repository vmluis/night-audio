import { describe, expect, it } from "vitest";
import { encodeWav } from "../../src/clips/wav";
import { WavSource } from "../../src/audio/decode/wav";

const SR = 16000;

function tone(seconds: number, amplitude = 0.5): Float32Array {
  const pcm = new Float32Array(SR * seconds);
  for (let i = 0; i < pcm.length; i++) {
    pcm[i] = amplitude * Math.sin((2 * Math.PI * 440 * i) / SR);
  }
  return pcm;
}

describe("encodeWav", () => {
  it("writes a valid 16-bit mono PCM header", async () => {
    const pcm = tone(1);
    const blob = encodeWav(pcm, SR);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const view = new DataView(bytes.buffer);

    expect(String.fromCharCode(...bytes.slice(0, 4))).toBe("RIFF");
    expect(String.fromCharCode(...bytes.slice(8, 12))).toBe("WAVE");
    expect(String.fromCharCode(...bytes.slice(12, 16))).toBe("fmt ");
    expect(view.getUint16(20, true)).toBe(1); // PCM
    expect(view.getUint16(22, true)).toBe(1); // mono
    expect(view.getUint32(24, true)).toBe(SR);
    expect(view.getUint16(34, true)).toBe(16); // bits
    expect(view.getUint32(40, true)).toBe(pcm.length * 2);
    expect(bytes.length).toBe(44 + pcm.length * 2);
    expect(blob.type).toBe("audio/wav");
  });

  it("clamps samples instead of overflowing", async () => {
    const blob = encodeWav(Float32Array.from([2, -2, 0.5]), SR);
    const view = new DataView(await blob.arrayBuffer());
    expect(view.getInt16(44, true)).toBe(32767);
    expect(view.getInt16(46, true)).toBe(-32767);
    expect(view.getInt16(48, true)).toBe(16383);
  });
});

describe("WavSource", () => {
  it("reads frames and reports duration", async () => {
    const pcm = tone(2);
    const source = await WavSource.create(encodeWav(pcm, SR));
    expect(source.info.container).toBe("wav");
    expect(source.info.sampleRate).toBe(SR);
    expect(source.info.channels).toBe(1);
    expect(source.info.durationSec).toBeCloseTo(2, 1);
  });

  it("streams 20 ms energy frames", async () => {
    const source = await WavSource.create(encodeWav(tone(1), SR));
    const levels: number[] = [];
    const result = await source.scanEnergy((rmsDb) => levels.push(rmsDb));
    expect(result.frameSec).toBeCloseTo(0.02, 5);
    expect(levels.length).toBeCloseTo(50, -1);
    const mean = levels.reduce((a, b) => a + b, 0) / levels.length;
    expect(mean).toBeCloseTo(-9, 0);
  });

  it("extracts a bounded range", async () => {
    const source = await WavSource.create(encodeWav(tone(3), SR));
    const range = await source.readRange(1, 2);
    expect(range.sampleRate).toBe(SR);
    expect(range.pcm.length).toBeCloseTo(SR, -2);
    let peak = 0;
    for (const value of range.pcm) peak = Math.max(peak, Math.abs(value));
    expect(peak).toBeGreaterThan(0.4);
  });

  it("clamps ranges to the file", async () => {
    const source = await WavSource.create(encodeWav(tone(1), SR));
    const range = await source.readRange(-5, 99);
    expect(range.pcm.length).toBeCloseTo(SR, -2);
  });
});
