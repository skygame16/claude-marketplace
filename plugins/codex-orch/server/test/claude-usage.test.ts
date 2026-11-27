import { startOnAvailablePort } from "./available-port.ts";
import { assembleDashboard } from "../src/dashboard/assemble.mjs";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import {
  clearClaudeUsageThrottlesForTest, pollClaudeUsageOnce, readClaudeUsageStatus,
  startClaudeUsagePoller, type ClaudeUsageOptions,
} from "../src/claude-usage.ts";
import { readClaudeLimits } from "../src/usage.ts";
import { loadConfig } from "../src/config.ts";
import { createDashboardServer, TOKEN_HEADER } from "../src/dashboard.ts";
import { tempDir } from "./tmp.ts";

const NOW = Date.parse("2026-11-14T09:00:00Z");
const ACCESS = "secret-access-token-for-tests";
const REFRESH = "secret-refresh-token-for-tests";
const NEW_ACCESS = "secret-new-access-token-for-tests";
const NEW_REFRESH = "secret-new-refresh-token-for-tests";
const USAGE = "https://api.anthropic.com/api/oauth/usage";
const TOKEN = "https://platform.claude.com/v1/oauth/token";
const quotas = {
  five_hour: { utilization: 7.26, resets_at: "2026-11-14T18:19:59.865172+00:00" },
  seven_day: { utilization: 16.04, resets_at: "2026-11-19T09:59:59.865190+00:00" },
  extra: { access_token: ACCESS, email: "private@example.test" },
};
const renewed = { access_token: NEW_ACCESS, refresh_token: NEW_REFRESH, expires_in: 3600 };

function setup(t: TestContext) {
  const dir = tempDir("codex-orch-claude-usage-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, "state");
  const credentialsPath = path.join(dir, ".credentials.json");
  const document = {
    rootExtra: { keep: true },
    claudeAiOauth: {
      accessToken: ACCESS, refreshToken: REFRESH, expiresAt: NOW + 3600_000, refreshTokenExpiresAt: 0,
      scopes: ["user:inference", "user:profile"], subscriptionType: "pro", subscriptionTypeSource: "oauth", rateLimitTier: "tier", nestedExtra: { keep: 123 },
    },
  };
  const write = () => fs.writeFileSync(credentialsPath, JSON.stringify(document), { mode: 0o600 });
  write();
  const opts: ClaudeUsageOptions = { now: () => NOW, credentialsPath };
  return { dir, home, credentialsPath, document, write, opts, cfg: { home } };
}

function read(file: string): any { return JSON.parse(fs.readFileSync(file, "utf8")); }
function json(value: unknown, status = 200): Response { return new Response(JSON.stringify(value), { status }); }
function noSecrets(value: unknown) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  for (const secret of [ACCESS, REFRESH, NEW_ACCESS, NEW_REFRESH, "private@example.test"]) assert.ok(!text.includes(secret));
}
function status(home: string, expected: string) {
  const value = read(path.join(home, "claude-usage-status.json"));
  assert.deepEqual(Object.keys(value).filter((key) => key !== "loginExpiresAt" && key !== "throttledUntil").sort(), ["at", "message", "status"]);
  assert.equal(value.status, expected);
  assert.ok(Number.isFinite(Date.parse(value.at)));
  noSecrets(value);
  return value;
}
function fakeFetch(reply: (url: string, init: RequestInit) => Response | Promise<Response>): typeof fetch {
  return async (input, init) => {
    assert.equal(init?.redirect, "error");
    assert.ok(init.signal instanceof AbortSignal);
    return reply(String(input), init);
  };
}

