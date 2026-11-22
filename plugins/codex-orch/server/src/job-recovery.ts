import fs from "node:fs";
import path from "node:path";
import type { Config } from "./config.ts";
import { isAlive, killTree } from "./codex-runner.ts";
import * as wt from "./worktree.ts";
import { ACTIVE, jobDirIn, listJobsIn, readJobAt, updateJob, type Job } from "./job-store.ts";

// ---------- Réconciliation (après redémarrage) ----------

/**
 * Job actif dont le worker est mort -> failed (travail partiel commité, session conservée).
 * Renvoie true si le job a été marqué. Laisse 30 s au worker d'un job « queued » pour démarrer.
 */
export function failIfWorkerDead(cfg: Config, j: Job): boolean {
  if (!ACTIVE.includes(j.state) || isAlive(j.workerPid)) return false;
  if (j.state === "queued" && Date.now() - Date.parse(j.updatedAt) < 30_000) return false;
  const dir = jobDirIn(cfg.home, j.id);
  // Relecture : le worker a pu écrire l'état final juste avant de sortir, ou être relancé.
  const stillDead = (job: Job) => ACTIVE.includes(job.state) && !isAlive(job.workerPid);
  const before = readJobAt(dir);
  if (!stillDead(before)) {
    Object.assign(j, before);
    return false;
  }
  if (before.codexPid && isAlive(before.codexPid)) killTree(before.codexPid, true);
  // Le commit du travail partiel (git, lent) se fait hors verrou.
  let sha: string | null = null;
  try {
    sha = wt.commitAll(before.worktree, `codex-orch ${j.id}: travail partiel (worker interrompu)`);
  } catch {
    /* worktree absent */
  }
  let why = "";
  try {
    why = fs.readFileSync(path.join(dir, "worker.log"), "utf8").trim().split("\n").filter(Boolean).slice(-2).join(" | ").slice(0, 300);
  } catch {
    /* pas de journal */
  }
  let marked = false;
  const after = updateJob(dir, (job) => {
    if (!stillDead(job)) return false;
    marked = true;
    job.state = "failed";
    const lastRun = job.runs.at(-1);
    if (lastRun && !lastRun.endedAt) {
      lastRun.endedAt = new Date().toISOString();
      lastRun.outcome = "failed";
      lastRun.usageIncomplete = !lastRun.usage;
      job.usageIncomplete ||= lastRun.usageIncomplete;
    }
    job.result = null;
    job.rawFinal = undefined;
    job.codexPid = undefined;
    job.error = `Worker interrompu (redémarrage ?${why ? ` ; worker.log : ${why}` : ""}). Le travail partiel est dans le worktree ; relancez avec codex_fix.`;
    if (sha) job.headCommit = sha;
    if (job.headCommit) {
      try { job.partial = wt.partialWork(job.repoRoot, job.baseCommit, job.headCommit); } catch { /* dépôt absent */ }
    }
  });
  Object.assign(j, after);
  return marked;
}

/**
 * - job « running » dont le worker est mort -> failed (session conservée pour codex_fix) ;
 * - worktree d'un job fusionné/abandonné encore présent -> supprimé ;
 * - worktree orphelin (sans job) dans .codex-orch/worktrees -> supprimé.
 */
export function reconcile(cfg: Config): string[] {
  const notes: string[] = [];
  const jobs = listJobsIn(cfg.home);
  const roots = new Set<string>();
  for (const j of jobs) {
    roots.add(j.repoRoot);
    if (failIfWorkerDead(cfg, j)) notes.push(`${j.id}: marqué failed (worker mort)`);
    if ((j.state === "merged" || j.state === "discarded") && fs.existsSync(j.worktree)) {
      try {
        wt.removeWorktree(j.repoRoot, j.worktree, j.branch);
        notes.push(`${j.id}: worktree résiduel supprimé`);
      } catch {
        /* ignoré */
      }
    }
  }
  const known = new Set(jobs.map((j) => path.resolve(j.worktree)));
  for (const root of roots) {
    const wdir = wt.worktreesDir(root);
    if (!fs.existsSync(wdir)) continue;
    for (const name of fs.readdirSync(wdir)) {
      const p = path.resolve(wdir, name);
      if (!known.has(p)) {
        try {
          wt.removeWorktree(root, p, `codex-orch/${name}`);
          notes.push(`worktree orphelin supprimé : ${name}`);
        } catch {
          /* ignoré */
        }
      }
    }
    try {
      wt.git(root, ["worktree", "prune"], true);
    } catch {
      /* dépôt disparu */
    }
  }
  return notes;
}
