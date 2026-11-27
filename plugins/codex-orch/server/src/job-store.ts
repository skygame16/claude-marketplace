// Registre des tâches : seul module qui lit et écrit <home>/jobs/<id>/job.json.
//
// Plusieurs processus touchent une même tâche : le serveur MCP, le worker détaché,
// le tableau de bord et l'attente en ligne de commande. Toute modification passe
// par updateJob(), qui relit la version la plus récente sous verrou, applique le
// changement, vérifie la transition d'état puis écrit atomiquement. Personne
// n'écrit donc plus une copie périmée par-dessus le travail d'un autre processus.
import fs from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import type { Effort, Tier } from "./config.ts";
import type { Usage, OutcomeKind } from "./codex-runner.ts";
import type { Project } from "./projects.ts";
import type { PartialWork } from "./worktree.ts";
import { retryFs, writeFileAtomic, writeJsonAtomic } from "./atomic-file.ts";

export type JobState =
  | "queued"
  | "running"
  | "done"
  | "failed"
  | "timeout"
  | "quota"
  | "cancelled"
  | "merged"
  | "discarded";

/** États où un worker est attendu ou tourne. */
export const ACTIVE: JobState[] = ["queued", "running"];
/** États définitifs : plus aucune transition possible. */
export const CLOSED: JobState[] = ["merged", "discarded"];
/** Fin de run sans succès : le travail partiel est commité, la tâche peut reprendre. */
export const INTERRUPTED: JobState[] = ["failed", "timeout", "quota"];

const FINISHED: JobState[] = ["done", "failed", "timeout", "quota", "cancelled"];
/**
 * Transitions autorisées. Rester dans le même état est toujours permis (mise à jour de champs).
 * - queued → running (le worker démarre), failed (worker mort), cancelled ;
 * - running → fin de run ;
 * - fin de run → queued (codex_fix), merged (validé par Claude), discarded.
 */
const NEXT: Record<JobState, JobState[]> = {
  queued: ["running", "failed", "cancelled"],
  running: FINISHED,
  done: ["queued", "merged", "discarded"],
  failed: ["queued", "merged", "discarded"],
  timeout: ["queued", "merged", "discarded"],
  quota: ["queued", "merged", "discarded"],
  cancelled: ["queued", "merged", "discarded"],
  merged: [],
  discarded: [],
};

export function canTransition(from: JobState, to: JobState): boolean {
  return from === to || (NEXT[from] ?? []).includes(to);
}

export class TransitionError extends Error {
  readonly id: string;
  readonly from: JobState;
  readonly to: JobState;
  constructor(id: string, from: JobState, to: JobState) {
    super(`Transition refusée pour ${id} : ${from} → ${to}.`);
    this.id = id; this.from = from; this.to = to;
  }
}

export interface RunRecord {
  kind: "implement" | "fix";
  startedAt: string;
  endedAt?: string;
  outcome?: OutcomeKind;
  model: string;
  effort: Effort;
  tier?: Tier;
  usage?: Usage;
  usageIncomplete?: boolean;
  resumed?: boolean;
}

export interface Job {
  id: string;
  state: JobState;
  createdAt: string;
  updatedAt: string;
  repoRoot: string;
  project?: Project;
  worktree: string;
  branch: string;
  baseCommit: string;
  baseBranch: string;
  /** Spec relatif au worktree. */
  specRel: string;
  specOrig: string;
  filesHint?: string[];
  /** Modèle demandé au lancement (avant un éventuel repli). */
  requestedModel?: string;
  model: string;
  effort: Effort;
  tier?: Tier;
  timeoutMin: number;
  /** Délai demandé explicitement : il suit la tâche quand son palier change. */
  timeoutOverrideMin?: number;
  sessionId?: string;
  workerPid?: number;
  codexPid?: number;
  claudePid?: number;
  fixCount: number;
  runs: RunRecord[];
  usage: Usage;
  usageIncomplete?: boolean;
  progressNotes?: string[];
  lastEvent?: string;
  error?: string;
  resetAtLocal?: string;
  resetAt?: number;
  result?: Record<string, unknown> | null;
  rawFinal?: string;
  headCommit?: string;
  partial?: PartialWork;
  warning?: string;
  /** Pourquoi la tâche a été close sans codex_merge (abandon, ou intégration faite par Claude). */
  closeReason?: string;
  /** Lien de la PR qui a livré le travail (clôture codex_discard avec integrated). */
  prUrl?: string;
}

export interface Task {
  kind: "implement" | "fix";
  prompt: string;
  resumeSessionId?: string;
  fallbackPrompt?: string;
}

