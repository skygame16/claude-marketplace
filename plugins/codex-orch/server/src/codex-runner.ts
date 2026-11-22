// Lance `codex exec` (ou `codex exec resume`) en sous-processus, avec un
// environnement nettoyé, un timeout, le parsing JSONL et la détection des
// erreurs de quota / de modèle indisponible.
//
// Flags figés d'après `codex exec --help` (codex-cli 0.169.0) :
//   exec   : -C/--cd, -s/--sandbox, -m, -c, --json, -o, --output-schema
//   resume : PAS de -C ni de -s -> cwd du processus + `-c sandbox_mode=...`
//   aucune des deux n'accepte `-a` -> `-c approval_policy="never"`
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { cleanEnv, type Effort } from "./config.ts";

export interface CodexCommand {
  command: string;
  prefixArgs: string[];
}

/** Trouve le binaire officiel `codex`. Sous Windows, évite le shim .cmd. */
export function resolveCodex(override?: string, env: NodeJS.ProcessEnv = process.env): CodexCommand | null {
  if (override) {
    if (/\.(m?js|cjs)$/i.test(override)) return { command: process.execPath, prefixArgs: [override] };
    return { command: override, prefixArgs: [] };
  }
  const dirs = (env.PATH ?? env.Path ?? "").split(path.delimiter).filter(Boolean);
  const isWin = process.platform === "win32";
  for (const d of dirs) {
    if (isWin) {
      const exe = path.join(d, "codex.exe");
      if (fs.existsSync(exe)) return { command: exe, prefixArgs: [] };
      const cmd = path.join(d, "codex.cmd");
      if (fs.existsSync(cmd)) {
        const js = path.join(d, "node_modules", "@openai", "codex", "bin", "codex.js");
        if (fs.existsSync(js)) return { command: process.execPath, prefixArgs: [js] };
      }
    } else {
      const bin = path.join(d, "codex");
      try {
        fs.accessSync(bin, fs.constants.X_OK);
        return { command: bin, prefixArgs: [] };
      } catch {
        /* suivant */
      }
    }
  }
  return null;
}

export const CODEX_MISSING =
  "Le binaire `codex` est introuvable. Installez-le avec `npm i -g @openai/codex`, puis connectez-vous avec `codex login` (compte ChatGPT).";

export interface Usage {
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  reasoning_output_tokens: number;
}

export function emptyUsage(): Usage {
  return { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 };
}

export function addUsage(a: Usage, b: Partial<Usage> | undefined): Usage {
  if (!b) return a;
  return {
    input_tokens: a.input_tokens + (b.input_tokens ?? 0),
    cached_input_tokens: a.cached_input_tokens + (b.cached_input_tokens ?? 0),
    output_tokens: a.output_tokens + (b.output_tokens ?? 0),
    reasoning_output_tokens: a.reasoning_output_tokens + (b.reasoning_output_tokens ?? 0),
  };
}

export type OutcomeKind =
  | "ok"
  | "failed"
  | "timeout"
  | "quota"
  | "model_unavailable"
  | "cancelled"
  | "spawn_error";

export interface RunOutcome {
  kind: OutcomeKind;
  exitCode: number | null;
  sessionId?: string;
  usage: Usage;
  usageIncomplete?: boolean;
  progressNotes?: string[];
  /** Message final structuré (via --output-schema), si parsable. */
  result: Record<string, unknown> | null;
  /** Message final brut, tronqué (repli). */
  rawFinal: string;
  errorMessage?: string;
  resetsInSeconds?: number;
  resetAt?: number;
  resetAtLocal?: string;
  model: string;
  /** Vrai si le modèle de repli a été utilisé. */
  usedFallback?: boolean;
}

export interface RunOptions {
  codex: CodexCommand;
  cwd: string;
  prompt: string;
  model: string;
  effort: Effort;
  schemaPath?: string;
  lastMessagePath: string;
  eventsPath: string;
  stderrPath: string;
  timeoutMs: number;
  resumeSessionId?: string;
  /** Prompt autonome (spec + rapport) utilisé si le repli de modèle doit repartir d'un exec neuf. */
  freshPrompt?: string;
  /** Appelé dès que le processus codex est lancé. */
  onSpawn?: (pid: number) => void;
  /** Appelé à chaque événement JSONL (pour le suivi d'état). */
  onEvent?: (ev: CodexEvent) => void;
  /** Renvoie vrai si une annulation a été demandée. */
  isCancelled?: () => boolean;
  /** Délai de grâce entre SIGINT et SIGKILL (10 s par défaut). */
  graceMs?: number;
  env?: NodeJS.ProcessEnv;
}

