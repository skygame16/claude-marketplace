// Vérifications d'environnement (codex_check, hook SessionStart, setup).
// Ne lit JAMAIS ~/.codex/auth.json : l'état du login vient de `codex login status`.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cleanEnv, TIERS, type Config } from "./config.ts";
import { resolveCodex, killTree, isQuotaError, isModelUnavailable, parseResetsIn, formatLocalTime, CODEX_MISSING, type CodexCommand } from "./codex-runner.ts";

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  error?: string;
}

export function execCodex(codex: CodexCommand, args: string[], opts: { timeoutMs: number; input?: string; cwd?: string }): Promise<ExecResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const child = spawn(codex.command, [...codex.prefixArgs, ...args], {
      cwd: opts.cwd ?? os.tmpdir(),
      env: cleanEnv(),
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const t = setTimeout(() => {
      timedOut = true;
      if (child.pid) killTree(child.pid, true);
    }, opts.timeoutMs);
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.stdin.on("error", () => {});
    child.stdin.end(opts.input ?? "");
    child.on("error", (e) => {
      clearTimeout(t);
      resolve({ code: null, stdout, stderr, timedOut, error: e.message });
    });
    child.on("close", (code) => {
      clearTimeout(t);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

export function codexHomeDir(): string {
  // On lit CODEX_HOME s'il est défini par l'utilisateur, mais on ne le modifie jamais.
  return process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
}

export function rulesTarget(): string {
  return path.join(process.env.CODEX_ORCH_RULES_DIR || path.join(codexHomeDir(), "rules"), "codex-orch.rules");
}

export function pluginRulesFile(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const p of [path.join(here, "..", "..", "rules", "codex-orch.rules"), path.join(here, "..", "rules", "codex-orch.rules")]) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error("rules/codex-orch.rules introuvable dans le plugin");
}

export interface LoginInfo {
  ok: boolean;
  text: string;
  apiKeyMode: boolean;
}

export async function loginStatus(codex: CodexCommand, timeoutMs = 4000): Promise<LoginInfo> {
  const r = await execCodex(codex, ["login", "status"], { timeoutMs });
  const text = (r.stdout + r.stderr).trim().split("\n").filter((l) => !/^\s*(WARN|INFO|\d{4}-)/.test(l))[0] ?? "";
  if (r.timedOut) return { ok: false, text: "`codex login status` ne répond pas.", apiKeyMode: false };
  const apiKeyMode = /api key/i.test(text);
  return { ok: r.code === 0 && /logged in/i.test(text), text: text || `code ${r.code}`, apiKeyMode };
}

export async function codexVersion(codex: CodexCommand, timeoutMs = 4000): Promise<string | null> {
  const r = await execCodex(codex, ["--version"], { timeoutMs });
  if (r.code !== 0 || r.error) return null;
  return r.stdout.trim() || null;
}

export interface ProbeResult {
  model: string;
  ok: boolean;
  detail: string;
}

/** Appel minimal en read-only pour vérifier qu'un modèle est accepté. Consomme un peu de quota. */
export async function probeModel(codex: CodexCommand, model: string): Promise<ProbeResult> {
  const r = await execCodex(
    codex,
    ["exec", "-m", model, "--sandbox", "read-only", "--skip-git-repo-check", "--ephemeral", "-c", 'model_reasoning_effort="low"', "-c", 'approval_policy="never"', "--json", "-"],
    { timeoutMs: 120_000, input: "Réponds uniquement : OK" },
  );
  const all = r.stdout + "\n" + r.stderr;
  if (r.timedOut) return { model, ok: false, detail: "pas de réponse en 120 s" };
  if (isQuotaError(all)) {
    const s = parseResetsIn(all);
    return { model, ok: false, detail: `quota épuisé${s !== undefined ? ` (reset ${formatLocalTime(Date.now() + s * 1000)})` : ""}` };
  }
  if (isModelUnavailable(all)) return { model, ok: false, detail: "modèle indisponible pour ce compte" };
  if (r.code === 0 && /turn\.completed/.test(r.stdout)) return { model, ok: true, detail: "accepté" };
  const err = /"message":"([^"]{0,200})/.exec(r.stdout)?.[1] ?? r.stderr.trim().split("\n").pop() ?? "";
  return { model, ok: false, detail: `échec (code ${r.code}) ${err}` };
}

export interface RulesCheck {
  installed: boolean;
  valid: boolean | null;
  detail: string;
}

/** Valide un fichier de règles avec `codex execpolicy check`. */
export async function validateRules(codex: CodexCommand, file: string): Promise<{ ok: boolean; detail: string }> {
  const bad = await execCodex(codex, ["execpolicy", "check", "-r", file, "git", "push", "origin", "main"], { timeoutMs: 10_000 });
  if (bad.code !== 0) {
    return { ok: false, detail: `règles rejetées par cette version de codex : ${(bad.stderr || bad.stdout).trim().split("\n").slice(0, 3).join(" ")}` };
  }
  let forbidden = false;
  try {
    forbidden = (JSON.parse(bad.stdout) as { decision?: string }).decision === "forbidden";
  } catch {
    /* format changé */
  }
  const good = await execCodex(codex, ["execpolicy", "check", "-r", file, "git", "status"], { timeoutMs: 10_000 });
  const goodOk = good.code === 0 && !/forbidden/.test(good.stdout);
  if (!forbidden || !goodOk) return { ok: false, detail: "format de sortie de `codex execpolicy check` inattendu : règles non vérifiables (fonction expérimentale)." };
  return { ok: true, detail: "valides (git push interdit, git status autorisé)" };
}

export async function rulesStatus(codex: CodexCommand | null): Promise<RulesCheck> {
  const target = rulesTarget();
  if (!fs.existsSync(target)) return { installed: false, valid: null, detail: `absentes (${target})` };
  if (!codex) return { installed: true, valid: null, detail: "présentes (non vérifiées : codex absent)" };
  const v = await validateRules(codex, target);
  return { installed: true, valid: v.ok, detail: v.detail };
}

/** Installe les règles (APRÈS accord explicite de l'utilisateur). Dégradation propre si rejetées. */
export async function installRules(cfg: Config): Promise<string> {
  const codex = resolveCodex(cfg.codexBin);
  if (!codex) return CODEX_MISSING;
  const src = pluginRulesFile();
  const v = await validateRules(codex, src);
  if (!v.ok) return `Règles NON installées : ${v.detail}\nLe plugin reste utilisable : sandbox workspace-write (réseau coupé, .git en lecture seule) et préambule du prompt.`;
  const target = rulesTarget();
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(src, target);
  return `Règles installées : ${target} (${v.detail}). Elles s'appliquent aussi à votre usage normal de Codex ; supprimez ce fichier pour les retirer.`;
}

export interface CheckReport {
  text: string;
  ok: boolean;
}

export async function checkAll(cfg: Config, probe: boolean): Promise<CheckReport> {
  const lines = [`Paliers : ${TIERS.map((tier) => `${tier} = ${cfg.tiers[tier].model}:${cfg.tiers[tier].effort}`).join(" · ")}`];
  let ok = true;
  const codex = resolveCodex(cfg.codexBin);
  if (process.env.OPENAI_API_KEY || process.env.CODEX_API_KEY) {
    lines.push("⚠ OPENAI_API_KEY/CODEX_API_KEY est défini dans votre environnement : codex-orch le retire du sous-processus, mais Codex lancé ailleurs facturerait l'API.");
  }
  if (!codex) return { ok: false, text: [...lines, `✗ ${CODEX_MISSING}`].join("\n") };
  const ver = await codexVersion(codex, 10_000);
  if (!ver) return { ok: false, text: [...lines, `✗ ${CODEX_MISSING}`].join("\n") };
  lines.push(`✓ ${ver}`);
  const login = await loginStatus(codex, 10_000);
  if (!login.ok) {
    ok = false;
    lines.push(`✗ Non connecté (${login.text}). Lancez \`codex login\` et choisissez « Sign in with ChatGPT ».`);
  } else if (login.apiKeyMode) {
    ok = false;
    lines.push(`✗ ${login.text} : codex-orch exige un login ChatGPT (aucune facturation API). Lancez \`codex logout\` puis \`codex login\`.`);
  } else {
    lines.push(`✓ ${login.text}`);
  }
  lines.push(`Modèle : ${cfg.model} · repli : ${cfg.fallback} · effort : ${cfg.effort} · timeout : ${cfg.timeoutOverrideMin ? `${cfg.timeoutOverrideMin} min` : TIERS.map((tier) => `${tier} ${cfg.tierTimeoutMin[tier]}`).join("/") + " min"} · fusion : ${cfg.mergeMode}`);
  if (probe && login.ok && !login.apiKeyMode) {
    const p = await probeModel(codex, cfg.model);
    lines.push(`${p.ok ? "✓" : "✗"} ${p.model} : ${p.detail}`);
    if (!p.ok && !/quota/.test(p.detail)) {
      const f = await probeModel(codex, cfg.fallback);
      lines.push(`${f.ok ? "✓" : "✗"} repli ${f.model} : ${f.detail}`);
      if (f.ok) lines.push(`→ Définissez CODEX_ORCH_MODEL=${cfg.fallback} ou un autre modèle disponible.`);
    }
    if (!p.ok) ok = false;
  } else if (!probe) {
    lines.push("Disponibilité du modèle : non testée (probe=false).");
  }
  const rules = await rulesStatus(codex);
  lines.push(`${rules.valid ? "✓" : "•"} Règles execpolicy : ${rules.detail}`);
  return { ok, text: lines.join("\n") };
}
