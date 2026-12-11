import {
  childrenOf,
  findBox,
  findPath,
  parseBoxes,
  parseMovieHeader,
  parseStsdSampleEntry,
  viewOf,
  type BoxNode,
  type SampleDescription,
} from "./isoBoxes";

/**
 * Random-access index over an M4A file's audio samples.
 *
 * All arrays are flat and typed: for a 9 hour recording this is ~24 MB, versus
 * hundreds of MB if every sample were a JavaScript object.
 */
export interface M4aIndex {
  durationSec: number;
  timescale: number;
  sampleRate: number;
  channels: number;
  codec: string;
  description?: Uint8Array;
  sampleCount: number;
  /** Absolute byte offset of each sample in the file. */
  offsets: Float64Array;
  sizes: Uint32Array;
  /** Presentation time of each sample, seconds. */
  times: Float32Array;
  /** Bytes per AAC frame (1024 / sampleRate), used as the energy frame length. */
  frameSec: number;
}

async function readAt(file: Blob, offset: number, length: number): Promise<Uint8Array> {
  const end = Math.min(offset + length, file.size);
  const buffer = await file.slice(offset, end).arrayBuffer();
  return new Uint8Array(buffer);
}

async function readU32(file: Blob, offset: number): Promise<number> {
  const bytes = await readAt(file, offset, 8);
  if (bytes.length < 8) return 0;
  return viewOf(bytes).getUint32(0, false);
}

/** Find the `moov` box, whether it sits before or after `mdat`. */
async function locateMoov(
  file: Blob,
): Promise<{ offset: number; size: number } | null> {
  // Walk the top-level boxes by reading only their headers: a 9 hour file has
  // `mdat` in the hundreds of MB, which we must never load.
  let cursor = 0;
  let guard = 0;
  while (cursor + 8 <= file.size && guard < 64) {
    guard += 1;
    const header = await readAt(file, cursor, 16);
    if (header.length < 8) break;
    const view = viewOf(header);
    let size = view.getUint32(0, false);
    const type = String.fromCharCode(header[4]!, header[5]!, header[6]!, header[7]!);
    let headerSize = 8;
    if (size === 1) {
      if (header.length < 16) break;
      size = view.getUint32(8, false) * 2 ** 32 + view.getUint32(12, false);
      headerSize = 16;
    } else if (size === 0) {
      size = file.size - cursor;
    }

    if (type === "moov") {
      if (size < headerSize || cursor + size > file.size) break;
      return { offset: cursor, size };
    }
    if (size < headerSize) break;
    cursor += size;
  }

  // Last resort: scan the tail byte-by-byte for a plausible moov header.
  const tailLength = Math.min(file.size, 64 * 1024 * 1024);
  const tailStart = file.size - tailLength;
  const tail = await readAt(file, tailStart, tailLength);
  for (let i = tail.length - 8; i >= 0; i -= 1) {
    if (
      tail[i + 4] === 0x6d &&
      tail[i + 5] === 0x6f &&
      tail[i + 6] === 0x6f &&
      tail[i + 7] === 0x76
    ) {
      const view = viewOf(tail);
      const size = view.getUint32(i, false);
      if (size >= 8 && i + size <= tail.length) {
        return { offset: tailStart + i, size };
      }
    }
  }
  return null;
}

function u16(bytes: Uint8Array, offset: number): number {
  return viewOf(bytes).getUint16(offset, false);
}
function u32(bytes: Uint8Array, offset: number): number {
  return viewOf(bytes).getUint32(offset, false);
}

interface StscEntry {
  firstChunk: number;
  samplesPerChunk: number;
}

function parseStts(bytes: Uint8Array, box: BoxNode): { count: number; delta: number }[] {
  const base = box.offset + box.header;
  const count = u32(bytes, base + 4);
  const entries: { count: number; delta: number }[] = [];
  let cursor = base + 8;
  for (let i = 0; i < count; i++, cursor += 8) {
    entries.push({ count: u32(bytes, cursor), delta: u32(bytes, cursor + 4) });
  }
  return entries;
}

