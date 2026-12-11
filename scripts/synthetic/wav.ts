/**
 * Minimal streaming 16-bit PCM WAV writer.
 *
 * The frame count is known before synthesis starts, so the RIFF/data sizes are
 * exact and the header can be emitted in one shot. No seeking is required.
 *
 * Layout (little-endian, 44-byte canonical header):
 *   "RIFF" <fileSize-8> "WAVE"
 *   "fmt " 16  PCM=1  channels  sampleRate  byteRate  blockAlign  bits=16
 *   "data" <dataBytes>
 */

export const WAV_HEADER_BYTES = 44;

export interface WavFormat {
  sampleRate: number;
  channels: number;
  totalFrames: number;
}

export function encodeWavHeader(format: WavFormat): Buffer {
  const { sampleRate, channels, totalFrames } = format;
  if (channels !== 1 && channels !== 2) {
    throw new Error(`WAV writer supports 1 or 2 channels, got ${channels}`);
  }
  const dataBytes = totalFrames * channels * 2;
  if (dataBytes > 0xffffffff - WAV_HEADER_BYTES) {
    throw new Error(
      `WAV file would exceed 4 GiB (${dataBytes} data bytes); use --format m4a or split the file`,
    );
  }
  const header = Buffer.alloc(WAV_HEADER_BYTES);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16); // fmt chunk size
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 2, 28); // byte rate
  header.writeUInt16LE(channels * 2, 32); // block align
  header.writeUInt16LE(16, 34); // bits per sample
  header.write("data", 36, "ascii");
  header.writeUInt32LE(dataBytes, 40);
  return header;
}

/**
 * Float32 [-1, 1] -> interleaved 16-bit little-endian Buffer.
 *
 * On macOS (and every platform Node supports here) typed arrays are
 * little-endian, so the Int16Array can be exposed as a Buffer without a copy.
 */
export function pcmToInt16Buffer(pcm: Float32Array): Buffer {
  const out = new Int16Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) {
    let sample = Math.round(pcm[i] * 32767);
    if (sample > 32767) sample = 32767;
    else if (sample < -32768) sample = -32768;
    out[i] = sample;
  }
  return Buffer.from(out.buffer, out.byteOffset, out.byteLength);
}
