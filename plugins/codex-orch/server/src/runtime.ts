// Copie autonome du tableau de bord et tâche Windows à l'ouverture de session.
import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Config } from "./config.ts";
import { isAlive } from "./codex-runner.ts";
import { healthy, loadDashboardConfig, pluginVersion, readState, stateFile, type DashboardInfo } from "./dashboard-launch.ts";

export const TASK_NAME = "codex-orch-dashboard";
export const WATCH_TASK_NAME = `${TASK_NAME}-watch`;
const execute = promisify(execFile);
export interface ServiceOptions {
  /** Points d'injection : les tests ne touchent jamais au vrai planificateur. */
  execute?: (command: string, args: string[]) => Promise<{ stdout: string }>;
  platform?: NodeJS.Platform;
  nodePath?: string;
  stop?: (info: DashboardInfo, cfg: Config) => Promise<void>;
  /** Dossier Démarrage de Windows (repli quand la tâche planifiée est refusée). */
  startupDir?: string;
  /** Crée le raccourci .lnk ; par défaut via PowerShell (WScript.Shell). */
  createShortcut?: (file: string, target: string, args: string) => Promise<void>;
  registerWatchTask?: (name: string, node: string, dashboard: string) => Promise<void>;
  launch?: (cfg: Config) => void;
}
export interface RuntimeOptions extends ServiceOptions {
  sourceFile?: string;
}

export const SHORTCUT_NAME = `${TASK_NAME}.lnk`;

function startupShortcut(opts: ServiceOptions): string {
  const dir = opts.startupDir ?? path.join(process.env.APPDATA ?? "", "Microsoft", "Windows", "Start Menu", "Programs", "Startup");
  return path.join(dir, SHORTCUT_NAME);
}

async function createShortcutPs(file: string, target: string, args: string): Promise<void> {
  // Chemins passés par variables d'environnement : aucune interpolation dans le script PowerShell.
  const script = "$s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:CO_LNK);$s.TargetPath=$env:CO_TARGET;$s.Arguments=$env:CO_ARGS;$s.WorkingDirectory=$env:USERPROFILE;$s.WindowStyle=7;$s.Description='codex-orch dashboard';$s.Save()";
  await execute("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    windowsHide: true, timeout: 15_000, env: { ...process.env, CO_LNK: file, CO_TARGET: target, CO_ARGS: args },
  });
}

async function registerWatchTaskPs(name: string, node: string, dashboard: string): Promise<void> {
  const script = `
    $ErrorActionPreference = 'Stop'
    $arguments = '--headless "{0}" "{1}" --service --watch' -f $env:CO_NODE, $env:CO_DASHBOARD
    $action = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument $arguments
    # Sans durée, la répétition est indéfinie.
    $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(5) -RepetitionInterval (New-TimeSpan -Minutes 5)
    $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Seconds 0) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -StartWhenAvailable
    $user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
    Register-ScheduledTask -TaskName $env:CO_TASK_NAME -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
  `;
  await execute("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    windowsHide: true, timeout: 15_000, env: { ...process.env, CO_TASK_NAME: name, CO_NODE: node, CO_DASHBOARD: dashboard },
  });
}

function scheduler(opts: ServiceOptions) {
  return (args: string[]) => opts.execute
    ? opts.execute("schtasks", args)
    : execute("schtasks", args, { windowsHide: true, encoding: "utf8", timeout: 10_000 });
}

async function taskExists(opts: ServiceOptions, name = TASK_NAME): Promise<boolean> {
  try { await scheduler(opts)(["/query", "/tn", name]); return true; }
  catch { return false; }
}

