// Attente des jobs : codex_wait (waitJobs) et script wait en arrière-plan.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, type Config } from "../src/config.ts";
import * as jobs from "../src/jobs.ts";
import { toolWait, waitCommand } from "../src/tools.ts";
import { killTree } from "../src/codex-runner.ts";
import { tempDir } from "./tmp.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(HERE, "fixtures", "fake-codex.mjs");
const WAIT = path.join(HERE, "..", "src", "wait-main.ts");

function g(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
}

let cfg: Config;
let repo: string;

before(() => {
  process.env.CODEX_ORCH_GRACE_MS = "200";
  process.env.CODEX_ORCH_HOME = tempDir("codex-orch-wait-");
  process.env.CODEX_ORCH_CODEX_BIN = FAKE;
  delete process.env.FAKE_CODEX_RECORD;
  delete process.env.FAKE_CODEX_WRITE;
  cfg = { ...loadConfig(), codexSessions: null };
  repo = tempDir("codex-orch-waitrepo-");
  g(repo, "init", "-q", "-b", "main");
  g(repo, "config", "user.email", "t@t");
  g(repo, "config", "user.name", "t");
  fs.writeFileSync(path.join(repo, "README.md"), "demo\n");
  g(repo, "add", ".");
  g(repo, "commit", "-qm", "init");
  fs.writeFileSync(path.join(repo, "spec.md"), "# spec\n");
});

function runWait(args: string[]): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [WAIT, ...args], { env: process.env });
    let out = "";
    c.stdout.on("data", (d) => (out += d));
    c.stderr.on("data", (d) => (out += d));
    c.on("close", (code) => resolve({ code, out }));
  });
}

test("codex_wait rend la main à la fin du job", async () => {
  process.env.FAKE_CODEX_MODE = "success";
  const job = jobs.startImplement(cfg, { spec_path: "spec.md", workdir: repo });
  const text = await toolWait(cfg, { job_ids: [job.id], timeout_sec: 60 });
  assert.match(text, new RegExp(`terminé : ${job.id} · done`));
  assert.match(text, /codex_result/);
  jobs.mergeJob(cfg, job.id);
});

test("délai dépassé : job encore actif, commande d'attente proposée ; puis script wait (code 2, puis 0)", async () => {
  process.env.FAKE_CODEX_MODE = "hang";
  const job = jobs.startImplement(cfg, { spec_path: "spec.md", workdir: repo });
  await jobs.waitForState(cfg, job.id, ["running"], 15_000);

  const text = await toolWait(cfg, { timeout_sec: 1 });
  assert.match(text, new RegExp(`encore actif : ${job.id} · running`));
  assert.ok(text.includes(waitCommand([job.id])));

  const short = await runWait([job.id, "--timeout=1"]);
  assert.equal(short.code, 2, short.out);
  assert.match(short.out, /encore actif/);

  const waiting = runWait([job.id]);
  await new Promise((r) => setTimeout(r, 300));
  jobs.cancelJob(cfg, job.id);
  const r = await waiting;
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, new RegExp(`terminé : ${job.id} · cancelled`));
  await jobs.discardJob(cfg, job.id);
});

test("worker mort : le job passe en failed au lieu d'attendre indéfiniment", async () => {
  process.env.FAKE_CODEX_MODE = "hang";
  const job = jobs.startImplement(cfg, { spec_path: "spec.md", workdir: repo });
  const running = await jobs.waitForState(cfg, job.id, ["running"], 15_000);
  // Simule un worker tué brutalement (redémarrage, crash) : l'état reste « running ».
  if (running.workerPid) killTree(running.workerPid, true);
  if (running.codexPid) killTree(running.codexPid, true);
  assert.equal(jobs.loadJob(cfg, job.id).state, "running");

  const r = await jobs.waitJobs(cfg, [job.id], { timeoutMs: 20_000, pollMs: 200 });
  assert.equal(r.timedOut, false);
  assert.equal(r.finished[0].state, "failed");
  assert.match(r.finished[0].error ?? "", /Worker interrompu/);
  await jobs.discardJob(cfg, job.id);
});

test("aucun job actif : réponse immédiate", async () => {
  assert.equal(await toolWait(cfg, {}), "Aucun job actif à attendre.");
  const r = await runWait([]);
  assert.equal(r.code, 0);
  assert.match(r.out, /Aucun job actif/);
});
