import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { jobDir, type Job, type JobState } from "../src/jobs.ts";
import { STALE_AFTER_MS } from "../src/job-store.ts";
import { jobsView, jobDetailView, sessionsView } from "../src/job-view.ts";
import { projectNames, projectOf, renameProject } from "../src/projects.ts";
import type { ClaudeSession } from "../src/sessions.ts";
import { gzipSync } from "node:zlib";
import { tempDir } from "./tmp.ts";

function fixture(t: TestContext) {
  const home = tempDir("codex-orch-view-");
  t.after(() => {
    assert.equal(path.dirname(home), path.resolve(os.tmpdir()));
    fs.rmSync(home, { recursive: true, force: true });
  });
  // Empêche de découvrir le dépôt englobant quand TEMP est dans le worktree.
  fs.writeFileSync(path.join(home, ".git"), "not a repository\n");
  const cfg = { ...loadConfig(), home };
  function place(id: string, state: JobState, extra: Partial<Job> = {}) {
    const now = new Date().toISOString();
    const job: Job = {
      id, state, createdAt: now, updatedAt: now, repoRoot: path.relative(process.cwd(), home),
      worktree: path.join(home, "missing"), branch: "unused", baseBranch: "main", baseCommit: "unused",
      specRel: "spec.md", specOrig: path.join(home, "spec.md"), model: "test", effort: "high",
      timeoutMin: 1, fixCount: 0, runs: [],
      usage: { input_tokens: 10, cached_input_tokens: 3, output_tokens: 5, reasoning_output_tokens: 0 },
      ...extra,
    };
    const dir = jobDir(cfg, id);
    fs.mkdirSync(dir, { recursive: true });
    // Conserve les dates de la fixture, notamment pour tester les tâches en suspens.
    fs.writeFileSync(path.join(dir, "job.json"), JSON.stringify(job));
    return job;
  }
  const session = (extra: Partial<ClaudeSession> = {}): ClaudeSession => ({
    pid: 42, sessionId: "claude", name: "Dev", cwd: path.relative(process.cwd(), home), status: "idle", kind: null, startedAt: null, model: null,
    ...extra,
  });
  return { cfg, home, place, session };
}

test("vues : chaque état garde son état et reçoit son groupe et son libellé", (t) => {
  const { cfg, place } = fixture(t);
  const cases = [
    ["queued", "live", "En file"], ["running", "live", "En cours"], ["done", "review", "Vérif. Claude"],
    ["failed", "failed", "Échec"], ["timeout", "failed", "Délai dépassé"], ["quota", "failed", "Interrompue (quota)"],
    ["cancelled", "closed", "Annulée"], ["merged", "merged", "Fusionnée"], ["discarded", "closed", "Abandonnée"],
  ] as const;
  for (const [state] of cases) place(state, state);
  const views = jobsView(cfg, []);
  for (const [state, group, label] of cases) {
    const view = views.find((job) => job.id === state)!;
    assert.equal(view.state, state);
    assert.equal(view.facts.group, group, state);
    assert.equal(view.facts.label, label, state);
    assert.equal(view.facts.fixing, false, state);
    assert.equal(view.facts.active, ["queued", "running"].includes(state));
    assert.equal(view.facts.closed, ["merged", "discarded"].includes(state));
    assert.equal(view.facts.interrupted, ["failed", "timeout", "quota"].includes(state));
    assert.equal(view.facts.needsReview, state === "done");
    assert.equal(view.facts.stale, false);
    assert.equal(view.facts.tokens, 15);
    assert.ok(view.facts.startedAt);
    assert.equal(view.facts.endedAt === null, view.facts.active);
  }
});

