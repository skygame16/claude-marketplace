// Sessions Claude Code : agents --json, puis repli sur les status lines récentes.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

export interface ClaudeSession {
  pid: number;
  sessionId: string;
  name: string | null;
  cwd: string;
  status: string;
  kind: string | null;
  startedAt: string | null;
  model: string | null;
  waitingFor?: string;
  lastActivityAt?: string;
  lastAssistantText?: string;
  /** Résumé laissé par la session à la fin de son dernier tour (outil wrap_up de l'app). */
  recap?: string;
  /** Question posée à l'utilisateur à la fin du dernier tour, tant qu'il n'a pas répondu. */
  pendingAsk?: string;
}

const execute = promisify(execFile);
const nullableString = (v: unknown): string | null => typeof v === "string" ? v : null;
const safeId = (id: string): boolean => /^[a-z0-9_-]+$/i.test(id);

function directories(dir: string): string[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch { return []; }
}

function compareVersions(a: string, b: string): number {
  const [av, ap] = a.split("+")[0].split("-");
  const [bv, bp] = b.split("+")[0].split("-");
  const an = av.split(".").map(Number), bn = bv.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (an[i] !== bn[i]) return an[i] - bn[i];
  if (!ap || !bp) return ap ? -1 : bp ? 1 : 0;
  const aa = ap.split("."), ba = bp.split(".");
  for (let i = 0; i < Math.max(aa.length, ba.length); i++) {
    if (aa[i] === ba[i]) continue;
    if (aa[i] === undefined) return -1;
    if (ba[i] === undefined) return 1;
    const na = /^\d+$/.test(aa[i]), nb = /^\d+$/.test(ba[i]);
    return na && nb ? Number(aa[i]) - Number(ba[i]) : na ? -1 : nb ? 1 : aa[i].localeCompare(ba[i]);
  }
  return 0;
}

export function findClaudeBin(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.CODEX_ORCH_CLAUDE_BIN) return env.CODEX_ORCH_CLAUDE_BIN;
  for (const dir of (env.PATH ?? env.Path ?? "").split(path.delimiter).filter(Boolean)) {
    const bin = path.join(dir, process.platform === "win32" ? "claude.exe" : "claude");
    try {
      if (!fs.statSync(bin).isFile()) continue;
      fs.accessSync(bin, process.platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK);
      return bin;
    } catch { /* suivant */ }
  }
  if (process.platform !== "win32" || !env.LOCALAPPDATA) return undefined;
  const root = path.join(env.LOCALAPPDATA, "Claude-Data");
  const candidates: { bin: string; version: string; mtime: number }[] = [];
  for (const install of directories(root)) {
    const code = path.join(root, install, "claude-code");
    for (const version of directories(code).filter((v) => /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(v))) {
      for (const arch of directories(path.join(code, version))) {
        const bin = path.join(code, version, arch, "claude.exe");
        try {
          const stat = fs.statSync(bin);
          if (stat.isFile()) candidates.push({ bin, version, mtime: stat.mtimeMs });
        } catch { /* installation incomplète */ }
      }
    }
  }
  return candidates.sort((a, b) => compareVersions(b.version, a.version) || b.mtime - a.mtime)[0]?.bin;
}

function metadata(home: string, id: string): any {
  if (!safeId(id)) return null;
  try { return JSON.parse(fs.readFileSync(path.join(home, "claude", "sessions", `${id}.json`), "utf8")); }
  catch { return null; }
}

const transcriptPaths = new Map<string, { at: number; file?: string }>();
/** Seuls le modèle, l'activité et un court extrait quittent le lecteur de transcript. */
type TranscriptInfo = Pick<ClaudeSession, "lastActivityAt" | "lastAssistantText" | "recap" | "pendingAsk"> & { model?: string };
const clip = (v: unknown, n: number): string | undefined => typeof v === "string" && v.trim() ? v.replace(/\s+/g, " ").trim().slice(0, n) : undefined;
/** Message tapé par l'utilisateur (et non résultat d'outil ou notification automatique). */
function isUserPrompt(content: unknown): boolean {
  if (typeof content === "string") return !content.trimStart().startsWith("<");
  return Array.isArray(content) && content.some((c) => c?.type === "text" && typeof c.text === "string" && !c.text.trimStart().startsWith("<"));
}
export function readClaudeTranscript(id: string): TranscriptInfo {
  if (!safeId(id)) return {};
  const projects = process.env.CODEX_ORCH_CLAUDE_PROJECTS ?? path.join(os.homedir(), ".claude", "projects");
  const key = JSON.stringify([path.resolve(projects), id]);
  let cached = transcriptPaths.get(key);
  if (!cached || Date.now() - cached.at >= 60_000) {
    const file = directories(projects).map((dir) => path.join(projects, dir, `${id}.jsonl`)).find((file) => {
      try { return fs.statSync(file).isFile(); } catch { return false; }
    });
    cached = { at: Date.now(), file };
    if (transcriptPaths.size >= 500) transcriptPaths.delete(transcriptPaths.keys().next().value!);
    transcriptPaths.set(key, cached);
  }
  if (!cached.file) return {};
  let fd: number | undefined;
  try {
    fd = fs.openSync(cached.file, "r");
    const stat = fs.fstatSync(fd);
    const start = Math.max(0, stat.size - 64 * 1024);
    const buf = Buffer.alloc(Math.min(stat.size, 64 * 1024));
    let text = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, start)).toString("utf8");
    if (start) text = text.includes("\n") ? text.slice(text.indexOf("\n") + 1) : "";
    const result: TranscriptInfo = { lastActivityAt: stat.mtime.toISOString() };
    for (const line of text.split("\n")) {
      try {
        const event = JSON.parse(line);
        if (typeof event?.timestamp === "string" && Number.isFinite(Date.parse(event.timestamp))) result.lastActivityAt = event.timestamp;
        if (event?.type === "user" && isUserPrompt(event.message?.content)) delete result.pendingAsk;
        if (event?.type !== "assistant") continue;
        const model = nullableString(event.message?.model) ?? nullableString(event.model);
        if (model) result.model = model;
        const content = event.message?.content;
        const excerpt = (Array.isArray(content) ? content.filter((c) => c?.type === "text" && typeof c.text === "string").map((c) => c.text).join(" ") : "").replace(/\s+/g, " ").trim().slice(0, 160);
        if (excerpt) result.lastAssistantText = excerpt; else delete result.lastAssistantText;
        for (const c of Array.isArray(content) ? content : []) {
          if (c?.type !== "tool_use" || typeof c.name !== "string" || !/(^|__)wrap_up$/.test(c.name)) continue;
          const recap = clip(c.input?.recap, 300), ask = clip(c.input?.ask, 120);
          if (recap) result.recap = recap;
          if (ask) result.pendingAsk = ask; else delete result.pendingAsk;
        }
      } catch { /* ligne illisible ou tronquée */ }
    }
    return result;
  } catch { return {}; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

function fallback(home: string): ClaudeSession[] {
  const dir = path.join(home, "claude", "sessions");
  const sessions: ClaudeSession[] = [];
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      try {
        if (Date.now() - fs.statSync(path.join(dir, entry.name)).mtimeMs >= 15 * 60_000) continue;
        const data = JSON.parse(fs.readFileSync(path.join(dir, entry.name), "utf8"));
        if (typeof data?.sessionId !== "string" || !safeId(data.sessionId)) continue;
        const transcript = readClaudeTranscript(data.sessionId);
        sessions.push({
          pid: 0, sessionId: data.sessionId, name: nullableString(data.sessionName),
          cwd: nullableString(data.cwd) ?? "", status: "unknown", kind: null, startedAt: null,
          ...transcript,
          model: nullableString(data.model) ?? transcript.model ?? null,
        });
      } catch { /* fichier incomplet */ }
    }
  } catch { /* aucun fichier de status line */ }
  return sessions;
}

