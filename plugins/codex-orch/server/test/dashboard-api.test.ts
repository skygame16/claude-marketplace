import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { dashboardClient } from "./dashboard-helpers.ts";
import { before, after } from "node:test";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { Config } from "../src/config.ts";
import * as jobs from "../src/jobs.ts";
import { pluginVersion, TOKEN_HEADER } from "../src/dashboard.ts";
import { createWorktree } from "../src/worktree.ts";
import { setupDashboard, TOKEN } from "./dashboard-helpers.ts";

let cfg: Config;
let repo: string;
let server: http.Server;
let base: string;
let api: Awaited<ReturnType<typeof setupDashboard>>["api"];
before(async () => {
  ({ cfg, repo, server, base, api } = await setupDashboard());
  // La préparation des worktrees peut laisser une connexion fetch inactive entre deux requêtes.
  // La fixture ferme ses connexions à la fin du fichier, sans expiration pendant les tests.
  server.keepAliveTimeout = 0;
});
after(() => server?.close());
import { assembleDashboard } from "../src/dashboard/assemble.mjs";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";

test("page servie, API protégée par jeton et contrôle de Host", async () => {
  const page = await fetch(base + "/");
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy") ?? "", /default-src 'none'/);
  assert.match(page.headers.get("content-security-policy") ?? "", /img-src 'self' data:/);
  assert.match(await page.text(), /codex-orch/);

  assert.equal((await api("/api/jobs", {}, "mauvais")).status, 403);
  assert.equal((await fetch(base + "/api/jobs")).status, 403);

  // DNS rebinding : un Host étranger est refusé même avec le bon jeton.
  const status = await new Promise<number>((resolve, reject) => {
    const req = http.request(base + "/api/jobs", { headers: { host: "evil.example:80", [TOKEN_HEADER]: TOKEN } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });
  assert.equal(status, 421);

  assert.equal((await api("/api/jobs/../../etc")).status, 404);
  assert.equal((await api("/api/jobs/inconnu-123")).status, 404);
});

test("API jobs : liste complète, ETag/304 stable et gzip", async (t) => {
  const now = Date.now();
  for (const [id, state, age] of [
    ["api-old-merged", "merged", 10], ["api-old-discarded", "discarded", 10],
    ["api-recent", "merged", 1], ["api-boundary", "discarded", 7], ["api-active", "running", 40],
  ] as const) {
    const dir = jobs.jobDir(cfg, id);
    fs.mkdirSync(dir, { recursive: true });
    t.after(() => {
      assert.equal(path.dirname(path.resolve(dir)), path.resolve(cfg.home, "jobs"));
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const date = new Date(now - age * 86400_000).toISOString();
    fs.writeFileSync(path.join(dir, "job.json"), JSON.stringify({
      id, state, createdAt: date, updatedAt: date, repoRoot: repo, worktree: path.join(dir, "missing"),
      branch: "unused", baseBranch: "main", baseCommit: "unused", specOrig: path.join(repo, "spec.md"), specRel: "spec.md",
      model: "test", effort: "high", timeoutMin: 1, fixCount: 0, runs: [],
      usage: { input_tokens: 0, output_tokens: 0, cached_input_tokens: 0, reasoning_output_tokens: 0 },
    }));
  }
  const get = (route: string, headers: Record<string, string> = {}) => new Promise<{ code: number; headers: http.IncomingHttpHeaders; data: Buffer }>((resolve, reject) => {
    http.get(base + route, { headers: { [TOKEN_HEADER]: TOKEN, ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ code: res.statusCode!, headers: res.headers, data: Buffer.concat(chunks) }));
      res.on("error", reject);
    }).on("error", reject);
  });
  const first = await get("/api/jobs");
  assert.equal(first.code, 200);
  const ids = JSON.parse(first.data.toString()).jobs.map((j: jobs.Job) => j.id);
  for (const id of ["api-old-merged", "api-old-discarded", "api-boundary", "api-active", "api-recent"]) assert.ok(ids.includes(id), id);
  const etag = `"${createHash("sha1").update(first.data).digest("hex")}"`;
  assert.equal(first.headers.etag, etag);
  assert.equal(first.headers.vary, "accept-encoding");
  assert.equal(first.headers["cache-control"], "private, no-cache");
  const unchanged = await get("/api/jobs", { "if-none-match": etag });
  assert.equal(unchanged.code, 304); assert.equal(unchanged.data.length, 0);
  const denied = await get("/api/jobs", { [TOKEN_HEADER]: "wrong", "if-none-match": etag });
  assert.equal(denied.code, 403);
  const compressed = await get("/api/jobs", { "accept-encoding": "gzip" });
  assert.equal(compressed.headers["content-encoding"], "gzip");
  assert.equal(compressed.headers.etag, etag);
  assert.deepEqual(gunzipSync(compressed.data), first.data);
  const notCompressed = await get("/api/jobs", { "accept-encoding": "gzip;q=0" });
  assert.equal(notCompressed.headers["content-encoding"], undefined);
});

test("assets : accès local sans jeton, octets, MIME, cache et chemins stricts", async () => {
  for (const [name, type] of [["aurora.jpg", "image/jpeg"], ["aurora-light.jpg", "image/jpeg"], ["mark.png", "image/png"]]) {
    const response = await fetch(base + "/assets/" + name);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), type);
    assert.equal(response.headers.get("cache-control"), "no-cache");
    const etag = response.headers.get("etag");
    assert.ok(etag);
    assert.equal((await fetch(base + "/assets/" + name, {headers:{"if-none-match":etag}})).status, 304);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), fs.readFileSync(new URL("../src/dashboard-assets/" + name, import.meta.url)));
  }
  for (const route of ["/assets/../package.json", "/assets/../index.html", "/assets/%2e%2e/index.html", "/assets/x.exe", "/assets/a%2Fb.png", "/assets/a%5Cb.png", "/assets/A.png", "/assets/missing.jpg", "/assets/folder/a.png"]) {
    // HTTP brut : fetch normaliserait lui-même les segments avant l'envoi.
    const status = await new Promise<number>((resolve, reject) => {
      const request = http.get(base, { path: route }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
      request.on("error", reject);
    });
    assert.equal(status, 404, route);
  }
});

