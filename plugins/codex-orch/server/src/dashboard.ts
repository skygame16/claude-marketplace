// Tableau de bord des jobs codex-orch : accès local ou Cloudflare Access.
// Petit serveur HTTP sans dépendance, lié à 127.0.0.1, qui lit directement les
// fichiers des jobs : il ne coûte aucun token à Claude.
// L'écoute reste exclusivement locale, y compris derrière un tunnel.
import { assembleDashboard } from "./dashboard/assemble.mjs";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import type { Config } from "./config.ts";
import { resolveCodex } from "./codex-runner.ts";
import { ACTIVE, cancelJob, discardJob, loadJob } from "./jobs.ts";
import { worktreeClean } from "./worktree.ts";
import { settleIntegratedJobs } from "./job-lifecycle.ts";
import { pruneClosedJobs } from "./job-store.ts";
import { authorize, PAGE_CSP, SECURITY_HEADERS } from "./access.ts";
import { listClaudeSessions } from "./sessions.ts";
import { jobsView, jobDetailView, sessionsView } from "./job-view.ts";
import { readClaudeLimits, readCodexLimits, refreshCodexLimits, type LimitsSnapshot } from "./usage.ts";
import { recordQuota, quotaOverview } from "./quota-history.ts";
import { statusLine } from "./summarize.ts";
import { loadDashboardConfig, pluginVersion } from "./dashboard-launch.ts";
import { readClaudeUsageStatus } from "./claude-usage.ts";
import { listImageThreads, readImage } from "./images.ts";
import { planDetailView, plansView } from "./plans.ts";
import { renameProject } from "./projects.ts";

export { loadDashboardConfig, pluginVersion, stateFile, mainScript, readState, healthy, openBrowser, ensureDashboard } from "./dashboard-launch.ts";
export type { DashboardConfig, DashboardInfo } from "./dashboard-launch.ts";

// Dernier relevé obtenu par codex app-server (plus frais que les fichiers de session si Codex n'a pas tourné depuis).
let lastCodexRefresh: LimitsSnapshot | null = null;
let refreshing: Promise<unknown> | null = null;
const STALE_MS = 10 * 60_000;

function newest(a: LimitsSnapshot | null, b: LimitsSnapshot | null): LimitsSnapshot | null {
  if (!a) return b;
  if (!b) return a;
  return Date.parse(b.observedAt) > Date.parse(a.observedAt) ? b : a;
}

async function refreshCodex(cfg: Config): Promise<LimitsSnapshot | null> {
  const r = await refreshCodexLimits({ codexBin: cfg.codexBin });
  if (r) lastCodexRefresh = newest(lastCodexRefresh, r);
  return r;
}

/** Quotas Codex les plus récents ; si la donnée a plus de 10 min, relance en arrière-plan une lecture app-server (sans quota). */
function codexLimits(cfg: Config): LimitsSnapshot | null {
  const best = newest(readCodexLimits(), lastCodexRefresh);
  const age = best ? Date.now() - Date.parse(best.observedAt) : Infinity;
  if (age > STALE_MS && !refreshing && resolveCodex(cfg.codexBin)) {
    refreshing = refreshCodex(cfg).catch(() => null).finally(() => { refreshing = null; });
  }
  return best;
}

export { TOKEN_HEADER, CSRF_HEADER } from "./access.ts";

// ---------- Serveur ----------

let pageCache: string | undefined;
/** Page HTML assemblée en développement, préconstruite dans dist/ et le runtime. */
function page(): string {
  if (!pageCache) {
    const self = fileURLToPath(import.meta.url);
    const dir = path.dirname(self);
    pageCache = path.extname(self) === ".ts"
      ? assembleDashboard(path.join(dir, "dashboard"))
      : fs.readFileSync(path.join(dir, "dashboard.html"), "utf8");
  }
  return pageCache;
}

export interface ServerOptions {
  token: string;
  /** Appelé à chaque requête (minuterie d'inactivité). */
  onActivity?: () => void;
}

