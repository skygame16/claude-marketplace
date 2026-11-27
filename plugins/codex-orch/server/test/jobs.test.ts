import { test, before } from "node:test";
import assert from "node:assert/strict";
import childProcess, { spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, type Config } from "../src/config.ts";
import * as jobs from "../src/jobs.ts";
import { closeReason, settleIntegratedJobs } from "../src/job-lifecycle.ts";
import { jobDetailView } from "../src/job-view.ts";
import { projectOf } from "../src/projects.ts";
import { summaryText, diffText, estimateTokens } from "../src/summarize.ts";
import { toolFix, toolResult } from "../src/tools.ts";
import { diffStat, removeWorktree } from "../src/worktree.ts";
import { tempDir } from "./tmp.ts";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-codex.mjs");
const DONE: jobs.JobState[] = ["done", "failed", "timeout", "quota", "cancelled"];

function g(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
}

function makeRepo(): string {
  const d = tempDir("codex-orch-repo-");
  g(d, "init", "-q", "-b", "main");
  g(d, "config", "user.email", "t@t");
  g(d, "config", "user.name", "t");
  fs.writeFileSync(path.join(d, "README.md"), "demo\n");
  g(d, "add", ".");
  g(d, "commit", "-qm", "init");
  fs.mkdirSync(path.join(d, ".codex-orch", "specs"), { recursive: true });
  fs.writeFileSync(path.join(d, ".codex-orch", "specs", "feat.md"), "# Ajouter feat.js\n");
  return d;
}

let cfg: Config;
let record: string;

function setMode(mode: string, write?: string) {
  process.env.FAKE_CODEX_MODE = mode;
  if (write) process.env.FAKE_CODEX_WRITE = write;
  else delete process.env.FAKE_CODEX_WRITE;
}

before(() => {
  process.env.CODEX_ORCH_GRACE_MS = "200";
  const home = tempDir("codex-orch-home-");
  record = path.join(home, "record.jsonl");
  process.env.CODEX_ORCH_HOME = home;
  process.env.CODEX_ORCH_CODEX_BIN = FAKE;
  process.env.CODEX_ORCH_FALLBACK = "fallback-model";
  process.env.FAKE_CODEX_RECORD = record;
  process.env.OPENAI_API_KEY = "sk-test-must-not-leak";
  cfg = { ...loadConfig(), codexSessions: null };
});

const lastRecord = () => {
  const l = fs.readFileSync(record, "utf8").trim().split("\n");
  return JSON.parse(l[l.length - 1]) as { args: string[]; envKeys: string[]; cwd: string; prompt: string };
};

