#!/usr/bin/env node
// Test de bout en bout avec le VRAI binaire codex (consomme du quota ChatGPT).
// Usage : node test/e2e-real.mjs [dossier]   (hors `npm test`)
// Scénario : fonctionnalité -> vérification par « Claude » -> test d'acceptation qui échoue
//            -> codex_fix (reprise de session) -> re-vérification -> codex_merge.
// Mesure : tokens des réponses d'outils (ce que Claude lit) vs. tokens Codex (turn.completed).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(HERE, "..", "dist", "index.js");
const base = path.resolve(process.argv[2] ?? fs.mkdtempSync(path.join(os.tmpdir(), "codex-orch-e2e-")));
const repo = path.join(base, "demo-lib");
const tok = (s) => Math.ceil(s.length / 3.5);
const ledger = []; // ce que Claude lit ou écrit
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

function sh(cwd, cmd, args) {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", shell: false });
  return { code: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
}
const git = (...a) => {
  const r = sh(repo, "git", a);
  if (r.code !== 0) throw new Error(r.out);
  return r.out.trim();
};

// ---------- Dépôt exemple ----------
fs.rmSync(repo, { recursive: true, force: true });
fs.mkdirSync(path.join(repo, "src"), { recursive: true });
fs.mkdirSync(path.join(repo, "test"), { recursive: true });
fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "demo-lib", version: "1.0.0", type: "module", scripts: { test: "node --test test/" } }, null, 2));
fs.writeFileSync(path.join(repo, "src", "strings.js"), `export function capitalize(s) {\n  return s ? s[0].toUpperCase() + s.slice(1) : s;\n}\n`);
fs.writeFileSync(path.join(repo, "test", "strings.test.js"), `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { capitalize } from "../src/strings.js";\n\ntest("capitalize", () => assert.equal(capitalize("abc"), "Abc"));\n`);
git("init", "-q", "-b", "main");
git("config", "user.email", "demo@example.invalid");
git("config", "user.name", "demo");
git("add", ".");
git("commit", "-qm", "init");

// ---------- 1. Planifier (Claude écrit le spec) ----------
const spec = `# Tâche : ajouter slugify

## Objectif
Ajouter \`slugify(str)\` dans \`src/strings.js\` : transforme un titre en slug d'URL.

## Fichiers concernés
- src/strings.js (export nommé \`slugify\`)
- test/strings.test.js (ajouter les tests)

## Contraintes
- Aucune dépendance externe. Ne pas modifier \`capitalize\`.

## Critères d'acceptation
- \`slugify("Hello World")\` === "hello-world"
- accents retirés : \`slugify("Élan vital à Noël")\` === "elan-vital-a-noel"
- ponctuation et espaces multiples -> un seul tiret, pas de tiret en début ni en fin : \`slugify("  Hi,  there!! ")\` === "hi-there"
- chaîne vide -> ""

## Commandes
- npm test
`;
const specPath = path.join(repo, ".codex-orch", "specs", "slugify.md");
fs.mkdirSync(path.dirname(specPath), { recursive: true });
fs.writeFileSync(specPath, spec);
ledger.push({ step: "spec (écrit par Claude)", tokens: tok(spec) });

// ---------- Client MCP ----------
const client = new Client({ name: "e2e", version: "0" });
const env = { ...process.env, CODEX_ORCH_EFFORT: process.env.CODEX_ORCH_EFFORT ?? "medium", CODEX_ORCH_TIMEOUT_MIN: "15" };
await client.connect(new StdioClientTransport({ command: process.execPath, args: [DIST], env, stderr: "inherit" }));
async function call(name, args) {
  const r = await client.callTool({ name, arguments: args });
  const text = r.content.map((c) => c.text).join("\n");
  ledger.push({ step: name, tokens: tok(text) });
  if (r.isError) throw new Error(`${name}: ${text}`);
  return text;
}
async function waitDone(id) {
  for (;;) {
    await new Promise((r) => setTimeout(r, 15000));
    const s = await call("codex_status", { job_id: id });
    log("status:", s);
    if (!/ (queued|running) /.test(s)) return s;
  }
}

log("check:\n" + (await call("codex_check", {})));

// ---------- 2-3. Déléguer ----------
const impl = await call("codex_implement", { spec_path: specPath, workdir: repo, files_hint: ["src/strings.js", "test/strings.test.js"] });
log(impl);
const id = /job_id: (\S+)/.exec(impl)[1];
const wtPath = /worktree: (.+)/.exec(impl)[1].trim();
const st1 = await waitDone(id);
if (!/ done /.test(st1)) throw new Error("implémentation non terminée : " + st1);
const sum1 = await call("codex_result", { job_id: id });
log("summary:\n" + sum1);

