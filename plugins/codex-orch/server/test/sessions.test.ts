import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findClaudeBin, listClaudeSessions, sessionForPid, readClaudeTranscript, renewsCredentials } from "../src/sessions.ts";
import { tempDir } from "./tmp.ts";

const FAKE = fileURLToPath(new URL("./fixtures/fake-claude.mjs", import.meta.url));
function setup(t: TestContext): { home: string; dir: string } {
  const home = tempDir("codex-orch-sessions-");
  const dir = path.join(home, "claude", "sessions");
  fs.mkdirSync(dir, { recursive: true });
  t.mock.method(os, "homedir", () => path.join(home, "user"));
  return { home, dir };
}
function env(t: TestContext, values: NodeJS.ProcessEnv): void {
  for (const [key, value] of Object.entries(values)) {
    const previous = process.env[key];
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
}

test("résolution : surcharge explicite et PATH", (t) => {
  const { home } = setup(t);
  assert.equal(findClaudeBin({ CODEX_ORCH_CLAUDE_BIN: FAKE }), FAKE);
  assert.equal(findClaudeBin({ PATH: home }), undefined);
  const bin = path.join(home, process.platform === "win32" ? "claude.exe" : "claude");
  fs.writeFileSync(bin, "fake");
  fs.chmodSync(bin, 0o755);
  assert.equal(findClaudeBin({ PATH: home }), bin);
});

test("Windows : version semver la plus haute, puis installation la plus récente", { skip: process.platform !== "win32" }, (t) => {
  const { home } = setup(t);
  const make = (install: string, version: string, mtime: number) => {
    const bin = path.join(home, "Claude-Data", install, "claude-code", version, "x64", "claude.exe");
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, "fake");
    fs.utimesSync(bin, mtime, mtime);
    return bin;
  };
  make("a", "1.9.0", 1000);
  make("a", "1.10.0-beta.1", 2000);
  make("a", "1.10.0", 1000);
  const latest = make("b", "1.10.0", 2000);
  assert.equal(findClaudeBin({ LOCALAPPDATA: home, PATH: "" }), latest);
});

test("agents --json : fusion modèle, sessionForPid, cache 30 s avant résolution et copie du résultat", async (t) => {
  const { home, dir } = setup(t);
  const record = path.join(home, "calls.txt");
  env(t, { CODEX_ORCH_CLAUDE_BIN: FAKE, FAKE_CLAUDE_MODE: "ok", FAKE_CLAUDE_RECORD: record, CODEX_ORCH_HOME: home });
  fs.writeFileSync(path.join(dir, "session-a.json"), JSON.stringify({ model: "Claude Sonnet" }));
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  const [sessions, concurrent] = await Promise.all([listClaudeSessions(home), listClaudeSessions(home)]);
  assert.deepEqual(sessions, concurrent);
  assert.deepEqual(sessions[0], {
    pid: 1234, sessionId: "session-a", name: "Travail", cwd: "/demo", status: "working", kind: "interactive",
    startedAt: "2026-11-14T08:00:00Z", model: "Claude Sonnet",
  });
  assert.equal(sessions[1].model, null);
  sessions[0].model = "mutated";
  assert.equal((await sessionForPid(home, 1234))?.model, "Claude Sonnet");
  assert.equal(await sessionForPid(home, 9999), undefined);
  assert.equal(fs.readFileSync(record, "utf8"), "call\n");
  const exists = fs.existsSync;
  const checks: string[] = [];
  t.mock.method(fs, "existsSync", (...args: Parameters<typeof fs.existsSync>) => {
    checks.push(String(args[0]));
    return exists(...args);
  });
  t.mock.method(Date, "now", () => now + 10001);
  await listClaudeSessions(home);
  assert.equal(fs.readFileSync(record, "utf8"), "call\n");
  assert.equal(checks.length, 0, "cache vérifié avant même de vérifier le binaire");
  t.mock.method(Date, "now", () => now + 30000);
  await listClaudeSessions(home);
  assert.equal(fs.readFileSync(record, "utf8"), "call\ncall\n");
  assert.ok(checks.includes(FAKE));
});

