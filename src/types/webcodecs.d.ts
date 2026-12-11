/**
 * Minimal WebCodecs audio declarations.
 *
 * TypeScript's DOM lib does not ship WebCodecs yet, and we only use a small
 * slice of it. Safari exposes `AudioDecoder` from iOS 26; older versions must
 * take a different path, so every use is feature-detected.
 */

export {};

declare global {
  interface AudioDecoderConfig {
    codec: string;
    sampleRate: number;
    numberOfChannels: number;
    description?: BufferSource;
    bitrate?: number;
  }

  type AudioSampleFormat =
    | "u8"
    | "s16"
    | "s32"
    | "f32"
    | "u8-planar"
    | "s16-planar"
    | "s32-planar"
    | "f32-planar";

  interface AudioDataInit {
    format: AudioSampleFormat;
    sampleRate: number;
    numberOfFrames: number;
    numberOfChannels: number;
    timestamp: number;
    data: BufferSource;
  }

  interface AudioDataCopyToOptions {
    planeIndex: number;
    frameOffset?: number;
    frameCount?: number;
    format?: AudioSampleFormat;
  }

  interface AudioData {
    readonly format: AudioSampleFormat | null;
    readonly sampleRate: number;
    readonly numberOfFrames: number;
    readonly numberOfChannels: number;
    readonly duration: number;
    readonly timestamp: number;
    allocationSize(options: AudioDataCopyToOptions): number;
    copyTo(destination: BufferSource, options: AudioDataCopyToOptions): void;
    clone(): AudioData;
    close(): void;
  }

  interface EncodedAudioChunkInit {
    type: "key" | "delta";
    timestamp: number;
    duration?: number;
    data: BufferSource;
  }

  interface EncodedAudioChunk {
    readonly type: "key" | "delta";
    readonly timestamp: number;
    readonly duration: number | null;
    readonly byteLength: number;
    copyTo(destination: BufferSource): void;
  }

  const EncodedAudioChunk: {
    prototype: EncodedAudioChunk;
    new (init: EncodedAudioChunkInit): EncodedAudioChunk;
  };

  interface AudioDecoderInit {
    output: (data: AudioData) => void;
    error: (error: DOMException) => void;
  }

  interface AudioDecoderSupport {
    supported: boolean;
    config?: AudioDecoderConfig;
  }

  interface AudioDecoder {
    readonly state: "unconfigured" | "configured" | "closed";
    readonly decodeQueueSize: number;
    ondequeue: (() => void) | null;
    configure(config: AudioDecoderConfig): void;
    decode(chunk: EncodedAudioChunk): void;
    flush(): Promise<void>;
    reset(): void;
    close(): void;
    addEventListener(type: "dequeue", listener: () => void): void;
    removeEventListener(type: "dequeue", listener: () => void): void;
  }

  const AudioDecoder: {
    prototype: AudioDecoder;
    new (init: AudioDecoderInit): AudioDecoder;
    isConfigSupported(config: AudioDecoderConfig): Promise<AudioDecoderSupport>;
  };
}
