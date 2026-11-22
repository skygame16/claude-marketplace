// Attente d'un ou plusieurs jobs, en ligne de commande, sans consommer de tokens.
// À lancer en arrière-plan par Claude Code (Bash run_in_background) : la session est
// réveillée quand le processus se termine.
//   node dist/wait.js [job_id…] [--all] [--timeout=<secondes>]
// Sans job_id : tous les jobs actifs. Codes de sortie : 0 terminé, 2 délai dépassé, 1 erreur.
import { loadConfig } from "./config.ts";
import { waitJobs } from "./jobs.ts";
import { statusLine } from "./summarize.ts";

const args = process.argv.slice(2);
const ids = args.filter((a) => !a.startsWith("--"));
const all = args.includes("--all");
const t = /^--timeout=(\d+)$/.exec(args.find((a) => a.startsWith("--timeout=")) ?? "");
const timeoutMs = (t ? Number(t[1]) : 3 * 3600) * 1000;

try {
  const r = await waitJobs(loadConfig(), ids, { timeoutMs, mode: all ? "all" : "any", pollMs: 3000 });
  if (!r.finished.length && !r.pending.length) {
    console.log("Aucun job actif à attendre.");
    process.exit(0);
  }
  for (const j of r.finished) console.log(`terminé : ${statusLine(j)}`);
  for (const j of r.pending) console.log(`encore actif : ${statusLine(j)}`);
  if (r.timedOut) console.log("Délai d'attente dépassé ; relancez l'attente si besoin.");
  else console.log("Suite : codex_result(job_id) pour le résumé.");
  process.exit(r.timedOut ? 2 : 0);
} catch (e) {
  console.error(`codex-orch wait : ${(e as Error).message}`);
  process.exit(1);
}
