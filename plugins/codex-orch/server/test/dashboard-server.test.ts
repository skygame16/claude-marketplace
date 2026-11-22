import { test } from "node:test";
import assert from "node:assert/strict";
import { before, after } from "node:test";
import fs from "node:fs";
import os from "node:os";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Config } from "../src/config.ts";
import * as jobs from "../src/jobs.ts";
import { createDashboardServer, ensureDashboard, loadDashboardConfig, pluginVersion, readState, TOKEN_HEADER, CSRF_HEADER } from "../src/dashboard.ts";
import { setupDashboard, TOKEN } from "./dashboard-helpers.ts";

let cfg: Config;
let repo: string;
let server: http.Server;
let base: string;
let api: Awaited<ReturnType<typeof setupDashboard>>["api"];
before(async () => { ({ cfg, repo, server, base, api } = await setupDashboard()); });
after(() => server?.close());
import { spawn } from "node:child_process";
import { startOnAvailablePort } from "./available-port.ts";
import { isAlive, killTree } from "../src/codex-runner.ts";
import { accessFixture } from "./fixtures/access.ts";
import { projectOf } from "../src/projects.ts";
import { tempDir } from "./tmp.ts";

test("liste et détail d'un job terminé", async () => {
  process.env.FAKE_CODEX_MODE = "success";
  process.env.FAKE_CODEX_WRITE = "feat.js=export const feat = 1;";
  const job = jobs.startImplement(cfg, { spec_path: "spec.md", workdir: repo });
  const j = await jobs.waitForState(cfg, job.id, ["done", "failed"], 20_000);
  assert.equal(j.state, "done");

  const list = await api("/api/jobs");
  assert.equal(list.status, 200);
  const v = list.body.jobs.find((x: any) => x.id === job.id);
  assert.equal(v.state, "done");
  assert.equal(v.summary, "Fonction ajoutée.");
  assert.equal(v.effort, job.effort);
  assert.equal(v.tier, job.tier);
  assert.equal(v.claudePid, process.ppid);
  assert.equal(v.claudeSession, null);
  assert.deepEqual(v.project, { ...projectOf(repo), ...Object.fromEntries(Object.entries(v.project).filter(([key]) => ["hue", "mascot", "kind"].includes(key))) });
  assert.equal(list.body.maxParallel, cfg.maxParallel);

  const d = await api(`/api/jobs/${job.id}`);
  assert.equal(d.status, 200);
  assert.match(d.body.stat, /feat\.js/);
  assert.ok(d.body.events.some((e: string) => /npm test/.test(e)));
  assert.match(d.body.specText, /Ajouter feat\.js/);
  assert.equal(d.body.result.status, "done");

  // Annuler un job non actif : refusé.
  assert.equal((await api(`/api/jobs/${job.id}/cancel`, { method: "POST", headers: { [CSRF_HEADER]: "1" } })).status, 409);
  jobs.mergeJob(cfg, job.id);
});

