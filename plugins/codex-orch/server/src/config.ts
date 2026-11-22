// Configuration du plugin, lue depuis les variables d'environnement.
import os from "node:os";
import path from "node:path";

export const ALLOWED_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof ALLOWED_EFFORTS)[number];

export type Tier = "light" | "standard" | "heavy";
export const TIERS: Tier[] = ["light", "standard", "heavy"];

export function nextTier(t: Tier): Tier {
  return TIERS[Math.min(TIERS.indexOf(t) + 1, TIERS.length - 1)];
}

export type MergeMode = "squash" | "no-ff";

export interface Config {
  model: string;
  effort: Effort;
  tiers: Record<Tier, { model: string; effort: Effort }>;
  fallback: string;
  /** Surcharge globale explicite ; sinon chaque palier a son délai. */
  timeoutOverrideMin?: number;
  tierTimeoutMin: Record<Tier, number>;
  freshFixTokens: number;
  /** Jours de conservation des tâches closes ; 0 désactive la suppression. */
  retentionDays: number;
  maxFix: number;
  maxSummaryLines: number;
  maxParallel: number;
  mergeMode: MergeMode;
  /** Racine de l'état persistant (jobs, worktrees). */
  home: string;
  /** Binaire codex à lancer (surcharge pour les tests). */
  codexBin: string | undefined;
  /** Budget (en tokens estimés) des réponses d'outils hors mode full. */
  toolBudgetTokens: number;
  /** Rollouts Codex lus pour adapter effort et parallélisme au quota ; null = désactivé. */
  codexSessions: string | null;
}

function int(v: string | undefined, def: number, min = 1): number {
  const n = v === undefined || v === "" ? NaN : Number.parseInt(v, 10);
  return Number.isFinite(n) && n >= min ? n : def;
}

export function validateEffort(e: string): Effort {
  const v = e.trim().toLowerCase();
  if (v === "ultra") {
    throw new Error(
      "L'effort 'ultra' est interdit par codex-orch : il lance des sous-agents en parallèle et vide le quota. Utilisez au plus 'max'.",
    );
  }
  if (!(ALLOWED_EFFORTS as readonly string[]).includes(v)) {
    throw new Error(`Effort inconnu '${e}'. Valeurs permises : ${ALLOWED_EFFORTS.join(", ")}.`);
  }
  return v as Effort;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const mm = (env.CODEX_ORCH_MERGE_MODE ?? "squash").toLowerCase();
  const model = env.CODEX_ORCH_MODEL || "gpt-6.1-sol";
  const effort = validateEffort(env.CODEX_ORCH_EFFORT || "medium");
  const tiers: Config["tiers"] = {
    // Effort sobre par défaut : xhigh seulement sur demande explicite (il multiplie les tokens).
    light: { model: "gpt-6-luna", effort: "medium" },
    standard: { model, effort: effort === "low" ? "medium" : effort },
    heavy: { model, effort: "high" },
  };
  for (const tier of TIERS) {
    const value = env[`CODEX_ORCH_TIER_${tier.toUpperCase()}`];
    const parts = value?.split(":").map((s) => s.trim());
    if (!parts || parts.length !== 2 || !parts[0] || !parts[1]) continue;
    // Une config mal formée garde le défaut ; ultra reste explicitement interdit.
    if (parts[1].toLowerCase() === "ultra") validateEffort(parts[1]);
    try {
      const tierEffort = validateEffort(parts[1]);
      tiers[tier] = { model: parts[0], effort: tierEffort === "low" ? "medium" : tierEffort };
    } catch {
      /* effort inconnu : défaut du palier */
    }
  }
  return {
    model,
    effort,
    tiers,
    fallback: env.CODEX_ORCH_FALLBACK || "gpt-6-luna",
    timeoutOverrideMin: int(env.CODEX_ORCH_TIMEOUT, int(env.CODEX_ORCH_TIMEOUT_MIN, 0)) || undefined,
    tierTimeoutMin: { light: 10, standard: 20, heavy: 30 },
    freshFixTokens: int(env.CODEX_ORCH_FRESH_FIX_TOKENS, 1_500_000),
    retentionDays: int(env.CODEX_ORCH_RETENTION_DAYS, 30, 0),
    maxFix: int(env.CODEX_ORCH_MAX_FIX, 3),
    maxSummaryLines: int(env.CODEX_ORCH_MAX_SUMMARY_LINES, 30),
    maxParallel: int(env.CODEX_ORCH_MAX_PARALLEL, 8),
    mergeMode: mm === "no-ff" ? "no-ff" : "squash",
    home: env.CODEX_ORCH_HOME || path.join(os.homedir(), ".cache", "codex-orch"),
    codexBin: env.CODEX_ORCH_CODEX_BIN || undefined,
    toolBudgetTokens: int(env.CODEX_ORCH_TOOL_BUDGET, 1500),
    codexSessions: env.CODEX_ORCH_QUOTA_ADAPT === "0" ? null : path.join(env.CODEX_HOME || path.join(os.homedir(), ".codex"), "sessions"),
  };
}

export function timeoutForTier(cfg: Config, tier?: Tier, timeout?: number): number {
  // Modèle ou effort explicite (sans palier) : budget du palier le plus long.
  return timeout ?? cfg.timeoutOverrideMin ?? cfg.tierTimeoutMin[tier ?? "heavy"];
}

/** Variables qui feraient basculer Codex en facturation API : toujours retirées. */
export const FORBIDDEN_ENV = ["OPENAI_API_KEY", "CODEX_API_KEY"] as const;

/**
 * Environnement nettoyé pour tout sous-processus codex.
 * - retire les clés API (contrainte n°1) ;
 * - ne touche pas CODEX_HOME (contrainte n°2) ;
 * - autorise git en lecture dans le worktree malgré l'utilisateur sandbox
 *   (sinon « dubious ownership » sous Windows).
 */
export function cleanEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue;
    if ((FORBIDDEN_ENV as readonly string[]).includes(k.toUpperCase())) continue;
    env[k] = v;
  }
  const n = Number.parseInt(env.GIT_CONFIG_COUNT ?? "0", 10) || 0;
  env[`GIT_CONFIG_KEY_${n}`] = "safe.directory";
  env[`GIT_CONFIG_VALUE_${n}`] = "*";
  env.GIT_CONFIG_COUNT = String(n + 1);
  return env;
}
