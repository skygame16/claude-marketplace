import { startOnAvailablePort } from "./available-port.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.ts";
import type { DashboardInfo } from "../src/dashboard-launch.ts";
import { createDashboardServer, pluginVersion, readState, TOKEN_HEADER } from "../src/dashboard.ts";
import { serviceTask, syncRuntime, watchService, TASK_NAME, WATCH_TASK_NAME, type WatchServiceDeps } from "../src/runtime.ts";
import { toolDashboardService } from "../src/tools.ts";
import { tempDir } from "./tmp.ts";

// Jamais le vrai dossier Démarrage : un raccourci réel y déclencherait des relances.
process.env.APPDATA = tempDir("codex-orch-appdata-");

function setup() {
  const root = tempDir("codex-orch-runtime-");
  const sourceDir = path.join(root, "plugin", "server", "dist");
  const manifest = path.join(root, "plugin", ".claude-plugin");
  fs.mkdirSync(sourceDir, { recursive: true });
  fs.mkdirSync(manifest);
  fs.writeFileSync(path.join(manifest, "plugin.json"), JSON.stringify({ version: "1.2.0" }));
  const home = path.join(root, "home with spaces");
  const cfg = loadConfig({ CODEX_ORCH_HOME: home });
  fs.mkdirSync(path.join(sourceDir, "dashboard-assets"));
  const files = ["dashboard.js", "dashboard.html", "statusline.js", "wait.js", "sw.js", "manifest.webmanifest", "dashboard-assets/aurora.jpg", "dashboard-assets/mark.png", "dashboard-assets/icon-192.png", "dashboard-assets/icon-512.png"];
  for (const file of files) fs.writeFileSync(path.join(sourceDir, file), `// ${file}\n`);
  return { root, sourceDir, manifest, cfg, files, sourceFile: path.join(sourceDir, "index.js"), runtime: path.join(home, "runtime") };
}

test("runtime : copie atomique, version, aucun remplacement à version égale, fichier manquant", async () => {
  const s = setup();
  await syncRuntime(s.cfg, { sourceFile: s.sourceFile });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(s.runtime, "version.json"), "utf8")), { version: "1.2.0" });
  for (const file of s.files) assert.equal(fs.readFileSync(path.join(s.runtime, file), "utf8"), `// ${file}\n`);
  const installed = path.join(s.runtime, "dashboard.js");
  fs.utimesSync(installed, 1000, 1000);
  fs.writeFileSync(path.join(s.sourceDir, "dashboard.js"), "// changed\n");
  await syncRuntime(s.cfg, { sourceFile: s.sourceFile });
  assert.equal(fs.statSync(installed).mtimeMs, 1_000_000);
  assert.equal(fs.readFileSync(installed, "utf8"), "// dashboard.js\n");
  fs.rmSync(path.join(s.runtime, "wait.js"));
  await syncRuntime(s.cfg, { sourceFile: s.sourceFile });
  assert.equal(fs.readFileSync(installed, "utf8"), "// changed\n");
  fs.writeFileSync(path.join(s.manifest, "plugin.json"), JSON.stringify({ version: "1.3.0" }));
  await syncRuntime(s.cfg, { sourceFile: s.sourceFile });
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.runtime, "version.json"), "utf8")).version, "1.3.0");
  assert.ok(fs.readdirSync(s.runtime).every((f) => !f.endsWith(".tmp")));
});

test("runtime : assets conservés à version égale, restaurés si manquants et mis à jour avec la version", async () => {
  const s = setup();
  await syncRuntime(s.cfg, { sourceFile: s.sourceFile });
  const installed = path.join(s.runtime, "dashboard-assets", "aurora.jpg");
  const source = path.join(s.sourceDir, "dashboard-assets", "aurora.jpg");
  fs.writeFileSync(source, "new image");
  await syncRuntime(s.cfg, { sourceFile: s.sourceFile });
  assert.equal(fs.readFileSync(installed, "utf8"), "// dashboard-assets/aurora.jpg\n");
  fs.rmSync(installed);
  await syncRuntime(s.cfg, { sourceFile: s.sourceFile });
  assert.equal(fs.readFileSync(installed, "utf8"), "new image");
  fs.writeFileSync(source, "new version image");
  fs.writeFileSync(path.join(s.manifest, "plugin.json"), JSON.stringify({ version: "1.3.0" }));
  await syncRuntime(s.cfg, { sourceFile: s.sourceFile });
  assert.equal(fs.readFileSync(installed, "utf8"), "new version image");
  assert.ok(fs.readdirSync(path.dirname(installed)).every((file) => !file.endsWith(".tmp")));
});

