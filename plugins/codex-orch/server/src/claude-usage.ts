// Les secrets restent locaux à un tour ; seuls les quotas et un statut filtré sortent de ce module.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Config } from "./config.ts";
import type { LimitWindow, LimitsSnapshot } from "./usage.ts";
import { writeJsonAtomic, writeNewestSnapshot } from "./atomic-file.ts";

const STATUS_FILE = "claude-usage-status.json";

export function readClaudeUsageStatus(home: string): { status: string; message: string; loginExpiresAt?: number } | undefined {
  let claudeUsageStatus: { status: string; message: string; loginExpiresAt?: number } | undefined;
  try {
    const value = JSON.parse(fs.readFileSync(path.join(home, STATUS_FILE), "utf8"));
    // Ne jamais relayer un texte arbitraire ou des champs supplémentaires depuis le fichier.
    const messages: Record<string, string> = {
      ok: "Relevé direct à jour", error: "Relevé Claude impossible",
      throttled: "Relevé Claude temporairement limité : nouvel essai automatique",
      "no-credentials": "Connexion Claude absente : lancez claude auth login dans un terminal",
      expired: "Connexion Claude expirée : relancez claude auth login",
    };
    if (typeof value?.status === "string" && Object.hasOwn(messages, value.status)) {
      claudeUsageStatus = {
        status: value.status, message: messages[value.status],
        ...(Number.isFinite(value.loginExpiresAt) ? { loginExpiresAt: value.loginExpiresAt } : {}),
      };
    }
  } catch { /* statut facultatif */ }
  return claudeUsageStatus;
}

const USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const TOKEN_URL = "https://platform.claude.com/v1/oauth/token";
const CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const REFRESH_MARGIN_MS = 5 * 60_000;
const REFRESH_BACKOFF_MS = 15 * 60_000;
// Uniquement des dates, jamais d'identifiants ni de jetons en mémoire entre deux tours.
const failedRefreshes = new Map<string, number>();
/** Après un HTTP 429 : aucune requête avant cette date (au moins 10 min, ou Retry-After). */
const throttledUntil = new Map<string, number>();
const THROTTLE_MIN_MS = 10 * 60_000;
const RESTORED_THROTTLE_MAX_MS = 2 * 60 * 60_000;

/** Réservé aux tests : simule la perte des pauses en mémoire au redémarrage. */
export function clearClaudeUsageThrottlesForTest(): void {
  throttledUntil.clear();
}

function restoreThrottle(statusFile: string, now: number): number | undefined {
  try {
    const until = JSON.parse(fs.readFileSync(statusFile, "utf8"))?.throttledUntil;
    if (typeof until === "number" && Number.isFinite(until) && until > now) {
      return Math.min(until, now + RESTORED_THROTTLE_MAX_MS);
    }
  } catch { /* statut facultatif */ }
  return undefined;
}

export type ClaudeUsageStatus = "ok" | "no-credentials" | "expired" | "error" | "throttled";
export interface ClaudeUsageOptions {
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  credentialsPath?: string;
  intervalMs?: number;
  /**
   * Vrai si une session Claude tourne : elle garde son jeton de renouvellement en mémoire et
   * le renouvellera elle-même. Le tableau de bord ne renouvelle alors pas, pour ne jamais
   * invalider ce jeton (il est remplacé à chaque renouvellement).
   */
  claudeRunning?: () => Promise<boolean>;
  /** Les URL de test ne sont utilisées qu'avec un fetch injecté. */
  usageUrl?: string;
  tokenUrl?: string;
}

