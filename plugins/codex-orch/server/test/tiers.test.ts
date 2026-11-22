import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, nextTier, timeoutForTier, TIERS, validateEffort, type Config, type Effort, type Tier } from "../src/config.ts";
import * as jobs from "../src/jobs.ts";
import { toolImplement, toolFix } from "../src/tools.ts";
import { statusLine, summaryText } from "../src/summarize.ts";
import { checkAll } from "../src/check.ts";
import { tempDir } from "./tmp.ts";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-codex.mjs");
const DONE: jobs.JobState[] = ["done", "failed", "timeout", "quota", "cancelled"];

test("paliers par défaut et compatibilité modèle/effort", () => {
  assert.deepEqual(TIERS, ["light", "standard", "heavy"]);
  assert.deepEqual(loadConfig({}).tiers, {
    light: { model: "gpt-6-luna", effort: "medium" },
    standard: { model: "gpt-6.1-sol", effort: "medium" },
    heavy: { model: "gpt-6.1-sol", effort: "high" },
  });
  assert.deepEqual(loadConfig({ CODEX_ORCH_MODEL: "custom", CODEX_ORCH_EFFORT: "max" }).tiers, {
    light: { model: "gpt-6-luna", effort: "medium" },
    standard: { model: "custom", effort: "max" },
    heavy: { model: "custom", effort: "high" },
  });
  assert.deepEqual(TIERS.map(nextTier), ["standard", "heavy", "heavy"]);
});

test("paliers personnalisés, espaces et effort low relevé", () => {
  const cfg = loadConfig({
    CODEX_ORCH_TIER_LIGHT: " small : LOW ",
    CODEX_ORCH_TIER_STANDARD: "middle:MEDIUM",
    CODEX_ORCH_TIER_HEAVY: "big:max",
  });
  assert.deepEqual(cfg.tiers, {
    light: { model: "small", effort: "medium" },
    standard: { model: "middle", effort: "medium" },
    heavy: { model: "big", effort: "max" },
  });
  const low = loadConfig({ CODEX_ORCH_EFFORT: "low" });
  assert.equal(low.effort, "low", "les réglages personnalisés restent compatibles");
  assert.equal(low.tiers.standard.effort, "medium");
});

test("délais par palier, surcharges globales et seuil de nouvel exec", () => {
  const defaults = loadConfig({});
  assert.deepEqual(TIERS.map((tier) => timeoutForTier(defaults, tier)), [10, 20, 30]);
  assert.equal(defaults.freshFixTokens, 1_500_000);
  assert.equal(loadConfig({ CODEX_ORCH_FRESH_FIX_TOKENS: "42" }).freshFixTokens, 42);
  assert.equal(loadConfig({ CODEX_ORCH_FRESH_FIX_TOKENS: "invalide" }).freshFixTokens, 1_500_000);
  for (const env of [{ CODEX_ORCH_TIMEOUT: "7" }, { CODEX_ORCH_TIMEOUT_MIN: "7" }, { CODEX_ORCH_TIMEOUT: "7", CODEX_ORCH_TIMEOUT_MIN: "9" }]) {
    const config = loadConfig(env);
    assert.deepEqual(TIERS.map((tier) => timeoutForTier(config, tier)), [7, 7, 7]);
    assert.equal(timeoutForTier(config, "light", 3), 3);
  }
  assert.equal(timeoutForTier(loadConfig({ CODEX_ORCH_TIMEOUT: "30" }), "light"), 30);
});

test("paliers mal formés : conservation du défaut de chaque palier", () => {
  for (const tier of TIERS) {
    for (const value of ["", "model", ":high", "model:", " : ", "model:high:extra", "model:unknown"]) {
      const cfg = loadConfig({ [`CODEX_ORCH_TIER_${tier.toUpperCase()}`]: value });
      assert.deepEqual(cfg.tiers, loadConfig({}).tiers, `${tier}: ${value}`);
    }
  }
});

