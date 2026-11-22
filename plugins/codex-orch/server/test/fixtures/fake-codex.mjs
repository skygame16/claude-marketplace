#!/usr/bin/env node
// Faux binaire `codex` pour les tests. Comportement piloté par FAKE_CODEX_MODE :
//   success | badjson | hang | quota | unknown_model | turn_failed | capacity_fallback | resume_fail
// FAKE_CODEX_RECORD : fichier où consigner argv + clés d'environnement (JSONL).
// FAKE_CODEX_WRITE  : "chemin=contenu" à écrire dans le cwd (simule une modif de code).
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const mode = process.env.FAKE_CODEX_MODE || "success";
const rec = process.env.FAKE_CODEX_RECORD;

if (args[0] === "--version") {
  console.log("codex-cli 0.169.0");
  process.exit(0);
}
if (args[0] === "login" && args[1] === "status") {
  if (mode === "logged_out") {
    console.error("Not logged in");
    process.exit(1);
  }
  console.log("Logged in using ChatGPT");
  process.exit(0);
}

const stdin = fs.readFileSync(0, "utf8");
if (rec) {
  fs.appendFileSync(
    rec,
    JSON.stringify({ args, cwd: process.cwd(), envKeys: Object.keys(process.env), prompt: stdin }) + "\n",
  );
}

const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const model = opt("-m");
const out = opt("-o");
const isResume = args[1] === "resume";
const tid = isResume ? args[2] : "11111111-2222-3333-4444-555555555555";
const emit = (o) => process.stdout.write(JSON.stringify(o) + "\n");

emit({ type: "thread.started", thread_id: tid });
emit({ type: "turn.started" });

// Sortie après vidage des flux (process.exit peut tronquer un pipe sous Windows).
const exitFlushed = (code) =>
  new Promise(() => process.stdout.write("", () => process.stderr.write("", () => process.exit(code))));
const fail = async (msg) => {
  emit({ type: "error", message: msg });
  emit({ type: "turn.failed", error: { message: msg } });
  await exitFlushed(1);
};

// Un tour interrompu peut avoir modifié des fichiers et publié des notes, sans usage.
if (["quota_partial", "failed_partial", "hang_partial", "measured_quota"].includes(mode)) {
  if (process.env.FAKE_CODEX_WRITE) {
    const [p, ...rest] = process.env.FAKE_CODEX_WRITE.split("=");
    fs.mkdirSync(path.dirname(path.resolve(p)), { recursive: true });
    fs.writeFileSync(p, rest.join("=") + "\n");
  }
  for (let i = 1; i <= 4; i++) emit({ type: "item.completed", item: { type: "agent_message", text: `Étape ${i} : ${"progression ".repeat(40)}` } });
  // Même un fichier -o présent ne doit pas être présenté comme résultat final sur échec.
  if (out) fs.writeFileSync(out, "Message intermédiaire, travail à poursuivre.");
  if (mode === "measured_quota") {
    for (const input_tokens of [100, 200]) emit({ type: "turn.completed", usage: { input_tokens, output_tokens: 10 } });
  }
  if (mode === "quota_partial" || mode === "measured_quota") await fail("You’ve hit your usage limit. Upgrade to Pro or try again at 8:00 PM.");
  if (mode === "failed_partial") await fail("stream disconnected before completion");
}

if (mode === "quota") {
  process.stderr.write("ERROR: You've hit your usage limit.\n");
  await fail(JSON.stringify({ error: { type: "usage_limit_reached", message: "The usage limit has been reached", resets_in_seconds: 3600 } }));
}
if (mode === "unknown_model" || (mode === "capacity_fallback" && model !== "fallback-model")) {
  const m =
    mode === "unknown_model"
      ? `{"detail":"The '${model}' model is not supported when using Codex with a ChatGPT account.","error":{"code":"model_not_found"}}`
      : "Selected model is at capacity. Please try a different model.";
  await fail(m);
}
if (mode === "turn_failed") await fail("stream disconnected before completion");
if (mode === "resume_fail" && isResume) {
  process.stderr.write("Error: no rollout found for thread id\n");
  process.exit(1);
}
// Codex retente seul un 429 passager et termine normalement.
if (mode === "retried_429") process.stderr.write("WARN stream error: HTTP 429 Too Many Requests; retrying in 1s\n");
if (mode === "hang" || mode === "hang_partial") {
  emit({ type: "item.started", item: { id: "i1", type: "command_execution", command: "sleep 999", status: "in_progress" } });
  setInterval(() => {}, 1000);
} else {
  if (process.env.FAKE_CODEX_WRITE) {
    const [p, ...rest] = process.env.FAKE_CODEX_WRITE.split("=");
    fs.mkdirSync(path.dirname(path.resolve(p)), { recursive: true });
    fs.writeFileSync(p, rest.join("=") + (isResume ? "\n// fixed\n" : "\n"));
    emit({ type: "item.completed", item: { id: "i2", type: "file_change", changes: [{ path: p, kind: "add" }], status: "completed" } });
  }
  emit({ type: "item.completed", item: { id: "i3", type: "command_execution", command: "npm test", aggregated_output: "ok", exit_code: 0, status: "completed" } });
  const final =
    mode === "badjson"
      ? "Voici ce que j'ai fait : du texte libre, pas du JSON."
      : JSON.stringify({
          status: "done",
          summary: isResume ? "Correctif appliqué." : "Fonction ajoutée.",
          files_changed: process.env.FAKE_CODEX_WRITE ? [process.env.FAKE_CODEX_WRITE.split("=")[0]] : [],
          commands_run: [{ command: "npm test", exit_code: 0, output_excerpt: "ok" }],
          open_questions: [],
        });
  emit({ type: "item.completed", item: { id: "i4", type: "agent_message", text: final } });
  if (out) fs.writeFileSync(out, final);
  emit({ type: "turn.completed", usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 50, reasoning_output_tokens: 10 } });
  await exitFlushed(0);
}
