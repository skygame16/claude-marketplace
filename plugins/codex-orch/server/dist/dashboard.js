import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);

// src/dashboard-main.ts
import crypto2 from "node:crypto";
import fs18 from "node:fs";
import path20 from "node:path";
import { fileURLToPath as fileURLToPath4 } from "node:url";

// src/config.ts
import os from "node:os";
import path from "node:path";
var ALLOWED_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
var TIERS = ["light", "standard", "heavy"];
function int(v, def, min = 1) {
  const n = v === void 0 || v === "" ? NaN : Number.parseInt(v, 10);
  return Number.isFinite(n) && n >= min ? n : def;
}
function validateEffort(e) {
  const v = e.trim().toLowerCase();
  if (v === "ultra") {
    throw new Error(
      "L'effort 'ultra' est interdit par codex-orch : il lance des sous-agents en parall\xE8le et vide le quota. Utilisez au plus 'max'."
    );
  }
  if (!ALLOWED_EFFORTS.includes(v)) {
    throw new Error(`Effort inconnu '${e}'. Valeurs permises : ${ALLOWED_EFFORTS.join(", ")}.`);
  }
  return v;
}
function loadConfig(env = process.env) {
  const mm = (env.CODEX_ORCH_MERGE_MODE ?? "squash").toLowerCase();
  const model = env.CODEX_ORCH_MODEL || "gpt-6.2-sol";
  const effort = validateEffort(env.CODEX_ORCH_EFFORT || "medium");
  const tiers = {
    // Effort sobre par défaut : xhigh seulement sur demande explicite (il multiplie les tokens).
    light: { model: "gpt-6-luna", effort: "medium" },
    standard: { model, effort: effort === "low" ? "medium" : effort },
    heavy: { model, effort: "high" }
  };
  for (const tier of TIERS) {
    const value = env[`CODEX_ORCH_TIER_${tier.toUpperCase()}`];
    const parts = value?.split(":").map((s) => s.trim());
    if (!parts || parts.length !== 2 || !parts[0] || !parts[1]) continue;
    if (parts[1].toLowerCase() === "ultra") validateEffort(parts[1]);
    try {
      const tierEffort = validateEffort(parts[1]);
      tiers[tier] = { model: parts[0], effort: tierEffort === "low" ? "medium" : tierEffort };
    } catch {
    }
  }
  return {
    model,
    effort,
    tiers,
    fallback: env.CODEX_ORCH_FALLBACK || "gpt-6-luna",
    timeoutOverrideMin: int(env.CODEX_ORCH_TIMEOUT, int(env.CODEX_ORCH_TIMEOUT_MIN, 0)) || void 0,
    tierTimeoutMin: { light: 10, standard: 20, heavy: 30 },
    freshFixTokens: int(env.CODEX_ORCH_FRESH_FIX_TOKENS, 15e5),
    retentionDays: int(env.CODEX_ORCH_RETENTION_DAYS, 30, 0),
    maxFix: int(env.CODEX_ORCH_MAX_FIX, 3),
    maxSummaryLines: int(env.CODEX_ORCH_MAX_SUMMARY_LINES, 30),
    maxParallel: int(env.CODEX_ORCH_MAX_PARALLEL, 8),
    mergeMode: mm === "no-ff" ? "no-ff" : "squash",
    home: env.CODEX_ORCH_HOME || path.join(os.homedir(), ".cache", "codex-orch"),
    codexBin: env.CODEX_ORCH_CODEX_BIN || void 0,
    toolBudgetTokens: int(env.CODEX_ORCH_TOOL_BUDGET, 1500),
    codexSessions: env.CODEX_ORCH_QUOTA_ADAPT === "0" ? null : path.join(env.CODEX_HOME || path.join(os.homedir(), ".codex"), "sessions")
  };
}
var FORBIDDEN_ENV = ["OPENAI_API_KEY", "CODEX_API_KEY"];
function cleanEnv(base = process.env) {
  const env = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === void 0) continue;
    if (FORBIDDEN_ENV.includes(k.toUpperCase())) continue;
    env[k] = v;
  }
  const n = Number.parseInt(env.GIT_CONFIG_COUNT ?? "0", 10) || 0;
  env[`GIT_CONFIG_KEY_${n}`] = "safe.directory";
  env[`GIT_CONFIG_VALUE_${n}`] = "*";
  env.GIT_CONFIG_COUNT = String(n + 1);
  return env;
}

