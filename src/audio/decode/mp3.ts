import { blockEnergy } from "./source";
import {
  abortIfNeeded,
  UnsupportedAudioError,
  type PcmSource,
  type ScanOptions,
  type ScanResult,
} from "./source";
import type { DecodeInfo } from "../../types/analysis";

const BITRATES_V1_L1 = [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448];
const BITRATES_V1_L2 = [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384];
const BITRATES_V1_L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const BITRATES_V2_L1 = [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256];
const BITRATES_V2_L23 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];

const SAMPLE_RATES: Record<number, number[]> = {
  3: [44100, 48000, 32000], // MPEG 1
  2: [22050, 24000, 16000], // MPEG 2
  0: [11025, 12000, 8000], // MPEG 2.5
};

interface FrameHeader {
  versionBits: number;
  layer: number;
  sampleRate: number;
  samplesPerFrame: number;
  frameLength: number;
}

export function parseMp3FrameHeader(bytes: Uint8Array, offset: number): FrameHeader | null {
  if (offset + 4 > bytes.length) return null;
  if (bytes[offset] !== 0xff || (bytes[offset + 1]! & 0xe0) !== 0xe0) return null;
  const b1 = bytes[offset + 1]!;
  const b2 = bytes[offset + 2]!;
  const versionBits = (b1 >> 3) & 0x03;
  const layerBits = (b1 >> 1) & 0x03;
  if (versionBits === 1 || layerBits === 0) return null; // reserved

  const bitrateIndex = (b2 >> 4) & 0x0f;
  const rateIndex = (b2 >> 2) & 0x03;
  const padding = (b2 >> 1) & 0x01;
  if (bitrateIndex === 0 || bitrateIndex === 15 || rateIndex === 3) return null;

  const rates = SAMPLE_RATES[versionBits];
  const sampleRate = rates?.[rateIndex];
  if (!sampleRate) return null;

  // Layer bits: 3 = Layer I, 2 = Layer II, 1 = Layer III
  const layer = 4 - layerBits;
  const isV1 = versionBits === 3;
  let bitrate: number;
  let samplesPerFrame: number;
  let frameLength: number;

  if (layer === 1) {
    bitrate = (isV1 ? BITRATES_V1_L1 : BITRATES_V2_L1)[bitrateIndex]! * 1000;
    samplesPerFrame = 384;
    frameLength = (Math.floor((12 * bitrate) / sampleRate) + padding) * 4;
  } else if (layer === 2) {
    bitrate = (isV1 ? BITRATES_V1_L2 : BITRATES_V2_L23)[bitrateIndex]! * 1000;
    samplesPerFrame = 1152;
    frameLength = Math.floor((144 * bitrate) / sampleRate) + padding;
  } else {
    bitrate = (isV1 ? BITRATES_V1_L3 : BITRATES_V2_L23)[bitrateIndex]! * 1000;
    samplesPerFrame = isV1 ? 1152 : 576;
    frameLength =
      Math.floor(((isV1 ? 144 : 72) * bitrate) / sampleRate) + padding;
  }

  if (frameLength < 4) return null;
  return { versionBits, layer, sampleRate, samplesPerFrame, frameLength };
}

export interface Mp3Frame {
  offset: number;
  size: number;
  time: number;
  sampleRate: number;
  samplesPerFrame: number;
}

export interface Mp3Index {
  frames: Mp3Frame[];
  sampleRate: number;
  durationSec: number;
  id3Bytes: number;
}

/** Read the first audio byte after any ID3v2 tag. */
async function skipId3(file: Blob): Promise<number> {
  const head = new Uint8Array(await file.slice(0, Math.min(file.size, 10)).arrayBuffer());
  if (head.length >= 10 && head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) {
    const size =
      ((head[6]! & 0x7f) << 21) |
      ((head[7]! & 0x7f) << 14) |
      ((head[8]! & 0x7f) << 7) |
      (head[9]! & 0x7f);
    return 10 + size;
  }
  return 0;
}

const INDEX_BUFFER = 2 * 1024 * 1024;

/**
 * Walk MPEG frame headers to build a random-access index. MP3 has no container,
 * so this is how we can later read only the byte range of a candidate clip.
 */
export async function buildMp3Index(file: Blob): Promise<Mp3Index> {
  const id3Bytes = await skipId3(file);
  const frames: Mp3Frame[] = [];
  let sampleRate = 0;
  let time = 0;
  let position = id3Bytes;

  let buffer = new Uint8Array(0);
  let bufferStart = 0;

  const ensure = async (at: number): Promise<boolean> => {
    if (at >= bufferStart && at + 4 <= bufferStart + buffer.length) return true;
    if (at + 4 > file.size) return false;
    bufferStart = at;
    const length = Math.min(INDEX_BUFFER, file.size - at);
    buffer = new Uint8Array(await file.slice(at, at + length).arrayBuffer());
    return buffer.length >= 4;
  };

  while (position + 4 <= file.size) {
    if (!(await ensure(position))) break;
    const header = parseMp3FrameHeader(buffer, position - bufferStart);
    if (!header || position + header.frameLength > file.size) {
      position += 1;
      continue;
    }
    if (!sampleRate) sampleRate = header.sampleRate;
    frames.push({
      offset: position,
      size: header.frameLength,
      time,
      sampleRate: header.sampleRate,
      samplesPerFrame: header.samplesPerFrame,
    });
    time += header.samplesPerFrame / header.sampleRate;
    position += header.frameLength;
  }

  if (frames.length === 0 || !sampleRate) {
    throw new UnsupportedAudioError("BAD_MP3", "Could not find any MPEG audio frames.");
  }

  return { frames, sampleRate, durationSec: time, id3Bytes };
}

