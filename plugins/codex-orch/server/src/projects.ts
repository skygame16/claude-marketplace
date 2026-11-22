import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { writeJsonAtomic } from "./atomic-file.ts";

export type ProjectKind = "rust" | "node" | "python" | "dotnet" | "go" | "web" | "docs" | "other";
export interface Project { key: string; name: string; root: string }
export interface IdentifiedProject extends Project { hue: number; mascot: number; kind: ProjectKind }

const cache = new Map<string, { project: Project; git: boolean }>();
const kindCache = new Map<string, ProjectKind>();
const mascotHues = [0, 35, 60, 140, 180, 215, 265, 320] as const;

function projectKind(root: string): ProjectKind {
  const saved = kindCache.get(root);
  if (saved) return saved;
  let entries: string[] = [];
  try { entries = fs.readdirSync(root); } catch { /* absent or unreadable roots are ordinary projects */ }
  const has = (name: string) => entries.includes(name);
  const kind: ProjectKind = has("Cargo.toml") ? "rust"
    : has("go.mod") ? "go"
      : entries.some((name) => /\.(csproj|sln)$/i.test(name)) ? "dotnet"
        : ["pyproject.toml", "requirements.txt", "setup.py"].some(has) ? "python"
          : has("package.json") ? (has("index.html") || entries.some((name) => /^(vite|next)\.config\./.test(name)) ? "web" : "node")
            : entries.length > 0 && entries.every((name) => name === "docs" || name.toLowerCase().endsWith(".md")) ? "docs" : "other";
  if (kindCache.size >= 500) kindCache.delete(kindCache.keys().next().value!);
  kindCache.set(root, kind);
  return kind;
}

/** Add stable visual identity, resolving mascot collisions deterministically within this response. */
export function identifyProjects(projects: Project[]): IdentifiedProject[] {
  const unique = new Map(projects.map((project) => [project.key, project]));
  const assigned = new Map<string, number>();
  const used = new Set<number>();
  for (const [key] of [...unique].sort(([a], [b]) => a.localeCompare(b))) {
    const hash = fnv1a(key);
    let mascot = (hash % 8) + 1;
    for (let offset = 0; used.has(mascot) && offset < 8; offset++) mascot = ((hash + offset) % 8) + 1;
    assigned.set(key, mascot);
    used.add(mascot);
  }
  return projects.map((project) => {
    const mascot = assigned.get(project.key)!;
    return { ...project, mascot, hue: mascotHues[mascot - 1], kind: projectKind(project.root) };
  });
}

function fnv1a(value: string): number {
  let hash = 0x811c9dc5;
  for (const byte of Buffer.from(value, "utf8")) { hash ^= byte; hash = Math.imul(hash, 0x01000193); }
  return hash >>> 0;
}
/** Chemin canonique : noms longs Windows (HPZ440~1 → nom réel) quand le dossier existe. */
function canonical(dir: string): string {
  const resolved = path.resolve(dir);
  try { return fs.realpathSync.native(resolved); } catch { return resolved; }
}

const normalize = (dir: string): string => {
  const resolved = canonical(dir).replace(/\\/g, "/");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
};

function resolveProject(dir: string) {
  const key = normalize(dir);
  const saved = cache.get(key);
  if (saved) return saved;
  let root: string;
  let git = false;
  try {
    const common = execFileSync("git", ["-C", path.resolve(dir), "rev-parse", "--path-format=absolute", "--git-common-dir"], {
      encoding: "utf8", timeout: 3000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    if (!common) throw new Error("Empty git directory");
    root = canonical(path.dirname(common));
    git = true;
  } catch {
    root = canonical(dir.split(/[\\/]\.(?:claude|codex-orch)[\\/]worktrees[\\/]/i)[0]);
  }
  const value = { project: { key: normalize(root), name: path.basename(root) || root, root }, git };
  if (cache.size >= 500) cache.delete(cache.keys().next().value!);
  cache.set(key, value);
  return value;
}

/** Identité commune au dépôt principal et à tous ses worktrees. */
export function projectOf(dir: string): Project {
  return { ...resolveProject(dir).project };
}

/** Un dossier parent non git hérite du dépôt le plus fréquent parmi ses jobs liés. */
export function sessionProject(cwd: string, linked: Project[]): Project {
  const own = resolveProject(cwd);
  if (own.git) return { ...own.project };
  const prefix = own.project.key.replace(/\/$/, "") + "/";
  const counts = new Map<string, { project: Project; count: number }>();
  for (const project of linked) {
    if (!project.key.startsWith(prefix)) continue;
    const entry = counts.get(project.key) ?? { project, count: 0 };
    entry.count++;
    counts.set(project.key, entry);
  }
  return { ...([...counts.values()].sort((a, b) => b.count - a.count)[0]?.project ?? own.project) };
}

const NAMES_FILE = "project-names.json";

/** Noms choisis par l'utilisateur dans le tableau de bord, par clé de projet. */
export function projectNames(home: string): Record<string, string> {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(home, NAMES_FILE), "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  } catch { return {}; }
}

/** Renomme un projet ; un nom vide rend le nom du dossier. */
export function renameProject(home: string, key: unknown, name: unknown): void {
  if (typeof key !== "string" || !key || key.length > 1024) throw new Error("Clé de projet invalide");
  if (typeof name !== "string") throw new Error("Nom invalide");
  const clean = name.trim();
  if (clean.length > 80 || /[\u0000-\u001f\u007f]/.test(clean)) throw new Error("Nom invalide (80 caractères au plus)");
  const names = projectNames(home);
  if (clean) names[key] = clean; else delete names[key];
  if (Object.keys(names).length > 500) throw new Error("Trop de projets renommés");
  writeJsonAtomic(path.join(home, NAMES_FILE), names, { pretty: true });
}