test("ultra refusé dans chaque palier avec la même erreur que validateEffort", () => {
  let expected = "";
  try { validateEffort("ultra"); } catch (e) { expected = (e as Error).message; }
  assert.ok(expected);
  for (const tier of TIERS) {
    assert.throws(
      () => loadConfig({ [`CODEX_ORCH_TIER_${tier.toUpperCase()}`]: "model: ULTRA " }),
      { message: expected },
    );
  }
});

let cfg: Config;
let repo: string;
let record: string;
let report: string;
const savedEnv = { ...process.env };

before(() => {
  const home = tempDir("codex-orch-tiers-");
  record = path.join(home, "record.jsonl");
  Object.assign(process.env, {
    CODEX_ORCH_HOME: home,
    CODEX_ORCH_CODEX_BIN: FAKE,
    FAKE_CODEX_MODE: "success",
    FAKE_CODEX_RECORD: record,
  });
  delete process.env.FAKE_CODEX_WRITE;
  // Les tests ne dépendent pas des réglages de paliers de la machine hôte.
  for (const key of ["CODEX_ORCH_MODEL", "CODEX_ORCH_FALLBACK", "CODEX_ORCH_EFFORT", ...TIERS.map((t) => `CODEX_ORCH_TIER_${t.toUpperCase()}`)]) {
    delete process.env[key];
  }
  cfg = loadConfig({ CODEX_ORCH_HOME: home, CODEX_ORCH_CODEX_BIN: FAKE, CODEX_ORCH_MAX_FIX: "6", CODEX_ORCH_QUOTA_ADAPT: "0" });
  repo = tempDir("codex-orch-tiersrepo-");
  const git = (...args: string[]) => {
    const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
  };
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  fs.writeFileSync(path.join(repo, "README.md"), "demo\n");
  git("add", ".");
  git("commit", "-qm", "init");
  fs.writeFileSync(path.join(repo, "spec.md"), "# Implémenter la tâche\n");
  report = path.join(repo, "report.md");
  fs.writeFileSync(report, "Corriger le test en échec");
});

after(async () => {
  for (const job of jobs.listJobs(cfg)) await jobs.discardJob(cfg, job.id);
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
});

function lastRecord(): { args: string[]; prompt: string } {
  const lines = fs.readFileSync(record, "utf8").trim().split("\n");
  return JSON.parse(lines.at(-1)!);
}

async function finished(config: Config, id: string, tier: Tier | undefined, model: string, effort: Effort): Promise<jobs.Job> {
  const job = await jobs.waitForState(config, id, DONE, 20_000);
  assert.equal(job.state, "done", job.error ?? "");
  assert.equal(job.model, model);
  assert.equal(job.effort, effort);
  assert.equal(job.tier, tier);
  const run = job.runs.at(-1)!;
  assert.equal(run.model, model);
  assert.equal(run.effort, effort);
  assert.equal(run.tier, tier);
  const args = lastRecord().args;
  assert.equal(args[args.indexOf("-m") + 1], model);
  assert.ok(args.includes(`model_reasoning_effort="${effort}"`));
  assert.ok(!args.some((arg) => /service_tier|priority/.test(arg)));
  const label = `${model} · ${effort} · ${tier ?? "personnalisé"}`;
  assert.ok(statusLine(job).includes(label));
  assert.ok(summaryText(job, 30, config.maxFix).includes(label));
  return job;
}

function implement(config: Config, options: Partial<Parameters<typeof toolImplement>[1]> = {}): string {
  const text = toolImplement(config, { spec_path: "spec.md", workdir: repo, ...options });
  const id = /job_id: (\S+)/.exec(text)![1];
  const job = jobs.loadJob(config, id);
  assert.ok(text.includes(`palier ${job.tier ?? "personnalisé"} (${job.model}, effort ${job.effort})`));
  assert.match(text, new RegExp(`timeout ${job.timeoutMin} min`));
  assert.ok(text.includes(`worktree: ${job.worktree}`));
  assert.ok(text.includes(`branche: ${job.branch}`));
  assert.match(text, /node ".*wait-main\.ts"/);
  assert.doesNotMatch(text, /Ne lisez pas|Ne surveillez pas|run_in_background|ou appelez/);
  return id;
}

