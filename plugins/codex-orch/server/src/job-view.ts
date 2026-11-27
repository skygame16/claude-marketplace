// Vue des tâches et des sessions partagée par les lecteurs du tableau de bord.
import fs from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import type { Config } from "./config.ts";
import { isAlive } from "./codex-runner.ts";
import { ACTIVE, jobDir, jobFacts, listJobs, loadJob, type Job } from "./jobs.ts";
import { isScratchSession, type ClaudeSession } from "./sessions.ts";
import { identifyProjects, projectNames, projectOf, sessionProject, type IdentifiedProject, type Project } from "./projects.ts";
import { describeEvent } from "./summarize.ts";
import * as wt from "./worktree.ts";
import { jobFileVersion } from "./job-store.ts";

type SavedSession = { id: string; name: string | null };
const metadataCache = new Map<string, { version: string; session: SavedSession | null; fallback?: RegExpMatchArray }>();
function jobMetadata(cfg: Config, j: Job) {
  const dir = jobDir(cfg, j.id);
  // session.json est écrit après job.json : son apparition invalide aussi le cache.
  const version = `${jobFileVersion(dir)}:${fs.existsSync(path.join(dir, "session.json"))}`;
  const cached = metadataCache.get(dir);
  if (cached?.version === version) return cached;
  let session: SavedSession | null = null;
  try {
    const saved = JSON.parse(fs.readFileSync(path.join(dir, "session.json"), "utf8"));
    if (typeof saved?.id === "string") session = { id: saved.id, name: typeof saved.name === "string" ? saved.name : null };
  } catch { /* session pas encore enregistrée */ }
  const fallback = j.requestedModel ? undefined : [...tail(path.join(dir, "stderr.log"), 64 * 1024).matchAll(/\[codex-orch\] modèle (\S+) indisponible -> repli unique sur (\S+)/g)].at(-1);
  const value = { version, session, fallback };
  metadataCache.set(dir, value);
  return value;
}

function claudeSession(cfg: Config, j: Job, sessions: ClaudeSession[]): { id: string; name: string | null } | null {
  const saved = jobMetadata(cfg, j).session;
  if (saved) return saved;
  const session = j.claudePid ? sessions.find((s) => s.pid === j.claudePid) : undefined;
  return session ? { id: session.sessionId, name: session.name } : null;
}

function jobProject(j: Job) {
  const p = j.project;
  return p && typeof p.key === "string" && typeof p.name === "string" && typeof p.root === "string"
    ? { key: p.key, name: p.name, root: p.root } : projectOf(j.repoRoot);
}

const PROJECT_IDENTITY_TTL = 10_000;
const projectIdentityCache = new Map<string, { expiresAt: number; identities: Map<string, IdentifiedProject> }>();

/** Simple discussion sans dossier ni tâche : absente du tableau de bord. */
function shownSessions(sessions: ClaudeSession[], jobSessions: { session: { id: string } | null }[]): ClaudeSession[] {
  return sessions.filter((session) => !isScratchSession(session) || jobSessions.some((entry) => entry.session?.id === session.sessionId));
}

/** Identités des projets, avec les noms choisis par l'utilisateur (relus à chaque appel). */
function projectIdentities(cfg: Config, sessions: ClaudeSession[], listedJobs?: Job[]): Map<string, IdentifiedProject> {
  const identities = baseIdentities(cfg, sessions, listedJobs), names = projectNames(cfg.home);
  if (!Object.keys(names).length) return identities;
  return new Map([...identities].map(([key, project]) => [key, names[key] ? { ...project, name: names[key] } : project]));
}

/** One mascot assignment shared by jobs and Claude sessions for the same short cache window. */
function baseIdentities(cfg: Config, sessions: ClaudeSession[], listedJobs?: Job[]): Map<string, IdentifiedProject> {
  const cached = projectIdentityCache.get(cfg.home);
  if (!listedJobs && cached && cached.expiresAt > Date.now()) return cached.identities;
  listedJobs ??= listJobs(cfg);
  const jobSessions = listedJobs.map((job) => ({ job, session: claudeSession(cfg, job, sessions) }));
  const sessionProjects = shownSessions(sessions, jobSessions).map((session) => {
    const attached = jobSessions.filter((entry) => entry.session?.id === session.sessionId);
    return sessionProject(session.cwd, attached.map((entry) => jobProject(entry.job)));
  });
  const projects: Project[] = [...listedJobs.map(jobProject), ...sessionProjects];
  const keys = new Set(projects.map((project) => project.key));
  if (cached && cached.expiresAt > Date.now() && cached.identities.size === keys.size && [...keys].every((key) => cached.identities.has(key))) return cached.identities;
  const identities = new Map(identifyProjects(projects).map((project) => [project.key, project]));
  if (projectIdentityCache.size >= 100) projectIdentityCache.delete(projectIdentityCache.keys().next().value!);
  projectIdentityCache.set(cfg.home, { expiresAt: Date.now() + PROJECT_IDENTITY_TTL, identities });
  return identities;
}

