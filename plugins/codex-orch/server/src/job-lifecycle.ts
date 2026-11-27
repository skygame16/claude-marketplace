import fs from "node:fs";
import path from "node:path";
import type { Config } from "./config.ts";
import { isAlive, killTree } from "./codex-runner.ts";
import * as wt from "./worktree.ts";
import { ACTIVE, jobDirIn, jobsDir as jobsDirIn, listJobsIn, readJobAt, updateJob, type Job, type JobState } from "./job-store.ts";
import { failIfWorkerDead } from "./job-recovery.ts";

// ---------- Stockage ----------

export function jobsDir(cfg: Config): string {
  return jobsDirIn(cfg.home);
}
export function jobDir(cfg: Config, id: string): string {
  return jobDirIn(cfg.home, id);
}

export function loadJob(cfg: Config, id: string): Job {
  const d = jobDir(cfg, id);
  if (!fs.existsSync(path.join(d, "job.json"))) throw new Error(`Job inconnu : ${id}`);
  return readJobAt(d);
}

export function listJobs(cfg: Config): Job[] {
  return listJobsIn(cfg.home);
}

// ---------- Opérations ----------

export function cancelJob(cfg: Config, id: string): Job {
  const dir = jobDir(cfg, id);
  const job = loadJob(cfg, id);
  if (!ACTIVE.includes(job.state)) return job;
  fs.writeFileSync(path.join(dir, "cancel.flag"), new Date().toISOString());
  // Worker vivant : il lit cancel.flag et écrit lui-même l'état final.
  if (isAlive(job.workerPid)) return job;
  if (job.codexPid && isAlive(job.codexPid)) killTree(job.codexPid, true);
  return updateJob(dir, (fresh) => {
    if (!ACTIVE.includes(fresh.state) || isAlive(fresh.workerPid)) return false;
    fresh.state = "cancelled";
    fresh.error = "Job annulé.";
    fresh.codexPid = undefined;
  });
}

export async function waitForState(cfg: Config, id: string, states: JobState[], timeoutMs: number): Promise<Job> {
  const t0 = Date.now();
  for (;;) {
    const j = loadJob(cfg, id);
    if (states.includes(j.state) || Date.now() - t0 > timeoutMs) return j;
    await new Promise((r) => setTimeout(r, 200));
  }
}

export function mergeJob(cfg: Config, id: string): { job: Job; message: string; ok: boolean } {
  const dir = jobDir(cfg, id);
  const job = loadJob(cfg, id);
  if (ACTIVE.includes(job.state)) return { job, ok: false, message: `Le job ${id} tourne encore.` };
  if (job.state === "merged" || job.state === "discarded") return { job, ok: false, message: `Job déjà ${job.state}.` };
  const title = typeof job.result?.summary === "string" ? job.result.summary.split("\n")[0].slice(0, 72) : path.basename(job.specOrig);
  const r = wt.merge(job.repoRoot, {
    branch: job.branch,
    baseBranch: job.baseBranch,
    mode: cfg.mergeMode,
    message: `codex-orch: ${title}\n\nJob ${id} (${job.model}), spec ${path.basename(job.specOrig)}.`,
  });
  if (!r.ok) return { job, ok: false, message: r.message };
  // La fusion est faite : le job est « merged » même si le nettoyage échoue (dossier occupé…).
  let cleanup = "Worktree et branche supprimés.";
  try {
    wt.removeWorktree(job.repoRoot, job.worktree, job.branch);
  } catch (e) {
    cleanup = `Worktree non supprimé (${(e as Error).message.slice(0, 160)}) : il sera nettoyé au prochain démarrage du serveur. Vérifiez qu'aucun terminal ni processus n'utilise ce dossier.`;
  }
  const merged = updateJob(dir, (fresh) => { fresh.state = "merged"; });
  return { job: merged, ok: true, message: `${r.message} Commit ${r.commit} sur ${job.baseBranch} (${cfg.mergeMode}). ${cleanup}` };
}

/** Raison de clôture : le commit déjà intégré ailleurs prime sur l'abandon (fusion par PR ou par Claude). */
export function closeReason(job: Job, reason?: string, wasActive = false): { state: "merged" | "discarded"; reason: string } {
  let into: string[] = [];
  if (job.headCommit && job.headCommit !== job.baseCommit) {
    try { into = wt.branchesContaining(job.repoRoot, job.headCommit, job.baseBranch); } catch { /* dépôt absent : abandon simple */ }
  }
  // Claude a pu réécrire la branche de la tâche avant la PR : sa pointe actuelle compte aussi, si elle apporte un commit.
  if (!into.length) {
    try {
      const tip = wt.git(job.repoRoot, ["rev-parse", "--verify", "-q", job.branch], true);
      if (tip && tip !== job.headCommit && wt.git(job.repoRoot, ["merge-base", tip, job.baseCommit], true) !== tip) into = wt.branchesContaining(job.repoRoot, tip, job.baseBranch);
    } catch { /* branche absente : suite inchangée */ }
  }
  if (into.length) return { state: "merged", reason: `Intégrée hors codex_merge, dans ${into.slice(0, 3).join(", ")}${into.length > 3 ? "…" : ""}` };
  // PR fusionnée en squash ou reprise telle quelle : autre commit, mais le travail est déjà dans la branche de base.
  if (job.headCommit && job.headCommit !== job.baseCommit) {
    try {
      if (wt.alreadyIn(job.repoRoot, job.baseCommit, job.headCommit, job.baseBranch)) return { state: "merged", reason: `Intégrée hors codex_merge : son contenu est déjà dans ${job.baseBranch}` };
    } catch { /* branche de base absente : abandon simple */ }
  }
  const given = reason?.trim().slice(0, 300);
  return { state: "discarded", reason: given || (wasActive ? "Arrêtée pendant l'exécution, sans raison donnée" : job.error?.slice(0, 300) || `Abandonnée sans raison donnée (état : ${job.state})`) };
}

