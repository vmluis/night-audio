import { blockEnergy } from "./source";
import { abortIfNeeded, type ScanOptions, type PcmSource, type ScanResult } from "./source";
import type { DecodeInfo } from "../../types/analysis";
import { buildM4aIndex, type M4aIndex } from "./mp4/m4aIndex";

const AAC_FRAME = 1024;

/**
 * A streaming AAC decoder built on WebCodecs.
 *
 * Safari exposes `AudioDecoder` from iOS 26. That is the only fast, in-browser
 * way to decode a 9 hour M4A without materialising its PCM (~1 GB), so it is
 * the primary path for the product's core format.
 */
class AacStream {
  private decoder: AudioDecoder;
  private planes: Float32Array[] = [];
  private capacity = 0;
  private error: Error | null = null;

  constructor(
    config: AudioDecoderConfig,
    private readonly onBlock: (
      planes: Float32Array[],
      frames: number,
    ) => void,
  ) {
    this.decoder = new AudioDecoder({
      output: (data) => this.handleOutput(data),
      error: (err) => {
        this.error = err instanceof Error ? err : new Error(String(err));
      },
    });
    this.decoder.configure(config);
  }

  static async create(
    config: AudioDecoderConfig,
    onBlock: (planes: Float32Array[], frames: number) => void,
  ): Promise<AacStream> {
    if (typeof AudioDecoder === "undefined") {
      throw new Error("AUDIO_DECODER_UNAVAILABLE");
    }
    let support: AudioDecoderSupport | null = null;
    try {
      support = await AudioDecoder.isConfigSupported(config);
    } catch {
      support = null;
    }
    if (support && support.supported === false) {
      throw new Error("AUDIO_DECODER_UNSUPPORTED");
    }
    return new AacStream(config, onBlock);
  }

  private ensureCapacity(frames: number, channels: number): void {
    if (this.capacity >= frames && this.planes.length === channels) return;
    this.capacity = Math.max(frames, 2048);
    this.planes = Array.from({ length: channels }, () => new Float32Array(this.capacity));
  }

  private handleOutput(data: AudioData): void {
    try {
      const frames = data.numberOfFrames;
      const channels = data.numberOfChannels;
      this.ensureCapacity(frames, channels);
      for (let channel = 0; channel < channels; channel++) {
        data.copyTo(this.planes[channel]!, {
          planeIndex: channel,
          format: "f32-planar",
        });
      }
      this.onBlock(this.planes, frames);
    } finally {
      data.close();
    }
  }

  push(data: Uint8Array, timestampUs: number, durationUs: number): void {
    if (this.error) throw this.error;
    this.decoder.decode(
      new EncodedAudioChunk({
        type: "key",
        timestamp: timestampUs,
        duration: durationUs,
        data,
      }),
    );
  }

  get pressure(): number {
    return this.decoder.decodeQueueSize;
  }

  async waitBelow(threshold: number): Promise<void> {
    while (this.decoder.decodeQueueSize > threshold) {
      if (this.error) throw this.error;
      await new Promise<void>((resolve) => {
        const done = () => {
          this.decoder.removeEventListener("dequeue", done);
          resolve();
        };
        this.decoder.addEventListener("dequeue", done);
        // Safety net: some engines may not fire dequeue reliably.
        setTimeout(done, 50);
      });
    }
  }

  async flush(): Promise<void> {
    await this.decoder.flush();
    if (this.error) throw this.error;
  }

  close(): void {
    try {
      if (this.decoder.state !== "closed") this.decoder.close();
    } catch {
      /* already closed */
    }
  }
}

export class M4aSource implements PcmSource {
  readonly info: DecodeInfo;
  private readonly config: AudioDecoderConfig;

  private constructor(
    private readonly file: Blob,
    private readonly index: M4aIndex,
  ) {
    this.info = {
      container: "m4a",
      codec: index.codec,
      sampleRate: index.sampleRate,
      channels: index.channels,
      durationSec: index.durationSec,
      sizeBytes: file.size,
      hardwareDecode: true,
    };
    this.config = {
      codec: index.codec,
      sampleRate: index.sampleRate,
      numberOfChannels: index.channels,
      description: index.description,
    };
  }

  static async create(file: Blob): Promise<M4aSource> {
    if (typeof AudioDecoder === "undefined") {
      throw new Error("AUDIO_DECODER_UNAVAILABLE");
    }
    const index = await buildM4aIndex(file);
    return new M4aSource(file, index);
  }

