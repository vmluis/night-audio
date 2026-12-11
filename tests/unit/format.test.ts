import { describe, expect, it } from "vitest";
import {
  formatBytes,
  formatClock,
  formatDuration,
  formatEventLength,
  formatPercent,
  formatSpeed,
} from "../../src/lib/format";
import { fileSignature, eventDuration } from "../../src/types/analysis";
import { wavFileName } from "../../src/clips/wav";

describe("formatClock", () => {
  it("formats hours, minutes and seconds", () => {
    expect(formatClock(0)).toBe("00:00:00");
    expect(formatClock(8088)).toBe("02:14:48");
    expect(formatClock(32400)).toBe("09:00:00");
    expect(formatClock(59.6)).toBe("00:01:00");
  });

  it("never goes negative", () => {
    expect(formatClock(-5)).toBe("00:00:00");
  });
});

describe("other formatters", () => {
  it("formats durations", () => {
    expect(formatDuration(32400)).toBe("9h 00m");
    expect(formatDuration(45)).toBe("45s");
    expect(formatDuration(90)).toBe("1m 30s");
  });

  it("formats event lengths", () => {
    expect(formatEventLength(18)).toBe("18 sec");
    expect(formatEventLength(102)).toBe("1m 42s");
  });

  it("formats percentages, bytes and speed", () => {
    expect(formatPercent(0.978)).toBe("97.8%");
    expect(formatBytes(1024)).toBe("1 KB");
    expect(formatBytes(16_093_603)).toBe("15.3 MB");
    expect(formatSpeed(340.2)).toBe("340×");
  });
});

describe("timestamps", () => {
  it("computes event duration", () => {
    expect(
      eventDuration({ id: "1", type: "other", startTime: 10, endTime: 18.5, confidence: 1 }),
    ).toBe(8.5);
  });

  it("builds a stable file signature", () => {
    const signature = fileSignature({ name: "voice.m4a", size: 1234, lastModified: 1700000000000 });
    expect(signature).toBe("voice.m4a:1234:1700000000000");
    expect(
      fileSignature({ name: "voice.m4a", size: 1234, lastModified: 1700000000000 }),
    ).toBe(signature);
  });

  it("names a clip after its original timestamp", () => {
    expect(wavFileName("voice", 8088)).toBe("voice-02-14-48.wav");
    expect(wavFileName("voice", 0)).toBe("voice-00-00-00.wav");
  });
});