test("API : titres Markdown bornés, copie worktree, specs absentes et cache par tâche", async (t) => {
  const cases = [
    { name:"original", source:"# Mon titre\n", copy:"# Copie ignorée\n", expected:"Mon titre" },
    { name:"worktree", source:undefined, copy:"Introduction\r\n##   Titre de secours   ##  \r\n# Autre titre\r\n", expected:"Titre de secours" },
    { name:"missing", source:undefined, copy:undefined, expected:undefined },
    { name:"no-heading", source:"Texte sans titre\n### Sous-section\n", copy:"# Copie ignorée\n", expected:undefined },
    { name:"bounded", source:"x".repeat(4096) + "\n# Trop loin\n", copy:undefined, expected:undefined },
    { name:"length", source:"\uFEFF## " + "é".repeat(140) + "\n", copy:undefined, expected:"é".repeat(120) },
    { name:"first", source:"Préambule\n## Premier titre\n# Second titre\n", copy:undefined, expected:"Premier titre" },
  ];
  for (const item of cases) {
    const id = "markdown-title-" + item.name, dir = jobs.jobDir(cfg, id);
    const worktree = path.join(dir, "worktree"), specOrig = path.join(dir, "original.md"), specRel = path.join("nested", "spec.md");
    fs.mkdirSync(path.dirname(path.join(worktree, specRel)), { recursive:true });
    t.after(() => {
      assert.equal(path.dirname(path.resolve(dir)), path.resolve(cfg.home, "jobs"));
      fs.rmSync(dir, { recursive:true, force:true });
    });
    if (item.source !== undefined) fs.writeFileSync(specOrig, item.source);
    if (item.copy !== undefined) fs.writeFileSync(path.join(worktree, specRel), item.copy);
    const now = new Date().toISOString();
    jobs.writeJob(dir, { id, state:"done", createdAt:now, updatedAt:now, repoRoot:repo, worktree,
      branch:"unused", baseBranch:"main", baseCommit:"unused", specRel, specOrig, model:"gpt-6.1-sol", effort:"high",
      timeoutMin:1, fixCount:0, runs:[], usage:{input_tokens:0,output_tokens:0,cached_input_tokens:0,reasoning_output_tokens:0} });
    const view = async () => {
      const response = await api("/api/jobs");
      assert.equal(response.status, 200);
      const value = response.body.jobs.find((j: any) => j.id === id);
      assert.ok(value, item.name);
      assert.equal(value.spec, "original.md");
      assert.equal(value.title, item.expected, item.name);
      if (item.expected === undefined) assert.equal(Object.hasOwn(value, "title"), false, item.name);
    };
    await view();
    // Une nouvelle lecture verrait ce titre différent, même pour les specs initialement absentes.
    fs.writeFileSync(specOrig, "# Nouveau titre qui ne doit pas être relu\n");
    await view();
  }
});