test("runtime : sources TypeScript ignorées, erreurs journalisées sans exception ni version publiée", async (t) => {
  const s = setup();
  await syncRuntime(s.cfg, { sourceFile: path.join(s.sourceDir, "index.ts") });
  assert.equal(fs.existsSync(s.runtime), false);
  fs.rmSync(path.join(s.sourceDir, "wait.js"));
  let diagnostic = "";
  t.mock.method(process.stderr, "write", (text: string) => { diagnostic += text; return true; });
  await assert.doesNotReject(syncRuntime(s.cfg, { sourceFile: s.sourceFile }));
  assert.match(diagnostic, /codex-orch runtime/);
  assert.equal(fs.existsSync(path.join(s.runtime, "version.json")), false);
  assert.deepEqual(fs.readdirSync(s.runtime), []);
});

test("runtime : ancien service relancé via la tâche existante ou le processus détaché", async (t) => {
  const s = setup();
  const server = createDashboardServer(s.cfg, { token: "runtime-test" });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  fs.mkdirSync(s.cfg.home, { recursive: true });
  const info = { pid: process.pid, port: (server.address() as { port: number }).port, token: "runtime-test", service: true, version: "1.1.0" };
  fs.writeFileSync(path.join(s.cfg.home, "dashboard.json"), JSON.stringify(info));
  const actions: string[] = [];
  const stop = async () => { actions.push("stop"); };
  const execute = async (command: string, args: string[]) => { actions.push(`${command} ${args.join(" ")}`); return { stdout: "ok" }; };
  await syncRuntime(s.cfg, { sourceFile: s.sourceFile, platform: "win32", stop, execute });
  assert.deepEqual(actions, ["stop", `schtasks /query /tn ${TASK_NAME}`, `schtasks /run /tn ${TASK_NAME}`]);
  actions.length = 0;
  await syncRuntime(s.cfg, { sourceFile: s.sourceFile, platform: "win32", stop, execute: async () => { throw new Error("absent"); }, launch: () => { actions.push("launch"); } });
  assert.deepEqual(actions, ["stop", "launch"]);
  actions.length = 0;
  fs.writeFileSync(path.join(s.cfg.home, "dashboard.json"), JSON.stringify({ ...info, version: "2.0.0" }));
  await syncRuntime(s.cfg, { sourceFile: s.sourceFile, platform: "win32", stop, execute });
  assert.deepEqual(actions, []);
  // Contrôle de santé local : le même token reste utilisable.
  assert.equal((await fetch(`http://127.0.0.1:${info.port}/api/health`, { headers: { [TOKEN_HEADER]: info.token } })).status, 200);
});

test("runtime : service installé mais arrêté → relancé ; non installé → laissé arrêté", async () => {
  const s = setup();
  const startupDir = tempDir("codex-orch-startup-");
  const actions: string[] = [];
  const absent = async () => { throw new Error("absent"); };
  await syncRuntime(s.cfg, { sourceFile: s.sourceFile, platform: "win32", startupDir, execute: absent, launch: () => { actions.push("launch"); } });
  assert.equal(actions.length, 0);
  fs.writeFileSync(path.join(startupDir, `${TASK_NAME}.lnk`), "");
  await syncRuntime(s.cfg, { sourceFile: s.sourceFile, platform: "win32", startupDir, execute: absent, launch: () => { actions.push("launch"); } });
  assert.deepEqual(actions, ["launch"]);
});

const watchInfo: DashboardInfo = {
  pid: 1234, port: 8787, token: "test", url: "http://127.0.0.1:8787", startedAt: "2026-01-01T00:00:00Z", service: true,
};

function watchFixture(overrides: Partial<WatchServiceDeps> = {}) {
  const cfg = setup().cfg;
  const actions: string[] = [];
  const deps: WatchServiceDeps = {
    readState: () => watchInfo,
    healthy: async (info) => { assert.equal(info, watchInfo); actions.push("health"); return false; },
    isAlive: (pid) => { assert.equal(pid, watchInfo.pid); return true; },
    commandLine: async (pid) => {
      assert.equal(pid, watchInfo.pid);
      actions.push("commandLine");
      return `"C:\\Program Files\\nodejs\\node.exe" "${path.join(cfg.home, "runtime", "dashboard.js")}" --service`;
    },
    kill: (pid) => { assert.equal(pid, watchInfo.pid); actions.push("kill"); },
    launch: (config) => { assert.equal(config, cfg); actions.push("launch"); },
    sleep: async (ms) => { assert.equal(ms, 15_000); actions.push("sleep"); },
    ...overrides,
  };
  return { actions, run: () => watchService(cfg, deps) };
}