test("succès : contrat exact, pourcentages, epoch, plan et aucun secret publié", async (t) => {
  const s = setup(t);
  const timeout = AbortSignal.timeout;
  const timeouts: number[] = [];
  t.mock.method(AbortSignal, "timeout", (ms: number) => { timeouts.push(ms); return timeout(ms); });
  let calls = 0;
  s.opts.fetch = fakeFetch((url, init) => {
    calls++;
    assert.equal(url, USAGE);
    assert.equal(init.method, "GET");
    assert.deepEqual(init.headers, { authorization: `Bearer ${ACCESS}`, "anthropic-beta": "oauth-2025-04-20", "user-agent": "codex-orch-usage" });
    return json(quotas);
  });
  assert.equal(await pollClaudeUsageOnce(s.cfg, s.opts), "ok");
  assert.equal(calls, 1);
  assert.deepEqual(timeouts, [15_000]);
  const snapshot = read(path.join(s.home, "claude-limits.json"));
  assert.deepEqual(snapshot, {
    source: "claude-api", observedAt: new Date(NOW).toISOString(), planType: "pro",
    primary: { usedPercent: 7.3, windowMinutes: 300, resetsAt: Math.floor(Date.parse(quotas.five_hour.resets_at) / 1000), reset: false },
    secondary: { usedPercent: 16, windowMinutes: 10080, resetsAt: Math.floor(Date.parse(quotas.seven_day.resets_at) / 1000), reset: false },
  });
  noSecrets(snapshot);
  status(s.home, "ok");
  assert.deepEqual(fs.readdirSync(s.home).sort(), ["claude-limits.json", "claude-usage-status.json"]);
});

test("fenêtres absentes ou nulles, plan absent et lecture de claude-api avec resets", async (t) => {
  const s = setup(t);
  delete (s.document.claudeAiOauth as Partial<typeof s.document.claudeAiOauth>).subscriptionType;
  s.write();
  for (const data of [{ five_hour: null }, {}]) {
    s.opts.fetch = fakeFetch(() => json(data));
    assert.equal(await pollClaudeUsageOnce(s.cfg, s.opts), "ok");
    assert.deepEqual(readClaudeLimits(s.home, NOW), { source: "claude-api", observedAt: new Date(NOW).toISOString(), planType: null, primary: null, secondary: null });
  }
  s.opts.fetch = fakeFetch(() => json(quotas));
  await pollClaudeUsageOnce(s.cfg, s.opts);
  const reset = readClaudeLimits(s.home, Date.parse("2026-11-20"));
  assert.equal(reset?.source, "claude-api");
  assert.equal(reset?.primary?.usedPercent, 0);
  assert.equal(reset?.secondary?.reset, true);
});

test("expiration proche : renouvellement exact, préservation des champs et sauvegarde privée", async (t) => {
  const s = setup(t);
  s.document.claudeAiOauth.expiresAt = NOW + 299_999;
  s.write();
  const original = fs.readFileSync(s.credentialsPath, "utf8");
  const calls: string[] = [];
  s.opts.fetch = fakeFetch((url, init) => {
    calls.push(url);
    if (url === TOKEN) {
      assert.equal(init.method, "POST");
      assert.equal(new Headers(init.headers).get("content-type"), "application/json");
      assert.deepEqual(JSON.parse(String(init.body)), { grant_type: "refresh_token", refresh_token: REFRESH,
        client_id: "9d1c250a-e61b-44d9-88ed-5944d1962f5e", scope: "user:inference user:profile" });
      return json({ ...renewed, refresh_token_expires_in: 86400, scope: "user:profile  user:inference" });
    }
    assert.equal(new Headers(init.headers).get("authorization"), `Bearer ${NEW_ACCESS}`);
    return json(quotas);
  });
  assert.equal(await pollClaudeUsageOnce(s.cfg, s.opts), "ok");
  assert.deepEqual(calls, [TOKEN, USAGE]);
  assert.deepEqual(read(s.credentialsPath), { ...s.document, claudeAiOauth: {
    ...s.document.claudeAiOauth, accessToken: NEW_ACCESS, refreshToken: NEW_REFRESH,
    expiresAt: NOW + 3600_000, refreshTokenExpiresAt: NOW + 86400_000, scopes: ["user:profile", "user:inference"],
  } });
  assert.equal(fs.readFileSync(`${s.credentialsPath}.codex-orch.bak`, "utf8"), original);
  assert.equal(fs.existsSync(`${s.credentialsPath}.codex-orch.lock`), false);
  assert.ok(!fs.readdirSync(s.dir).some((name) => name.endsWith(".tmp")));
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(s.credentialsPath).mode & 0o777, 0o600);
    assert.equal(fs.statSync(`${s.credentialsPath}.codex-orch.bak`).mode & 0o777, 0o600);
  }
  noSecrets(read(path.join(s.home, "claude-limits.json")));
});

