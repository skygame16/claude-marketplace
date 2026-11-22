// Jobs détachés, persistés dans <home>/jobs/<id>/.
// Chaque job tourne dans un processus « worker » détaché : il survit à un
// redémarrage de Claude, et l'état est relu depuis job.json.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { nextTier, timeoutForTier, type Config, type Effort, type Tier } from "./config.ts";
import { isAlive, emptyUsage, formatLocalTime } from "./codex-runner.ts";
import { implementPrompt, fixPrompt, freshFixPrompt, resumePrompt } from "./prompts.ts";
import * as wt from "./worktree.ts";
import { projectOf } from "./projects.ts";
import { readCodexLimits } from "./usage.ts";
import { jobDir, loadJob, listJobs } from "./job-lifecycle.ts";
import { failIfWorkerDead } from "./job-recovery.ts";

export { jobsDir, jobDir, loadJob, listJobs, cancelJob, waitForState, mergeJob, discardJob, waitJobs } from "./job-lifecycle.ts";
export type { WaitResult } from "./job-lifecycle.ts";
export { failIfWorkerDead, reconcile } from "./job-recovery.ts";

import {
  ACTIVE, CLOSED, INTERRUPTED, RESUMABLE, TransitionError, canTransition, jobFacts, readJobAt, updateJob, writeJob,
  type Job, type JobState, type RunRecord, type Task,
} from "./job-store.ts";

// Le registre (job-store.ts) détient le format et les transitions ; on le réexpose ici.
export { ACTIVE, CLOSED, INTERRUPTED, RESUMABLE, TransitionError, canTransition, jobFacts, readJobAt, updateJob, writeJob };
export type { JobFacts } from "./job-store.ts";
export type { Job, JobState, RunRecord, Task };

// ---------- Stockage ----------

function newJobId(): string {
  const t = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(t.getMonth() + 1)}${p(t.getDate())}-${p(t.getHours())}${p(t.getMinutes())}${p(t.getSeconds())}-${crypto.randomBytes(2).toString("hex")}`;
}

// ---------- Worker ----------

function workerScript(): string {
  const self = fileURLToPath(import.meta.url);
  return path.join(path.dirname(self), `worker${path.extname(self)}`);
}

function launchWorker(cfg: Config, dir: string): number {
  const script = workerScript();
  if (!fs.existsSync(script)) {
    throw new Error(
      `Worker introuvable : ${script}. Le dossier du plugin a été déplacé ou supprimé pendant que ce serveur MCP tournait ; rechargez les plugins (/reload-plugins) ou redémarrez la session.`,
    );
  }
  // stdout/stderr du worker dans worker.log : un échec au démarrage laisse une trace.
  const log = fs.openSync(path.join(dir, "worker.log"), "a");
  const child = spawn(process.execPath, [script, dir], {
    detached: true,
    stdio: ["ignore", log, log],
    windowsHide: true,
    env: { ...process.env, CODEX_ORCH_HOME: cfg.home },
  });
  fs.closeSync(log);
  child.unref();
  fs.writeFileSync(path.join(dir, "worker.pid"), String(child.pid ?? 0));
  return child.pid ?? 0;
}

function activeCount(cfg: Config): number {
  return listJobs(cfg).filter((j) => ACTIVE.includes(j.state) && isAlive(j.workerPid)).length;
}

// ---------- Opérations ----------

/** Plus haut taux d'usage Codex connu (fenêtre 5 h ou hebdo), ou null. */
function codexUsed(cfg: Config): number | null {
  if (!cfg.codexSessions) return null;
  const limits = readCodexLimits({ sessionsDir: cfg.codexSessions });
  const used = [limits?.primary?.usedPercent, limits?.secondary?.usedPercent].filter((v): v is number => typeof v === "number");
  return used.length ? Math.max(...used) : null;
}

/** Quota entamé : moins d'agents en parallèle et un cran d'effort en moins sur les paliers. */
export function quotaPlan(used: number | null, maxParallel: number): { parallel: number; lower: boolean } {
  if (used === null || used < 60) return { parallel: maxParallel, lower: false };
  return { parallel: Math.min(used >= 85 ? 1 : 2, maxParallel), lower: true };
}

const LOWER: Record<Effort, Effort> = { max: "xhigh", xhigh: "high", high: "medium", medium: "medium", low: "low" };

function checkParallel(cfg: Config, used: number | null): { parallel: number; lower: boolean } {
  const plan = quotaPlan(used, cfg.maxParallel);
  if (activeCount(cfg) >= plan.parallel) {
    throw new Error(plan.parallel < cfg.maxParallel
      ? `Quota ChatGPT à ${Math.round(used!)} % : ${plan.parallel} job(s) Codex à la fois au plus. Attendez la fin d'un job.`
      : `Déjà ${cfg.maxParallel} job(s) Codex en cours (quota partagé). Attendez la fin d'un job ou augmentez CODEX_ORCH_MAX_PARALLEL.`);
  }
  return plan;
}