test("bouton Annuler : arrête un job en cours", async () => {
  process.env.FAKE_CODEX_MODE = "hang";
  delete process.env.FAKE_CODEX_WRITE;
  const job = jobs.startImplement(cfg, { spec_path: "spec.md", workdir: repo });
  await jobs.waitForState(cfg, job.id, ["running"], 15_000);

  // En cours : le détail montre l'activité en direct.
  for (let i = 0; i < 50; i++) {
    const d = await api(`/api/jobs/${job.id}`);
    if (d.body.events.some((e: string) => /sleep 999/.test(e))) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  const live = await api(`/api/jobs/${job.id}`);
  assert.ok(live.body.events.some((e: string) => /sleep 999/.test(e)));

  // Un GET ne peut pas annuler.
  assert.equal((await api(`/api/jobs/${job.id}/cancel`)).status, 404);

  assert.equal((await api(`/api/jobs/${job.id}/cancel`, { method: "POST" })).status, 403);
  const r = await api(`/api/jobs/${job.id}/cancel`, { method: "POST", headers: { [CSRF_HEADER]: "1" } });
  assert.equal(r.status, 200);
  assert.match(r.body.message, /Annulation demandée/);
  const j = await jobs.waitForState(cfg, job.id, ["cancelled", "failed", "done"], 30_000);
  assert.equal(j.state, "cancelled");
  await jobs.discardJob(cfg, job.id);
});

test("ensureDashboard : lance un processus détaché puis le réutilise", async () => {
  const a = await ensureDashboard(cfg);
  try {
    assert.equal(a.reused, false);
    assert.match(a.info.url, /^http:\/\/127\.0\.0\.1:\d+\/#t=/);
    const r = await fetch(`http://127.0.0.1:${a.info.port}/api/jobs`, { headers: { [TOKEN_HEADER]: a.info.token } });
    assert.equal(r.status, 200);
    const b = await ensureDashboard(cfg);
    assert.equal(b.reused, true);
    assert.equal(b.info.pid, a.info.pid);
  } finally {
    killTree(a.info.pid, true);
  }
  for (let i = 0; i < 50 && isAlive(a.info.pid); i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(isAlive(a.info.pid), false);
});

test("configuration : fichier facultatif et surcharges par environnement", () => {
  const home = tempDir("codex-orch-dashconfig-");
  const config = { ...cfg, home };
  assert.equal(loadDashboardConfig(config, {}).port, 8787);
  fs.writeFileSync(path.join(home, "dashboard-config.json"), JSON.stringify({ port: 9000, hosts: ["Orch.Example.fr"], accessTeam: "saved", accessAud: "saved-aud", accessEmails: ["saved@example.fr"] }));
  assert.equal(loadDashboardConfig(config, {}).port, 9000);
  assert.deepEqual(loadDashboardConfig(config, {
    CODEX_ORCH_DASHBOARD_PORT: "9001", CODEX_ORCH_DASHBOARD_HOSTS: " Public.Example.fr,other.example.fr ",
    CODEX_ORCH_ACCESS_TEAM: "team", CODEX_ORCH_ACCESS_AUD: "aud", CODEX_ORCH_ACCESS_EMAILS: "a@b.fr, c@b.fr", CODEX_ORCH_ACCESS_CERTS_URL: "http://127.0.0.1/certs",
  }), { port: 9001, hosts: ["public.example.fr", "other.example.fr"], accessTeam: "team", accessAud: "aud", accessEmails: ["a@b.fr", "c@b.fr"], certsUrl: "http://127.0.0.1/certs" });
});

test("hôte public : JWT sur page et API, CSRF et Origin pour les écritures", async (t) => {
  const fixture = await accessFixture();
  t.after(fixture.close);
  const home = tempDir("codex-orch-remote-");
  const remoteCfg = { ...cfg, home, codexBin: fileURLToPath(new URL("./fixtures/fake-app-server.mjs", import.meta.url)) };
  fs.writeFileSync(path.join(home, "dashboard-config.json"), JSON.stringify({ hosts: ["public.example.fr"], accessTeam: "test-team", accessAud: "test-aud", accessEmails: ["test@example.fr"] }));
  t.mock.method(os, "homedir", () => home);
  const previous = process.env.CODEX_ORCH_ACCESS_CERTS_URL;
  process.env.CODEX_ORCH_ACCESS_CERTS_URL = fixture.certsUrl;
  t.after(() => { if (previous === undefined) delete process.env.CODEX_ORCH_ACCESS_CERTS_URL; else process.env.CODEX_ORCH_ACCESS_CERTS_URL = previous; });
  const remote = createDashboardServer(remoteCfg, { token: TOKEN });
  await new Promise<void>((r) => remote.listen(0, "127.0.0.1", r));
  t.after(() => { remote.closeAllConnections(); remote.close(); });
  const url = `http://127.0.0.1:${(remote.address() as { port: number }).port}`;
  // fetch/Undici ignore Host sur cette version de Node : envoyer le véritable en-tête HTTP.
  const request = (p: string, headers: Record<string, string> = {}, method = "GET", target = url) => new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.request(target + p, { method, headers: { host: "Public.Example.fr:443", ...headers } }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (data: string) => { body += data; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
  const auth = { "Cf-Access-Jwt-Assertion": fixture.jwt() };
  for (const route of ["/", "/manifest.webmanifest", "/sw.js", "/assets/icon-192.png", "/assets/aurora.jpg", "/assets/x.exe", "/api/health", "/not-found"]) {
    assert.equal((await request(route)).status, 403);
    assert.equal((await request(route, { [TOKEN_HEADER]: TOKEN })).status, 403);
    assert.equal((await request(route, { "Cf-Access-Jwt-Assertion": "bad" })).status, 403);
  }
  assert.equal((await request("/", auth)).status, 200);
  assert.equal((await request("/manifest.webmanifest", auth)).status, 200);
  assert.equal((await request("/sw.js", auth)).status, 200);
  assert.equal((await request("/assets/aurora.jpg", auth)).status, 200);
  assert.equal((await request("/assets/x.exe", auth)).status, 404);
  const health = await request("/api/health", auth);
  assert.equal(health.status, 200);
  assert.equal(JSON.parse(health.body).version, pluginVersion());
  const overview = JSON.parse((await request("/api/overview", auth)).body);
  assert.equal(overview.mode, "remote");
  assert.equal(overview.user, "test@example.fr");
  const refresh = "/api/codex-limits/refresh";
  assert.equal((await request(refresh, auth, "POST")).status, 403);
  assert.equal((await request(refresh, { ...auth, [CSRF_HEADER]: "1" }, "POST")).status, 403);
  assert.equal((await request(refresh, { ...auth, origin: "https://public.example.fr" }, "POST")).status, 403);
  for (const origin of ["http://public.example.fr", "https://evil.example", "https://public.example.fr:443", "null"]) {
    assert.equal((await request(refresh, { ...auth, origin, [CSRF_HEADER]: "1" }, "POST")).status, 403);
  }
  const refreshed = await request(refresh, { ...auth, origin: "https://public.example.fr", [CSRF_HEADER]: "1" }, "POST");
  assert.equal(refreshed.status, 200);
  assert.equal(JSON.parse(refreshed.body).ok, true);
  assert.equal(JSON.parse(refreshed.body).codex.source, "codex-app-server");
  assert.equal((await request("/", { ...auth, host: "unknown.example.fr" })).status, 421);
  // Tunnel qui réécrirait le Host en local : une requête relayée n'est jamais traitée en mode local.
  const localHost = url.replace("http://", "");
  for (const h of ["cf-connecting-ip", "x-forwarded-for", "cf-ray"]) {
    const relayed = await request("/", { host: localHost, [h]: "203.0.113.7" });
    assert.equal(relayed.status, 403);
  }
  const framed = await request("/", auth);
  assert.equal(framed.status, 200);
  // Même un JWT valide ne suffit pas si l'équipe/l'audience ne sont pas configurées.
  fs.writeFileSync(path.join(home, "dashboard-config.json"), JSON.stringify({ hosts: ["public.example.fr"] }));
  const locked = createDashboardServer(remoteCfg, { token: TOKEN });
  await new Promise<void>((r) => locked.listen(0, "127.0.0.1", r));
  t.after(() => { locked.closeAllConnections(); locked.close(); });
  const denied = await request("/", { host: "public.example.fr", ...auth }, "GET", `http://127.0.0.1:${(locked.address() as { port: number }).port}`);
  assert.equal(denied.status, 403);
});

test("overview : quotas locaux, sessions, comptages et session.json prioritaire sur le PID", async (t) => {
  const codexHome = tempDir("codex-orch-dashlimits-");
  t.mock.method(os, "homedir", () => codexHome);
  const previous = process.env.CODEX_HOME;
  // Le lecteur de quotas utilise le dossier de sessions fourni par l'environnement du test.
  process.env["CODEX_HOME"] = codexHome;
  t.after(() => { if (previous === undefined) delete process.env["CODEX_HOME"]; else process.env["CODEX_HOME"] = previous; });
  const sessions = path.join(codexHome, "sessions");
  fs.mkdirSync(sessions);
  fs.writeFileSync(path.join(sessions, "rollout-dashboard.jsonl"), JSON.stringify({ timestamp: new Date().toISOString(), type: "event_msg", payload: { type: "token_count", rate_limits: { primary: { used_percent: 42, window_minutes: 300 }, secondary: null } } }));
  fs.writeFileSync(path.join(cfg.home, "claude-limits.json"), JSON.stringify({ source: "claude-statusline", observedAt: new Date().toISOString(), primary: { usedPercent: 15, windowMinutes: 300 }, secondary: null }));
  const sample = jobs.listJobs(cfg)[0];
  for (const [id, state] of [["overview-a", "running"], ["overview-b", "done"]] as const) {
    fs.mkdirSync(jobs.jobDir(cfg, id));
    jobs.writeJob(jobs.jobDir(cfg, id), { ...sample, id, state, claudePid: 1234 });
  }
  t.after(() => { for (const id of ["overview-a", "overview-b"]) fs.rmSync(jobs.jobDir(cfg, id), { recursive: true, force: true }); });
  fs.writeFileSync(path.join(jobs.jobDir(cfg, "overview-a"), "session.json"), JSON.stringify({ id: "session-b", name: "Session enregistrée", pid: 1234 }));
  const result = await api("/api/overview");
  assert.equal(result.status, 200);
  assert.deepEqual(Object.keys(result.body).sort(), ["now", "mode", "user", "claude", "codex", "codexRefreshAvailable", "sessions", "history", "forecast"].sort());
  assert.equal(result.body.mode, "local");
  assert.equal(result.body.user, null);
  assert.equal(result.body.claude.primary.usedPercent, 15);
  assert.equal(result.body.codex.primary.usedPercent, 42);
  assert.equal(result.body.codexRefreshAvailable, true);
  const a = result.body.sessions.find((s: any) => s.sessionId === "session-a");
  const b = result.body.sessions.find((s: any) => s.sessionId === "session-b");
  assert.equal(a.jobCount, 1);
  assert.equal(a.activeJobCount, 0);
  assert.equal(b.jobCount, 1);
  assert.equal(b.activeJobCount, 1);
  for (const session of [a, b]) {
    assert.equal(session.project.key, projectOf(session.cwd).key);
    assert.ok(Number.isInteger(session.project.hue) && Number.isInteger(session.project.mascot));
    assert.equal(typeof session.project.kind, "string");
  }
  const list = (await api("/api/jobs")).body.jobs;
  assert.deepEqual(list.find((j: any) => j.id === "overview-a").claudeSession, { id: "session-b", name: "Session enregistrée" });
  assert.deepEqual(list.find((j: any) => j.id === "overview-b").claudeSession, { id: "session-a", name: "Travail" });
  assert.equal((await api("/api/codex-limits/refresh", { method: "POST" })).status, 403);
});

test("overview waiting : motif et activité exposés, transcript privé exclu", async (t) => {
  const home = tempDir("codex-orch-waiting-");
  t.mock.method(os, "homedir", () => home);
  const projects = path.join(home, "projects"), transcriptDir = path.join(projects, "demo");
  fs.mkdirSync(transcriptDir, { recursive: true });
  for (const [key, value] of Object.entries({ CODEX_ORCH_CLAUDE_PROJECTS: projects, FAKE_CLAUDE_MODE: "waiting", FAKE_CLAUDE_WAITING_FOR: "input needed" })) {
    const previous = process.env[key]; process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  fs.writeFileSync(path.join(transcriptDir, "session-a.jsonl"), [
    JSON.stringify({ type: "assistant", timestamp: "2026-11-14T10:00:00Z", message: { content: [{ type: "text", text: "Votre réponse ?" }, { type: "thinking", thinking: "secret reasoning" }] } }),
    JSON.stringify({ type: "user", timestamp: "2026-11-14T10:01:00Z", message: { content: "private user message" } }),
  ].join("\n"));
  const result = await api("/api/overview");
  assert.equal(result.status, 200);
  const session = result.body.sessions.find((s: any) => s.sessionId === "session-a");
  assert.equal(session.status, "waiting"); assert.equal(session.waitingFor, "input needed");
  assert.equal(session.lastActivityAt, "2026-11-14T10:01:00Z"); assert.equal(session.lastAssistantText, "Votre réponse ?");
  assert.doesNotMatch(JSON.stringify(result.body.sessions), /secret reasoning|private user message|thinking|content/);
});

test("mode service : port configuré, état permanent et réutilisation par ensureDashboard", async () => {
  const home = tempDir("codex-orch-service-");
  const { child, port } = await startOnAvailablePort((port) => {
    fs.writeFileSync(path.join(home, "dashboard-config.json"), JSON.stringify({ port }));
    return spawn(process.execPath, [fileURLToPath(new URL("../src/dashboard-main.ts", import.meta.url)), "--service"], {
      env: { ...process.env, CODEX_ORCH_HOME: home, CODEX_ORCH_DASHBOARD_PORT: String(port), CODEX_ORCH_CLAUDE_USAGE: "off" }, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    });
  });
  const config = { ...cfg, home };
  try {
    for (let i = 0; i < 80 && !readState(config); i++) await new Promise((r) => setTimeout(r, 100));
    const info = readState(config)!;
    assert.equal(info.service, true);
    assert.equal(info.port, port);
    assert.equal(info.version, pluginVersion());
    const reused = await ensureDashboard(config);
    assert.equal(reused.reused, true);
    assert.equal(reused.info.pid, child.pid);
  } finally {
    const exited = new Promise<void>((r) => child.once("exit", () => r()));
    child.kill("SIGTERM");
    await exited;
  }
});
