import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);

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

// src/hook.ts
import fs3 from "node:fs";
import path4 from "node:path";
import { fileURLToPath } from "node:url";

// src/codex-runner.ts
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path2 from "node:path";
function resolveCodex(override, env = process.env) {
  if (override) {
    if (/\.(m?js|cjs)$/i.test(override)) return { command: process.execPath, prefixArgs: [override] };
    return { command: override, prefixArgs: [] };
  }
  const dirs = (env.PATH ?? env.Path ?? "").split(path2.delimiter).filter(Boolean);
  const isWin = process.platform === "win32";
  for (const d of dirs) {
    if (isWin) {
      const exe = path2.join(d, "codex.exe");
      if (fs.existsSync(exe)) return { command: exe, prefixArgs: [] };
      const cmd = path2.join(d, "codex.cmd");
      if (fs.existsSync(cmd)) {
        const js = path2.join(d, "node_modules", "@openai", "codex", "bin", "codex.js");
        if (fs.existsSync(js)) return { command: process.execPath, prefixArgs: [js] };
      }
    } else {
      const bin = path2.join(d, "codex");
      try {
        fs.accessSync(bin, fs.constants.X_OK);
        return { command: bin, prefixArgs: [] };
      } catch {
      }
    }
  }
  return null;
}
var CODEX_MISSING = "Le binaire `codex` est introuvable. Installez-le avec `npm i -g @openai/codex`, puis connectez-vous avec `codex login` (compte ChatGPT).";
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

// src/check.ts
import { spawn as spawn2 } from "node:child_process";
import os2 from "node:os";
function execCodex(codex, args, opts) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const child = spawn2(codex.command, [...codex.prefixArgs, ...args], {
      cwd: opts.cwd ?? os2.tmpdir(),
      env: cleanEnv(),
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"]
    });
    const t = setTimeout(() => {
      timedOut = true;
      if (child.pid) killTree(child.pid, true);
    }, opts.timeoutMs);
    child.stdout.on("data", (d) => stdout += d);
    child.stderr.on("data", (d) => stderr += d);
    child.stdin.on("error", () => {
    });
    child.stdin.end(opts.input ?? "");
    child.on("error", (e) => {
      clearTimeout(t);
      resolve({ code: null, stdout, stderr, timedOut, error: e.message });
    });
    child.on("close", (code) => {
      clearTimeout(t);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}
async function loginStatus(codex, timeoutMs = 4e3) {
  const r = await execCodex(codex, ["login", "status"], { timeoutMs });
  const text = (r.stdout + r.stderr).trim().split("\n").filter((l) => !/^\s*(WARN|INFO|\d{4}-)/.test(l))[0] ?? "";
  if (r.timedOut) return { ok: false, text: "`codex login status` ne r\xE9pond pas.", apiKeyMode: false };
  const apiKeyMode = /api key/i.test(text);
  return { ok: r.code === 0 && /logged in/i.test(text), text: text || `code ${r.code}`, apiKeyMode };
}
async function codexVersion(codex, timeoutMs = 4e3) {
  const r = await execCodex(codex, ["--version"], { timeoutMs });
  if (r.code !== 0 || r.error) return null;
  return r.stdout.trim() || null;
}

// src/atomic-file.ts
import crypto from "node:crypto";
import fs2 from "node:fs";
import path3 from "node:path";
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
  fs2.mkdirSync(path3.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    fs2.writeFileSync(tmp, content, { flag: "wx", ...opts.mode === void 0 ? {} : { mode: opts.mode } });
    if (opts.shouldReplace && !opts.shouldReplace()) return false;
    retryFs(() => fs2.renameSync(tmp, file));
    return true;
  } finally {
    fs2.rmSync(tmp, { force: true });
  }
}
function writeJsonAtomic(file, value, opts = {}) {
  return writeFileAtomic(file, JSON.stringify(value, null, opts.pretty ? 2 : void 0) + (opts.pretty ? "\n" : ""), opts);
}

// src/hook.ts
var CACHE_TTL = 24 * 60 * 60 * 1e3;
async function hookChecks(home, codex, now = Date.now()) {
  const file = home ? path4.join(home, "hook-cache.json") : void 0;
  let key;
  try {
    const binary = fs3.realpathSync(codex.prefixArgs[0] ?? codex.command);
    key = JSON.stringify([binary, fs3.statSync(binary).mtimeMs]);
  } catch {
  }
  if (file && key) {
    try {
      const cached = JSON.parse(fs3.readFileSync(file, "utf8"));
      if (cached.key === key && typeof cached.checkedAt === "number" && now >= cached.checkedAt && now - cached.checkedAt < CACHE_TTL && (cached.ver === null || typeof cached.ver === "string") && typeof cached.login?.ok === "boolean" && typeof cached.login.text === "string" && typeof cached.login.apiKeyMode === "boolean") {
        return { ver: cached.ver, login: cached.login };
      }
    } catch {
    }
  }
  const [ver, login] = await Promise.all([codexVersion(codex, 4e3), loginStatus(codex, 4e3)]);
  if (file && key && ver && login.ok && !login.apiKeyMode) {
    try {
      writeJsonAtomic(file, { key, checkedAt: now, ver, login });
    } catch {
    }
  }
  return { ver, login };
}
async function main() {
  const problems = [];
  let cfg;
  try {
    cfg = loadConfig();
  } catch (e) {
    problems.push(`Configuration invalide : ${e.message}`);
  }
  const codex = resolveCodex(cfg?.codexBin);
  if (!codex) {
    problems.push(CODEX_MISSING);
  } else {
    const { ver, login } = await hookChecks(cfg?.home, codex);
    if (!ver) problems.push(CODEX_MISSING);
    else if (!login.ok) problems.push(`Codex n'est pas connect\xE9 (${login.text}). Lancez \`codex login\` avec votre compte ChatGPT.`);
    else if (login.apiKeyMode) problems.push("Codex est connect\xE9 par cl\xE9 API : codex-orch exige un login ChatGPT. Lancez `codex logout` puis `codex login`.");
  }
  if (process.env.OPENAI_API_KEY || process.env.CODEX_API_KEY) {
    problems.push("OPENAI_API_KEY/CODEX_API_KEY d\xE9fini : codex-orch le retire de ses sous-processus.");
  }
  if (problems.length) {
    const msg = `codex-orch : ${problems.join(" ")} Lancez /codex-orch:setup pour le diagnostic complet. En attendant, Claude code lui-m\xEAme.`;
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: msg }, systemMessage: msg }));
  }
}
var isMain = process.argv[1] && path4.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const guard = setTimeout(() => process.exit(0), 4500);
  main().catch(() => {
  }).finally(() => {
    clearTimeout(guard);
    process.exit(0);
  });
}
export {
  hookChecks
};
