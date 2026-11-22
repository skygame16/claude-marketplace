import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readCodexLimits, refreshCodexLimits, readClaudeLimits } from "../src/usage.ts";
import { isAlive } from "../src/codex-runner.ts";
import { tempDir } from "./tmp.ts";

const FAKE = fileURLToPath(new URL("./fixtures/fake-app-server.mjs", import.meta.url));
const NOW = Date.parse("2026-11-14T09:00:00Z");
const tmp = () => tempDir("codex-orch-usage-");
const event = (used = 68, reset = NOW / 1000 + 3600) => JSON.stringify({
  timestamp: "2026-11-14T08:55:00.000Z", type: "event_msg", payload: { type: "token_count", rate_limits: {
    limit_id: "codex", primary: { used_percent: used, window_minutes: 300, resets_at: reset },
    secondary: { used_percent: 41, window_minutes: 10080, resets_at: NOW / 1000 + 86400 }, plan_type: "plus",
  } },
});

test("rollouts : dernière ligne valide du fichier le plus récent, timestamp et fenêtres", () => {
  const dir = tmp();
  const day = path.join(dir, "2026", "11", "14");
  fs.mkdirSync(day, { recursive: true });
  const old = path.join(day, "rollout-old.jsonl"), recent = path.join(day, "rollout-recent.jsonl");
  fs.writeFileSync(old, event(1));
  fs.utimesSync(old, new Date(NOW - 10000), new Date(NOW - 10000));
  fs.writeFileSync(recent, [event(4), event(), JSON.stringify({ type: "event_msg", payload: { type: "token_count", rate_limits: null } }), '{"truncated":'].join("\n"));
  const value = readCodexLimits({ sessionsDir: dir, now: NOW })!;
  assert.equal(value.source, "codex-rollout");
  assert.equal(value.observedAt, "2026-11-14T08:55:00.000Z");
  assert.equal(value.planType, "plus");
  assert.deepEqual(value.primary, { usedPercent: 68, windowMinutes: 300, resetsAt: NOW / 1000 + 3600, reset: false });
  assert.equal(value.secondary?.windowMinutes, 10080);
  assert.equal(value.secondary?.usedPercent, 41);
});

test("cache par dossier 30 s et recalcul des resets, sans mutation par l'appelant", () => {
  const dir = tmp(), file = path.join(dir, "rollout-cache.jsonl");
  fs.writeFileSync(file, event(68, NOW / 1000 + 1));
  const first = readCodexLimits({ sessionsDir: dir, now: NOW })!;
  first.primary!.usedPercent = 99;
  fs.writeFileSync(file, event(12));
  const cached = readCodexLimits({ sessionsDir: dir, now: NOW + 2000 })!;
  assert.equal(cached.primary?.reset, true);
  assert.equal(cached.primary?.usedPercent, 0);
  assert.equal(readCodexLimits({ sessionsDir: dir, now: NOW + 31000 })?.primary?.usedPercent, 12);
  assert.equal(readCodexLimits({ sessionsDir: tmp(), now: NOW }), null);
});

test("fichier tronqué ignoré ; seuls les rollouts sous sessionsDir sont ouverts", (t) => {
  const root = tmp(), dir = path.join(root, "sessions");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(root, "auth.json"), "secret");
  fs.writeFileSync(path.join(root, "rollout-outside.jsonl"), event(99));
  fs.writeFileSync(path.join(dir, "auth.json"), event(99));
  const old = path.join(dir, "rollout-old.jsonl");
  fs.writeFileSync(old, event(23));
  fs.utimesSync(old, new Date(NOW - 1000), new Date(NOW - 1000));
  fs.writeFileSync(path.join(dir, "rollout-truncated.jsonl"), '{"type":"event_msg"');
  const opened: string[] = [];
  const open = fs.openSync;
  t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
    opened.push(String(args[0]));
    return open(...args);
  });
  assert.equal(readCodexLimits({ sessionsDir: dir, now: NOW })?.primary?.usedPercent, 23);
  assert.equal(opened.length, 2);
  assert.ok(opened.every((file) => file.startsWith(dir + path.sep) && path.basename(file).startsWith("rollout-")));
});

test("au plus 20 fichiers et 64 Kio par fichier ; défaut CODEX_HOME/sessions", (t) => {
  const root = tmp(), dir = path.join(root, "sessions");
  fs.mkdirSync(dir);
  for (let i = 0; i < 21; i++) {
    const file = path.join(dir, `rollout-${i}.jsonl`);
    fs.writeFileSync(file, i === 0 ? event() : "invalid\n");
    fs.utimesSync(file, new Date(NOW + i * 1000), new Date(NOW + i * 1000));
  }
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = root;
  t.after(() => { if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous; });
  assert.equal(readCodexLimits({ now: NOW }), null);
  const tailDir = tmp();
  fs.writeFileSync(path.join(tailDir, "rollout-large.jsonl"), event() + "\n" + "x".repeat(70000) + "\n");
  assert.equal(readCodexLimits({ sessionsDir: tailDir, now: NOW }), null);
});

