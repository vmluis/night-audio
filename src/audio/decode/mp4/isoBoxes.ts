/**
 * Minimal ISO-BMFF (MP4/M4A) box reader.
 *
 * We deliberately do not use a full demuxer for long files: a 9 hour Voice
 * Memos export has ~1.5 million AAC frames, and libraries that materialise one
 * JS object per sample cost hundreds of MB. Here we read only the `moov` box
 * and turn the sample tables into flat typed arrays.
 */

export interface BoxNode {
  type: string;
  /** Offset of the box inside the buffer that was parsed. */
  offset: number;
  /** Total box size in bytes, including the header. */
  size: number;
  /** Size of the header (8 or 16 bytes, or 0 if the box is incomplete). */
  header: number;
}

const CONTAINERS = new Set([
  "moov",
  "trak",
  "mdia",
  "minf",
  "stbl",
  "edts",
  "udta",
  "dinf",
  "moof",
  "traf",
  "mvex",
  "ilst",
]);

function u32(view: DataView, offset: number): number {
  return view.getUint32(offset, false);
}

function u64(view: DataView, offset: number): number {
  const high = view.getUint32(offset, false);
  const low = view.getUint32(offset + 4, false);
  return high * 2 ** 32 + low;
}

function readType(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset]!,
    bytes[offset + 1]!,
    bytes[offset + 2]!,
    bytes[offset + 3]!,
  );
}

export function parseBoxes(
  bytes: Uint8Array,
  start = 0,
  end = bytes.length,
): BoxNode[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const boxes: BoxNode[] = [];
  let cursor = start;
  while (cursor + 8 <= end) {
    let size = u32(view, cursor);
    const type = readType(bytes, cursor + 4);
    let header = 8;
    if (size === 1) {
      if (cursor + 16 > end) break;
      size = u64(view, cursor + 8);
      header = 16;
    } else if (size === 0) {
      size = end - cursor;
    }
    if (size < header || cursor + size > end) {
      // Incomplete or corrupt box: stop rather than mis-parse.
      break;
    }
    boxes.push({ type, offset: cursor, size, header });
    cursor += size;
  }
  return boxes;
}

export function findBox(bytes: Uint8Array, boxes: BoxNode[], type: string): BoxNode | undefined {
  return boxes.find((box) => box.type === type);
}

export function childrenOf(bytes: Uint8Array, box: BoxNode): BoxNode[] {
  if (!CONTAINERS.has(box.type)) return [];
  return parseBoxes(bytes, box.offset + box.header, box.offset + box.size);
}

/** Depth-first search for the first box of a type inside a container chain. */
export function findPath(
  bytes: Uint8Array,
  boxes: BoxNode[],
  path: string[],
): BoxNode | undefined {
  let current = boxes;
  let found: BoxNode | undefined;
  for (const type of path) {
    found = current.find((box) => box.type === type);
    if (!found) return undefined;
    current = childrenOf(bytes, found);
  }
  return found;
}

export function boxPayload(bytes: Uint8Array, box: BoxNode): Uint8Array {
  return bytes.subarray(box.offset + box.header, box.offset + box.size);
}

export function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export interface MovieHeader {
  timescale: number;
  durationSec: number;
}

export function parseMovieHeader(bytes: Uint8Array): MovieHeader | null {
  const boxes = parseBoxes(bytes);
  const moov = findBox(bytes, boxes, "moov");
  if (!moov) return null;
  const mvhd = findBox(bytes, childrenOf(bytes, moov), "mvhd");
  if (!mvhd) return null;
  const view = viewOf(bytes);
  const version = bytes[mvhd.offset + mvhd.header]!;
  const base = mvhd.offset + mvhd.header + 4;
  if (version === 1) {
    const timescale = u32(view, base + 16);
    const duration = u64(view, base + 20);
    return {
      timescale,
      durationSec: timescale ? duration / timescale : 0,
    };
  }
  const timescale = u32(view, base + 8);
  const duration = u32(view, base + 12);
  return {
    timescale,
    durationSec: timescale ? duration / timescale : 0,
  };
}

// ---------------------------------------------------------------------------
// esds / AudioSpecificConfig
// ---------------------------------------------------------------------------

interface Descriptor {
  tag: number;
  data: Uint8Array;
  children: Descriptor[];
}

function parseDescriptors(bytes: Uint8Array, offset: number): Descriptor[] {
  const out: Descriptor[] = [];
  let cursor = offset;
  while (cursor + 2 <= bytes.length) {
    const tag = bytes[cursor]!;
    if (tag === 0) break;
    cursor += 1;
    let length = 0;
    let count = 0;
    while (cursor < bytes.length && count < 4) {
      const byte = bytes[cursor++]!;
      length = (length << 7) | (byte & 0x7f);
      count += 1;
      if ((byte & 0x80) === 0) break;
    }
    if (cursor + length > bytes.length) break;
    const data = bytes.subarray(cursor, cursor + length);
    out.push({ tag, data, children: parseDescriptors(data, descriptorHeaderEnd(tag, data)) });
    cursor += length;
  }
  return out;
}

