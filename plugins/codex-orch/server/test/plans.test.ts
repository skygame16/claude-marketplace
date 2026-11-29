import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { loadConfig, type Config } from "../src/config.ts";
import { createDashboardServer, TOKEN_HEADER } from "../src/dashboard.ts";
import { jobDir, writeJob, type JobState } from "../src/jobs.ts";
import { readProjectPlan } from "../src/plans.ts";
import { projectOf, renameProject } from "../src/projects.ts";
import { TOKEN } from "./dashboard-helpers.ts";
import { tempDir } from "./tmp.ts";

function writePlan(root: string, source: string) {
  const dir = path.join(root, "tasks");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "todo.md");
  fs.writeFileSync(file, source);
  return file;
}

test("analyse le plan SwitChill et les points de contrôle", () => {
  const root = tempDir();
  const source = fs.readFileSync(new URL("./fixtures/plan-switchill.md", import.meta.url), "utf8");
  const file = writePlan(root, source.replace(/\r?\n/g, "\r\n"));
  const plan = readProjectPlan(root)!;
  assert.equal(plan.title, "Todo — scans plus exhaustifs");
  assert.equal(plan.updatedAt, fs.statSync(file).mtime.toISOString());
  assert.deepEqual(plan.phases.map((phase) => phase.tasks.map((task) => task.id)), [
    ["T0", "T1"], ["T12", "T13", "T16b", "T17", "T18", "T19"], [], ["T20"],
  ]);
  const [foundation, passive, verification] = plan.phases;
  assert.deepEqual(foundation.tasks[0], { id: "T0", title: "R0 : refonte `snmp/` par MIB", status: "done", size: "M", deps: [], line: 5 });
  assert.deepEqual(passive.tasks.map(({ status, size, deps }) => [status, size, deps]), [
    ["dropped", "S", ["T1"]], ["done", "M", ["T12"]], ["doing", "M", ["T16"]],
    ["done", "S", []], ["todo", "L", ["T17"]], ["todo", "XS", ["T18", "T16b"]],
  ]);
  assert.equal(passive.tasks[0].note, "abandonné le 2026-11-23 : rien à porter.");
  assert.equal(passive.tasks[3].note, "(2026-11-22, `docs/x.md`)");
  assert.deepEqual(foundation.checkpoints[0].items, [{ text: "CT vert ; T0 garde le même rapport corpus.", status: "done" }]);
  assert.deepEqual(passive.checkpoints, [{ title: "Point de contrôle final", items: [
    { text: "(vérifié en navigateur) `tauri dev` avec le fakeswitch.", status: "doing" },
    { text: "Revue humaine.", status: "todo" },
  ] }]);
  assert.deepEqual(verification.checkpoints[0].items.map((item) => item.status), ["done", "dropped"]);
  assert.equal(plan.phases[3].tasks[0].size, "XL");
});

test("utilise une phase implicite, numérote les tâches sans ID et accepte un plan vide", () => {
  const root = tempDir();
  assert.equal(readProjectPlan(root), null);
  writePlan(root, "");
  assert.deepEqual(readProjectPlan(root)?.phases, []);
  writePlan(root, "# Mon plan\n- [ ] faire X · XS\n## Suite\n* [X] **A1 – Finaliser**");
  const { phases } = readProjectPlan(root)!;
  assert.equal(phases[0].title, "Mon plan");
  assert.deepEqual(phases[0].tasks, [{ id: "L2", title: "faire X", size: "XS", status: "todo", deps: [], line: 2 }]);
  assert.equal(phases[1].tasks[0].id, "A1");
  writePlan(root, "- [ ] faire X");
  assert.equal(readProjectPlan(root)?.phases[0].title, "Plan");
});

test("refuse les fichiers trop grands et les entrées non régulières", () => {
  const root = tempDir();
  const file = writePlan(root, "a".repeat(256 * 1024));
  assert.ok(readProjectPlan(root));
  fs.appendFileSync(file, "a");
  assert.equal(readProjectPlan(root), null);
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  assert.equal(readProjectPlan(root), null);
});