test("PWA : manifeste, icônes, SW versionné et CSP", async () => {
  const manifest = await fetch(base + "/manifest.webmanifest");
  assert.equal(manifest.status, 200);
  assert.equal(manifest.headers.get("content-type"), "application/manifest+json");
  const data = await manifest.json() as any;
  assert.equal(data.name, "codex-orch"); assert.equal(data.short_name, "codex-orch");
  assert.equal(data.start_url, "/"); assert.equal(data.scope, "/"); assert.equal(data.display, "standalone");
  assert.equal(data.theme_color, "#0B1020"); assert.equal(data.background_color, "#0B1020");
  for (const [i, size] of [192, 512].entries()) {
    const icon = data.icons[i];
    assert.equal(icon.purpose, "any maskable"); assert.equal(icon.sizes, `${size}x${size}`);
    const response = await fetch(base + icon.src);
    assert.equal(response.status, 200); assert.equal(response.headers.get("content-type"), "image/png");
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(bytes.readUInt32BE(16), size); assert.equal(bytes.readUInt32BE(20), size);
  }
  const sw = await fetch(base + "/sw.js");
  assert.equal(sw.status, 200); assert.equal(sw.headers.get("content-type"), "text/javascript");
  assert.equal(sw.headers.get("cache-control"), "no-cache"); assert.equal(sw.headers.get("Service-Worker-Allowed"), "/");
  const source = await sw.text();
  assert.match(source, /url.pathname.startsWith\("\/api\/"\)\) return/);
  assert.ok(source.includes(encodeURIComponent(pluginVersion()))); assert.doesNotMatch(source, /__PLUGIN_VERSION__/);
  const page = await fetch(base + "/");
  assert.match(page.headers.get("content-security-policy")!, /manifest-src 'self'; worker-src 'self'/);
  const html = await page.text();
  assert.match(html, /rel="manifest" href="\/manifest.webmanifest" crossorigin="use-credentials"/);
  assert.match(html, /apple-touch-icon/);
});

