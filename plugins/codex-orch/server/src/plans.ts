import fs from "node:fs";
import path from "node:path";
import type { Config } from "./config.ts";
import { jobsView, sessionsView } from "./job-view.ts";
import { ACTIVE } from "./jobs.ts";
import type { IdentifiedProject } from "./projects.ts";
import type { ClaudeSession } from "./sessions.ts";

const marks = { " ": "todo", "~": "doing", x: "done", "-": "dropped" } as const;
type Mark = typeof marks[keyof typeof marks];
type Status = Mark | "blocked";

interface Task {
  id: string;
  title: string;
  status: Mark;
  size?: string;
  deps: string[];
  note?: string;
  line: number;
}

interface Checkpoint { title: string; items: { text: string; status: Mark }[] }
interface Phase { title: string; tasks: Task[]; checkpoints: Checkpoint[] }
interface ProjectPlan { title?: string; createdAt?: string; updatedAt: string; phases: Phase[] }

function parseTask(text: string, status: Mark, line: number): Task {
  const heading = /^\*\*([A-Za-z]+\d+[a-z]?)\s*[—–:-]\s*(.+?)\*\*(.*)$/.exec(text);
  const [lead, ...segments] = (heading?.[3] ?? text).split(" · ");
  const task: Task = { id: heading?.[1] ?? `L${line}`, title: (heading?.[2] ?? lead).trim(), status, deps: [], line };
  const note = heading && lead.trim().replace(/^—\s*/, "");
  if (note) task.note = note;
  for (const segment of segments) {
    const field = segment.trim();
    const size = /^(XS|XL|S|M|L)\b/.exec(field);
    if (size) task.size ??= size[1];
    const dependency = /^dépend\s+de\b\s*:?\s*(.*)$/i.exec(field);
    if (dependency) task.deps.push(...(dependency[1].match(/\b[A-Z]+\d+[a-z]?\b/g) ?? []));
  }
  return task;
}

function parsePlan(source: string, updatedAt: string): ProjectPlan {
  const plan: ProjectPlan = { updatedAt, phases: [] };
  let phase: Phase | undefined;
  let implicit: Phase | undefined;
  let checkpoint: Checkpoint | undefined;
  const newPhase = (title: string) => {
    const next: Phase = { title, tasks: [], checkpoints: [] };
    plan.phases.push(next);
    return next;
  };

  const lines = source.replace(/^\uFEFF/, "").split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    const heading = /^(#{1,3})[ \t]+(.+)$/.exec(line);
    if (heading) {
      const title = heading[2].trim().replace(/[ \t]+#+$/, "");
      if (heading[1] === "#") plan.title ??= title;
      if (heading[1] === "##") {
        phase = newPhase(title);
        checkpoint = undefined;
      }
      if (heading[1] === "###") {
        checkpoint = undefined;
        if (/point\s+de\s+controle/i.test(title.normalize("NFD").replace(/\p{M}/gu, ""))) {
          phase ??= implicit = newPhase("Plan");
          checkpoint = { title, items: [] };
          phase.checkpoints.push(checkpoint);
        }
      }
      continue;
    }
    const item = /^[-*][ \t]+\[([xX~ -])\](?:[ \t]+(.*))?$/.exec(line);
    if (!item) continue;
    const status = marks[item[1].toLowerCase() as keyof typeof marks];
    const text = (item[2] ?? "").trim();
    phase ??= implicit = newPhase("Plan");
    if (checkpoint) checkpoint.items.push({ text, status });
    else phase.tasks.push(parseTask(text, status, index + 1));
  }
  if (implicit && plan.title) implicit.title = plan.title;
  return plan;
}

const MAX_PLAN_BYTES = 256 * 1024;
const MAX_CACHED_PLANS = 200;
const cache = new Map<string, { mtimeMs: number; size: number; plan: ProjectPlan }>();

/** Un fichier vide est un plan valide sans phase. */
export function readProjectPlan(root: string): ProjectPlan | null {
  const base = path.resolve(root);
  const tasks = path.join(base, "tasks");
  const file = path.resolve(tasks, "todo.md");
  const relative = path.relative(base, file);
  if (!relative || path.isAbsolute(relative) || relative.split(path.sep).includes("..")) return null;

  try {
    // lstat ne suit ni un lien vers le dossier tasks ni un lien vers le fichier.
    if (!fs.lstatSync(tasks).isDirectory()) return null;
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > MAX_PLAN_BYTES) return null;
    const cached = cache.get(file);
    if (cached?.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.plan;

    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    let source: string;
    try {
      const opened = fs.fstatSync(fd);
      if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size || opened.mtimeMs !== stat.mtimeMs) return null;
      const buffer = Buffer.allocUnsafe(stat.size + 1);
      let length = 0;
      while (length < buffer.length) {
        const count = fs.readSync(fd, buffer, length, buffer.length - length, null);
        if (count === 0) break;
        length += count;
      }
      if (length !== stat.size) return null;
      source = buffer.toString("utf8", 0, length);
    } finally {
      fs.closeSync(fd);
    }
    const plan = parsePlan(source, stat.mtime.toISOString());
    // Création du fichier (birthtime absent sur certains systèmes : mtime).
    plan.createdAt = new Date(Math.min(stat.birthtimeMs || stat.mtimeMs, stat.mtimeMs)).toISOString();
    if (!cache.has(file) && cache.size >= MAX_CACHED_PLANS) cache.delete(cache.keys().next().value!);
    cache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, plan });
    return plan;
  } catch {
    return null;
  }
}

