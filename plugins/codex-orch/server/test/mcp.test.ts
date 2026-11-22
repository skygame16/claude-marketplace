// Test du serveur MCP construit (dist/index.js) via un vrai client stdio.
// Vérifie le budget de tokens de chaque réponse d'outil (hors mode full).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { estimateTokens } from "../src/summarize.ts";
import { tempDir } from "./tmp.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(HERE, "fixtures", "fake-codex.mjs");
const DIST = path.join(HERE, "..", "dist", "index.js");
const BUDGET = 1500;

let client: Client;
let repo: string;
let home: string;

function g(cwd: string, ...args: string[]) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
}

async function call(name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
  const text = r.content.map((c) => c.text).join("\n");
  return { text, isError: !!r.isError };
}

async function budgeted(name: string, args: Record<string, unknown>) {
  const r = await call(name, args);
  assert.ok(estimateTokens(r.text) <= BUDGET, `${name} dépasse le budget : ${estimateTokens(r.text)} tokens`);
  return r;
}

before(async () => {
  assert.ok(fs.existsSync(DIST), "lancez `npm run build` avant les tests MCP");
  home = tempDir("codex-orch-mcp-");
  repo = tempDir("codex-orch-mcprepo-");
  g(repo, "init", "-q", "-b", "main");
  g(repo, "config", "user.email", "t@t");
  g(repo, "config", "user.name", "t");
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  g(repo, "add", ".");
  g(repo, "commit", "-qm", "init");
  fs.writeFileSync(path.join(repo, "spec.md"), "# spec\n");
  // Gros fichier pour éprouver le budget du mode diff.
  const big = Array.from({ length: 4000 }, (_, i) => `ligne ${i} ${"x".repeat(60)}`).join("\n");
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    CODEX_ORCH_HOME: home,
    CODEX_ORCH_CLAUDE_USAGE: "off",
    CODEX_ORCH_CODEX_BIN: FAKE,
    CODEX_ORCH_CLAUDE_BIN: path.join(HERE, "fixtures", "fake-claude.mjs"),
    FAKE_CLAUDE_PID: String(process.pid),
    CODEX_ORCH_RULES_DIR: path.join(home, "rules"),
    FAKE_CODEX_MODE: "success",
    FAKE_CODEX_WRITE: `big.txt=${big}`,
  };
  client = new Client({ name: "test", version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [DIST], env, stderr: "ignore" }));
});

after(async () => {
  await client?.close();
});

test("liste des outils", async () => {
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  const fix = tools.find((t) => t.name === "codex_fix")!;
  assert.ok(!fix.inputSchema.required?.includes("failure_report_path"));
  assert.deepEqual(names, [
    "codex_cancel", "codex_check", "codex_dashboard", "codex_dashboard_service", "codex_discard", "codex_fix", "codex_implement",
    "codex_install_rules", "codex_install_statusline", "codex_merge", "codex_result", "codex_status", "codex_wait",
  ]);
});

test("cycle MCP complet sous budget", async () => {
  const chk = await budgeted("codex_check", {});
  assert.match(chk.text, /0\.169\.0/);
  assert.match(chk.text, /Logged in using ChatGPT/);

  const refused = await budgeted("codex_install_rules", { user_confirmed: false });
  assert.match(refused.text, /accord/);
  for (const action of ["install", "uninstall"]) {
    const service = await budgeted("codex_dashboard_service", { action });
    assert.match(service.text, /Refusé.*accord/);
  }

  const ultra = await call("codex_implement", { spec_path: "spec.md", workdir: repo, effort: "ultra" });
  assert.ok(ultra.isError);

  const impl = await budgeted("codex_implement", { spec_path: "spec.md", workdir: repo });
  assert.match(impl.text, /palier standard \(.*effort .*\), timeout 20 min/);
  assert.match(impl.text, /worktree: /);
  assert.match(impl.text, /branche: /);
  assert.match(impl.text, /node ".*wait\.js"/);
  assert.doesNotMatch(impl.text, /Ne lisez pas|Ne surveillez pas|run_in_background|ou appelez/);
  const id = /job_id: (\S+)/.exec(impl.text)![1];
  let st = "";
  for (let i = 0; i < 100; i++) {
    st = (await budgeted("codex_status", { job_id: id })).text;
    if (!/queued|running/.test(st)) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.match(st, / done /);
  const jobDir = path.join(home, "jobs", id);
  const noReport = await budgeted("codex_fix", { job_id: id });
  assert.equal(noReport.isError, true);
  assert.match(noReport.text, /failure_report_path est obligatoire pour un job done/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(jobDir, "job.json"), "utf8")).claudePid, process.pid);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(jobDir, "session.json"), "utf8")), { id: "session-a", name: "Travail", pid: process.pid });

  const sum = await budgeted("codex_result", { job_id: id });
  assert.ok(sum.text.split("\n").length <= 30);
  assert.match(sum.text, /big\.txt/);

  const diff = await budgeted("codex_result", { job_id: id, mode: "diff", files: ["big.txt"] });
  assert.match(diff.text, /tronqué/);

  const full = await call("codex_result", { job_id: id, mode: "full" });
  assert.match(full.text, /thread\.started/);

  const report = path.join(repo, "report.md");
  fs.writeFileSync(report, "Réparer le test ciblé");
  const fixed = await budgeted("codex_fix", { job_id: id, failure_report_path: report });
  assert.match(fixed.text, /palier standard/);
  assert.match(fixed.text, /timeout 20 min/);
  assert.match(fixed.text, /worktree: /);
  assert.match(fixed.text, /branche: /);
  assert.match(fixed.text, /node ".*wait\.js"/);
  assert.doesNotMatch(fixed.text, /Attente sans tokens|ou codex_wait/);
  await budgeted("codex_wait", { job_ids: [id], timeout_sec: 30 });

  await budgeted("codex_status", {});
  const m = await budgeted("codex_merge", { job_id: id });
  assert.match(m.text, /Fusion locale effectuée/);
  assert.ok(fs.existsSync(path.join(repo, "big.txt")));

  const unknown = await call("codex_status", { job_id: "nope" });
  assert.ok(unknown.isError);
});
