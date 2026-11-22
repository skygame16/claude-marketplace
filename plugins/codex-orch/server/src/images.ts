import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const THREAD = /^[0-9a-f-]{36}$/;
const FILE = /^[A-Za-z0-9._-]+\.(png|jpe?g|webp)$/;
export interface ImageThread { thread: string; images: { name: string; size: number; mtime: number }[] }
let cache: { root: string; until: number; threads: ImageThread[] } | undefined;
const rootPath = () => path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "generated_images");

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
          if (!FILE.test(name) || name.includes("..")) continue;
          try {
            const stat = fs.lstatSync(safeFile(thread, name));
            images.push({ name, size: stat.size, mtime: stat.mtimeMs });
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