export interface ImplementArgs {
  spec_path: string;
  workdir: string;
  files_hint?: string[];
  model?: string;
  effort?: Effort;
  tier?: Tier;
  timeout?: number;
}

export function startImplement(cfg: Config, a: ImplementArgs): Job {
  const quota = checkParallel(cfg, codexUsed(cfg));
  const root = wt.repoRoot(path.resolve(a.workdir));
  const specAbs = path.resolve(a.workdir, a.spec_path);
  if (!fs.existsSync(specAbs)) throw new Error(`Spec introuvable : ${specAbs}`);

  const id = newJobId();
  const info = wt.createWorktree(root, id);

  // Le spec est-il suivi par git (donc présent dans le worktree) ?
  const rel = path.relative(root, specAbs).split(path.sep).join("/");
  const tracked = !rel.startsWith("..") && !rel.startsWith(`${wt.ORCH_DIR}/`) && fs.existsSync(path.join(info.path, rel));
  let specRel = rel;
  if (!tracked) {
    specRel = `${wt.ORCH_DIR}/spec.md`;
    fs.mkdirSync(path.join(info.path, wt.ORCH_DIR), { recursive: true });
    fs.copyFileSync(specAbs, path.join(info.path, specRel));
  }

  const dir = jobDir(cfg, id);
  fs.mkdirSync(dir, { recursive: true });
  const now = new Date().toISOString();
  const tier = a.tier ?? (a.model === undefined && a.effort === undefined ? "standard" : undefined);
  const settings = tier ? cfg.tiers[tier] : cfg;
  const job: Job = {
    id,
    state: "queued",
    createdAt: now,
    updatedAt: now,
    repoRoot: root,
    project: projectOf(root),
    worktree: info.path,
    branch: info.branch,
    baseCommit: info.baseCommit,
    baseBranch: info.baseBranch,
    specRel,
    specOrig: specAbs,
    filesHint: a.files_hint,
    requestedModel: a.model ?? settings.model,
    model: a.model ?? settings.model,
    effort: a.effort ?? (tier && quota.lower ? LOWER[settings.effort] : settings.effort),
    tier,
    timeoutMin: timeoutForTier(cfg, tier, a.timeout),
    timeoutOverrideMin: a.timeout,
    claudePid: process.ppid,
    fixCount: 0,
    runs: [],
    usage: emptyUsage(),
    warning: info.dirtyWarning,
  };
  const task: Task = { kind: "implement", prompt: implementPrompt(specRel, a.files_hint) };
  fs.writeFileSync(path.join(dir, "prompt.md"), task.prompt);
  // La copie du spec doit survivre à la perte du worktree et du fichier d'origine.
  fs.copyFileSync(specAbs, path.join(dir, "spec.md"));
  fs.writeFileSync(path.join(dir, "task.json"), JSON.stringify(task));
  writeJob(dir, job);
  job.workerPid = launchWorker(cfg, dir);
  return job;
}

