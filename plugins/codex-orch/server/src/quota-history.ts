import fs from "node:fs";
import path from "node:path";
import type { LimitsSnapshot } from "./usage.ts";
import { writeFileAtomic } from "./atomic-file.ts";

export type Provider = "claude" | "chatgpt";
export type Window = "5h" | "7d";
export interface QuotaPoint { t: number; p: Provider; w: Window; u: number; r: number | null }
const DAY = 86_400_000;
const MAX_BYTES = 2 * 1024 * 1024;
interface History {
  points: QuotaPoint[];
  latest: Map<string, number>;
  observed: Map<string, number>;
  prunedAt: number;
  bytes: number;
}
const histories = new Map<string, History>();

function valid(p: any): p is QuotaPoint {
  return p && ["claude", "chatgpt"].includes(p.p) && ["5h", "7d"].includes(p.w) &&
    typeof p.t === "number" && Number.isFinite(p.t) && typeof p.u === "number" && Number.isFinite(p.u) &&
    p.u >= 0 && p.u <= 100 && (p.r === null || typeof p.r === "number" && Number.isFinite(p.r));
}

function prune(home: string, state: History, now: number): void {
  const points = state.points.filter((p) => p.t >= now - 8 * DAY).sort((a, b) => a.t - b.t);
  const lines: string[] = [];
  let bytes = 0, first = points.length;
  for (let i = points.length - 1; i >= 0; i--) {
    const line = JSON.stringify(points[i]) + "\n";
    if (bytes + Buffer.byteLength(line) > MAX_BYTES) break;
    bytes += Buffer.byteLength(line); lines.push(line); first = i;
  }
  fs.mkdirSync(home, { recursive: true });
  const file = path.join(home, "quota-history.jsonl");
  writeFileAtomic(file, lines.reverse().join(""), { mode: 0o600 });
  state.points = points.slice(first); state.bytes = bytes; state.prunedAt = now;
}

function loadHistory(home: string, maintain = true): History {
  home = path.resolve(home);
  const now = Date.now();
  let state = histories.get(home);
  if (!state) {
    state = { points: [], latest: new Map(), observed: new Map(), prunedAt: -Infinity, bytes: 0 };
    let content = "";
    try { content = fs.readFileSync(path.join(home, "quota-history.jsonl"), "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    for (const line of content.split("\n")) {
      try {
        const p: unknown = JSON.parse(line);
        if (!valid(p)) continue;
        state.points.push({ t: p.t, p: p.p, w: p.w, u: p.u, r: p.r });
        const key = `${p.p}:${p.w}`;
        state.latest.set(key, Math.max(state.latest.get(key) ?? -Infinity, p.t));
      } catch { /* ligne invalide ou partielle */ }
    }
    state.observed = new Map(state.latest);
    histories.set(home, state);
  }
  if (maintain && now - state.prunedAt >= 3_600_000) prune(home, state, now);
  return state;
}

/** Initialise et élague aussi lorsque le fournisseur n'a pas encore de relevé. */
export function recordQuota(home: string, provider: Provider, snapshot: LimitsSnapshot | null): void {
  const state = loadHistory(home);
  if (!snapshot) return;
  const t = Date.parse(snapshot.observedAt);
  if (!Number.isFinite(t) || t < Date.now() - 8 * DAY) return;
  for (const [w, value] of [["5h", snapshot.primary], ["7d", snapshot.secondary]] as const) {
    if (!value) continue;
    const p: QuotaPoint = { t, p: provider, w, u: value.usedPercent, r: value.resetsAt ?? null };
    const key = `${provider}:${w}`;
    if (!valid(p) || t <= (state.observed.get(key) ?? -Infinity)) continue;
    state.observed.set(key, t);
    if (t - (state.latest.get(key) ?? -Infinity) < 300_000) continue;
    const line = JSON.stringify(p) + "\n";
    fs.appendFileSync(path.join(home, "quota-history.jsonl"), line, { mode: 0o600 });
    state.points.push(p); state.latest.set(key, t); state.bytes += Buffer.byteLength(line);
    if (state.bytes > MAX_BYTES) prune(home, state, Date.now());
  }
}

export function readHistory(home: string, provider: Provider, window: Window, sinceMs: number): QuotaPoint[] {
  return pointsSince(loadHistory(home), provider, window, sinceMs);
}

function pointsSince(state: History, provider: Provider, window: Window, sinceMs: number): QuotaPoint[] {
  return state.points.filter((p) => p.p === provider && p.w === window && p.t >= sinceMs)
    .sort((a, b) => a.t - b.t).map((p) => ({ ...p }));
}

/** null signifie que la pente est inexploitable ou que la limite survient après le reset. */
export function forecast(points: QuotaPoint[], now: number): number | null {
  const ordered = points.filter((p) => valid(p) && p.t <= now).sort((a, b) => a.t - b.t);
  const last = ordered.at(-1);
  if (!last || last.r !== null && last.r * 1000 <= now) return null;
  let start = ordered.length - 1;
  while (start > 0 && ordered[start - 1].r === last.r) start--;
  const recent = ordered.slice(start).filter((p) => p.t >= now - (last.w === "5h" ? 2 * 3_600_000 : DAY));
  if (recent.length < 3) return null;
  const meanX = recent.reduce((sum, p) => sum + (p.t - now), 0) / recent.length;
  const meanY = recent.reduce((sum, p) => sum + p.u, 0) / recent.length;
  const variance = recent.reduce((sum, p) => sum + (p.t - now - meanX) ** 2, 0);
  const slope = recent.reduce((sum, p) => sum + (p.t - now - meanX) * (p.u - meanY), 0) / variance;
  if (!Number.isFinite(slope) || slope <= 0) return null;
  const at = now + meanX + (100 - meanY) / slope;
  return Number.isFinite(at) && (last.r === null || at <= last.r * 1000) ? Math.max(now, Math.round(at)) : null;
}

export function quotaOverview(home: string, now = Date.now()) {
  // La projection HTTP ne doit pas déclencher l'élagage du fichier ; le minuteur s'en charge.
  const state = loadHistory(home, false);
  const history = {} as Record<Provider, Record<Window, [number, number][]>>;
  const predicted = {} as Record<Provider, Record<Window, number | null>>;
  for (const provider of ["claude", "chatgpt"] as const) {
    history[provider] = { "5h": [], "7d": [] }; predicted[provider] = { "5h": null, "7d": null };
    for (const window of ["5h", "7d"] as const) {
      const points = pointsSince(state, provider, window, now - (window === "5h" ? DAY : 7 * DAY));
      const count = Math.min(300, points.length);
      history[provider][window] = Array.from({ length: count }, (_, i) => {
        const p = points[count === 1 ? 0 : Math.round(i * (points.length - 1) / (count - 1))];
        return [p.t, p.u];
      });
      predicted[provider][window] = forecast(points, now);
    }
  }
  return { history, forecast: predicted };
}