test("API : modèle demandé retrouvé après repli du worker, ancienne trace ignorée après changement", async (t) => {
  const id = "fallback-view", dir = jobs.jobDir(cfg, id);
  fs.mkdirSync(dir, { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = new Date().toISOString();
  const job: jobs.Job = { id, state: "done", createdAt: now, updatedAt: now, repoRoot: repo, worktree: repo,
    branch: "unused", baseBranch: "unused", baseCommit: "unused", specRel: "spec.md", specOrig: "spec.md",
    model: "gpt-6-luna", effort: "high", timeoutMin: 1, fixCount: 0,
    runs: [{kind:"implement",startedAt:now,model:"gpt-6-luna",effort:"high"}], usage: {input_tokens:0,output_tokens:0,cached_input_tokens:0,reasoning_output_tokens:0} };
  jobs.writeJob(dir, job);
  fs.writeFileSync(path.join(dir, "stderr.log"), "[codex-orch] modèle gpt-6.1-sol indisponible -> repli unique sur gpt-6-luna\n");
  let view = (await api("/api/jobs")).body.jobs.find((j: any) => j.id === id);
  assert.equal(view.model, "gpt-6-luna"); assert.equal(view.requestedModel, "gpt-6.1-sol");
  const client = dashboardClient();
  assert.match(vm.runInContext(`modelSettings(${JSON.stringify(view)})`, client), /repli : GPT-6 Luna/);
  jobs.writeJob(dir, { ...job, model: "gpt-6.1-sol" });
  view = (await api("/api/jobs")).body.jobs.find((j: any) => j.id === id);
  assert.equal(view.requestedModel, undefined);
});

test("API : champs facultatifs validés, bornés et partagés par liste et détail", async (t) => {
  const id = "optional-fields", dir = jobs.jobDir(cfg, id), now = new Date().toISOString();
  fs.mkdirSync(dir, { recursive:true });
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const sample = {id, state:"quota", createdAt:now, updatedAt:now, repoRoot:repo, worktree:repo,
    branch:"unused", baseBranch:"unused", baseCommit:"unused", specRel:"spec.md", specOrig:"spec.md", model:"gpt-6.1-sol", effort:"high", timeoutMin:1, fixCount:0, runs:[], usage:{input_tokens:0,output_tokens:0,cached_input_tokens:0,reasoning_output_tokens:0}};
  const write = (fields: object) => fs.writeFileSync(path.join(dir,"job.json"), JSON.stringify({...sample,...fields}));
  const view = async () => (await api("/api/jobs")).body.jobs.find((job: any) => job.id === id);
  const valid = {resetAt:Date.now() + 3600000, usageIncomplete:true, progressNotes:["<note>", "x".repeat(301), "trois", "quatre"], partial:{commit:"9720ad4",files:15,insertions:330,deletions:107,private:"excluded"}};
  write(valid);
  for (const value of [await view(), (await api("/api/jobs/" + id)).body]) {
    assert.equal(value.resetAt, valid.resetAt); assert.equal(value.usageIncomplete, true);
    assert.deepEqual(value.progressNotes, ["<note>", "x".repeat(300), "trois"]);
    assert.deepEqual(value.partial, {commit:"9720ad4",files:15,insertions:330,deletions:107});
  }
  write({usageIncomplete:false, resetAt:0, progressNotes:[]});
  assert.equal((await view()).usageIncomplete, false); assert.equal((await view()).resetAt, 0);
  for (const fields of [
    {}, {resetAt:"123",usageIncomplete:1,progressNotes:"text",partial:[]},
    {resetAt:-1,usageIncomplete:"false",progressNotes:["ok",1],partial:{commit:1,files:0,insertions:0,deletions:0}},
    {resetAt:1e20,usageIncomplete:null,progressNotes:null,partial:{commit:"x",files:-1,insertions:0,deletions:0}},
    {partial:{commit:"x",files:1,insertions:1.5,deletions:0}}, {partial:{commit:"x",files:1,insertions:0,deletions:"0"}},
  ]) {
    write(fields); const value = await view();
    for (const key of ["resetAt","usageIncomplete","progressNotes","partial"]) assert.equal(Object.hasOwn(value,key), false, key);
  }
});

test("page : vocabulaire professionnel et ordre des sections", () => {
  const html = assembleDashboard();
  assert.doesNotMatch(html, /À toi de jouer|Qui fait quoi|Confortable|personnalisé|session inconnue|Centre de contrôle IA|Total tous projets|text-transform: uppercase/);
  assert.ok(html.indexOf('id="attention"') < html.indexOf('id="agents"'));
  assert.ok(html.indexOf('id="agents"') < html.indexOf('id="projectsTitle"'));
  const live = html.slice(html.indexOf('<div id="livePanel"'), html.indexOf('<main '));
  assert.doesNotMatch(live, /id="quotas"|sparkline|quotaTitle/);
  const quotas = html.slice(html.indexOf('<section class="view-panel" id="quotasPanel"'), html.indexOf('<section class="view-panel" id="legendPanel"'));
  assert.match(quotas, /id="quotas"/);
  assert.ok(html.includes('id="consumptionTitle"'));
});

test("API : renommage de projet (CSRF, validation, persistance)", async () => {
  const post = (body: unknown, csrf = true) => api("/api/projects/name", { method: "POST", headers: { "content-type": "application/json", ...(csrf ? { "x-codex-orch-csrf": "1" } : {}) }, body: JSON.stringify(body) });
  assert.equal((await post({ key: "e:/x", name: "Nom" }, false)).status, 403);
  assert.equal((await post({ key: "e:/x", name: "x".repeat(81) })).status, 400);
  assert.equal((await api("/api/projects/name", { method: "POST", headers: { "x-codex-orch-csrf": "1" }, body: "{" })).status, 400);
  assert.equal((await post({ key: "e:/x", name: "Nom" })).status, 200);
  assert.equal(JSON.parse(fs.readFileSync(path.join(cfg.home, "project-names.json"), "utf8"))["e:/x"], "Nom");
});

test("API : clôture manuelle d'une tâche fusionnée", async (t) => {
  function fixture(id: string, state: jobs.JobState, withWorktree = false) {
    const dir = jobs.jobDir(cfg, id);
    const wt = withWorktree ? createWorktree(repo, id) : undefined;
    const now = new Date().toISOString();
    const job: jobs.Job = {
      id, state, createdAt: now, updatedAt: now, repoRoot: repo, worktree: wt?.path ?? path.join(dir, "missing"),
      branch: wt?.branch ?? "unused", baseBranch: "main", baseCommit: wt?.baseCommit ?? "unused",
      specOrig: path.join(repo, "spec.md"), specRel: "spec.md", model: "test", effort: "high",
      timeoutMin: 1, fixCount: 0, runs: [],
      usage: { input_tokens: 0, output_tokens: 0, cached_input_tokens: 0, reasoning_output_tokens: 0 },
    };
    fs.mkdirSync(dir, { recursive: true });
    jobs.writeJob(dir, job);
    return job;
  }
  const post = (id: string, body: string, csrf = true) => api(`/api/jobs/${id}/close`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(csrf ? { "x-codex-orch-csrf": "1" } : {}) },
    body,
  });

  await t.test("enregistre la raison et la PR, puis refuse une nouvelle clôture", async () => {
    const job = fixture("close-done", "done", true);
    const prUrl = "https://github.com/o/r/pull/80";
    const result = await post(job.id, JSON.stringify({ reason: "  Livrée par la PR #80  ", prUrl }));
    assert.deepEqual(result, { status: 200, body: { ok: true, state: "merged" } });
    const closed = jobs.loadJob(cfg, job.id);
    assert.equal(closed.state, "merged");
    assert.equal(closed.closeReason, "Livrée par la PR #80");
    assert.equal(closed.prUrl, prUrl);
    assert.equal(fs.existsSync(job.worktree), false);
    assert.equal((await post(job.id, "{}")).status, 409);
    assert.deepEqual(jobs.loadJob(cfg, job.id), closed);
  });

  await t.test("accepte une raison vide et un lien omis", async () => {
    const job = fixture("close-cancelled", "cancelled");
    assert.equal((await post(job.id, '{"reason":"  "}')).status, 200);
    const closed = jobs.loadJob(cfg, job.id);
    assert.equal(closed.closeReason, "Marquée fusionnée depuis le tableau de bord");
    assert.equal(closed.prUrl, undefined);
  });

  await t.test("préserve une tâche active", async () => {
    const job = fixture("close-active", "running");
    const before = jobs.loadJob(cfg, job.id);
    assert.equal((await post(job.id, "{}")).status, 409);
    assert.deepEqual(jobs.loadJob(cfg, job.id), before);
    assert.equal(fs.existsSync(path.join(jobs.jobDir(cfg, job.id), "cancel.flag")), false);
  });

  await t.test("préserve un fichier non commité", async () => {
    const job = fixture("close-dirty", "done", true);
    const file = path.join(job.worktree, "draft.txt");
    fs.writeFileSync(file, "brouillon");
    const before = jobs.loadJob(cfg, job.id);
    assert.deepEqual(await post(job.id, "{}"), {
      status: 409, body: { error: "Modifications non commitées dans le worktree : clôture refusée." },
    });
    assert.equal(fs.readFileSync(file, "utf8"), "brouillon");
    assert.deepEqual(jobs.loadJob(cfg, job.id), before);
  });

  await t.test("refuse le JSON, la raison ou l'URL invalides et exige le CSRF", async () => {
    const job = fixture("close-validation", "done", true);
    const before = jobs.loadJob(cfg, job.id);
    assert.equal((await post(job.id, "{")).status, 400);
    assert.equal((await post(job.id, JSON.stringify({ reason: "x".repeat(301) }))).status, 400);
    const invalidUrl = await post(job.id, JSON.stringify({ prUrl: "javascript:alert(1)" }));
    assert.equal(invalidUrl.status, 400);
    assert.match(invalidUrl.body.error, /pr_url invalide/);
    assert.equal((await post(job.id, "{}", false)).status, 403);
    assert.deepEqual(jobs.loadJob(cfg, job.id), before);
    assert.equal(fs.existsSync(job.worktree), true);
  });
});