function link(t: TestContext, target: string, file: string, type: "file" | "dir" | "junction") {
  try { fs.symlinkSync(target, file, type); }
  catch (error) {
    if (process.platform !== "win32" || !["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    t.skip("Création de liens symboliques non autorisée sous Windows");
    return false;
  }
  return true;
}

test("refuse un todo.md symbolique", (t) => {
  const root = tempDir();
  const target = writePlan(tempDir(), "# Extérieur");
  fs.mkdirSync(path.join(root, "tasks"));
  if (link(t, target, path.join(root, "tasks", "todo.md"), "file")) assert.equal(readProjectPlan(root), null);
});

test("refuse un dossier tasks symbolique qui sort de la racine", (t) => {
  const root = tempDir();
  const target = writePlan(tempDir(), "# Extérieur");
  const type = process.platform === "win32" ? "junction" : "dir";
  if (link(t, path.dirname(target), path.join(root, "tasks"), type)) assert.equal(readProjectPlan(root), null);
});

test("limite la lecture à la racine normalisée fournie", () => {
  const root = tempDir();
  const child = path.join(root, "projet");
  writePlan(child, "# Enfant");
  const parent = `${child}${path.sep}..`;
  assert.equal(readProjectPlan(parent), null);
  writePlan(root, "# Parent");
  assert.equal(readProjectPlan(parent)?.title, "Parent");
  assert.equal(readProjectPlan(child)?.title, "Enfant");
});

test("réutilise le cache à taille et mtime identiques et l’invalide à leur changement", () => {
  const root = tempDir();
  const date = new Date("2026-11-23T12:00:00.000Z");
  const later = new Date("2026-11-23T12:01:00.000Z");
  const file = writePlan(root, "# Avant");
  fs.utimesSync(file, date, date);
  const first = readProjectPlan(root);
  assert.equal(first?.title, "Avant");
  fs.writeFileSync(file, "# Autre");
  fs.utimesSync(file, date, date);
  assert.strictEqual(readProjectPlan(root), first);
  fs.utimesSync(file, later, later);
  assert.equal(readProjectPlan(root)?.updatedAt, later.toISOString());
  assert.notStrictEqual(readProjectPlan(root), first);
  fs.writeFileSync(file, "# Après la mise à jour");
  fs.utimesSync(file, later, later);
  assert.equal(readProjectPlan(root)?.title, "Après la mise à jour");
});

function addJob(cfg: Config, root: string, id: string, state: JobState, spec: string, title?: string, createdAt?: string) {
  const dir = jobDir(cfg, id);
  fs.mkdirSync(dir, { recursive: true });
  const specOrig = path.join(dir, spec);
  if (title) fs.writeFileSync(specOrig, `# ${title}\n`);
  const now = new Date().toISOString();
  writeJob(dir, {
    id, state, createdAt: createdAt ?? now, updatedAt: now, repoRoot: root, worktree: path.join(dir, "worktree"),
    branch: "unused", baseBranch: "main", baseCommit: "unused", specOrig, specRel: spec,
    model: "test", effort: "high", timeoutMin: 1, fixCount: 0, runs: [],
    usage: { input_tokens: 0, output_tokens: 0, cached_input_tokens: 0, reasoning_output_tokens: 0 },
  });
}

test("API des plans : projets connus, liens, états effectifs, 404 et ETag", async (t) => {
  const home = tempDir();
  const root = tempDir();
  const other = tempDir();
  const sessionOnly = tempDir();
  const claude = path.join(home, "claude.mjs");
  const sessions = [root, sessionOnly].map((cwd, i) => ({ pid: 1234 + i, sessionId: `plan-${i}`, name: "Plans", cwd, status: "idle" }));
  fs.writeFileSync(claude, `console.log(${JSON.stringify(JSON.stringify(sessions))});\n`);
  for (const [name, value] of Object.entries({ CODEX_ORCH_CLAUDE_BIN: claude, CODEX_ORCH_CLAUDE_PROJECTS: home, CODEX_ORCH_CLAUDE_USAGE: "off" })) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
  const cfg = loadConfig({ CODEX_ORCH_HOME: home, CODEX_ORCH_QUOTA_ADAPT: "0" });
  const planText = [
    "# Plan API", "## Construction", "- [ ] **T1 — Première**", "- [ ] **T12 — Douzième** · dépend de : T1",
    "- [ ] **T2 — Bloquée** · dépend de : T1, T12, T999", "- [ ] **T7 — Liée par le nom de spec**",
    "- [x] **T3 — Terminée** · dépend de : T1", "- [-] **T4 — Abandonnée**", "- [~] **T5 — En cours** · dépend de : T1",
    "- [ ] **T6 — Disponible** · dépend de : T3, T4, T999", "- [ ] Sans identifiant",
    "- [ ] **T16 — Parent**", "- [ ] **T16b — Variante**",
  ].join("\n");
  writePlan(root, planText);
  writePlan(sessionOnly, "");
  writePlan(home, "# Projet inconnu");
  addJob(cfg, root, "title-link", "running", "spec.md", "Suite t12, T16b, T3, T4 et L11");
  addJob(cfg, root, "spec-link", "done", "t7-spec.md");
  // Jobs d'un ancien plan aux mêmes identifiants : ignorés pour une tâche à faire, gardés pour une tâche terminée.
  addJob(cfg, root, "old-todo", "merged", "t6-old.md", undefined, "2000-01-01T00:00:00.000Z");
  addJob(cfg, root, "old-done", "merged", "t3-old.md", undefined, "2000-01-01T00:00:00.000Z");
  addJob(cfg, other, "other-project", "running", "t1-spec.md");

  const key = projectOf(root).key;
  const otherKey = projectOf(other).key;
  const sessionKey = projectOf(sessionOnly).key;
  renameProject(home, key, "Plan principal");
  renameProject(home, otherKey, "Aucun plan");
  renameProject(home, sessionKey, "Autre plan");

  const server = createDashboardServer(cfg, { token: TOKEN });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const get = (route: string, headers: Record<string, string> = {}) => fetch(base + route, { headers: { [TOKEN_HEADER]: TOKEN, ...headers } });

  const index = await get("/api/plans");
  assert.equal(index.status, 200);
  const { projects } = await index.json();
  assert.deepEqual(projects.map(({ key, name, hasPlan }: { key: string; name: string; hasPlan: boolean }) => [key, name, hasPlan]), [
    [sessionKey, "Autre plan", true], [key, "Plan principal", true], [otherKey, "Aucun plan", false],
  ]);
  assert.equal(projects[0].total, 0);
  assert.equal(projects[2].total, 0);

  const route = `/api/plans/${encodeURIComponent(key)}`;
  const detail = await get(route);
  assert.equal(detail.status, 200);
  const { project, plan } = await detail.json();
  assert.deepEqual(Object.keys(project).sort(), ["hue", "key", "kind", "mascot", "name"]);
  assert.deepEqual(projects[1], { ...project, hasPlan: true, done: 1, doing: 3, todo: 5, blocked: 1, dropped: 1, total: 11 });
  const tasks = Object.fromEntries(plan.phases[0].tasks.map((task: { id: string }) => [task.id, task]));
  assert.deepEqual(tasks.T1.jobs, []);
  assert.deepEqual(tasks.T12.jobs, [{ id: "title-link", state: "running", title: "Suite t12, T16b, T3, T4 et L11" }]);
  assert.deepEqual([tasks.T12.mark, tasks.T12.status, tasks.T12.blockedBy], ["todo", "doing", []]);
  assert.deepEqual([tasks.T2.status, tasks.T2.blockedBy], ["blocked", ["T1", "T12"]]);
  assert.deepEqual(tasks.T7.jobs, [{ id: "spec-link", state: "done", title: "t7-spec.md" }]);
  assert.equal(tasks.T7.status, "todo");
  assert.deepEqual([tasks.T3.status, tasks.T4.status, tasks.T5.status, tasks.T6.status], ["done", "dropped", "doing", "todo"]);
  assert.deepEqual(tasks.L11.jobs, []);
  assert.ok(!tasks.T6.jobs.some((job: { id: string }) => job.id === "old-todo"));
  assert.ok(tasks.T3.jobs.some((job: { id: string }) => job.id === "old-done"));
  assert.deepEqual(tasks.T16.jobs, []);
  assert.equal(tasks.T16b.jobs[0].id, "title-link");

  for (const [url, response] of [[route, detail], ["/api/plans", index]] as const) {
    const etag = response.headers.get("etag");
    assert.ok(etag);
    assert.equal((await get(url, { "if-none-match": etag })).status, 304);
  }
  const noPlan = await get(`/api/plans/${encodeURIComponent(otherKey)}`);
  assert.equal(noPlan.status, 200);
  assert.equal((await noPlan.json()).plan, null);
  const unknown = await get(`/api/plans/${encodeURIComponent(home)}`);
  assert.equal(unknown.status, 404);
  assert.deepEqual(await unknown.json(), { error: "Projet introuvable" });
  assert.equal((await get("/api/plans/%ZZ")).status, 404);
});
