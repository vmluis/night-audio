import { blockEnergy } from "./source";
import {
  abortIfNeeded,
  UnsupportedAudioError,
  type PcmSource,
  type ScanOptions,
  type ScanResult,
} from "./source";
import type { DecodeInfo } from "../../types/analysis";

interface WavFormat {
  formatCode: number;
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  blockAlign: number;
  dataOffset: number;
  dataLength: number;
  frameSec: number;
}

function fourCC(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset]!,
    bytes[offset + 1]!,
    bytes[offset + 2]!,
    bytes[offset + 3]!,
  );
}

async function readWavFormat(file: Blob): Promise<WavFormat> {
  const head = new Uint8Array(await file.slice(0, Math.min(file.size, 128 * 1024)).arrayBuffer());
  if (fourCC(head, 0) !== "RIFF" || fourCC(head, 8) !== "WAVE") {
    throw new UnsupportedAudioError("NOT_WAV", "Not a WAV file.");
  }
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  let cursor = 12;
  let format: Omit<WavFormat, "dataOffset" | "dataLength" | "frameSec"> | null = null;
  let dataOffset = -1;
  let dataLength = 0;

  while (cursor + 8 <= head.length) {
    const id = fourCC(head, cursor);
    const size = view.getUint32(cursor + 4, true);
    const body = cursor + 8;
    if (id === "fmt ") {
      let formatCode = view.getUint16(body, true);
      const channels = view.getUint16(body + 2, true);
      const sampleRate = view.getUint32(body + 4, true);
      const blockAlign = view.getUint16(body + 12, true);
      const bitsPerSample = view.getUint16(body + 14, true);
      if (formatCode === 0xfffe && size >= 40) {
        // WAVE_FORMAT_EXTENSIBLE: the real format is the first two bytes of the
        // sub-format GUID.
        formatCode = view.getUint16(body + 24, true);
      }
      format = { formatCode, channels, sampleRate, bitsPerSample, blockAlign };
    } else if (id === "data") {
      dataOffset = body;
      dataLength = Math.min(size, file.size - body);
      if (size === 0) dataLength = file.size - body;
      break;
    }
    cursor = body + size + (size & 1);
  }

  if (!format || dataOffset < 0) {
    throw new UnsupportedAudioError("BAD_WAV", "WAV file is missing fmt/data chunks.");
  }
  if (format.channels < 1 || format.channels > 8) {
    throw new UnsupportedAudioError("BAD_WAV", "Unsupported channel count.");
  }

  const frameSec = 0.02;
  return { ...format, dataOffset, dataLength, frameSec };
}

/** Convert interleaved PCM bytes to mono float32 in [-1, 1]. */
export function pcmBytesToMono(
  bytes: Uint8Array,
  format: Pick<WavFormat, "formatCode" | "channels" | "bitsPerSample">,
  out?: Float32Array,
): Float32Array {
  const { channels, bitsPerSample, formatCode } = format;
  const bytesPerSample = bitsPerSample >> 3;
  const frames = Math.floor(bytes.length / (bytesPerSample * channels));
  const mono = out && out.length >= frames ? out : new Float32Array(frames);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const isFloat = formatCode === 3;

  for (let frame = 0; frame < frames; frame++) {
    let sum = 0;
    for (let channel = 0; channel < channels; channel++) {
      const offset = (frame * channels + channel) * bytesPerSample;
      let value: number;
      if (isFloat) {
        value = bitsPerSample === 64 ? view.getFloat64(offset, true) : view.getFloat32(offset, true);
      } else if (bitsPerSample === 8) {
        value = (view.getUint8(offset) - 128) / 128;
      } else if (bitsPerSample === 16) {
        value = view.getInt16(offset, true) / 32768;
      } else if (bitsPerSample === 24) {
        const b0 = view.getUint8(offset);
        const b1 = view.getUint8(offset + 1);
        const b2 = view.getUint8(offset + 2);
        let sample = (b2 << 16) | (b1 << 8) | b0;
        if (sample & 0x800000) sample -= 0x1000000;
        value = sample / 8388608;
      } else {
        value = view.getInt32(offset, true) / 2147483648;
      }
      sum += value;
    }
    mono[frame] = sum / channels;
  }
  return mono.subarray(0, frames) as Float32Array;
}