// src/atomic-file.ts
import crypto from "node:crypto";
import fs from "node:fs";
import path2 from "node:path";
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
var TRANSIENT = ["EPERM", "EACCES", "EBUSY"];
function retryFs(fn, tries = 40, transientSyntax = false) {
  for (let i = 0; ; i++) {
    try {
      return fn();
    } catch (e) {
      const transient = TRANSIENT.includes(e.code ?? "") || transientSyntax && e instanceof SyntaxError;
      if (!transient || i >= tries) throw e;
      sleepSync(25);
    }
  }
}
function writeFileAtomic(file, content, opts = {}) {
  fs.mkdirSync(path2.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { flag: "wx", ...opts.mode === void 0 ? {} : { mode: opts.mode } });
    if (opts.shouldReplace && !opts.shouldReplace()) return false;
    retryFs(() => fs.renameSync(tmp, file));
    return true;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
function writeJsonAtomic(file, value, opts = {}) {
  return writeFileAtomic(file, JSON.stringify(value, null, opts.pretty ? 2 : void 0) + (opts.pretty ? "\n" : ""), opts);
}
function writeNewestSnapshot(file, snapshot) {
  const at = Date.parse(snapshot.observedAt);
  return writeJsonAtomic(file, snapshot, {
    shouldReplace: () => {
      try {
        const current = JSON.parse(fs.readFileSync(file, "utf8"));
        if (typeof current?.observedAt === "string" && Date.parse(current.observedAt) > at) return false;
      } catch {
      }
      return true;
    }
  });
}

// src/claude-usage.ts
import fs2 from "node:fs";
import os2 from "node:os";
import path3 from "node:path";
var STATUS_FILE = "claude-usage-status.json";
function readClaudeUsageStatus(home) {
  let claudeUsageStatus;
  try {
    const value = JSON.parse(fs2.readFileSync(path3.join(home, STATUS_FILE), "utf8"));
    const messages = {
      ok: "Relev\xE9 direct \xE0 jour",
      error: "Relev\xE9 Claude impossible",
      throttled: "Relev\xE9 Claude temporairement limit\xE9 : nouvel essai automatique",
      "no-credentials": "Connexion Claude absente : lancez claude auth login dans un terminal",
      expired: "Connexion Claude expir\xE9e : relancez claude auth login"
    };
    if (typeof value?.status === "string" && Object.hasOwn(messages, value.status)) {
      claudeUsageStatus = {
        status: value.status,
        message: messages[value.status],
        ...Number.isFinite(value.loginExpiresAt) ? { loginExpiresAt: value.loginExpiresAt } : {}
      };
    }
  } catch {
  }
  return claudeUsageStatus;
}
var USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
var TOKEN_URL = "https://platform.claude.com/v1/oauth/token";
var CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
var REFRESH_MARGIN_MS = 5 * 6e4;
var REFRESH_BACKOFF_MS = 15 * 6e4;
var failedRefreshes = /* @__PURE__ */ new Map();
var throttledUntil = /* @__PURE__ */ new Map();
var THROTTLE_MIN_MS = 10 * 6e4;
var RESTORED_THROTTLE_MAX_MS = 2 * 60 * 6e4;
function restoreThrottle(statusFile, now) {
  try {
    const until = JSON.parse(fs2.readFileSync(statusFile, "utf8"))?.throttledUntil;
    if (typeof until === "number" && Number.isFinite(until) && until > now) {
      return Math.min(until, now + RESTORED_THROTTLE_MAX_MS);
    }
  } catch {
  }
  return void 0;
}
function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function credentials(file) {
  try {
    const text = fs2.readFileSync(file, "utf8");
    const document = JSON.parse(text);
    if (!record(document) || !record(document.claudeAiOauth)) return null;
    const oauth = document.claudeAiOauth;
    if (typeof oauth.accessToken !== "string" || !oauth.accessToken.trim()) return null;
    return { document, oauth, text };
  } catch {
    return null;
  }
}
function acquireLock(file, now) {
  try {
    return fs2.openSync(file, "wx", 384);
  } catch (error) {
    if (error.code !== "EEXIST") return null;
  }
  try {
    if (now - fs2.statSync(file).mtimeMs <= 6e4) return null;
    fs2.unlinkSync(file);
    return fs2.openSync(file, "wx", 384);
  } catch {
    return null;
  }
}
function requestSignal(signal) {
  const timeout = AbortSignal.timeout(15e3);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}
async function refresh(file, previous, opts, signal) {
  const now = opts.now ?? Date.now;
  const lock = `${file}.codex-orch.lock`;
  const fd = acquireLock(lock, now());
  if (fd === null) return { message: "Renouvellement d\xE9j\xE0 en cours" };
  try {
    const current = credentials(file);
    if (!current) return { message: "Connexion Claude indisponible" };
    if (current.oauth.expiresAt !== previous.expiresAt) return { oauth: current.oauth };
    const failedAt = failedRefreshes.get(file);
    if (failedAt !== void 0 && now() - failedAt < REFRESH_BACKOFF_MS) {
      return { message: "Renouvellement temporairement suspendu" };
    }
    const refused = (message) => {
      failedRefreshes.set(file, now());
      return { message };
    };
    if (typeof current.oauth.refreshToken !== "string" || !current.oauth.refreshToken.trim()) {
      return refused("Connexion Claude expir\xE9e : relancez claude auth login");
    }
    try {
      const response = await (opts.fetch ?? globalThis.fetch)(opts.fetch ? opts.tokenUrl ?? TOKEN_URL : TOKEN_URL, {
        method: "POST",
        redirect: "error",
        signal: requestSignal(signal),
        headers: { "content-type": "application/json", "user-agent": "codex-orch-usage" },
        body: JSON.stringify({
          grant_type: "refresh_token",
          refresh_token: current.oauth.refreshToken,
          client_id: CLIENT_ID,
          scope: Array.isArray(current.oauth.scopes) ? current.oauth.scopes.filter((s) => typeof s === "string").join(" ") : ""
        })
      });
      if (response.status !== 200) return refused(`Renouvellement refus\xE9 (HTTP ${response.status})`);
      const data = await response.json();
      const at = now();
      if (!record(data) || typeof data.access_token !== "string" || !data.access_token.trim() || typeof data.expires_in !== "number" || !Number.isFinite(data.expires_in) || data.expires_in <= 0 || !Number.isFinite(new Date(at + data.expires_in * 1e3).getTime()) || data.refresh_token !== void 0 && (typeof data.refresh_token !== "string" || !data.refresh_token.trim()) || data.scope !== void 0 && typeof data.scope !== "string" || data.refresh_token_expires_in !== void 0 && (typeof data.refresh_token_expires_in !== "number" || data.refresh_token_expires_in < 0 || !Number.isFinite(new Date(at + data.refresh_token_expires_in * 1e3).getTime()))) {
        return refused("R\xE9ponse de renouvellement invalide");
      }
      const latest = credentials(file);
      if (!latest) return refused("Connexion Claude indisponible");
      if (latest.oauth.expiresAt !== current.oauth.expiresAt) return { oauth: latest.oauth };
      const oauth = {
        ...latest.oauth,
        accessToken: data.access_token,
        expiresAt: at + data.expires_in * 1e3,
        ...data.refresh_token !== void 0 ? { refreshToken: data.refresh_token } : {},
        ...data.refresh_token_expires_in !== void 0 ? { refreshTokenExpiresAt: at + data.refresh_token_expires_in * 1e3 } : {},
        ...typeof data.scope === "string" ? { scopes: data.scope.split(/\s+/).filter(Boolean) } : {}
      };
      try {
        fs2.writeFileSync(`${file}.codex-orch.bak`, latest.text, { flag: "wx", mode: 384 });
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
      writeJsonAtomic(file, { ...latest.document, claudeAiOauth: oauth }, { mode: 384 });
      failedRefreshes.delete(file);
      return { oauth };
    } catch {
      return refused("Renouvellement impossible");
    }
  } finally {
    try {
      const held = fs2.fstatSync(fd), current = fs2.statSync(lock);
      if (held.dev === current.dev && held.ino === current.ino) fs2.unlinkSync(lock);
    } catch {
    }
    fs2.closeSync(fd);
  }
}
function limit(value, windowMinutes) {
  if (value === null || value === void 0) return null;
  if (!record(value) || typeof value.utilization !== "number" || !Number.isFinite(value.utilization) || value.utilization < 0 || value.utilization > 100 || typeof value.resets_at !== "string") throw new Error("Quotas invalides");
  const reset = Date.parse(value.resets_at.replace(/(\.\d{3})\d+/, "$1"));
  if (!Number.isFinite(reset)) throw new Error("Quotas invalides");
  return { usedPercent: Math.round(value.utilization * 10) / 10, windowMinutes, resetsAt: Math.floor(reset / 1e3), reset: false };
}
async function poll(cfg2, opts, signal) {
  const now = opts.now ?? Date.now;
  const startedAt = now();
  const observedAt = new Date(startedAt).toISOString();
  const file = path3.resolve(opts.credentialsPath ?? process.env.CODEX_ORCH_CLAUDE_CREDENTIALS ?? path3.join(os2.homedir(), ".claude", ".credentials.json"));
  const statusFile = path3.join(cfg2.home, STATUS_FILE);
  const pause = throttledUntil.get(file) ?? restoreThrottle(statusFile, startedAt);
  if (pause !== void 0 && startedAt < pause) {
    throttledUntil.set(file, pause);
    return "throttled";
  }
  let loginExpiresAt;
  const finish = async (status, message, until) => {
    if (signal?.aborted) return status;
    try {
      fs2.mkdirSync(cfg2.home, { recursive: true });
      writeJsonAtomic(statusFile, {
        status,
        at: new Date(now()).toISOString(),
        message,
        ...typeof loginExpiresAt === "number" && loginExpiresAt > 0 ? { loginExpiresAt } : {},
        ...until !== void 0 ? { throttledUntil: until } : {}
      }, { mode: 384 });
      if (until === void 0) throttledUntil.delete(file);
      return status;
    } catch {
      return "error";
    }
  };
  try {
    const initial = credentials(file);
    if (!initial) return finish("no-credentials", "Connexion Claude absente : lancez claude auth login dans un terminal");
    let oauth = initial.oauth;
    loginExpiresAt = oauth.refreshTokenExpiresAt;
    let refreshed = false;
    const leaveToClaude = async () => await opts.claudeRunning?.().catch(() => true) === true;
    const waiting = "Jeton bient\xF4t expir\xE9 : la session Claude ouverte le renouvellera";
    if (typeof oauth.expiresAt === "number" && oauth.expiresAt - now() < REFRESH_MARGIN_MS) {
      if (await leaveToClaude()) {
        if (oauth.expiresAt <= now()) return finish("expired", waiting);
      } else {
        refreshed = true;
        const result = await refresh(file, oauth, opts, signal);
        if (!("oauth" in result)) return finish("expired", result.message);
        oauth = result.oauth;
        loginExpiresAt = oauth.refreshTokenExpiresAt;
      }
    }
    const usage = () => (opts.fetch ?? globalThis.fetch)(opts.fetch ? opts.usageUrl ?? USAGE_URL : USAGE_URL, {
      method: "GET",
      redirect: "error",
      signal: requestSignal(signal),
      headers: { authorization: `Bearer ${oauth.accessToken}`, "anthropic-beta": "oauth-2025-04-20", "user-agent": "codex-orch-usage" }
    });
    let response = await usage();
    if (response.status === 401 && !refreshed) {
      if (await leaveToClaude()) return finish("expired", waiting);
      refreshed = true;
      const result = await refresh(file, oauth, opts, signal);
      if (!("oauth" in result)) return finish("expired", result.message);
      oauth = result.oauth;
      loginExpiresAt = oauth.refreshTokenExpiresAt;
      response = await usage();
    }
    if (response.status === 401) return finish("expired", "Connexion Claude expir\xE9e : relancez claude auth login");
    if (response.status === 429) {
      const retryAfter = Number(response.headers?.get?.("retry-after"));
      const retryAfterMs = retryAfter * 1e3;
      const until = now() + Math.max(THROTTLE_MIN_MS, Number.isFinite(retryAfterMs) ? retryAfterMs : 0);
      throttledUntil.set(file, until);
      return finish("throttled", "Relev\xE9 Claude limit\xE9 par Anthropic", until);
    }
    if (response.status !== 200) return finish("error", `Relev\xE9 impossible (HTTP ${response.status})`);
    const data = await response.json();
    if (!record(data)) return finish("error", "R\xE9ponse de quotas invalide");
    const snapshot = {
      source: "claude-api",
      observedAt,
      planType: typeof oauth.subscriptionType === "string" ? oauth.subscriptionType : null,
      primary: limit(data.five_hour, 300),
      secondary: limit(data.seven_day, 10080)
    };
    if (signal?.aborted) return "error";
    fs2.mkdirSync(cfg2.home, { recursive: true });
    const limitsFile = path3.join(cfg2.home, "claude-limits.json");
    writeNewestSnapshot(limitsFile, snapshot);
    return finish("ok", "Relev\xE9 direct \xE0 jour");
  } catch {
    return finish("error", "Relev\xE9 Claude impossible");
  }
}
function startClaudeUsagePoller(cfg2, opts = {}) {
  const controller = new AbortController();
  let running = false;
  const tick = async () => {
    if (running || controller.signal.aborted) return;
    running = true;
    try {
      await poll(cfg2, opts, controller.signal);
    } catch {
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => {
    void tick();
  }, opts.intervalMs ?? 12e4);
  timer.unref();
  void tick();
  return { stop() {
    clearInterval(timer);
    controller.abort();
  } };
}

// src/sessions.ts
import fs3 from "node:fs";
import os3 from "node:os";
import path4 from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
var execute = promisify(execFile);
var nullableString = (v) => typeof v === "string" ? v : null;
var safeId = (id) => /^[a-z0-9_-]+$/i.test(id);
function directories(dir2) {
  try {
    return fs3.readdirSync(dir2, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
}
function compareVersions(a, b) {
  const [av, ap] = a.split("+")[0].split("-");
  const [bv, bp] = b.split("+")[0].split("-");
  const an = av.split(".").map(Number), bn = bv.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (an[i] !== bn[i]) return an[i] - bn[i];
  if (!ap || !bp) return ap ? -1 : bp ? 1 : 0;
  const aa = ap.split("."), ba = bp.split(".");
  for (let i = 0; i < Math.max(aa.length, ba.length); i++) {
    if (aa[i] === ba[i]) continue;
    if (aa[i] === void 0) return -1;
    if (ba[i] === void 0) return 1;
    const na = /^\d+$/.test(aa[i]), nb = /^\d+$/.test(ba[i]);
    return na && nb ? Number(aa[i]) - Number(ba[i]) : na ? -1 : nb ? 1 : aa[i].localeCompare(ba[i]);
  }
  return 0;
}
function findClaudeBin(env = process.env) {
  if (env.CODEX_ORCH_CLAUDE_BIN) return env.CODEX_ORCH_CLAUDE_BIN;
  for (const dir2 of (env.PATH ?? env.Path ?? "").split(path4.delimiter).filter(Boolean)) {
    const bin = path4.join(dir2, process.platform === "win32" ? "claude.exe" : "claude");
    try {
      if (!fs3.statSync(bin).isFile()) continue;
      fs3.accessSync(bin, process.platform === "win32" ? fs3.constants.F_OK : fs3.constants.X_OK);
      return bin;
    } catch {
    }
  }
  if (process.platform !== "win32" || !env.LOCALAPPDATA) return void 0;
  const root = path4.join(env.LOCALAPPDATA, "Claude-Data");
  const candidates = [];
  for (const install of directories(root)) {
    const code = path4.join(root, install, "claude-code");
    for (const version of directories(code).filter((v) => /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(v))) {
      for (const arch of directories(path4.join(code, version))) {
        const bin = path4.join(code, version, arch, "claude.exe");
        try {
          const stat = fs3.statSync(bin);
          if (stat.isFile()) candidates.push({ bin, version, mtime: stat.mtimeMs });
        } catch {
        }
      }
    }
  }
  return candidates.sort((a, b) => compareVersions(b.version, a.version) || b.mtime - a.mtime)[0]?.bin;
}
function metadata(home, id) {
  if (!safeId(id)) return null;
  try {
    return JSON.parse(fs3.readFileSync(path4.join(home, "claude", "sessions", `${id}.json`), "utf8"));
  } catch {
    return null;
  }
}
var transcriptPaths = /* @__PURE__ */ new Map();
var clip = (v, n) => typeof v === "string" && v.trim() ? v.replace(/\s+/g, " ").trim().slice(0, n) : void 0;
function isUserPrompt(content) {
  if (typeof content === "string") return !content.trimStart().startsWith("<");
  return Array.isArray(content) && content.some((c) => c?.type === "text" && typeof c.text === "string" && !c.text.trimStart().startsWith("<"));
}
function readClaudeTranscript(id) {
  if (!safeId(id)) return {};
  const projects = process.env.CODEX_ORCH_CLAUDE_PROJECTS ?? path4.join(os3.homedir(), ".claude", "projects");
  const key = JSON.stringify([path4.resolve(projects), id]);
  let cached = transcriptPaths.get(key);
  if (!cached || Date.now() - cached.at >= 6e4) {
    const file = directories(projects).map((dir2) => path4.join(projects, dir2, `${id}.jsonl`)).find((file2) => {
      try {
        return fs3.statSync(file2).isFile();
      } catch {
        return false;
      }
    });
    cached = { at: Date.now(), file };
    if (transcriptPaths.size >= 500) transcriptPaths.delete(transcriptPaths.keys().next().value);
    transcriptPaths.set(key, cached);
  }
  if (!cached.file) return {};
  let fd;
  try {
    fd = fs3.openSync(cached.file, "r");
    const stat = fs3.fstatSync(fd);
    const start = Math.max(0, stat.size - 64 * 1024);
    const buf = Buffer.alloc(Math.min(stat.size, 64 * 1024));
    let text = buf.subarray(0, fs3.readSync(fd, buf, 0, buf.length, start)).toString("utf8");
    if (start) text = text.includes("\n") ? text.slice(text.indexOf("\n") + 1) : "";
    const result = { lastActivityAt: stat.mtime.toISOString() };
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
        if (excerpt) result.lastAssistantText = excerpt;
        else delete result.lastAssistantText;
        for (const c of Array.isArray(content) ? content : []) {
          if (c?.type !== "tool_use" || typeof c.name !== "string" || !/(^|__)wrap_up$/.test(c.name)) continue;
          const recap = clip(c.input?.recap, 300), ask = clip(c.input?.ask, 120);
          if (recap) result.recap = recap;
          if (ask) result.pendingAsk = ask;
          else delete result.pendingAsk;
        }
      } catch {
      }
    }
    return result;
  } catch {
    return {};
  } finally {
    if (fd !== void 0) fs3.closeSync(fd);
  }
}
function fallback(home) {
  const dir2 = path4.join(home, "claude", "sessions");
  const sessions = [];
  try {
    for (const entry of fs3.readdirSync(dir2, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      try {
        if (Date.now() - fs3.statSync(path4.join(dir2, entry.name)).mtimeMs >= 15 * 6e4) continue;
        const data = JSON.parse(fs3.readFileSync(path4.join(dir2, entry.name), "utf8"));
        if (typeof data?.sessionId !== "string" || !safeId(data.sessionId)) continue;
        const transcript = readClaudeTranscript(data.sessionId);
        sessions.push({
          pid: 0,
          sessionId: data.sessionId,
          name: nullableString(data.sessionName),
          cwd: nullableString(data.cwd) ?? "",
          status: "unknown",
          kind: null,
          startedAt: null,
          ...transcript,
          model: nullableString(data.model) ?? transcript.model ?? null
        });
      } catch {
      }
    }
  } catch {
  }
  return sessions;
}
var cache = /* @__PURE__ */ new Map();
var resolvedClaude;
function cachedClaudeBin() {
  const stale = !resolvedClaude || (resolvedClaude.bin ? !fs3.existsSync(resolvedClaude.bin) : Date.now() - resolvedClaude.at > 6e4);
  if (stale) resolvedClaude = { bin: findClaudeBin(), at: Date.now() };
  return resolvedClaude.bin;
}
async function listClaudeSessions(home, opts = {}) {
  const key = JSON.stringify([path4.resolve(home), opts.bin ?? null, process.env.CODEX_ORCH_CLAUDE_PROJECTS ?? os3.homedir()]);
  const now = Date.now();
  const cached = cache.get(key);
  if (cached && now >= cached.at && now - cached.at < 3e4) return (await cached.value).map((s) => ({ ...s }));
  const bin = opts.bin ?? cachedClaudeBin();
  const value = (async () => {
    if (!bin) return fallback(home);
    try {
      const js = /\.(m?js|cjs)$/i.test(bin);
      const { stdout } = await execute(js ? process.execPath : bin, [...js ? [bin] : [], "agents", "--json"], {
        timeout: opts.timeoutMs ?? 5e3,
        windowsHide: true,
        encoding: "utf8",
        maxBuffer: 1024 * 1024
      });
      const data = JSON.parse(stdout);
      if (!Array.isArray(data)) return fallback(home);
      return data.filter((s) => s && typeof s.sessionId === "string" && Number.isInteger(s.pid) && s.pid > 0).map((s) => {
        const transcript = readClaudeTranscript(s.sessionId);
        return {
          pid: s.pid,
          sessionId: s.sessionId,
          name: nullableString(s.name),
          cwd: nullableString(s.cwd) ?? "",
          status: nullableString(s.status) ?? "unknown",
          kind: nullableString(s.kind),
          startedAt: nullableString(s.startedAt),
          ...transcript,
          model: nullableString(metadata(home, s.sessionId)?.model) ?? nullableString(s.model) ?? transcript.model ?? null,
          ...typeof s.waitingFor === "string" ? { waitingFor: s.waitingFor.slice(0, 80) } : {}
        };
      });
    } catch {
      return fallback(home);
    }
  })();
  cache.set(key, { at: now, value });
  return (await value).map((s) => ({ ...s }));
}
function renewsCredentials(session) {
  try {
    const data = JSON.parse(fs3.readFileSync(path4.join(os3.homedir(), ".claude", "sessions", `${session.pid}.json`), "utf8"));
    return data?.sessionId !== session.sessionId || data.entrypoint !== "claude-desktop";
  } catch {
    return true;
  }
}
var isScratchSession = (session) => /[\\/]scratch-workspaces[\\/]/i.test(session.cwd);

// src/codex-runner.ts
import { spawn, spawnSync } from "node:child_process";
import fs4 from "node:fs";
import path5 from "node:path";
function resolveCodex(override, env = process.env) {
  if (override) {
    if (/\.(m?js|cjs)$/i.test(override)) return { command: process.execPath, prefixArgs: [override] };
    return { command: override, prefixArgs: [] };
  }
  const dirs = (env.PATH ?? env.Path ?? "").split(path5.delimiter).filter(Boolean);
  const isWin = process.platform === "win32";
  for (const d of dirs) {
    if (isWin) {
      const exe = path5.join(d, "codex.exe");
      if (fs4.existsSync(exe)) return { command: exe, prefixArgs: [] };
      const cmd = path5.join(d, "codex.cmd");
      if (fs4.existsSync(cmd)) {
        const js = path5.join(d, "node_modules", "@openai", "codex", "bin", "codex.js");
        if (fs4.existsSync(js)) return { command: process.execPath, prefixArgs: [js] };
      }
    } else {
      const bin = path5.join(d, "codex");
      try {
        fs4.accessSync(bin, fs4.constants.X_OK);
        return { command: bin, prefixArgs: [] };
      } catch {
      }
    }
  }
  return null;
}
function killTree(pid, force) {
  try {
    if (process.platform === "win32") {
      const args = ["/PID", String(pid), "/T"];
      if (force) args.push("/F");
      const result = spawnSync("taskkill", args, { stdio: "ignore", windowsHide: true });
      if (force && (result.error || result.status !== 0)) process.kill(pid, "SIGKILL");
    } else {
      process.kill(-pid, force ? "SIGKILL" : "SIGINT");
    }
  } catch {
    try {
      process.kill(pid, force ? "SIGKILL" : "SIGINT");
    } catch {
    }
  }
}
function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

// src/dashboard/assemble.mjs
import fs5 from "node:fs";
import path6 from "node:path";
import { fileURLToPath } from "node:url";
function source(file) {
  return fs5.readFileSync(file, "utf8").replace(/\r\n/g, "\n").replace(/^[ \t]*(?:\/\/[^\n]*|\/\*(?:(?!\*\/)[^\n])*\*\/[ \t]*|<!--(?:(?!-->)[^\n])*-->[ \t]*)(?:\n|$)/, "");
}
function assembleDashboard(dir2 = path6.dirname(fileURLToPath(import.meta.url))) {
  const concatenate = (folder, extension) => fs5.readdirSync(path6.join(dir2, folder)).filter((file) => file.endsWith(extension)).sort().map((file) => source(path6.join(dir2, folder, file))).join("");
  return source(path6.join(dir2, "template.html")).replace(
    /<!-- DASHBOARD_(STYLES|SCRIPTS|VENDOR) -->\n/g,
    // Vendor files (GSAP, licence banner kept) are inlined verbatim: the CSP allows no external script.
    (_, section) => section === "STYLES" ? concatenate("styles", ".css") : section === "VENDOR" ? ["gsap.min.js", "Flip.min.js"].map((file) => fs5.readFileSync(path6.join(dir2, "vendor", file), "utf8") + "\n").join("") : concatenate("scripts", ".js")
  );
}

// src/dashboard.ts
import fs16 from "node:fs";
import http from "node:http";
import path18 from "node:path";
import { createHash } from "node:crypto";
import { gzipSync as gzipSync2 } from "node:zlib";
import { fileURLToPath as fileURLToPath3 } from "node:url";

// src/worktree.ts
import { execFile as execFile2, spawnSync as spawnSync2 } from "node:child_process";
import fs6 from "node:fs";
import path7 from "node:path";
import { promisify as promisify2 } from "node:util";
var ORCH_DIR = ".codex-orch";
var GitError = class extends Error {
};
function git(cwd, args, allowFail = false) {
  const r = spawnSync2("git", args, { cwd, encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw new GitError(`git introuvable : ${r.error.message}`);
  if (r.status !== 0 && !allowFail) {
    throw new GitError(`git ${args.join(" ")} : ${(r.stderr || r.stdout).trim().split("\n").slice(-4).join(" | ")}`);
  }
  return (r.stdout ?? "").replace(/\s+$/, "");
}
function branchesContaining(root, commit, first) {
  const refs = git(root, ["for-each-ref", "--contains", commit, "--format=%(refname)", "refs/heads", "refs/remotes"], true).split(/\r?\n/).map((ref) => ref.trim()).filter((ref) => ref && !ref.includes("/codex-orch/") && !ref.endsWith("/HEAD")).map((ref) => ref.replace(/^refs\/(heads|remotes)\//, ""));
  return first && refs.includes(first) ? [first, ...refs.filter((ref) => ref !== first)] : refs;
}
function alreadyIn(root, base, head, target) {
  const r = spawnSync2("git", ["merge-tree", "--write-tree", `--merge-base=${base}`, target, head], { cwd: root, encoding: "utf8", windowsHide: true });
  if (r.status !== 0) return false;
  const merged = (r.stdout ?? "").split(/\r?\n/)[0]?.trim();
  return !!merged && merged === git(root, ["rev-parse", `${target}^{tree}`], true);
}
function worktreeClean(wt) {
  if (!fs6.existsSync(wt)) return true;
  return gitOk(wt, ["diff", "--quiet", "HEAD"]) && git(wt, ["status", "--porcelain"], true) === "";
}
function gitOk(cwd, args) {
  return spawnSync2("git", args, { cwd, windowsHide: true, stdio: "ignore" }).status === 0;
}
function isWorktree(root, wt) {
  if (!fs6.existsSync(wt)) return false;
  const normalize2 = (p) => process.platform === "win32" ? path7.resolve(p).toLowerCase() : path7.resolve(p);
  try {
    if (normalize2(git(wt, ["rev-parse", "--show-toplevel"])) !== normalize2(wt)) return false;
    return git(root, ["worktree", "list", "--porcelain"]).split("\n").some((line) => line.startsWith("worktree ") && normalize2(line.slice(9)) === normalize2(wt));
  } catch {
    return false;
  }
}
function jobChanges(j) {
  const statArgs = ["diff", "--stat=100", "--stat-graph-width=24"];
  const scope = ["--", ".", `:(exclude)${ORCH_DIR}`];
  try {
    if (!isWorktree(j.repoRoot, j.worktree)) {
      return { stat: git(j.repoRoot, [...statArgs, j.baseCommit, j.branch, ...scope], true), untracked: [] };
    }
    const stat = git(j.worktree, [...statArgs, j.baseCommit, ...scope], true);
    const others = git(j.worktree, ["ls-files", "--others", "--exclude-standard"], true);
    const untracked = others ? others.split("\n").filter((f) => f && !f.startsWith(`${ORCH_DIR}/`)) : [];
    return { stat, untracked: untracked.slice(0, 50) };
  } catch {
    return { stat: "", untracked: [] };
  }
}
function removeWorktree(root, wt, branch) {
  try {
    if (fs6.existsSync(wt)) {
      git(root, ["worktree", "remove", "--force", wt], true);
      if (fs6.existsSync(wt)) fs6.rmSync(wt, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  } finally {
    try {
      git(root, ["worktree", "prune"], true);
    } finally {
      git(root, ["branch", "-D", branch], true);
    }
  }
}
var execFileAsync = promisify2(execFile2);
async function removeWorktreeAsync(root, wt, branch) {
  const runGit = async (args) => {
    try {
      await execFileAsync("git", args, { cwd: root, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
    } catch (e) {
      const error = e;
      if (typeof error.code !== "number" && !error.signal) throw error;
    }
  };
  try {
    if (fs6.existsSync(wt)) {
      await runGit(["worktree", "remove", "--force", wt]);
      if (fs6.existsSync(wt)) {
        await fs6.promises.rm(wt, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      }
    }
  } finally {
    try {
      await runGit(["worktree", "prune"]);
    } finally {
      await runGit(["branch", "-D", branch]);
    }
  }
}

// src/projects.ts
import { execFileSync } from "node:child_process";
import fs7 from "node:fs";
import path8 from "node:path";
var cache2 = /* @__PURE__ */ new Map();
var kindCache = /* @__PURE__ */ new Map();
var mascotHues = [0, 35, 60, 140, 180, 215, 265, 320];
function projectKind(root) {
  const saved = kindCache.get(root);
  if (saved) return saved;
  let entries = [];
  try {
    entries = fs7.readdirSync(root);
  } catch {
  }
  const has = (name) => entries.includes(name);
  const kind = has("Cargo.toml") ? "rust" : has("go.mod") ? "go" : entries.some((name) => /\.(csproj|sln)$/i.test(name)) ? "dotnet" : ["pyproject.toml", "requirements.txt", "setup.py"].some(has) ? "python" : has("package.json") ? has("index.html") || entries.some((name) => /^(vite|next)\.config\./.test(name)) ? "web" : "node" : entries.length > 0 && entries.every((name) => name === "docs" || name.toLowerCase().endsWith(".md")) ? "docs" : "other";
  if (kindCache.size >= 500) kindCache.delete(kindCache.keys().next().value);
  kindCache.set(root, kind);
  return kind;
}
function identifyProjects(projects) {
  const unique = new Map(projects.map((project) => [project.key, project]));
  const assigned = /* @__PURE__ */ new Map();
  const used = /* @__PURE__ */ new Set();
  for (const [key] of [...unique].sort(([a], [b]) => a.localeCompare(b))) {
    const hash = fnv1a(key);
    let mascot = hash % 8 + 1;
    for (let offset = 0; used.has(mascot) && offset < 8; offset++) mascot = (hash + offset) % 8 + 1;
    assigned.set(key, mascot);
    used.add(mascot);
  }
  return projects.map((project) => {
    const mascot = assigned.get(project.key);
    return { ...project, mascot, hue: mascotHues[mascot - 1], kind: projectKind(project.root) };
  });
}
function fnv1a(value) {
  let hash = 2166136261;
  for (const byte of Buffer.from(value, "utf8")) {
    hash ^= byte;
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}
function canonical(dir2) {
  const resolved = path8.resolve(dir2);
  try {
    return fs7.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}
var normalize = (dir2) => {
  const resolved = canonical(dir2).replace(/\\/g, "/");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
};
function resolveProject(dir2) {
  const key = normalize(dir2);
  const saved = cache2.get(key);
  if (saved) return saved;
  let root;
  let git2 = false;
  try {
    const common = execFileSync("git", ["-C", path8.resolve(dir2), "rev-parse", "--path-format=absolute", "--git-common-dir"], {
      encoding: "utf8",
      timeout: 3e3,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    }).trim();
    if (!common) throw new Error("Empty git directory");
    root = canonical(path8.dirname(common));
    git2 = true;
  } catch {
    root = canonical(dir2.split(/[\\/]\.(?:claude|codex-orch)[\\/]worktrees[\\/]/i)[0]);
  }
  const value = { project: { key: normalize(root), name: path8.basename(root) || root, root }, git: git2 };
  if (cache2.size >= 500) cache2.delete(cache2.keys().next().value);
  cache2.set(key, value);
  return value;
}
function projectOf(dir2) {
  return { ...resolveProject(dir2).project };
}
function sessionProject(cwd, linked) {
  const own = resolveProject(cwd);
  if (own.git) return { ...own.project };
  const prefix = own.project.key.replace(/\/$/, "") + "/";
  const counts = /* @__PURE__ */ new Map();
  for (const project of linked) {
    if (!project.key.startsWith(prefix)) continue;
    const entry = counts.get(project.key) ?? { project, count: 0 };
    entry.count++;
    counts.set(project.key, entry);
  }
  return { ...[...counts.values()].sort((a, b) => b.count - a.count)[0]?.project ?? own.project };
}
var NAMES_FILE = "project-names.json";
function projectNames(home) {
  try {
    const value = JSON.parse(fs7.readFileSync(path8.join(home, NAMES_FILE), "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).filter((entry) => typeof entry[1] === "string"));
  } catch {
    return {};
  }
}
function renameProject(home, key, name) {
  if (typeof key !== "string" || !key || key.length > 1024) throw new Error("Cl\xE9 de projet invalide");
  if (typeof name !== "string") throw new Error("Nom invalide");
  const clean = name.trim();
  if (clean.length > 80 || /[\u0000-\u001f\u007f]/.test(clean)) throw new Error("Nom invalide (80 caract\xE8res au plus)");
  const names = projectNames(home);
  if (clean) names[key] = clean;
  else delete names[key];
  if (Object.keys(names).length > 500) throw new Error("Trop de projets renomm\xE9s");
  writeJsonAtomic(path8.join(home, NAMES_FILE), names, { pretty: true });
}

// src/usage.ts
import fs8 from "node:fs";
import os4 from "node:os";
import path9 from "node:path";
import { spawn as spawn2 } from "node:child_process";
function number(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}
function window(v, camel) {
  if (!v || typeof v !== "object") return null;
  const usedPercent = number(camel ? v.usedPercent : v.used_percent);
  if (usedPercent === null) return null;
  return {
    usedPercent,
    windowMinutes: number(camel ? v.windowDurationMins : v.window_minutes),
    resetsAt: number(camel ? v.resetsAt : v.resets_at),
    reset: false
  };
}
function withResets(snapshot, now) {
  if (!snapshot) return null;
  const update = (w) => {
    if (!w) return null;
    const reset = w.resetsAt !== null && w.resetsAt * 1e3 <= now;
    return { ...w, reset, usedPercent: reset ? 0 : w.usedPercent };
  };
  return { ...snapshot, primary: update(snapshot.primary), secondary: update(snapshot.secondary) };
}
function tail(file) {
  const fd = fs8.openSync(file, "r");
  try {
    const size = fs8.fstatSync(fd).size;
    const start = Math.max(0, size - 64 * 1024);
    const buf = Buffer.alloc(Math.min(size, 64 * 1024));
    const text = buf.subarray(0, fs8.readSync(fd, buf, 0, buf.length, start)).toString("utf8");
    return start ? text.slice(text.indexOf("\n") + 1) : text;
  } finally {
    fs8.closeSync(fd);
  }
}
var rolloutCache = /* @__PURE__ */ new Map();
function readCodexLimits(opts = {}) {
  const dir2 = path9.resolve(opts.sessionsDir ?? path9.join(process.env.CODEX_HOME || path9.join(os4.homedir(), ".codex"), "sessions"));
  const now = opts.now ?? Date.now();
  const cached = rolloutCache.get(dir2);
  if (cached && now >= cached.at && now - cached.at < 3e4) return withResets(cached.value, now);
  const files = [];
  let recentOnly = true;
  const visit = (folder, depth) => {
    try {
      for (const entry of fs8.readdirSync(folder, { withFileTypes: true })) {
        const file = path9.join(folder, entry.name);
        if (recentOnly && depth === 2 && now - Date.UTC(Number(path9.basename(path9.dirname(folder))), Number(path9.basename(folder)) - 1, Number(entry.name) + 1) > 8 * 864e5) continue;
        if (entry.isDirectory() && depth < 3 && (depth === 0 ? /^\d{4}$/ : /^\d{2}$/).test(entry.name)) {
          visit(file, depth + 1);
        } else if (entry.isFile() && /^rollout-.*\.jsonl$/.test(entry.name)) {
          try {
            files.push({ file, mtime: fs8.statSync(file).mtimeMs });
          } catch {
          }
        }
      }
    } catch {
    }
  };
  visit(dir2, 0);
  if (!files.length) {
    recentOnly = false;
    visit(dir2, 0);
  }
  let value = null;
  outer: for (const { file } of files.sort((a, b) => b.mtime - a.mtime).slice(0, 20)) {
    try {
      for (const line of tail(file).split("\n").reverse()) {
        try {
          const event = JSON.parse(line);
          const limits = event?.payload?.rate_limits;
          if (event?.type !== "event_msg" || event.payload?.type !== "token_count" || !limits || typeof limits !== "object") continue;
          if (typeof event.timestamp !== "string" || !Number.isFinite(Date.parse(event.timestamp))) continue;
          value = {
            source: "codex-rollout",
            observedAt: event.timestamp,
            planType: typeof limits.plan_type === "string" ? limits.plan_type : null,
            primary: window(limits.primary, false),
            secondary: window(limits.secondary, false)
          };
          break outer;
        } catch {
        }
      }
    } catch {
    }
  }
  rolloutCache.set(dir2, { at: now, value });
  return withResets(value, now);
}
var lastRefresh;
var refreshing;
async function refreshCodexLimits(opts = {}) {
  const now = opts.now ?? Date.now();
  if (refreshing) {
    try {
      return withResets(await refreshing, now);
    } catch {
      return null;
    }
  }
  if (lastRefresh && now >= lastRefresh.at && now - lastRefresh.at < 3e5) return withResets(lastRefresh.value, now);
  const codex = resolveCodex(opts.codexBin ?? process.env.CODEX_ORCH_CODEX_BIN);
  if (!codex) return null;
  lastRefresh = { at: now, value: null };
  refreshing = new Promise((resolve) => {
    const child = spawn2(codex.command, [...codex.prefixArgs, "app-server"], {
      env: cleanEnv(),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32"
    });
    let done = false;
    let initialized = false;
    let buffer = "";
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (child.pid) killTree(child.pid, true);
      child.kill("SIGKILL");
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), opts.timeoutMs ?? 15e3);
    const send2 = (message) => child.stdin.write(JSON.stringify(message) + "\n");
    child.on("error", () => finish(null));
    child.on("close", () => finish(null));
    child.stdin.on("error", () => finish(null));
    child.stderr.resume();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (data) => {
      buffer += data;
      let end;
      while (!done && (end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        try {
          const reply = JSON.parse(line);
          if (reply.id === 1 && !initialized) {
            if (reply.error || !reply.result) {
              finish(null);
              return;
            }
            initialized = true;
            send2({ jsonrpc: "2.0", method: "initialized" });
            send2({ jsonrpc: "2.0", id: 2, method: "account/rateLimits/read", params: { excludeResetCreditDetails: true } });
          } else if (reply.id === 2 && initialized) {
            const limits = reply.result?.rateLimits;
            finish(!reply.error && limits && typeof limits === "object" ? {
              source: "codex-app-server",
              observedAt: new Date(now).toISOString(),
              planType: typeof limits.planType === "string" ? limits.planType : null,
              primary: window(limits.primary, true),
              secondary: window(limits.secondary, true)
            } : null);
          }
        } catch {
        }
      }
      if (buffer.length > 1024 * 1024) finish(null);
    });
    send2({ jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "codex-orch", version: "0.4.0" } } });
  });
  try {
    lastRefresh.value = await refreshing;
    return withResets(lastRefresh.value, now);
  } catch {
    return null;
  } finally {
    refreshing = void 0;
  }
}
function readClaudeLimits(home, now = Date.now()) {
  try {
    const value = JSON.parse(fs8.readFileSync(path9.join(home, "claude-limits.json"), "utf8"));
    if (!["claude-statusline", "claude-api"].includes(value?.source) || typeof value.observedAt !== "string" || !Number.isFinite(Date.parse(value.observedAt))) return null;
    const readWindow = (v) => window(v && { ...v, windowDurationMins: v.windowMinutes }, true);
    return withResets({
      source: value.source,
      observedAt: value.observedAt,
      planType: typeof value.planType === "string" ? value.planType : null,
      primary: readWindow(value.primary),
      secondary: readWindow(value.secondary)
    }, now);
  } catch {
    return null;
  }
}

// src/job-lifecycle.ts
import fs10 from "node:fs";
import path11 from "node:path";

// src/job-store.ts
import fs9 from "node:fs";
import path10 from "node:path";
import { gzipSync } from "node:zlib";
var ACTIVE = ["queued", "running"];
var CLOSED = ["merged", "discarded"];
var INTERRUPTED = ["failed", "timeout", "quota"];
var FINISHED = ["done", "failed", "timeout", "quota", "cancelled"];
var NEXT = {
  queued: ["running", "failed", "cancelled"],
  running: FINISHED,
  done: ["queued", "merged", "discarded"],
  failed: ["queued", "merged", "discarded"],
  timeout: ["queued", "merged", "discarded"],
  quota: ["queued", "merged", "discarded"],
  cancelled: ["queued", "merged", "discarded"],
  merged: [],
  discarded: []
};
function canTransition(from, to) {
  return from === to || (NEXT[from] ?? []).includes(to);
}
var TransitionError = class extends Error {
  id;
  from;
  to;
  constructor(id, from, to) {
    super(`Transition refus\xE9e pour ${id} : ${from} \u2192 ${to}.`);
    this.id = id;
    this.from = from;
    this.to = to;
  }
};
var STALE_AFTER_MS = 12 * 36e5;
function jobFacts(j, now = Date.now()) {
  const runs = Array.isArray(j.runs) ? j.runs : [];
  const active = ACTIVE.includes(j.state);
  const stale = (INTERRUPTED.includes(j.state) || j.state === "cancelled") && now - Date.parse(j.updatedAt) > STALE_AFTER_MS && !(typeof j.resetAt === "number" && j.resetAt > now);
  const lastRun = runs.at(-1);
  const fixing = j.state === "running" && lastRun?.kind === "fix" && !lastRun.endedAt;
  const labels = {
    queued: "En file",
    running: "En cours",
    done: "V\xE9rif. Claude",
    merged: "Fusionn\xE9e",
    discarded: "Abandonn\xE9e",
    failed: "\xC9chec",
    timeout: "D\xE9lai d\xE9pass\xE9",
    quota: "Interrompue (quota)",
    cancelled: "Annul\xE9e"
  };
  const n = (v) => typeof v === "number" && Number.isFinite(v) ? Math.max(0, v) : 0;
  return {
    group: stale ? "closed" : active ? "live" : j.state === "done" ? "review" : j.state === "merged" ? "merged" : j.state === "discarded" || j.state === "cancelled" ? "closed" : "failed",
    label: stale ? "En suspens" : fixing ? "Correction" : labels[j.state],
    fixing,
    active,
    closed: CLOSED.includes(j.state),
    interrupted: INTERRUPTED.includes(j.state),
    stale,
    needsReview: j.state === "done",
    startedAt: runs[0]?.startedAt ?? j.createdAt,
    endedAt: active ? null : runs.at(-1)?.endedAt ?? j.updatedAt,
    tokens: j.usageIncomplete ? null : n(j.usage?.input_tokens) + n(j.usage?.output_tokens)
  };
}
function jobsDir(home) {
  return path10.join(home, "jobs");
}
function jobDirIn(home, id) {
  if (!/^[a-z0-9-]+$/i.test(id)) throw new Error(`job_id invalide : ${id}`);
  return path10.join(jobsDir(home), id);
}
function sleepSync2(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
function writeJob(dir2, job) {
  job.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
  writeJsonAtomic(path10.join(dir2, "job.json"), job, { pretty: true });
}
function workerPidAt(dir2, job) {
  try {
    const pid = Number.parseInt(fs9.readFileSync(path10.join(dir2, "worker.pid"), "utf8"), 10);
    if (pid) job.workerPid = pid;
  } catch {
  }
  return job;
}
function readJobFile(dir2) {
  return retryFs(() => JSON.parse(fs9.readFileSync(path10.join(dir2, "job.json"), "utf8")), 40, true);
}
function readJobAt(dir2) {
  return workerPidAt(dir2, readJobFile(dir2));
}
function jobFileVersion(dir2) {
  const stat = fs9.statSync(path10.join(dir2, "job.json"));
  return `${stat.mtimeMs}:${stat.size}`;
}
var jobCache = /* @__PURE__ */ new Map();
function listJobsIn(home) {
  const d = path10.resolve(jobsDir(home));
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  for (const id of fs9.existsSync(d) ? fs9.readdirSync(d) : []) {
    const dir2 = path10.join(d, id);
    seen.add(dir2);
    try {
      const version = jobFileVersion(dir2);
      let cached = jobCache.get(dir2);
      if (!cached || cached.version !== version) {
        cached = { version, job: readJobFile(dir2) };
        jobCache.set(dir2, cached);
      }
      out.push(workerPidAt(dir2, structuredClone(cached.job)));
    } catch {
      jobCache.delete(dir2);
    }
  }
  for (const dir2 of jobCache.keys()) if (path10.dirname(dir2) === d && !seen.has(dir2)) jobCache.delete(dir2);
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
function pruneClosedJobs(home, days, now = Date.now()) {
  const root = path10.resolve(jobsDir(home));
  const removed = [];
  let entries;
  try {
    entries = fs9.readdirSync(root, { withFileTypes: true });
  } catch {
    return removed;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[a-z0-9-]+$/i.test(entry.name)) continue;
    const dir2 = jobDirIn(home, entry.name);
    try {
      if (path10.dirname(path10.resolve(dir2)) !== root || fs9.lstatSync(dir2).isSymbolicLink()) continue;
      const j = readJobAt(dir2);
      if (j.id !== entry.name || !CLOSED.includes(j.state) || typeof j.worktree !== "string" || !j.worktree) continue;
      const events = path10.join(dir2, "events.jsonl");
      if (fs9.existsSync(events)) {
        writeFileAtomic(`${events}.gz`, gzipSync(fs9.readFileSync(events)));
        fs9.unlinkSync(events);
      }
      if (!days || !(now - Date.parse(j.updatedAt) > days * 864e5)) continue;
      try {
        fs9.lstatSync(j.worktree);
        continue;
      } catch (error) {
        if (error.code !== "ENOENT") continue;
      }
      fs9.rmSync(dir2, { recursive: true, force: true });
      jobCache.delete(path10.resolve(dir2));
      removed.push(entry.name);
    } catch {
    }
  }
  return removed;
}
var LOCK_STALE_MS = 15e3;
var LOCK_WAIT_MS = 5e3;
function withLock(dir2, fn) {
  const lock = path10.join(dir2, "job.lock");
  const t0 = Date.now();
  for (; ; ) {
    try {
      fs9.closeSync(fs9.openSync(lock, "wx"));
      break;
    } catch (e) {
      if (e.code !== "EEXIST" && e.code !== "EPERM") throw e;
      try {
        if (Date.now() - fs9.statSync(lock).mtimeMs > LOCK_STALE_MS) fs9.rmSync(lock, { force: true });
      } catch {
      }
      if (Date.now() - t0 > LOCK_WAIT_MS) throw new Error(`job.json verrouill\xE9 depuis plus de ${LOCK_WAIT_MS / 1e3} s : ${dir2}`);
      sleepSync2(10);
    }
  }
  try {
    return fn();
  } finally {
    fs9.rmSync(lock, { force: true });
  }
}
function updateJob(dir2, mutate) {
  return withLock(dir2, () => {
    const job = readJobAt(dir2);
    const from = job.state;
    if (mutate(job) === false) return job;
    if (!canTransition(from, job.state)) throw new TransitionError(job.id, from, job.state);
    writeJob(dir2, job);
    return job;
  });
}

// src/job-lifecycle.ts
function jobDir(cfg2, id) {
  return jobDirIn(cfg2.home, id);
}
function loadJob(cfg2, id) {
  const d = jobDir(cfg2, id);
  if (!fs10.existsSync(path11.join(d, "job.json"))) throw new Error(`Job inconnu : ${id}`);
  return readJobAt(d);
}
function listJobs(cfg2) {
  return listJobsIn(cfg2.home);
}
function cancelJob(cfg2, id) {
  const dir2 = jobDir(cfg2, id);
  const job = loadJob(cfg2, id);
  if (!ACTIVE.includes(job.state)) return job;
  fs10.writeFileSync(path11.join(dir2, "cancel.flag"), (/* @__PURE__ */ new Date()).toISOString());
  if (isAlive(job.workerPid)) return job;
  if (job.codexPid && isAlive(job.codexPid)) killTree(job.codexPid, true);
  return updateJob(dir2, (fresh) => {
    if (!ACTIVE.includes(fresh.state) || isAlive(fresh.workerPid)) return false;
    fresh.state = "cancelled";
    fresh.error = "Job annul\xE9.";
    fresh.codexPid = void 0;
  });
}
async function waitForState(cfg2, id, states, timeoutMs) {
  const t0 = Date.now();
  for (; ; ) {
    const j = loadJob(cfg2, id);
    if (states.includes(j.state) || Date.now() - t0 > timeoutMs) return j;
    await new Promise((r) => setTimeout(r, 200));
  }
}
function closeReason(job, reason, wasActive = false) {
  let into = [];
  if (job.headCommit && job.headCommit !== job.baseCommit) {
    try {
      into = branchesContaining(job.repoRoot, job.headCommit, job.baseBranch);
    } catch {
    }
  }
  if (!into.length) {
    try {
      const tip = git(job.repoRoot, ["rev-parse", "--verify", "-q", job.branch], true);
      if (tip && tip !== job.headCommit && git(job.repoRoot, ["merge-base", tip, job.baseCommit], true) !== tip) into = branchesContaining(job.repoRoot, tip, job.baseBranch);
    } catch {
    }
  }
  if (into.length) return { state: "merged", reason: `Int\xE9gr\xE9e hors codex_merge, dans ${into.slice(0, 3).join(", ")}${into.length > 3 ? "\u2026" : ""}` };
  if (job.headCommit && job.headCommit !== job.baseCommit) {
    try {
      if (alreadyIn(job.repoRoot, job.baseCommit, job.headCommit, job.baseBranch)) return { state: "merged", reason: `Int\xE9gr\xE9e hors codex_merge : son contenu est d\xE9j\xE0 dans ${job.baseBranch}` };
    } catch {
    }
  }
  const given = reason?.trim().slice(0, 300);
  return { state: "discarded", reason: given || (wasActive ? "Arr\xEAt\xE9e pendant l'ex\xE9cution, sans raison donn\xE9e" : job.error?.slice(0, 300) || `Abandonn\xE9e sans raison donn\xE9e (\xE9tat : ${job.state})`) };
}
var SETTLE_FROM = ["done", "failed", "timeout", "quota", "cancelled"];
var settledTips = /* @__PURE__ */ new Map();
var settlingIntegratedJobs = false;
async function settleIntegratedJobs(cfg2) {
  if (settlingIntegratedJobs) return [];
  settlingIntegratedJobs = true;
  try {
    const settled = [];
    for (const job of listJobsIn(cfg2.home).filter((j) => SETTLE_FROM.includes(j.state) && j.headCommit && j.headCommit !== j.baseCommit)) {
      try {
        const tip = git(job.repoRoot, ["rev-parse", job.baseBranch], true);
        if (!tip || settledTips.get(job.id) === tip) continue;
        settledTips.set(job.id, tip);
        const close = closeReason(job);
        if (close.state !== "merged" || !worktreeClean(job.worktree)) continue;
        await removeWorktreeAsync(job.repoRoot, job.worktree, job.branch);
        updateJob(jobDirIn(cfg2.home, job.id), (fresh) => {
          if (!SETTLE_FROM.includes(fresh.state)) return;
          fresh.state = "merged";
          fresh.closeReason = close.reason;
        });
        settled.push(job.id);
      } catch {
      }
    }
    return settled;
  } finally {
    settlingIntegratedJobs = false;
  }
}
function prLink(value) {
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("pr_url invalide : URL compl\xE8te attendue (https://\u2026).");
  }
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.href.length > 500) {
    throw new Error("pr_url invalide : lien http(s) sans identifiants, 500 caract\xE8res au plus.");
  }
  return url.href;
}
async function discardJob(cfg2, id, reason, opts = {}) {
  if (opts.prUrl !== void 0 && !opts.integrated) throw new Error("pr_url exige integrated: true.");
  const prUrl = opts.prUrl === void 0 ? void 0 : prLink(opts.prUrl);
  const dir2 = jobDir(cfg2, id);
  let job = loadJob(cfg2, id);
  const wasActive = ACTIVE.includes(job.state);
  if (ACTIVE.includes(job.state)) {
    cancelJob(cfg2, id);
    job = await waitForState(cfg2, id, ["cancelled", "done", "failed", "timeout", "quota"], 2e4);
    if (ACTIVE.includes(job.state)) throw new Error(`Impossible d'arr\xEAter le job ${id} ; r\xE9essayez.`);
  }
  const close = opts.integrated ? { state: "merged", reason: reason?.trim().slice(0, 300) || "Int\xE9gr\xE9e par PR, hors codex_merge" } : closeReason(job, reason, wasActive);
  removeWorktree(job.repoRoot, job.worktree, job.branch);
  return updateJob(dir2, (fresh) => {
    fresh.state = close.state;
    fresh.closeReason = close.reason;
    if (prUrl) fresh.prUrl = prUrl;
  });
}

// src/access.ts
import { createPublicKey, timingSafeEqual, verify } from "node:crypto";
var TOKEN_HEADER = "x-codex-orch-token";
var CSRF_HEADER = "x-codex-orch-csrf";
var SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY"
};
var PAGE_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data: blob:; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; manifest-src 'self'; worker-src 'self'";
function tokenOk(given, token) {
  if (typeof given !== "string" || !given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}
async function authorize(req, cfg2, opts) {
  const host = (req.headers.host ?? "").toLowerCase();
  const proxied = ["cf-connecting-ip", "cf-ray", "cf-access-jwt-assertion", "x-forwarded-for"].some((h) => req.headers[h] !== void 0);
  const localHost = host === `127.0.0.1:${opts.port}` || host === `localhost:${opts.port}`;
  const local = !proxied && localHost;
  if (proxied && localHost) return { deny: 403, reason: "Requ\xEAte relay\xE9e sur un h\xF4te local refus\xE9e" };
  const hostname = /^([a-z0-9.-]+)(?::[0-9]+)?$/.exec(host)?.[1];
  if (!local && (!hostname || !cfg2.hosts.includes(hostname))) return { deny: 421, reason: "H\xF4te refus\xE9" };
  let user;
  if (!local) {
    const jwt = req.headers["cf-access-jwt-assertion"];
    if (typeof jwt !== "string" || !cfg2.accessTeam || !cfg2.accessAud) return { deny: 403, reason: "Cloudflare Access requis" };
    try {
      user = (await verifyAccessJwt(jwt, { team: cfg2.accessTeam, aud: cfg2.accessAud, emails: cfg2.accessEmails, certsUrl: cfg2.certsUrl })).email;
    } catch {
      return { deny: 403, reason: "JWT Cloudflare Access invalide" };
    }
  }
  const url = new URL(req.url ?? "/", `http://${host}`);
  const rawPath = (req.url ?? "/").split("?")[0];
  if (rawPath.startsWith("/assets/") && !/^\/assets\/[a-z0-9-]+\.(png|jpg|jpeg|webp|svg|woff2)$/.test(rawPath)) return { deny: 404, reason: "Introuvable" };
  if (local && url.pathname.startsWith("/api/") && !tokenOk(req.headers[TOKEN_HEADER], opts.token)) return { deny: 403, reason: "Jeton invalide" };
  if (req.method === "POST" && (req.headers[CSRF_HEADER] !== "1" || !local && req.headers.origin !== `https://${hostname}`)) return { deny: 403, reason: "Contr\xF4le CSRF refus\xE9" };
  return local ? { kind: "local" } : { kind: "remote", user };
}
var cache3 = /* @__PURE__ */ new Map();
async function download(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(5e3), redirect: "error" });
  if (!response.ok) throw new Error("Certificats Cloudflare Access indisponibles");
  const data = await response.json();
  if (!data || !Array.isArray(data.public_certs) && !Array.isArray(data.keys)) throw new Error("Certificats Cloudflare Access invalides");
  return data;
}
function keyFor(data, kid) {
  const cert = data.public_certs?.find((c) => c.kid === kid);
  if (cert) return createPublicKey(cert.cert);
  const jwk = data.keys?.find((k) => k.kid === kid && k.kty === "RSA" && (!k.alg || k.alg === "RS256") && (!k.use || k.use === "sig"));
  return jwk ? createPublicKey({ key: jwk, format: "jwk" }) : void 0;
}
async function publicKey(url, kid, now) {
  let entry = cache3.get(url);
  if (!entry || now >= entry.expires) {
    entry = { expires: now + 36e5, value: download(url), missing: /* @__PURE__ */ new Set() };
    cache3.set(url, entry);
  }
  try {
    let key = keyFor(await entry.value, kid);
    if (key) return key;
    if (!entry.missing.has(kid)) {
      entry.missing.add(kid);
      entry.refresh ??= download(url);
      entry.value = entry.refresh;
      try {
        key = keyFor(await entry.refresh, kid);
        entry.expires = now + 36e5;
      } finally {
        entry.refresh = void 0;
      }
      if (key) return key;
    }
    throw new Error("Cl\xE9 Cloudflare Access inconnue");
  } catch (error) {
    void entry.value.catch(() => {
      if (cache3.get(url) === entry) cache3.delete(url);
    });
    throw error;
  }
}
async function verifyAccessJwt(token, opts) {
  if (!/^[a-z0-9-]+$/i.test(opts.team) || !opts.aud) throw new Error("Configuration Cloudflare Access incompl\xE8te");
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((p) => !/^[a-zA-Z0-9_-]+$/.test(p))) throw new Error("JWT Access invalide");
  const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
  const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  if (header?.alg !== "RS256" || typeof header.kid !== "string" || !header.kid || header.crit !== void 0) throw new Error("Algorithme JWT Access refus\xE9");
  const now = opts.now ?? Date.now();
  const key = await publicKey(opts.certsUrl ?? `https://${opts.team}.cloudflareaccess.com/cdn-cgi/access/certs`, header.kid, now);
  if (key.asymmetricKeyType !== "rsa" || !verify("RSA-SHA256", Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2], "base64url"))) throw new Error("Signature JWT Access invalide");
  const seconds = now / 1e3;
  const numeric = (n) => typeof n === "number" && Number.isFinite(n);
  if (!claims || claims.iss !== `https://${opts.team}.cloudflareaccess.com`) throw new Error("\xC9metteur JWT Access invalide");
  if (!(typeof claims.aud === "string" ? claims.aud === opts.aud : Array.isArray(claims.aud) && claims.aud.includes(opts.aud))) throw new Error("Audience JWT Access invalide");
  if (!numeric(claims.exp) || claims.exp <= seconds - 60) throw new Error("JWT Access expir\xE9");
  for (const field of ["nbf", "iat"]) {
    if (claims[field] !== void 0 && (!numeric(claims[field]) || claims[field] > seconds + 60 || claims[field] >= claims.exp)) throw new Error("Dates JWT Access incoh\xE9rentes");
  }
  if (typeof claims.email !== "string" || !claims.email || opts.emails.length > 0 && !opts.emails.some((e) => e.toLowerCase() === claims.email.toLowerCase())) throw new Error("E-mail JWT Access refus\xE9");
  return { email: claims.email };
}

// src/job-view.ts
import fs11 from "node:fs";
import path13 from "node:path";
import { gunzipSync } from "node:zlib";

// src/summarize.ts
import path12 from "node:path";
function one(s, n) {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1) + "\u2026" : t;
}
function stripShell(cmd) {
  const m = /^(?:"[^"]*(?:pwsh|powershell|bash|sh|zsh|cmd)(?:\.exe)?"|\S*(?:pwsh|powershell|bash|sh|zsh|cmd)(?:\.exe)?)\s+(?:-NoProfile\s+)?(?:-Command|-lc|-c|\/c)\s+(.*)$/i.exec(cmd);
  if (!m) return cmd;
  let inner = m[1].trim();
  if (inner.startsWith('"') && inner.endsWith('"') || inner.startsWith("'") && inner.endsWith("'")) inner = inner.slice(1, -1);
  return inner;
}
function describeEvent(ev) {
  const item = ev.item;
  if (!ev.type.startsWith("item.") || !item) {
    if (ev.type === "turn.completed") return "tour termin\xE9";
    if (ev.type === "turn.failed" || ev.type === "error") return "erreur Codex";
    return void 0;
  }
  const verb = ev.type === "item.started" ? "\u25B6" : "\u2713";
  switch (item.type) {
    case "command_execution": {
      const code = item.exit_code;
      return `${verb} cmd: ${one(stripShell(String(item.command ?? "")), 90)}${code !== null && code !== void 0 ? ` (exit ${code})` : ""}`;
    }
    case "file_change": {
      const ch = item.changes ?? [];
      return `${verb} fichiers: ${one(ch.map((c) => `${c.kind} ${path12.basename(c.path)}`).join(", "), 90)}`;
    }
    case "agent_message":
      return `${verb} message: ${one(String(item.text ?? ""), 90)}`;
    case "reasoning":
      return `${verb} r\xE9flexion`;
    case "todo_list":
      return `${verb} plan mis \xE0 jour`;
    default:
      return `${verb} ${String(item.type)}`;
  }
}
function duration(job) {
  const f = jobFacts(job);
  const start = Date.parse(f.startedAt);
  const end = f.endedAt ? Date.parse(f.endedAt) : Date.now();
  const s = Math.max(0, Math.round((end - start) / 1e3));
  return s >= 60 ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s` : `${s}s`;
}
function statusLine(job) {
  const parts = [`${job.id}`, job.state, job.model, job.effort, job.tier ?? "personnalis\xE9", duration(job)];
  if (job.fixCount) parts.push(`fix ${job.fixCount}`);
  let s = parts.join(" \xB7 ");
  if (job.lastEvent && (job.state === "running" || job.state === "queued")) s += ` \u2014 ${job.lastEvent}`;
  if (job.error) s += ` \u2014 ${one(job.error, 200)}`;
  if (job.state === "quota" && job.resetAtLocal) s += ` \u2014 reset : ${job.resetAtLocal}`;
  return s;
}

// src/job-view.ts
var metadataCache = /* @__PURE__ */ new Map();
function jobMetadata(cfg2, j) {
  const dir2 = jobDir(cfg2, j.id);
  const version = `${jobFileVersion(dir2)}:${fs11.existsSync(path13.join(dir2, "session.json"))}`;
  const cached = metadataCache.get(dir2);
  if (cached?.version === version) return cached;
  let session = null;
  try {
    const saved = JSON.parse(fs11.readFileSync(path13.join(dir2, "session.json"), "utf8"));
    if (typeof saved?.id === "string") session = { id: saved.id, name: typeof saved.name === "string" ? saved.name : null };
  } catch {
  }
  const fallback2 = j.requestedModel ? void 0 : [...tail2(path13.join(dir2, "stderr.log"), 64 * 1024).matchAll(/\[codex-orch\] modèle (\S+) indisponible -> repli unique sur (\S+)/g)].at(-1);
  const value = { version, session, fallback: fallback2 };
  metadataCache.set(dir2, value);
  return value;
}
function claudeSession(cfg2, j, sessions) {
  const saved = jobMetadata(cfg2, j).session;
  if (saved) return saved;
  const session = j.claudePid ? sessions.find((s) => s.pid === j.claudePid) : void 0;
  return session ? { id: session.sessionId, name: session.name } : null;
}
function jobProject(j) {
  const p = j.project;
  return p && typeof p.key === "string" && typeof p.name === "string" && typeof p.root === "string" ? { key: p.key, name: p.name, root: p.root } : projectOf(j.repoRoot);
}
var PROJECT_IDENTITY_TTL = 1e4;
var projectIdentityCache = /* @__PURE__ */ new Map();
function shownSessions(sessions, jobSessions) {
  return sessions.filter((session) => !isScratchSession(session) || jobSessions.some((entry) => entry.session?.id === session.sessionId));
}
function projectIdentities(cfg2, sessions, listedJobs) {
  const identities = baseIdentities(cfg2, sessions, listedJobs), names = projectNames(cfg2.home);
  if (!Object.keys(names).length) return identities;
  return new Map([...identities].map(([key, project]) => [key, names[key] ? { ...project, name: names[key] } : project]));
}
function baseIdentities(cfg2, sessions, listedJobs) {
  const cached = projectIdentityCache.get(cfg2.home);
  if (!listedJobs && cached && cached.expiresAt > Date.now()) return cached.identities;
  listedJobs ??= listJobs(cfg2);
  const jobSessions = listedJobs.map((job) => ({ job, session: claudeSession(cfg2, job, sessions) }));
  const sessionProjects = shownSessions(sessions, jobSessions).map((session) => {
    const attached = jobSessions.filter((entry) => entry.session?.id === session.sessionId);
    return sessionProject(session.cwd, attached.map((entry) => jobProject(entry.job)));
  });
  const projects = [...listedJobs.map(jobProject), ...sessionProjects];
  const keys = new Set(projects.map((project) => project.key));
  if (cached && cached.expiresAt > Date.now() && cached.identities.size === keys.size && [...keys].every((key) => cached.identities.has(key))) return cached.identities;
  const identities = new Map(identifyProjects(projects).map((project) => [project.key, project]));
  if (projectIdentityCache.size >= 100) projectIdentityCache.delete(projectIdentityCache.keys().next().value);
  projectIdentityCache.set(cfg2.home, { expiresAt: Date.now() + PROJECT_IDENTITY_TTL, identities });
  return identities;
}
var specTitles = /* @__PURE__ */ new Map();
function specTitle(cfg2, j) {
  const key = jobDir(cfg2, j.id);
  if (specTitles.has(key)) return specTitles.get(key);
  let title;
  try {
    for (const file of [j.specOrig, path13.join(j.worktree, j.specRel)]) {
      try {
        const fd = fs11.openSync(file, "r");
        try {
          const buf = Buffer.alloc(4096);
          const bytes = fs11.readSync(fd, buf, 0, buf.length, 0);
          const heading = buf.toString("utf8", 0, bytes).replace(/^\uFEFF/, "").match(/^#{1,2}[ \t]+(.+)$/m)?.[1];
          title = heading?.trim().replace(/[ \t]+#+$/, "").trim().slice(0, 120) || void 0;
        } finally {
          fs11.closeSync(fd);
        }
        break;
      } catch {
      }
    }
  } catch {
  }
  specTitles.set(key, title);
  return title;
}
function jobView(cfg2, j, sessions, identities) {
  const res = j.result ?? void 0;
  const fallback2 = jobMetadata(cfg2, j).fallback;
  const requestedModel = j.requestedModel ?? (fallback2 && j.model === fallback2[2] && j.runs.some((run) => run.model === fallback2[2]) ? fallback2[1] : void 0);
  const extra = j;
  const partial = extra.partial;
  const count = (value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  return {
    ...typeof extra.resetAt === "number" && extra.resetAt >= 0 && Number.isFinite(new Date(extra.resetAt).getTime()) ? { resetAt: extra.resetAt } : {},
    ...typeof extra.usageIncomplete === "boolean" ? { usageIncomplete: extra.usageIncomplete } : {},
    ...Array.isArray(extra.progressNotes) && extra.progressNotes.every((note) => typeof note === "string") ? { progressNotes: extra.progressNotes.slice(0, 3).map((note) => note.slice(0, 300)) } : {},
    ...partial && typeof partial === "object" && !Array.isArray(partial) && typeof partial.commit === "string" && partial.commit.length > 0 && count(partial.files) && count(partial.insertions) && count(partial.deletions) ? { partial: { commit: partial.commit, files: partial.files, insertions: partial.insertions, deletions: partial.deletions } } : {},
    id: j.id,
    sessionId: j.sessionId,
    state: j.state,
    createdAt: j.createdAt,
    updatedAt: j.updatedAt,
    repoRoot: j.repoRoot,
    project: identities.get(jobProject(j).key),
    repoName: path13.basename(j.repoRoot),
    worktree: j.worktree,
    branch: j.branch,
    baseBranch: j.baseBranch,
    spec: path13.basename(j.specOrig),
    title: specTitle(cfg2, j),
    model: j.model,
    ...requestedModel ? { requestedModel } : {},
    // Règles d'état calculées par le registre : la page les affiche sans les redéfinir.
    facts: jobFacts(j),
    effort: j.effort,
    tier: j.tier,
    claudePid: j.claudePid ?? null,
    claudeSession: claudeSession(cfg2, j, sessions),
    timeoutMin: j.timeoutMin,
    fixCount: j.fixCount,
    runs: j.runs,
    usage: j.usage,
    lastEvent: j.lastEvent,
    error: j.error,
    resetAtLocal: j.resetAtLocal,
    warning: j.warning,
    ...typeof j.closeReason === "string" ? { closeReason: j.closeReason.slice(0, 300) } : {},
    ...typeof j.prUrl === "string" && /^https?:\/\//i.test(j.prUrl) ? { prUrl: j.prUrl.slice(0, 500) } : {},
    workerAlive: isAlive(j.workerPid),
    resultStatus: typeof res?.status === "string" ? res.status : void 0,
    summary: typeof res?.summary === "string" ? res.summary : void 0
  };
}
function tailText(buf, cut) {
  const s = buf.toString("utf8");
  return cut ? s.slice(s.indexOf("\n") + 1) : s;
}
function tail2(file, maxBytes) {
  try {
    const st = fs11.statSync(file);
    const start = Math.max(0, st.size - maxBytes);
    const fd = fs11.openSync(file, "r");
    try {
      const buf = Buffer.alloc(st.size - start);
      fs11.readSync(fd, buf, 0, buf.length, start);
      return tailText(buf, start > 0);
    } finally {
      fs11.closeSync(fd);
    }
  } catch {
    return "";
  }
}
var archiveTails = /* @__PURE__ */ new Map();
function recentEvents(dir2, max = 40) {
  const out = [];
  const file = path13.join(dir2, "events.jsonl"), maxBytes = 32 * 1024;
  let text = tail2(file, maxBytes);
  if (!fs11.existsSync(file)) {
    try {
      const archive = `${file}.gz`, st = fs11.statSync(archive), version = `${st.mtimeMs}:${st.size}`;
      const cached = archiveTails.get(archive);
      if (cached?.version === version) text = cached.text;
      else {
        const data = gunzipSync(fs11.readFileSync(archive));
        text = tailText(data.subarray(Math.max(0, data.length - maxBytes)), data.length > maxBytes);
        archiveTails.set(archive, { version, text });
      }
    } catch {
    }
  }
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const d = describeEvent(JSON.parse(line));
      if (d) out.push(d);
    } catch {
    }
  }
  return out.slice(-max);
}
function readCapped(file, max) {
  try {
    const s = fs11.readFileSync(file, "utf8");
    return s.length > max ? s.slice(0, max) + "\n\u2026 [tronqu\xE9]" : s;
  } catch {
    return void 0;
  }
}
var changesCache = /* @__PURE__ */ new Map();
function changes(cfg2, j) {
  if (jobFacts(j).closed && !fs11.existsSync(j.worktree)) return { stat: "", untracked: [] };
  const dir2 = jobDir(cfg2, j.id), now = Date.now();
  const key = JSON.stringify([j.repoRoot, j.worktree, j.baseCommit, j.branch, j.state]);
  const cached = changesCache.get(dir2);
  if (cached?.key === key && now >= cached.at && now - cached.at < 5e3) return cached.value;
  const value = jobChanges(j);
  changesCache.set(dir2, { at: now, key, value });
  return value;
}
function jobDetailView(cfg2, id, sessions) {
  const j = loadJob(cfg2, id);
  let identities = projectIdentities(cfg2, sessions);
  if (!identities.has(jobProject(j).key)) identities = projectIdentities(cfg2, sessions, listJobs(cfg2));
  const dir2 = jobDir(cfg2, id);
  const specFile = fs11.existsSync(path13.join(j.worktree, j.specRel)) ? path13.join(j.worktree, j.specRel) : j.specOrig;
  return {
    ...jobView(cfg2, j, sessions, identities),
    result: j.result ?? null,
    rawFinal: j.result ? void 0 : j.rawFinal?.slice(0, 4e3),
    specText: readCapped(specFile, 2e4),
    events: recentEvents(dir2),
    stderrTail: tail2(path13.join(dir2, "stderr.log"), 3e3),
    ...changes(cfg2, j)
  };
}
function jobsView(cfg2, sessions) {
  const listed = listJobs(cfg2);
  const live = new Set(listed.map((j) => jobDir(cfg2, j.id)));
  for (const cache6 of [metadataCache, changesCache]) for (const dir2 of cache6.keys()) if (!live.has(dir2)) cache6.delete(dir2);
  for (const archive of archiveTails.keys()) if (!live.has(path13.dirname(archive))) archiveTails.delete(archive);
  const identities = projectIdentities(cfg2, sessions, listed);
  return listed.map((job) => jobView(cfg2, job, sessions, identities));
}
function sessionsView(cfg2, sessions, now = Date.now()) {
  const listed = listJobs(cfg2);
  const identities = projectIdentities(cfg2, sessions, listed);
  const jobs = listed.map((job) => ({ job, session: claudeSession(cfg2, job, sessions) }));
  return shownSessions(sessions, jobs).map((session) => {
    const attached = jobs.filter((entry) => entry.session?.id === session.sessionId);
    const project = sessionProject(session.cwd, attached.map((entry) => jobProject(entry.job)));
    return {
      ...session,
      project: identities.get(project.key),
      jobCount: attached.length,
      activeJobCount: attached.filter((entry) => ACTIVE.includes(entry.job.state)).length,
      awaitsUser: session.status === "waiting" || !!session.pendingAsk,
      active: ["busy", "waiting"].includes(session.status) || session.status === "idle" && now - Date.parse(session.lastActivityAt ?? "") < 12 * 36e5
    };
  });
}

// src/quota-history.ts
import fs12 from "node:fs";
import path14 from "node:path";
var DAY = 864e5;
var MAX_BYTES = 2 * 1024 * 1024;
var histories = /* @__PURE__ */ new Map();
function valid(p) {
  return p && ["claude", "chatgpt"].includes(p.p) && ["5h", "7d"].includes(p.w) && typeof p.t === "number" && Number.isFinite(p.t) && typeof p.u === "number" && Number.isFinite(p.u) && p.u >= 0 && p.u <= 100 && (p.r === null || typeof p.r === "number" && Number.isFinite(p.r));
}
function prune(home, state, now) {
  const points = state.points.filter((p) => p.t >= now - 8 * DAY).sort((a, b) => a.t - b.t);
  const lines = [];
  let bytes = 0, first = points.length;
  for (let i = points.length - 1; i >= 0; i--) {
    const line = JSON.stringify(points[i]) + "\n";
    if (bytes + Buffer.byteLength(line) > MAX_BYTES) break;
    bytes += Buffer.byteLength(line);
    lines.push(line);
    first = i;
  }
  fs12.mkdirSync(home, { recursive: true });
  const file = path14.join(home, "quota-history.jsonl");
  writeFileAtomic(file, lines.reverse().join(""), { mode: 384 });
  state.points = points.slice(first);
  state.bytes = bytes;
  state.prunedAt = now;
}
function loadHistory(home, maintain = true) {
  home = path14.resolve(home);
  const now = Date.now();
  let state = histories.get(home);
  if (!state) {
    state = { points: [], latest: /* @__PURE__ */ new Map(), observed: /* @__PURE__ */ new Map(), prunedAt: -Infinity, bytes: 0 };
    let content = "";
    try {
      content = fs12.readFileSync(path14.join(home, "quota-history.jsonl"), "utf8");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    for (const line of content.split("\n")) {
      try {
        const p = JSON.parse(line);
        if (!valid(p)) continue;
        state.points.push({ t: p.t, p: p.p, w: p.w, u: p.u, r: p.r });
        const key = `${p.p}:${p.w}`;
        state.latest.set(key, Math.max(state.latest.get(key) ?? -Infinity, p.t));
      } catch {
      }
    }
    state.observed = new Map(state.latest);
    histories.set(home, state);
  }
  if (maintain && now - state.prunedAt >= 36e5) prune(home, state, now);
  return state;
}
function recordQuota(home, provider, snapshot) {
  const state = loadHistory(home);
  if (!snapshot) return;
  const t = Date.parse(snapshot.observedAt);
  if (!Number.isFinite(t) || t < Date.now() - 8 * DAY) return;
  for (const [w, value] of [["5h", snapshot.primary], ["7d", snapshot.secondary]]) {
    if (!value) continue;
    const p = { t, p: provider, w, u: value.usedPercent, r: value.resetsAt ?? null };
    const key = `${provider}:${w}`;
    if (!valid(p) || t <= (state.observed.get(key) ?? -Infinity)) continue;
    state.observed.set(key, t);
    if (t - (state.latest.get(key) ?? -Infinity) < 3e5) continue;
    const line = JSON.stringify(p) + "\n";
    fs12.appendFileSync(path14.join(home, "quota-history.jsonl"), line, { mode: 384 });
    state.points.push(p);
    state.latest.set(key, t);
    state.bytes += Buffer.byteLength(line);
    if (state.bytes > MAX_BYTES) prune(home, state, Date.now());
  }
}
function pointsSince(state, provider, window2, sinceMs) {
  return state.points.filter((p) => p.p === provider && p.w === window2 && p.t >= sinceMs).sort((a, b) => a.t - b.t).map((p) => ({ ...p }));
}
function forecast(points, now) {
  const ordered = points.filter((p) => valid(p) && p.t <= now).sort((a, b) => a.t - b.t);
  const last = ordered.at(-1);
  if (!last || last.r !== null && last.r * 1e3 <= now) return null;
  let start = ordered.length - 1;
  while (start > 0 && ordered[start - 1].r === last.r) start--;
  const recent = ordered.slice(start).filter((p) => p.t >= now - (last.w === "5h" ? 2 * 36e5 : DAY));
  if (recent.length < 3) return null;
  const meanX = recent.reduce((sum, p) => sum + (p.t - now), 0) / recent.length;
  const meanY = recent.reduce((sum, p) => sum + p.u, 0) / recent.length;
  const variance = recent.reduce((sum, p) => sum + (p.t - now - meanX) ** 2, 0);
  const slope = recent.reduce((sum, p) => sum + (p.t - now - meanX) * (p.u - meanY), 0) / variance;
  if (!Number.isFinite(slope) || slope <= 0) return null;
  const at = now + meanX + (100 - meanY) / slope;
  return Number.isFinite(at) && (last.r === null || at <= last.r * 1e3) ? Math.max(now, Math.round(at)) : null;
}
function quotaOverview(home, now = Date.now()) {
  const state = loadHistory(home, false);
  const history = {};
  const predicted = {};
  for (const provider of ["claude", "chatgpt"]) {
    history[provider] = { "5h": [], "7d": [] };
    predicted[provider] = { "5h": null, "7d": null };
    for (const window2 of ["5h", "7d"]) {
      const points = pointsSince(state, provider, window2, now - (window2 === "5h" ? DAY : 7 * DAY));
      const count = Math.min(300, points.length);
      history[provider][window2] = Array.from({ length: count }, (_, i) => {
        const p = points[count === 1 ? 0 : Math.round(i * (points.length - 1) / (count - 1))];
        return [p.t, p.u];
      });
      predicted[provider][window2] = forecast(points, now);
    }
  }
  return { history, forecast: predicted };
}

// src/dashboard-launch.ts
import fs13 from "node:fs";
import path15 from "node:path";
import { fileURLToPath as fileURLToPath2 } from "node:url";
function loadDashboardConfig(cfg2, env = process.env, defaultPort = 8787) {
  let saved = {};
  try {
    saved = JSON.parse(fs13.readFileSync(path15.join(cfg2.home, "dashboard-config.json"), "utf8")) ?? {};
  } catch {
  }
  const list = (value) => (typeof value === "string" ? value.split(",") : Array.isArray(value) ? value : []).filter((v) => typeof v === "string").map((v) => v.trim()).filter(Boolean);
  const port = Number(env.CODEX_ORCH_DASHBOARD_PORT ?? saved.port ?? defaultPort);
  return {
    port: Number.isInteger(port) && port >= 0 && port <= 65535 ? port : defaultPort,
    hosts: list(env.CODEX_ORCH_DASHBOARD_HOSTS ?? saved.hosts).map((h) => h.toLowerCase()),
    accessTeam: String(env.CODEX_ORCH_ACCESS_TEAM ?? saved.accessTeam ?? ""),
    accessAud: String(env.CODEX_ORCH_ACCESS_AUD ?? saved.accessAud ?? ""),
    accessEmails: list(env.CODEX_ORCH_ACCESS_EMAILS ?? saved.accessEmails),
    certsUrl: env.CODEX_ORCH_ACCESS_CERTS_URL
  };
}
function pluginVersion(dir2 = path15.dirname(fileURLToPath2(import.meta.url))) {
  for (const file of [path15.join(dir2, "version.json"), path15.join(dir2, "../../.claude-plugin/plugin.json")]) {
    try {
      const data = JSON.parse(fs13.readFileSync(file, "utf8"));
      if (typeof data.version === "string") return data.version;
    } catch {
    }
  }
  return "unknown";
}
function stateFile(cfg2) {
  return path15.join(cfg2.home, "dashboard.json");
}
function readState(cfg2) {
  try {
    return JSON.parse(fs13.readFileSync(stateFile(cfg2), "utf8"));
  } catch {
    return void 0;
  }
}
async function healthy(info) {
  if (!isAlive(info.pid)) return false;
  try {
    const r = await fetch(`http://127.0.0.1:${info.port}/api/health`, {
      headers: { [TOKEN_HEADER]: info.token },
      signal: AbortSignal.timeout(1500)
    });
    return r.ok && (await r.json()).pid === info.pid;
  } catch {
    return false;
  }
}

// src/images.ts
import fs14 from "node:fs";
import os5 from "node:os";
import path16 from "node:path";
var THREAD = /^[0-9a-f-]{36}$/;
var FILE = /^[A-Za-z0-9._-]+\.(png|jpe?g|webp)$/;
var MAX_HEADER_SIZE = 64 * 1024;
var PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
var JPEG_SOF = /* @__PURE__ */ new Set([192, 193, 194, 195, 197, 198, 199, 201, 202, 203, 205, 206, 207]);
var dimensionsCache = /* @__PURE__ */ new Map();
var cache4;
var rootPath = () => path16.resolve(process.env.CODEX_HOME || path16.join(os5.homedir(), ".codex"), "generated_images");
function imageDimensions(buffer, format) {
  if (format === "png") {
    if (buffer.length < 33 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE) || buffer.readUInt32BE(8) !== 13 || buffer.toString("latin1", 12, 16) !== "IHDR") return;
    const width = buffer.readUInt32BE(16);
    const height = buffer.readUInt32BE(20);
    if (width && height && width <= 2147483647 && height <= 2147483647) return { width, height };
    return;
  }
  if (format === "jpeg") {
    if (buffer.length < 2 || buffer.readUInt16BE(0) !== 65496) return;
    let offset = 2;
    while (offset < buffer.length && buffer[offset] === 255) {
      while (offset < buffer.length && buffer[offset] === 255) offset++;
      if (offset === buffer.length) return;
      const marker = buffer[offset++];
      if (marker === 1 || marker >= 208 && marker <= 215) continue;
      if (marker === 0 || marker === 216 || marker === 217 || marker === 218 || offset + 2 > buffer.length) return;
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
  if (buffer.length < 20 || buffer.toString("latin1", 0, 4) !== "RIFF" || buffer.toString("latin1", 8, 12) !== "WEBP") return;
  const chunkSize = buffer.readUInt32LE(16);
  if (12 + chunkSize + chunkSize % 2 > buffer.readUInt32LE(4)) return;
  switch (buffer.toString("latin1", 12, 16)) {
    case "VP8 ": {
      if (chunkSize < 10 || buffer.length < 30 || (buffer[20] & 1) !== 0 || buffer.readUIntBE(23, 3) !== 10289450) return;
      const width = buffer.readUInt16LE(26) & 16383;
      const height = buffer.readUInt16LE(28) & 16383;
      if (width && height) return { width, height };
      return;
    }
    case "VP8L": {
      if (chunkSize < 5 || buffer.length < 25 || buffer[20] !== 47) return;
      const bits = buffer.readUInt32LE(21);
      if (bits >>> 29) return;
      return { width: (bits & 16383) + 1, height: (bits >>> 14 & 16383) + 1 };
    }
    case "VP8X":
      if (chunkSize !== 10 || buffer.length < 30) return;
      return { width: buffer.readUIntLE(24, 3) + 1, height: buffer.readUIntLE(27, 3) + 1 };
  }
}
function readDimensions(file, stat, format) {
  const cached = dimensionsCache.get(file);
  if (cached?.mtime === stat.mtimeMs && cached.size === stat.size) return cached.dimensions;
  let dimensions;
  try {
    const buffer = Buffer.alloc(Math.min(MAX_HEADER_SIZE, stat.size));
    const fd = fs14.openSync(file, "r");
    try {
      let offset = 0;
      while (offset < buffer.length) {
        const bytesRead = fs14.readSync(fd, buffer, offset, buffer.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      if (offset === buffer.length) dimensions = imageDimensions(buffer, format);
    } finally {
      fs14.closeSync(fd);
    }
  } catch {
    dimensions = void 0;
  }
  dimensionsCache.set(file, { mtime: stat.mtimeMs, size: stat.size, dimensions });
  return dimensions;
}
function safeFile(thread, name) {
  const root = rootPath();
  if (thread !== void 0 && !THREAD.test(thread) || name !== void 0 && (!FILE.test(name) || name.includes(".."))) throw Error("Image invalide");
  let current = root;
  const parts = [thread, name].filter((part) => part !== void 0);
  for (const part of [void 0, ...parts]) {
    if (part !== void 0) current = path16.resolve(current, part);
    if (current !== root && !current.startsWith(root + path16.sep)) throw Error("Image invalide");
    const stat = fs14.lstatSync(current);
    if (stat.isSymbolicLink() || (part === name && name !== void 0 ? !stat.isFile() : !stat.isDirectory())) throw Error("Image invalide");
  }
  return current;
}
function listImageThreads() {
  const root = rootPath();
  if (cache4?.root === root && cache4.until > Date.now()) return cache4.threads;
  const threads = [];
  try {
    for (const thread of fs14.readdirSync(safeFile())) {
      if (!THREAD.test(thread)) continue;
      try {
        const images = [];
        for (const name of fs14.readdirSync(safeFile(thread))) {
          const extension = FILE.exec(name)?.[1];
          if (!extension || name.includes("..")) continue;
          try {
            const file = safeFile(thread, name);
            const stat = fs14.lstatSync(file);
            const format = extension === "jpg" ? "jpeg" : extension;
            images.push({ name, size: stat.size, mtime: stat.mtimeMs, format, ...readDimensions(file, stat, format) });
          } catch {
          }
        }
        images.sort((a, b) => b.mtime - a.mtime || a.name.localeCompare(b.name));
        if (images.length) threads.push({ thread, images });
      } catch {
      }
    }
  } catch {
  }
  threads.sort((a, b) => b.images[0].mtime - a.images[0].mtime || a.thread.localeCompare(b.thread));
  cache4 = { root, until: Date.now() + 1e4, threads };
  return threads;
}
function readImage(thread, name) {
  const file = safeFile(thread, name);
  const data = fs14.readFileSync(file);
  const types = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp" };
  return { data, type: types[path16.extname(name).slice(1)] };
}

// src/plans.ts
import fs15 from "node:fs";
import path17 from "node:path";
var marks = { " ": "todo", "~": "doing", x: "done", "-": "dropped" };
function parseTask(text, status, line) {
  const heading = /^\*\*([A-Za-z]+\d+[a-z]?)\s*[—–:-]\s*(.+?)\*\*(.*)$/.exec(text);
  const [lead, ...segments] = (heading?.[3] ?? text).split(" \xB7 ");
  const task = { id: heading?.[1] ?? `L${line}`, title: (heading?.[2] ?? lead).trim(), status, deps: [], line };
  const note = heading && lead.trim().replace(/^—\s*/, "");
  if (note) task.note = note;
  for (const segment of segments) {
    const field = segment.trim();
    const size = /^(XS|XL|S|M|L)\b/.exec(field);
    if (size) task.size ??= size[1];
    const dependency = /^dépend\s+de\b\s*:?\s*(.*)$/i.exec(field);
    if (dependency) task.deps.push(...dependency[1].match(/\b[A-Z]+\d+[a-z]?\b/g) ?? []);
  }
  return task;
}
function parsePlan(source2, updatedAt) {
  const plan = { updatedAt, phases: [] };
  let phase;
  let implicit;
  let checkpoint;
  const newPhase = (title) => {
    const next = { title, tasks: [], checkpoints: [] };
    plan.phases.push(next);
    return next;
  };
  const lines = source2.replace(/^\uFEFF/, "").split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    const heading = /^(#{1,3})[ \t]+(.+)$/.exec(line);
    if (heading) {
      const title = heading[2].trim().replace(/[ \t]+#+$/, "");
      if (heading[1] === "#") plan.title ??= title;
      if (heading[1] === "##") {
        phase = newPhase(title);
        checkpoint = void 0;
      }
      if (heading[1] === "###") {
        checkpoint = void 0;
        if (/point\s+de\s+controle/i.test(title.normalize("NFD").replace(new RegExp("\\p{M}", "gu"), ""))) {
          phase ??= implicit = newPhase("Plan");
          checkpoint = { title, items: [] };
          phase.checkpoints.push(checkpoint);
        }
      }
      continue;
    }
    const item = /^[-*][ \t]+\[([xX~ -])\](?:[ \t]+(.*))?$/.exec(line);
    if (!item) continue;
    const status = marks[item[1].toLowerCase()];
    const text = (item[2] ?? "").trim();
    phase ??= implicit = newPhase("Plan");
    if (checkpoint) checkpoint.items.push({ text, status });
    else phase.tasks.push(parseTask(text, status, index + 1));
  }
  if (implicit && plan.title) implicit.title = plan.title;
  return plan;
}
var MAX_PLAN_BYTES = 256 * 1024;
var MAX_CACHED_PLANS = 200;
var cache5 = /* @__PURE__ */ new Map();
function readProjectPlan(root) {
  const base = path17.resolve(root);
  const tasks = path17.join(base, "tasks");
  const file = path17.resolve(tasks, "todo.md");
  const relative = path17.relative(base, file);
  if (!relative || path17.isAbsolute(relative) || relative.split(path17.sep).includes("..")) return null;
  try {
    if (!fs15.lstatSync(tasks).isDirectory()) return null;
    const stat = fs15.lstatSync(file);
    if (!stat.isFile() || stat.size > MAX_PLAN_BYTES) return null;
    const cached = cache5.get(file);
    if (cached?.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.plan;
    const fd = fs15.openSync(file, fs15.constants.O_RDONLY | (fs15.constants.O_NOFOLLOW ?? 0));
    let source2;
    try {
      const opened = fs15.fstatSync(fd);
      if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size || opened.mtimeMs !== stat.mtimeMs) return null;
      const buffer = Buffer.allocUnsafe(stat.size + 1);
      let length = 0;
      while (length < buffer.length) {
        const count = fs15.readSync(fd, buffer, length, buffer.length - length, null);
        if (count === 0) break;
        length += count;
      }
      if (length !== stat.size) return null;
      source2 = buffer.toString("utf8", 0, length);
    } finally {
      fs15.closeSync(fd);
    }
    const plan = parsePlan(source2, stat.mtime.toISOString());
    plan.createdAt = new Date(Math.min(stat.birthtimeMs || stat.mtimeMs, stat.mtimeMs)).toISOString();
    if (!cache5.has(file) && cache5.size >= MAX_CACHED_PLANS) cache5.delete(cache5.keys().next().value);
    cache5.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, plan });
    return plan;
  } catch {
    return null;
  }
}
function knownProjects(cfg2, sessions) {
  const jobs = jobsView(cfg2, sessions);
  const projects = /* @__PURE__ */ new Map();
  for (const { project } of [...jobs, ...sessionsView(cfg2, sessions)]) projects.set(project.key, project);
  return { jobs, projects };
}
function publicProject({ key, name, hue, mascot, kind }) {
  return { key, name, hue, mascot, kind };
}
function planWithJobs(project, jobs) {
  const plan = readProjectPlan(project.root);
  if (!plan) return null;
  const projectJobs = jobs.filter((job) => job.project.key === project.key);
  const marksById = new Map(plan.phases.flatMap((phase) => phase.tasks.map((task) => [task.id.toLowerCase(), task.status])));
  return {
    ...plan,
    phases: plan.phases.map((phase) => ({
      ...phase,
      tasks: phase.tasks.map((task) => {
        const pattern = new RegExp(`(^|[^A-Za-z0-9])${task.id}(?![A-Za-z0-9])`, "i");
        const current = (job) => task.status !== "todo" || ACTIVE.includes(job.state) || !plan.createdAt || Date.parse(job.createdAt) >= Date.parse(plan.createdAt);
        const linked = /^L\d+$/.test(task.id) ? [] : projectJobs.filter((job) => (pattern.test(job.title ?? "") || pattern.test(job.spec)) && current(job));
        const mark = task.status;
        let status = mark;
        let blockedBy = [];
        if (mark !== "done" && mark !== "dropped") {
          if (mark === "doing" || linked.some((job) => ACTIVE.includes(job.state))) status = "doing";
          else {
            blockedBy = task.deps.filter((id) => {
              const dependency = marksById.get(id.toLowerCase());
              return dependency === "todo" || dependency === "doing";
            });
            if (blockedBy.length) status = "blocked";
          }
        }
        return { ...task, mark, status, blockedBy, jobs: linked.map(({ id, state, title, spec }) => ({ id, state, title: title ?? spec })) };
      })
    }))
  };
}
function plansView(cfg2, sessions) {
  const { jobs, projects } = knownProjects(cfg2, sessions);
  const summaries = [...projects.values()].map((project) => {
    const plan = planWithJobs(project, jobs);
    const counts = { done: 0, doing: 0, todo: 0, blocked: 0, dropped: 0, total: 0 };
    for (const phase of plan?.phases ?? []) {
      for (const task of phase.tasks) {
        counts[task.status]++;
        counts.total++;
      }
    }
    return { ...publicProject(project), hasPlan: plan !== null, ...counts };
  });
  return { projects: summaries.sort((a, b) => Number(b.hasPlan) - Number(a.hasPlan) || a.name.localeCompare(b.name)) };
}
function planDetailView(cfg2, sessions, key) {
  const { jobs, projects } = knownProjects(cfg2, sessions);
  const project = projects.get(key);
  if (!project) return null;
  return { project: publicProject(project), plan: planWithJobs(project, jobs) };
}

// src/dashboard.ts
var lastCodexRefresh = null;
var refreshing2 = null;
var STALE_MS = 10 * 6e4;
function newest(a, b) {
  if (!a) return b;
  if (!b) return a;
  return Date.parse(b.observedAt) > Date.parse(a.observedAt) ? b : a;
}
async function refreshCodex(cfg2) {
  const r = await refreshCodexLimits({ codexBin: cfg2.codexBin });
  if (r) lastCodexRefresh = newest(lastCodexRefresh, r);
  return r;
}
function codexLimits(cfg2) {
  const best = newest(readCodexLimits(), lastCodexRefresh);
  const age = best ? Date.now() - Date.parse(best.observedAt) : Infinity;
  if (age > STALE_MS && !refreshing2 && resolveCodex(cfg2.codexBin)) {
    refreshing2 = refreshCodex(cfg2).catch(() => null).finally(() => {
      refreshing2 = null;
    });
  }
  return best;
}
var pageCache;
function page() {
  if (!pageCache) {
    const self = fileURLToPath3(import.meta.url);
    const dir2 = path18.dirname(self);
    pageCache = path18.extname(self) === ".ts" ? assembleDashboard(path18.join(dir2, "dashboard")) : fs16.readFileSync(path18.join(dir2, "dashboard.html"), "utf8");
  }
  return pageCache;
}
function send(res, code, body, type = "application/json; charset=utf-8", cache6 = "no-store") {
  let data = Buffer.isBuffer(body) || typeof body === "string" ? body : JSON.stringify(body);
  if (type.startsWith("application/json")) {
    cache6 = "private, no-cache";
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
      data = gzipSync2(data);
      res.setHeader("content-encoding", "gzip");
    }
  }
  res.writeHead(code, {
    "content-type": type,
    "cache-control": cache6,
    ...SECURITY_HEADERS
  });
  res.end(data);
}
function readBody(req, limit2) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit2) {
        reject(new Error("Requ\xEAte trop grande"));
        req.destroy();
      } else chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
function createDashboardServer(cfg2, opts) {
  const config = loadDashboardConfig(cfg2);
  const prune2 = () => {
    try {
      pruneClosedJobs(cfg2.home, cfg2.retentionDays);
    } catch (error) {
      process.stderr.write(`[codex-orch dashboard] ${error.message}
`);
    }
  };
  const settle = () => {
    settleIntegratedJobs(cfg2).catch((error) => process.stderr.write(`[codex-orch dashboard] ${error.message}
`));
  };
  const settleTimer = setInterval(settle, 2 * 6e4);
  settleTimer.unref();
  const firstSettle = setTimeout(settle, 3e3);
  firstSettle.unref();
  const firstPrune = setTimeout(prune2, 5e3);
  firstPrune.unref();
  const sampleQuotas = () => {
    recordQuota(cfg2.home, "claude", readClaudeLimits(cfg2.home));
    recordQuota(cfg2.home, "chatgpt", newest(readCodexLimits(), lastCodexRefresh));
  };
  sampleQuotas();
  const server = http.createServer(async (req, res) => {
    opts.onActivity?.();
    try {
      const port = server.address()?.port;
      const access = await authorize(req, config, { token: opts.token, port });
      if ("deny" in access) return send(res, access.deny, { error: access.reason });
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
        return send(res, 200, fs16.readFileSync(path18.join(path18.dirname(fileURLToPath3(import.meta.url)), "manifest.webmanifest")), "application/manifest+json");
      }
      if (req.method === "GET" && url.pathname === "/sw.js") {
        res.setHeader("Service-Worker-Allowed", "/");
        const script = fs16.readFileSync(path18.join(path18.dirname(fileURLToPath3(import.meta.url)), "sw.js"), "utf8");
        return send(res, 200, script.replace("__PLUGIN_VERSION__", encodeURIComponent(pluginVersion())), "text/javascript", "no-cache");
      }
      if (req.method === "GET" && url.pathname.startsWith("/assets/")) {
        const name = url.pathname.slice("/assets/".length);
        const asset = /^([a-z0-9-]+)\.(png|jpg|jpeg|webp|svg|woff2)$/.exec(name);
        if (!asset) return send(res, 404, { error: "Introuvable" });
        const types = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", svg: "image/svg+xml", woff2: "font/woff2" };
        try {
          const file = path18.join(path18.dirname(fileURLToPath3(import.meta.url)), "dashboard-assets", name);
          const stat = fs16.statSync(file), etag = `"${stat.size.toString(36)}-${Math.trunc(stat.mtimeMs).toString(36)}"`;
          res.setHeader("etag", etag);
          if (req.headers["if-none-match"] === etag) return send(res, 304, "", types[asset[2]], "no-cache");
          return send(res, 200, fs16.readFileSync(file), types[asset[2]], "no-cache");
        } catch (error) {
          if (["ENOENT", "ENOTDIR", "EISDIR"].includes(error.code ?? "")) return send(res, 404, { error: "Introuvable" });
          throw error;
        }
      }
      if (!url.pathname.startsWith("/api/")) return send(res, 404, { error: "Introuvable" });
      if (req.method === "GET" && url.pathname === "/api/health") return send(res, 200, { ok: true, pid: process.pid, version: pluginVersion() });
      if (req.method === "GET" && url.pathname === "/api/jobs") {
        const sessions = await listClaudeSessions(cfg2.home);
        return send(res, 200, { maxParallel: cfg2.maxParallel, maxFix: cfg2.maxFix, jobs: jobsView(cfg2, sessions) });
      }
      if (req.method === "GET" && url.pathname === "/api/images") {
        const sessions = await listClaudeSessions(cfg2.home);
        const jobs = jobsView(cfg2, sessions);
        return send(res, 200, listImageThreads().map((entry) => {
          const job = jobs.find((job2) => job2.sessionId === entry.thread);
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
        } catch {
          return send(res, 404, { error: "Image introuvable" });
        }
      }
      if (req.method === "GET" && url.pathname === "/api/plans") {
        return send(res, 200, plansView(cfg2, await listClaudeSessions(cfg2.home)));
      }
      if (req.method === "GET" && url.pathname.startsWith("/api/plans/")) {
        const encoded = url.pathname.slice("/api/plans/".length);
        if (!encoded || encoded.includes("/")) return send(res, 404, { error: "Projet introuvable" });
        let key;
        try {
          key = decodeURIComponent(encoded);
        } catch {
          return send(res, 404, { error: "Projet introuvable" });
        }
        const detail = planDetailView(cfg2, await listClaudeSessions(cfg2.home), key);
        return detail ? send(res, 200, detail) : send(res, 404, { error: "Projet introuvable" });
      }
      if (req.method === "GET" && url.pathname === "/api/overview") {
        const sessions = await listClaudeSessions(cfg2.home);
        const claudeUsageStatus = readClaudeUsageStatus(cfg2.home);
        const claude = readClaudeLimits(cfg2.home), codex = codexLimits(cfg2);
        return send(res, 200, {
          now: (/* @__PURE__ */ new Date()).toISOString(),
          mode: access.kind,
          user: access.user ?? null,
          claude,
          codex,
          ...quotaOverview(cfg2.home),
          ...claudeUsageStatus ? { claudeUsageStatus } : {},
          codexRefreshAvailable: !!resolveCodex(cfg2.codexBin),
          sessions: sessionsView(cfg2, sessions)
        });
      }
      if (req.method === "POST" && url.pathname === "/api/codex-limits/refresh") {
        await refreshCodex(cfg2);
        return send(res, 200, { ok: true, codex: codexLimits(cfg2) });
      }
      if (req.method === "POST" && url.pathname === "/api/projects/name") {
        let body;
        try {
          body = JSON.parse(await readBody(req, 4096));
          renameProject(cfg2.home, body?.key, body?.name);
        } catch (error) {
          return send(res, 400, { error: error.message.slice(0, 120) });
        }
        return send(res, 200, { ok: true });
      }
      const m = /^\/api\/jobs\/([A-Za-z0-9-]+)(?:\/(cancel|close))?$/.exec(url.pathname);
      if (m && req.method === "GET" && !m[2]) {
        const sessions = await listClaudeSessions(cfg2.home);
        return send(res, 200, jobDetailView(cfg2, m[1], sessions));
      }
      if (m && req.method === "POST" && m[2] === "cancel") {
        const before = loadJob(cfg2, m[1]);
        if (!ACTIVE.includes(before.state)) return send(res, 409, { error: `Le job n'est pas actif (${before.state}).` });
        const j = cancelJob(cfg2, m[1]);
        return send(res, 200, { ok: true, message: `Annulation demand\xE9e : ${statusLine(j)}` });
      }
      if (m && req.method === "POST" && m[2] === "close") {
        let body;
        try {
          body = JSON.parse(await readBody(req, 4096));
        } catch {
          return send(res, 400, { error: "Corps JSON invalide." });
        }
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          return send(res, 400, { error: "Objet JSON attendu." });
        }
        const { reason, prUrl } = body;
        if (reason !== void 0 && (typeof reason !== "string" || reason.length > 300)) {
          return send(res, 400, { error: "La raison doit \xEAtre un texte de 300 caract\xE8res au plus." });
        }
        if (prUrl !== void 0 && typeof prUrl !== "string") {
          return send(res, 400, { error: "pr_url invalide." });
        }
        const job = loadJob(cfg2, m[1]);
        if (!["done", "failed", "timeout", "quota", "cancelled"].includes(job.state)) {
          return send(res, 409, { error: `Cl\xF4ture impossible dans cet \xE9tat (${job.state}).` });
        }
        if (!worktreeClean(job.worktree)) {
          return send(res, 409, { error: "Modifications non commit\xE9es dans le worktree : cl\xF4ture refus\xE9e." });
        }
        try {
          await discardJob(cfg2, m[1], reason?.trim() || "Marqu\xE9e fusionn\xE9e depuis le tableau de bord", { integrated: true, prUrl: prUrl || void 0 });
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
      const msg = e.message;
      if (/inconnu|invalide/.test(msg)) return send(res, 404, { error: msg });
      process.stderr.write(`[codex-orch dashboard] ${msg}
`);
      return send(res, 500, { error: "Erreur interne" });
    }
  });
  const quotaTimer = setInterval(() => {
    try {
      sampleQuotas();
    } catch (error) {
      process.stderr.write(`[codex-orch dashboard] ${error.message}
`);
    }
  }, 6e4);
  quotaTimer.unref();
  const retentionTimer = setInterval(prune2, 6 * 36e5);
  retentionTimer.unref();
  server.on("close", () => {
    clearTimeout(firstSettle);
    clearInterval(settleTimer);
    clearTimeout(firstPrune);
    clearInterval(quotaTimer);
    clearInterval(retentionTimer);
  });
  return server;
}

// src/runtime.ts
import { execFile as execFile3, spawn as spawn3 } from "node:child_process";
import fs17 from "node:fs";
import path19 from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify as promisify3 } from "node:util";
var TASK_NAME = "codex-orch-dashboard";
var WATCH_TASK_NAME = `${TASK_NAME}-watch`;
var execute2 = promisify3(execFile3);
var SHORTCUT_NAME = `${TASK_NAME}.lnk`;
function launchDashboard(cfg2) {
  const log = fs17.openSync(path19.join(cfg2.home, "runtime", "dashboard.log"), "a");
  try {
    const child = spawn3(process.execPath, [path19.join(cfg2.home, "runtime", "dashboard.js"), "--service"], {
      detached: true,
      stdio: ["ignore", log, log],
      windowsHide: true,
      env: { ...process.env, CODEX_ORCH_HOME: cfg2.home }
    });
    child.on("error", (e) => process.stderr.write(`[codex-orch runtime] ${e.message}
`));
    child.unref();
  } finally {
    fs17.closeSync(log);
  }
}
async function dashboardCommandLine(pid) {
  if (process.platform !== "win32" || pid === process.pid) return void 0;
  const script = "$ErrorActionPreference='Stop';$filter='ProcessId=' + [int]$env:CO_DASHBOARD_PID;(Get-CimInstance Win32_Process -Filter $filter).CommandLine";
  try {
    const { stdout } = await execute2("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      windowsHide: true,
      timeout: 1e4,
      env: { ...process.env, CO_DASHBOARD_PID: String(pid) }
    });
    return stdout.trim();
  } catch {
    return void 0;
  }
}
async function killUnresponsiveDashboard(pid) {
  process.kill(pid);
  const deadline = Date.now() + 3e3;
  while (isAlive(pid) && Date.now() < deadline) await sleep(50);
  if (isAlive(pid)) throw new Error("Le tableau de bord ne s'est pas arr\xEAt\xE9");
}
async function watchService(cfg2, deps = {
  readState,
  healthy,
  isAlive,
  commandLine: dashboardCommandLine,
  kill: killUnresponsiveDashboard,
  launch: launchDashboard,
  sleep
}) {
  const info = deps.readState(cfg2);
  if (!info || !Number.isSafeInteger(info.pid) || info.pid <= 0) {
    deps.launch(cfg2);
    return;
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    if (await deps.healthy(info)) return;
    if (!deps.isAlive(info.pid)) {
      deps.launch(cfg2);
      return;
    }
    if (attempt < 2) await deps.sleep(15e3);
  }
  const command = await deps.commandLine(info.pid);
  const args = [...(command ?? "").matchAll(/"([^"]*)"|([^\s"]+)/g)].map((match) => match[1] ?? match[2]).slice(1);
  if (path19.win32.basename(args[0] ?? "").toLowerCase() !== "dashboard.js" || !args.includes("--service") || args.includes("--watch")) return;
  try {
    await deps.kill(info.pid);
  } catch (error) {
    if (deps.isAlive(info.pid)) throw error;
  }
  deps.launch(cfg2);
}