async function stopDashboard(info: DashboardInfo, cfg: Config): Promise<void> {
  // Ne tue jamais un PID recyclé : vérifier d'abord l'API et son PID.
  if (await healthy(info)) {
    process.kill(info.pid, "SIGTERM");
    const deadline = Date.now() + 3000;
    while (isAlive(info.pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    if (isAlive(info.pid)) throw new Error("Le tableau de bord ne s'est pas arrêté");
  }
  if (readState(cfg)?.pid === info.pid) fs.rmSync(stateFile(cfg), { force: true });
}

export function launchDashboard(cfg: Config): void {
  const log = fs.openSync(path.join(cfg.home, "runtime", "dashboard.log"), "a");
  try {
    const child = spawn(process.execPath, [path.join(cfg.home, "runtime", "dashboard.js"), "--service"], {
      detached: true, stdio: ["ignore", log, log], windowsHide: true,
      env: { ...process.env, CODEX_ORCH_HOME: cfg.home },
    });
    child.on("error", (e) => process.stderr.write(`[codex-orch runtime] ${e.message}\n`));
    child.unref();
  } finally { fs.closeSync(log); }
}

async function dashboardCommandLine(pid: number): Promise<string | undefined> {
  if (process.platform !== "win32" || pid === process.pid) return undefined;
  const script = "$ErrorActionPreference='Stop';$filter='ProcessId=' + [int]$env:CO_DASHBOARD_PID;(Get-CimInstance Win32_Process -Filter $filter).CommandLine";
  try {
    const { stdout } = await execute("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      windowsHide: true, timeout: 10_000, env: { ...process.env, CO_DASHBOARD_PID: String(pid) },
    });
    return stdout.trim();
  } catch {
    return undefined;
  }
}

async function killUnresponsiveDashboard(pid: number): Promise<void> {
  process.kill(pid);
  // Attendre que Windows ait libéré le port avant de lancer le nouveau service.
  const deadline = Date.now() + 3000;
  while (isAlive(pid) && Date.now() < deadline) await sleep(50);
  if (isAlive(pid)) throw new Error("Le tableau de bord ne s'est pas arrêté");
}

export interface WatchServiceDeps {
  readState: typeof readState;
  healthy: typeof healthy;
  isAlive: typeof isAlive;
  commandLine: typeof dashboardCommandLine;
  kill: (pid: number) => void | Promise<void>;
  launch: typeof launchDashboard;
  sleep: (ms: number) => Promise<void>;
}

export async function watchService(cfg: Config, deps: WatchServiceDeps = {
  readState, healthy, isAlive, commandLine: dashboardCommandLine, kill: killUnresponsiveDashboard, launch: launchDashboard, sleep,
}): Promise<void> {
  const info = deps.readState(cfg);
  if (!info || !Number.isSafeInteger(info.pid) || info.pid <= 0) {
    deps.launch(cfg);
    return;
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    if (await deps.healthy(info)) return;
    if (!deps.isAlive(info.pid)) {
      deps.launch(cfg);
      return;
    }
    if (attempt < 2) await deps.sleep(15_000);
  }

  const command = await deps.commandLine(info.pid);
  const args = [...(command ?? "").matchAll(/"([^"]*)"|([^\s"]+)/g)].map((match) => match[1] ?? match[2]).slice(1);
  if (path.win32.basename(args[0] ?? "").toLowerCase() !== "dashboard.js"
    || !args.includes("--service") || args.includes("--watch")) return;
  try {
    await deps.kill(info.pid);
  } catch (error) {
    if (deps.isAlive(info.pid)) throw error;
  }
  deps.launch(cfg);
}

function older(current: string | undefined, target: string): boolean {
  if (!current || current === "unknown") return true;
  const a = current.split(/[.-]/), b = target.split(/[.-]/);
  for (let i = 0; i < 3; i++) {
    const diff = Number(a[i] ?? 0) - Number(b[i] ?? 0);
    if (diff) return diff < 0;
  }
  return a.length > 3 && b.length === 3;
}