test("cycle complet : implement -> fix (resume) -> merge", async () => {
  const repo = makeRepo();
  setMode("success", "feat.js=export const feat = 1;");
  const j0 = jobs.startImplement(cfg, { spec_path: ".codex-orch/specs/feat.md", workdir: repo });
  assert.deepEqual(j0.project, projectOf(repo));
  assert.deepEqual(jobs.loadJob(cfg, j0.id).project, projectOf(repo));
  assert.match(j0.branch, /^codex-orch\//);
  const j1 = await jobs.waitForState(cfg, j0.id, DONE, 20_000);
  assert.equal(j1.state, "done", j1.error ?? "");
  assert.equal(j1.sessionId, "11111111-2222-3333-4444-555555555555");

  // Spec copié hors suivi, prompt = chemin du spec (pas de contenu recopié)
  assert.ok(fs.existsSync(path.join(j1.worktree, ".codex-orch", "spec.md")));
  assert.match(lastRecord().prompt, /\.codex-orch\/spec\.md/);
  assert.ok(!lastRecord().envKeys.includes("OPENAI_API_KEY"));

  // La branche principale n'est pas touchée ; le job a commité sur sa branche
  assert.ok(!fs.existsSync(path.join(repo, "feat.js")));
  const files = g(j1.worktree, "show", "--name-only", "--format=", "HEAD");
  assert.equal(files, "feat.js");

  const sum = summaryText(j1, cfg.maxSummaryLines, cfg.maxFix);
  assert.ok(sum.split("\n").length <= cfg.maxSummaryLines);
  assert.match(sum, /feat\.js/);
  assert.match(sum, /Tokens Codex/);

  // fix : reprise de session avec seulement le rapport
  const report = path.join(repo, ".codex-orch", "fail.md");
  fs.writeFileSync(report, "test feat échoue : expected 2 got 1");
  jobs.startFix(cfg, j1.id, report);
  const j2 = await jobs.waitForState(cfg, j1.id, DONE, 20_000);
  assert.equal(j2.state, "done", j2.error ?? "");
  assert.equal(j2.fixCount, 1);
  const rec = lastRecord();
  assert.deepEqual(rec.args.slice(0, 3), ["exec", "resume", "11111111-2222-3333-4444-555555555555"]);
  assert.ok(rec.args.includes('sandbox_mode="workspace-write"'));
  assert.equal(path.resolve(rec.cwd), path.resolve(j1.worktree));
  assert.match(rec.prompt, /expected 2 got 1/);
  assert.equal(j2.runs.length, 2);

  // merge squash
  const m = jobs.mergeJob(cfg, j1.id);
  assert.ok(m.ok, m.message);
  assert.match(fs.readFileSync(path.join(repo, "feat.js"), "utf8"), /fixed/);
  assert.ok(!fs.existsSync(j1.worktree));
  assert.equal(g(repo, "branch", "--list", "codex-orch/*"), "");
  assert.equal(g(repo, "status", "--porcelain"), "", "spec et worktrees exclus via info/exclude");
});

test("reprise impossible -> nouvel exec avec spec + rapport", async () => {
  const repo = makeRepo();
  setMode("resume_fail", "a.txt=x");
  const j = jobs.startImplement(cfg, { spec_path: ".codex-orch/specs/feat.md", workdir: repo });
  await jobs.waitForState(cfg, j.id, DONE, 20_000);
  const rep = path.join(repo, "rep.md");
  fs.writeFileSync(rep, "lint KO");
  jobs.startFix(cfg, j.id, rep);
  const j2 = await jobs.waitForState(cfg, j.id, DONE, 20_000);
  assert.equal(j2.state, "done", j2.error ?? "");
  const rec = lastRecord();
  assert.equal(rec.args[1], "--cd", "nouvel exec, pas resume");
  assert.match(rec.prompt, /lint KO/);
  assert.match(rec.prompt, /spec\.md/);
  await jobs.discardJob(cfg, j.id);
});

test("fix : seuil strict sur l'entrée non mise en cache du dernier run, pas sur le cumul du job", async () => {
  const repo = makeRepo();
  setMode("success");
  const j = jobs.startImplement(cfg, { spec_path: ".codex-orch/specs/feat.md", workdir: repo });
  const report = path.join(repo, "report.md");
  fs.writeFileSync(report, "Réparer la vérification ciblée");
  await jobs.waitForState(cfg, j.id, DONE, 20_000);
  for (const threshold of [cfg.freshFixTokens, 1234]) {
    const config = { ...cfg, freshFixTokens: threshold, maxFix: 10 };
    for (const input of [threshold, threshold + 1]) {
      jobs.updateJob(jobs.jobDir(cfg, j.id), (job) => {
        job.usage.input_tokens = 10_000_000;
        // Seule l'entrée non mise en cache compte : ici, aucune n'est en cache.
        job.runs.at(-1)!.usage!.input_tokens = input;
        job.runs.at(-1)!.usage!.cached_input_tokens = 0;
      });
      jobs.startFix(config, j.id, report, { tier: "standard" });
      const fixed = await jobs.waitForState(config, j.id, DONE, 20_000);
      assert.equal(fixed.state, "done", fixed.error ?? "");
      assert.equal(lastRecord().args[1] === "resume", input === threshold);
      assert.equal(fixed.runs.at(-1)!.resumed, input === threshold);
      const task: jobs.Task = JSON.parse(fs.readFileSync(path.join(jobs.jobDir(cfg, j.id), "task.json"), "utf8"));
      if (input > threshold) {
        assert.equal(task.resumeSessionId, undefined);
        assert.match(lastRecord().prompt, /spec\.md/);
        assert.match(lastRecord().prompt, /Réparer la vérification ciblée/);
      }
    }
  }
  // Une grosse entrée presque entièrement en cache reprend la session.
  jobs.updateJob(jobs.jobDir(cfg, j.id), (job) => {
    job.runs.at(-1)!.usage!.input_tokens = 3_000_000;
    job.runs.at(-1)!.usage!.cached_input_tokens = 2_900_000;
  });
  jobs.startFix({ ...cfg, maxFix: 10 }, j.id, report, { tier: "standard" });
  assert.equal((await jobs.waitForState(cfg, j.id, DONE, 20_000)).runs.at(-1)!.resumed, true);
  await jobs.discardJob(cfg, j.id);
});

test("suppression EPERM : retries, prune et branch -D même si rmSync échoue", (t) => {
  const calls: string[][] = [];
  const root = path.resolve("test-repo");
  const worktree = path.join(root, ".codex-orch", "worktrees", "locked");
  const error = Object.assign(new Error("EPERM: dossier occupé"), { code: "EPERM" });
  t.mock.method(childProcess, "spawnSync", (_command: string, args: string[]) => {
    calls.push(args);
    return { status: 1, stdout: "", stderr: "locked" };
  });
  syncBuiltinESMExports();
  t.mock.method(fs, "existsSync", (target: string) => target === worktree);
  t.mock.method(fs, "rmSync", (target: string, options: fs.RmOptions) => {
    assert.equal(target, worktree);
    assert.deepEqual(options, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    throw error;
  });
  try {
    assert.throws(() => removeWorktree(root, worktree, "codex-orch/locked"), (actual) => actual === error);
    assert.deepEqual(calls, [
      ["worktree", "remove", "--force", worktree], ["worktree", "prune"], ["branch", "-D", "codex-orch/locked"],
    ]);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("limite de fix et limite de parallélisme", async () => {
  const repo = makeRepo();
  setMode("success", "b.txt=y");
  const c2 = { ...cfg, maxFix: 1 };
  const j = jobs.startImplement(c2, { spec_path: ".codex-orch/specs/feat.md", workdir: repo });
  await jobs.waitForState(c2, j.id, DONE, 20_000);
  const rep = path.join(repo, "rep.md");
  fs.writeFileSync(rep, "x");
  jobs.startFix(c2, j.id, rep);
  await jobs.waitForState(c2, j.id, DONE, 20_000);
  assert.throws(() => jobs.startFix(c2, j.id, rep), /Limite de 1/);

  setMode("hang");
  const c1 = { ...cfg, maxParallel: 1 };
  const h = jobs.startImplement(c1, { spec_path: ".codex-orch/specs/feat.md", workdir: repo });
  await jobs.waitForState(c1, h.id, ["running"], 10_000);
  assert.throws(() => jobs.startImplement(c1, { spec_path: ".codex-orch/specs/feat.md", workdir: repo }), /Déjà 1 job/);

  // annulation
  jobs.cancelJob(c1, h.id);
  const hc = await jobs.waitForState(c1, h.id, DONE, 30_000);
  assert.equal(hc.state, "cancelled");
  await jobs.discardJob(c1, h.id);
  await jobs.discardJob(c1, j.id);
});

test("quota : état quota avec heure de reset", async () => {
  const repo = makeRepo();
  setMode("quota");
  const j = jobs.startImplement(cfg, { spec_path: ".codex-orch/specs/feat.md", workdir: repo });
  const q = await jobs.waitForState(cfg, j.id, DONE, 20_000);
  assert.equal(q.state, "quota", `${q.error} :: ${JSON.stringify(q.runs)}`);
  assert.match(q.resetAtLocal ?? "", /heure locale/);
  const s = summaryText(q, 30, 3);
  assert.match(s, /quota ChatGPT épuisé/);
  await jobs.discardJob(cfg, j.id);
});

test("quota : travail partiel, diff depuis la branche perdue, reprise sans rapport ni montée de palier", async () => {
  const repo = makeRepo();
  const limited = { ...cfg, maxFix: 0 };
  setMode("quota_partial", "README.md=nouveau contenu\ndeuxième ligne");
  const j = jobs.startImplement(limited, { spec_path: ".codex-orch/specs/feat.md", workdir: repo, tier: "light" });
  let q = await jobs.waitForState(limited, j.id, DONE, 20_000);
  assert.equal(q.state, "quota", q.error ?? "");
  assert.equal(q.usageIncomplete, true);
  assert.equal(q.runs.at(-1)?.usageIncomplete, true);
  assert.equal(q.rawFinal, undefined);
  assert.equal(q.result, null);
  assert.equal(q.progressNotes?.length, 3);
  assert.ok(q.progressNotes!.every((note) => note.length <= 300));
  assert.match(q.progressNotes![0], /^Étape 2/);
  assert.ok(q.resetAt! > Date.now());
  assert.deepEqual(q.partial, { commit: q.headCommit, files: 1, insertions: 2, deletions: 1 });
  assert.equal(g(repo, "show", `${q.branch}:README.md`), "nouveau contenu\ndeuxième ligne");

  const summary = toolResult(limited, { job_id: q.id });
  const ordered = ["Arrêt : quota ChatGPT épuisé", "Travail partiel commité", "Dernières notes de Codex", "Pour reprendre après le reset"];
  for (let i = 1; i < ordered.length; i++) assert.ok(summary.indexOf(ordered[i]) > summary.indexOf(ordered[i - 1]));
  assert.match(summary, /1 fichiers, \+2\/−1/);
  assert.match(summary, /Tokens Codex : non mesurés \(tour interrompu\)/);
  assert.match(summary, /Ne pas fusionner en l'état : travail inachevé/);
  assert.doesNotMatch(summary, /Message final/);
  assert.ok(estimateTokens(summary) <= 1500);
  assert.ok(summary.split("\n").length <= 30);

  const before = fs.readFileSync(record, "utf8");
  assert.throws(() => toolFix(limited, { job_id: q.id }), /Quota encore épuisé jusqu'à .*heure locale/);
  assert.equal(fs.readFileSync(record, "utf8"), before, "aucun processus relancé avant reset");
  assert.equal(jobs.loadJob(limited, q.id).state, "quota");

  const originalDiff = diffText(q, ["README.md"]);
  // La cible vérifiée est exclusivement le worktree temporaire de ce test.
  assert.equal(fs.realpathSync.native(path.dirname(q.worktree)), fs.realpathSync.native(path.join(repo, ".codex-orch", "worktrees")));
  fs.rmSync(q.worktree, { recursive: true, force: true });
  assert.equal(diffText(q, ["README.md"]), originalDiff);
  assert.match(diffStat(q.worktree, q.baseCommit, q), /README.md/);
  assert.equal(toolResult(limited, { job_id: q.id, mode: "diff", files: ["README.md"] }), originalDiff);
  // Ancien job sans statistiques persistées : retrouver le commit de branche.
  assert.match(summaryText({ ...q, partial: undefined, headCommit: undefined }, 30, 0), /Travail partiel commité/);
  assert.match(summaryText({ ...q, state: "done" }, 30, 0), /README.md/);

  // Un répertoire recréé sans métadonnées git ne doit pas être confondu avec le dépôt parent.
  fs.mkdirSync(q.worktree);
  assert.equal(diffText(q, ["README.md"]), originalDiff);
  fs.rmdirSync(q.worktree);
  // Le spec original disparaît aussi : la copie du dossier du job doit suffire.
  fs.unlinkSync(q.specOrig);
  q.resetAt = Date.now() - 1000;
  jobs.writeJob(jobs.jobDir(limited, q.id), q);
  setMode("success", "finished.txt=terminé");
  const response = toolFix(limited, { job_id: q.id, tier: "heavy" });
  assert.match(response, /reprise après interruption, sans itération/);
  q = await jobs.waitForState(limited, q.id, DONE, 20_000);
  assert.equal(q.state, "done", q.error ?? "");
  assert.equal(q.tier, "light");
  assert.equal(q.effort, "medium");
  assert.equal(q.fixCount, 0);
  assert.equal(q.model, j.model);
  assert.equal(q.runs.at(-1)?.resumed, true);
  assert.equal(q.resetAt, undefined);
  assert.equal(q.partial, undefined);
  assert.equal(q.usageIncomplete, true, "l'usage du premier run reste inconnu");
  assert.match(lastRecord().prompt, /Tu as été interrompu \(quota ChatGPT épuisé\)/);
  assert.equal(lastRecord().args[1], "resume");
  assert.match(fs.readFileSync(path.join(q.worktree, "README.md"), "utf8"), /nouveau contenu/);
  assert.ok(fs.existsSync(path.join(q.worktree, q.specRel)));
  assert.throws(() => jobs.startFix(limited, q.id), /failure_report_path est obligatoire pour un job done/);
  await jobs.discardJob(limited, q.id);
});

test("quota sans session : exec neuf avec spec et notes, sans consommer maxFix", async () => {
  const repo = makeRepo();
  setMode("quota_partial", "partial.txt=en cours");
  const j = jobs.startImplement(cfg, { spec_path: ".codex-orch/specs/feat.md", workdir: repo });
  const q = await jobs.waitForState(cfg, j.id, DONE, 20_000);
  q.sessionId = undefined;
  q.resetAt = Date.now() - 1;
  jobs.writeJob(jobs.jobDir(cfg, j.id), q);
  setMode("success");
  jobs.startFix({ ...cfg, maxFix: 0 }, q.id);
  const done = await jobs.waitForState(cfg, q.id, DONE, 20_000);
  assert.equal(done.state, "done", done.error ?? "");
  assert.equal(done.fixCount, 0);
  assert.equal(lastRecord().args[1], "--cd");
  assert.match(lastRecord().prompt, /\.codex-orch\/spec.md/);
  assert.match(lastRecord().prompt, /Étape 4/);
  assert.equal(done.runs.at(-1)?.resumed, false);
  await jobs.discardJob(cfg, q.id);
});

test("timeout et annulation : reprise sans rapport ; échec : rapport requis", async () => {
  for (const state of ["timeout", "cancelled", "failed"] as const) {
    const repo = makeRepo();
    setMode(state === "failed" ? "failed_partial" : "hang_partial", "partial.txt=travail conservé");
    const j = jobs.startImplement(cfg, { spec_path: ".codex-orch/specs/feat.md", workdir: repo, timeout: state === "timeout" ? 0.025 : 1 });
    if (state === "cancelled") {
      for (let i = 0; i < 100 && !jobs.loadJob(cfg, j.id).progressNotes?.length; i++) await new Promise((r) => setTimeout(r, 100));
      jobs.cancelJob(cfg, j.id);
    }
    const stopped = await jobs.waitForState(cfg, j.id, DONE, 30_000);
    assert.equal(stopped.state, state, stopped.error ?? "");
    assert.equal(stopped.partial?.files, 1);
    assert.equal(stopped.usageIncomplete, true);
    assert.equal(stopped.rawFinal, undefined);
    assert.match(summaryText(stopped, 30, 3), /Travail partiel commité/);
    assert.doesNotMatch(summaryText(stopped, 30, 3), /Message final/);
    if (state === "failed") {
      assert.throws(() => jobs.startFix(cfg, j.id), /failure_report_path est obligatoire pour un job failed/);
    } else {
      setMode("success");
      jobs.startFix({ ...cfg, maxFix: 0 }, j.id);
      const done = await jobs.waitForState(cfg, j.id, DONE, 20_000);
      assert.equal(done.state, "done", done.error ?? "");
      assert.equal(done.fixCount, 0);
      assert.equal(done.tier, stopped.tier);
    }
    await jobs.discardJob(cfg, j.id);
  }
});

test("réconciliation : worker mort et worktree orphelin", async () => {
  const repo = makeRepo();
  setMode("success", "c.txt=z");
  const j = jobs.startImplement(cfg, { spec_path: ".codex-orch/specs/feat.md", workdir: repo });
  await jobs.waitForState(cfg, j.id, DONE, 20_000);
  // Simule un job resté « running » après un crash.
  const dir = jobs.jobDir(cfg, j.id);
  const st = jobs.readJobAt(dir);
  st.state = "running";
  st.workerPid = 999_999;
  jobs.writeJob(dir, st);
  // Worktree orphelin
  g(repo, "worktree", "add", "-b", "codex-orch/orphan", path.join(repo, ".codex-orch", "worktrees", "orphan"));
  const notes = jobs.reconcile(cfg);
  assert.ok(notes.some((n) => n.includes("worker mort")), notes.join());
  assert.ok(notes.some((n) => n.includes("orphan")), notes.join());
  assert.equal(jobs.loadJob(cfg, j.id).state, "failed");
  assert.ok(!fs.existsSync(path.join(repo, ".codex-orch", "worktrees", "orphan")));
  await jobs.discardJob(cfg, j.id);
});

test("merge refusé si le dépôt principal a des modifications", async () => {
  const repo = makeRepo();
  setMode("success", "d.txt=w");
  const j = jobs.startImplement(cfg, { spec_path: ".codex-orch/specs/feat.md", workdir: repo });
  await jobs.waitForState(cfg, j.id, DONE, 20_000);
  fs.appendFileSync(path.join(repo, "README.md"), "edit\n");
  const m = jobs.mergeJob(cfg, j.id);
  assert.equal(m.ok, false);
  assert.match(m.message, /non commitées/);
  assert.ok(estimateTokens(m.message) < 1500);
  await jobs.discardJob(cfg, j.id);
  assert.equal(jobs.loadJob(cfg, j.id).state, "discarded");
});

test("abandon : raison enregistrée ; commit déjà intégré dans une autre branche = fusionné", async () => {
  const repo = makeRepo();
  setMode("success", "a.txt=x");
  const kept = jobs.startImplement(cfg, { spec_path: ".codex-orch/specs/feat.md", workdir: repo });
  const dropped = await jobs.waitForState(cfg, kept.id, DONE, 20_000);
  assert.equal(dropped.state, "done", dropped.error ?? "");
  const gone = await jobs.discardJob(cfg, kept.id, "  Approche abandonnée : doublon du job précédent  ");
  assert.equal(gone.state, "discarded");
  assert.equal(gone.closeReason, "Approche abandonnée : doublon du job précédent");

  const integrated = jobs.startImplement(cfg, { spec_path: ".codex-orch/specs/feat.md", workdir: repo });
  const done = await jobs.waitForState(cfg, integrated.id, DONE, 20_000);
  assert.ok(done.headCommit);
  // Flux PR : Claude intègre la branche de la tâche dans une branche de fonctionnalité, puis nettoie.
  g(repo, "branch", "feat/pr", done.branch);
  const closed = await jobs.discardJob(cfg, integrated.id);
  assert.equal(closed.state, "merged");
  assert.match(closed.closeReason ?? "", /feat\/pr/);

  const silent = jobs.startImplement(cfg, { spec_path: ".codex-orch/specs/feat.md", workdir: repo });
  await jobs.waitForState(cfg, silent.id, DONE, 20_000);
  assert.match((await jobs.discardJob(cfg, silent.id)).closeReason ?? "", /sans raison donnée/);
});

test("tâche intégrée par PR en squash : réglée automatiquement, sauf worktree modifié", async () => {
  const repo = makeRepo();
  setMode("success", "a.txt=x");
  const squashed = jobs.startImplement(cfg, { spec_path: ".codex-orch/specs/feat.md", workdir: repo });
  const done = await jobs.waitForState(cfg, squashed.id, DONE, 20_000);
  assert.equal(done.state, "done", done.error ?? "");
  const dirty = jobs.startImplement(cfg, { spec_path: ".codex-orch/specs/feat.md", workdir: repo });
  const other = await jobs.waitForState(cfg, dirty.id, DONE, 20_000);
  // Même contenu dans main, mais par un autre commit (squash) : aucune branche ne contient le commit de la tâche.
  g(repo, "merge", "--squash", done.branch);
  g(repo, "commit", "-qm", "squash PR");
  fs.writeFileSync(path.join(other.worktree, "brouillon.txt"), "non commité");
  const settled = await settleIntegratedJobs(cfg);
  assert.ok(settled.includes(done.id));
  assert.ok(!settled.includes(other.id), "worktree modifié : laissé à Claude");
  const after = jobs.loadJob(cfg, done.id);
  assert.equal(after.state, "merged");
  assert.match(after.closeReason ?? "", /déjà dans main/);
  assert.equal(fs.existsSync(done.worktree), false);
  assert.equal(jobs.loadJob(cfg, other.id).state, "done");
  assert.deepEqual(await settleIntegratedJobs(cfg), [], "main inchangée : pas de nouveau passage");
  fs.rmSync(path.join(other.worktree, "brouillon.txt"));
  await jobs.discardJob(cfg, other.id, "test");
});

test("clôture integrated : fusionnée avec raison et PR, même sans trace git ; job actif annulé puis clos", async () => {
  const repo = makeRepo();
  setMode("success", "a.txt=x");
  const started = jobs.startImplement(cfg, { spec_path: ".codex-orch/specs/feat.md", workdir: repo });
  const done = await jobs.waitForState(cfg, started.id, DONE, 20_000);
  assert.equal(done.state, "done", done.error ?? "");
  // Garde-fous avant tout effet : lien refusé, job intact.
  await assert.rejects(jobs.discardJob(cfg, done.id, "x", { prUrl: "https://github.com/o/r/pull/1" }), /exige integrated/);
  for (const bad of ["javascript:alert(1)", "https://user:pw@github.com/o/r/pull/1", "pas une url"]) {
    await assert.rejects(jobs.discardJob(cfg, done.id, "x", { integrated: true, prUrl: bad }), /pr_url invalide/);
  }
  assert.equal(jobs.loadJob(cfg, done.id).state, "done");
  assert.ok(fs.existsSync(done.worktree));
  // Rien dans main : sans le drapeau, ce job serait abandonné.
  assert.equal(closeReason(done).state, "discarded");
  const closed = await jobs.discardJob(cfg, done.id, "  Livrée par la PR #80 (squash)  ", { integrated: true, prUrl: "https://github.com/o/r/pull/80" });
  assert.equal(closed.state, "merged");
  assert.equal(closed.closeReason, "Livrée par la PR #80 (squash)");
  assert.equal(closed.prUrl, "https://github.com/o/r/pull/80");
  assert.equal(fs.existsSync(done.worktree), false);
  assert.equal(jobDetailView(cfg, done.id, [])?.prUrl, "https://github.com/o/r/pull/80");

  setMode("hang");
  const running = jobs.startImplement(cfg, { spec_path: ".codex-orch/specs/feat.md", workdir: repo });
  await jobs.waitForState(cfg, running.id, ["running"], 10_000);
  const stopped = await jobs.discardJob(cfg, running.id, undefined, { integrated: true });
  assert.equal(stopped.state, "merged");
  assert.equal(stopped.closeReason, "Intégrée par PR, hors codex_merge");
  assert.equal(stopped.prUrl, undefined);
});

test("branche de la tâche réécrite par Claude puis fusionnée : réglée automatiquement", async () => {
  const repo = makeRepo();
  setMode("success", "a.txt=x");
  const started = jobs.startImplement(cfg, { spec_path: ".codex-orch/specs/feat.md", workdir: repo });
  const done = await jobs.waitForState(cfg, started.id, DONE, 20_000);
  assert.equal(done.state, "done", done.error ?? "");
  // Commit retravaillé (autre contenu) à la place de celui de Codex, puis fusionné dans main.
  g(done.worktree, "reset", "-q", "--soft", done.baseCommit);
  fs.writeFileSync(path.join(done.worktree, "a.txt"), "retravaillé");
  g(done.worktree, "add", "-A");
  g(done.worktree, "commit", "-qm", "feat: version PR");
  g(repo, "merge", "-q", "--ff-only", done.branch);
  assert.ok((await settleIntegratedJobs(cfg)).includes(done.id));
  const after = jobs.loadJob(cfg, done.id);
  assert.equal(after.state, "merged");
  assert.match(after.closeReason ?? "", /dans main/);
});

test("deux appels simultanés ne règlent chaque tâche intégrée qu'une fois", async () => {
  const repo = makeRepo();
  const integrated: jobs.Job[] = [];
  for (const file of ["a.txt", "b.txt"]) {
    setMode("success", `${file}=x`);
    const started = jobs.startImplement(cfg, { spec_path: ".codex-orch/specs/feat.md", workdir: repo });
    const done = await jobs.waitForState(cfg, started.id, DONE, 20_000);
    assert.equal(done.state, "done", done.error ?? "");
    g(repo, "merge", "-q", "--ff-only", done.branch);
    integrated.push(done);
  }

  const first = settleIntegratedJobs(cfg);
  const second = settleIntegratedJobs(cfg);
  const [settled, skipped] = await Promise.all([first, second]);
  assert.deepEqual(skipped, []);
  assert.deepEqual(settled.sort(), integrated.map((job) => job.id).sort());
  for (const job of integrated) {
    assert.equal(jobs.loadJob(cfg, job.id).state, "merged");
    assert.equal(fs.existsSync(job.worktree), false);
  }
});

test("la boucle d'événements tourne pendant la suppression d'un worktree", async () => {
  const repo = makeRepo();
  setMode("success", "a.txt=x");
  const started = jobs.startImplement(cfg, { spec_path: ".codex-orch/specs/feat.md", workdir: repo });
  const done = await jobs.waitForState(cfg, started.id, DONE, 20_000);
  assert.equal(done.state, "done", done.error ?? "");
  g(repo, "merge", "-q", "--ff-only", done.branch);

  fs.appendFileSync(path.join(repo, ".git", "info", "exclude"), "\n/build/\n");
  const build = path.join(done.worktree, "build");
  fs.mkdirSync(build);
  for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(build, `${i}.txt`), "x");

  let immediateRan = false;
  const immediate = new Promise<void>((resolve) => setImmediate(() => {
    immediateRan = true;
    resolve();
  }));
  try {
    assert.ok((await settleIntegratedJobs(cfg)).includes(done.id));
    assert.equal(immediateRan, true);
    assert.equal(fs.existsSync(done.worktree), false);
  } finally {
    await immediate;
  }
});