test("watch : service sain → aucune action", async () => {
  const watch = watchFixture({ healthy: async () => true });
  await watch.run();
  assert.deepEqual(watch.actions, []);
});

test("watch : état absent → lancement seul", async () => {
  const watch = watchFixture({ readState: () => undefined });
  await watch.run();
  assert.deepEqual(watch.actions, ["launch"]);
});

test("watch : PID mort → lancement seul", async () => {
  const watch = watchFixture({ isAlive: () => false });
  await watch.run();
  assert.deepEqual(watch.actions, ["health", "launch"]);
});

test("watch : service figé identifié → arrêt puis relance après trois échecs", async () => {
  const watch = watchFixture();
  await watch.run();
  assert.deepEqual(watch.actions, ["health", "sleep", "health", "sleep", "health", "commandLine", "kill", "launch"]);
});

test("watch : service figé sans ligne de commande vérifiée → aucune action", async () => {
  for (const command of [undefined, "node other.js --service", "node dashboard.js", "node dashboard.js --service --watch"]) {
    const watch = watchFixture({ commandLine: async () => command });
    await watch.run();
    assert.deepEqual(watch.actions, ["health", "sleep", "health", "sleep", "health"], command ?? "ligne de commande indisponible");
  }
});

test("watch : service de nouveau sain après un échec → aucune action", async () => {
  let checks = 0;
  const watch = watchFixture({ healthy: async () => ++checks === 2 });
  await watch.run();
  assert.equal(checks, 2);
  assert.deepEqual(watch.actions, ["sleep"]);
});

test("service Windows : enregistrement PowerShell réussi, statut et suppression", async () => {
  const s = setup();
  await syncRuntime(s.cfg, { sourceFile: s.sourceFile });
  fs.writeFileSync(path.join(s.cfg.home, "dashboard-config.json"), JSON.stringify({ port: 9999, hosts: ["orch.example.fr"] }));
  const calls: { command: string; args: string[] }[] = [];
  const registrations: string[][] = [];
  const tasks = new Set<string>();
  const opts = {
    platform: "win32" as const, startupDir: tempDir("codex-orch-startup-"), nodePath: "C:\\Program Files\\nodejs\\node.exe",
    execute: async (command: string, args: string[]) => {
      calls.push({ command, args });
      if (args[0] === "/create") tasks.add(args[2]);
      if (args[0] === "/delete") tasks.delete(args[2]);
      if (args[0] === "/query" && !tasks.has(args[2])) throw new Error("absent");
      return { stdout: "ok" };
    },
    registerWatchTask: async (name: string, node: string, dashboard: string) => {
      registrations.push([name, node, dashboard]);
      tasks.add(name);
    },
  };
  const installed = await serviceTask("install", s.cfg, opts);
  assert.deepEqual(calls[0], { command: "schtasks", args: ["/create", "/tn", TASK_NAME, "/sc", "onlogon", "/rl", "limited", "/f", "/tr", `conhost.exe --headless "${opts.nodePath}" "${path.join(s.runtime, "dashboard.js")}" --service`] });
  assert.deepEqual(calls[1].args, ["/run", "/tn", TASK_NAME]);
  assert.deepEqual(registrations, [[WATCH_TASK_NAME, opts.nodePath, path.join(s.runtime, "dashboard.js")]]);
  assert.ok(!calls.some(({ args }) => args[0] === "/create" && args[2] === WATCH_TASK_NAME));
  assert.deepEqual(installed, { taskPresent: true, watchTask: true, startupShortcut: false, healthy: false, version: "1.2.0", port: 9999, hosts: ["orch.example.fr"] });
  const status = await serviceTask("status", s.cfg, opts);
  assert.equal(status.taskPresent, true);
  assert.equal(status.watchTask, true);
  let stopped = false;
  fs.writeFileSync(path.join(s.cfg.home, "dashboard.json"), JSON.stringify({ pid: 1, port: 9999, token: "test" }));
  assert.equal((await serviceTask("uninstall", s.cfg, { ...opts, stop: async () => { stopped = true; } })).taskPresent, false);
  assert.equal(stopped, true);
  assert.equal(tasks.size, 0);
  assert.ok(calls.some((c) => JSON.stringify(c.args) === JSON.stringify(["/delete", "/tn", TASK_NAME, "/f"])));
});

