import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { createDashboardServer, TOKEN_HEADER } from "../src/dashboard.ts";
import { quotaOverview, recordQuota } from "../src/quota-history.ts";

test("overview : lecture seule, y compris au premier chargement de l'historique", (t) => {
  const home = fs.mkdtempSync(path.join(process.cwd(), "quota-test-"));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(home)), process.cwd());
    fs.rmSync(home, { recursive: true, force: true });
  });
  quotaOverview(home);
  assert.deepEqual(fs.readdirSync(home), []);
  // L'initialisation différée reste assurée par l'enregistreur.
  recordQuota(home, "claude", null);
  assert.deepEqual(fs.readdirSync(home), ["quota-history.jsonl"]);
});

test("GET /api/overview n'écrit pas l'historique ; le minuteur alimente les deux fournisseurs sans requête", async (t) => {
  const home = fs.mkdtempSync(path.join(process.cwd(), "quota-test-"));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(home)), process.cwd());
    fs.rmSync(home, { recursive: true, force: true });
  });
  t.mock.method(os, "homedir", () => home);
  const saved = { CODEX_HOME: process.env.CODEX_HOME, CODEX_ORCH_CLAUDE_BIN: process.env.CODEX_ORCH_CLAUDE_BIN };
  process.env.CODEX_HOME = home;
  process.env.CODEX_ORCH_CLAUDE_BIN = path.join(home, "missing-claude");
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const sessions = path.join(home, "sessions");
  fs.mkdirSync(sessions);
  const writeQuotas = (claude: number, codex: number) => {
    fs.writeFileSync(path.join(home, "claude-limits.json"), JSON.stringify({ source: "claude-api", observedAt: new Date(now).toISOString(),
      primary: { usedPercent: claude, windowMinutes: 300 }, secondary: { usedPercent: claude, windowMinutes: 10080 } }));
    fs.writeFileSync(path.join(sessions, "rollout-history.jsonl"), JSON.stringify({ timestamp: new Date(now).toISOString(), type: "event_msg",
      payload: { type: "token_count", rate_limits: { primary: { used_percent: codex, window_minutes: 300 }, secondary: { used_percent: codex, window_minutes: 10080 } } } }));
  };
  writeQuotas(10, 20);
  const interval = globalThis.setInterval;
  let sample: () => void = () => assert.fail("minuteur absent");
  let timer: NodeJS.Timeout | undefined;
  let unref = false;
  t.mock.method(globalThis, "setInterval", ((...args: Parameters<typeof setInterval>) => {
    // Seul l'échantillonnage des quotas (60 s) est observé ; les autres minuteurs passent tels quels.
    if (args[1] !== 60_000) return interval(...args);
    sample = () => args[0]();
    timer = interval(...args);
    const original = timer.unref.bind(timer);
    timer.unref = () => { unref = true; return original(); };
    return timer;
  }) as typeof setInterval);
  const clear = t.mock.method(globalThis, "clearInterval");
  const cfg = loadConfig({ CODEX_ORCH_HOME: home, CODEX_ORCH_CODEX_BIN: path.join(home, "missing-codex") });
  const server = createDashboardServer(cfg, { token: "history-test-token" });
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  assert.equal(unref, true);
  assert.equal(timer!.hasRef(), false);
  assert.equal(quotaOverview(home).history.claude["5h"].at(-1)![1], 10);
  assert.equal(quotaOverview(home).history.chatgpt["5h"].at(-1)![1], 20);
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/overview`;
  const historyFile = path.join(home, "quota-history.jsonl");
  const append = t.mock.method(fs, "appendFileSync");
  const rename = t.mock.method(fs, "renameSync");
  for (const [elapsed, claude, codex] of [[6 * 60_000, 30, 40], [3_600_000, 50, 60]]) {
    now += elapsed;
    writeQuotas(claude, codex);
    append.mock.resetCalls(); rename.mock.resetCalls();
    const before = fs.readFileSync(historyFile, "utf8");
    const mtime = fs.statSync(historyFile).mtimeMs;
    const response = await fetch(url, { headers: { [TOKEN_HEADER]: "history-test-token" } });
    assert.equal(response.status, 200);
    const body = await response.json() as any;
    assert.equal(body.mode, "local");
    assert.equal(body.user, null);
    assert.equal(body.claude.primary.usedPercent, claude);
    assert.equal(body.codex.primary.usedPercent, codex);
    assert.equal(append.mock.callCount(), 0);
    assert.equal(rename.mock.callCount(), 0);
    assert.equal(fs.readFileSync(historyFile, "utf8"), before);
    assert.equal(fs.statSync(historyFile).mtimeMs, mtime);
    // Le même relevé est enregistré par le minuteur, sans nouveau GET.
    sample();
    assert.equal(append.mock.callCount(), 4);
    const overview = quotaOverview(home);
    assert.equal(overview.history.claude["5h"].at(-1)![1], claude);
    assert.equal(overview.history.claude["7d"].at(-1)![1], claude);
    assert.equal(overview.history.chatgpt["5h"].at(-1)![1], codex);
    assert.equal(overview.history.chatgpt["7d"].at(-1)![1], codex);
  }
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  assert.ok(clear.mock.calls.some((call) => call.arguments[0] === timer));
});
