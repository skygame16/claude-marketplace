import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import * as store from "../src/job-store.ts";
import * as jobs from "../src/jobs.ts";
import { writeFileAtomic, writeNewestSnapshot } from "../src/atomic-file.ts";
import { gunzipSync } from "node:zlib";
import { tempDir } from "./tmp.ts";

function job(id: string, state: store.JobState): store.Job {
  const now = new Date().toISOString();
  return {
    id, state, createdAt: now, updatedAt: now, repoRoot: "/r", worktree: "/r/wt", branch: "b", baseCommit: "c", baseBranch: "main",
    specRel: "s.md", specOrig: "/r/s.md", model: "m", effort: "high", timeoutMin: 1, fixCount: 0, runs: [],
    usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 },
  };
}
function place(home: string, j: store.Job): string {
  const dir = store.jobDirIn(home, j.id);
  fs.mkdirSync(dir, { recursive: true });
  store.writeJob(dir, j);
  return dir;
}

test("registre : table des transitions", () => {
  for (const [from, to] of [["queued", "running"], ["running", "quota"], ["quota", "queued"], ["failed", "merged"], ["done", "discarded"], ["running", "running"]] as const) {
    assert.ok(store.canTransition(from, to), `${from} → ${to}`);
  }
  for (const [from, to] of [["merged", "queued"], ["discarded", "merged"], ["done", "running"], ["running", "queued"], ["queued", "done"]] as const) {
    assert.ok(!store.canTransition(from, to), `${from} → ${to}`);
  }
});

test("registre : updateJob relit la dernière version et refuse une transition interdite", () => {
  const home = tempDir("codex-orch-store-");
  const dir = place(home, job("a", "running"));
  // Un autre processus a ajouté des notes après notre lecture : elles survivent.
  const stale = store.readJobAt(dir);
  store.updateJob(dir, (j) => { j.progressNotes = ["note du worker"]; });
  const after = store.updateJob(dir, (j) => { j.state = "done"; });
  assert.deepEqual(after.progressNotes, ["note du worker"]);
  assert.equal(stale.progressNotes, undefined);
  // Fusionnée : plus aucune transition, et rien n'est écrit.
  store.updateJob(dir, (j) => { j.state = "merged"; });
  assert.throws(() => store.updateJob(dir, (j) => { j.state = "queued"; }), store.TransitionError);
  assert.equal(store.readJobAt(dir).state, "merged");
  // Renvoyer false n'écrit rien.
  const before = fs.readFileSync(path.join(dir, "job.json"), "utf8");
  store.updateJob(dir, (j) => { j.error = "x"; return false; });
  assert.equal(fs.readFileSync(path.join(dir, "job.json"), "utf8"), before);
  assert.equal(fs.existsSync(path.join(dir, "job.lock")), false);
});

test("registre : un verrou abandonné est repris, un verrou frais bloque", () => {
  const home = tempDir("codex-orch-store-");
  const dir = place(home, job("b", "done"));
  const lock = path.join(dir, "job.lock");
  fs.writeFileSync(lock, "");
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, old, old);
  assert.equal(store.updateJob(dir, (j) => { j.error = "repris"; }).error, "repris");
  assert.equal(fs.existsSync(lock), false);
});

test("registre : un worker mort ne fait plus perdre ce que le worker a écrit", () => {
  const home = tempDir("codex-orch-store-");
  const cfg = { ...loadConfig(), home };
  const j = job("dead", "running");
  j.workerPid = 2 ** 22 + 12345; // PID inexistant
  j.runs = [{ kind: "implement", startedAt: j.createdAt, model: "m", effort: "high" }];
  const dir = place(home, j);
  const seen = store.readJobAt(dir);
  // Dernière écriture du worker avant de mourir, après la lecture de l'appelant.
  store.updateJob(dir, (x) => { x.progressNotes = ["dernière étape"]; x.sessionId = "sess"; });
  assert.equal(jobs.failIfWorkerDead(cfg, seen), true);
  const saved = store.readJobAt(dir);
  assert.equal(saved.state, "failed");
  assert.deepEqual(saved.progressNotes, ["dernière étape"]);
  assert.equal(saved.sessionId, "sess");
  assert.equal(saved.runs[0].outcome, "failed");
  assert.equal(seen.state, "failed");
});

test("registre : écriture atomique sans fichier temporaire laissé", () => {
  const dir = tempDir("codex-orch-store-");
  const file = path.join(dir, "sub", "x.json");
  writeFileAtomic(file, "1");
  writeFileAtomic(file, "2");
  assert.equal(fs.readFileSync(file, "utf8"), "2");
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ["x.json"]);
});

test("écriture : un relevé plus ancien n’écrase jamais un relevé plus récent", () => {
  const file = path.join(tempDir("codex-orch-snap-"), "claude-limits.json");
  assert.equal(writeNewestSnapshot(file, { observedAt: "2026-11-15T10:00:00Z", v: 1 } as any), true);
  assert.equal(writeNewestSnapshot(file, { observedAt: "2026-11-15T09:00:00Z", v: 0 } as any), false);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).v, 1);
  assert.equal(writeNewestSnapshot(file, { observedAt: "2026-11-15T11:00:00Z", v: 2 } as any), true);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).v, 2);
});