// src/dashboard-main.ts
var service = process.argv.includes("--service");
var dir = path20.dirname(fileURLToPath4(import.meta.url));
var cfg = loadConfig(service && path20.basename(dir) === "runtime" ? { ...process.env, CODEX_ORCH_HOME: path20.dirname(dir) } : process.env);
if (process.argv.includes("--watch")) await watchService(cfg);
else startDashboard();
function startDashboard() {
  const token = crypto2.randomBytes(24).toString("base64url");
  const idleMs = (Number.parseInt(process.env.CODEX_ORCH_DASHBOARD_IDLE_MIN ?? "", 10) || 30) * 6e4;
  const wantedPort = loadDashboardConfig(cfg, process.env, service ? 8787 : 0).port || (service ? 8787 : 0);
  let last = Date.now();
  const server = createDashboardServer(cfg, { token, onActivity: () => last = Date.now() });
  const claudeRunning = async () => (await listClaudeSessions(cfg.home)).some((session) => isAlive(session.pid) && renewsCredentials(session));
  let claudeUsage;
  function cleanup() {
    if (readState(cfg)?.pid === process.pid) fs18.rmSync(stateFile(cfg), { force: true });
  }
  function stop() {
    claudeUsage?.stop();
    cleanup();
    server.close(() => process.exit(0));
    setTimeout(() => {
      server.closeAllConnections();
      process.exit(0);
    }, 2e3).unref();
  }
  server.listen(wantedPort, "127.0.0.1", () => {
    const port = server.address().port;
    const info = {
      pid: process.pid,
      port,
      token,
      url: `http://127.0.0.1:${port}/#t=${token}`,
      startedAt: (/* @__PURE__ */ new Date()).toISOString(),
      service,
      version: pluginVersion()
    };
    writeJsonAtomic(stateFile(cfg), info, { pretty: true });
    if (process.env.CODEX_ORCH_CLAUDE_USAGE !== "off") claudeUsage = startClaudeUsagePoller(cfg, { claudeRunning });
    process.stdout.write(`Tableau de bord codex-orch : ${info.url}
`);
  });
  server.on("error", (e) => {
    process.stderr.write(`[codex-orch dashboard] ${e.message}
`);
    process.exit(1);
  });
  if (!service) setInterval(() => {
    if (Date.now() - last > idleMs) stop();
  }, 3e4).unref();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
