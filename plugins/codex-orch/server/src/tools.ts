// Logique des outils MCP, indépendante du transport (testable).
// Toute réponse hors mode `full` passe par enforceBudget.
import { validateEffort, type Config, type Tier } from "./config.ts";
import { checkAll, installRules } from "./check.ts";
import * as jobs from "./jobs.ts";
import { ensureDashboard, openBrowser } from "./dashboard-launch.ts";
import { serviceTask, syncRuntime } from "./runtime.ts";
import { sessionForPid } from "./sessions.ts";
import { writeJsonAtomic } from "./atomic-file.ts";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Commande d'attente en arrière-plan (script à côté du serveur : dist/wait.js, ou src/wait-main.ts en développement). */
export function waitCommand(ids: string[]): string {
  const self = fileURLToPath(import.meta.url);
  const script = path.join(path.dirname(self), path.extname(self) === ".ts" ? "wait-main.ts" : "wait.js");
  return `node "${script.split(path.sep).join("/")}" ${ids.join(" ")}`.trim();
}
import { enforceBudget, statusLine, summaryText, diffText, fullText } from "./summarize.ts";
import { installStatusline, uninstallStatusline } from "./statusline-install.ts";

export type ResultMode = "summary" | "diff" | "full";

function budget(cfg: Config, s: string): string {
  return enforceBudget(s, cfg.toolBudgetTokens);
}

export async function toolCheck(cfg: Config, a: { probe?: boolean }): Promise<string> {
  const r = await checkAll(cfg, a.probe ?? false);
  return budget(cfg, r.text);
}

export async function toolInstallRules(cfg: Config, a: { user_confirmed: boolean }): Promise<string> {
  if (!a.user_confirmed) {
    return "Refusé : demandez d'abord l'accord explicite de l'utilisateur (les règles s'appliquent aussi à son usage normal de Codex), puis rappelez avec user_confirmed=true.";
  }
  return budget(cfg, await installRules(cfg));
}

export function toolImplement(
  cfg: Config,
  a: { spec_path: string; workdir: string; files_hint?: string[]; model?: string; effort?: string; tier?: Tier; timeout?: number },
): string {
  const effort = a.effort ? validateEffort(a.effort) : undefined;
  const job = jobs.startImplement(cfg, { ...a, effort });
  // Fichier séparé : le worker est seul propriétaire des mises à jour de job.json.
  void sessionForPid(cfg.home, process.ppid).then(async (session) => {
    // Jamais de dossier recréé si la tâche a disparu entre-temps.
    const dir = jobs.jobDir(cfg, job.id);
    if (session && fs.existsSync(path.join(dir, "job.json"))) writeJsonAtomic(path.join(dir, "session.json"), { id: session.sessionId, name: session.name, pid: process.ppid });
  }).catch(() => {});
  const lines = [
    `job_id: ${job.id}`,
    `Lancé en arrière-plan : palier ${job.tier ?? "personnalisé"} (${job.model}, effort ${job.effort}${!effort && job.tier && job.effort !== cfg.tiers[job.tier].effort ? ", abaissé car quota ChatGPT entamé" : ""}), timeout ${job.timeoutMin} min.`,
    `worktree: ${job.worktree}`,
    `branche: ${job.branch} (depuis ${job.baseBranch} @ ${job.baseCommit.slice(0, 8)})`,
  ];
  if (job.warning) lines.push(job.warning);
  lines.push(waitCommand([job.id]));
  return budget(cfg, lines.join("\n"));
}

export function toolStatus(cfg: Config, a: { job_id?: string }): string {
  if (a.job_id) return budget(cfg, statusLine(jobs.loadJob(cfg, a.job_id)));
  const list = jobs.listJobs(cfg).filter((j) => j.state !== "merged" && j.state !== "discarded").slice(0, 15);
  if (!list.length) return "Aucun job en cours ou en attente de décision.";
  return budget(cfg, list.map(statusLine).join("\n"));
}

export function toolResult(cfg: Config, a: { job_id: string; mode?: ResultMode; files?: string[] }): string {
  const job = jobs.loadJob(cfg, a.job_id);
  const mode = a.mode ?? "summary";
  if (mode === "full") return fullText(jobs.jobDir(cfg, job.id));
  if (mode === "diff") return budget(cfg, diffText(job, a.files ?? []));
  return budget(cfg, summaryText(job, cfg.maxSummaryLines, cfg.maxFix));
}

export function toolFix(cfg: Config, a: { job_id: string; failure_report_path?: string; tier?: Tier }): string {
  const previous = jobs.loadJob(cfg, a.job_id);
  const job = jobs.startFix(cfg, a.job_id, a.failure_report_path, { tier: a.tier });
  const transition = previous.tier && job.tier && previous.tier !== job.tier
    ? `, ${previous.tier} → ${job.tier}` : "";
  const session = job.sessionId ? `reprise de la session ${job.sessionId}`
    : "nouvel exec : aucune session compatible à reprendre";
  return budget(
    cfg,
    `job_id: ${job.id} relancé : palier ${job.tier ?? "personnalisé"} (${job.model}, effort ${job.effort})${transition}, timeout ${job.timeoutMin} min (${a.failure_report_path === undefined ? "reprise après interruption, sans itération de correction" : `itération ${job.fixCount}/${cfg.maxFix}`}, ${session}).\nworktree: ${job.worktree}\nbranche: ${job.branch}\n${waitCommand([job.id])}`,
  );
}