// ---------- 4. Vérifier (Claude exécute les tests lui-même) ----------
let t = sh(wtPath, process.execPath, ["--test"]);
ledger.push({ step: "tests Claude (sortie filtrée)", tokens: tok(t.out.split("\n").filter((l) => /^# (pass|fail)|not ok|✖/.test(l)).join("\n")) });
log(`tests Codex/initiaux : code ${t.code}`);

// Test d'acceptation supplémentaire, écrit par Claude : une exigence que le spec n'imposait pas.
const accept = `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { slugify } from "../src/strings.js";\n\ntest("slugify: longueur max 20 sans tiret final", () => {\n  const s = slugify("The quick brown fox jumps over the lazy dog");\n  assert.ok(s.length <= 20, \`trop long: \${s}\`);\n  assert.ok(!s.endsWith("-"));\n  assert.equal(s, "the-quick-brown-fox");\n});\n`;
fs.writeFileSync(path.join(wtPath, "test", "acceptance.test.js"), accept);
ledger.push({ step: "test d'acceptation (écrit par Claude)", tokens: tok(accept) });
t = sh(wtPath, process.execPath, ["--test"]);
const failLines = t.out.split("\n").filter((l) => /not ok|AssertionError|trop long|expected|actual|# fail/.test(l)).slice(0, 20).join("\n");
log(`tests avec acceptation : code ${t.code}`);
if (t.code === 0) log("(le test d'acceptation passe déjà : codex_fix sera tout de même exercé)");

// ---------- 5. Itérer ----------
const report = `# Échec de vérification (job ${id})\n\nTest qui échoue : test/acceptance.test.js « slugify: longueur max 20 sans tiret final ».\n\n\`\`\`\n${failLines || "(passe déjà) — exigence : longueur max 20, coupe sur une frontière de mot, sans tiret final"}\n\`\`\`\n\nHypothèse : slugify ne limite pas la longueur. Ajouter un paramètre optionnel maxLength (défaut 20) qui coupe sur une frontière de mot sans tiret final, et un test unitaire dans test/strings.test.js. Ne modifie pas test/acceptance.test.js.\n`;
const reportPath = path.join(repo, ".codex-orch", "reports", `${id}-1.md`);
fs.mkdirSync(path.dirname(reportPath), { recursive: true });
fs.writeFileSync(reportPath, report);
ledger.push({ step: "rapport d'échec (écrit par Claude)", tokens: tok(report) });
log(await call("codex_fix", { job_id: id, failure_report_path: reportPath }));
const st2 = await waitDone(id);
const sum2 = await call("codex_result", { job_id: id });
log("summary après fix:\n" + sum2);
t = sh(wtPath, process.execPath, ["--test"]);
log(`tests après fix : code ${t.code}`);
if (t.code !== 0 || !/ done /.test(st2)) {
  log(t.out.split("\n").slice(-25).join("\n"));
  throw new Error("échec après fix");
}
const risky = await call("codex_result", { job_id: id, mode: "diff", files: ["src/strings.js"] });

// ---------- 6. Valider ----------
const jobJson = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".cache", "codex-orch", "jobs", id, "job.json"), "utf8"));
const finalDiff = sh(wtPath, "git", ["diff", `${jobJson.baseCommit}..HEAD`]).out;
log(await call("codex_merge", { job_id: id }));
log("git log main :\n" + git("log", "--oneline", "-3"));
log("main tests : code " + sh(repo, process.execPath, ["--test"]).code);
await client.close();

// ---------- Mesure ----------
const claudeTotal = ledger.reduce((a, b) => a + b.tokens, 0);
const srcRead = tok(fs.readFileSync(path.join(repo, "src", "strings.js"), "utf8")) + tok(fs.readFileSync(path.join(repo, "test", "strings.test.js"), "utf8"));
const soloEstimate = srcRead + tok(finalDiff) * 2 + tok(spec) / 2; // lire les fichiers + écrire le code (2 passes : écriture + correction)
const u = jobJson.usage;
const out = {
  job: id,
  runs: jobJson.runs.map((r) => ({ kind: r.kind, outcome: r.outcome, resumed: r.resumed, model: r.model, usage: r.usage })),
  codexUsage: u,
  claudeLedger: ledger,
  claudeTotalTokens: claudeTotal,
  finalDiffTokens: tok(finalDiff),
  soloEstimateTokens: Math.round(soloEstimate),
  riskyDiffTokens: tok(risky),
};
fs.writeFileSync(path.join(base, "e2e-report.json"), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