/** Where the child descriptors start inside a descriptor payload. */
function descriptorHeaderEnd(tag: number, data: Uint8Array): number {
  switch (tag) {
    case 0x03: {
      // ES_Descriptor: ES_ID(2) + flags(1) + optional fields
      if (data.length < 3) return data.length;
      const flags = data[2]!;
      let offset = 3;
      if (flags & 0x80) offset += 2; // dependsOn_ES_ID
      if (flags & 0x40) {
        if (offset < data.length) offset += 1 + (data[offset] ?? 0); // URL
      }
      if (flags & 0x20) offset += 2; // OCR_ES_Id
      return Math.min(offset, data.length);
    }
    case 0x04:
      // DecoderConfigDescriptor: oti(1) streamType(1) bufferSize(3)
      // maxBitrate(4) avgBitrate(4)
      return Math.min(13, data.length);
    default:
      return data.length;
  }
}

function findDescriptor(
  descriptors: Descriptor[],
  tag: number,
): Descriptor | undefined {
  for (const descriptor of descriptors) {
    if (descriptor.tag === tag) return descriptor;
    const nested = findDescriptor(descriptor.children, tag);
    if (nested) return nested;
  }
  return undefined;
}

export interface AudioSpecificConfig {
  /** MPEG-4 Audio Object Type (2 = AAC-LC, 5 = SBR/HE-AAC, 29 = PS). */
  objectType: number;
  sampleRate: number;
  channels: number;
  codec: string;
}

const SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025,
  8000, 7350,
];

export function parseAudioSpecificConfig(
  bytes: Uint8Array,
): AudioSpecificConfig | null {
  if (bytes.length < 2) return null;
  let bit = 0;
  const readBits = (count: number): number => {
    let value = 0;
    for (let i = 0; i < count; i++) {
      const byteIndex = (bit + i) >> 3;
      if (byteIndex >= bytes.length) return value;
      const b = bytes[byteIndex]!;
      const bitInByte = 7 - ((bit + i) & 7);
      value = (value << 1) | ((b >> bitInByte) & 1);
    }
    bit += count;
    return value;
  };

  let objectType = readBits(5);
  if (objectType === 31) objectType = 32 + readBits(6);

  let frequencyIndex = readBits(4);
  let sampleRate =
    frequencyIndex === 0xf
      ? readBits(24)
      : (SAMPLE_RATES[frequencyIndex] ?? 0);

  const channelConfig = readBits(4);
  let channels = channelConfig === 0 ? 2 : channelConfig;

  // HE-AAC (SBR) signals an extension object type; the output rate doubles.
  const extension = objectType === 5 || objectType === 29;
  if (extension) {
    const extFrequencyIndex = readBits(4);
    if (extFrequencyIndex === 0xf) sampleRate = readBits(24);
    else if (SAMPLE_RATES[extFrequencyIndex]) sampleRate = SAMPLE_RATES[extFrequencyIndex]!;
    if (channelConfig === 0) channels = 2;
  }

  let codec = "mp4a.40.2";
  if (objectType === 5) codec = "mp4a.40.5";
  else if (objectType === 29) codec = "mp4a.40.29";
  else if (objectType !== 2) codec = `mp4a.40.${objectType}`;

  return { objectType, sampleRate, channels, codec };
}

export interface SampleDescription {
  codec: string;
  sampleRate: number;
  channels: number;
  /** AudioSpecificConfig bytes, used as WebCodecs `description`. */
  description?: Uint8Array;
}

export function parseStsdSampleEntry(
  bytes: Uint8Array,
  stsd: BoxNode,
): SampleDescription | null {
  // stsd: 4 bytes version/flags, 4 bytes entry_count, then sample entries.
  const base = stsd.offset + stsd.header + 8;
  const entries = parseBoxes(bytes, base, stsd.offset + stsd.size);
  const entry = entries[0];
  if (!entry) return null;

  const view = viewOf(bytes);
  const entryPayload = entry.offset + 8; // skip size+type
  const version = view.getUint16(entryPayload + 8);
  // AudioSampleEntry: reserved[6], data_ref_index(2), version(2), revision(2),
  // vendor(4), channelcount(2), samplesize(2), pre_defined(2), reserved(2),
  // samplerate(4 as 16.16)
  const channels = view.getUint16(entryPayload + 16);
  const sampleRate = view.getUint32(entryPayload + 24) >>> 16;

  let childStart = entryPayload + 28;
  if (version === 1) childStart += 16;
  else if (version === 2) childStart += 36;

  const children = parseBoxes(bytes, childStart, entry.offset + entry.size);
  let esds = children.find((box) => box.type === "esds");
  if (!esds) {
    // QuickTime can nest the esds inside a 'wave' box.
    const wave = children.find((box) => box.type === "wave");
    if (wave) {
      const waveChildren = parseBoxes(bytes, wave.offset + wave.header, wave.offset + wave.size);
      esds = waveChildren.find((box) => box.type === "esds");
    }
  }

  if (!esds) {
    return {
      codec: "mp4a.40.2",
      sampleRate: sampleRate || 48000,
      channels: channels || 1,
    };
  }

  const payload = boxPayload(bytes, esds);
  const descriptors = parseDescriptors(payload, 4); // skip version/flags
  const specific = findDescriptor(descriptors, 0x05);
  if (!specific) {
    return { codec: "mp4a.40.2", sampleRate: sampleRate || 48000, channels: channels || 1 };
  }

  const config = parseAudioSpecificConfig(specific.data);
  return {
    codec: config?.codec ?? "mp4a.40.2",
    sampleRate: config?.sampleRate || sampleRate || 48000,
    channels: config?.channels || channels || 1,
    description: specific.data.slice(),
  };
}