test("binaire Claude : résolution conservée tant que le fichier existe, renouvelée après disparition", async (t) => {
  const { home } = setup(t);
  const replacement = path.join(home, "replacement.mjs"), record = path.join(home, "calls.txt");
  fs.copyFileSync(FAKE, replacement);
  env(t, { CODEX_ORCH_CLAUDE_BIN: replacement, FAKE_CLAUDE_MODE: "ok", FAKE_CLAUDE_RECORD: record });
  const exists = fs.existsSync;
  let vanished = false;
  const checked: string[] = [];
  t.mock.method(fs, "existsSync", (...args: Parameters<typeof fs.existsSync>) => {
    checked.push(String(args[0]));
    return vanished && String(args[0]) === FAKE ? false : exists(...args);
  });
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  await listClaudeSessions(home);
  assert.ok(checked.includes(FAKE), "la nouvelle variable ne remplace pas un binaire encore présent");
  vanished = true; now += 30_000; checked.length = 0;
  await listClaudeSessions(home);
  assert.ok(checked.includes(FAKE));
  now += 30_000; checked.length = 0;
  await listClaudeSessions(home);
  assert.ok(checked.includes(replacement), "la résolution remplacée est conservée elle aussi");
  assert.equal(fs.readFileSync(record, "utf8"), "call\ncall\ncall\n");
});

test("modèle absent : dernière ligne assistant du transcript, limitée aux 64 Kio finaux", async (t) => {
  const { home } = setup(t);
  env(t, { FAKE_CLAUDE_MODE: "ok" });
  const projects = path.join(os.homedir(), ".claude", "projects", "demo");
  fs.mkdirSync(projects, { recursive: true });
  fs.writeFileSync(path.join(projects, "session-a.jsonl"), [
    JSON.stringify({ type: "assistant", message: { model: "old" } }), "x".repeat(70000),
    JSON.stringify({ type: "assistant", message: { model: "claude-sonnet-4" } }),
    JSON.stringify({ type: "user", message: { model: "ignored" } }), '{"truncated":',
  ].join("\n"));
  fs.writeFileSync(path.join(projects, "session-b.jsonl"), JSON.stringify({ type: "assistant", message: { model: "too-old" } }) + "\n" + "x".repeat(70000));
  const sessions = await listClaudeSessions(home, { bin: FAKE });
  assert.equal(sessions[0].model, "claude-sonnet-4");
  assert.equal(sessions[1].model, null);
});

test("binaire absent : repli sur fichiers récents seulement, sans PID inventé", async (t) => {
  const { home, dir } = setup(t);
  fs.writeFileSync(path.join(dir, "recent.json"), JSON.stringify({ sessionId: "recent", sessionName: "Édition", cwd: "/work", model: "Opus" }));
  const old = path.join(dir, "old.json");
  fs.writeFileSync(old, JSON.stringify({ sessionId: "old" }));
  fs.utimesSync(old, new Date(Date.now() - 16 * 60000), new Date(Date.now() - 16 * 60000));
  fs.writeFileSync(path.join(dir, "invalid.json"), "invalid");
  env(t, { CODEX_ORCH_CLAUDE_BIN: undefined, PATH: home, Path: home, LOCALAPPDATA: home, CODEX_ORCH_HOME: home });
  assert.deepEqual(await listClaudeSessions(home, { bin: path.join(home, "missing") }), [{
    pid: 0, sessionId: "recent", name: "Édition", cwd: "/work", status: "unknown", kind: null, startedAt: null, model: "Opus",
  }]);
});

