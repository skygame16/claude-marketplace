// Processus détaché qui exécute UN run Codex pour un job, puis commite le
// résultat dans le worktree. Usage : node worker.js <job_dir>
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.ts";
import { resolveCodex, runCodex, addUsage, appendProgressNote, CODEX_MISSING, type RunOutcome, type CodexEvent } from "./codex-runner.ts";
import { readJobAt, updateJob, TransitionError, ACTIVE, type Job, type JobState, type Task } from "./job-store.ts";
import { describeEvent } from "./summarize.ts";
import { commitAll, partialWork } from "./worktree.ts";

export function schemaPath(): string {
  // dist/worker.js ou src/worker.ts -> ../../schemas (plugin) ou ../schemas
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const p of [path.join(here, "..", "..", "schemas", "result.schema.json"), path.join(here, "..", "schemas", "result.schema.json")]) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error("schemas/result.schema.json introuvable");
}

const STATE_OF: Record<RunOutcome["kind"], JobState> = {
  ok: "done",
  failed: "failed",
  timeout: "timeout",
  quota: "quota",
  model_unavailable: "failed",
  cancelled: "cancelled",
  spawn_error: "failed",
};

export async function runWorker(dir: string): Promise<Job> {
  const cfg = loadConfig();
  const job = readJobAt(dir);
  const task = JSON.parse(fs.readFileSync(path.join(dir, "task.json"), "utf8")) as Task;
  const cancelFlag = path.join(dir, "cancel.flag");
  // Pendant le run, le worker est le seul écrivain de la tâche : il pousse son état en
  // mémoire par le registre, qui vérifie la transition et sérialise les écritures.
  const save = () => { job.updatedAt = updateJob(dir, (fresh) => { Object.assign(fresh, job); }).updatedAt; };

  job.state = "running";
  job.workerPid = process.pid;
  try {
    save();
  } catch (e) {
    // Tâche annulée ou relancée avant le démarrage : ce worker n'a plus rien à faire.
    if (e instanceof TransitionError) return readJobAt(dir);
    throw e;
  }

  const codex = resolveCodex(cfg.codexBin);
  const run = { kind: task.kind, startedAt: new Date().toISOString(), model: job.model, effort: job.effort, tier: job.tier, resumed: !!task.resumeSessionId };
  job.runs.push(run);

  let outcome: RunOutcome;
  if (!codex) {
    outcome = { kind: "spawn_error", exitCode: null, usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 }, usageIncomplete: true, result: null, rawFinal: "", errorMessage: CODEX_MISSING, model: job.model };
  } else {
    let lastSave = 0;
    const base = {
      codex,
      cwd: job.worktree,
      effort: job.effort,
      schemaPath: schemaPath(),
      lastMessagePath: path.join(dir, "last_message.json"),
      eventsPath: path.join(dir, "events.jsonl"),
      stderrPath: path.join(dir, "stderr.log"),
      timeoutMs: job.timeoutMin * 60_000,
      graceMs: Number(process.env.CODEX_ORCH_GRACE_MS) || undefined,
      isCancelled: () => fs.existsSync(cancelFlag),
      onSpawn: (pid: number) => {
        job.codexPid = pid;
        save();
      },
      onEvent: (ev: CodexEvent) => {
        if (ev.type === "thread.started" && typeof ev.thread_id === "string") job.sessionId = ev.thread_id;
        const item = ev.item as { type?: string; text?: string } | undefined;
        const note = ev.type === "item.completed" && item?.type === "agent_message" && typeof item.text === "string";
        if (note) job.progressNotes = appendProgressNote(job.progressNotes, item!.text!);
        const d = describeEvent(ev);
        if (d) job.lastEvent = d;
        if (Date.now() - lastSave > 1000 || ev.type === "thread.started" || note) {
          lastSave = Date.now();
          save();
        }
      },
    };
    // Si le run utilise déjà le repli (light par défaut), essayer le modèle principal.
    const fallbackModel = job.model === cfg.fallback ? cfg.model : cfg.fallback;
    fs.appendFileSync(base.eventsPath, JSON.stringify({ type: "codex-orch.run", kind: task.kind, at: run.startedAt }) + "\n");
    outcome = await runCodex({ ...base, prompt: task.prompt, model: job.model, resumeSessionId: task.resumeSessionId, freshPrompt: task.fallbackPrompt }, fallbackModel);
    // Le repli de modèle a démarré une session neuve.
    if (outcome.usedFallback && task.resumeSessionId) run.resumed = false;

    // Reprise impossible (session perdue…) -> nouvel exec avec spec + rapport.
    // (uniquement si la reprise n'a produit aucun tour : sinon c'est une vraie erreur de Codex)
    if (
      task.resumeSessionId &&
      task.fallbackPrompt &&
      (outcome.kind === "failed" || outcome.kind === "model_unavailable") &&
      outcome.usageIncomplete && !outcome.progressNotes?.length
    ) {
      fs.appendFileSync(base.stderrPath, "\n[codex-orch] reprise de session impossible -> nouvel exec avec spec + rapport\n");
      const fresh = await runCodex({ ...base, prompt: task.fallbackPrompt, model: job.model }, fallbackModel);
      fresh.usage = addUsage(fresh.usage, outcome.usage);
      fresh.usageIncomplete = !!fresh.usageIncomplete && !!outcome.usageIncomplete;
      outcome = fresh;
      run.resumed = false;
    }
  }

  if (outcome.sessionId) job.sessionId = outcome.sessionId;
  if (outcome.usedFallback) job.model = outcome.model;
  job.usage = addUsage(job.usage, outcome.usage);
  job.usageIncomplete ||= outcome.usageIncomplete;
  job.result = outcome.result;
  job.rawFinal = outcome.kind === "ok" && !outcome.result ? outcome.rawFinal : undefined;
  job.error = outcome.kind === "ok" ? undefined : outcome.errorMessage;
  job.resetAtLocal = outcome.resetAtLocal;
  job.resetAt = outcome.resetAt;
  job.codexPid = undefined;
  Object.assign(run, { endedAt: new Date().toISOString(), outcome: outcome.kind, usage: outcome.usage, usageIncomplete: outcome.usageIncomplete, model: outcome.model });

  // Le serveur commite (Codex ne le fait jamais) — y compris le travail partiel.
  try {
    const sha = commitAll(job.worktree, `codex-orch ${job.id}: ${task.kind} (${outcome.kind})`);
    if (sha) job.headCommit = sha;
  } catch (e) {
    job.error = `${job.error ? job.error + " | " : ""}commit impossible : ${(e as Error).message}`;
  }
  job.partial = undefined;
  if (outcome.kind !== "ok" && job.headCommit) {
    try { job.partial = partialWork(job.repoRoot, job.baseCommit, job.headCommit); }
    catch (e) { job.error = `${job.error ?? ""} | statistiques du travail partiel indisponibles : ${(e as Error).message}`; }
  }
  job.state = STATE_OF[outcome.kind];
  save();
  return job;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const dir = process.argv[2];
  runWorker(dir).catch((e) => {
    try {
      updateJob(dir, (job) => {
        if (!ACTIVE.includes(job.state)) return false;
        job.state = "failed";
        job.error = `Erreur interne du worker : ${(e as Error).message}`;
      });
    } catch {
      /* rien */
    }
    process.exitCode = 1;
  });
}