test("vues : les interruptions anciennes sont closes sauf si le reset est à venir", (t) => {
  const { cfg, place } = fixture(t);
  const updatedAt = new Date(Date.now() - STALE_AFTER_MS - 60_000).toISOString();
  for (const state of ["failed", "timeout", "quota", "cancelled"] as const) place(state, state, { updatedAt });
  place("future-reset", "quota", { updatedAt, resetAt: Date.now() + 60_000 });
  for (const view of jobsView(cfg, [])) {
    const stale = view.id !== "future-reset";
    assert.equal(view.facts.stale, stale);
    assert.equal(view.facts.group, stale ? "closed" : "failed");
    assert.equal(view.facts.label, stale ? "En suspens" : "Interrompue (quota)");
    assert.equal(view.facts.closed, false); // Sémantique historique conservée.
  }
});

test("vues : une correction en cours ne crée pas d'état fixing", (t) => {
  const { cfg, place } = fixture(t);
  const run = { kind: "fix", startedAt: new Date().toISOString(), model: "test", effort: "high" } as const;
  place("fix", "running", { runs: [run], fixCount: 1 });
  place("finished-fix", "done", { runs: [{ ...run, endedAt: run.startedAt }], fixCount: 1 });
  place("older-fix", "running", { runs: [{ ...run, endedAt: run.startedAt }, { ...run, kind: "implement" }] });
  place("queued-fix", "queued", { runs: [{ ...run, endedAt: run.startedAt }], fixCount: 2 });
  for (const view of jobsView(cfg, [])) {
    assert.equal(view.facts.fixing, view.id === "fix");
    if (view.id === "fix") {
      assert.equal(view.state, "running");
      assert.equal(view.facts.group, "live");
      assert.equal(view.facts.label, "Correction");
    } else assert.notEqual(view.facts.label, "Correction");
  }
});

test("sessions : attente utilisateur et activité selon la règle actuelle du client", (t) => {
  const { cfg, session } = fixture(t);
  const now = Date.now();
  const cases: [Partial<ClaudeSession>, boolean, boolean][] = [
    [{ status: "waiting" }, true, true], [{ status: "busy" }, false, true],
    [{ status: "busy", pendingAsk: "On continue ?" }, true, true],
    [{ pendingAsk: "Question", lastActivityAt: new Date(now - 1).toISOString() }, true, true],
    [{ pendingAsk: "" }, false, false], [{}, false, false],
    [{ lastActivityAt: "invalide" }, false, false],
    [{ lastActivityAt: new Date(now - STALE_AFTER_MS + 1).toISOString() }, false, true],
    [{ lastActivityAt: new Date(now - STALE_AFTER_MS).toISOString() }, false, false],
    [{ lastActivityAt: new Date(now - STALE_AFTER_MS - 1).toISOString() }, false, false],
    [{ status: "unknown", lastActivityAt: new Date(now).toISOString() }, false, false],
    [{ status: "waiting", lastActivityAt: new Date(0).toISOString() }, true, true],
  ];
  const sessions = cases.map(([extra], i) => session({ ...extra, sessionId: String(i) }));
  const views = sessionsView(cfg, sessions, now);
  cases.forEach(([, awaitsUser, active], i) => {
    assert.equal(views[i].awaitsUser, awaitsUser, String(i));
    assert.equal(views[i].active, active, String(i));
    assert.equal(views[i].jobCount, 0);
    assert.equal(views[i].activeJobCount, 0);
    assert.equal(Object.hasOwn(sessions[i], "active"), false);
  });
});

