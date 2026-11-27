import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);

// src/worker.ts
import fs4 from "node:fs";
import path6 from "node:path";
import { fileURLToPath } from "node:url";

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
function emptyUsage() {
  return { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 };
}
function addUsage(a, b) {
  if (!b) return a;
  return {
    input_tokens: a.input_tokens + (b.input_tokens ?? 0),
    cached_input_tokens: a.cached_input_tokens + (b.cached_input_tokens ?? 0),
    output_tokens: a.output_tokens + (b.output_tokens ?? 0),
    reasoning_output_tokens: a.reasoning_output_tokens + (b.reasoning_output_tokens ?? 0)
  };
}
function buildArgs(o) {
  const common = [
    "-m",
    o.model,
    "-c",
    `model_reasoning_effort="${o.effort}"`,
    "-c",
    `approval_policy="never"`,
    "--json",
    "-o",
    o.lastMessagePath
  ];
  if (o.schemaPath) common.push("--output-schema", o.schemaPath);
  if (o.resumeSessionId) {
    return ["exec", "resume", o.resumeSessionId, "-c", `sandbox_mode="workspace-write"`, ...common, "-"];
  }
  return ["exec", "--cd", o.cwd, "--sandbox", "workspace-write", ...common, "-"];
}
var FORBIDDEN_ARGS = ["danger-full-access", "--yolo", "--dangerously-bypass-approvals-and-sandbox", "--full-auto"];
function assertSafeArgs(args) {
  for (const a of args) {
    if (FORBIDDEN_ARGS.some((f) => a.includes(f))) throw new Error(`Argument interdit : ${a}`);
  }
}
var QUOTA_RE = /usage_limit_reached|hit your usage limit|(?:http|status)[^\d]{0,12}429|429 too many requests/i;
var MODEL_RE = /model_not_found|model[^.\n]{0,80}(?:not supported|does not exist|not available|unavailable|overloaded)|at capacity|server_overloaded|model_overloaded/i;
function isQuotaError(text) {
  return QUOTA_RE.test(text);
}
function isModelUnavailable(text) {
  return !isQuotaError(text) && MODEL_RE.test(text);
}
function parseResetsIn(text) {
  const m = /resets?_in_seconds\\?"?\s*[:=]\s*(\d+)/i.exec(text);
  if (m) return Number.parseInt(m[1], 10);
  const m2 = /try again in\s+(?:(\d+)\s*h(?:ours?)?)?\s*(?:(\d+)\s*m(?:in(?:utes?)?)?)?/i.exec(text);
  if (m2 && (m2[1] || m2[2])) return (Number(m2[1] ?? 0) * 60 + Number(m2[2] ?? 0)) * 60;
  return void 0;
}
function parseResetAt(text, now = Date.now()) {
  const seconds = parseResetsIn(text);
  if (seconds !== void 0) return now + seconds * 1e3;
  const match = /\bat\s+(\d{1,2})(?::([0-5]\d))?\s*(AM|PM)?\b/i.exec(text);
  if (!match) return void 0;
  let hours = Number(match[1]);
  const minutes = Number(match[2] ?? 0);
  if (match[3]) {
    if (hours < 1 || hours > 12) return void 0;
    hours = hours % 12 + (match[3].toUpperCase() === "PM" ? 12 : 0);
  } else if (!match[2] || hours > 23) return void 0;
  const reset = new Date(now);
  reset.setHours(hours, minutes, 0, 0);
  if (reset.getTime() <= now) reset.setDate(reset.getDate() + 1);
  return reset.getTime();
}
function appendProgressNote(notes = [], text) {
  const note = text.replace(/\s+/g, " ").trim().slice(0, 300);
  return note ? [...notes, note].slice(-3) : notes;
}
function formatLocalTime(epochMs) {
  const d = new Date(epochMs);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())} (heure locale)`;
}
function errorText(ev) {
  if (ev.type === "error" && typeof ev.message === "string") return ev.message;
  if (ev.type === "turn.failed") {
    const e = ev.error;
    return e?.message ?? JSON.stringify(ev.error ?? "");
  }
  return void 0;
}
function humanizeError(msg) {
  try {
    const j = JSON.parse(msg);
    return j.error?.message ?? j.detail ?? j.message ?? msg;
  } catch {
    return msg;
  }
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
function truncate(s, n) {
  return s.length <= n ? s : s.slice(0, n) + `\u2026 [+${s.length - n} car.]`;
}
function parseFinal(lastMessagePath, lastAgentText) {
  let raw = "";
  try {
    raw = fs.readFileSync(lastMessagePath, "utf8").trim();
  } catch {
  }
  if (!raw) raw = lastAgentText.trim();
  if (raw) {
    try {
      const j = JSON.parse(raw);
      if (j && typeof j === "object" && !Array.isArray(j)) return { result: j, raw: truncate(raw, 2e3) };
    } catch {
    }
  }
  return { result: null, raw: truncate(raw, 2e3) };
}
function runCodexOnce(o) {
  const args = buildArgs(o);
  assertSafeArgs(args);
  const env = cleanEnv(o.env ?? process.env);
  const graceMs = o.graceMs ?? 1e4;
  return new Promise((resolve) => {
    const events = fs.createWriteStream(o.eventsPath, { flags: "a" });
    const stderr = fs.createWriteStream(o.stderrPath, { flags: "a" });
    try {
      fs.rmSync(o.lastMessagePath, { force: true });
    } catch {
    }
    let child;
    try {
      child = spawn(o.codex.command, [...o.codex.prefixArgs, ...args], {
        cwd: o.cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        detached: process.platform !== "win32"
        // groupe de processus propre (POSIX)
      });
    } catch (e) {
      events.end();
      stderr.end();
      resolve({
        kind: "spawn_error",
        exitCode: null,
        usage: emptyUsage(),
        usageIncomplete: true,
        result: null,
        rawFinal: "",
        errorMessage: `${CODEX_MISSING} (${e.message})`,
        model: o.model
      });
      return;
    }
    let sessionId = o.resumeSessionId;
    let usage = emptyUsage();
    let hasUsage = false;
    let progressNotes = [];
    let lastAgentText = "";
    let completed = false;
    const errors = [];
    let stderrTail = "";
    let buf = "";
    let timedOut = false;
    let spawnErr;
    if (child.pid) o.onSpawn?.(child.pid);
    const handleLine = (line) => {
      const t = line.trim();
      if (!t) return;
      let ev;
      try {
        ev = JSON.parse(t);
      } catch {
        return;
      }
      if (ev.type === "thread.started" && typeof ev.thread_id === "string") sessionId = ev.thread_id;
      if (ev.type === "turn.completed") {
        completed = true;
        const measured = ev.usage;
        if (measured && Object.keys(usage).some((key) => typeof measured[key] === "number")) hasUsage = true;
        usage = addUsage(usage, ev.usage);
      }
      const item = ev.item;
      if (ev.type === "item.completed" && item?.type === "agent_message" && typeof item.text === "string") {
        lastAgentText = item.text;
        progressNotes = appendProgressNote(progressNotes, item.text);
      }
      const err = errorText(ev);
      if (err) errors.push(err);
      o.onEvent?.(ev);
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      events.write(d);
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        handleLine(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    });
    child.stderr.on("data", (d) => {
      stderr.write(d);
      stderrTail = (stderrTail + d).slice(-8e3);
    });
    child.on("error", (e) => {
      spawnErr = e;
    });
    child.stdin.on("error", () => {
    });
    child.stdin.end(o.prompt);
    let killTimer;
    const stop = () => {
      if (!child.pid) return;
      killTree(child.pid, false);
      killTimer = setTimeout(() => killTree(child.pid, true), graceMs);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, o.timeoutMs);
    const cancelPoll = setInterval(() => {
      if (o.isCancelled?.()) stop();
    }, 500);
    child.on("close", (code) => {
      clearTimeout(timer);
      clearInterval(cancelPoll);
      if (killTimer) clearTimeout(killTimer);
      if (buf) handleLine(buf);
      events.end();
      stderr.end();
      const allErr = [...errors, stderrTail].join("\n");
      const ok = !spawnErr && !o.isCancelled?.() && !timedOut && code === 0 && completed && errors.length === 0;
      const final = ok ? parseFinal(o.lastMessagePath, lastAgentText) : { result: null, raw: "" };
      const base = {
        exitCode: code,
        sessionId,
        usage,
        usageIncomplete: !hasUsage,
        progressNotes,
        result: final.result,
        rawFinal: final.raw,
        model: o.model
      };
      const firstErr = errors.length ? humanizeError(errors[errors.length - 1]) : void 0;
      if (spawnErr) {
        resolve({ ...base, kind: "spawn_error", errorMessage: `${CODEX_MISSING} (${spawnErr.message})` });
      } else if (o.isCancelled?.()) {
        resolve({ ...base, kind: "cancelled", errorMessage: "Job annul\xE9." });
      } else if (timedOut) {
        resolve({ ...base, kind: "timeout", errorMessage: `Timeout apr\xE8s ${Math.round(o.timeoutMs / 6e4)} min.` });
      } else if (ok) {
        resolve({ ...base, kind: "ok" });
      } else if (isQuotaError(allErr)) {
        const secs = parseResetsIn(allErr);
        const resetAt = parseResetAt(allErr);
        resolve({
          ...base,
          kind: "quota",
          resetsInSeconds: secs,
          resetAt,
          resetAtLocal: resetAt !== void 0 ? formatLocalTime(resetAt) : void 0,
          errorMessage: "Quota Codex atteint (usage_limit_reached). Le quota est li\xE9 au compte : changer de mod\xE8le n'y change rien."
        });
      } else if (isModelUnavailable(allErr)) {
        resolve({ ...base, kind: "model_unavailable", errorMessage: firstErr ?? `Mod\xE8le ${o.model} indisponible.` });
      } else {
        resolve({
          ...base,
          kind: "failed",
          errorMessage: firstErr ?? (truncate(stderrTail.trim().split("\n").slice(-5).join("\n"), 800) || `codex a quitt\xE9 avec le code ${code}.`)
        });
      }
    });
  });
}
async function runCodex(o, fallbackModel) {
  const first = await runCodexOnce(o);
  if (first.kind !== "model_unavailable" || !fallbackModel || fallbackModel === o.model) return first;
  if (o.resumeSessionId && !o.freshPrompt) return first;
  fs.appendFileSync(o.stderrPath, `