test("échec, JSON invalide et expiration du binaire : repli local", async (t) => {
  for (const mode of ["fail", "invalid", "hang", "missing"]) {
    const { home, dir } = setup(t);
    env(t, { FAKE_CLAUDE_MODE: mode });
    fs.writeFileSync(path.join(dir, "session-a.json"), JSON.stringify({ sessionId: "session-a", model: "Sonnet" }));
    const sessions = await listClaudeSessions(home, { bin: mode === "missing" ? path.join(home, "missing.exe") : FAKE, timeoutMs: mode === "hang" ? 100 : 5000 });
    assert.equal(sessions.length, 1, mode);
    assert.equal(sessions[0].status, "unknown", mode);
    assert.equal(sessions[0].pid, 0, mode);
    assert.equal(sessions[0].model, "Sonnet", mode);
  }
});

test("transcript : dernier assistant, horodatage de dernière ligne, espaces, limite et confidentialité", (t) => {
  const { home } = setup(t);
  const projects = path.join(home, "projects"), dir = path.join(projects, "encoded-cwd");
  fs.mkdirSync(dir, { recursive: true });
  env(t, { CODEX_ORCH_CLAUDE_PROJECTS: projects });
  const content = "  Dernière\n réponse\t " + "x".repeat(200);
  fs.writeFileSync(path.join(dir, "activity.jsonl"), [
    JSON.stringify({ type: "assistant", timestamp: "2026-11-14T10:00:00Z", message: { model: "old", content: [{ type: "text", text: "ancien" }] } }),
    "invalide", JSON.stringify({ type: "assistant", timestamp: "2026-11-14T10:01:00Z", secret: "never exposed", message: { model: "claude-opus-5-5", content: [{ type: "thinking", thinking: "privé" }, { type: "text", text: content }, { type: "tool_use", input: "privé" }] } }),
    JSON.stringify({ type: "user", timestamp: "2026-11-14T10:02:00Z", message: { content: "private user input" } }), '{"type":',
  ].join("\n"));
  assert.deepEqual(readClaudeTranscript("activity"), {
    model: "claude-opus-5-5", lastActivityAt: "2026-11-14T10:02:00Z", lastAssistantText: content.replace(/\s+/g, " ").trim().slice(0, 160),
  });
  assert.deepEqual(readClaudeTranscript("missing"), {});
  assert.deepEqual(readClaudeTranscript("../activity"), {});
  const file = path.join(dir, "mtime.jsonl");
  fs.writeFileSync(file, 'invalid\n{"timestamp":"invalid"}\n');
  assert.deepEqual(readClaudeTranscript("mtime"), { lastActivityAt: fs.statSync(file).mtime.toISOString() });
});

test("transcript : lecture bornée à 64 Kio et cache de chemin 60 s, contenu toujours frais", (t) => {
  const { home } = setup(t);
  const projects = path.join(home, "projects"), first = path.join(projects, "first"), second = path.join(projects, "second");
  fs.mkdirSync(first, { recursive: true }); fs.mkdirSync(second);
  env(t, { CODEX_ORCH_CLAUDE_PROJECTS: projects });
  const file = path.join(first, "bounded.jsonl");
  fs.writeFileSync(file, JSON.stringify({ timestamp: "2000-01-01T00:00:00Z", type: "assistant", message: { content: [{ type: "text", text: "old" }] } }) + "\n" + "x".repeat(70000) + "\n" + JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "new" }] } }));
  const now = Date.now(); t.mock.method(Date, "now", () => now);
  const read = t.mock.method(fs, "readSync");
  assert.equal(readClaudeTranscript("bounded").lastAssistantText, "new");
  assert.equal((read.mock.calls[0].arguments as unknown[])[3], 65536);
  assert.notEqual(readClaudeTranscript("bounded").lastActivityAt, "2000-01-01T00:00:00Z");
  fs.appendFileSync(file, "\n" + JSON.stringify({ timestamp: "2026-11-14T10:03:00Z" }));
  assert.equal(readClaudeTranscript("bounded").lastActivityAt, "2026-11-14T10:03:00Z");
  fs.renameSync(file, path.join(second, "bounded.jsonl"));
  assert.deepEqual(readClaudeTranscript("bounded"), {});
  t.mock.method(Date, "now", () => now + 60001);
  assert.equal(readClaudeTranscript("bounded").lastAssistantText, "new");
});

