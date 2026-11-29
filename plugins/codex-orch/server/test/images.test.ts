import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { imageDimensions, listImageThreads, readImage } from "../src/images.ts";
import { loadConfig } from "../src/config.ts";
import { createDashboardServer, TOKEN_HEADER } from "../src/dashboard.ts";
import { PAGE_CSP } from "../src/access.ts";

const png = Buffer.from(
  "89504e470d0a1a0a0000000d4948445200000002000000010806000000f4227f8a" +
  "00000014494441547801010900f6ff00ff0000ff0000ffff0ff903fda62e70510000000049454e44ae426082",
  "hex",
);

function webpHeader(chunk: string, payload: Buffer): Buffer {
  const buffer = Buffer.alloc(20 + payload.length + (payload.length % 2));
  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(buffer.length - 8, 4);
  buffer.write("WEBP", 8);
  buffer.write(chunk, 12);
  buffer.writeUInt32LE(payload.length, 16);
  payload.copy(buffer, 20);
  return buffer;
}

test("dimensions : PNG, JPEG et variantes WebP", () => {
  const sof0 = Buffer.from("ffc0000b080102030401011100", "hex");
  const sof2 = Buffer.from(sof0);
  sof2[1] = 0xc2;
  const baseline = Buffer.concat([Buffer.from("ffd8ffe000064a464946", "hex"), sof0]);
  const progressive = Buffer.concat([Buffer.from("ffd8ffff01ffd0ff", "hex"), sof2]);
  const vp8 = webpHeader("VP8 ", Buffer.from("1000009d012a04c30281", "hex"));
  const lossless = Buffer.alloc(5);
  lossless[0] = 0x2f;
  lossless.writeUInt32LE(0x0303 | (0x0101 << 14) | (1 << 28), 1);
  const vp8l = webpHeader("VP8L", lossless);
  const vp8x = webpHeader("VP8X", Buffer.from("00000000030201060504", "hex"));

  const fixtures = [
    { format: "png", buffer: png.subarray(0, 33), width: 2, height: 1 },
    { format: "jpeg", buffer: baseline, width: 0x0304, height: 0x0102 },
    { format: "jpeg", buffer: progressive, width: 0x0304, height: 0x0102 },
    { format: "webp", buffer: vp8, width: 0x0304, height: 0x0102 },
    { format: "webp", buffer: vp8l.subarray(0, 25), width: 0x0304, height: 0x0102 },
    { format: "webp", buffer: vp8x, width: 0x010204, height: 0x040507 },
  ] as const;
  for (const { format, buffer, width, height } of fixtures) {
    assert.deepEqual(imageDimensions(buffer, format), { width, height });
    for (let length = 0; length < buffer.length; length++) {
      assert.equal(imageDimensions(buffer.subarray(0, length), format), undefined);
    }
    const invalid = Buffer.from(buffer);
    invalid[0] ^= 0x80;
    assert.equal(imageDimensions(invalid, format), undefined);
  }
});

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
  const latest = path.join(root, other, "latest.png");
  fs.writeFileSync(latest, png); fs.utimesSync(latest, 300, 300);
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
  assert.deepEqual(list[0].images[0], { name: "latest.png", size: png.length, mtime: 300_000, format: "png", width: 2, height: 1 });
  assert.deepEqual(list[1].images.map((image) => image.format), ["webp", "jpeg", "jpeg", "png"]);
  assert.deepEqual(list[1].images[0], { name: "new.webp", size: 13, mtime: 200_000, format: "webp" });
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
  assert.deepEqual(entries[0].images, list[0].images);
  assert.deepEqual(entries[1].images, list[1].images);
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