test("renouvellement : champs facultatifs conservés et sauvegarde créée une seule fois", async (t) => {
  const s = setup(t);
  s.document.claudeAiOauth.expiresAt = NOW;
  s.write();
  const original = fs.readFileSync(s.credentialsPath, "utf8");
  let at = NOW;
  s.opts.now = () => at;
  s.opts.fetch = fakeFetch((url) => url === TOKEN ? json({ access_token: NEW_ACCESS, expires_in: 3600 }) : json(quotas));
  for (let i = 0; i < 2; i++) {
    assert.equal(await pollClaudeUsageOnce(s.cfg, s.opts), "ok");
    const saved = read(s.credentialsPath).claudeAiOauth;
    assert.equal(saved.refreshToken, REFRESH);
    assert.equal(saved.refreshTokenExpiresAt, 0);
    assert.deepEqual(saved.scopes, s.document.claudeAiOauth.scopes);
    assert.equal(saved.expiresAt, at + 3600_000);
    assert.equal(fs.readFileSync(`${s.credentialsPath}.codex-orch.bak`, "utf8"), original);
    at += 3600_000;
  }
});

test("refus 400 : aucun écrasement, corps ignoré, message générique et pause 15 minutes", async (t) => {
  const s = setup(t);
  s.document.claudeAiOauth.expiresAt = NOW;
  s.write();
  const original = fs.readFileSync(s.credentialsPath, "utf8");
  let at = NOW, calls = 0;
  s.opts.now = () => at;
  s.opts.fetch = fakeFetch(() => {
    calls++;
    const response = json({ message: ACCESS, refresh_token: REFRESH }, 400);
    response.json = async () => { assert.fail("le corps d'un refus ne doit pas être lu"); };
    return response;
  });
  assert.equal(await pollClaudeUsageOnce(s.cfg, s.opts), "expired");
  assert.equal(status(s.home, "expired").message, "Renouvellement refusé (HTTP 400)");
  assert.equal(fs.readFileSync(s.credentialsPath, "utf8"), original);
  assert.equal(fs.existsSync(`${s.credentialsPath}.codex-orch.bak`), false);
  assert.equal(fs.existsSync(`${s.credentialsPath}.codex-orch.lock`), false);
  at += 15 * 60_000 - 1;
  assert.equal(await pollClaudeUsageOnce(s.cfg, s.opts), "expired");
  assert.equal(calls, 1);
  at++;
  assert.equal(await pollClaudeUsageOnce(s.cfg, s.opts), "expired");
  assert.equal(calls, 2);
});

test("réponses OAuth incomplètes ou invalides : identifiants et sauvegarde intacts", async (t) => {
  for (const body of [null, {}, { expires_in: 3600 }, { access_token: NEW_ACCESS },
    { access_token: NEW_ACCESS, expires_in: 0 }, { ...renewed, expires_in: "3600" },
    { ...renewed, refresh_token: null }, { ...renewed, scope: [] },
    { ...renewed, refresh_token_expires_in: -1 }, "invalid-json"]) {
    const s = setup(t);
    s.document.claudeAiOauth.expiresAt = NOW;
    s.write();
    const original = fs.readFileSync(s.credentialsPath, "utf8");
    s.opts.fetch = fakeFetch(() => body === "invalid-json" ? new Response("{") : json(body));
    assert.equal(await pollClaudeUsageOnce(s.cfg, s.opts), "expired");
    assert.equal(fs.readFileSync(s.credentialsPath, "utf8"), original);
    assert.equal(fs.existsSync(`${s.credentialsPath}.codex-orch.bak`), false);
    assert.equal(fs.existsSync(`${s.credentialsPath}.codex-orch.lock`), false);
    status(s.home, "expired");
  }
});

test("401 quotas : un renouvellement et un seul nouvel essai, avec le nouveau jeton", async (t) => {
  const s = setup(t);
  const calls: string[] = [];
  s.opts.fetch = fakeFetch((url, init) => {
    calls.push(url);
    if (url === TOKEN) return json(renewed);
    const token = new Headers(init.headers).get("authorization");
    assert.equal(token, `Bearer ${calls.length === 1 ? ACCESS : NEW_ACCESS}`);
    return json(quotas, calls.length === 1 ? 401 : 200);
  });
  assert.equal(await pollClaudeUsageOnce(s.cfg, s.opts), "ok");
  assert.deepEqual(calls, [USAGE, TOKEN, USAGE]);
});

