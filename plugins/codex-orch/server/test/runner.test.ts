import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildArgs, resolveCodex, runCodex, parseResetsIn, parseResetAt, isQuotaError, isModelUnavailable } from "../src/codex-runner.ts";
import { cleanEnv, validateEffort, loadConfig } from "../src/config.ts";
import { tempDir } from "./tmp.ts";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-codex.mjs");

function tmp(): string {
  return tempDir("codex-orch-test-");
}

function run(mode: string, extra: Partial<Parameters<typeof runCodex>[0]> = {}, fallback?: string) {
  const dir = tmp();
  const record = path.join(dir, "record.jsonl");
  const env = {
    ...process.env,
    FAKE_CODEX_MODE: mode,
    FAKE_CODEX_RECORD: record,
    OPENAI_API_KEY: "sk-should-be-removed",
    CODEX_API_KEY: "should-be-removed",
  };
  const p = runCodex(
    {
      codex: resolveCodex(FAKE)!,
      cwd: dir,
      prompt: "fais X",
      model: "main-model",
      effort: "high",
      lastMessagePath: path.join(dir, "last_message.json"),
      eventsPath: path.join(dir, "events.jsonl"),
      stderrPath: path.join(dir, "stderr.log"),
      timeoutMs: 20_000,
      env,
      ...extra,
    },
    fallback,
  );
  return { p, dir, record };
}

const records = (f: string) =>
  fs.readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { args: string[]; envKeys: string[]; cwd: string });

test("succès : JSON structuré, session et usage", async () => {
  const { p } = run("success");
  const r = await p;
  assert.equal(r.kind, "ok");
  assert.equal(r.sessionId, "11111111-2222-3333-4444-555555555555");
  assert.equal(r.result?.status, "done");
  assert.equal(r.usage.input_tokens, 1000);
  assert.equal(r.usageIncomplete, false);
});

test("aucune clé API dans l'environnement du sous-processus", async () => {
  const { p, record } = run("success");
  await p;
  const [rec] = records(record);
  const keys = rec.envKeys.map((k) => k.toUpperCase());
  assert.ok(!keys.includes("OPENAI_API_KEY"));
  assert.ok(!keys.includes("CODEX_API_KEY"));
  assert.ok(!keys.includes("CODEX_HOME") || process.env.CODEX_HOME !== undefined, "CODEX_HOME jamais injecté");
});

test("cleanEnv retire les clés quelle que soit la casse", () => {
  const e = cleanEnv({ OPENAI_API_KEY: "a", codex_api_key: "b", PATH: "x" });
  assert.equal(e.OPENAI_API_KEY, undefined);
  assert.equal(e.codex_api_key, undefined);
  assert.equal(e.PATH, "x");
});

test("JSON invalide : repli sur le texte brut", async () => {
  const r = await run("badjson").p;
  assert.equal(r.kind, "ok");
  assert.equal(r.result, null);
  assert.match(r.rawFinal, /texte libre/);
});

test("blocage : timeout, arrêt du processus, session conservée", async () => {
  const t0 = Date.now();
  const r = await run("hang", { timeoutMs: 1500, graceMs: 1000 }).p;
  assert.equal(r.kind, "timeout");
  assert.equal(r.usageIncomplete, true);
  assert.equal(r.rawFinal, "");
  assert.equal(r.sessionId, "11111111-2222-3333-4444-555555555555");
  assert.ok(Date.now() - t0 < 15_000);
});

test("quota : pas de repli, heure de reset", async () => {
  const { p, record } = run("quota", {}, "fallback-model");
  const r = await p;
  assert.equal(r.kind, "quota");
  assert.equal(r.resetsInSeconds, 3600);
  assert.match(r.resetAtLocal ?? "", /heure locale/);
  assert.equal(records(record).length, 1, "une seule invocation, pas de retry");
});

test("modèle inconnu : une seule tentative de repli puis erreur", async () => {
  const { p, record } = run("unknown_model", {}, "fallback-model");
  const r = await p;
  assert.equal(r.kind, "model_unavailable");
  const recs = records(record);
  assert.equal(recs.length, 2);
  assert.equal(recs[1].args[recs[1].args.indexOf("-m") + 1], "fallback-model");
});

