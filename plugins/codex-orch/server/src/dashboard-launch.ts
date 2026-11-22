import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Config } from "./config.ts";
import { isAlive } from "./codex-runner.ts";
import { TOKEN_HEADER, type AuthorizationConfig } from "./access.ts";

export interface DashboardConfig extends AuthorizationConfig {
  port: number;
}

export function loadDashboardConfig(cfg: Config, env: NodeJS.ProcessEnv = process.env, defaultPort = 8787): DashboardConfig {
  let saved: Partial<DashboardConfig> = {};
  try { saved = JSON.parse(fs.readFileSync(path.join(cfg.home, "dashboard-config.json"), "utf8")) ?? {}; }
  catch { /* configuration facultative */ }
  const list = (value: unknown): string[] => (typeof value === "string" ? value.split(",") : Array.isArray(value) ? value : [])
    .filter((v): v is string => typeof v === "string").map((v) => v.trim()).filter(Boolean);
  const port = Number(env.CODEX_ORCH_DASHBOARD_PORT ?? saved.port ?? defaultPort);
  return {
    port: Number.isInteger(port) && port >= 0 && port <= 65535 ? port : defaultPort,
    hosts: list(env.CODEX_ORCH_DASHBOARD_HOSTS ?? saved.hosts).map((h) => h.toLowerCase()),
    accessTeam: String(env.CODEX_ORCH_ACCESS_TEAM ?? saved.accessTeam ?? ""),
    accessAud: String(env.CODEX_ORCH_ACCESS_AUD ?? saved.accessAud ?? ""),
    accessEmails: list(env.CODEX_ORCH_ACCESS_EMAILS ?? saved.accessEmails),
    certsUrl: env.CODEX_ORCH_ACCESS_CERTS_URL,
  };
}

/** Fonctionne depuis server/src, server/dist et la copie autonome home/runtime. */
export function pluginVersion(dir = path.dirname(fileURLToPath(import.meta.url))): string {
  for (const file of [path.join(dir, "version.json"), path.join(dir, "../../.claude-plugin/plugin.json")]) {
    try {
      const data = JSON.parse(fs.readFileSync(file, "utf8"));
      if (typeof data.version === "string") return data.version;
    } catch { /* emplacement suivant */ }
  }
  return "unknown";
}

export interface DashboardInfo {
  pid: number;
  port: number;
  token: string;
  url: string;
  startedAt: string;
  service?: boolean;
  version?: string;
}

export function stateFile(cfg: Config): string {
  return path.join(cfg.home, "dashboard.json");
}

// ---------- Lancement détaché (depuis l'outil MCP) ----------

export function mainScript(): string {
  const self = fileURLToPath(import.meta.url);
  // En bundle : dist/index.js -> dist/dashboard.js ; en source : src/dashboard.ts -> src/dashboard-main.ts.
  const ext = path.extname(self);
  const sibling = path.join(path.dirname(self), ext === ".ts" ? "dashboard-main.ts" : "dashboard.js");
  return sibling;
}

export function readState(cfg: Config): DashboardInfo | undefined {
  try {
    return JSON.parse(fs.readFileSync(stateFile(cfg), "utf8")) as DashboardInfo;
  } catch {
    return undefined;
  }
}

export async function healthy(info: DashboardInfo): Promise<boolean> {
  if (!isAlive(info.pid)) return false;
  try {
    const r = await fetch(`http://127.0.0.1:${info.port}/api/health`, {
      headers: { [TOKEN_HEADER]: info.token },
      signal: AbortSignal.timeout(1500),
    });
    return r.ok && (await r.json() as { pid?: number }).pid === info.pid;
  } catch {
    return false;
  }
}

export function openBrowser(url: string): void {
  const [cmd, args] =
    process.platform === "win32"
      ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
      : process.platform === "darwin"
        ? ["open", [url]]
        : ["xdg-open", [url]];
  try {
    const c = spawn(cmd, args as string[], { detached: true, stdio: "ignore", windowsHide: true });
    c.on("error", () => {});
    c.unref();
  } catch {
    /* pas de navigateur : l'URL est renvoyée de toute façon */
  }
}

/** Réutilise le tableau de bord s'il tourne déjà, sinon le lance en processus détaché. */
export async function ensureDashboard(cfg: Config): Promise<{ info: DashboardInfo; reused: boolean }> {
  const cur = readState(cfg);
  if (cur && (await healthy(cur))) return { info: cur, reused: true };

  fs.mkdirSync(cfg.home, { recursive: true });
  fs.rmSync(stateFile(cfg), { force: true });
  const child = spawn(process.execPath, [mainScript()], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: { ...process.env, CODEX_ORCH_HOME: cfg.home },
  });
  child.unref();
  const t0 = Date.now();
  while (Date.now() - t0 < 8000) {
    await new Promise((r) => setTimeout(r, 100));
    const info = readState(cfg);
    if (info && info.pid === child.pid && (await healthy(info))) return { info, reused: false };
  }
  throw new Error("Le tableau de bord n'a pas démarré (aucune réponse après 8 s).");
}