/** Reprise possible sans rapport d'échec : Codex repart là où il s'est arrêté. */
export const RESUMABLE: JobState[] = ["quota", "timeout", "cancelled"];

/**
 * Faits dérivés d'une tâche, calculés ici pour tous les lecteurs (outils MCP, tableau de bord,
 * page web) : aucun d'eux ne redéfinit les règles d'état.
 */
export interface JobFacts {
  /** Groupe d'affichage (les tâches en suspens sont rangées avec les closes). */
  group: "live" | "review" | "failed" | "merged" | "closed";
  /** Libellé d'affichage en français, sans modifier l'état enregistré. */
  label: string;
  /** Le dernier run est une correction en cours. */
  fixing: boolean;
  /** En file ou en cours. */
  active: boolean;
  /** Fusionnée ou abandonnée : plus rien à faire. */
  closed: boolean;
  /** Run terminé sans succès (échec, délai, quota) : travail partiel conservé. */
  interrupted: boolean;
  /**
   * Interrompue ou annulée et laissée sans suite depuis plus de 12 h (hors reset de quota encore à venir) : personne ne la reprendra
   * d'elle-même (le travail a souvent été fait autrement). Rangée avec les tâches closes.
   */
  stale: boolean;
  /** Terminée avec succès, en attente de la validation de Claude. */
  needsReview: boolean;
  /** Début du premier run (ou création). */
  startedAt: string;
  /** Fin du dernier run ; null tant que la tâche est active. */
  endedAt: string | null;
  /** Tokens ChatGPT (entrée + sortie) ; null s'ils n'ont pas pu être mesurés. */
  tokens: number | null;
}

export const STALE_AFTER_MS = 12 * 3600_000;

export function jobFacts(j: Pick<Job, "state" | "createdAt" | "updatedAt" | "runs" | "usage" | "usageIncomplete" | "resetAt">, now = Date.now()): JobFacts {
  const runs = Array.isArray(j.runs) ? j.runs : [];
  const active = ACTIVE.includes(j.state);
  const stale = (INTERRUPTED.includes(j.state) || j.state === "cancelled") && now - Date.parse(j.updatedAt) > STALE_AFTER_MS
    && !(typeof j.resetAt === "number" && j.resetAt > now);
  const lastRun = runs.at(-1);
  const fixing = j.state === "running" && lastRun?.kind === "fix" && !lastRun.endedAt;
  const labels: Record<JobState, string> = {
    queued: "En file", running: "En cours", done: "Vérif. Claude", merged: "Fusionnée", discarded: "Abandonnée",
    failed: "Échec", timeout: "Délai dépassé", quota: "Interrompue (quota)", cancelled: "Annulée",
  };
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, v) : 0);
  return {
    group: stale ? "closed" : active ? "live" : j.state === "done" ? "review" : j.state === "merged" ? "merged"
      : j.state === "discarded" || j.state === "cancelled" ? "closed" : "failed",
    label: stale ? "En suspens" : fixing ? "Correction" : labels[j.state],
    fixing,
    active,
    closed: CLOSED.includes(j.state),
    interrupted: INTERRUPTED.includes(j.state),
    stale,
    needsReview: j.state === "done",
    startedAt: runs[0]?.startedAt ?? j.createdAt,
    endedAt: active ? null : runs.at(-1)?.endedAt ?? j.updatedAt,
    tokens: j.usageIncomplete ? null : n(j.usage?.input_tokens) + n(j.usage?.output_tokens),
  };
}

// ---------- Fichiers ----------

