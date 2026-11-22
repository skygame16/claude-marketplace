import { test } from "node:test";
import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { identifyProjects, projectOf, sessionProject } from "../src/projects.ts";
import { createDashboardServer, TOKEN_HEADER } from "../src/dashboard.ts";
import { loadConfig } from "../src/config.ts";
import { jobDir, writeJob, type Job } from "../src/jobs.ts";
import { tempDir } from "./tmp.ts";

function fixture() {
  const root = tempDir("codex-orch-projects-");
  // Empêche la découverte du dépôt de travail si TEMP est dans le worktree.
  fs.writeFileSync(path.join(root, ".git"), "not a repository\n");
  return path.relative(process.cwd(), root);
}

function repository(parent: string, name: string) {
  const root = path.resolve(parent, name);
  fs.mkdirSync(root, { recursive: true });
  execFileSync("git", ["-C", root, "init", "-q"], { windowsHide: true });
  return root;
}

function mascotSeed(key: string): number {
  let hash = 0x811c9dc5;
  for (const byte of Buffer.from(key, "utf8")) { hash ^= byte; hash = Math.imul(hash, 0x01000193); }
  return hash >>> 0;
}

test("identité visuelle des projets : stable, accordée, sans collision évitable et type détecté", () => {
  const parent = fixture();
  const roots = ["cargo", "node", "empty", "missing"].map((name) => path.join(parent, name));
  for (const root of roots.slice(0, 3)) fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(roots[0], "Cargo.toml"), "");
  fs.writeFileSync(path.join(roots[1], "package.json"), "{}");
  const cargo = { key: "cargo-key", name: "cargo", root: roots[0] };
  const node = { key: "node-key", name: "node", root: roots[1] };
  const first = identifyProjects([cargo, node]);
  const again = identifyProjects([cargo, node]);
  assert.deepEqual(first, again);
  for (const project of first) assert.equal(project.hue, [0, 35, 60, 140, 180, 215, 265, 320][project.mascot - 1]);
  assert.notEqual(first[0].mascot, first[1].mascot);
  assert.equal(first[0].kind, "rust");
  assert.equal(first[1].kind, "node");
  assert.equal(identifyProjects([{ key: "web", name: "web", root: roots[1] }])[0].kind, "node");
  assert.equal(identifyProjects([{ key: "empty", name: "empty", root: roots[2] }])[0].kind, "other");
  assert.equal(identifyProjects([{ key: "missing", name: "missing", root: roots[3] }])[0].kind, "other");
});

test("projets : dépôt principal, sous-dossier et worktrees imbriqués ou séparés", () => {
  const parent = fixture();
  const root = repository(parent, "principal");
  const expected = projectOf(root);
  fs.mkdirSync(path.join(root, "src"));
  assert.deepEqual(projectOf(path.join(root, "src")), expected);
  // Écrit le format natif d'un worktree lié sans créer de branche ni de commit.
  for (const [index, worktree] of [path.join(root, ".claude", "worktrees", "x"), path.join(root, ".codex-orch", "worktrees", "y"), path.resolve(parent, "principal-wave2")].entries()) {
    const admin = path.join(root, ".git", "worktrees", String(index));
    fs.mkdirSync(admin, { recursive: true });
    fs.mkdirSync(worktree, { recursive: true });
    fs.writeFileSync(path.join(admin, "commondir"), "../..\n");
    fs.writeFileSync(path.join(admin, "gitdir"), path.join(worktree, ".git") + "\n");
    fs.writeFileSync(path.join(admin, "HEAD"), fs.readFileSync(path.join(root, ".git", "HEAD")));
    fs.writeFileSync(path.join(worktree, ".git"), "gitdir: " + admin + "\n");
    assert.deepEqual(projectOf(worktree), expected);
  }
  assert.equal(expected.name, "principal");
  const real = fs.realpathSync.native(root);
  assert.equal(expected.root, real);
  assert.equal(expected.key, process.platform === "win32" ? real.replace(/\\/g, "/").toLowerCase() : real);
  const modified = projectOf(root);
  modified.name = "modified";
  assert.equal(projectOf(root).name, "principal");
});

test("projets : replis non git, chemins inexistants, git absent et limite du cache", (t) => {
  const root = fixture();
  for (const marker of [".claude", ".codex-orch"]) {
    assert.deepEqual(projectOf(root + "\\" + marker + "\\worktrees\\missing"), projectOf(root));
    assert.deepEqual(projectOf(path.join(root, marker, "worktrees", "missing")), projectOf(root));
  }
  const missing = path.join(root, "absent");
  assert.equal(projectOf(missing).root, path.resolve(missing));
  const oldPath = path.join(root, "cached");
  assert.equal(projectOf(oldPath).root, path.resolve(oldPath));
  const missingGit = t.mock.method(childProcess, "execFileSync", () => { throw new Error("git unavailable"); });
  syncBuiltinESMExports();
  try {
    for (let i = 0; i < 501; i++) {
      const missing = path.join(root, "missing-" + i);
      assert.equal(projectOf(missing).root, path.resolve(missing));
    }
  } finally {
    missingGit.mock.restore();
    syncBuiltinESMExports();
  }
  // Une entrée ancienne doit être évincée et peut désormais être résolue par git.
  fs.mkdirSync(oldPath);
  fs.writeFileSync(path.join(oldPath, ".git"), "gitdir: " + path.join(repository(root, "new-main"), ".git") + "\n");
  assert.equal(projectOf(oldPath).name, "new-main");
});