test("at capacity : le repli réussit", async () => {
  const r = await run("capacity_fallback", {}, "fallback-model").p;
  assert.equal(r.kind, "ok");
  assert.equal(r.usedFallback, true);
  assert.equal(r.model, "fallback-model");
});

test("turn.failed : échec avec message", async () => {
  const r = await run("turn_failed").p;
  assert.equal(r.kind, "failed");
  assert.match(r.errorMessage ?? "", /stream disconnected/);
});

test("binaire absent : spawn_error clair", async () => {
  const dir = tmp();
  const r = await runCodex({
    codex: { command: path.join(dir, "nope-codex.exe"), prefixArgs: [] },
    cwd: dir,
    prompt: "x",
    model: "m",
    effort: "low",
    lastMessagePath: path.join(dir, "l.json"),
    eventsPath: path.join(dir, "e.jsonl"),
    stderrPath: path.join(dir, "s.log"),
    timeoutMs: 5000,
  });
  assert.equal(r.kind, "spawn_error");
  assert.equal(r.usageIncomplete, true);
  assert.match(r.errorMessage ?? "", /npm i -g @openai\/codex/);
});

test("reset à heure locale : avant, après, minuit, formes 12/24 h et suffixe de date", () => {
  const before = new Date(2026, 10, 15, 19, 58).getTime();
  const today = new Date(2026, 10, 15, 20).getTime();
  const tomorrow = new Date(2026, 10, 16, 20).getTime();
  for (const text of ["try again at 8:00 PM", "at 20:00", "at 8 PM", "try again at 8:00 PM on November 15, 2026"]) {
    assert.equal(parseResetAt(text, before), today, text);
    assert.equal(parseResetAt(text, today + 60_000), tomorrow, text);
    assert.equal(parseResetAt(text, today), tomorrow, text);
  }
  assert.equal(parseResetAt("at 12 AM", before), new Date(2026, 10, 16).getTime());
  assert.equal(parseResetAt("at 12 PM", before), new Date(2026, 10, 16, 12).getTime());
  assert.equal(parseResetAt("try again in 2h 5m", before), before + 7500_000);
  assert.equal(parseResetAt('{"resets_in_seconds": 120}', before), before + 120_000);
  for (const text of ["inconnu", "at 25:00", "at 0 PM", "at 13 PM", "at 8"]) assert.equal(parseResetAt(text, before), undefined);
});

test("quota et échec : notes bornées, aucun résultat final, usage inconnu, pas de retry sur quota", async () => {
  for (const mode of ["quota_partial", "failed_partial"]) {
    const { p, record } = run(mode, {}, "fallback-model");
    const r = await p;
    assert.equal(r.kind, mode === "quota_partial" ? "quota" : "failed");
    assert.equal(r.rawFinal, "");
    assert.equal(r.result, null);
    assert.equal(r.usageIncomplete, true);
    assert.equal(r.progressNotes?.length, 3);
    assert.match(r.progressNotes![0], /^Étape 2/);
    assert.match(r.progressNotes![2], /^Étape 4/);
    assert.ok(r.progressNotes!.every((note) => note.length <= 300));
    assert.equal(records(record).length, 1);
    if (r.kind === "quota") assert.ok(r.resetAt! > Date.now());
  }
});

test("usage : accumulation de chaque tour terminé avant le quota", async () => {
  const r = await run("measured_quota").p;
  assert.equal(r.kind, "quota");
  assert.equal(r.usage.input_tokens, 300);
  assert.equal(r.usage.output_tokens, 20);
  assert.equal(r.usageIncomplete, false);
});

test("timeout et annulation : usage incomplet, notes conservées sans rawFinal", async () => {
  for (const cancelled of [false, true]) {
    let cancel = false;
    const { p } = run("hang_partial", { timeoutMs: cancelled ? 20_000 : 1500, graceMs: 100, isCancelled: () => cancel });
    const timer = cancelled ? setTimeout(() => { cancel = true; }, 1500) : undefined;
    const r = await p;
    if (timer) clearTimeout(timer);
    assert.equal(r.kind, cancelled ? "cancelled" : "timeout");
    assert.equal(r.usageIncomplete, true);
    assert.equal(r.rawFinal, "");
    assert.equal(r.progressNotes?.length, 3);
  }
});