  async scanEnergy(
    sink: (rmsDb: number, peakDb: number) => void,
    options: ScanOptions = {},
  ): Promise<ScanResult> {
    const { index } = this;
    const blockFrames = AAC_FRAME;
    const stream = await AacStream.create(this.config, (planes, frames) => {
      for (let offset = 0; offset < frames; offset += blockFrames) {
        const count = Math.min(blockFrames, frames - offset);
        const energy = blockEnergy(planes, offset, count);
        sink(energy.rmsDb, energy.peakDb);
      }
    });

    const batchBytes = 2 * 1024 * 1024;
    let i = 0;
    try {
      while (i < index.sampleCount) {
        abortIfNeeded(options.signal);
        const startOffset = index.offsets[i]!;
        let j = i;
        while (
          j + 1 < index.sampleCount &&
          index.offsets[j + 1]! + index.sizes[j + 1]! - startOffset <= batchBytes
        ) {
          j += 1;
        }
        const endOffset = index.offsets[j]! + index.sizes[j]!;
        const buffer = new Uint8Array(
          await this.file.slice(startOffset, endOffset).arrayBuffer(),
        );

        for (let k = i; k <= j; k++) {
          const relative = index.offsets[k]! - startOffset;
          const data = buffer.subarray(relative, relative + index.sizes[k]!);
          stream.push(
            data,
            Math.round(index.times[k]! * 1e6),
            Math.round(index.frameSec * 1e6),
          );
          if (stream.pressure > 24) await stream.waitBelow(8);
        }

        i = j + 1;
        options.onProgress?.(index.times[Math.min(i, index.sampleCount - 1)] ?? 0);
      }

      await stream.flush();
    } catch (error) {
      stream.close();
      throw error;
    }
    stream.close();

    return {
      frameSec: index.frameSec,
      sampleRate: index.sampleRate,
      channels: index.channels,
    };
  }

  async readRange(
    startSec: number,
    endSec: number,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ pcm: Float32Array; sampleRate: number }> {
    const { index } = this;
    const startSample = Math.max(0, findSample(index.times, Math.max(0, startSec)) - 1);
    const lastSample = Math.min(
      index.sampleCount - 1,
      findSample(index.times, endSec),
    );
    if (lastSample < startSample) {
      return { pcm: new Float32Array(0), sampleRate: index.sampleRate };
    }

    const readStart = index.offsets[startSample]!;
    const readEnd = index.offsets[lastSample]! + index.sizes[lastSample]!;
    const buffer = new Uint8Array(
      await this.file.slice(readStart, readEnd).arrayBuffer(),
    );

    const sampleRate = index.sampleRate;
    const startTime = index.times[startSample]!;
    const expected = Math.ceil((endSec - startTime) * sampleRate) + 4096;
    const output = new Float32Array(Math.max(expected, 4096));
    let mono = new Float32Array(8192);
    let written = 0;

    const stream = await AacStream.create(this.config, (planes, frames) => {
      const channels = planes.length;
      if (mono.length < frames) {
        // Decoder batching beyond one AAC frame: grow instead of dropping audio.
        mono = new Float32Array(frames * 2);
      }
      mono.fill(0, 0, frames);
      for (let c = 0; c < channels; c++) {
        const plane = planes[c]!;
        for (let i = 0; i < frames; i++) mono[i] += plane[i]!;
      }
      const scale = 1 / channels;
      const n = Math.min(frames, output.length - written);
      if (n <= 0) return;
      for (let i = 0; i < n; i++) output[written + i] = mono[i]! * scale;
      written += n;
    });

    try {
      for (let k = startSample; k <= lastSample; k++) {
        abortIfNeeded(options.signal);
        const relative = index.offsets[k]! - readStart;
        const data = buffer.subarray(relative, relative + index.sizes[k]!);
        stream.push(
          data,
          Math.round(index.times[k]! * 1e6),
          Math.round(index.frameSec * 1e6),
        );
        if (stream.pressure > 24) await stream.waitBelow(8);
      }
      await stream.flush();
    } finally {
      stream.close();
    }

    return { pcm: output.subarray(0, written), sampleRate };
  }

  close(): void {
    /* nothing retained */
  }
}

function findSample(times: Float32Array, time: number): number {
  let low = 0;
  let high = times.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (times[mid]! < time) low = mid + 1;
    else high = mid;
  }
  return low;
}