export function startFix(cfg: Config, id: string, reportPath?: string, opts: { tier?: Tier } = {}): Job {
  const dir = jobDir(cfg, id);
  const job = loadJob(cfg, id);
  // Worker mort sans état final : on enregistre l'échec d'abord (travail partiel commité).
  if (ACTIVE.includes(job.state)) failIfWorkerDead(cfg, job);
  if (ACTIVE.includes(job.state)) throw new Error(`Le job ${id} tourne encore.`);
  if (job.state === "merged" || job.state === "discarded") throw new Error(`Le job ${id} est déjà ${job.state}.`);
  if (job.resetAt !== undefined && Date.now() < job.resetAt) {
    throw new Error(`Quota encore épuisé jusqu'à ${formatLocalTime(job.resetAt)}`);
  }
  const resuming = reportPath === undefined && RESUMABLE.includes(job.state);
  if (reportPath === undefined && !resuming) throw new Error(`failure_report_path est obligatoire pour un job ${job.state}.`);
  if (!resuming && job.fixCount >= cfg.maxFix) {
    throw new Error(`Limite de ${cfg.maxFix} itérations codex_fix atteinte pour ${id}. Reprenez la main ou redécoupez la tâche.`);
  }
  const quota = checkParallel(cfg, codexUsed(cfg));
  let report = "";
  if (reportPath !== undefined) {
    const reportAbs = path.resolve(reportPath);
    if (!fs.existsSync(reportAbs)) throw new Error(`Rapport introuvable : ${reportAbs}`);
    report = fs.readFileSync(reportAbs, "utf8");
    if (report.length > 6000) report = report.slice(0, 6000) + "\n… [rapport tronqué]";
  }

  wt.restoreWorktree(job.repoRoot, job.worktree, job.branch);
  const specPath = path.join(job.worktree, job.specRel);
  if (!fs.existsSync(specPath)) {
    const savedSpec = path.join(dir, "spec.md");
    const source = fs.existsSync(savedSpec) ? savedSpec : job.specOrig;
    if (!fs.existsSync(source)) throw new Error(`Spec introuvable pour la reprise : ${job.specRel}`);
    fs.mkdirSync(path.dirname(specPath), { recursive: true });
    fs.copyFileSync(source, specPath);
  }

  const previousModel = job.runs.at(-1)?.model ?? job.model;
  const tier = resuming ? undefined : opts.tier ?? (job.fixCount > 0 && job.tier ? nextTier(job.tier) : undefined);
  if (tier) {
    job.tier = tier;
    Object.assign(job, cfg.tiers[tier]);
    if (quota.lower && !opts.tier) job.effort = LOWER[job.effort];
  }
  // Une session reste attachée au modèle du run précédent.
  if (job.model !== previousModel) job.sessionId = undefined;
  // Seule l'entrée non mise en cache coûte cher à reprendre ; le cache rend la reprise bon marché.
  const lastUsage = job.runs.at(-1)?.usage;
  if ((lastUsage?.input_tokens ?? 0) - (lastUsage?.cached_input_tokens ?? 0) > cfg.freshFixTokens) job.sessionId = undefined;
  job.timeoutMin = timeoutForTier(cfg, job.tier, job.timeoutOverrideMin);

  const task: Task = {
    kind: "fix",
    prompt: resuming ? resumePrompt(job.state) : fixPrompt(report),
    resumeSessionId: job.sessionId,
    fallbackPrompt: resuming ? resumePrompt(job.state, job.specRel, job.progressNotes) : freshFixPrompt(job.specRel, report),
  };
  if (!job.sessionId) {
    task.prompt = task.fallbackPrompt!;
    delete task.resumeSessionId;
  }
  fs.writeFileSync(path.join(dir, "task.json"), JSON.stringify(task));
  fs.rmSync(path.join(dir, "cancel.flag"), { force: true });
  fs.rmSync(path.join(dir, "worker.pid"), { force: true });
  // Les réglages calculés ci-dessus sont appliqués sur la version la plus récente.
  const { tier: newTier, model, effort, sessionId, timeoutMin } = job;
  const queued = updateJob(dir, (fresh) => {
    if (ACTIVE.includes(fresh.state)) throw new Error(`Le job ${id} a été relancé entre-temps.`);
    Object.assign(fresh, { tier: newTier, model, effort, sessionId, timeoutMin });
    if (!resuming) fresh.fixCount += 1;
    fresh.state = "queued";
    fresh.error = undefined;
    fresh.resetAtLocal = undefined;
    fresh.resetAt = undefined;
    fresh.rawFinal = undefined;
    fresh.result = null;
    fresh.workerPid = undefined;
  });
  queued.workerPid = launchWorker(cfg, dir);
  return queued;
}