[codex-orch] mod\xE8le ${o.model} indisponible -> repli unique sur ${fallbackModel}
`);
  const second = await runCodexOnce({ ...o, model: fallbackModel, resumeSessionId: void 0, prompt: o.resumeSessionId ? o.freshPrompt : o.prompt });
  second.usedFallback = true;
  second.usage = addUsage(second.usage, first.usage);
  second.usageIncomplete = !!first.usageIncomplete && !!second.usageIncomplete;
  second.progressNotes = [...first.progressNotes ?? [], ...second.progressNotes ?? []].slice(-3);
  if (second.kind === "model_unavailable") {
    second.errorMessage = `Mod\xE8le ${o.model} puis repli ${fallbackModel} indisponibles : ${second.errorMessage ?? ""}`;
  }
  return second;
}

// src/job-store.ts
import fs3 from "node:fs";
import path4 from "node:path";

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

// src/job-store.ts
var ACTIVE = ["queued", "running"];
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
function sleepSync2(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
function writeJob(dir, job) {
  job.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
  writeJsonAtomic(path4.join(dir, "job.json"), job, { pretty: true });
}
function workerPidAt(dir, job) {
  try {
    const pid = Number.parseInt(fs3.readFileSync(path4.join(dir, "worker.pid"), "utf8"), 10);
    if (pid) job.workerPid = pid;
  } catch {
  }
  return job;
}
function readJobFile(dir) {
  return retryFs(() => JSON.parse(fs3.readFileSync(path4.join(dir, "job.json"), "utf8")), 40, true);
}
function readJobAt(dir) {
  return workerPidAt(dir, readJobFile(dir));
}
var LOCK_STALE_MS = 15e3;
var LOCK_WAIT_MS = 5e3;
function withLock(dir, fn) {
  const lock = path4.join(dir, "job.lock");
  const t0 = Date.now();
  for (; ; ) {
    try {
      fs3.closeSync(fs3.openSync(lock, "wx"));
      break;
    } catch (e) {
      if (e.code !== "EEXIST" && e.code !== "EPERM") throw e;
      try {
        if (Date.now() - fs3.statSync(lock).mtimeMs > LOCK_STALE_MS) fs3.rmSync(lock, { force: true });
      } catch {
      }
      if (Date.now() - t0 > LOCK_WAIT_MS) throw new Error(`job.json verrouill\xE9 depuis plus de ${LOCK_WAIT_MS / 1e3} s : ${dir}`);
      sleepSync2(10);
    }
  }
  try {
    return fn();
  } finally {
    fs3.rmSync(lock, { force: true });
  }
}
function updateJob(dir, mutate) {
  return withLock(dir, () => {
    const job = readJobAt(dir);
    const from = job.state;
    if (mutate(job) === false) return job;
    if (!canTransition(from, job.state)) throw new TransitionError(job.id, from, job.state);
    writeJob(dir, job);
    return job;
  });
}

// src/summarize.ts
import path5 from "node:path";

// src/worktree.ts
import { execFile, spawnSync as spawnSync2 } from "node:child_process";
import { promisify } from "node:util";
var ORCH_DIR = ".codex-orch";
var IDENT_NAME = "codex-orch";
var IDENT_EMAIL = "codex-orch@localhost";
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
function gitOk(cwd, args) {
  return spawnSync2("git", args, { cwd, windowsHide: true, stdio: "ignore" }).status === 0;
}
function identityArgs(cwd) {
  const has = git(cwd, ["config", "user.email"], true) && git(cwd, ["config", "user.name"], true);
  return has ? [] : ["-c", `user.name=${IDENT_NAME}`, "-c", `user.email=${IDENT_EMAIL}`];
}
function commitAll(wt, message) {
  git(wt, ["add", "-A"]);
  git(wt, ["rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", ORCH_DIR]);
  if (gitOk(wt, ["diff", "--cached", "--quiet"])) return null;
  git(wt, [...identityArgs(wt), "commit", "-q", "--no-verify", "-m", message]);
  return git(wt, ["rev-parse", "HEAD"]);
}
function partialWork(root, base, head) {
  const stat = git(root, ["diff", "--shortstat", `${base}..${head}`]);
  return {
    commit: head,
    files: Number(/(\d+) files? changed/.exec(stat)?.[1] ?? 0),
    insertions: Number(/(\d+) insertions?\(\+\)/.exec(stat)?.[1] ?? 0),
    deletions: Number(/(\d+) deletions?\(-\)/.exec(stat)?.[1] ?? 0)
  };
}
var execFileAsync = promisify(execFile);

// src/summarize.ts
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
      return `${verb} fichiers: ${one(ch.map((c) => `${c.kind} ${path5.basename(c.path)}`).join(", "), 90)}`;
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

// src/worker.ts
function schemaPath() {
  const here = path6.dirname(fileURLToPath(import.meta.url));
  for (const p of [path6.join(here, "..", "..", "schemas", "result.schema.json"), path6.join(here, "..", "schemas", "result.schema.json")]) {
    if (fs4.existsSync(p)) return p;
  }
  throw new Error("schemas/result.schema.json introuvable");
}
var STATE_OF = {
  ok: "done",
  failed: "failed",
  timeout: "timeout",
  quota: "quota",
  model_unavailable: "failed",
  cancelled: "cancelled",
  spawn_error: "failed"
};
async function runWorker(dir) {
  const cfg = loadConfig();
  const job = readJobAt(dir);
  const task = JSON.parse(fs4.readFileSync(path6.join(dir, "task.json"), "utf8"));
  const cancelFlag = path6.join(dir, "cancel.flag");
  const save = () => {
    job.updatedAt = updateJob(dir, (fresh) => {
      Object.assign(fresh, job);
    }).updatedAt;
  };
  job.state = "running";
  job.workerPid = process.pid;
  try {
    save();
  } catch (e) {
    if (e instanceof TransitionError) return readJobAt(dir);
    throw e;
  }
  const codex = resolveCodex(cfg.codexBin);
  const run = { kind: task.kind, startedAt: (/* @__PURE__ */ new Date()).toISOString(), model: job.model, effort: job.effort, tier: job.tier, resumed: !!task.resumeSessionId };
  job.runs.push(run);
  let outcome;
  if (!codex) {
    outcome = { kind: "spawn_error", exitCode: null, usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 }, usageIncomplete: true, result: null, rawFinal: "", errorMessage: CODEX_MISSING, model: job.model };
  } else {
    let lastSave = 0;
    const base = {
      codex,
      cwd: job.worktree,
      effort: job.effort,
      schemaPath: schemaPath(),
      lastMessagePath: path6.join(dir, "last_message.json"),
      eventsPath: path6.join(dir, "events.jsonl"),
      stderrPath: path6.join(dir, "stderr.log"),
      timeoutMs: job.timeoutMin * 6e4,
      graceMs: Number(process.env.CODEX_ORCH_GRACE_MS) || void 0,
      isCancelled: () => fs4.existsSync(cancelFlag),
      onSpawn: (pid) => {
        job.codexPid = pid;
        save();
      },
      onEvent: (ev) => {
        if (ev.type === "thread.started" && typeof ev.thread_id === "string") job.sessionId = ev.thread_id;
        const item = ev.item;
        const note = ev.type === "item.completed" && item?.type === "agent_message" && typeof item.text === "string";
        if (note) job.progressNotes = appendProgressNote(job.progressNotes, item.text);
        const d = describeEvent(ev);
        if (d) job.lastEvent = d;
        if (Date.now() - lastSave > 1e3 || ev.type === "thread.started" || note) {
          lastSave = Date.now();
          save();
        }
      }
    };
    const fallbackModel = job.model === cfg.fallback ? cfg.model : cfg.fallback;
    fs4.appendFileSync(base.eventsPath, JSON.stringify({ type: "codex-orch.run", kind: task.kind, at: run.startedAt }) + "\n");
    outcome = await runCodex({ ...base, prompt: task.prompt, model: job.model, resumeSessionId: task.resumeSessionId, freshPrompt: task.fallbackPrompt }, fallbackModel);
    if (outcome.usedFallback && task.resumeSessionId) run.resumed = false;
    if (task.resumeSessionId && task.fallbackPrompt && (outcome.kind === "failed" || outcome.kind === "model_unavailable") && outcome.usageIncomplete && !outcome.progressNotes?.length) {
      fs4.appendFileSync(base.stderrPath, "\n[codex-orch] reprise de session impossible -> nouvel exec avec spec + rapport\n");
      const fresh = await runCodex({ ...base, prompt: task.fallbackPrompt, model: job.model }, fallbackModel);
      fresh.usage = addUsage(fresh.usage, outcome.usage);
      fresh.usageIncomplete = !!fresh.usageIncomplete && !!outcome.usageIncomplete;
      outcome = fresh;
      run.resumed = false;
    }
  }
  if (outcome.sessionId) job.sessionId = outcome.sessionId;
  if (outcome.usedFallback) job.model = outcome.model;
  job.usage = addUsage(job.usage, outcome.usage);
  job.usageIncomplete ||= outcome.usageIncomplete;
  job.result = outcome.result;
  job.rawFinal = outcome.kind === "ok" && !outcome.result ? outcome.rawFinal : void 0;
  job.error = outcome.kind === "ok" ? void 0 : outcome.errorMessage;
  job.resetAtLocal = outcome.resetAtLocal;
  job.resetAt = outcome.resetAt;
  job.codexPid = void 0;
  Object.assign(run, { endedAt: (/* @__PURE__ */ new Date()).toISOString(), outcome: outcome.kind, usage: outcome.usage, usageIncomplete: outcome.usageIncomplete, model: outcome.model });
  try {
    const sha = commitAll(job.worktree, `codex-orch ${job.id}: ${task.kind} (${outcome.kind})`);
    if (sha) job.headCommit = sha;
  } catch (e) {
    job.error = `${job.error ? job.error + " | " : ""}commit impossible : ${e.message}`;
  }
  job.partial = void 0;
  if (outcome.kind !== "ok" && job.headCommit) {
    try {
      job.partial = partialWork(job.repoRoot, job.baseCommit, job.headCommit);
    } catch (e) {
      job.error = `${job.error ?? ""} | statistiques du travail partiel indisponibles : ${e.message}`;
    }
  }
  job.state = STATE_OF[outcome.kind];
  save();
  return job;
}
var isMain = process.argv[1] && path6.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const dir = process.argv[2];
  runWorker(dir).catch((e) => {
    try {
      updateJob(dir, (job) => {
        if (!ACTIVE.includes(job.state)) return false;
        job.state = "failed";
        job.error = `Erreur interne du worker : ${e.message}`;
      });
    } catch {
    }
    process.exitCode = 1;
  });
}
export {
  runWorker,
  schemaPath
};