test("jamais deux renouvellements par tour, même après un deuxième 401", async (t) => {
  for (const proactive of [false, true]) {
    const s = setup(t);
    if (proactive) { s.document.claudeAiOauth.expiresAt = NOW; s.write(); }
    const calls: string[] = [];
    s.opts.fetch = fakeFetch((url) => { calls.push(url); return url === TOKEN ? json(renewed) : json({ secret: ACCESS }, 401); });
    assert.equal(await pollClaudeUsageOnce(s.cfg, s.opts), "expired");
    assert.deepEqual(calls, proactive ? [TOKEN, USAGE] : [USAGE, TOKEN, USAGE]);
    assert.equal(fs.existsSync(path.join(s.home, "claude-limits.json")), false);
    status(s.home, "expired");
  }
});

test("verrou récent : aucune requête ni suppression du verrou, pas de pause après libération", async (t) => {
  const s = setup(t);
  s.document.claudeAiOauth.expiresAt = NOW;
  s.write();
  const lock = `${s.credentialsPath}.codex-orch.lock`;
  fs.writeFileSync(lock, "another owner");
  fs.utimesSync(lock, new Date(NOW - 59_000), new Date(NOW - 59_000));
  s.opts.fetch = fakeFetch(() => { assert.fail("verrou détenu : aucune requête"); });
  assert.equal(await pollClaudeUsageOnce(s.cfg, s.opts), "expired");
  assert.equal(fs.readFileSync(lock, "utf8"), "another owner");
  assert.equal(read(s.credentialsPath).claudeAiOauth.accessToken, ACCESS);
  fs.unlinkSync(lock);
  s.opts.fetch = fakeFetch((url) => json(url === TOKEN ? renewed : quotas));
  assert.equal(await pollClaudeUsageOnce(s.cfg, s.opts), "ok");
});

test("verrou mort de plus de 60 s : suppression, renouvellement et libération", async (t) => {
  const s = setup(t);
  s.document.claudeAiOauth.expiresAt = NOW;
  s.write();
  const lock = `${s.credentialsPath}.codex-orch.lock`;
  fs.writeFileSync(lock, "stale");
  fs.utimesSync(lock, new Date(NOW - 60_001), new Date(NOW - 60_001));
  s.opts.fetch = fakeFetch((url) => json(url === TOKEN ? renewed : quotas));
  assert.equal(await pollClaudeUsageOnce(s.cfg, s.opts), "ok");
  assert.equal(fs.existsSync(lock), false);
});

test("relecture sous verrou : expiresAt changé par la CLI, aucun renouvellement", async (t) => {
  const s = setup(t);
  s.document.claudeAiOauth.expiresAt = NOW;
  s.write();
  const open = fs.openSync;
  t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
    const fd = open(...args);
    if (String(args[0]) === `${s.credentialsPath}.codex-orch.lock` && args[1] === "wx") {
      s.document.claudeAiOauth.expiresAt = NOW + 7200_000;
      s.document.claudeAiOauth.accessToken = NEW_ACCESS;
      s.write();
    }
    return fd;
  });
  s.opts.fetch = fakeFetch((url, init) => {
    assert.equal(url, USAGE);
    assert.equal(new Headers(init.headers).get("authorization"), `Bearer ${NEW_ACCESS}`);
    return json(quotas);
  });
  assert.equal(await pollClaudeUsageOnce(s.cfg, s.opts), "ok");
  assert.equal(read(s.credentialsPath).claudeAiOauth.expiresAt, NOW + 7200_000);
  assert.equal(fs.existsSync(`${s.credentialsPath}.codex-orch.bak`), false);
});

test("connexion absente, illisible ou sans accessToken : seul le statut public est écrit", async (t) => {
  for (const content of [undefined, "{", "{}", '{"claudeAiOauth":{}}', '{"claudeAiOauth":{"accessToken":""}}', "directory"]) {
    const s = setup(t);
    fs.unlinkSync(s.credentialsPath);
    if (content === "directory") fs.mkdirSync(s.credentialsPath);
    else if (content !== undefined) fs.writeFileSync(s.credentialsPath, content);
    s.opts.fetch = fakeFetch(() => { assert.fail("aucun appel sans connexion"); });
    assert.equal(await pollClaudeUsageOnce(s.cfg, s.opts), "no-credentials");
    assert.equal(fs.existsSync(path.join(s.home, "claude-limits.json")), false);
    status(s.home, "no-credentials");
  }
});