export function toolCancel(cfg: Config, a: { job_id: string }): string {
  const job = jobs.cancelJob(cfg, a.job_id);
  return budget(cfg, jobs.ACTIVE.includes(job.state) ? `Annulation demandée pour ${job.id} (SIGINT puis SIGKILL après 10 s).` : statusLine(job));
}

export function toolMerge(cfg: Config, a: { job_id: string }): string {
  const r = jobs.mergeJob(cfg, a.job_id);
  return budget(cfg, r.ok ? r.message : `Fusion refusée : ${r.message}`);
}

export async function toolDiscard(cfg: Config, a: { job_id: string; reason?: string; integrated?: boolean; pr_url?: string }): Promise<string> {
  const job = await jobs.discardJob(cfg, a.job_id, a.reason, { integrated: a.integrated, prUrl: a.pr_url });
  return budget(cfg, `Job ${job.id} ${job.state === "merged" ? "marqué fusionné" : "abandonné"} (${job.closeReason}${job.prUrl ? `, ${job.prUrl}` : ""}) : worktree et branche ${job.branch} supprimés.`);
}

export async function toolDashboard(cfg: Config, a: { open?: boolean }): Promise<string> {
  const { info, reused } = await ensureDashboard(cfg);
  if (a.open ?? true) openBrowser(info.url);
  return budget(
    cfg,
    `Tableau de bord ${reused ? "déjà lancé" : "lancé"} : ${info.url}\n${info.service ? "Service permanent" : "Arrêt après 30 min d'inactivité"} ; écoute sur 127.0.0.1.`,
  );
}

export interface DashboardServiceArgs {
  action: "install" | "uninstall" | "status";
  user_confirmed?: boolean;
  port?: number;
  hosts?: string[];
  access_team?: string;
  access_aud?: string;
  access_emails?: string[];
}

export async function toolDashboardService(cfg: Config, a: DashboardServiceArgs): Promise<string> {
  if (a.action !== "status" && a.user_confirmed !== true) return budget(cfg, "Refusé : demandez d'abord l'accord explicite de l'utilisateur pour modifier le service Windows, puis rappelez avec user_confirmed=true.");
  if (process.platform !== "win32") return budget(cfg, "Service du tableau de bord : non pris en charge sur cet OS (Windows uniquement).");
  if (a.action === "install") {
    const file = path.join(cfg.home, "dashboard-config.json");
    let config: Record<string, unknown> = {};
    try { config = JSON.parse(fs.readFileSync(file, "utf8")); } catch { /* premier lancement */ }
    for (const [key, value] of Object.entries({ port: a.port, hosts: a.hosts, accessTeam: a.access_team, accessAud: a.access_aud, accessEmails: a.access_emails })) {
      if (value !== undefined) config[key] = value;
    }
    writeJsonAtomic(file, config, { pretty: true });
    await syncRuntime(cfg);
  }
  try { return budget(cfg, JSON.stringify(await serviceTask(a.action, cfg))); }
  catch (error) { return budget(cfg, `Erreur : ${(error as Error).message}`); }
}

export async function toolWait(cfg: Config, a: { job_ids?: string[]; timeout_sec?: number; all?: boolean }): Promise<string> {
  const timeoutSec = Math.min(Math.max(a.timeout_sec ?? 540, 5), 1800);
  const r = await jobs.waitJobs(cfg, a.job_ids, { timeoutMs: timeoutSec * 1000, mode: a.all ? "all" : "any" });
  if (!r.finished.length && !r.pending.length) return "Aucun job actif à attendre.";
  const lines = [
    ...r.finished.map((j) => `terminé : ${statusLine(j)}`),
    ...r.pending.map((j) => `encore actif : ${statusLine(j)}`),
  ];
  if (r.timedOut) lines.push(`Toujours en cours après ${timeoutSec} s.\n${waitCommand(r.pending.map((j) => j.id))}`);
  else lines.push("Suite : codex_result(job_id).");
  return budget(cfg, lines.join("\n"));
}

export function toolInstallStatusline(cfg: Config, a: { user_confirmed: boolean; remove?: boolean }): string {
  if (!a.user_confirmed) {
    return "Refusé : demandez d'abord l'accord explicite de l'utilisateur (cela modifie ~/.claude/settings.json, clé statusLine), puis rappelez avec user_confirmed=true.";
  }
  return budget(cfg, a.remove ? uninstallStatusline(cfg) : installStatusline(cfg));
}
