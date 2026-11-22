import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { listImageThreads, readImage } from "../src/images.ts";
import { loadConfig } from "../src/config.ts";
import { createDashboardServer, TOKEN_HEADER } from "../src/dashboard.ts";
import { PAGE_CSP } from "../src/access.ts";

const thread = "12345678-1234-1234-1234-123456789abc", other = "abcdefab-1234-1234-1234-123456789abc";
test("images : liste, sécurité, authentification, cache et jointure", async (t) => {
  const dir = fs.mkdtempSync(path.join(process.cwd(), "images-test-"));
  const previous = process.env.CODEX_HOME, usage = process.env.CODEX_ORCH_CLAUDE_USAGE;
  process.env.CODEX_HOME = dir; process.env.CODEX_ORCH_CLAUDE_USAGE = "off";
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous;
    if (usage === undefined) delete process.env.CODEX_ORCH_CLAUDE_USAGE; else process.env.CODEX_ORCH_CLAUDE_USAGE = usage;
    assert.equal(path.dirname(dir), process.cwd()); fs.rmSync(dir, {recursive:true, force:true});
  });
  const root = path.join(dir, "generated_images"), folder = path.join(root, thread);
  fs.mkdirSync(folder, {recursive:true}); fs.mkdirSync(path.join(root, other));
  const write = (folder: string, name: string, time: number) => {
    const file = path.join(folder, name); fs.writeFileSync(file, "image fixture"); fs.utimesSync(file, time, time);
  };
  write(folder, "old.png", 100); write(folder, "new.webp", 200); write(folder, "photo.jpg", 150); write(folder, "photo.jpeg", 160);
  write(folder, "secret.txt", 500); write(folder, "unsafe.svg", 500);
  write(path.join(root, other), "latest.png", 300);
  fs.mkdirSync(path.join(folder, "directory.png"));
  await t.test("liens symboliques ignorés", (st) => {
    try { fs.symlinkSync(path.join(root, other), path.join(root, "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"), process.platform === "win32" ? "junction" : "dir"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "EPERM") { st.skip("Création de liens interdite par Windows"); return; } throw error; }
    assert.throws(() => readImage("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", "latest.png"));
    try { fs.symlinkSync(path.join(folder, "old.png"), path.join(folder, "linked.png")); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error; }
  });
  const list = listImageThreads();
  assert.deepEqual(list.map((entry) => entry.thread), [other, thread]);
  assert.deepEqual(list[1].images.map((image) => image.name), ["new.webp", "photo.jpeg", "photo.jpg", "old.png"]);
  assert.equal(list[1].images[0].size, 13); assert.equal(listImageThreads(), list);
  assert.throws(() => readImage(thread, "..png"));
  const home = path.join(dir, "orch"), jobDir = path.join(home, "jobs", "image-job"); fs.mkdirSync(jobDir, {recursive:true});
  const spec = path.join(dir, "spec.md"); fs.writeFileSync(spec, "# Image title\n");
  fs.writeFileSync(path.join(jobDir, "job.json"), JSON.stringify({id:"image-job", sessionId:thread, state:"done", createdAt:new Date().toISOString(), updatedAt:new Date().toISOString(), repoRoot:dir, project:{key:"images-fixture",name:"Images",root:dir}, worktree:dir, specOrig:spec, specRel:"spec.md", requestedModel:"test", runs:[], fixCount:0}));
  fs.writeFileSync(path.join(jobDir, "session.json"), JSON.stringify({id:"claude",name:"Session photo"}));
  const cfg = loadConfig({CODEX_ORCH_HOME:home, CODEX_ORCH_CODEX_BIN:path.join(dir,"missing"), CODEX_ORCH_RETENTION_DAYS:"0", CODEX_ORCH_QUOTA_ADAPT:"0"});
  const server = createDashboardServer(cfg, {token:"test-image-token"});
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }));
  const port = (server.address() as {port:number}).port, base = `http://127.0.0.1:${port}`;
  const headers = {[TOKEN_HEADER]:"test-image-token"};
  for (const route of ["/api/images", `/api/images/${thread}/old.png`]) assert.equal((await fetch(base + route)).status, 403);
  const response = await fetch(base + "/api/images", {headers}); assert.equal(response.status, 200);
  const entries = await response.json(); assert.equal(entries[0].job, null);
  assert.equal(entries[1].job.jobId, "image-job"); assert.equal(entries[1].job.title, "Image title");
  assert.equal(entries[1].job.claudeSession.name, "Session photo"); assert.equal(entries[1].job.project.root, dir);
  for (const [name, type] of [["old.png","image/png"],["photo.jpg","image/jpeg"],["photo.jpeg","image/jpeg"],["new.webp","image/webp"]]) {
    const response = await fetch(`${base}/api/images/${thread}/${name}`, {headers}); assert.equal(response.status, 200); assert.equal(response.headers.get("content-type"), type);
    assert.equal(response.headers.get("cache-control"), "private, max-age=3600");
    const etag = response.headers.get("etag"); assert.ok(etag); assert.equal(await response.text(), "image fixture");
    assert.equal((await fetch(`${base}/api/images/${thread}/${name}`, {headers:{...headers,"if-none-match":etag}})).status, 304);
  }
  // Raw HTTP preserves traversal syntax that fetch/URL would normalize before sending.
  for (const suffix of ["../../jobs", "../auth.json", "%2e%2e%2fauth.png", "..%5cauth.png", "bad\\name.png", "%252e%252e.png", "secret.txt", "linked.png", "directory.png"]) {
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.get({host:"127.0.0.1", port, path:`/api/images/${thread}/${suffix}`,headers}, (res) => {res.resume();resolve(res.statusCode!);}); req.on("error", reject);
    }); assert.ok([400,404].includes(status), `${suffix}: ${status}`);
  }
  assert.match(PAGE_CSP, /img-src 'self' data: blob:/);
});
