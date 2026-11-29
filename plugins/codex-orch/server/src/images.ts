import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const THREAD = /^[0-9a-f-]{36}$/;
const FILE = /^[A-Za-z0-9._-]+\.(png|jpe?g|webp)$/;
type ImageFormat = "png" | "jpeg" | "webp";
type Dimensions = { width: number; height: number };
type ImageEntry = { name: string; size: number; mtime: number; format: ImageFormat } & Partial<Dimensions>;
export interface ImageThread { thread: string; images: ImageEntry[] }

const MAX_HEADER_SIZE = 64 * 1024;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
const dimensionsCache = new Map<string, { mtime: number; size: number; dimensions: Dimensions | undefined }>();
let cache: { root: string; until: number; threads: ImageThread[] } | undefined;
const rootPath = () => path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "generated_images");

export function imageDimensions(buffer: Buffer, format: ImageFormat): Dimensions | undefined {
  if (format === "png") {
    if (buffer.length < 33 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE) ||
        buffer.readUInt32BE(8) !== 13 || buffer.toString("latin1", 12, 16) !== "IHDR") return;
    const width = buffer.readUInt32BE(16);
    const height = buffer.readUInt32BE(20);
    if (width && height && width <= 0x7fffffff && height <= 0x7fffffff) return { width, height };
    return;
  }

  if (format === "jpeg") {
    if (buffer.length < 2 || buffer.readUInt16BE(0) !== 0xffd8) return;
    let offset = 2;
    while (offset < buffer.length && buffer[offset] === 0xff) {
      while (offset < buffer.length && buffer[offset] === 0xff) offset++;
      if (offset === buffer.length) return;
      const marker = buffer[offset++];
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (marker === 0x00 || marker === 0xd8 || marker === 0xd9 || marker === 0xda ||
          offset + 2 > buffer.length) return;
      const length = buffer.readUInt16BE(offset);
      if (length < 2 || offset + length > buffer.length) return;
      if (JPEG_SOF.has(marker)) {
        if (length < 7) return;
        const height = buffer.readUInt16BE(offset + 3);
        const width = buffer.readUInt16BE(offset + 5);
        if (width && height) return { width, height };
        return;
      }
      offset += length;
    }
    return;
  }

  if (buffer.length < 20 || buffer.toString("latin1", 0, 4) !== "RIFF" ||
      buffer.toString("latin1", 8, 12) !== "WEBP") return;
  const chunkSize = buffer.readUInt32LE(16);
  if (12 + chunkSize + (chunkSize % 2) > buffer.readUInt32LE(4)) return;
  switch (buffer.toString("latin1", 12, 16)) {
    case "VP8 ": {
      if (chunkSize < 10 || buffer.length < 30 || (buffer[20] & 1) !== 0 ||
          buffer.readUIntBE(23, 3) !== 0x9d012a) return;
      const width = buffer.readUInt16LE(26) & 0x3fff;
      const height = buffer.readUInt16LE(28) & 0x3fff;
      if (width && height) return { width, height };
      return;
    }
    case "VP8L": {
      if (chunkSize < 5 || buffer.length < 25 || buffer[20] !== 0x2f) return;
      const bits = buffer.readUInt32LE(21);
      if (bits >>> 29) return;
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    case "VP8X":
      if (chunkSize !== 10 || buffer.length < 30) return;
      return { width: buffer.readUIntLE(24, 3) + 1, height: buffer.readUIntLE(27, 3) + 1 };
  }
}

function readDimensions(file: string, stat: fs.Stats, format: ImageFormat): Dimensions | undefined {
  const cached = dimensionsCache.get(file);
  if (cached?.mtime === stat.mtimeMs && cached.size === stat.size) return cached.dimensions;

  let dimensions: Dimensions | undefined;
  try {
    const buffer = Buffer.alloc(Math.min(MAX_HEADER_SIZE, stat.size));
    const fd = fs.openSync(file, "r");
    try {
      let offset = 0;
      while (offset < buffer.length) {
        const bytesRead = fs.readSync(fd, buffer, offset, buffer.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      if (offset === buffer.length) dimensions = imageDimensions(buffer, format);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Une erreur de lecture laisse l’image visible sans dimensions.
    dimensions = undefined;
  }
  dimensionsCache.set(file, { mtime: stat.mtimeMs, size: stat.size, dimensions });
  return dimensions;
}

// Check every component below the configured home; never follow a generated-images symlink.
function safeFile(thread?: string, name?: string): string {
  const root = rootPath();
  if (thread !== undefined && !THREAD.test(thread) || name !== undefined && (!FILE.test(name) || name.includes(".."))) throw Error("Image invalide");
  let current = root;
  const parts = [thread, name].filter((part): part is string => part !== undefined);
  for (const part of [undefined, ...parts]) {
    if (part !== undefined) current = path.resolve(current, part);
    if (current !== root && !current.startsWith(root + path.sep)) throw Error("Image invalide");
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink() || (part === name && name !== undefined ? !stat.isFile() : !stat.isDirectory())) throw Error("Image invalide");
  }
  return current;
}

export function listImageThreads(): ImageThread[] {
  const root = rootPath();
  if (cache?.root === root && cache.until > Date.now()) return cache.threads;
  const threads: ImageThread[] = [];
  try {
    for (const thread of fs.readdirSync(safeFile())) {
      if (!THREAD.test(thread)) continue;
      try {
        const images: ImageThread["images"] = [];
        for (const name of fs.readdirSync(safeFile(thread))) {
          const extension = FILE.exec(name)?.[1];
          if (!extension || name.includes("..")) continue;
          try {
            const file = safeFile(thread, name);
            const stat = fs.lstatSync(file);
            const format = (extension === "jpg" ? "jpeg" : extension) as ImageFormat;
            images.push({ name, size: stat.size, mtime: stat.mtimeMs, format, ...readDimensions(file, stat, format) });
          } catch { /* absent, symlink or unreadable */ }
        }
        images.sort((a, b) => b.mtime - a.mtime || a.name.localeCompare(b.name));
        if (images.length) threads.push({ thread, images });
      } catch { /* ignore symlink directories */ }
    }
  } catch { /* missing generated_images is an empty library */ }
  threads.sort((a, b) => b.images[0].mtime - a.images[0].mtime || a.thread.localeCompare(b.thread));
  cache = { root, until: Date.now() + 10_000, threads };
  return threads;
}

export function readImage(thread: string, name: string) {
  const file = safeFile(thread, name);
  const data = fs.readFileSync(file);
  const types: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp" };
  return { data, type: types[path.extname(name).slice(1)] };
}