test("rollouts : jours de plus de 8 jours ignorés, session reprise dans un jour plus ancien lue", (t) => {
  const dir = tmp();
  t.after(() => {
    assert.equal(path.dirname(dir), path.resolve(os.tmpdir()));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  for (const date of ["2026/10/31", "2026/11/12", "2026/11/14"]) {
    const day = path.join(dir, ...date.split("/"));
    fs.mkdirSync(day, { recursive: true });
    for (let i = 0; i < 25; i++) fs.writeFileSync(path.join(day, `rollout-${String(i).padStart(2, "0")}.jsonl`), "invalid\n");
  }
  // Session commencée le 12, reprise aujourd'hui : son fichier est le plus récent.
  const resumed = path.join(dir, "2026", "11", "12", "rollout-24.jsonl");
  fs.writeFileSync(resumed, event(77));
  fs.utimesSync(resumed, new Date(Date.now() + 60_000), new Date(Date.now() + 60_000));
  const folders: string[] = [];
  const readdir = fs.readdirSync;
  t.mock.method(fs, "readdirSync", (...args: Parameters<typeof fs.readdirSync>) => {
    folders.push(path.relative(dir, String(args[0])));
    return readdir(...args);
  });
  assert.equal(readCodexLimits({ sessionsDir: dir, now: NOW })?.primary?.usedPercent, 77);
  assert.ok(!folders.includes(path.join("2026", "10", "31")));
});

test("Claude : lecture nullable, resets recalculés et fichiers invalides", () => {
  const home = tmp(), file = path.join(home, "claude-limits.json");
  assert.equal(readClaudeLimits(home), null);
  fs.writeFileSync(file, JSON.stringify({ source: "claude-statusline", observedAt: new Date(NOW).toISOString(), planType: null,
    primary: { usedPercent: 80, windowMinutes: 300, resetsAt: NOW / 1000, reset: false }, secondary: null }));
  assert.deepEqual(readClaudeLimits(home, NOW)?.primary, { usedPercent: 0, windowMinutes: 300, resetsAt: NOW / 1000, reset: true });
  assert.equal(readClaudeLimits(home, NOW)?.secondary, null);
  fs.writeFileSync(file, "invalid");
  assert.equal(readClaudeLimits(home), null);
});

test("app-server : protocole exact, environnement nettoyé, cache 5 min et processus arrêté", async (t) => {
  const record = path.join(tmp(), "rpc.jsonl");
  const saved = { ...process.env };
  Object.assign(process.env, { FAKE_LIMITS_RECORD: record, FAKE_LIMITS_MODE: "ok", OPENAI_API_KEY: "fake-key", CODEX_API_KEY: "fake-key" });
  t.after(() => { for (const key of ["FAKE_LIMITS_RECORD", "FAKE_LIMITS_MODE", "OPENAI_API_KEY", "CODEX_API_KEY"]) {
    if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
  } });
  const [value, simultaneous] = await Promise.all([
    refreshCodexLimits({ codexBin: FAKE, now: NOW, timeoutMs: 5000 }),
    refreshCodexLimits({ codexBin: FAKE, now: NOW, timeoutMs: 5000 }),
  ]);
  assert.deepEqual(value, simultaneous);
  assert.equal(value?.source, "codex-app-server");
  assert.equal(value?.primary?.usedPercent, 68);
  assert.equal(value?.primary?.windowMinutes, 300);
  assert.equal(value?.secondary?.windowMinutes, 10080);
  assert.equal(value?.planType, "plus");
  assert.equal(value?.observedAt, new Date(NOW).toISOString());
  const lines = fs.readFileSync(record, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(lines.length, 4);
  assert.ok(!lines[0].envKeys.some((key: string) => ["OPENAI_API_KEY", "CODEX_API_KEY"].includes(key.toUpperCase())));
  assert.deepEqual(await refreshCodexLimits({ codexBin: "absent", now: NOW + 299999 }), value);
  assert.equal(fs.readFileSync(record, "utf8").trim().split("\n").length, 4);
  for (let i = 0; i < 30 && isAlive(lines[0].pid); i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(isAlive(lines[0].pid), false);
});

test("app-server : expiration, erreurs, fenêtres nulles et échec de lancement", async (t) => {
  const previous = process.env.FAKE_LIMITS_MODE;
  t.after(() => { if (previous === undefined) delete process.env.FAKE_LIMITS_MODE; else process.env.FAKE_LIMITS_MODE = previous; });
  process.env.FAKE_LIMITS_MODE = "hang";
  assert.equal(await refreshCodexLimits({ codexBin: FAKE, now: NOW + 300000, timeoutMs: 100 }), null);
  process.env.FAKE_LIMITS_MODE = "nullable";
  const nullable = await refreshCodexLimits({ codexBin: FAKE, now: NOW + 600000, timeoutMs: 5000 });
  assert.equal(nullable?.primary, null);
  assert.equal(nullable?.secondary, null);
  process.env.FAKE_LIMITS_MODE = "error";
  assert.equal(await refreshCodexLimits({ codexBin: FAKE, now: NOW + 900000, timeoutMs: 5000 }), null);
  assert.equal(await refreshCodexLimits({ codexBin: path.join(tmp(), "missing.exe"), now: NOW + 1200000, timeoutMs: 100 }), null);
});

test("rollouts : sans activité récente, le dernier relevé ancien reste lu", (t) => {
  const dir = tmp();
  t.after(() => {
    assert.equal(path.dirname(dir), path.resolve(os.tmpdir()));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const day = path.join(dir, "2026", "10", "01");
  fs.mkdirSync(day, { recursive: true });
  fs.writeFileSync(path.join(day, "rollout-old.jsonl"), event(55));
  assert.equal(readCodexLimits({ sessionsDir: dir, now: NOW })?.primary?.usedPercent, 55);
});