function send(res: http.ServerResponse, code: number, body: unknown, type = "application/json; charset=utf-8", cache = "no-store") {
  let data = Buffer.isBuffer(body) || typeof body === "string" ? body : JSON.stringify(body);
  if (type.startsWith("application/json")) {
    cache = "private, no-cache";
    const etag = `"${createHash("sha1").update(data).digest("hex")}"`;
    res.setHeader("etag", etag);
    res.setHeader("vary", "accept-encoding");
    const req = res.req;
    const matches = req.headers["if-none-match"]?.split(",").some((tag) => tag.trim().replace(/^W\//, "") === etag || tag.trim() === "*");
    if (code === 200 && req.method === "GET" && matches) {
      code = 304;
      data = "";
    } else if (data.length > 1024 && req.headers["accept-encoding"]?.split(",").some((encoding) => {
      const [name, ...params] = encoding.trim().split(";");
      return name.toLowerCase() === "gzip" && !params.some((p) => /^\s*q\s*=\s*0(?:\.0*)?\s*$/i.test(p));
    })) {
      data = gzipSync(data);
      res.setHeader("content-encoding", "gzip");
    }
  }
  res.writeHead(code, {
    "content-type": type,
    "cache-control": cache,
    ...SECURITY_HEADERS,
  });
  res.end(data);
}

function readBody(req: http.IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) { reject(new Error("Requête trop grande")); req.destroy(); } else chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export function createDashboardServer(cfg: Config, opts: ServerOptions): http.Server {
  const config = loadDashboardConfig(cfg);
  const prune = () => {
    try { pruneClosedJobs(cfg.home, cfg.retentionDays); }
    catch (error) { process.stderr.write(`[codex-orch dashboard] ${(error as Error).message}\n`); }
  };
  const settle = () => {
    // Asynchrone : la suppression des worktrees ne bloque plus les requêtes du tableau de bord.
    settleIntegratedJobs(cfg).catch((error) => process.stderr.write(`[codex-orch dashboard] ${(error as Error).message}\n`));
  };
  const settleTimer = setInterval(settle, 2 * 60_000);
  settleTimer.unref();
  const firstSettle = setTimeout(settle, 3_000);
  firstSettle.unref();
  // Après le démarrage : la première archive des journaux peut être longue.
  const firstPrune = setTimeout(prune, 5_000);
  firstPrune.unref();
  const sampleQuotas = () => {
    recordQuota(cfg.home, "claude", readClaudeLimits(cfg.home));
    recordQuota(cfg.home, "chatgpt", newest(readCodexLimits(), lastCodexRefresh));
  };
  sampleQuotas();
  const server = http.createServer(async (req, res) => {
    opts.onActivity?.();
    try {
      const port = (server.address() as { port: number } | null)?.port;
      const access = await authorize(req, config, { token: opts.token, port });
      if ("deny" in access) return send(res, access.deny, { error: access.reason });
      // Reject image traversal before URL normalization can turn it into another API route.
      const rawPath = (req.url ?? "/").split("?")[0];
      if (/^\/api\/images[\\/]/.test(rawPath) && (!/^\/api\/images\/[0-9a-f-]{36}\/[A-Za-z0-9._-]+\.(png|jpe?g|webp)$/.test(rawPath) || rawPath.includes(".."))) {
        return send(res, 404, { error: "Image introuvable" });
      }
      const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
        res.setHeader("content-security-policy", PAGE_CSP);
        return send(res, 200, page(), "text/html; charset=utf-8");
      }
      if (req.method === "GET" && url.pathname === "/manifest.webmanifest") {
        return send(res, 200, fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "manifest.webmanifest")), "application/manifest+json");
      }
      if (req.method === "GET" && url.pathname === "/sw.js") {
        res.setHeader("Service-Worker-Allowed", "/");
        const script = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "sw.js"), "utf8");
        return send(res, 200, script.replace("__PLUGIN_VERSION__", encodeURIComponent(pluginVersion())), "text/javascript", "no-cache");
      }
      if (req.method === "GET" && url.pathname.startsWith("/assets/")) {
        const name = url.pathname.slice("/assets/".length);
        const asset = /^([a-z0-9-]+)\.(png|jpg|jpeg|webp|svg|woff2)$/.exec(name);
        if (!asset) return send(res, 404, { error: "Introuvable" });
        const types: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", svg: "image/svg+xml", woff2: "font/woff2" };
        try {
          const file = path.join(path.dirname(fileURLToPath(import.meta.url)), "dashboard-assets", name);
          // Revalidated on each load (304 when unchanged): a plugin update must replace logos and mascots at once.
          const stat = fs.statSync(file), etag = `"${stat.size.toString(36)}-${Math.trunc(stat.mtimeMs).toString(36)}"`;
          res.setHeader("etag", etag);
          if (req.headers["if-none-match"] === etag) return send(res, 304, "", types[asset[2]], "no-cache");
          return send(res, 200, fs.readFileSync(file), types[asset[2]], "no-cache");
        } catch (error) {
          if (["ENOENT", "ENOTDIR", "EISDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return send(res, 404, { error: "Introuvable" });
          throw error;
        }
      }
      if (!url.pathname.startsWith("/api/")) return send(res, 404, { error: "Introuvable" });

      if (req.method === "GET" && url.pathname === "/api/health") return send(res, 200, { ok: true, pid: process.pid, version: pluginVersion() });
      if (req.method === "GET" && url.pathname === "/api/jobs") {
        const sessions = await listClaudeSessions(cfg.home);
        // Sans horodatage : une liste inchangée garde le même ETag et revient en 304.
        return send(res, 200, { maxParallel: cfg.maxParallel, maxFix: cfg.maxFix, jobs: jobsView(cfg, sessions) });
      }
      if (req.method === "GET" && url.pathname === "/api/images") {
        const sessions = await listClaudeSessions(cfg.home);
        const jobs = jobsView(cfg, sessions);
        return send(res, 200, listImageThreads().map((entry) => {
          const job = jobs.find((job) => job.sessionId === entry.thread);
          return { ...entry, job: job ? { jobId: job.id, spec: job.spec, title: job.title, project: job.project, claudeSession: job.claudeSession } : null };
        }));
      }
      if (req.method === "GET" && url.pathname.startsWith("/api/images/")) {
        const parts = url.pathname.slice("/api/images/".length).split("/");
        if (parts.length !== 2) return send(res, 404, { error: "Image introuvable" });
        try {
          const image = readImage(parts[0], parts[1]);
          const etag = `"${createHash("sha1").update(image.data).digest("hex")}"`;
          res.setHeader("etag", etag);
          const matches = req.headers["if-none-match"]?.split(",").some((tag) => tag.trim().replace(/^W\//, "") === etag || tag.trim() === "*");
          return send(res, matches ? 304 : 200, matches ? "" : image.data, image.type, "private, max-age=3600");
        } catch { return send(res, 404, { error: "Image introuvable" }); }
      }
      if (req.method === "GET" && url.pathname === "/api/plans") {
        return send(res, 200, plansView(cfg, await listClaudeSessions(cfg.home)));
      }
      if (req.method === "GET" && url.pathname.startsWith("/api/plans/")) {
        const encoded = url.pathname.slice("/api/plans/".length);
        if (!encoded || encoded.includes("/")) return send(res, 404, { error: "Projet introuvable" });
        let key: string;
        try { key = decodeURIComponent(encoded); }
        catch { return send(res, 404, { error: "Projet introuvable" }); }
        const detail = planDetailView(cfg, await listClaudeSessions(cfg.home), key);
        return detail ? send(res, 200, detail) : send(res, 404, { error: "Projet introuvable" });
      }
      if (req.method === "GET" && url.pathname === "/api/overview") {
        const sessions = await listClaudeSessions(cfg.home);
        const claudeUsageStatus = readClaudeUsageStatus(cfg.home);
        const claude = readClaudeLimits(cfg.home), codex = codexLimits(cfg);
        return send(res, 200, {
          now: new Date().toISOString(), mode: access.kind, user: access.user ?? null,
          claude, codex,
          ...quotaOverview(cfg.home),
          ...(claudeUsageStatus ? { claudeUsageStatus } : {}),
          codexRefreshAvailable: !!resolveCodex(cfg.codexBin),
          sessions: sessionsView(cfg, sessions),
        });
      }
      if (req.method === "POST" && url.pathname === "/api/codex-limits/refresh") {
        await refreshCodex(cfg);
        return send(res, 200, { ok: true, codex: codexLimits(cfg) });
      }
      if (req.method === "POST" && url.pathname === "/api/projects/name") {
        let body: { key?: unknown; name?: unknown };
        try { body = JSON.parse(await readBody(req, 4096)); renameProject(cfg.home, body?.key, body?.name); }
        catch (error) { return send(res, 400, { error: (error as Error).message.slice(0, 120) }); }
        return send(res, 200, { ok: true });
      }
      const m = /^\/api\/jobs\/([A-Za-z0-9-]+)(?:\/(cancel|close))?$/.exec(url.pathname);
      if (m && req.method === "GET" && !m[2]) {
        const sessions = await listClaudeSessions(cfg.home);
        return send(res, 200, jobDetailView(cfg, m[1], sessions));
      }
      if (m && req.method === "POST" && m[2] === "cancel") {
        const before = loadJob(cfg, m[1]);
        if (!ACTIVE.includes(before.state)) return send(res, 409, { error: `Le job n'est pas actif (${before.state}).` });
        const j = cancelJob(cfg, m[1]);
        return send(res, 200, { ok: true, message: `Annulation demandée : ${statusLine(j)}` });
      }
      if (m && req.method === "POST" && m[2] === "close") {
        let body: { reason?: unknown; prUrl?: unknown };
        try { body = JSON.parse(await readBody(req, 4096)); }
        catch { return send(res, 400, { error: "Corps JSON invalide." }); }
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          return send(res, 400, { error: "Objet JSON attendu." });
        }
        const { reason, prUrl } = body;
        if (reason !== undefined && (typeof reason !== "string" || reason.length > 300)) {
          return send(res, 400, { error: "La raison doit être un texte de 300 caractères au plus." });
        }
        if (prUrl !== undefined && typeof prUrl !== "string") {
          return send(res, 400, { error: "pr_url invalide." });
        }
        const job = loadJob(cfg, m[1]);
        if (!["done", "failed", "timeout", "quota", "cancelled"].includes(job.state)) {
          return send(res, 409, { error: `Clôture impossible dans cet état (${job.state}).` });
        }
        if (!worktreeClean(job.worktree)) {
          return send(res, 409, { error: "Modifications non commitées dans le worktree : clôture refusée." });
        }
        try {
          await discardJob(cfg, m[1], reason?.trim() || "Marquée fusionnée depuis le tableau de bord", { integrated: true, prUrl: prUrl || undefined });
        } catch (error) {
          if (error instanceof Error && error.message.startsWith("pr_url invalide")) {
            return send(res, 400, { error: error.message });
          }
          throw error;
        }
        return send(res, 200, { ok: true, state: "merged" });
      }
      return send(res, 404, { error: "Introuvable" });
    } catch (e) {
      const msg = (e as Error).message;
      if (/inconnu|invalide/.test(msg)) return send(res, 404, { error: msg });
      process.stderr.write(`[codex-orch dashboard] ${msg}\n`);
      return send(res, 500, { error: "Erreur interne" });
    }
  });
  const quotaTimer = setInterval(() => {
    try { sampleQuotas(); }
    catch (error) { process.stderr.write(`[codex-orch dashboard] ${(error as Error).message}\n`); }
  }, 60_000);
  quotaTimer.unref();
  const retentionTimer = setInterval(prune, 6 * 3600_000);
  retentionTimer.unref();
  server.on("close", () => { clearTimeout(firstSettle); clearInterval(settleTimer); clearTimeout(firstPrune); clearInterval(quotaTimer); clearInterval(retentionTimer); });
  return server;
}