test("un relevé plus récent, y compris pendant la requête, reste intact", async (t) => {
  for (const duringRequest of [false, true]) {
    const s = setup(t);
    fs.mkdirSync(s.home);
    const file = path.join(s.home, "claude-limits.json");
    const newer = JSON.stringify({ source: "claude-statusline", observedAt: new Date(NOW + 1).toISOString(), primary: { usedPercent: 99 } });
    fs.writeFileSync(file, duringRequest ? "{}" : newer);
    s.opts.fetch = fakeFetch(() => {
      if (duringRequest) fs.writeFileSync(file, newer);
      return json(quotas);
    });
    assert.equal(await pollClaudeUsageOnce(s.cfg, s.opts), "ok");
    assert.equal(fs.readFileSync(file, "utf8"), newer);
    assert.ok(!fs.readdirSync(s.home).some((name) => name.endsWith(".tmp")));
  }
});

test("relecture des identifiants à chaque tour, surcharge par environnement et URL réservées aux tests", async (t) => {
  const s = setup(t);
  const previous = process.env.CODEX_ORCH_CLAUDE_CREDENTIALS;
  process.env.CODEX_ORCH_CLAUDE_CREDENTIALS = s.credentialsPath;
  t.after(() => { if (previous === undefined) delete process.env.CODEX_ORCH_CLAUDE_CREDENTIALS; else process.env.CODEX_ORCH_CLAUDE_CREDENTIALS = previous; });
  delete s.opts.credentialsPath;
  let expected = ACCESS;
  const intercepted = fakeFetch((url, init) => {
    assert.equal(url, USAGE);
    assert.equal(new Headers(init.headers).get("authorization"), `Bearer ${expected}`);
    return json(quotas);
  });
  t.mock.method(globalThis, "fetch", intercepted);
  s.opts.usageUrl = "http://untrusted.invalid/usage";
  s.opts.tokenUrl = "http://untrusted.invalid/token";
  assert.equal(await pollClaudeUsageOnce(s.cfg, s.opts), "ok");
  expected = NEW_ACCESS;
  s.document.claudeAiOauth.accessToken = NEW_ACCESS;
  s.write();
  assert.equal(await pollClaudeUsageOnce(s.cfg, s.opts), "ok");
  s.opts.fetch = fakeFetch((url) => { assert.equal(url, "http://fixture.invalid/usage"); return json(quotas); });
  s.opts.usageUrl = "http://fixture.invalid/usage";
  assert.equal(await pollClaudeUsageOnce(s.cfg, s.opts), "ok");
});

test("échecs réseau/JSON/HTTP/quota : pas de fuite, pas d'écrasement du dernier relevé", async (t) => {
  for (const kind of ["network", "json", "http", "window", "empty", "refresh-network"]) {
    const s = setup(t);
    if (kind === "refresh-network") { s.document.claudeAiOauth.expiresAt = NOW; s.write(); }
    fs.mkdirSync(s.home);
    const file = path.join(s.home, "claude-limits.json");
    fs.writeFileSync(file, "previous snapshot");
    s.opts.fetch = fakeFetch(() => {
      if (kind.endsWith("network")) throw new Error(`${ACCESS} ${REFRESH}`);
      if (kind === "json") return new Response(ACCESS);
      if (kind === "http") return json({ error: ACCESS }, 500);
      if (kind === "window") return json({ five_hour: { utilization: "bad", resets_at: ACCESS } });
      return json(null);
    });
    const expected = kind === "refresh-network" ? "expired" : "error";
    assert.equal(await pollClaudeUsageOnce(s.cfg, s.opts), expected);
    status(s.home, expected);
    assert.equal(fs.readFileSync(file, "utf8"), "previous snapshot");
  }
});

test("Windows : trois réessais de rename sur fichier occupé et aucun temporaire restant", { skip: process.platform !== "win32" }, async (t) => {
  const s = setup(t);
  s.document.claudeAiOauth.expiresAt = NOW;
  s.write();
  const rename = fs.renameSync;
  let attempts = 0;
  t.mock.method(fs, "renameSync", (...args: Parameters<typeof fs.renameSync>) => {
    if (String(args[1]) === s.credentialsPath && ++attempts <= 3) throw Object.assign(new Error(ACCESS), { code: "EBUSY" });
    return rename(...args);
  });
  s.opts.fetch = fakeFetch((url) => json(url === TOKEN ? renewed : quotas));
  assert.equal(await pollClaudeUsageOnce(s.cfg, s.opts), "ok");
  assert.equal(attempts, 4);
  assert.ok(!fs.readdirSync(s.dir).some((name) => name.endsWith(".tmp")));
});

