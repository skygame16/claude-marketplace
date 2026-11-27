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

// src/codex-runner.ts
import { spawn, spawnSync } from "node:child_process";
function killTree(pid, force) {
  try {
    if (process.platform === "win32") {
      const args2 = ["/PID", String(pid), "/T"];
      if (force) args2.push("/F");
      const result = spawnSync("taskkill", args2, { stdio: "ignore", windowsHide: true });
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

// src/worktree.ts
import { execFile, spawnSync as spawnSync2 } from "node:child_process";
import { promisify } from "node:util";
var ORCH_DIR = ".codex-orch";
var IDENT_NAME = "codex-orch";
var IDENT_EMAIL = "codex-orch@localhost";
var GitError = class extends Error {
};
function git(cwd, args2, allowFail = false) {
  const r = spawnSync2("git", args2, { cwd, encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw new GitError(`git introuvable : ${r.error.message}`);
  if (r.status !== 0 && !allowFail) {
    throw new GitError(`git ${args2.join(" ")} : ${(r.stderr || r.stdout).trim().split("\n").slice(-4).join(" | ")}`);
  }
  return (r.stdout ?? "").replace(/\s+$/, "");
}
function gitOk(cwd, args2) {
  return spawnSync2("git", args2, { cwd, windowsHide: true, stdio: "ignore" }).status === 0;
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

// src/job-lifecycle.ts
import fs4 from "node:fs";
import path5 from "node:path";

// src/job-store.ts
import fs2 from "node:fs";
import path3 from "node:path";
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
  return path3.join(home, "jobs");
}
function jobDirIn(home, id) {
  if (!/^[a-z0-9-]+$/i.test(id)) throw new Error(`job_id invalide : ${id}`);
  return path3.join(jobsDir(home), id);
}
function sleepSync2(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
function writeJob(dir, job) {
  job.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
  writeJsonAtomic(path3.join(dir, "job.json"), job, { pretty: true });
}
function workerPidAt(dir, job) {
  try {
    const pid = Number.parseInt(fs2.readFileSync(path3.join(dir, "worker.pid"), "utf8"), 10);
    if (pid) job.workerPid = pid;
  } catch {
  }
  return job;
}
function readJobFile(dir) {
  return retryFs(() => JSON.parse(fs2.readFileSync(path3.join(dir, "job.json"), "utf8")), 40, true);
}
function readJobAt(dir) {
  return workerPidAt(dir, readJobFile(dir));
}
function jobFileVersion(dir) {
  const stat = fs2.statSync(path3.join(dir, "job.json"));
  return `${stat.mtimeMs}:${stat.size}`;
}
var jobCache = /* @__PURE__ */ new Map();
function listJobsIn(home) {
  const d = path3.resolve(jobsDir(home));
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  for (const id of fs2.existsSync(d) ? fs2.readdirSync(d) : []) {
    const dir = path3.join(d, id);
    seen.add(dir);
    try {
      const version = jobFileVersion(dir);
      let cached = jobCache.get(dir);
      if (!cached || cached.version !== version) {
        cached = { version, job: readJobFile(dir) };
        jobCache.set(dir, cached);
      }
      out.push(workerPidAt(dir, structuredClone(cached.job)));
    } catch {
      jobCache.delete(dir);
    }
  }
  for (const dir of jobCache.keys()) if (path3.dirname(dir) === d && !seen.has(dir)) jobCache.delete(dir);
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
var LOCK_STALE_MS = 15e3;
var LOCK_WAIT_MS = 5e3;
function withLock(dir, fn) {
  const lock = path3.join(dir, "job.lock");
  const t0 = Date.now();
  for (; ; ) {
    try {
      fs2.closeSync(fs2.openSync(lock, "wx"));
      break;
    } catch (e) {
      if (e.code !== "EEXIST" && e.code !== "EPERM") throw e;
      try {
        if (Date.now() - fs2.statSync(lock).mtimeMs > LOCK_STALE_MS) fs2.rmSync(lock, { force: true });
      } catch {
      }
      if (Date.now() - t0 > LOCK_WAIT_MS) throw new Error(`job.json verrouill\xE9 depuis plus de ${LOCK_WAIT_MS / 1e3} s : ${dir}`);
      sleepSync2(10);
    }
  }
  try {
    return fn();
  } finally {
    fs2.rmSync(lock, { force: true });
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

// src/job-recovery.ts
import fs3 from "node:fs";
import path4 from "node:path";
function failIfWorkerDead(cfg, j) {
  if (!ACTIVE.includes(j.state) || isAlive(j.workerPid)) return false;
  if (j.state === "queued" && Date.now() - Date.parse(j.updatedAt) < 3e4) return false;
  const dir = jobDirIn(cfg.home, j.id);
  const stillDead = (job) => ACTIVE.includes(job.state) && !isAlive(job.workerPid);
  const before = readJobAt(dir);
  if (!stillDead(before)) {
    Object.assign(j, before);
    return false;
  }
  if (before.codexPid && isAlive(before.codexPid)) killTree(before.codexPid, true);
  let sha = null;
  try {
    sha = commitAll(before.worktree, `codex-orch ${j.id}: travail partiel (worker interrompu)`);
  } catch {
  }
  let why = "";
  try {
    why = fs3.readFileSync(path4.join(dir, "worker.log"), "utf8").trim().split("\n").filter(Boolean).slice(-2).join(" | ").slice(0, 300);
  } catch {
  }
  let marked = false;
  const after = updateJob(dir, (job) => {
    if (!stillDead(job)) return false;
    marked = true;
    job.state = "failed";
    const lastRun = job.runs.at(-1);
    if (lastRun && !lastRun.endedAt) {
      lastRun.endedAt = (/* @__PURE__ */ new Date()).toISOString();
      lastRun.outcome = "failed";
      lastRun.usageIncomplete = !lastRun.usage;
      job.usageIncomplete ||= lastRun.usageIncomplete;
    }
    job.result = null;
    job.rawFinal = void 0;
    job.codexPid = void 0;
    job.error = `Worker interrompu (red\xE9marrage ?${why ? ` ; worker.log : ${why}` : ""}). Le travail partiel est dans le worktree ; relancez avec codex_fix.`;
    if (sha) job.headCommit = sha;
    if (job.headCommit) {
      try {
        job.partial = partialWork(job.repoRoot, job.baseCommit, job.headCommit);
      } catch {
      }
    }
  });
  Object.assign(j, after);
  return marked;
}

// src/job-lifecycle.ts
function jobDir(cfg, id) {
  return jobDirIn(cfg.home, id);
}
function loadJob(cfg, id) {
  const d = jobDir(cfg, id);
  if (!fs4.existsSync(path5.join(d, "job.json"))) throw new Error(`Job inconnu : ${id}`);
  return readJobAt(d);
}
function listJobs(cfg) {
  return listJobsIn(cfg.home);
}
async function waitJobs(cfg, ids2, opts) {
  const watch = ids2?.length ? ids2 : listJobs(cfg).filter((j) => ACTIVE.includes(j.state)).map((j) => j.id);
  const mode = opts.mode ?? "any";
  const t0 = Date.now();
  for (; ; ) {
    const all2 = watch.map((id) => loadJob(cfg, id));
    for (const j of all2) failIfWorkerDead(cfg, j);
    const finished = all2.filter((j) => !ACTIVE.includes(j.state));
    const pending = all2.filter((j) => ACTIVE.includes(j.state));
    const done = mode === "any" ? finished.length > 0 || pending.length === 0 : pending.length === 0;
    if (done) return { finished, pending, timedOut: false };
    if (Date.now() - t0 >= opts.timeoutMs) return { finished, pending, timedOut: true };
    await new Promise((r) => setTimeout(r, opts.pollMs ?? 2e3));
  }
}

// src/summarize.ts
function one(s, n) {
  const t2 = s.replace(/\s+/g, " ").trim();
  return t2.length > n ? t2.slice(0, n - 1) + "\u2026" : t2;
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

// src/wait-main.ts
var args = process.argv.slice(2);
var ids = args.filter((a) => !a.startsWith("--"));
var all = args.includes("--all");
var t = /^--timeout=(\d+)$/.exec(args.find((a) => a.startsWith("--timeout=")) ?? "");
var timeoutMs = (t ? Number(t[1]) : 3 * 3600) * 1e3;
try {
  const r = await waitJobs(loadConfig(), ids, { timeoutMs, mode: all ? "all" : "any", pollMs: 3e3 });
  if (!r.finished.length && !r.pending.length) {
    console.log("Aucun job actif \xE0 attendre.");
    process.exit(0);
  }
  for (const j of r.finished) console.log(`termin\xE9 : ${statusLine(j)}`);
  for (const j of r.pending) console.log(`encore actif : ${statusLine(j)}`);
  if (r.timedOut) console.log("D\xE9lai d'attente d\xE9pass\xE9 ; relancez l'attente si besoin.");
  else console.log("Suite : codex_result(job_id) pour le r\xE9sum\xE9.");
  process.exit(r.timedOut ? 2 : 0);
} catch (e) {
  console.error(`codex-orch wait : ${e.message}`);
  process.exit(1);
}