export function jobsDir(home: string): string {
  return path.join(home, "jobs");
}
export function jobDirIn(home: string, id: string): string {
  if (!/^[a-z0-9-]+$/i.test(id)) throw new Error(`job_id invalide : ${id}`);
  return path.join(jobsDir(home), id);
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Écriture brute, sans verrou ni contrôle de transition. Réservée à la création
 * d'une tâche et aux tests qui doivent placer une tâche dans un état donné.
 */
export function writeJob(dir: string, job: Job): void {
  job.updatedAt = new Date().toISOString();
  writeJsonAtomic(path.join(dir, "job.json"), job, { pretty: true });
}

function workerPidAt(dir: string, job: Job): Job {
  // Le PID du worker est écrit par le lanceur dans un fichier à part, pour ne jamais
  // réécrire job.json pendant que le worker l'utilise.
  try {
    const pid = Number.parseInt(fs.readFileSync(path.join(dir, "worker.pid"), "utf8"), 10);
    if (pid) job.workerPid = pid;
  } catch {
    /* pas encore lancé */
  }
  return job;
}

// Une lecture peut tomber pendant un renommage (Windows) : on réessaie, y compris sur JSON tronqué.
function readJobFile(dir: string): Job {
  return retryFs(() => JSON.parse(fs.readFileSync(path.join(dir, "job.json"), "utf8")) as Job, 40, true);
}

export function readJobAt(dir: string): Job {
  return workerPidAt(dir, readJobFile(dir));
}

/** Même signature de fichier pour le registre et les métadonnées de sa vue. */
export function jobFileVersion(dir: string): string {
  const stat = fs.statSync(path.join(dir, "job.json"));
  return `${stat.mtimeMs}:${stat.size}`;
}

const jobCache = new Map<string, { version: string; job: Job }>();

export function listJobsIn(home: string): Job[] {
  const d = path.resolve(jobsDir(home));
  const out: Job[] = [];
  const seen = new Set<string>();
  for (const id of fs.existsSync(d) ? fs.readdirSync(d) : []) {
    const dir = path.join(d, id);
    seen.add(dir);
    try {
      const version = jobFileVersion(dir);
      let cached = jobCache.get(dir);
      if (!cached || cached.version !== version) {
        cached = { version, job: readJobFile(dir) };
        jobCache.set(dir, cached);
      }
      // Les appelants peuvent modifier leur copie ; worker.pid reste indépendant de job.json.
      out.push(workerPidAt(dir, structuredClone(cached.job)));
    } catch {
      jobCache.delete(dir);
      /* dossier incomplet */
    }
  }
  for (const dir of jobCache.keys()) if (path.dirname(dir) === d && !seen.has(dir)) jobCache.delete(dir);
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Maintenance hors requêtes : archive les journaux clos, puis retire les dossiers expirés. */
export function pruneClosedJobs(home: string, days: number, now = Date.now()): string[] {
  const root = path.resolve(jobsDir(home));
  const removed: string[] = [];
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return removed; }
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[a-z0-9-]+$/i.test(entry.name)) continue;
    const dir = jobDirIn(home, entry.name);
    // Uniquement un enfant direct réel de jobs/, jamais un lien vers un autre emplacement.
    try {
      if (path.dirname(path.resolve(dir)) !== root || fs.lstatSync(dir).isSymbolicLink()) continue;
      const j = readJobAt(dir); // Toujours relire : ne jamais supprimer sur la foi du cache.
      if (j.id !== entry.name || !CLOSED.includes(j.state) || typeof j.worktree !== "string" || !j.worktree) continue;
      const events = path.join(dir, "events.jsonl");
      if (fs.existsSync(events)) {
        writeFileAtomic(`${events}.gz`, gzipSync(fs.readFileSync(events)));
        fs.unlinkSync(events);
      }
      if (!days || !(now - Date.parse(j.updatedAt) > days * 86400_000)) continue;
      try { fs.lstatSync(j.worktree); continue; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") continue; }
      fs.rmSync(dir, { recursive: true, force: true });
      jobCache.delete(path.resolve(dir));
      removed.push(entry.name);
    } catch { /* job illisible ou maintenance impossible : conserver et poursuivre */ }
  }
  return removed;
}

// ---------- Verrou ----------

const LOCK_STALE_MS = 15_000;
const LOCK_WAIT_MS = 5_000;

function withLock<T>(dir: string, fn: () => T): T {
  const lock = path.join(dir, "job.lock");
  const t0 = Date.now();
  for (;;) {
    try {
      fs.closeSync(fs.openSync(lock, "wx"));
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST" && (e as NodeJS.ErrnoException).code !== "EPERM") throw e;
      // Verrou laissé par un processus tué : on le reprend au-delà de 15 s.
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) fs.rmSync(lock, { force: true });
      } catch {
        /* libéré entre-temps */
      }
      if (Date.now() - t0 > LOCK_WAIT_MS) throw new Error(`job.json verrouillé depuis plus de ${LOCK_WAIT_MS / 1000} s : ${dir}`);
      sleepSync(10);
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

/**
 * Modifie une tâche à partir de sa version la plus récente.
 * `mutate` reçoit la tâche relue sous verrou ; il peut renvoyer false pour ne rien écrire
 * (par exemple si la tâche a changé d'état entre-temps). Lève TransitionError si le nouvel
 * état n'est pas atteignable depuis l'état relu.
 */
export function updateJob(dir: string, mutate: (job: Job) => boolean | void): Job {
  return withLock(dir, () => {
    const job = readJobAt(dir);
    const from = job.state;
    if (mutate(job) === false) return job;
    if (!canTransition(from, job.state)) throw new TransitionError(job.id, from, job.state);
    writeJob(dir, job);
    return job;
  });
}