test("registre : une tâche interrompue sans suite depuis 12 h est en suspens", () => {
  const j = job("s", "quota");
  const now = Date.parse(j.updatedAt);
  assert.equal(store.jobFacts(j, now + 3600_000).stale, false);
  assert.equal(store.jobFacts(j, now + store.STALE_AFTER_MS + 1).stale, true);
  assert.equal(store.jobFacts({ ...j, resetAt: now + 2 * store.STALE_AFTER_MS }, now + store.STALE_AFTER_MS + 1).stale, false);
  for (const state of ["done", "running", "merged"] as const) assert.equal(store.jobFacts({ ...j, state }, now + 2 * store.STALE_AFTER_MS).stale, false, state);
});

test("rétention : supprime seulement les dossiers clos expirés sans worktree et archive les journaux", (t) => {
  const home = tempDir("codex-orch-retention-");
  t.after(() => {
    assert.equal(path.dirname(home), path.resolve(os.tmpdir()));
    fs.rmSync(home, { recursive: true, force: true });
  });
  const now = Date.now(), old = new Date(now - 31 * 86400_000).toISOString();
  const add = (id: string, state: store.JobState, updatedAt = old) => {
    const j = { ...job(id, state), updatedAt, worktree: path.join(home, "missing-" + id) };
    const dir = place(home, j);
    j.updatedAt = updatedAt;
    fs.writeFileSync(path.join(dir, "job.json"), JSON.stringify(j));
    return { j, dir };
  };
  add("old-merged", "merged"); add("old-discarded", "discarded");
  const recent = add("recent", "merged", new Date(now - 86400_000).toISOString());
  add("boundary", "discarded", new Date(now - 30 * 86400_000).toISOString());
  for (const state of ["queued", "running", "done", "quota", "failed", "cancelled", "timeout"] as const) add(state, state);
  const kept = add("worktree", "discarded");
  fs.mkdirSync(kept.j.worktree);
  const invalid = add("invalid", "merged");
  fs.writeFileSync(path.join(invalid.dir, "job.json"), "{");
  add("invalid-date", "merged", "invalid");
  const log = '{"type":"test"}\n';
  fs.writeFileSync(path.join(recent.dir, "events.jsonl"), log);
  const active = store.jobDirIn(home, "running");
  fs.writeFileSync(path.join(active, "events.jsonl"), log);
  assert.deepEqual(store.pruneClosedJobs(home, 30, now).sort(), ["old-discarded", "old-merged"]);
  for (const id of ["recent", "boundary", "worktree", "invalid", "invalid-date", "queued", "running", "done", "quota", "failed", "cancelled", "timeout"]) assert.ok(fs.existsSync(store.jobDirIn(home, id)), id);
  assert.equal(fs.existsSync(path.join(recent.dir, "events.jsonl")), false);
  assert.equal(gunzipSync(fs.readFileSync(path.join(recent.dir, "events.jsonl.gz"))).toString(), log);
  assert.ok(fs.existsSync(path.join(active, "events.jsonl")));
  assert.deepEqual(store.pruneClosedJobs(home, 30, now), []);
  add("disabled", "merged");
  assert.deepEqual(store.pruneClosedJobs(home, 0, now), []);
  assert.ok(fs.existsSync(store.jobDirIn(home, "disabled")));
  assert.ok(store.pruneClosedJobs(home, 1, now + 1).includes("disabled"));
});

test("cache : job.json inchangé non relu, changement de taille vu, copies et worker.pid indépendants", (t) => {
  const home = tempDir("codex-orch-cache-");
  t.after(() => {
    assert.equal(path.dirname(home), path.resolve(os.tmpdir()));
    fs.rmSync(home, { recursive: true, force: true });
  });
  const dir = place(home, job("cached", "running")), file = path.join(dir, "job.json");
  const read = fs.readFileSync;
  let reads = 0;
  t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
    if (String(args[0]) === file) reads++;
    return read(...args);
  });
  const first = store.listJobsIn(home)[0];
  first.runs.push({ kind: "fix", startedAt: first.createdAt, model: "m", effort: "high" });
  fs.writeFileSync(path.join(dir, "worker.pid"), "12345");
  const second = store.listJobsIn(home)[0];
  assert.equal(second.workerPid, 12345);
  assert.deepEqual(second.runs, []);
  assert.equal(reads, 1);
  const stat = fs.statSync(file);
  fs.writeFileSync(file, JSON.stringify({ ...second, error: "changed" }));
  fs.utimesSync(file, stat.atime, stat.mtime);
  assert.equal(store.listJobsIn(home)[0].error, "changed");
  assert.equal(reads, 2);
  fs.unlinkSync(file);
  assert.deepEqual(store.listJobsIn(home), []);
});