test("service Windows : échec PowerShell → repli sur schtasks avec --watch", async () => {
  const s = setup();
  await syncRuntime(s.cfg, { sourceFile: s.sourceFile });
  const calls: string[][] = [];
  const nodePath = "C:\\Program Files\\nodejs\\node.exe";
  const installed = await serviceTask("install", s.cfg, {
    platform: "win32", startupDir: tempDir("codex-orch-startup-"), nodePath,
    registerWatchTask: async () => { throw new Error("Accès refusé"); },
    execute: async (_command, args) => { calls.push(args); return { stdout: "" }; },
  });
  assert.deepEqual(calls.filter((args) => args[0] === "/create" && args[2] === WATCH_TASK_NAME), [[
    "/create", "/tn", WATCH_TASK_NAME, "/sc", "minute", "/mo", "5", "/rl", "limited", "/f", "/tr",
    `conhost.exe --headless "${nodePath}" "${path.join(s.runtime, "dashboard.js")}" --service --watch`,
  ]]);
  assert.equal(installed.watchTask, true);
});

test("service Windows : tâche refusée (droits admin) → raccourci du dossier Démarrage", async () => {
  const s = setup();
  await syncRuntime(s.cfg, { sourceFile: s.sourceFile });
  const startupDir = tempDir("codex-orch-startup-");
  const shortcuts: { file: string; target: string; args: string }[] = [];
  let launched = 0;
  const opts = {
    platform: "win32" as const, startupDir, nodePath: "C:\\node\\node.exe",
    execute: async (_c: string, args: string[]) => { if (args[0] === "/create" || args[0] === "/query") throw new Error("Accès refusé"); return { stdout: "" }; },
    createShortcut: async (file: string, target: string, args: string) => { shortcuts.push({ file, target, args }); fs.writeFileSync(file, "lnk"); },
    registerWatchTask: async () => { throw new Error("Accès refusé"); },
    launch: () => { launched++; },
  };
  const installed = await serviceTask("install", s.cfg, opts);
  assert.equal(shortcuts.length, 1);
  assert.equal(shortcuts[0].file, path.join(startupDir, "codex-orch-dashboard.lnk"));
  assert.match(shortcuts[0].target, /conhost\.exe$/i);
  assert.equal(shortcuts[0].args, `--headless "C:\\node\\node.exe" "${path.join(s.runtime, "dashboard.js")}" --service`);
  assert.equal(launched, 1);
  assert.equal(installed.taskPresent, false);
  assert.equal(installed.watchTask, false);
  assert.equal(installed.startupShortcut, true);
  const removed = await serviceTask("uninstall", s.cfg, opts);
  assert.equal(removed.startupShortcut, false);
});

test("service : OS non pris en charge et accord obligatoire sans effet de bord", async () => {
  const s = setup();
  await assert.rejects(serviceTask("status", s.cfg, { platform: "linux" }), /non pris en charge/);
  for (const action of ["install", "uninstall"] as const) assert.match(await toolDashboardService(s.cfg, { action }), /Refusé.*accord/);
  assert.equal(fs.existsSync(path.join(s.cfg.home, "dashboard-config.json")), false);
});

test("runtime autonome construit : version et home déduits du dossier, sans CODEX_ORCH_HOME", async () => {
  const s = setup();
  // Le vrai bundle est autonome : aucun accès au dossier du plugin après copie.
  const dist = fileURLToPath(new URL("../dist/index.js", import.meta.url));
  await syncRuntime(s.cfg, { sourceFile: dist });
  assert.match(fs.readFileSync(path.join(s.runtime, "dashboard.js"), "utf8"), /--service/);
  assert.deepEqual(fs.readFileSync(path.join(s.runtime, "dashboard-assets", "aurora.jpg")), fs.readFileSync(new URL("../dist/dashboard-assets/aurora.jpg", import.meta.url)));
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.runtime, "version.json"), "utf8")).version, pluginVersion());
  const { child, port } = await startOnAvailablePort((port) => {
    fs.writeFileSync(path.join(s.cfg.home, "dashboard-config.json"), JSON.stringify({ port }));
    const env: NodeJS.ProcessEnv = { ...process.env, CODEX_ORCH_CLAUDE_USAGE: "off" };
    delete env.CODEX_ORCH_HOME;
    delete env.CODEX_ORCH_DASHBOARD_PORT;
    return spawn(process.execPath, [path.join(s.runtime, "dashboard.js"), "--service"], { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  });
  try {
    for (let i = 0; i < 80 && !readState(s.cfg); i++) await new Promise((r) => setTimeout(r, 100));
    const info = readState(s.cfg)!;
    assert.equal(info.service, true);
    assert.equal(info.port, port);
    assert.equal(info.version, pluginVersion());
    const health = await fetch(`http://127.0.0.1:${port}/api/health`, { headers: { [TOKEN_HEADER]: info.token } });
    assert.equal((await health.json() as { version: string }).version, info.version);
  } finally {
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    child.kill("SIGTERM");
    await exited;
  }
});
