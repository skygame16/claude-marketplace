// Installation de la status line codex-orch dans les réglages utilisateur de Claude Code.
// Elle alimente les quotas Claude du tableau de bord (rate_limits.five_hour / seven_day).
// N'est appelée qu'avec l'accord explicite de l'utilisateur (outil codex_install_statusline).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Config } from "./config.ts";
import { writeJsonAtomic } from "./atomic-file.ts";

export function claudeSettingsPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.CODEX_ORCH_CLAUDE_SETTINGS || path.join(os.homedir(), ".claude", "settings.json");
}

function chainFile(cfg: Config): string {
  return path.join(cfg.home, "statusline-chain.json");
}

function runtimeScript(cfg: Config): string {
  return path.join(cfg.home, "runtime", "statusline.js");
}

function isOurs(cfg: Config, command: unknown): boolean {
  return typeof command === "string" && command.toLowerCase().includes(runtimeScript(cfg).toLowerCase());
}

function readSettings(file: string): Record<string, unknown> {
  if (!fs.existsSync(file)) return {};
  const text = fs.readFileSync(file, "utf8");
  if (!text.trim()) return {};
  try {
    const v = JSON.parse(text);
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("objet attendu");
    return v as Record<string, unknown>;
  } catch (e) {
    // Ne jamais écraser un fichier de réglages qu'on ne sait pas relire.
    throw new Error(`${file} illisible (${(e as Error).message}) : rien n'a été modifié.`);
  }
}

function writeSettings(file: string, data: Record<string, unknown>): void {
  writeJsonAtomic(file, data, { pretty: true });
}

export function installStatusline(cfg: Config, env: NodeJS.ProcessEnv = process.env): string {
  const file = claudeSettingsPath(env);
  const script = runtimeScript(cfg);
  if (!fs.existsSync(script)) {
    throw new Error(`Copie stable introuvable (${script}). Rechargez les plugins pour que le serveur codex-orch la crée, puis réessayez.`);
  }
  const settings = readSettings(file);
  const current = settings.statusLine as { type?: string; command?: unknown } | undefined;
  if (current && isOurs(cfg, current.command)) return "La status line codex-orch est déjà installée : rien à faire.";

  const backup = `${file}.codex-orch.bak`;
  if (fs.existsSync(file) && !fs.existsSync(backup)) fs.copyFileSync(file, backup);

  let chained = "";
  if (current && typeof current.command === "string" && current.command.trim()) {
    fs.mkdirSync(cfg.home, { recursive: true });
    fs.writeFileSync(chainFile(cfg), JSON.stringify({ command: current.command }, null, 2));
    chained = " L'ancienne status line est conservée et s'affiche avant les quotas.";
  }
  settings.statusLine = { type: "command", command: `"${process.execPath}" "${script}"`, refreshInterval: 60 };
  writeSettings(file, settings);
  return `Status line codex-orch installée dans ${file} (sauvegarde : ${path.basename(backup)}).${chained} Les quotas Claude apparaîtront dans le tableau de bord après la prochaine réponse de Claude dans une session.`;
}

export function uninstallStatusline(cfg: Config, env: NodeJS.ProcessEnv = process.env): string {
  const file = claudeSettingsPath(env);
  const settings = readSettings(file);
  const current = settings.statusLine as { command?: unknown } | undefined;
  if (!current || !isOurs(cfg, current.command)) return "La status line codex-orch n'est pas installée : rien à faire.";
  let previous: string | undefined;
  try {
    previous = JSON.parse(fs.readFileSync(chainFile(cfg), "utf8")).command;
  } catch {
    /* pas d'ancienne status line */
  }
  if (previous) settings.statusLine = { type: "command", command: previous };
  else delete settings.statusLine;
  writeSettings(file, settings);
  fs.rmSync(chainFile(cfg), { force: true });
  return previous ? "Status line codex-orch retirée ; l'ancienne status line est rétablie." : "Status line codex-orch retirée.";
}