test("projets : identité commune à liste, détail et sessions ; détail sans relire les autres jobs", (t) => {
  const { cfg, home, place, session } = fixture(t);
  const repo = path.join(home, "repo");
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, "package.json"), "{}");
  const project = projectOf(path.relative(process.cwd(), repo));
  const job = place("linked", "merged", { project, repoRoot: repo });
  place("pid-linked", "running", { project, claudePid: 42 });
  // Ces clés ont le même emplacement initial : l'identité dépend bien de l'ensemble des projets.
  for (const key of ["collision-0", "collision-8"]) place(key, "done", { project: { ...project, key } });
  fs.writeFileSync(path.join(jobDir(cfg, job.id), "session.json"), JSON.stringify({ id: "claude", name: "Sauvegardée" }));
  const sessions = [session()];
  const listed = jobsView(cfg, sessions).find((view) => view.id === job.id)!;
  const overview = sessionsView(cfg, sessions)[0];
  assert.deepEqual(overview.project, listed.project);
  assert.equal(overview.project.kind, "node");
  assert.equal(overview.jobCount, 2);
  assert.equal(overview.activeJobCount, 1);
  assert.equal(listed.claudeSession?.name, "Sauvegardée");
  const read = fs.readFileSync;
  const reads: string[] = [];
  t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
    if (String(args[0]).endsWith("job.json")) reads.push(String(args[0]));
    return read(...args);
  });
  for (let i = 0; i < 2; i++) assert.deepEqual(jobDetailView(cfg, job.id, sessions).project, listed.project);
  assert.deepEqual(reads, Array(2).fill(path.join(jobDir(cfg, job.id), "job.json")));
  // Une nouvelle identité arrivée pendant le TTL doit aussi être disponible au détail.
  place("new", "merged", { project: { ...project, key: "new-project" } });
  assert.equal(jobDetailView(cfg, "new", sessions).project.key, "new-project");
});

test("détail : projection complète, titres et caches isolés par registre", (t) => {
  const first = fixture(t), second = fixture(t);
  for (const [index, { cfg, home, place }] of [first, second].entries()) {
    fs.writeFileSync(path.join(home, "spec.md"), `# Titre ${index}\n`);
    const j = place("same-id", "merged", { result: { status: "done", summary: "Terminé" } });
    fs.writeFileSync(path.join(jobDir(cfg, j.id), "stderr.log"), "journal\n");
    const detail = jobDetailView(cfg, j.id, []); // Cache froid, sans appel préalable à la liste.
    assert.equal(detail.title, `Titre ${index}`);
    assert.equal(detail.specText, `# Titre ${index}\n`);
    assert.equal(detail.summary, "Terminé");
    assert.equal(detail.resultStatus, "done");
    assert.deepEqual(detail.result, j.result);
    assert.equal(detail.stderrTail, "journal\n");
    assert.deepEqual(detail.events, []);
    assert.equal(detail.stat, "");
    assert.deepEqual(detail.untracked, []);
    assert.deepEqual(jobsView(cfg, [])[0].project, detail.project);
    fs.writeFileSync(path.join(home, "spec.md"), "# Nouveau titre\n");
    assert.equal(jobsView(cfg, [])[0].title, `Titre ${index}`);
  }
});

test("vues : session et historique de repli cachés jusqu'au changement de job.json", (t) => {
  const { cfg, place } = fixture(t);
  const j = place("metadata", "merged", { model: "fallback", runs: [{ kind: "implement", startedAt: "2026-01-01", model: "fallback", effort: "high" }] });
  const dir = jobDir(cfg, j.id), sessionFile = path.join(dir, "session.json"), stderr = path.join(dir, "stderr.log");
  fs.writeFileSync(sessionFile, JSON.stringify({ id: "first", name: "Première" }));
  fs.writeFileSync(stderr, "[codex-orch] modèle original indisponible -> repli unique sur fallback\n");
  const read = fs.readFileSync, open = fs.openSync;
  let sessionsRead = 0, logsRead = 0;
  t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
    if (String(args[0]) === sessionFile) sessionsRead++;
    return read(...args);
  });
  t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
    if (String(args[0]) === stderr) logsRead++;
    return open(...args);
  });
  for (let i = 0; i < 2; i++) {
    const view = jobsView(cfg, [])[0];
    assert.equal(view.claudeSession?.id, "first");
    assert.equal(view.requestedModel, "original");
  }
  assert.equal(sessionsRead, 1); assert.equal(logsRead, 1);
  fs.writeFileSync(sessionFile, JSON.stringify({ id: "second" }));
  fs.writeFileSync(path.join(dir, "job.json"), JSON.stringify({ ...j, error: "changed" }));
  assert.equal(jobsView(cfg, [])[0].claudeSession?.id, "second");
  assert.equal(sessionsRead, 2); assert.equal(logsRead, 2);
});