function parseStsc(bytes: Uint8Array, box: BoxNode): StscEntry[] {
  const base = box.offset + box.header;
  const count = u32(bytes, base + 4);
  const entries: StscEntry[] = [];
  let cursor = base + 8;
  for (let i = 0; i < count; i++, cursor += 12) {
    entries.push({
      firstChunk: u32(bytes, cursor),
      samplesPerChunk: u32(bytes, cursor + 4),
    });
  }
  return entries;
}

export async function buildM4aIndex(file: Blob): Promise<M4aIndex> {
  const moovLocation = await locateMoov(file);
  if (!moovLocation) {
    throw new Error("This file has no readable MP4 header (moov box).");
  }

  const moovBytes = await readAt(file, moovLocation.offset, moovLocation.size);
  const top = parseBoxes(moovBytes);
  const moov = findBox(moovBytes, top, "moov");
  if (!moov) throw new Error("Corrupt MP4: missing moov.");

  const movieHeader = parseMovieHeader(moovBytes);
  const tracks = childrenOf(moovBytes, moov).filter((box) => box.type === "trak");

  let chosen: {
    trak: BoxNode;
    stbl: BoxNode;
    mdhdTimescale: number;
    mdhdDuration: number;
    description: SampleDescription;
  } | null = null;

  for (const trak of tracks) {
    const mdia = findBox(moovBytes, childrenOf(moovBytes, trak), "mdia");
    if (!mdia) continue;
    const mdiaChildren = childrenOf(moovBytes, mdia);
    const hdlr = findBox(moovBytes, mdiaChildren, "hdlr");
    if (!hdlr) continue;
    const handler = String.fromCharCode(
      moovBytes[hdlr.offset + hdlr.header + 8]!,
      moovBytes[hdlr.offset + hdlr.header + 9]!,
      moovBytes[hdlr.offset + hdlr.header + 10]!,
      moovBytes[hdlr.offset + hdlr.header + 11]!,
    );
    if (handler !== "soun") continue;

    const minf = findBox(moovBytes, mdiaChildren, "minf");
    if (!minf) continue;
    const stbl = findPath(moovBytes, childrenOf(moovBytes, minf), ["stbl"]);
    if (!stbl) continue;
    const stblChildren = childrenOf(moovBytes, stbl);
    const stsd = findBox(moovBytes, stblChildren, "stsd");
    if (!stsd) continue;
    const description = parseStsdSampleEntry(moovBytes, stsd);
    if (!description) continue;

    const mdhd = findBox(moovBytes, mdiaChildren, "mdhd");
    let mdhdTimescale = movieHeader?.timescale ?? description.sampleRate;
    let mdhdDuration = 0;
    if (mdhd) {
      const version = moovBytes[mdhd.offset + mdhd.header]!;
      const base = mdhd.offset + mdhd.header + 4;
      if (version === 1) {
        mdhdTimescale = u32(moovBytes, base + 16);
        mdhdDuration =
          viewOf(moovBytes).getUint32(base + 20) * 2 ** 32 +
          viewOf(moovBytes).getUint32(base + 24);
      } else {
        mdhdTimescale = u32(moovBytes, base + 8);
        mdhdDuration = u32(moovBytes, base + 12);
      }
    }

    chosen = { trak, stbl, mdhdTimescale, mdhdDuration, description };
    break;
  }

  if (!chosen) throw new Error("No audio track found in this MP4/M4A file.");

  const stblChildren = childrenOf(moovBytes, chosen.stbl);
  const stsz = findBox(moovBytes, stblChildren, "stsz");
  const stsc = findBox(moovBytes, stblChildren, "stsc");
  const stts = findBox(moovBytes, stblChildren, "stts");
  const stco = findBox(moovBytes, stblChildren, "stco");
  const co64 = findBox(moovBytes, stblChildren, "co64");
  if (!stsz || !stsc || !stts || (!stco && !co64)) {
    throw new Error("Unsupported MP4 layout: missing sample tables.");
  }

  // --- sizes ---------------------------------------------------------------
  const szBase = stsz.offset + stsz.header;
  const constantSize = u32(moovBytes, szBase + 4);
  const sampleCount = u32(moovBytes, szBase + 8);
  if (sampleCount <= 0) throw new Error("The audio track has no samples.");
  if (sampleCount > 40_000_000) throw new Error("Audio track is implausibly large.");

  const sizes = new Uint32Array(sampleCount);
  if (constantSize !== 0) {
    sizes.fill(constantSize);
  } else {
    const view = viewOf(moovBytes);
    for (let i = 0; i < sampleCount; i++) {
      sizes[i] = view.getUint32(szBase + 12 + i * 4, false);
    }
  }

  // --- chunk offsets -------------------------------------------------------
  const chunkOffsets: Float64Array = co64
    ? (() => {
        const base = co64.offset + co64.header;
        const count = u32(moovBytes, base + 4);
        const out = new Float64Array(count);
        const view = viewOf(moovBytes);
        for (let i = 0; i < count; i++) {
          const high = view.getUint32(base + 8 + i * 8, false);
          const low = view.getUint32(base + 12 + i * 8, false);
          out[i] = high * 2 ** 32 + low;
        }
        return out;
      })()
    : (() => {
        const base = stco!.offset + stco!.header;
        const count = u32(moovBytes, base + 4);
        const out = new Float64Array(count);
        const view = viewOf(moovBytes);
        for (let i = 0; i < count; i++) {
          out[i] = view.getUint32(base + 8 + i * 4, false);
        }
        return out;
      })();

  // --- sample-to-chunk + sample sizes -> absolute offsets ------------------
  const stscEntries = parseStsc(moovBytes, stsc);
  const offsets = new Float64Array(sampleCount);
  const times = new Float32Array(sampleCount);

  const sttsEntries = parseStts(moovBytes, stts);
  let sttsIndex = 0;
  let sttsRemaining = sttsEntries[0]?.count ?? 0;
  let sttsDelta = sttsEntries[0]?.delta ?? 1024;
  let timeUnits = 0;

  let sampleIndex = 0;
  let chunkIndex = 0; // 0-based index into chunkOffsets
  for (let e = 0; e < stscEntries.length && sampleIndex < sampleCount; e++) {
    const entry = stscEntries[e]!;
    const nextFirst = stscEntries[e + 1]?.firstChunk ?? chunkOffsets.length + 1;
    const chunks = nextFirst - entry.firstChunk;
    for (let c = 0; c < chunks && sampleIndex < sampleCount; c++) {
      let byteOffset = chunkOffsets[chunkIndex] ?? 0;
      for (let s = 0; s < entry.samplesPerChunk && sampleIndex < sampleCount; s++) {
        offsets[sampleIndex] = byteOffset;
        byteOffset += sizes[sampleIndex]!;
        times[sampleIndex] = timeUnits / chosen.mdhdTimescale;
        sampleIndex += 1;
        while (sttsRemaining === 0 && sttsIndex + 1 < sttsEntries.length) {
          sttsIndex += 1;
          sttsRemaining = sttsEntries[sttsIndex]!.count;
          sttsDelta = sttsEntries[sttsIndex]!.delta;
        }
        sttsRemaining -= 1;
        timeUnits += sttsDelta;
      }
      chunkIndex += 1;
    }
  }

  if (sampleIndex !== sampleCount) {
    throw new Error(
      `Corrupt MP4 sample table (mapped ${sampleIndex} of ${sampleCount} samples).`,
    );
  }

  const durationSec =
    chosen.mdhdDuration > 0
      ? chosen.mdhdDuration / chosen.mdhdTimescale
      : (times[sampleCount - 1] ?? 0) + 1024 / chosen.description.sampleRate;

  return {
    durationSec,
    timescale: chosen.mdhdTimescale,
    sampleRate: chosen.description.sampleRate,
    channels: chosen.description.channels,
    codec: chosen.description.codec,
    description: chosen.description.description,
    sampleCount,
    offsets,
    sizes,
    times,
    frameSec: 1024 / chosen.description.sampleRate,
  };
}

/** Index of the first sample whose presentation time is >= time. */
export function findSampleAt(times: Float32Array, time: number): number {
  let low = 0;
  let high = times.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (times[mid]! < time) low = mid + 1;
    else high = mid;
  }
  return low;
}

export { u16, readAt };
