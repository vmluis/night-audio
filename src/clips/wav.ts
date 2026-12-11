/**
 * WAV encoder for clip export.
 *
 * WAV 16-bit PCM is the pragmatic choice on iOS: every app can play it, the
 * Share Sheet accepts it as a File, and encoding costs milliseconds. AAC would
 * be smaller but needs an encoder that is not reliably available, and the
 * original audio is already compressed on disk.
 */

export function encodeWav(pcm: Float32Array, sampleRate: number): Blob {
  const channels = 1;
  const bytesPerSample = 2;
  const dataLength = pcm.length * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataLength);
  const view = new DataView(buffer);

  const writeString = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };

  writeString(0, "RIFF");
  view.setUint32(4, 36 + dataLength, true);
  writeString(8, "WAVE");
  writeString(12, "fmt ");
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // format = PCM
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * bytesPerSample, true);
  view.setUint16(32, channels * bytesPerSample, true);
  view.setUint16(34, 16, true);
  writeString(36, "data");
  view.setUint32(40, dataLength, true);

  let offset = 44;
  for (let i = 0; i < pcm.length; i++) {
    const sample = pcm[i]!;
    const clamped = sample > 1 ? 1 : sample < -1 ? -1 : sample;
    // Round-to-nearest; tiny triangle dither would cost more than it helps here.
    view.setInt16(offset, (clamped * 32767) | 0, true);
    offset += 2;
  }

  return new Blob([buffer], { type: "audio/wav" });
}

export function wavFileName(prefix: string, startSec: number): string {
  const hours = Math.floor(startSec / 3600);
  const minutes = Math.floor((startSec % 3600) / 60);
  const seconds = Math.floor(startSec % 60);
  const stamp = [hours, minutes, seconds]
    .map((value) => String(value).padStart(2, "0"))
    .join("-");
  return `${prefix}-${stamp}.wav`;
}
