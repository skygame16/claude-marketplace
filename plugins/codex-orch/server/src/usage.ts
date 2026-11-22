// Lecture locale des quotas ; aucun accès aux identifiants ni envoi de prompt.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { cleanEnv } from "./config.ts";
import { killTree, resolveCodex } from "./codex-runner.ts";

export interface LimitWindow {
  usedPercent: number;
  windowMinutes: number | null;
  resetsAt: number | null;
  reset: boolean;
}

export interface LimitsSnapshot {
  source: "codex-rollout" | "codex-app-server" | "claude-statusline" | "claude-api";
  observedAt: string;
  planType: string | null;
  primary: LimitWindow | null;
  secondary: LimitWindow | null;
}

function number(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function window(v: any, camel: boolean): LimitWindow | null {
  if (!v || typeof v !== "object") return null;
  const usedPercent = number(camel ? v.usedPercent : v.used_percent);
  if (usedPercent === null) return null;
  return {
    usedPercent,
    windowMinutes: number(camel ? v.windowDurationMins : v.window_minutes),
    resetsAt: number(camel ? v.resetsAt : v.resets_at),
    reset: false,
  };
}

function withResets(snapshot: LimitsSnapshot | null, now: number): LimitsSnapshot | null {
  if (!snapshot) return null;
  const update = (w: LimitWindow | null): LimitWindow | null => {
    if (!w) return null;
    const reset = w.resetsAt !== null && w.resetsAt * 1000 <= now;
    return { ...w, reset, usedPercent: reset ? 0 : w.usedPercent };
  };
  return { ...snapshot, primary: update(snapshot.primary), secondary: update(snapshot.secondary) };
}

/** Lit au plus 64 Kio ; la première ligne peut être tronquée et sera ignorée. */
function tail(file: string): string {
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - 64 * 1024);
    const buf = Buffer.alloc(Math.min(size, 64 * 1024));
    const text = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, start)).toString("utf8");
    return start ? text.slice(text.indexOf("\n") + 1) : text;
  } finally {
    fs.closeSync(fd);
  }
}

const rolloutCache = new Map<string, { at: number; value: LimitsSnapshot | null }>();

export function readCodexLimits(opts: { sessionsDir?: string; now?: number } = {}): LimitsSnapshot | null {
  const dir = path.resolve(opts.sessionsDir ?? path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "sessions"));
  const now = opts.now ?? Date.now();
  const cached = rolloutCache.get(dir);
  if (cached && now >= cached.at && now - cached.at < 30_000) return withResets(cached.value, now);
  const files: { file: string; mtime: number }[] = [];
  let recentOnly = true;
  const visit = (folder: string, depth: number) => {
    try {
      for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
        const file = path.join(folder, entry.name);
        // Jours de plus de 8 jours ignorés ; les jours récents sont tous lus, car une session reprise
        // (exec resume) écrit dans le dossier de son premier jour.
        if (recentOnly && depth === 2 && now - Date.UTC(Number(path.basename(path.dirname(folder))), Number(path.basename(folder)) - 1, Number(entry.name) + 1) > 8 * 86400_000) continue;
        // Ne suit pas les liens, ni les dossiers étrangers à sessions/AAAA/MM/JJ.
        if (entry.isDirectory() && depth < 3 && (depth === 0 ? /^\d{4}$/ : /^\d{2}$/).test(entry.name)) {
          visit(file, depth + 1);
        } else if (entry.isFile() && /^rollout-.*\.jsonl$/.test(entry.name)) {
          try { files.push({ file, mtime: fs.statSync(file).mtimeMs }); } catch { /* disparu */ }
        }
      }
    } catch { /* dossier absent ou illisible */ }
  };
  visit(dir, 0);
  // Rien de récent (Codex inutilisé depuis 8 jours) : le dernier relevé connu, même ancien.
  if (!files.length) { recentOnly = false; visit(dir, 0); }
  let value: LimitsSnapshot | null = null;
  outer: for (const { file } of files.sort((a, b) => b.mtime - a.mtime).slice(0, 20)) {
    try {
      for (const line of tail(file).split("\n").reverse()) {
        try {
          const event = JSON.parse(line);
          const limits = event?.payload?.rate_limits;
          if (event?.type !== "event_msg" || event.payload?.type !== "token_count" || !limits || typeof limits !== "object") continue;
          if (typeof event.timestamp !== "string" || !Number.isFinite(Date.parse(event.timestamp))) continue;
          value = {
            source: "codex-rollout", observedAt: event.timestamp,
            planType: typeof limits.plan_type === "string" ? limits.plan_type : null,
            primary: window(limits.primary, false), secondary: window(limits.secondary, false),
          };
          break outer;
        } catch { /* ligne partielle ou invalide */ }
      }
    } catch { /* fichier disparu ou illisible */ }
  }
  rolloutCache.set(dir, { at: now, value });
  return withResets(value, now);
}