test("implement light ; premier fix light, puis standard → heavy et palier explicite", async () => {
  const id = implement(cfg, { tier: "light" });
  let job = await finished(cfg, id, "light", "gpt-6-luna", "medium");
  assert.notEqual(lastRecord().args[1], "resume");
  for (const [tier, model, effort] of [["light", "gpt-6-luna", "medium"], ["standard", "gpt-6.1-sol", "medium"], ["heavy", "gpt-6.1-sol", "high"]] as const) {
    const previous = job.tier;
    const previousModel = job.model;
    const text = toolFix(cfg, { job_id: id, failure_report_path: report });
    assert.ok(text.includes(`palier ${tier} (${model}, effort ${effort})`));
    if (previous !== tier) assert.ok(text.includes(`${previous} → ${tier}`));
    else assert.ok(!text.includes("→"));
    job = await finished(cfg, id, tier, model, effort);
    assert.equal(job.timeoutMin, cfg.tierTimeoutMin[tier]);
    assert.ok(text.includes(`timeout ${job.timeoutMin} min`));
    assert.ok(text.includes(`worktree: ${job.worktree}`));
    assert.ok(text.includes(`branche: ${job.branch}`));
    assert.doesNotMatch(text, /Attente sans tokens|ou codex_wait/);
    assert.equal(lastRecord().args[1] === "resume", previousModel === job.model);
    assert.equal(job.runs.at(-1)!.resumed, previousModel === job.model);
  }
  // Un palier explicite peut redescendre, puis rester au même niveau.
  for (let i = 0; i < 2; i++) {
    const previousModel = job.model;
    toolFix(cfg, { job_id: id, failure_report_path: report, tier: "light" });
    job = await finished(cfg, id, "light", "gpt-6-luna", "medium");
    assert.equal(lastRecord().args[1] === "resume", previousModel === job.model);
  }
  assert.deepEqual(job.runs.map((r) => r.tier), ["light", "light", "standard", "heavy", "light", "light"]);
  assert.deepEqual(job.runs.map((r) => r.effort), ["medium", "medium", "medium", "high", "medium", "medium"]);
});

test("implement : standard par défaut, réglages explicites prioritaires ou personnalisés", async () => {
  const custom: Config = { ...cfg, tiers: { ...cfg.tiers, standard: { model: "standard-model", effort: "max" } } };
  const cases: { options: Partial<Parameters<typeof toolImplement>[1]>; tier?: Tier; model: string; effort: Effort }[] = [
    { options: {}, tier: "standard", model: "standard-model", effort: "max" },
    { options: { tier: "light", model: "override", effort: "xhigh" }, tier: "light", model: "override", effort: "xhigh" },
    { options: { tier: "light", model: "override" }, tier: "light", model: "override", effort: "medium" },
    { options: { tier: "light", effort: "high" }, tier: "light", model: "gpt-6-luna", effort: "high" },
    { options: { model: "override" }, model: "override", effort: "medium" },
    { options: { effort: "medium" }, model: "gpt-6.1-sol", effort: "medium" },
  ];
  for (const c of cases) {
    const id = implement(custom, c.options);
    await finished(custom, id, c.tier, c.model, c.effort);
    if (!c.tier) {
      jobs.startFix(custom, id, report);
      await finished(custom, id, undefined, c.model, c.effort);
      assert.equal(lastRecord().args[1], "resume", "un job personnalisé conserve ses réglages");
    }
  }
});

