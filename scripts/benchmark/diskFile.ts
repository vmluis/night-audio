import { closeSync, openSync, readSync, statSync } from "node:fs";

/**
 * A Blob look-alike backed by a file on disk.
 *
 * The browser sources only need `size`, `slice(start, end).arrayBuffer()` and
 * `name`, which lets the exact same analysis code run in Node without ever
 * loading a multi-hundred-MB recording into RAM.
 */
export class DiskFile {
  readonly size: number;
  readonly lastModified: number;
  readonly name: string;

  constructor(readonly path: string, name = path.split("/").pop() ?? path) {
    const stat = statSync(path);
    this.size = stat.size;
    this.lastModified = stat.mtimeMs;
    this.name = name;
  }

  slice(start: number, end = this.size): { arrayBuffer: () => Promise<ArrayBuffer> } {
    const from = Math.max(0, Math.min(start, this.size));
    const to = Math.max(from, Math.min(end, this.size));
    return {
      arrayBuffer: async () => this.read(from, to),
    };
  }

  private read(from: number, to: number): ArrayBuffer {
    const length = to - from;
    const buffer = Buffer.allocUnsafe(length);
    const fd = openSync(this.path, "r");
    try {
      let offset = 0;
      while (offset < length) {
        const read = readSync(fd, buffer, offset, length - offset, from + offset);
        if (read <= 0) break;
        offset += read;
      }
      return buffer.buffer.slice(
        buffer.byteOffset,
        buffer.byteOffset + offset,
      ) as ArrayBuffer;
    } finally {
      closeSync(fd);
    }
  }

  asBlob(): Blob {
    return this as unknown as Blob;
  }
}