/** Aucun échec de copie/service ne doit empêcher le démarrage MCP. */
export async function syncRuntime(cfg: Config, opts: RuntimeOptions = {}): Promise<void> {
  try {
    const source = opts.sourceFile ?? fileURLToPath(import.meta.url);
    if (path.extname(source) !== ".js") return;
    const dir = path.dirname(source);
    const runtime = path.join(cfg.home, "runtime");
    if (path.resolve(dir) === path.resolve(runtime)) return;
    const version = pluginVersion(dir);
    const assets = fs.readdirSync(path.join(dir, "dashboard-assets"))
      .filter((name) => /^[a-z0-9-]+\.(png|jpg|jpeg|webp|svg)$/.test(name))
      .map((name) => path.join("dashboard-assets", name));
    const files = ["dashboard.js", "dashboard.html", "statusline.js", "wait.js", "sw.js", "manifest.webmanifest", ...assets];
    const changed = !fs.existsSync(path.join(runtime, "version.json")) || pluginVersion(runtime) !== version || files.some((f) => !fs.existsSync(path.join(runtime, f)));
    if (changed) {
      fs.mkdirSync(runtime, { recursive: true });
      // Préparer toutes les copies avant de publier les fichiers et la version en dernier.
      const suffix = `.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
      const staged: string[] = [];
      try {
        for (const file of files) {
          const target = path.join(runtime, file) + suffix;
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.copyFileSync(path.join(dir, file), target);
          staged.push(target);
        }
        const marker = path.join(runtime, "version.json") + suffix;
        fs.writeFileSync(marker, JSON.stringify({ version }, null, 2));
        staged.push(marker);
        for (const tmp of staged) fs.renameSync(tmp, tmp.slice(0, -suffix.length));
      } finally {
        for (const tmp of staged) fs.rmSync(tmp, { force: true });
      }
    }
    const info = readState(cfg);
    const win = (opts.platform ?? process.platform) === "win32";
    const relaunch = async () => {
      if (win && await taskExists(opts)) await scheduler(opts)(["/run", "/tn", TASK_NAME]);
      else (opts.launch ?? launchDashboard)(cfg);
    };
    const up = !!info && await healthy(info);
    if (info?.service && older(info.version, version) && up) {
      await (opts.stop ?? stopDashboard)(info, cfg);
      await relaunch();
    } else if (!up && win && (fs.existsSync(startupShortcut(opts)) || await taskExists(opts))) {
      // Service installé mais arrêté (mise à jour, plantage) : le relancer au démarrage d'une session.
      await relaunch();
    }
  } catch (error) {
    process.stderr.write(`[codex-orch runtime] ${(error as Error).message}\n`);
  }
}

export async function serviceTask(action: "install" | "uninstall" | "status", cfg: Config, opts: ServiceOptions = {}) {
  if ((opts.platform ?? process.platform) !== "win32") throw new Error("Service du tableau de bord : non pris en charge sur cet OS (Windows uniquement).");
  const run = scheduler(opts);
  const dashboard = path.join(cfg.home, "runtime", "dashboard.js");
  if (action === "install") {
    if (!fs.existsSync(dashboard)) throw new Error("Runtime absent : reconstruisez le plugin et rechargez le serveur MCP.");
    const node = opts.nodePath ?? process.execPath;
    if (/["\r\n]/.test(node + dashboard)) throw new Error("Chemin de service invalide");
    const info = readState(cfg);
    if (info && await healthy(info)) await (opts.stop ?? stopDashboard)(info, cfg);
    const args = `--headless "${node}" "${dashboard}" --service`;
    let scheduled = true;
    try {
      await run(["/create", "/tn", TASK_NAME, "/sc", "onlogon", "/rl", "limited", "/f", "/tr", `conhost.exe ${args}`]);
    } catch {
      // Une tâche « à l'ouverture de session » exige souvent les droits administrateur :
      // repli sur un raccourci du dossier Démarrage, qui n'en demande aucun.
      scheduled = false;
    }
    if (scheduled) {
      fs.rmSync(startupShortcut(opts), { force: true });
      await run(["/run", "/tn", TASK_NAME]);
    } else {
      const lnk = startupShortcut(opts);
      fs.mkdirSync(path.dirname(lnk), { recursive: true });
      const conhost = path.join(process.env.WINDIR ?? "C:\\Windows", "System32", "conhost.exe");
      await (opts.createShortcut ?? createShortcutPs)(lnk, conhost, args);
      if (!fs.existsSync(lnk)) throw new Error("Tâche planifiée refusée et raccourci de démarrage non créé");
      (opts.launch ?? launchDashboard)(cfg);
    }
    // Un refus de Windows n'empêche pas l'installation du service.
    try {
      await (opts.registerWatchTask ?? registerWatchTaskPs)(WATCH_TASK_NAME, node, dashboard);
    } catch {
      try { await run(["/create", "/tn", WATCH_TASK_NAME, "/sc", "minute", "/mo", "5", "/rl", "limited", "/f", "/tr", `conhost.exe ${args} --watch`]); }
      catch { /* tâche refusée */ }
    }
  } else if (action === "uninstall") {
    try {
      fs.rmSync(startupShortcut(opts), { force: true });
      // D'abord la relance, sinon elle pourrait redémarrer le service qu'on retire.
      if (await taskExists(opts, WATCH_TASK_NAME)) await run(["/delete", "/tn", WATCH_TASK_NAME, "/f"]);
      if (await taskExists(opts)) await run(["/delete", "/tn", TASK_NAME, "/f"]);
    } finally {
      const info = readState(cfg);
      if (info) await (opts.stop ?? stopDashboard)(info, cfg);
    }
  }
  const info = readState(cfg);
  const config = loadDashboardConfig(cfg);
  return {
    taskPresent: await taskExists(opts), watchTask: await taskExists(opts, WATCH_TASK_NAME), startupShortcut: fs.existsSync(startupShortcut(opts)), healthy: !!info && await healthy(info),
    version: info?.version ?? pluginVersion(path.dirname(dashboard)),
    port: info?.port ?? config.port, hosts: config.hosts,
  };
}