type PlanJob = Pick<ReturnType<typeof jobsView>[number], "id" | "state" | "title" | "spec" | "project" | "createdAt">;

function knownProjects(cfg: Config, sessions: ClaudeSession[]) {
  const jobs = jobsView(cfg, sessions);
  const projects = new Map<string, IdentifiedProject>();
  for (const { project } of [...jobs, ...sessionsView(cfg, sessions)]) projects.set(project.key, project);
  return { jobs, projects };
}

function publicProject({ key, name, hue, mascot, kind }: IdentifiedProject) {
  return { key, name, hue, mascot, kind };
}

function planWithJobs(project: IdentifiedProject, jobs: PlanJob[]) {
  const plan = readProjectPlan(project.root);
  if (!plan) return null;
  const projectJobs = jobs.filter((job) => job.project.key === project.key);
  const marksById = new Map(plan.phases.flatMap((phase) => phase.tasks.map((task) => [task.id.toLowerCase(), task.status] as const)));
  return {
    ...plan,
    phases: plan.phases.map((phase) => ({
      ...phase,
      tasks: phase.tasks.map((task) => {
        // Les identifiants sont limités aux lettres et chiffres par l'analyseur.
        const pattern = new RegExp(`(^|[^A-Za-z0-9])${task.id}(?![A-Za-z0-9])`, "i");
        // Les identifiants Tn repartent de zéro d'un plan à l'autre : pour une tâche encore à faire,
        // un job clos créé avant ce fichier appartient à un ancien plan.
        const current = (job: PlanJob) => task.status !== "todo" || ACTIVE.includes(job.state) || !plan.createdAt || Date.parse(job.createdAt) >= Date.parse(plan.createdAt);
        const linked = /^L\d+$/.test(task.id) ? [] : projectJobs.filter((job) => (pattern.test(job.title ?? "") || pattern.test(job.spec)) && current(job));
        const mark = task.status;
        let status: Status = mark;
        let blockedBy: string[] = [];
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
      }),
    })),
  };
}

export function plansView(cfg: Config, sessions: ClaudeSession[]) {
  const { jobs, projects } = knownProjects(cfg, sessions);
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

export function planDetailView(cfg: Config, sessions: ClaudeSession[], key: string) {
  const { jobs, projects } = knownProjects(cfg, sessions);
  const project = projects.get(key);
  if (!project) return null;
  return { project: publicProject(project), plan: planWithJobs(project, jobs) };
}
