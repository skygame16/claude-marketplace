// Compactage des réponses renvoyées à Claude : le but est d'économiser ses tokens.
import fs from "node:fs";
import path from "node:path";
import { formatLocalTime, type CodexEvent, type Usage } from "./codex-runner.ts";
import { jobFacts, type Job } from "./job-store.ts";
import * as wt from "./worktree.ts";

/** Estimation prudente : ~3,5 caractères par token (code et français). */
export function estimateTokens(s: string): number {
  return Math.ceil(s.length / 3.5);
}

/** Tronque un texte pour respecter un budget de tokens. */
export function enforceBudget(s: string, budgetTokens: number): string {
  if (estimateTokens(s) <= budgetTokens) return s;
  const note = "\n… [tronqué pour respecter le budget de tokens ; utilisez mode=diff avec files=[…] pour cibler]";
  const maxChars = Math.floor(budgetTokens * 3.5) - note.length;
  return s.slice(0, Math.max(0, maxChars)) + note;
}

function one(s: string, n: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
}

/** Commande sans le préfixe shell ajouté par Codex (pwsh -Command "…", bash -lc '…'). */
function stripShell(cmd: string): string {
  const m = /^(?:"[^"]*(?:pwsh|powershell|bash|sh|zsh|cmd)(?:\.exe)?"|\S*(?:pwsh|powershell|bash|sh|zsh|cmd)(?:\.exe)?)\s+(?:-NoProfile\s+)?(?:-Command|-lc|-c|\/c)\s+(.*)$/i.exec(cmd);
  if (!m) return cmd;
  let inner = m[1].trim();
  if ((inner.startsWith('"') && inner.endsWith('"')) || (inner.startsWith("'") && inner.endsWith("'"))) inner = inner.slice(1, -1);
  return inner;
}

/** Résumé d'un événement item.* en une ligne (pour codex_status). */
export function describeEvent(ev: CodexEvent): string | undefined {
  const item = ev.item as Record<string, unknown> | undefined;
  if (!ev.type.startsWith("item.") || !item) {
    if (ev.type === "turn.completed") return "tour terminé";
    if (ev.type === "turn.failed" || ev.type === "error") return "erreur Codex";
    return undefined;
  }
  const verb = ev.type === "item.started" ? "▶" : "✓";
  switch (item.type) {
    case "command_execution": {
      const code = item.exit_code;
      return `${verb} cmd: ${one(stripShell(String(item.command ?? "")), 90)}${code !== null && code !== undefined ? ` (exit ${code})` : ""}`;
    }
    case "file_change": {
      const ch = (item.changes as { path: string; kind: string }[] | undefined) ?? [];
      return `${verb} fichiers: ${one(ch.map((c) => `${c.kind} ${path.basename(c.path)}`).join(", "), 90)}`;
    }
    case "agent_message":
      return `${verb} message: ${one(String(item.text ?? ""), 90)}`;
    case "reasoning":
      return `${verb} réflexion`;
    case "todo_list":
      return `${verb} plan mis à jour`;
    default:
      return `${verb} ${String(item.type)}`;
  }
}

export function fmtTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k` : String(n);
}

export function fmtUsage(u: Usage): string {
  return `entrée ${fmtTokens(u.input_tokens)} (dont cache ${fmtTokens(u.cached_input_tokens)}), sortie ${fmtTokens(u.output_tokens)}`;
}

function duration(job: Job): string {
  const f = jobFacts(job);
  const start = Date.parse(f.startedAt);
  const end = f.endedAt ? Date.parse(f.endedAt) : Date.now();
  const s = Math.max(0, Math.round((end - start) / 1000));
  return s >= 60 ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s` : `${s}s`;
}

export function statusLine(job: Job): string {
  const parts = [`${job.id}`, job.state, job.model, job.effort, job.tier ?? "personnalisé", duration(job)];
  if (job.fixCount) parts.push(`fix ${job.fixCount}`);
  let s = parts.join(" · ");
  if (job.lastEvent && (job.state === "running" || job.state === "queued")) s += ` — ${job.lastEvent}`;
  if (job.error) s += ` — ${one(job.error, 200)}`;
  if (job.state === "quota" && job.resetAtLocal) s += ` — reset : ${job.resetAtLocal}`;
  return s;
}

interface CmdRun {
  command?: string;
  exit_code?: number;
  output_excerpt?: string;
}

function usageText(job: Job): string {
  return job.usageIncomplete
    ? `Tokens Codex : non mesurés (tour interrompu)${job.usage.input_tokens || job.usage.output_tokens ? ` ; usage mesuré des tours terminés : ${fmtUsage(job.usage)}` : ""}`
    : `Tokens Codex : ${fmtUsage(job.usage)}`;
}