test("changement de modèle : nouvel exec avec spec + rapport, puis reprise compatible", async () => {
  const custom: Config = { ...cfg, tiers: { ...cfg.tiers, standard: { model: "other-model", effort: "high" } } };
  const id = implement(custom, { tier: "light" });
  await finished(custom, id, "light", "gpt-6-luna", "medium");
  const text = toolFix(custom, { job_id: id, failure_report_path: report, tier: "standard" });
  assert.match(text, /light → standard/);
  assert.match(text, /nouvel exec/);
  let job = await finished(custom, id, "standard", "other-model", "high");
  assert.notEqual(lastRecord().args[1], "resume");
  assert.equal(job.runs.at(-1)!.resumed, false);
  assert.match(lastRecord().prompt, /spec\.md/);
  assert.match(lastRecord().prompt, /Corriger le test en échec/);
  const task = JSON.parse(fs.readFileSync(path.join(jobs.jobDir(custom, id), "task.json"), "utf8")) as jobs.Task;
  assert.equal(task.resumeSessionId, undefined);
  jobs.startFix(custom, id, report, { tier: "standard" });
  job = await finished(custom, id, "standard", "other-model", "high");
  assert.equal(lastRecord().args[1], "resume");
  assert.equal(job.runs.at(-1)!.resumed, true);
});

test("le premier fix conserve aussi un modèle et un effort explicitement personnalisés", async () => {
  const id = implement(cfg, { tier: "light", model: "override", effort: "xhigh" });
  const initial = await finished(cfg, id, "light", "override", "xhigh");
  jobs.startFix(cfg, id, report);
  const fixed = await finished(cfg, id, "light", "override", "xhigh");
  assert.equal(fixed.sessionId, initial.sessionId);
  assert.equal(lastRecord().args[1], "resume");
});

test("délais implement et fix : palier, environnement et paramètre explicite", async () => {
  for (const [config, options, expected] of [
    [cfg, { tier: "light" }, 10],
    [cfg, { tier: "standard" }, 20],
    [cfg, { tier: "heavy" }, 30],
    [{ ...cfg, timeoutOverrideMin: 7 }, { tier: "light" }, 7],
    [{ ...cfg, timeoutOverrideMin: 7 }, { tier: "light", timeout: 4 }, 4],
  ] as const) {
    const id = implement(config, options);
    const job = await jobs.waitForState(config, id, DONE, 20_000);
    assert.equal(job.state, "done", job.error ?? "");
    assert.equal(job.timeoutMin, expected);
    jobs.startFix(config, id, report, { tier: "heavy" });
    const fixed = await jobs.waitForState(config, id, DONE, 20_000);
    assert.equal(fixed.state, "done", fixed.error ?? "");
    assert.equal(fixed.timeoutMin, options.timeout ?? config.timeoutOverrideMin ?? 30);
  }
});

test("codex_check affiche les trois paliers configurés sur une ligne", async () => {
  const result = await checkAll(cfg, false);
  const line = result.text.split("\n").find((s) => s.startsWith("Paliers :"));
  assert.ok(line);
  for (const tier of TIERS) assert.ok(line.includes(`${tier} = ${cfg.tiers[tier].model}:${cfg.tiers[tier].effort}`));
});

test("light déjà sur le repli : tentative unique vers le modèle principal", async () => {
  const offset = fs.readFileSync(record, "utf8").trim().split("\n").length;
  process.env.FAKE_CODEX_MODE = "unknown_model";
  try {
    const id = implement(cfg, { tier: "light" });
    const job = await jobs.waitForState(cfg, id, DONE, 20_000);
    assert.equal(job.state, "failed");
    const attempts = fs.readFileSync(record, "utf8").trim().split("\n").slice(offset)
      .map((line) => JSON.parse(line) as { args: string[] });
    assert.deepEqual(attempts.map(({ args }) => args[args.indexOf("-m") + 1]),
      [cfg.fallback, cfg.model]);
    assert.equal(job.model, cfg.model);
    assert.equal(job.runs.at(-1)!.model, cfg.model);
  } finally {
    process.env.FAKE_CODEX_MODE = "success";
  }
});

test("quota entamé : moins d'agents en parallèle et un cran d'effort en moins", () => {
  assert.deepEqual(jobs.quotaPlan(null, 8), { parallel: 8, lower: false });
  assert.deepEqual(jobs.quotaPlan(59, 8), { parallel: 8, lower: false });
  assert.deepEqual(jobs.quotaPlan(60, 8), { parallel: 2, lower: true });
  assert.deepEqual(jobs.quotaPlan(85, 8), { parallel: 1, lower: true });
  assert.deepEqual(jobs.quotaPlan(70, 1), { parallel: 1, lower: true });
});
