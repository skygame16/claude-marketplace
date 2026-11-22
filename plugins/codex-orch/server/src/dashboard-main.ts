// Point d'entrée du tableau de bord (processus détaché, ou `node dist/dashboard.js`).
// S'arrête seul après CODEX_ORCH_DASHBOARD_IDLE_MIN minutes sans requête (30 par défaut).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.ts";
import { writeJsonAtomic } from "./atomic-file.ts";
import { startClaudeUsagePoller } from "./claude-usage.ts";
import { listClaudeSessions } from "./sessions.ts";
import { isAlive } from "./codex-runner.ts";
import { createDashboardServer } from "./dashboard.ts";
import { loadDashboardConfig, pluginVersion, readState, stateFile, type DashboardInfo } from "./dashboard-launch.ts";

const service = process.argv.includes("--service");
const dir = path.dirname(fileURLToPath(import.meta.url));
// Une tâche planifiée ne reçoit pas l'environnement du serveur MCP qui l'a créée.
const cfg = loadConfig(service && path.basename(dir) === "runtime" ? { ...process.env, CODEX_ORCH_HOME: path.dirname(dir) } : process.env);
const token = crypto.randomBytes(24).toString("base64url");
const idleMs = (Number.parseInt(process.env.CODEX_ORCH_DASHBOARD_IDLE_MIN ?? "", 10) || 30) * 60_000;
const wantedPort = loadDashboardConfig(cfg, process.env, service ? 8787 : 0).port || (service ? 8787 : 0);
let last = Date.now();

const server = createDashboardServer(cfg, { token, onActivity: () => (last = Date.now()) });
// Une session Claude vivante renouvelle elle-même son jeton : le tableau de bord ne le fait qu'en son absence.
const claudeRunning = async () => (await listClaudeSessions(cfg.home)).some((session) => isAlive(session.pid));
const claudeUsage = process.env.CODEX_ORCH_CLAUDE_USAGE === "off" ? null : startClaudeUsagePoller(cfg, { claudeRunning });

function cleanup() {
  if (readState(cfg)?.pid === process.pid) fs.rmSync(stateFile(cfg), { force: true });
}
function stop() {
  claudeUsage?.stop();
  cleanup();
  server.close(() => process.exit(0));
  setTimeout(() => { server.closeAllConnections(); process.exit(0); }, 2000).unref();
}

server.listen(wantedPort, "127.0.0.1", () => {
  const port = (server.address() as { port: number }).port;
  const info: DashboardInfo = {
    pid: process.pid,
    port,
    token,
    url: `http://127.0.0.1:${port}/#t=${token}`,
    startedAt: new Date().toISOString(),
    service,
    version: pluginVersion(),
  };
  writeJsonAtomic(stateFile(cfg), info, { pretty: true });
  process.stdout.write(`Tableau de bord codex-orch : ${info.url}\n`);
});
server.on("error", (e) => {
  process.stderr.write(`[codex-orch dashboard] ${e.message}\n`);
  process.exit(1);
});

if (!service) setInterval(() => {
  if (Date.now() - last > idleMs) stop();
}, 30_000).unref();
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