export interface CodexEvent {
  type: string;
  [k: string]: unknown;
}

/** Arguments de la ligne de commande (exportés pour les tests). */
export function buildArgs(o: Pick<RunOptions, "cwd" | "model" | "effort" | "schemaPath" | "lastMessagePath" | "resumeSessionId">): string[] {
  const common = [
    "-m", o.model,
    "-c", `model_reasoning_effort="${o.effort}"`,
    "-c", `approval_policy="never"`,
    "--json",
    "-o", o.lastMessagePath,
  ];
  if (o.schemaPath) common.push("--output-schema", o.schemaPath);
  if (o.resumeSessionId) {
    // resume n'a ni --cd ni --sandbox : le sandbox passe par la config.
    return ["exec", "resume", o.resumeSessionId, "-c", `sandbox_mode="workspace-write"`, ...common, "-"];
  }
  return ["exec", "--cd", o.cwd, "--sandbox", "workspace-write", ...common, "-"];
}

const FORBIDDEN_ARGS = ["danger-full-access", "--yolo", "--dangerously-bypass-approvals-and-sandbox", "--full-auto"];

export function assertSafeArgs(args: string[]): void {
  for (const a of args) {
    if (FORBIDDEN_ARGS.some((f) => a.includes(f))) throw new Error(`Argument interdit : ${a}`);
  }
}

// ---------- Classification des erreurs ----------

const QUOTA_RE = /usage_limit_reached|hit your usage limit|(?:http|status)[^\d]{0,12}429|429 too many requests/i;
const MODEL_RE =
  /model_not_found|model[^.\n]{0,80}(?:not supported|does not exist|not available|unavailable|overloaded)|at capacity|server_overloaded|model_overloaded/i;

export function isQuotaError(text: string): boolean {
  return QUOTA_RE.test(text);
}
export function isModelUnavailable(text: string): boolean {
  return !isQuotaError(text) && MODEL_RE.test(text);
}

export function parseResetsIn(text: string): number | undefined {
  const m = /resets?_in_seconds\\?"?\s*[:=]\s*(\d+)/i.exec(text);
  if (m) return Number.parseInt(m[1], 10);
  const m2 = /try again in\s+(?:(\d+)\s*h(?:ours?)?)?\s*(?:(\d+)\s*m(?:in(?:utes?)?)?)?/i.exec(text);
  if (m2 && (m2[1] || m2[2])) return (Number(m2[1] ?? 0) * 60 + Number(m2[2] ?? 0)) * 60;
  return undefined;
}

/** Prochaine occurrence de l'heure locale annoncée (une date en suffixe est facultative). */
export function parseResetAt(text: string, now = Date.now()): number | undefined {
  const seconds = parseResetsIn(text);
  if (seconds !== undefined) return now + seconds * 1000;
  const match = /\bat\s+(\d{1,2})(?::([0-5]\d))?\s*(AM|PM)?\b/i.exec(text);
  if (!match) return undefined;
  let hours = Number(match[1]);
  const minutes = Number(match[2] ?? 0);
  if (match[3]) {
    if (hours < 1 || hours > 12) return undefined;
    hours = hours % 12 + (match[3].toUpperCase() === "PM" ? 12 : 0);
  } else if (!match[2] || hours > 23) return undefined;
  const reset = new Date(now);
  reset.setHours(hours, minutes, 0, 0);
  if (reset.getTime() <= now) reset.setDate(reset.getDate() + 1);
  return reset.getTime();
}

/** Notes compactes, persistables aussi pendant le run. */
export function appendProgressNote(notes: string[] = [], text: string): string[] {
  const note = text.replace(/\s+/g, " ").trim().slice(0, 300);
  return note ? [...notes, note].slice(-3) : notes;
}