const cache = new Map<string, { at: number; value: Promise<ClaudeSession[]> }>();
let resolvedClaude: { bin?: string; at: number } | undefined;

function cachedClaudeBin(): string | undefined {
  const stale = !resolvedClaude || (resolvedClaude.bin ? !fs.existsSync(resolvedClaude.bin) : Date.now() - resolvedClaude.at > 60_000);
  if (stale) resolvedClaude = { bin: findClaudeBin(), at: Date.now() };
  return resolvedClaude!.bin;
}

export async function listClaudeSessions(home: string, opts: { bin?: string; timeoutMs?: number } = {}): Promise<ClaudeSession[]> {
  const key = JSON.stringify([path.resolve(home), opts.bin ?? null, process.env.CODEX_ORCH_CLAUDE_PROJECTS ?? os.homedir()]);
  const now = Date.now();
  const cached = cache.get(key);
  if (cached && now >= cached.at && now - cached.at < 30_000) return (await cached.value).map((s) => ({ ...s }));
  const bin = opts.bin ?? cachedClaudeBin();
  const value = (async (): Promise<ClaudeSession[]> => {
    if (!bin) return fallback(home);
    try {
      const js = /\.(m?js|cjs)$/i.test(bin);
      const { stdout } = await execute(js ? process.execPath : bin, [...(js ? [bin] : []), "agents", "--json"], {
        timeout: opts.timeoutMs ?? 5000, windowsHide: true, encoding: "utf8", maxBuffer: 1024 * 1024,
      });
      const data = JSON.parse(stdout);
      if (!Array.isArray(data)) return fallback(home);
      return data.filter((s) => s && typeof s.sessionId === "string" && Number.isInteger(s.pid) && s.pid > 0).map((s) => {
        const transcript = readClaudeTranscript(s.sessionId);
        return {
          pid: s.pid, sessionId: s.sessionId, name: nullableString(s.name),
          cwd: nullableString(s.cwd) ?? "", status: nullableString(s.status) ?? "unknown",
          kind: nullableString(s.kind), startedAt: nullableString(s.startedAt),
          ...transcript,
          model: nullableString(metadata(home, s.sessionId)?.model) ?? nullableString(s.model) ?? transcript.model ?? null,
          ...(typeof s.waitingFor === "string" ? { waitingFor: s.waitingFor.slice(0, 80) } : {}),
        };
      });
    } catch { return fallback(home); }
  })();
  cache.set(key, { at: now, value });
  return (await value).map((s) => ({ ...s }));
}

export async function sessionForPid(home: string, pid: number, opts: { bin?: string } = {}): Promise<ClaudeSession | undefined> {
  return (await listClaudeSessions(home, opts)).find((s) => s.pid === pid);
}

/**
 * Vrai si la session renouvelle elle-même ~/.claude/.credentials.json. L'app de bureau gère sa propre
 * connexion sans toucher à ce fichier. Origine inconnue : vrai, pour ne jamais invalider le jeton d'un terminal.
 */
export function renewsCredentials(session: Pick<ClaudeSession, "pid" | "sessionId">): boolean {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".claude", "sessions", `${session.pid}.json`), "utf8"));
    return data?.sessionId !== session.sessionId || data.entrypoint !== "claude-desktop";
  } catch { return true; }
}

/** Discussion ouverte sans dossier : l'app Claude lui crée un espace temporaire « scratch ». */
export const isScratchSession = (session: { cwd: string }): boolean => /[\\/]scratch-workspaces[\\/]/i.test(session.cwd);