export class WavSource implements PcmSource {
  readonly info: DecodeInfo;

  private constructor(
    private readonly file: Blob,
    private readonly format: WavFormat,
  ) {
    const bits = format.bitsPerSample;
    const codec =
      format.formatCode === 3 ? `pcm_f${bits}` : `pcm_s${bits}`;
    this.info = {
      container: "wav",
      codec,
      sampleRate: format.sampleRate,
      channels: format.channels,
      durationSec:
        format.dataLength /
        Math.max(1, format.blockAlign || format.channels * (bits >> 3)) /
        format.sampleRate,
      sizeBytes: file.size,
      hardwareDecode: false,
    };
  }

  static async create(file: Blob): Promise<WavSource> {
    return new WavSource(file, await readWavFormat(file));
  }

  async scanEnergy(
    sink: (rmsDb: number, peakDb: number) => void,
    options: ScanOptions = {},
  ): Promise<ScanResult> {
    const { format, file } = this;
    const windowSamples = Math.max(1, Math.round(format.sampleRate * format.frameSec));
    const bytesPerFrame = format.blockAlign || format.channels * (format.bitsPerSample >> 3);
    const blockBytes = Math.max(bytesPerFrame * windowSamples, 256 * 1024);
    const blockFrames = Math.floor(blockBytes / bytesPerFrame);
    const out = new Float32Array(blockFrames);

    let carrySum = 0;
    let carryPeak = 0;
    let carryCount = 0;

    for (let offset = 0; offset < format.dataLength; offset += blockBytes) {
      abortIfNeeded(options.signal);
      const length = Math.min(blockBytes, format.dataLength - offset);
      const bytes = new Uint8Array(
        await file
          .slice(format.dataOffset + offset, format.dataOffset + offset + length)
          .arrayBuffer(),
      );
      const mono = pcmBytesToMono(bytes, format, out);

      let cursor = 0;
      while (cursor < mono.length) {
        const room = windowSamples - carryCount;
        const take = Math.min(room, mono.length - cursor);
        for (let i = cursor; i < cursor + take; i++) {
          const value = mono[i]!;
          carrySum += value * value;
          const abs = value < 0 ? -value : value;
          if (abs > carryPeak) carryPeak = abs;
        }
        carryCount += take;
        cursor += take;
        if (carryCount === windowSamples) {
          sink(
            10 * Math.log10(carrySum / windowSamples + 1e-12),
            20 * Math.log10(carryPeak + 1e-12),
          );
          carrySum = 0;
          carryPeak = 0;
          carryCount = 0;
        }
      }

      options.onProgress?.(
        Math.min(this.info.durationSec, (offset + blockBytes) / bytesPerFrame / format.sampleRate),
      );
    }

    if (carryCount > 0) {
      sink(
        10 * Math.log10(carrySum / carryCount + 1e-12),
        20 * Math.log10(carryPeak + 1e-12),
      );
    }

    return {
      frameSec: format.frameSec,
      sampleRate: format.sampleRate,
      channels: format.channels,
    };
  }

  async readRange(
    startSec: number,
    endSec: number,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ pcm: Float32Array; sampleRate: number }> {
    abortIfNeeded(options.signal);
    const { format, file } = this;
    const bytesPerFrame = format.blockAlign || format.channels * (format.bitsPerSample >> 3);
    const startFrame = Math.max(0, Math.floor(startSec * format.sampleRate));
    const endFrame = Math.min(
      Math.floor(format.dataLength / bytesPerFrame),
      Math.ceil(endSec * format.sampleRate),
    );
    const start = format.dataOffset + startFrame * bytesPerFrame;
    const end = format.dataOffset + endFrame * bytesPerFrame;
    const bytes = new Uint8Array(await file.slice(start, end).arrayBuffer());
    return {
      pcm: pcmBytesToMono(bytes, format).slice(),
      sampleRate: format.sampleRate,
    };
  }

  close(): void {
    /* nothing retained */
  }
}

export { blockEnergy };