test("agents waiting : motif optionnel borné et métadonnées du transcript", async (t) => {
  const { home } = setup(t);
  const projects = path.join(home, "projects"), dir = path.join(projects, "project");
  fs.mkdirSync(dir, { recursive: true });
  env(t, { FAKE_CLAUDE_MODE: "waiting", FAKE_CLAUDE_WAITING_FOR: "x".repeat(100), CODEX_ORCH_CLAUDE_PROJECTS: projects });
  fs.writeFileSync(path.join(dir, "session-a.jsonl"), JSON.stringify({ type: "assistant", timestamp: "2026-11-14T10:00:00Z", message: { content: [{ type: "text", text: "Confirmez ?" }] } }));
  const sessions = await listClaudeSessions(home, { bin: FAKE });
  assert.equal(sessions[0].status, "waiting");
  assert.equal(sessions[0].waitingFor, "x".repeat(80));
  assert.equal(sessions[0].lastActivityAt, "2026-11-14T10:00:00Z");
  assert.equal(sessions[0].lastAssistantText, "Confirmez ?");
  assert.equal(sessions[1].waitingFor, undefined);
});

test("transcript : résumé et question de fin de tour, effacée quand l'utilisateur répond", (t) => {
  const { home } = setup(t);
  const projects = path.join(home, "projects"), dir = path.join(projects, "encoded-cwd");
  fs.mkdirSync(dir, { recursive: true });
  env(t, { CODEX_ORCH_CLAUDE_PROJECTS: projects });
  const wrap = (input: object) => JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "mcp__ccd_turn__wrap_up", input }] } });
  const file = path.join(dir, "ask.jsonl");
  fs.writeFileSync(file, [
    wrap({ recap: "Version publiée.", ask: "On attaque la piste 4 ?" }),
    JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: "ok" }] } }),
    JSON.stringify({ type: "user", message: { content: "<task-notification>fini</task-notification>" } }),
  ].join("\n"));
  const info = readClaudeTranscript("ask");
  assert.equal(info.recap, "Version publiée.");
  assert.equal(info.pendingAsk, "On attaque la piste 4 ?");
  fs.appendFileSync(file, "\n" + JSON.stringify({ type: "user", message: { content: [{ type: "text", text: "Oui, piste 4" }] } }));
  const answered = readClaudeTranscript("ask");
  assert.equal(answered.pendingAsk, undefined);
  assert.equal(answered.recap, "Version publiée.");
  fs.appendFileSync(file, "\n" + wrap({ recap: "Piste 4 faite." }));
  assert.deepEqual([readClaudeTranscript("ask").recap, readClaudeTranscript("ask").pendingAsk], ["Piste 4 faite.", undefined]);
});

test("jeton Claude : seule une session de l'app de bureau identifiée laisse le tableau de bord renouveler", (t) => {
  const { home } = setup(t);
  const dir = path.join(home, "user", ".claude", "sessions");
  fs.mkdirSync(dir, { recursive: true });
  const write = (value: string) => fs.writeFileSync(path.join(dir, "42.json"), value);
  const session = { pid: 42, sessionId: "s1" };
  assert.equal(renewsCredentials(session), true, "fichier absent");
  write("{");
  assert.equal(renewsCredentials(session), true, "fichier illisible");
  write(JSON.stringify({ sessionId: "s1", entrypoint: "cli" }));
  assert.equal(renewsCredentials(session), true);
  write(JSON.stringify({ sessionId: "autre", entrypoint: "claude-desktop" }));
  assert.equal(renewsCredentials(session), true, "PID réutilisé");
  write(JSON.stringify({ sessionId: "s1", entrypoint: "claude-desktop" }));
  assert.equal(renewsCredentials(session), false);
});