export function formatLocalTime(epochMs: number): string {
  const d = new Date(epochMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())} (heure locale)`;
}

function errorText(ev: CodexEvent): string | undefined {
  if (ev.type === "error" && typeof ev.message === "string") return ev.message;
  if (ev.type === "turn.failed") {
    const e = ev.error as { message?: string } | undefined;
    return e?.message ?? JSON.stringify(ev.error ?? "");
  }
  return undefined;
}

/** Extrait un message d'erreur lisible (les messages codex embarquent souvent du JSON). */
export function humanizeError(msg: string): string {
  try {
    const j = JSON.parse(msg) as { error?: { message?: string }; detail?: string; message?: string };
    return j.error?.message ?? j.detail ?? j.message ?? msg;
  } catch {
    return msg;
  }
}

// ---------- Arrêt des processus ----------

export function killTree(pid: number, force: boolean): void {
  try {
    if (process.platform === "win32") {
      const args = ["/PID", String(pid), "/T"];
      if (force) args.push("/F");
      const result = spawnSync("taskkill", args, { stdio: "ignore", windowsHide: true });
      // Dans un job Windows restreint, taskkill peut échouer sans lever d'exception.
      // Arrêter au moins le fils direct, comme dans le repli sur exception ci-dessous.
      // Seulement pour un arrêt forcé : sans /F, on laisse à Codex son délai de grâce.
      if (force && (result.error || result.status !== 0)) process.kill(pid, "SIGKILL");
      // Les applis console ignorent taskkill sans /F : le SIGKILL suit après le délai de grâce.
    } else {
      process.kill(-pid, force ? "SIGKILL" : "SIGINT");
    }
  } catch {
    try {
      process.kill(pid, force ? "SIGKILL" : "SIGINT");
    } catch {
      /* déjà mort */
    }
  }
}

export function isAlive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

// ---------- Exécution ----------

function truncate(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, n) + `… [+${s.length - n} car.]`;
}

export function parseFinal(lastMessagePath: string, lastAgentText: string): {
  result: Record<string, unknown> | null;
  raw: string;
} {
  let raw = "";
  try {
    raw = fs.readFileSync(lastMessagePath, "utf8").trim();
  } catch {
    /* absent */
  }
  if (!raw) raw = lastAgentText.trim();
  if (raw) {
    try {
      const j = JSON.parse(raw);
      if (j && typeof j === "object" && !Array.isArray(j)) return { result: j as Record<string, unknown>, raw: truncate(raw, 2000) };
    } catch {
      /* texte libre */
    }
  }
  return { result: null, raw: truncate(raw, 2000) };
}

export function runCodexOnce(o: RunOptions): Promise<RunOutcome> {
  const args = buildArgs(o);
  assertSafeArgs(args);
  const env = cleanEnv(o.env ?? process.env);
  const graceMs = o.graceMs ?? 10_000;

  return new Promise((resolve) => {
    const events = fs.createWriteStream(o.eventsPath, { flags: "a" });
    const stderr = fs.createWriteStream(o.stderrPath, { flags: "a" });
    try {
      fs.rmSync(o.lastMessagePath, { force: true });
    } catch {
      /* rien */
    }

    let child: ChildProcess;
    try {
      child = spawn(o.codex.command, [...o.codex.prefixArgs, ...args], {
        cwd: o.cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        detached: process.platform !== "win32", // groupe de processus propre (POSIX)
      });
    } catch (e) {
      events.end();
      stderr.end();
      resolve({
        kind: "spawn_error",
        exitCode: null,
        usage: emptyUsage(),
        usageIncomplete: true,
        result: null,
        rawFinal: "",
        errorMessage: `${CODEX_MISSING} (${(e as Error).message})`,
        model: o.model,
      });
      return;
    }

    let sessionId: string | undefined = o.resumeSessionId;
    let usage = emptyUsage();
    let hasUsage = false;
    let progressNotes: string[] = [];
    let lastAgentText = "";
    let completed = false;
    const errors: string[] = [];
    let stderrTail = "";
    let buf = "";
    let timedOut = false;
    let spawnErr: Error | undefined;

    if (child.pid) o.onSpawn?.(child.pid);

    const handleLine = (line: string) => {
      const t = line.trim();
      if (!t) return;
      let ev: CodexEvent;
      try {
        ev = JSON.parse(t) as CodexEvent;
      } catch {
        return;
      }
      if (ev.type === "thread.started" && typeof ev.thread_id === "string") sessionId = ev.thread_id;
      if (ev.type === "turn.completed") {
        completed = true;
        const measured = ev.usage as Partial<Usage> | undefined;
        if (measured && Object.keys(usage).some((key) => typeof measured[key as keyof Usage] === "number")) hasUsage = true;
        usage = addUsage(usage, ev.usage as Partial<Usage>);
      }
      const item = ev.item as { type?: string; text?: string } | undefined;
      if (ev.type === "item.completed" && item?.type === "agent_message" && typeof item.text === "string") {
        lastAgentText = item.text;
        progressNotes = appendProgressNote(progressNotes, item.text);
      }
      const err = errorText(ev);
      if (err) errors.push(err);
      o.onEvent?.(ev);
    };

    // Décodage par flux : un caractère UTF-8 coupé entre deux paquets reste intact.
    child.stdout!.setEncoding("utf8");
    child.stderr!.setEncoding("utf8");
    child.stdout!.on("data", (d: string) => {
      events.write(d);
      buf += d;
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        handleLine(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    });
    child.stderr!.on("data", (d: string) => {
      stderr.write(d);
      stderrTail = (stderrTail + d).slice(-8000);
    });
    child.on("error", (e) => {
      spawnErr = e;
    });
    child.stdin!.on("error", () => {
      /* codex a pu se terminer avant de lire stdin */
    });
    child.stdin!.end(o.prompt);

    let killTimer: NodeJS.Timeout | undefined;
    const stop = () => {
      if (!child.pid) return;
      killTree(child.pid, false); // 1. SIGINT
      killTimer = setTimeout(() => killTree(child.pid!, true), graceMs); // 3. SIGKILL au groupe
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, o.timeoutMs);
    const cancelPoll = setInterval(() => {
      if (o.isCancelled?.()) stop();
    }, 500);

    child.on("close", (code) => {
      clearTimeout(timer);
      clearInterval(cancelPoll);
      if (killTimer) clearTimeout(killTimer);
      if (buf) handleLine(buf);
      events.end();
      stderr.end();

      const allErr = [...errors, stderrTail].join("\n");
      // Un run terminé sans erreur reste un succès même si stderr mentionne un 429 retenté par Codex.
      const ok = !spawnErr && !o.isCancelled?.() && !timedOut && code === 0 && completed && errors.length === 0;
      const final = ok ? parseFinal(o.lastMessagePath, lastAgentText) : { result: null, raw: "" };
      const base = {
        exitCode: code,
        sessionId,
        usage,
        usageIncomplete: !hasUsage,
        progressNotes,
        result: final.result,
        rawFinal: final.raw,
        model: o.model,
      };
      const firstErr = errors.length ? humanizeError(errors[errors.length - 1]) : undefined;

      if (spawnErr) {
        resolve({ ...base, kind: "spawn_error", errorMessage: `${CODEX_MISSING} (${spawnErr.message})` });
      } else if (o.isCancelled?.()) {
        resolve({ ...base, kind: "cancelled", errorMessage: "Job annulé." });
      } else if (timedOut) {
        resolve({ ...base, kind: "timeout", errorMessage: `Timeout après ${Math.round(o.timeoutMs / 60000)} min.` });
      } else if (ok) {
        resolve({ ...base, kind: "ok" });
      } else if (isQuotaError(allErr)) {
        const secs = parseResetsIn(allErr);
        const resetAt = parseResetAt(allErr);
        resolve({
          ...base,
          kind: "quota",
          resetsInSeconds: secs,
          resetAt,
          resetAtLocal: resetAt !== undefined ? formatLocalTime(resetAt) : undefined,
          errorMessage: "Quota Codex atteint (usage_limit_reached). Le quota est lié au compte : changer de modèle n'y change rien.",
        });
      } else if (isModelUnavailable(allErr)) {
        resolve({ ...base, kind: "model_unavailable", errorMessage: firstErr ?? `Modèle ${o.model} indisponible.` });
      } else {
        resolve({
          ...base,
          kind: "failed",
          errorMessage: firstErr ?? (truncate(stderrTail.trim().split("\n").slice(-5).join("\n"), 800) || `codex a quitté avec le code ${code}.`),
        });
      }
    });
  });
}

/**
 * Lance codex ; en cas de modèle indisponible / « at capacity », fait UNE
 * seule tentative avec le modèle de repli. Jamais de repli ni de retry sur quota.
 */
export async function runCodex(o: RunOptions, fallbackModel?: string): Promise<RunOutcome> {
  const first = await runCodexOnce(o);
  if (first.kind !== "model_unavailable" || !fallbackModel || fallbackModel === o.model) return first;
  // Une session appartient à son modèle : le repli repart d'un exec neuf, avec un prompt autonome.
  if (o.resumeSessionId && !o.freshPrompt) return first;
  fs.appendFileSync(o.stderrPath, `\n[codex-orch] modèle ${o.model} indisponible -> repli unique sur ${fallbackModel}\n`);
  const second = await runCodexOnce({ ...o, model: fallbackModel, resumeSessionId: undefined, prompt: o.resumeSessionId ? o.freshPrompt! : o.prompt });
  second.usedFallback = true;
  second.usage = addUsage(second.usage, first.usage);
  second.usageIncomplete = !!first.usageIncomplete && !!second.usageIncomplete;
  second.progressNotes = [...(first.progressNotes ?? []), ...(second.progressNotes ?? [])].slice(-3);
  if (second.kind === "model_unavailable") {
    second.errorMessage = `Modèle ${o.model} puis repli ${fallbackModel} indisponibles : ${second.errorMessage ?? ""}`;
  }
  return second;
}