test("détail : événements gzip et texte limités aux 32 Kio finaux, archives invalides tolérées", (t) => {
  const { cfg, place } = fixture(t);
  const j = place("events", "merged"), dir = jobDir(cfg, j.id);
  const file = path.join(dir, "events.jsonl");
  const text = JSON.stringify({ type: "turn.failed" }) + "\n" + "x".repeat(40 * 1024) + "\n" + JSON.stringify({ type: "turn.completed" }) + "\n";
  fs.writeFileSync(file, text);
  const read = fs.readSync;
  const lengths: number[] = [];
  t.mock.method(fs, "readSync", (...args: Parameters<typeof fs.readSync>) => {
    lengths.push((args as unknown[])[3] as number);
    return read(...args);
  });
  assert.deepEqual(jobDetailView(cfg, j.id, []).events, ["tour terminé"]);
  assert.ok(lengths.includes(32 * 1024));
  assert.ok(lengths.every((length) => length <= 32 * 1024));
  fs.writeFileSync(`${file}.gz`, gzipSync(text));
  fs.unlinkSync(file);
  assert.deepEqual(jobDetailView(cfg, j.id, []).events, ["tour terminé"]);
  fs.writeFileSync(`${file}.gz`, "invalid");
  assert.deepEqual(jobDetailView(cfg, j.id, []).events, []);
});

test("détail : détection du worktree et changements git réutilisés pendant cinq secondes", (t) => {
  const { cfg, place } = fixture(t);
  const j = place("changes", "done");
  let now = Date.now(), checks = 0;
  t.mock.method(Date, "now", () => now);
  const exists = fs.existsSync;
  t.mock.method(fs, "existsSync", (...args: Parameters<typeof fs.existsSync>) => {
    if (String(args[0]) === j.worktree) checks++;
    return exists(...args);
  });
  jobDetailView(cfg, j.id, []);
  assert.equal(checks, 1);
  now += 4999;
  jobDetailView(cfg, j.id, []);
  assert.equal(checks, 1);
  now++;
  jobDetailView(cfg, j.id, []);
  assert.equal(checks, 2);
});

test("sessions : discussions « scratch » masquées sauf si elles ont lancé une tâche ; projets renommés", (t) => {
  const { cfg, home, place, session } = fixture(t);
  const scratch = path.join(home, "Claude-Data", "scratch-workspaces", "a", "scratch-2026-11-22-be5081");
  const sessions = [session(), session({ pid: 7, sessionId: "scratch", cwd: scratch }), session({ pid: 8, sessionId: "scratch-job", cwd: scratch })];
  place("from-scratch", "running", { claudePid: 8 });
  assert.deepEqual(sessionsView(cfg, sessions).map((s) => s.sessionId), ["claude", "scratch-job"]);
  const [job] = jobsView(cfg, sessions);
  renameProject(cfg.home, job.project.key, "  Mon projet  ");
  assert.equal(jobsView(cfg, sessions)[0].project.name, "Mon projet");
  assert.equal(projectNames(cfg.home)[job.project.key], "Mon projet");
  renameProject(cfg.home, job.project.key, "");
  assert.notEqual(jobsView(cfg, sessions)[0].project.name, "Mon projet");
  for (const [key, name] of [["", "x"], [job.project.key, "a\u0007b"], [job.project.key, "x".repeat(81)], [job.project.key, 3]] as const) {
    assert.throws(() => renameProject(cfg.home, key, name), /invalide/);
  }
});