function interruptedSummary(job: Job, maxLines: number): string {
  const at = formatLocalTime(Date.parse(job.runs.at(-1)?.endedAt ?? job.updatedAt));
  const reason = ({ quota: "quota ChatGPT épuisé", timeout: "délai maximal atteint", failed: "échec de Codex", cancelled: "annulation" } as Record<string, string>)[job.state];
  const reset = job.resetAt !== undefined ? formatLocalTime(job.resetAt) : job.resetAtLocal;
  const lines = [`Arrêt : ${reason} à ${at}${job.state === "quota" ? ` · ${reset ? `reprise possible après ${reset}` : "heure de reset inconnue"}` : ""}`];
  let partial = job.partial;
  try {
    const head = job.headCommit ?? wt.git(job.repoRoot, ["rev-parse", "--verify", job.branch]);
    if (!partial && head !== job.baseCommit) partial = wt.partialWork(job.repoRoot, job.baseCommit, head);
  } catch { /* statistiques enregistrées conservées si le dépôt est absent */ }
  if (partial) {
    lines.push(`Travail partiel commité : ${partial.commit.slice(0, 8)} sur ${job.branch} — ${partial.files} fichiers, +${partial.insertions}/−${partial.deletions}`);
  } else {
    lines.push(`Travail partiel : aucun commit de travail enregistré sur ${job.branch} ; worktree ${job.worktree}.`);
  }
  lines.push("Dernières notes de Codex :");
  const notes = (job.progressNotes ?? []).slice(-3);
  lines.push(...(notes.length ? notes.map((note) => one(note, 300)) : ["Aucune note de progression enregistrée."]));
  lines.push(job.state === "failed"
    ? `Pour reprendre : codex_fix job_id=${job.id} failure_report_path=<rapport d'échec>. Ne pas fusionner en l'état : travail inachevé.`
    : `Pour reprendre${job.state === "quota" ? " après le reset" : ""} : codex_fix job_id=${job.id} (sans rapport : Codex reprend là où il s'est arrêté). Ne pas fusionner en l'état : travail inachevé.`);
  lines.push(usageText(job));
  if (job.error) lines.push(`Erreur : ${one(job.error, 300)}`);
  return enforceBudget(lines.slice(0, maxLines).join("\n"), 1500);
}

/** Mode summary : ≤ maxLines lignes. */
export function summaryText(job: Job, maxLines: number, maxFix: number): string {
  if (["quota", "timeout", "failed", "cancelled"].includes(job.state)) return interruptedSummary(job, maxLines);
  const head: string[] = [];
  head.push(`job ${job.id} · ${job.state} · ${job.model} · ${job.effort} · ${job.tier ?? "personnalisé"} · ${duration(job)} · fix ${job.fixCount}/${maxFix}`);
  head.push(`worktree ${job.worktree} (branche ${job.branch})`);
  if (job.error) head.push(`ERREUR : ${one(job.error, 300)}`);
  if (job.state === "quota") head.push(`Quota épuisé. Reset : ${job.resetAtLocal ?? "inconnu"}. Claude reprend la main ; pas de nouvel appel Codex avant le reset.`);
  if (job.warning) head.push(one(job.warning, 200));

  const r = job.result;
  const body: string[] = [];
  if (r) {
    body.push(`Codex : ${String(r.status ?? "?")} — ${one(String(r.summary ?? ""), 300)}`);
    const cmds = (Array.isArray(r.commands_run) ? r.commands_run : []) as CmdRun[];
    if (cmds.length) {
      body.push(`Commandes rapportées (indicatif) : ${one(cmds.map((c) => `${one(String(c.command ?? ""), 40)} → ${c.exit_code}`).join(" ; "), 300)}`);
      for (const c of cmds.filter((c) => c.exit_code !== 0).slice(0, 2)) {
        body.push(`  échec ${one(String(c.command ?? ""), 50)} : ${one(String(c.output_excerpt ?? ""), 160)}`);
      }
    }
    const qs = (Array.isArray(r.open_questions) ? r.open_questions : []) as string[];
    if (qs.length) body.push(`Questions : ${one(qs.join(" | "), 300)}`);
  } else if (job.rawFinal) {
    body.push(`Message final (non structuré) : ${one(job.rawFinal, 400)}`);
  }

  let stat: string[] = [];
  let statError: string | undefined;
  try {
    stat = wt.diffStat(job.worktree, job.baseCommit, job).split("\n").filter(Boolean);
  } catch (e) {
    statError = `Diff indisponible : ${one((e as Error).message, 200)}`;
  }
  const tail = [usageText(job)];

  const room = maxLines - head.length - body.length - tail.length - 1;
  const statLines: string[] = [];
  if (stat.length) {
    statLines.push("git diff --stat :");
    const total = stat[stat.length - 1];
    const files = stat.slice(0, -1);
    const keep = Math.max(0, room - 2);
    for (const f of files.slice(0, keep)) statLines.push(` ${f.trim()}`);
    if (files.length > keep) statLines.push(` … ${files.length - keep} autre(s) fichier(s)`);
    statLines.push(` ${total.trim()}`);
  } else {
    if (statError) statLines.push(statError);
    else {
      let hasCommits = false;
      try { hasCommits = wt.git(job.repoRoot, ["rev-parse", "--verify", job.branch]) !== job.baseCommit; } catch { /* branche supprimée */ }
      statLines.push(hasCommits ? "La branche contient des commits ; aucune différence nette avec la base." : "Aucun changement commité dans le worktree.");
    }
  }
  return [...head, ...body, ...statLines, ...tail].slice(0, maxLines).join("\n");
}

export function diffText(job: Job, files: string[]): string {
  const d = wt.diffFiles(job.worktree, job.baseCommit, files, job);
  return d || "Aucune différence pour ces fichiers.";
}

export function fullText(dir: string, maxChars = 200_000): string {
  const parts: string[] = [];
  for (const f of ["events.jsonl", "stderr.log", "last_message.json"]) {
    const p = path.join(dir, f);
    if (fs.existsSync(p)) {
      let c = fs.readFileSync(p, "utf8");
      if (c.length > maxChars) c = "…" + c.slice(-maxChars);
      parts.push(`===== ${f} =====\n${c}`);
    }
  }
  return parts.join("\n");
}