// Les specs sont fixes pour une tâche ; mémoriser aussi les titres absents.
const specTitles = new Map<string, string | undefined>();
function specTitle(cfg: Config, j: Job): string | undefined {
  const key = jobDir(cfg, j.id);
  if (specTitles.has(key)) return specTitles.get(key);
  let title: string | undefined;
  try {
    for (const file of [j.specOrig, path.join(j.worktree, j.specRel)]) {
      try {
        const fd = fs.openSync(file, "r");
        try {
          const buf = Buffer.alloc(4096);
          const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
          const heading = buf.toString("utf8", 0, bytes).replace(/^\uFEFF/, "").match(/^#{1,2}[ \t]+(.+)$/m)?.[1];
          title = heading?.trim().replace(/[ \t]+#+$/, "").trim().slice(0, 120) || undefined;
        } finally { fs.closeSync(fd); }
        break;
      } catch { /* source absente ou illisible : essayer la copie du worktree */ }
    }
  } catch { /* métadonnées d'une ancienne tâche invalides */ }
  specTitles.set(key, title);
  return title;
}

function jobView(cfg: Config, j: Job, sessions: ClaudeSession[], identities: Map<string, IdentifiedProject>) {
  const res = (j.result ?? undefined) as Record<string, unknown> | undefined;
  // Tâches créées avant l'enregistrement de requestedModel : le journal garde la trace du repli.
  const fallback = jobMetadata(cfg, j).fallback;
  const requestedModel = j.requestedModel ?? (fallback && j.model === fallback[2] && j.runs.some((run) => run.model === fallback[2]) ? fallback[1] : undefined);
  // Compatibilité avec les champs facultatifs des workers plus récents.
  const extra = j as unknown as Record<string, unknown>;
  const partial = extra.partial as Record<string, unknown> | null;
  const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  return {
    ...(typeof extra.resetAt === "number" && extra.resetAt >= 0 && Number.isFinite(new Date(extra.resetAt).getTime()) ? { resetAt: extra.resetAt } : {}),
    ...(typeof extra.usageIncomplete === "boolean" ? { usageIncomplete: extra.usageIncomplete } : {}),
    ...(Array.isArray(extra.progressNotes) && extra.progressNotes.every((note) => typeof note === "string") ? { progressNotes: extra.progressNotes.slice(0, 3).map((note: string) => note.slice(0, 300)) } : {}),
    ...(partial && typeof partial === "object" && !Array.isArray(partial) && typeof partial.commit === "string" && partial.commit.length > 0 && count(partial.files) && count(partial.insertions) && count(partial.deletions)
      ? { partial: { commit: partial.commit, files: partial.files, insertions: partial.insertions, deletions: partial.deletions } } : {}),
    id: j.id,
    sessionId: j.sessionId,
    state: j.state,
    createdAt: j.createdAt,
    updatedAt: j.updatedAt,
    repoRoot: j.repoRoot,
    project: identities.get(jobProject(j).key)!,
    repoName: path.basename(j.repoRoot),
    worktree: j.worktree,
    branch: j.branch,
    baseBranch: j.baseBranch,
    spec: path.basename(j.specOrig),
    title: specTitle(cfg, j),
    model: j.model,
    ...(requestedModel ? { requestedModel } : {}),
    // Règles d'état calculées par le registre : la page les affiche sans les redéfinir.
    facts: jobFacts(j),
    effort: j.effort,
    tier: j.tier,
    claudePid: j.claudePid ?? null,
    claudeSession: claudeSession(cfg, j, sessions),
    timeoutMin: j.timeoutMin,
    fixCount: j.fixCount,
    runs: j.runs,
    usage: j.usage,
    lastEvent: j.lastEvent,
    error: j.error,
    resetAtLocal: j.resetAtLocal,
    warning: j.warning,
    ...(typeof j.closeReason === "string" ? { closeReason: j.closeReason.slice(0, 300) } : {}),
    ...(typeof j.prUrl === "string" && /^https?:\/\//i.test(j.prUrl) ? { prUrl: j.prUrl.slice(0, 500) } : {}),
    workerAlive: isAlive(j.workerPid),
    resultStatus: typeof res?.status === "string" ? res.status : undefined,
    summary: typeof res?.summary === "string" ? res.summary : undefined,
  };
}

/** Fin d'un contenu ; quand le début est coupé, la première ligne partielle est retirée. */
function tailText(buf: Buffer, cut: boolean): string {
  const s = buf.toString("utf8");
  return cut ? s.slice(s.indexOf("\n") + 1) : s;
}

function tail(file: string, maxBytes: number): string {
  try {
    const st = fs.statSync(file);
    const start = Math.max(0, st.size - maxBytes);
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(st.size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      return tailText(buf, start > 0);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
}

const archiveTails = new Map<string, { version: string; text: string }>();
function recentEvents(dir: string, max = 40): string[] {
  const out: string[] = [];
  const file = path.join(dir, "events.jsonl"), maxBytes = 32 * 1024;
  let text = tail(file, maxBytes);
  if (!fs.existsSync(file)) {
    // Une archive ne change plus : sa fin est décompressée une seule fois.
    try {
      const archive = `${file}.gz`, st = fs.statSync(archive), version = `${st.mtimeMs}:${st.size}`;
      const cached = archiveTails.get(archive);
      if (cached?.version === version) text = cached.text;
      else {
        const data = gunzipSync(fs.readFileSync(archive));
        text = tailText(data.subarray(Math.max(0, data.length - maxBytes)), data.length > maxBytes);
        archiveTails.set(archive, { version, text });
      }
    } catch { /* archive absente ou incomplète */ }
  }
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const d = describeEvent(JSON.parse(line));
      if (d) out.push(d);
    } catch {
      /* ligne partielle */
    }
  }
  return out.slice(-max);
}

function readCapped(file: string, max: number): string | undefined {
  try {
    const s = fs.readFileSync(file, "utf8");
    return s.length > max ? s.slice(0, max) + "\n… [tronqué]" : s;
  } catch {
    return undefined;
  }
}

/** Fichiers modifiés par la tâche ; une tâche close sans worktree n'a plus rien à montrer. */
const changesCache = new Map<string, { at: number; key: string; value: { stat: string; untracked: string[] } }>();
function changes(cfg: Config, j: Job): { stat: string; untracked: string[] } {
  if (jobFacts(j).closed && !fs.existsSync(j.worktree)) return { stat: "", untracked: [] };
  // Le détail est relu toutes les 2,5 s : les commandes git ne tournent qu'une fois par 5 s et par tâche.
  const dir = jobDir(cfg, j.id), now = Date.now();
  const key = JSON.stringify([j.repoRoot, j.worktree, j.baseCommit, j.branch, j.state]);
  const cached = changesCache.get(dir);
  if (cached?.key === key && now >= cached.at && now - cached.at < 5000) return cached.value;
  const value = wt.jobChanges(j);
  changesCache.set(dir, { at: now, key, value });
  return value;
}

export function jobDetailView(cfg: Config, id: string, sessions: ClaudeSession[]) {
  const j = loadJob(cfg, id);
  let identities = projectIdentities(cfg, sessions);
  // Une nouvelle tâche peut apparaître pendant la durée du cache.
  if (!identities.has(jobProject(j).key)) identities = projectIdentities(cfg, sessions, listJobs(cfg));
  const dir = jobDir(cfg, id);
  const specFile = fs.existsSync(path.join(j.worktree, j.specRel)) ? path.join(j.worktree, j.specRel) : j.specOrig;
  return {
    ...jobView(cfg, j, sessions, identities),
    result: j.result ?? null,
    rawFinal: j.result ? undefined : j.rawFinal?.slice(0, 4000),
    specText: readCapped(specFile, 20_000),
    events: recentEvents(dir),
    stderrTail: tail(path.join(dir, "stderr.log"), 3000),
    ...changes(cfg, j),
  };
}

/** Projection commune aux listes et au détail, sans routage ni authentification. */
export function jobsView(cfg: Config, sessions: ClaudeSession[]) {
  const listed = listJobs(cfg);
  // Les tâches supprimées par la rétention quittent aussi les caches de vue.
  const live = new Set(listed.map((j) => jobDir(cfg, j.id)));
  for (const cache of [metadataCache, changesCache]) for (const dir of cache.keys()) if (!live.has(dir)) cache.delete(dir);
  for (const archive of archiveTails.keys()) if (!live.has(path.dirname(archive))) archiveTails.delete(archive);
  const identities = projectIdentities(cfg, sessions, listed);
  return listed.map((job) => jobView(cfg, job, sessions, identities));
}

/** Sessions Claude enrichies avec la même identité projet que les tâches. */
export function sessionsView(cfg: Config, sessions: ClaudeSession[], now = Date.now()) {
  const listed = listJobs(cfg);
  const identities = projectIdentities(cfg, sessions, listed);
  const jobs = listed.map((job) => ({ job, session: claudeSession(cfg, job, sessions) }));
  return shownSessions(sessions, jobs).map((session) => {
    const attached = jobs.filter((entry) => entry.session?.id === session.sessionId);
    const project = sessionProject(session.cwd, attached.map((entry) => jobProject(entry.job)));
    return {
      ...session,
      project: identities.get(project.key)!,
      jobCount: attached.length,
      activeJobCount: attached.filter((entry) => ACTIVE.includes(entry.job.state)).length,
      awaitsUser: session.status === "waiting" || !!session.pendingAsk,
      active: ["busy", "waiting"].includes(session.status)
        || session.status === "idle" && now - Date.parse(session.lastActivityAt ?? "") < 12 * 3600_000,
    };
  });
}
