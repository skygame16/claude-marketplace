import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readClaudeLimits } from "../src/usage.ts";
import { tempDir } from "./tmp.ts";

const SCRIPT = fileURLToPath(new URL("../src/statusline-main.ts", import.meta.url));
const BUILT = fileURLToPath(new URL("../dist/statusline.js", import.meta.url));
const CHAIN = fileURLToPath(new URL("./fixtures/fake-statusline-chain.mjs", import.meta.url));
const tmp = () => tempDir("codex-orch-statusline-");
function run(home: string, input: string, script = SCRIPT, extra: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [script], { input, encoding: "utf8", timeout: 10000,
    env: { ...process.env, CODEX_ORCH_HOME: home, CODEX_ORCH_EFFORT: "high", ...extra }, windowsHide: true });
}
function example() {
  return {
    session_id: "session-123", session_name: "Mon projet", model: { id: "claude-sonnet", display_name: "Claude Sonnet" },
    cwd: "/fallback", workspace: { current_dir: "/project" }, transcript_path: "/transcript.jsonl",
    rate_limits: { five_hour: { used_percentage: 23, resets_at: Math.floor(Date.now() / 1000) + 3600 },
      seven_day: { used_percentage: 41, resets_at: Math.floor(Date.now() / 1000) + 86400 } },
  };
}

test("stdin Claude : écriture atomique des sessions et quotas, sortie sur une ligne", () => {
  const home = tmp(), input = example();
  const result = run(home, JSON.stringify(input));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^5h 23% · 7j 41% · reset \d{2}:\d{2}\r?\n$/);
  const dir = path.join(home, "claude", "sessions");
  const session = JSON.parse(fs.readFileSync(path.join(dir, "session-123.json"), "utf8"));
  assert.deepEqual(session, {
    sessionId: input.session_id, sessionName: input.session_name, model: "Claude Sonnet", modelId: "claude-sonnet",
    cwd: "/project", transcriptPath: input.transcript_path, rateLimits: input.rate_limits, updatedAt: session.updatedAt,
  });
  assert.ok(Number.isFinite(Date.parse(session.updatedAt)));
  assert.deepEqual(fs.readdirSync(dir), ["session-123.json"]);
  const limits = readClaudeLimits(home)!;
  assert.equal(limits.source, "claude-statusline");
  assert.equal(limits.planType, null);
  assert.equal(limits.primary?.usedPercent, 23);
  assert.equal(limits.primary?.windowMinutes, 300);
  assert.equal(limits.secondary?.windowMinutes, 10080);
  assert.equal(limits.observedAt, session.updatedAt);
  assert.deepEqual(fs.readdirSync(home).sort(), ["claude", "claude-limits.json"]);
  input.rate_limits.five_hour.used_percentage = 30;
  assert.equal(run(home, JSON.stringify(input)).status, 0);
  assert.equal(readClaudeLimits(home)?.primary?.usedPercent, 30);
});

test("sans quotas, fenêtre partielle, stdin invalide et erreurs : code 0", () => {
  for (const input of ["invalid", "", "null", "{}", JSON.stringify({ session_id: "no-quota", cwd: "/project" })]) {
    const home = tmp(), result = run(home, input);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "codex-orch");
    assert.equal(fs.existsSync(path.join(home, "claude-limits.json")), false);
  }
  const home = tmp();
  assert.match(run(home, JSON.stringify({ rate_limits: { seven_day: { used_percentage: 12 } } })).stdout, /^7j 12%/);
  assert.equal(readClaudeLimits(home)?.primary, null);
  assert.equal(readClaudeLimits(home)?.secondary?.resetsAt, null);
  const blocked = path.join(tmp(), "file");
  fs.writeFileSync(blocked, "not a directory");
  assert.equal(run(blocked, JSON.stringify(example())).status, 0);
  const invalidConfig = run(tmp(), "{}", SCRIPT, { CODEX_ORCH_EFFORT: "ultra" });
  assert.equal(invalidConfig.status, 0);
  assert.equal(invalidConfig.stdout.trim(), "codex-orch");
});

test("quota absent conservé, reset passé à zéro, identifiant de session sûr", () => {
  const home = tmp(), input = example();
  input.rate_limits.five_hour.resets_at = Math.floor(Date.now() / 1000) - 1;
  assert.match(run(home, JSON.stringify(input)).stdout, /^5h 0% · 7j 41%\r?\n$/);
  const file = path.join(home, "claude-limits.json"), previous = fs.readFileSync(file, "utf8");
  assert.equal(JSON.parse(previous).primary.reset, true);
  assert.equal(run(home, JSON.stringify({ session_id: "../escape" })).status, 0);
  assert.equal(fs.existsSync(path.join(home, "claude", "escape.json")), false);
  assert.equal(fs.readFileSync(file, "utf8"), previous);
});

test("chaînage shell : même stdin, sortie préfixée, délai de 3 s", () => {
  const home = tmp();
  const command = `"${process.execPath}" "${CHAIN}"`;
  fs.writeFileSync(path.join(home, "statusline-chain.json"), JSON.stringify({ command }));
  const result = run(home, JSON.stringify(example()));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^chaîne session-123 \| 5h 23%/);
  fs.writeFileSync(path.join(home, "statusline-chain.json"), JSON.stringify({ command: command + " --hang" }));
  const started = Date.now(), timeout = run(home, "{}");
  assert.equal(timeout.status, 0, timeout.stderr);
  assert.equal(timeout.stdout.trim(), "codex-orch");
  assert.ok(Date.now() - started < 7000);
});

test("entrée compilée statusline.js utilisable", { skip: !fs.existsSync(BUILT) }, () => {
  const home = tmp(), result = run(home, JSON.stringify(example()), BUILT);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^5h 23%/);
  assert.equal(readClaudeLimits(home)?.primary?.usedPercent, 23);
});