type MpegDecoderLike = {
  ready: Promise<void>;
  decode: (data: Uint8Array) => {
    channelData: Float32Array[];
    samplesDecoded: number;
    sampleRate: number;
  };
  free: () => void;
};

export class Mp3Source implements PcmSource {
  readonly info: DecodeInfo;

  private constructor(
    private readonly file: Blob,
    private readonly index: Mp3Index,
  ) {
    this.info = {
      container: "mp3",
      codec: "mp3",
      sampleRate: index.sampleRate,
      channels: 2,
      durationSec: index.durationSec,
      sizeBytes: file.size,
      hardwareDecode: false,
    };
  }

  static async create(file: Blob): Promise<Mp3Source> {
    return new Mp3Source(file, await buildMp3Index(file));
  }

  private async createDecoder(): Promise<MpegDecoderLike> {
    const { MPEGDecoder } = await import("mpg123-decoder");
    const decoder = new MPEGDecoder({ enableGapless: false }) as unknown as MpegDecoderLike;
    await decoder.ready;
    return decoder;
  }

  async scanEnergy(
    sink: (rmsDb: number, peakDb: number) => void,
    options: ScanOptions = {},
  ): Promise<ScanResult> {
    const decoder = await this.createDecoder();
    const frameSec = 0.02;
    let windowSamples = 0;
    let sumSq = 0;
    let peak = 0;
    let count = 0;
    let sampleRate = this.index.sampleRate;
    let decodedSamples = 0;

    const push = (planes: Float32Array[], frames: number) => {
      if (windowSamples === 0) {
        sampleRate = decoder ? this.index.sampleRate : sampleRate;
        windowSamples = Math.max(1, Math.round(sampleRate * frameSec));
      }
      let cursor = 0;
      while (cursor < frames) {
        const room = windowSamples - count;
        const take = Math.min(room, frames - cursor);
        const energy = blockEnergy(planes, cursor, take);
        sumSq += 10 ** (energy.rmsDb / 10) * take;
        const windowPeak = 10 ** (energy.peakDb / 20);
        if (windowPeak > peak) peak = windowPeak;
        count += take;
        cursor += take;
        if (count >= windowSamples) {
          sink(10 * Math.log10(sumSq / windowSamples + 1e-12), 20 * Math.log10(peak + 1e-12));
          sumSq = 0;
          peak = 0;
          count = 0;
        }
      }
    };

    const chunkSize = 1024 * 1024;
    try {
      for (let offset = 0; offset < this.file.size; offset += chunkSize) {
        abortIfNeeded(options.signal);
        const bytes = new Uint8Array(
          await this.file.slice(offset, Math.min(offset + chunkSize, this.file.size)).arrayBuffer(),
        );
        const result = decoder.decode(bytes);
        decodedSamples += result.samplesDecoded;
        if (result.channelData.length > 0) push(result.channelData, result.samplesDecoded);
        options.onProgress?.(Math.min(this.index.durationSec, decodedSamples / sampleRate));
      }
    } finally {
      decoder.free();
    }

    return { frameSec, sampleRate, channels: 2 };
  }

  async readRange(
    startSec: number,
    endSec: number,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ pcm: Float32Array; sampleRate: number }> {
    abortIfNeeded(options.signal);
    const { frames } = this.index;
    // Decode a little before the range so the bit reservoir and the first
    // frames settle, then trim.
    const prerollSec = 0.3;
    const from = Math.max(0, startSec - prerollSec);
    let first = 0;
    while (first < frames.length && frames[first]!.time < from) first += 1;
    let last = first;
    while (last < frames.length && frames[last]!.time < endSec) last += 1;
    if (last <= first) return { pcm: new Float32Array(0), sampleRate: this.index.sampleRate };

    const byteStart = frames[first]!.offset;
    const byteEnd = frames[Math.min(last, frames.length - 1)]!.offset + frames[Math.min(last, frames.length - 1)]!.size;
    const bytes = new Uint8Array(await this.file.slice(byteStart, byteEnd).arrayBuffer());

    const decoder = await this.createDecoder();
    let result: { channelData: Float32Array[]; samplesDecoded: number; sampleRate: number };
    try {
      result = decoder.decode(bytes);
    } finally {
      decoder.free();
    }

    const channels = result.channelData.length || 1;
    const sampleRate = result.sampleRate;
    const mono = new Float32Array(result.samplesDecoded);
    for (let i = 0; i < result.samplesDecoded; i++) {
      let sum = 0;
      for (let c = 0; c < channels; c++) sum += result.channelData[c]![i]!;
      mono[i] = sum / channels;
    }

    const trimStart = Math.max(0, Math.round((startSec - frames[first]!.time) * sampleRate));
    const trimEnd = Math.min(
      mono.length,
      Math.round((endSec - frames[first]!.time) * sampleRate),
    );
    return { pcm: mono.slice(trimStart, Math.max(trimStart, trimEnd)), sampleRate };
  }

  close(): void {
    /* nothing retained */
  }
}