let lastRefresh: { at: number; value: LimitsSnapshot | null } | undefined;
let refreshing: Promise<LimitsSnapshot | null> | undefined;

export async function refreshCodexLimits(opts: { codexBin?: string; timeoutMs?: number; now?: number } = {}): Promise<LimitsSnapshot | null> {
  const now = opts.now ?? Date.now();
  if (refreshing) {
    try { return withResets(await refreshing, now); } catch { return null; }
  }
  if (lastRefresh && now >= lastRefresh.at && now - lastRefresh.at < 300_000) return withResets(lastRefresh.value, now);
  const codex = resolveCodex(opts.codexBin ?? process.env.CODEX_ORCH_CODEX_BIN);
  if (!codex) return null;
  lastRefresh = { at: now, value: null };
  refreshing = new Promise<LimitsSnapshot | null>((resolve) => {
    const child = spawn(codex.command, [...codex.prefixArgs, "app-server"], {
      env: cleanEnv(), stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
      detached: process.platform !== "win32",
    });
    let done = false;
    let initialized = false;
    let buffer = "";
    const finish = (value: LimitsSnapshot | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (child.pid) killTree(child.pid, true);
      // taskkill peut être refusé dans un job Windows : arrêter au moins le fils direct.
      child.kill("SIGKILL");
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), opts.timeoutMs ?? 15_000);
    const send = (message: object) => child.stdin.write(JSON.stringify(message) + "\n");
    child.on("error", () => finish(null));
    child.on("close", () => finish(null));
    child.stdin.on("error", () => finish(null));
    child.stderr.resume();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (data: string) => {
      buffer += data;
      let end: number;
      while (!done && (end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        try {
          const reply = JSON.parse(line);
          if (reply.id === 1 && !initialized) {
            if (reply.error || !reply.result) { finish(null); return; }
            initialized = true;
            send({ jsonrpc: "2.0", method: "initialized" });
            send({ jsonrpc: "2.0", id: 2, method: "account/rateLimits/read", params: { excludeResetCreditDetails: true } });
          } else if (reply.id === 2 && initialized) {
            const limits = reply.result?.rateLimits;
            finish(!reply.error && limits && typeof limits === "object" ? {
              source: "codex-app-server", observedAt: new Date(now).toISOString(),
              planType: typeof limits.planType === "string" ? limits.planType : null,
              primary: window(limits.primary, true), secondary: window(limits.secondary, true),
            } : null);
          }
        } catch { /* diagnostic non JSON */ }
      }
      if (buffer.length > 1024 * 1024) finish(null);
    });
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "codex-orch", version: "0.4.0" } } });
  });
  try {
    lastRefresh.value = await refreshing;
    return withResets(lastRefresh.value, now);
  } catch {
    return null;
  } finally {
    refreshing = undefined;
  }
}

export function readClaudeLimits(home: string, now = Date.now()): LimitsSnapshot | null {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(home, "claude-limits.json"), "utf8"));
    if (!["claude-statusline", "claude-api"].includes(value?.source) || typeof value.observedAt !== "string" || !Number.isFinite(Date.parse(value.observedAt))) return null;
    const readWindow = (v: any): LimitWindow | null => window(v && { ...v, windowDurationMins: v.windowMinutes }, true);
    return withResets({
      source: value.source, observedAt: value.observedAt,
      planType: typeof value.planType === "string" ? value.planType : null,
      primary: readWindow(value.primary), secondary: readWindow(value.secondary),
    }, now);
  } catch {
    return null;
  }
}