test("sessions : parent non git, majorité des jobs liés et limites des chemins", () => {
  const parent = fixture();
  const first = projectOf(repository(parent, "first"));
  const second = projectOf(repository(parent, "second"));
  assert.deepEqual(sessionProject(parent, [first, second, second]), second);
  assert.deepEqual(sessionProject(first.root, [second, second]), first);
  assert.deepEqual(sessionProject(parent + "-other", [first]), projectOf(parent + "-other"));
  assert.deepEqual(sessionProject(parent, []), projectOf(parent));
});

test("API : sessions englobantes et jobs exposent leur propre projet", async (t) => {
  const parent = fixture();
  const root = repository(parent, "repo");
  const home = path.join(parent, "home");
  fs.mkdirSync(path.join(home, "claude", "sessions"), { recursive: true });
  fs.writeFileSync(path.join(home, "claude", "sessions", "parent-session.json"), JSON.stringify({ sessionId: "parent-session", cwd: parent }));
  const previous = process.env.CODEX_ORCH_CLAUDE_BIN;
  process.env.CODEX_ORCH_CLAUDE_BIN = path.join(parent, "missing-claude");
  t.after(() => { if (previous === undefined) delete process.env.CODEX_ORCH_CLAUDE_BIN; else process.env.CODEX_ORCH_CLAUDE_BIN = previous; });
  const cfg = loadConfig({ CODEX_ORCH_HOME: home, CODEX_ORCH_CODEX_BIN: path.join(parent, "missing-codex") });
  const id = "project-job";
  const dir = jobDir(cfg, id);
  fs.mkdirSync(dir, { recursive: true });
  const now = new Date().toISOString();
  const job: Job = { id, state: "done", createdAt: now, updatedAt: now, repoRoot: root, worktree: root,
    branch: "unused", baseBranch: "unused", baseCommit: "unused", specRel: "spec.md", specOrig: "spec.md",
    model: "test", effort: "high", timeoutMin: 1, fixCount: 0, runs: [], usage: { input_tokens: 0, output_tokens: 0, cached_input_tokens: 0, reasoning_output_tokens: 0 } };
  writeJob(dir, job);
  fs.writeFileSync(path.join(dir, "session.json"), JSON.stringify({ id: "parent-session" }));
  const rootKey = projectOf(root).key;
  const collisionKey = Array.from({ length: 100 }, (_, i) => `collision-${i}`).find((key) => key !== rootKey && mascotSeed(key) % 8 === mascotSeed(rootKey) % 8)!;
  const collisionDir = jobDir(cfg, "collision-job");
  fs.mkdirSync(collisionDir, { recursive: true });
  writeJob(collisionDir, { ...job, id: "collision-job", project: { key: collisionKey, name: "Collision", root } });
  const server = createDashboardServer(cfg, { token: "test" });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const get = async (route: string) => {
    const response = await fetch(base + route, { headers: { [TOKEN_HEADER]: "test" } });
    assert.equal(response.status, 200);
    return await response.json() as any;
  };
  const overview = await get("/api/overview");
  assert.equal(overview.sessions[0].project.key, projectOf(root).key);
  assert.ok(Number.isInteger(overview.sessions[0].project.hue) && Number.isInteger(overview.sessions[0].project.mascot));
  assert.equal(typeof overview.sessions[0].project.kind, "string");
  assert.equal(overview.sessions[0].jobCount, 1);
  const jobList = (await get("/api/jobs")).jobs;
  const listedProject = jobList.find((listed: any) => listed.id === id).project;
  assert.equal(listedProject.key, projectOf(root).key);
  assert.ok(Number.isInteger(listedProject.hue) && Number.isInteger(listedProject.mascot));
  const detailProject = (await get(`/api/jobs/${id}`)).project;
  const sessionProjectIdentity = overview.sessions[0].project;
  assert.equal(jobList.some((listed: any) => listed.id === "collision-job"), true);
  for (const identity of [detailProject, sessionProjectIdentity]) {
    assert.equal(identity.mascot, listedProject.mascot);
    assert.equal(identity.hue, listedProject.hue);
  }
  const savedRoot = path.join(fs.realpathSync.native(root), "removed");
  const persisted = { key: process.platform === "win32" ? savedRoot.replace(/\\/g, "/").toLowerCase() : savedRoot, name: "Projet conservé", root: savedRoot };
  writeJob(dir, { ...job, repoRoot: path.join(root, "missing"), project: persisted });
  assert.deepEqual((({ hue: _hue, mascot: _mascot, kind: _kind, ...p }) => p)((await get("/api/jobs")).jobs.find((listed: any) => listed.id === id).project), persisted);
  assert.deepEqual((({ hue: _hue, mascot: _mascot, kind: _kind, ...p }) => p)((await get("/api/overview")).sessions[0].project), persisted);
  writeJob(dir, { ...job, project: { key: "invalid", name: 42, root } as any });
  assert.equal((await get("/api/jobs")).jobs.find((listed: any) => listed.id === id).project.key, projectOf(root).key);
});