test("poller : premier tour immédiat, pas de chevauchement, timer unref et stop annule la requête", async (t) => {
  const s = setup(t);
  const interval = globalThis.setInterval;
  let unref = false;
  t.mock.method(globalThis, "setInterval", ((...args: Parameters<typeof setInterval>) => {
    const timer = interval(...args);
    const original = timer.unref.bind(timer);
    timer.unref = () => { unref = true; return original(); };
    return timer;
  }) as typeof setInterval);
  let calls = 0, signal: AbortSignal | undefined;
  s.opts.intervalMs = 5;
  s.opts.fetch = fakeFetch((_url, init) => {
    calls++;
    signal = init.signal!;
    return new Promise((_resolve, reject) => signal!.addEventListener("abort", () => reject(new Error(ACCESS)), { once: true }));
  });
  const poller = startClaudeUsagePoller(s.cfg, s.opts);
  t.after(() => poller.stop());
  assert.equal(calls, 1);
  assert.equal(unref, true);
  await delay(25);
  assert.equal(calls, 1);
  poller.stop();
  assert.equal(signal?.aborted, true);
  await delay(20);
  assert.equal(calls, 1);
  assert.equal(fs.existsSync(s.home), false);
});

test("tableau de bord compilé : relevé immédiat en modes normal/service, désactivable par off", async (t) => {
  const s = setup(t);
  s.document.claudeAiOauth.expiresAt = Date.now() + 3600_000;
  s.write();
  // Le préchargement remplace fetch avant l'import du bundle : aucun appel Anthropic réel.
  const preload = `globalThis.fetch = async (url) => {
    if (String(url) !== ${JSON.stringify(USAGE)}) throw new Error("Requête de test inattendue");
    return new Response(JSON.stringify(${JSON.stringify(quotas)}));
  };`;
  for (const service of [false, true]) for (const off of [false, true]) {
    const home = path.join(s.dir, `${service ? "service" : "normal"}-${off ? "off" : "on"}`);
    const { child, output: startupOutput } = await startOnAvailablePort((port) => spawn(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(preload)}`,
      fileURLToPath(new URL("../dist/dashboard.js", import.meta.url)), ...(service ? ["--service"] : [])], {
      env: { ...process.env, CODEX_ORCH_HOME: home, CODEX_ORCH_DASHBOARD_PORT: String(port),
        CODEX_ORCH_CLAUDE_CREDENTIALS: s.credentialsPath, CODEX_ORCH_CLAUDE_USAGE: off ? "off" : "on" },
      windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    }));
    let output = startupOutput;
    child.stdout.on("data", (chunk) => { output += chunk.toString(); });
    child.stderr.on("data", (chunk) => { output += chunk.toString(); });
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    try {
      const stateFile = path.join(home, "dashboard.json");
      const limitsFile = path.join(home, "claude-limits.json");
      for (let i = 0; i < 100 && (!fs.existsSync(stateFile) || (!off && !fs.existsSync(limitsFile))); i++) {
        assert.equal(child.exitCode, null, "le tableau de bord doit rester actif");
        await delay(50);
      }
      assert.equal(read(stateFile).service, service);
      if (off) {
        await delay(100);
        assert.equal(fs.existsSync(limitsFile), false);
        assert.equal(fs.existsSync(path.join(home, "claude-usage-status.json")), false);
      } else {
        assert.equal(read(limitsFile).source, "claude-api");
        status(home, "ok");
      }
    } finally {
      child.kill("SIGTERM");
      await exited;
    }
    noSecrets(output);
  }
});

test("overview : uniquement status/message assainis, aucune route ni donnée secrète ajoutée", async (t) => {
  const s = setup(t);
  t.mock.method(os, "homedir", () => s.dir);
  const saved = { CODEX_HOME: process.env.CODEX_HOME, CODEX_ORCH_CLAUDE_BIN: process.env.CODEX_ORCH_CLAUDE_BIN };
  process.env.CODEX_HOME = path.join(s.dir, "codex");
  process.env.CODEX_ORCH_CLAUDE_BIN = path.join(s.dir, "missing-claude");
  t.after(() => { for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  } });
  fs.mkdirSync(s.home);
  fs.writeFileSync(path.join(s.home, "claude-usage-status.json"), JSON.stringify({
    status: "expired", at: ACCESS, message: ACCESS, accessToken: ACCESS, throttledUntil: NOW + 1200_000,
  }));
  const server = createDashboardServer(loadConfig({ CODEX_ORCH_HOME: s.home, CODEX_ORCH_CODEX_BIN: path.join(s.dir, "missing") }), { token: "test-dashboard-token" });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const response = await fetch(`${base}/api/overview`, { headers: { [TOKEN_HEADER]: "test-dashboard-token" } });
  assert.equal(response.status, 200);
  const value = await response.json() as any;
  assert.deepEqual(value.claudeUsageStatus, { status: "expired", message: "Connexion Claude expirée : relancez claude auth login" });
  noSecrets(value.claudeUsageStatus);
  for (const route of ["/api/claude-usage", "/api/claude-credentials", "/api/claude-usage-status"]) {
    assert.equal((await fetch(base + route, { headers: { [TOKEN_HEADER]: "test-dashboard-token" } })).status, 404);
  }
});

test("carte Claude : messages de connexion, libellés de source et échappement", () => {
  const html = assembleDashboard();
  const script = html.match(/<script>([\s\S]*?)<\/script>/)![1];
  const card = script.slice(script.indexOf("function quotaCard("), script.indexOf("function renderQuotas("));
  const client = vm.createContext({ overview: null, refreshingCodex: false,
    icon: () => "", quotaWindow: () => "", dataAge: () => "", esc: (v: unknown) => String(v).replaceAll("<", "&lt;").replaceAll(">", "&gt;") });
  vm.runInContext(card, client);
  for (const [state, text] of [["no-credentials", "Connexion Claude absente : lancez `claude auth login` dans un terminal"], ["expired", "Connexion Claude expirée : relancez `claude auth login`"], ["error", "Relevé Claude indisponible"]]) {
    client.overview = { claudeUsageStatus: { status: state, message: "<img>" } };
    assert.ok(String(vm.runInContext('quotaCard(null, "Claude", false)', client)).includes(text));
  }
  for (const [source, label] of [["claude-api", "relevé direct"], ["claude-statusline", "status line"]]) {
    client.limits = { source };
    const markup = vm.runInContext('quotaCard(limits, "<img>", false)', client);
    assert.ok(markup.includes(label));
    assert.ok(markup.includes("&lt;img&gt;"));
    assert.ok(!markup.includes("<img>"));
  }
});

test("fin de connexion : date publiée, alerte dans les 3 jours seulement", async (t) => {
  const s = setup(t);
  s.document.claudeAiOauth.refreshTokenExpiresAt = NOW + 86400_000;
  s.write();
  s.opts.fetch = fakeFetch(() => json(quotas));
  assert.equal(await pollClaudeUsageOnce(s.cfg, s.opts), "ok");
  assert.equal(status(s.home, "ok").loginExpiresAt, NOW + 86400_000);
  assert.equal(readClaudeUsageStatus(s.home)?.loginExpiresAt, NOW + 86400_000);
  const script = assembleDashboard().match(/<script>([\s\S]*?)<\/script>/)![1];
  const client = vm.createContext({ overview: null, refreshingCodex: false, icon: () => "", logo: () => "", observedLabel: () => "",
    quotaWindow: () => "", fmtDateTime: () => "DATE", esc: String });
  vm.runInContext(script.slice(script.indexOf("function quotaCard("), script.indexOf("function renderQuotas(")), client);
  const card = (loginExpiresAt: number, codex = false) => {
    client.overview = { claudeUsageStatus: { status: "ok", message: "", loginExpiresAt } };
    return String(vm.runInContext(`quotaCard({}, "X", ${codex})`, client));
  };
  assert.match(card(Date.now() + 86400_000), /à renouveler avant le DATE.*claude auth login/);
  assert.match(card(Date.now() - 1000), /Connexion Claude terminée/);
  assert.doesNotMatch(card(Date.now() + 4 * 86400_000), /claude auth login/);
  assert.doesNotMatch(card(Date.now() + 86400_000, true), /claude auth login/);
});

test("HTTP 429 : Retry-After conservé au redémarrage, même avec un jeton expiré", async (t) => {
  const s = setup(t);
  let at = NOW;
  const calls: string[] = [];
  const until = NOW + 1200_000;
  s.opts.now = () => at;
  s.opts.fetch = fakeFetch((url) => {
    calls.push(url);
    return new Response("{}", { status: 429, headers: { "retry-after": "1200" } });
  });
  assert.equal(await pollClaudeUsageOnce(s.cfg, s.opts), "throttled");
  const saved = status(s.home, "throttled");
  assert.equal(saved.message, "Relevé Claude limité par Anthropic");
  assert.equal(saved.throttledUntil, until);
  assert.deepEqual(calls, [USAGE]);

  s.document.claudeAiOauth.expiresAt = NOW;
  s.write();
  s.opts.fetch = fakeFetch((url) => {
    calls.push(url);
    return url === TOKEN ? json(renewed) : json(quotas);
  });
  calls.length = 0;
  at = until - 1;
  assert.equal(await pollClaudeUsageOnce(s.cfg, s.opts), "throttled");
  clearClaudeUsageThrottlesForTest();
  assert.equal(await pollClaudeUsageOnce(s.cfg, s.opts), "throttled");
  assert.equal(calls.length, 0, "aucune requête pendant la pause");

  at = until;
  assert.equal(await pollClaudeUsageOnce(s.cfg, s.opts), "ok");
  assert.deepEqual(calls, [TOKEN, USAGE]);
  assert.ok(!Object.hasOwn(status(s.home, "ok"), "throttledUntil"));
});

test("HTTP 429 : une pause restaurée trop lointaine est plafonnée à deux heures", async (t) => {
  const s = setup(t);
  fs.mkdirSync(s.home);
  fs.writeFileSync(path.join(s.home, "claude-usage-status.json"), JSON.stringify({
    status: "throttled", throttledUntil: NOW + 365 * 24 * 60 * 60_000,
  }));
  let at = NOW, calls = 0;
  s.opts.now = () => at;
  s.opts.fetch = fakeFetch(() => { calls++; return json(quotas); });
  s.document.claudeAiOauth.expiresAt = NOW + 3 * 60 * 60_000;
  s.write();
  assert.equal(await pollClaudeUsageOnce(s.cfg, s.opts), "throttled");
  at = NOW + 2 * 60 * 60_000 - 1;
  assert.equal(await pollClaudeUsageOnce(s.cfg, s.opts), "throttled");
  assert.equal(calls, 0);
  at++;
  assert.equal(await pollClaudeUsageOnce(s.cfg, s.opts), "ok");
  assert.equal(calls, 1);
});

test("session Claude ouverte : jamais de renouvellement, relevé avec le jeton encore valide", async (t) => {
  const s = setup(t);
  const calls: string[] = [];
  // Hors de portée de l'affinage de type d'assert.deepEqual sur `calls`.
  const seen = (url: string) => { calls.push(url); };
  s.opts.fetch = fakeFetch((url) => { seen(url); return url === TOKEN ? json(renewed) : json(quotas); });
  s.opts.claudeRunning = async () => true;
  // Dans la marge de renouvellement mais encore valide : relevé normal, sans renouvellement.
  s.document.claudeAiOauth.expiresAt = NOW + 120_000;
  s.write();
  assert.equal(await pollClaudeUsageOnce(s.cfg, s.opts), "ok");
  assert.deepEqual(calls, [USAGE]);
  // Expiré : statut expiré, aucune requête, identifiants intacts.
  s.document.claudeAiOauth.expiresAt = NOW - 1000;
  s.write();
  const before = fs.readFileSync(s.credentialsPath, "utf8");
  calls.length = 0;
  assert.equal(await pollClaudeUsageOnce(s.cfg, s.opts), "expired");
  assert.deepEqual(calls, []);
  assert.equal(fs.readFileSync(s.credentialsPath, "utf8"), before);
  status(s.home, "expired");
  // 401 avec une session ouverte : pas de renouvellement non plus.
  s.document.claudeAiOauth.expiresAt = NOW + 3600_000;
  s.write();
  s.opts.fetch = fakeFetch((url) => { seen(url); return url === TOKEN ? json(renewed) : json({}, 401); });
  calls.length = 0;
  assert.equal(await pollClaudeUsageOnce(s.cfg, s.opts), "expired");
  assert.deepEqual(calls, [USAGE]);
});
