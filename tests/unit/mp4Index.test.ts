import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildM4aIndex } from "../../src/audio/decode/mp4/m4aIndex";
import { parseAudioSpecificConfig } from "../../src/audio/decode/mp4/isoBoxes";

function fixture(name: string): Blob {
  const buffer = readFileSync(new URL(`../fixtures/${name}`, import.meta.url));
  return new Blob([buffer]);
}

describe("buildM4aIndex", () => {
  it("indexes a file whose moov sits at the end", async () => {
    const index = await buildM4aIndex(fixture("tone-moov-end.m4a"));
    expect(index.sampleRate).toBe(48000);
    expect(index.channels).toBe(1);
    expect(index.codec).toBe("mp4a.40.2");
    expect(index.durationSec).toBeGreaterThan(1.9);
    expect(index.durationSec).toBeLessThan(2.3);
    expect(index.sampleCount).toBeGreaterThan(80);
    expect(index.sampleCount).toBeLessThan(110);
    expect(index.frameSec).toBeCloseTo(1024 / 48000, 6);
    expect(index.description?.length).toBeGreaterThanOrEqual(2);
  });

  it("indexes a faststart stereo file", async () => {
    const index = await buildM4aIndex(fixture("tone-faststart.m4a"));
    expect(index.sampleRate).toBe(44100);
    expect(index.channels).toBe(2);
    expect(index.sampleCount).toBeGreaterThan(70);
  });

  it("produces monotonically increasing offsets and times", async () => {
    const index = await buildM4aIndex(fixture("tone-faststart.m4a"));
    for (let i = 1; i < index.sampleCount; i++) {
      expect(index.offsets[i]!).toBeGreaterThan(index.offsets[i - 1]!);
      expect(index.offsets[i]!).toBeLessThan(1e9);
      expect(index.times[i]!).toBeGreaterThanOrEqual(index.times[i - 1]!);
      expect(index.sizes[i]!).toBeGreaterThan(0);
    }
    expect(index.times[index.sampleCount - 1]!).toBeGreaterThan(1.5);
  });

  it("does not retain the media data", async () => {
    const index = await buildM4aIndex(fixture("tone-faststart.m4a"));
    // The whole index for a two-second file is tiny; no sample payload arrays.
    expect(index.sizes.byteLength).toBe(index.sampleCount * 4);
    expect(Object.keys(index)).not.toContain("data");
  });

  it("rejects a file that is not an MP4", async () => {
    await expect(buildM4aIndex(new Blob([new Uint8Array(64)]))).rejects.toThrow(/moov/);
  });
});

describe("parseAudioSpecificConfig", () => {
  it("decodes AAC-LC 48 kHz mono", () => {
    const config = parseAudioSpecificConfig(Uint8Array.from([0x11, 0x88]));
    expect(config?.objectType).toBe(2);
    expect(config?.sampleRate).toBe(48000);
    expect(config?.channels).toBe(1);
    expect(config?.codec).toBe("mp4a.40.2");
  });

  it("decodes AAC-LC 44.1 kHz stereo", () => {
    const config = parseAudioSpecificConfig(Uint8Array.from([0x12, 0x10]));
    expect(config?.sampleRate).toBe(44100);
    expect(config?.channels).toBe(2);
  });

  it("decodes HE-AAC (SBR)", () => {
    // AOT 5 (SBR), 24 kHz core, stereo, extension rate 48 kHz:
    // 00101 0110 0010 0011 ...
    const config = parseAudioSpecificConfig(Uint8Array.from([0x2b, 0x11, 0x80]));
    expect(config?.objectType).toBe(5);
    expect(config?.codec).toBe("mp4a.40.5");
    expect(config?.sampleRate).toBe(48000);
  });

  it("returns null for truncated input", () => {
    expect(parseAudioSpecificConfig(Uint8Array.from([0x11]))).toBeNull();
  });
});
