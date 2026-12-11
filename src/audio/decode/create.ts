import type { PcmSource } from "./source";
import { UnsupportedAudioError } from "./source";
import { M4aSource } from "./m4a";
import { Mp3Source } from "./mp3";
import { WavSource } from "./wav";

export type ContainerKind = "m4a" | "wav" | "mp3" | "unknown";

const EXTENSIONS: Record<string, ContainerKind> = {
  m4a: "m4a",
  mp4: "m4a",
  aac: "m4a",
  wav: "wav",
  wave: "wav",
  mp3: "mp3",
  mpeg: "mp3",
};

export function webCodecsAvailable(): boolean {
  return typeof AudioDecoder !== "undefined";
}

export async function detectContainer(file: Blob & { name?: string }): Promise<ContainerKind> {
  const head = new Uint8Array(await file.slice(0, 16).arrayBuffer());
  if (head.length >= 12) {
    const four = (offset: number) => String.fromCharCode(...head.slice(offset, offset + 4));
    if (four(0) === "RIFF" && four(8) === "WAVE") return "wav";
    if (four(4) === "ftyp") return "m4a";
    if (four(0) === "ID3") return "mp3";
    if (head[0] === 0xff && (head[1]! & 0xe0) === 0xe0) return "mp3";
  }
  const name = file.name?.toLowerCase() ?? "";
  const extension = name.slice(name.lastIndexOf(".") + 1);
  return EXTENSIONS[extension] ?? "unknown";
}

export const M4A_UNSUPPORTED_MESSAGE =
  "This version of Safari cannot decode M4A incrementally. " +
  "The WebCodecs audio decoder needs iOS 26 or later. " +
  "On an older iPhone, export the recording as WAV, or run the app on a newer device.";

export async function createPcmSource(file: File): Promise<PcmSource> {
  const kind = await detectContainer(file);
  switch (kind) {
    case "wav":
      return WavSource.create(file);
    case "mp3":
      return Mp3Source.create(file);
    case "m4a": {
      if (!webCodecsAvailable()) {
        throw new UnsupportedAudioError("AUDIO_DECODER_UNAVAILABLE", M4A_UNSUPPORTED_MESSAGE);
      }
      try {
        return await M4aSource.create(file);
      } catch (error) {
        const message = (error as Error).message;
        if (message === "AUDIO_DECODER_UNAVAILABLE") {
          throw new UnsupportedAudioError("AUDIO_DECODER_UNAVAILABLE", M4A_UNSUPPORTED_MESSAGE);
        }
        if (message === "AUDIO_DECODER_UNSUPPORTED") {
          throw new UnsupportedAudioError(
            "AAC_UNSUPPORTED",
            "This device's browser cannot decode this AAC profile. " +
              "Try exporting as WAV, or use a recording made at 48 kHz stereo.",
          );
        }
        throw error;
      }
    }
    default:
      throw new UnsupportedAudioError(
        "UNKNOWN_CONTAINER",
        "Unsupported audio file. Use M4A, WAV or MP3.",
      );
  }
}
