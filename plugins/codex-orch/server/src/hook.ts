// Hook SessionStart : vérifie vite (< 5 s) que codex est installé et connecté.
// Ne bloque jamais la session : n'émet un message que s'il y a un problème.
import { loadConfig } from "./config.ts";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveCodex, CODEX_MISSING, type CodexCommand } from "./codex-runner.ts";
import { codexVersion, loginStatus } from "./check.ts";
import { writeJsonAtomic } from "./atomic-file.ts";

const CACHE_TTL = 24 * 60 * 60 * 1000;

/** Ne consulte que les commandes publiques Codex, jamais ses fichiers d'authentification. */
export async function hookChecks(home: string | undefined, codex: CodexCommand, now = Date.now()) {
  const file = home ? path.join(home, "hook-cache.json") : undefined;
  let key: string | undefined;
  try {
    // Le shim JS est le programme Codex lorsque la commande est node.exe.
    const binary = fs.realpathSync(codex.prefixArgs[0] ?? codex.command);
    key = JSON.stringify([binary, fs.statSync(binary).mtimeMs]);
  } catch { /* chemin non résolu : diagnostic sans cache */ }
  if (file && key) {
    try {
      const cached = JSON.parse(fs.readFileSync(file, "utf8"));
      if (cached.key === key && typeof cached.checkedAt === "number" && now >= cached.checkedAt && now - cached.checkedAt < CACHE_TTL
        && (cached.ver === null || typeof cached.ver === "string")
        && typeof cached.login?.ok === "boolean" && typeof cached.login.text === "string" && typeof cached.login.apiKeyMode === "boolean") {
        return { ver: cached.ver as string | null, login: cached.login as Awaited<ReturnType<typeof loginStatus>> };
      }
    } catch { /* absent ou invalide : diagnostic habituel */ }
  }
  const [ver, login] = await Promise.all([codexVersion(codex, 4000), loginStatus(codex, 4000)]);
  // Seul un état sain est mémorisé : après `codex login`, le diagnostic doit se refaire tout de suite.
  if (file && key && ver && login.ok && !login.apiKeyMode) {
    try {
      writeJsonAtomic(file, { key, checkedAt: now, ver, login });
    } catch { /* le cache ne doit jamais bloquer la session */ }
  }
  return { ver, login };
}

async function main(): Promise<void> {
  const problems: string[] = [];
  let cfg;
  try {
    cfg = loadConfig();
  } catch (e) {
    problems.push(`Configuration invalide : ${(e as Error).message}`);
  }
  const codex = resolveCodex(cfg?.codexBin);
  if (!codex) {
    problems.push(CODEX_MISSING);
  } else {
    const { ver, login } = await hookChecks(cfg?.home, codex);
    if (!ver) problems.push(CODEX_MISSING);
    else if (!login.ok) problems.push(`Codex n'est pas connecté (${login.text}). Lancez \`codex login\` avec votre compte ChatGPT.`);
    else if (login.apiKeyMode) problems.push("Codex est connecté par clé API : codex-orch exige un login ChatGPT. Lancez `codex logout` puis `codex login`.");
  }
  if (process.env.OPENAI_API_KEY || process.env.CODEX_API_KEY) {
    problems.push("OPENAI_API_KEY/CODEX_API_KEY défini : codex-orch le retire de ses sous-processus.");
  }
  if (problems.length) {
    const msg = `codex-orch : ${problems.join(" ")} Lancez /codex-orch:setup pour le diagnostic complet. En attendant, Claude code lui-même.`;
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: msg }, systemMessage: msg }));
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const guard = setTimeout(() => process.exit(0), 4500);
  main()
    .catch(() => {})
    .finally(() => {
      clearTimeout(guard);
      process.exit(0);
    });
}