interface Oauth extends Record<string, unknown> {
  accessToken: string;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function credentials(file: string): { document: Record<string, unknown>; oauth: Oauth; text: string } | null {
  try {
    const text = fs.readFileSync(file, "utf8");
    const document: unknown = JSON.parse(text);
    if (!record(document) || !record(document.claudeAiOauth)) return null;
    const oauth = document.claudeAiOauth;
    if (typeof oauth.accessToken !== "string" || !oauth.accessToken.trim()) return null;
    return { document, oauth: oauth as Oauth, text };
  } catch { return null; }
}

function acquireLock(file: string, now: number): number | null {
  try {
    return fs.openSync(file, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") return null;
  }
  try {
    if (now - fs.statSync(file).mtimeMs <= 60_000) return null;
    fs.unlinkSync(file);
    return fs.openSync(file, "wx", 0o600);
  } catch { return null; }
}

function requestSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(15_000);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

type RefreshResult = { oauth: Oauth } | { message: string };

async function refresh(file: string, previous: Oauth, opts: ClaudeUsageOptions, signal?: AbortSignal): Promise<RefreshResult> {
  const now = opts.now ?? Date.now;
  const lock = `${file}.codex-orch.lock`;
  const fd = acquireLock(lock, now());
  if (fd === null) return { message: "Renouvellement déjà en cours" };
  try {
    // La CLI ou un autre tableau de bord a pu renouveler depuis la lecture initiale.
    const current = credentials(file);
    if (!current) return { message: "Connexion Claude indisponible" };
    if (current.oauth.expiresAt !== previous.expiresAt) return { oauth: current.oauth };
    const failedAt = failedRefreshes.get(file);
    if (failedAt !== undefined && now() - failedAt < REFRESH_BACKOFF_MS) {
      return { message: "Renouvellement temporairement suspendu" };
    }
    const refused = (message: string): RefreshResult => {
      failedRefreshes.set(file, now());
      return { message };
    };
    if (typeof current.oauth.refreshToken !== "string" || !current.oauth.refreshToken.trim()) {
      return refused("Connexion Claude expirée : relancez claude auth login");
    }
    try {
      const response = await (opts.fetch ?? globalThis.fetch)(opts.fetch ? opts.tokenUrl ?? TOKEN_URL : TOKEN_URL, {
        method: "POST", redirect: "error", signal: requestSignal(signal),
        headers: { "content-type": "application/json", "user-agent": "codex-orch-usage" },
        body: JSON.stringify({
          grant_type: "refresh_token", refresh_token: current.oauth.refreshToken, client_id: CLIENT_ID,
          scope: Array.isArray(current.oauth.scopes) ? current.oauth.scopes.filter((s): s is string => typeof s === "string").join(" ") : "",
        }),
      });
      // Ne jamais lire le corps d'un refus, ni propager une exception réseau.
      if (response.status !== 200) return refused(`Renouvellement refusé (HTTP ${response.status})`);
      const data: unknown = await response.json();
      const at = now();
      if (!record(data) || typeof data.access_token !== "string" || !data.access_token.trim() ||
          typeof data.expires_in !== "number" || !Number.isFinite(data.expires_in) || data.expires_in <= 0 ||
          !Number.isFinite(new Date(at + data.expires_in * 1000).getTime()) ||
          (data.refresh_token !== undefined && (typeof data.refresh_token !== "string" || !data.refresh_token.trim())) ||
          (data.scope !== undefined && typeof data.scope !== "string") ||
          (data.refresh_token_expires_in !== undefined && (typeof data.refresh_token_expires_in !== "number" ||
            data.refresh_token_expires_in < 0 || !Number.isFinite(new Date(at + data.refresh_token_expires_in * 1000).getTime())))) {
        return refused("Réponse de renouvellement invalide");
      }
      // Pas d'abandon ici même si le relevé est arrêté : le serveur a pu invalider l'ancien
      // jeton de renouvellement, il faut donc enregistrer le nouveau.
      // Préserver aussi les champs éventuellement modifiés par la CLI pendant la requête.
      const latest = credentials(file);
      if (!latest) return refused("Connexion Claude indisponible");
      if (latest.oauth.expiresAt !== current.oauth.expiresAt) return { oauth: latest.oauth };
      const oauth: Oauth = {
        ...latest.oauth, accessToken: data.access_token, expiresAt: at + data.expires_in * 1000,
        ...(data.refresh_token !== undefined ? { refreshToken: data.refresh_token } : {}),
        ...(data.refresh_token_expires_in !== undefined ? { refreshTokenExpiresAt: at + data.refresh_token_expires_in * 1000 } : {}),
        ...(typeof data.scope === "string" ? { scopes: data.scope.split(/\s+/).filter(Boolean) } : {}),
      };
      // Sauvegarde exclusive et privée ; elle n'est jamais remplacée.
      try { fs.writeFileSync(`${file}.codex-orch.bak`, latest.text, { flag: "wx", mode: 0o600 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      writeJsonAtomic(file, { ...latest.document, claudeAiOauth: oauth }, { mode: 0o600 });
      failedRefreshes.delete(file);
      return { oauth };
    } catch { return refused("Renouvellement impossible"); }
  } finally {
    // Ne supprimer que le verrou que nous détenons, même s'il a été remplacé entre-temps.
    try {
      const held = fs.fstatSync(fd), current = fs.statSync(lock);
      if (held.dev === current.dev && held.ino === current.ino) fs.unlinkSync(lock);
    } catch { /* verrou disparu */ }
    fs.closeSync(fd);
  }
}

function limit(value: unknown, windowMinutes: number): LimitWindow | null {
  if (value === null || value === undefined) return null;
  if (!record(value) || typeof value.utilization !== "number" || !Number.isFinite(value.utilization) ||
      value.utilization < 0 || value.utilization > 100 || typeof value.resets_at !== "string") throw new Error("Quotas invalides");
  const reset = Date.parse(value.resets_at.replace(/(\.\d{3})\d+/, "$1"));
  if (!Number.isFinite(reset)) throw new Error("Quotas invalides");
  return { usedPercent: Math.round(value.utilization * 10) / 10, windowMinutes, resetsAt: Math.floor(reset / 1000), reset: false };
}

async function poll(cfg: Pick<Config, "home">, opts: ClaudeUsageOptions, signal?: AbortSignal): Promise<ClaudeUsageStatus> {
  const now = opts.now ?? Date.now;
  // Date du début du relevé : une status line reçue pendant le réseau reste prioritaire.
  const startedAt = now();
  const observedAt = new Date(startedAt).toISOString();
  const file = path.resolve(opts.credentialsPath ?? process.env.CODEX_ORCH_CLAUDE_CREDENTIALS ?? path.join(os.homedir(), ".claude", ".credentials.json"));
  const statusFile = path.join(cfg.home, STATUS_FILE);
  const pause = throttledUntil.get(file) ?? restoreThrottle(statusFile, startedAt);
  if (pause !== undefined && startedAt < pause) {
    throttledUntil.set(file, pause);
    return "throttled";
  }
  // Fin de la connexion (date seule) : après elle, seul `claude auth login` peut la rétablir.
  let loginExpiresAt: unknown;
  const finish = async (status: ClaudeUsageStatus, message: string, until?: number): Promise<ClaudeUsageStatus> => {
    if (signal?.aborted) return status;
    try {
      fs.mkdirSync(cfg.home, { recursive: true });
      writeJsonAtomic(statusFile, {
        status, at: new Date(now()).toISOString(), message,
        ...(typeof loginExpiresAt === "number" && loginExpiresAt > 0 ? { loginExpiresAt } : {}),
        ...(until !== undefined ? { throttledUntil: until } : {}),
      }, { mode: 0o600 });
      if (until === undefined) throttledUntil.delete(file);
      return status;
    } catch { return "error"; }
  };
  try {
    const initial = credentials(file);
    // Aucun quota ni identifiant écrit si la connexion manque ; seul le statut public est publié.
    if (!initial) return finish("no-credentials", "Connexion Claude absente : lancez claude auth login dans un terminal");
    let oauth = initial.oauth;
    loginExpiresAt = oauth.refreshTokenExpiresAt;
    let refreshed = false;
    const leaveToClaude = async () => (await opts.claudeRunning?.().catch(() => true)) === true;
    const waiting = "Jeton bientôt expiré : la session Claude ouverte le renouvellera";
    if (typeof oauth.expiresAt === "number" && oauth.expiresAt - now() < REFRESH_MARGIN_MS) {
      // Encore valide : relevé avec le jeton actuel ; expiré : attendre que Claude le renouvelle.
      if (await leaveToClaude()) {
        if (oauth.expiresAt <= now()) return finish("expired", waiting);
      } else {
        refreshed = true;
        const result = await refresh(file, oauth, opts, signal);
        if (!("oauth" in result)) return finish("expired", result.message);
        oauth = result.oauth;
        loginExpiresAt = oauth.refreshTokenExpiresAt;
      }
    }
    const usage = () => (opts.fetch ?? globalThis.fetch)(opts.fetch ? opts.usageUrl ?? USAGE_URL : USAGE_URL, {
      method: "GET", redirect: "error", signal: requestSignal(signal),
      headers: { authorization: `Bearer ${oauth.accessToken}`, "anthropic-beta": "oauth-2025-04-20", "user-agent": "codex-orch-usage" },
    });
    let response = await usage();
    if (response.status === 401 && !refreshed) {
      if (await leaveToClaude()) return finish("expired", waiting);
      refreshed = true;
      const result = await refresh(file, oauth, opts, signal);
      if (!("oauth" in result)) return finish("expired", result.message);
      oauth = result.oauth;
      loginExpiresAt = oauth.refreshTokenExpiresAt;
      response = await usage();
    }
    if (response.status === 401) return finish("expired", "Connexion Claude expirée : relancez claude auth login");
    if (response.status === 429) {
      const retryAfter = Number(response.headers?.get?.("retry-after"));
      const retryAfterMs = retryAfter * 1000;
      const until = now() + Math.max(THROTTLE_MIN_MS, Number.isFinite(retryAfterMs) ? retryAfterMs : 0);
      throttledUntil.set(file, until);
      return finish("throttled", "Relevé Claude limité par Anthropic", until);
    }
    if (response.status !== 200) return finish("error", `Relevé impossible (HTTP ${response.status})`);
    const data: unknown = await response.json();
    if (!record(data)) return finish("error", "Réponse de quotas invalide");
    const snapshot: LimitsSnapshot = {
      source: "claude-api", observedAt,
      planType: typeof oauth.subscriptionType === "string" ? oauth.subscriptionType : null,
      primary: limit(data.five_hour, 300), secondary: limit(data.seven_day, 10080),
    };
    if (signal?.aborted) return "error";
    fs.mkdirSync(cfg.home, { recursive: true });
    const limitsFile = path.join(cfg.home, "claude-limits.json");
    // Même règle que la status line : un relevé plus ancien n’écrase jamais le plus récent.
    writeNewestSnapshot(limitsFile, snapshot);
    return finish("ok", "Relevé direct à jour");
  } catch { return finish("error", "Relevé Claude impossible"); }
}

export async function pollClaudeUsageOnce(cfg: Pick<Config, "home">, opts: ClaudeUsageOptions = {}): Promise<ClaudeUsageStatus> {
  // Même une erreur de configuration reste générique et ne produit aucune sortie.
  try { return await poll(cfg, opts); } catch { return "error"; }
}

export function startClaudeUsagePoller(cfg: Pick<Config, "home">, opts: ClaudeUsageOptions = {}): { stop(): void } {
  const controller = new AbortController();
  let running = false;
  const tick = async () => {
    if (running || controller.signal.aborted) return;
    running = true;
    try { await poll(cfg, opts, controller.signal); } catch { /* aucun diagnostic contenant des secrets */ }
    finally { running = false; }
  };
  const timer = setInterval(() => { void tick(); }, opts.intervalMs ?? 120_000);
  timer.unref();
  void tick();
  return { stop() { clearInterval(timer); controller.abort(); } };
}