const SETTLE_FROM: JobState[] = ["done", "failed", "timeout", "quota", "cancelled"];
const settledTips = new Map<string, string>();
let settlingIntegratedJobs = false;

/**
 * Tâches terminées mais jamais closes alors que leur travail est déjà dans la branche de base (PR, squash,
 * fusion à la main) : marquées fusionnées, worktree et branche supprimés s'il ne reste rien de non commité.
 */
export async function settleIntegratedJobs(cfg: Config): Promise<string[]> {
  if (settlingIntegratedJobs) return [];
  settlingIntegratedJobs = true;
  try {
    const settled: string[] = [];
    for (const job of listJobsIn(cfg.home).filter((j) => SETTLE_FROM.includes(j.state) && j.headCommit && j.headCommit !== j.baseCommit)) {
      try {
        const tip = wt.git(job.repoRoot, ["rev-parse", job.baseBranch], true);
        // Rien à refaire tant que la branche de base n'a pas bougé.
        if (!tip || settledTips.get(job.id) === tip) continue;
        settledTips.set(job.id, tip);
        const close = closeReason(job);
        if (close.state !== "merged" || !wt.worktreeClean(job.worktree)) continue;
        await wt.removeWorktreeAsync(job.repoRoot, job.worktree, job.branch);
        updateJob(jobDirIn(cfg.home, job.id), (fresh) => {
          if (!SETTLE_FROM.includes(fresh.state)) return;
          fresh.state = "merged"; fresh.closeReason = close.reason;
        });
        settled.push(job.id);
      } catch { /* poursuivre le passage même si une tâche échoue */ }
    }
    return settled;
  } finally {
    settlingIntegratedJobs = false;
  }
}

/** Lien de PR affiché dans le tableau de bord : http(s) uniquement, sans identifiants. */
export function prLink(value: string): string {
  let url: URL;
  try { url = new URL(value.trim()); } catch { throw new Error("pr_url invalide : URL complète attendue (https://…)."); }
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.href.length > 500) {
    throw new Error("pr_url invalide : lien http(s) sans identifiants, 500 caractères au plus.");
  }
  return url.href;
}

/**
 * integrated : Claude affirme que le travail est livré (PR squashée, retouchée, base locale en retard) ;
 * le job est alors marqué fusionné sans vérification git.
 */
export async function discardJob(cfg: Config, id: string, reason?: string, opts: { integrated?: boolean; prUrl?: string } = {}): Promise<Job> {
  if (opts.prUrl !== undefined && !opts.integrated) throw new Error("pr_url exige integrated: true.");
  const prUrl = opts.prUrl === undefined ? undefined : prLink(opts.prUrl);
  const dir = jobDir(cfg, id);
  let job = loadJob(cfg, id);
  const wasActive = ACTIVE.includes(job.state);
  if (ACTIVE.includes(job.state)) {
    cancelJob(cfg, id);
    job = await waitForState(cfg, id, ["cancelled", "done", "failed", "timeout", "quota"], 20_000);
    if (ACTIVE.includes(job.state)) throw new Error(`Impossible d'arrêter le job ${id} ; réessayez.`);
  }
  // Avant la suppression de la branche : sinon le commit n'est plus rattaché qu'aux autres branches.
  const close = opts.integrated
    ? { state: "merged" as const, reason: reason?.trim().slice(0, 300) || "Intégrée par PR, hors codex_merge" }
    : closeReason(job, reason, wasActive);
  wt.removeWorktree(job.repoRoot, job.worktree, job.branch);
  return updateJob(dir, (fresh) => {
    fresh.state = close.state; fresh.closeReason = close.reason;
    if (prUrl) fresh.prUrl = prUrl;
  });
}

export interface WaitResult {
  /** Jobs surveillés qui ne sont plus actifs. */
  finished: Job[];
  /** Jobs surveillés encore actifs. */
  pending: Job[];
  timedOut: boolean;
}

/**
 * Attend qu'au moins un des jobs (mode "any") ou tous (mode "all") quittent queued/running.
 * Sans ids : tous les jobs actifs au moment de l'appel. Lit uniquement job.json (source de vérité),
 * et marque failed un job dont le worker est mort.
 */
export async function waitJobs(
  cfg: Config,
  ids: string[] | undefined,
  opts: { timeoutMs: number; mode?: "any" | "all"; pollMs?: number },
): Promise<WaitResult> {
  const watch = ids?.length ? ids : listJobs(cfg).filter((j) => ACTIVE.includes(j.state)).map((j) => j.id);
  const mode = opts.mode ?? "any";
  const t0 = Date.now();
  for (;;) {
    const all = watch.map((id) => loadJob(cfg, id));
    for (const j of all) failIfWorkerDead(cfg, j);
    const finished = all.filter((j) => !ACTIVE.includes(j.state));
    const pending = all.filter((j) => ACTIVE.includes(j.state));
    const done = mode === "any" ? finished.length > 0 || pending.length === 0 : pending.length === 0;
    if (done) return { finished, pending, timedOut: false };
    if (Date.now() - t0 >= opts.timeoutMs) return { finished, pending, timedOut: true };
    await new Promise((r) => setTimeout(r, opts.pollMs ?? 2000));
  }
}