test("arguments : workspace-write, jamais de flag dangereux, resume via -c", () => {
  const a = buildArgs({ cwd: "/w", model: "m", effort: "high", lastMessagePath: "/o", schemaPath: "/s" });
  assert.deepEqual(a.slice(0, 5), ["exec", "--cd", "/w", "--sandbox", "workspace-write"]);
  assert.ok(a.includes('approval_policy="never"'));
  assert.ok(!a.includes("--ephemeral"));
  const r = buildArgs({ cwd: "/w", model: "m", effort: "high", lastMessagePath: "/o", resumeSessionId: "abc" });
  assert.deepEqual(r.slice(0, 5), ["exec", "resume", "abc", "-c", 'sandbox_mode="workspace-write"']);
  for (const args of [a, r]) {
    const effortIndex = args.indexOf('model_reasoning_effort="high"');
    assert.ok(effortIndex > 0);
    assert.equal(args[effortIndex - 1], "-c");
    for (const x of args) assert.doesNotMatch(x, /danger-full-access|yolo|dangerously|full-auto|service_tier|priority/);
  }
});

test("effort : ultra refusé", () => {
  assert.throws(() => validateEffort("ultra"), /interdit/);
  assert.equal(validateEffort("XHIGH"), "xhigh");
  assert.throws(() => loadConfig({ CODEX_ORCH_EFFORT: "ultra" }), /interdit/);
  const c = loadConfig({});
  assert.equal(c.model, "gpt-6.1-sol");
  assert.equal(c.fallback, "gpt-6-luna");
  assert.equal(c.mergeMode, "squash");
  assert.equal(c.maxParallel, 8);
  assert.equal(loadConfig({ CODEX_ORCH_MAX_PARALLEL: "3" }).maxParallel, 3);
  assert.equal(loadConfig({ CODEX_ORCH_MAX_PARALLEL: "0" }).maxParallel, 8);
});

test("classification des erreurs", () => {
  assert.ok(isQuotaError("HTTP 429: usage_limit_reached"));
  assert.ok(isQuotaError("You've hit your usage limit. Upgrade to Pro"));
  assert.ok(!isModelUnavailable("usage_limit_reached; model at capacity"));
  assert.ok(isModelUnavailable("The 'x' model is not supported when using Codex with a ChatGPT account."));
  assert.equal(parseResetsIn('{"resets_in_seconds": 120}'), 120);
  assert.equal(parseResetsIn("try again in 1h 30m"), 5400);
});

test("exec resume transmet le nouveau modèle du palier standard via -m", () => {
  const cfg = loadConfig({});
  for (const settings of [cfg.tiers.light, cfg.tiers.standard]) {
    const args = buildArgs({ cwd: "/w", ...settings, lastMessagePath: "/o", resumeSessionId: "abc" });
    assert.deepEqual(args.slice(0, 3), ["exec", "resume", "abc"]);
    assert.equal(args[args.indexOf("-m") + 1], settings.model);
  }
  assert.notEqual(cfg.tiers.light.model, cfg.tiers.standard.model);
});

test("un 429 retenté par Codex n'est pas un quota quand le run se termine", async () => {
  const r = await run("retried_429").p;
  assert.equal(r.kind, "ok");
  assert.equal(r.result?.status, "done");
});

test("repli de modèle pendant une reprise : exec neuf avec le prompt autonome, jamais resume", async () => {
  const { p, record } = run("capacity_fallback", { resumeSessionId: "old-session", freshPrompt: "spec + rapport" }, "fallback-model");
  const r = await p;
  assert.equal(r.kind, "ok");
  assert.equal(r.usedFallback, true);
  const calls = records(record);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].args.slice(0, 3), ["exec", "resume", "old-session"]);
  assert.notEqual(calls[1].args[1], "resume");
  assert.ok(calls[1].args.includes("fallback-model"));
});

test("repli de modèle pendant une reprise sans prompt autonome : pas de repli", async () => {
  const { p, record } = run("capacity_fallback", { resumeSessionId: "old-session" }, "fallback-model");
  const r = await p;
  assert.equal(r.kind, "model_unavailable");
  assert.equal(records(record).length, 1);
});
