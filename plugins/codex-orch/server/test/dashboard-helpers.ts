// Setup partagé : appelé uniquement par les suites qui utilisent le serveur.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { assembleDashboard } from "../src/dashboard/assemble.mjs";
import { loadConfig } from "../src/config.ts";
import { jobFacts } from "../src/job-store.ts";
import { createDashboardServer, TOKEN_HEADER } from "../src/dashboard.ts";
import { tempDir } from "./tmp.ts";

export const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-codex.mjs");
export const TOKEN = "jeton-de-test-0123456789";

export function g(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
}

export async function setupDashboard() {
  let repo: string;
  let base: string;
  process.env.CODEX_ORCH_GRACE_MS = "200";
  const home = tempDir("codex-orch-dash-");
  process.env.CODEX_ORCH_HOME = home;
  // Jamais de relevé réel des quotas Claude (vraie connexion) depuis les tableaux de bord lancés par les tests.
  process.env.CODEX_ORCH_CLAUDE_USAGE = "off";
  process.env.CODEX_ORCH_CODEX_BIN = FAKE;
  process.env.CODEX_ORCH_CLAUDE_BIN = fileURLToPath(new URL("./fixtures/fake-claude.mjs", import.meta.url));
  process.env.FAKE_CLAUDE_MODE = "ok";
  delete process.env.FAKE_CODEX_RECORD;
  const cfg = { ...loadConfig(), codexSessions: null };
  repo = tempDir("codex-orch-dashrepo-");
  g(repo, "init", "-q", "-b", "main");
  g(repo, "config", "user.email", "t@t");
  g(repo, "config", "user.name", "t");
  fs.writeFileSync(path.join(repo, "README.md"), "demo\n");
  g(repo, "add", ".");
  g(repo, "commit", "-qm", "init");
  fs.writeFileSync(path.join(repo, "spec.md"), "# Ajouter feat.js\n");
  const server = createDashboardServer(cfg, { token: TOKEN });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  async function api(p: string, init: RequestInit = {}, token = TOKEN) {
    const r = await fetch(base + p, { ...init, headers: { [TOKEN_HEADER]: token, ...init.headers } });
    return { status: r.status, body: (await r.json().catch(() => null)) as any };
  }
  return { cfg, repo, server, base, api };
}

export function dashboardClient(hostname = "localhost", options: {
  hash?: string; storedToken?: string; storageThrows?: boolean; offline?: boolean;
  fetch?: (url: string, options: {headers: Record<string, string>}) => Promise<unknown>;
} = {}) {
  const elements = new Map<string, any>();
  const events: Record<string, (event?: any) => void> = {};
  const stored = new Map<string, string>(options.storedToken ? [["codex-orch-token", options.storedToken]] : []);
  const intervals = new Map<number, () => void>();
  const context = vm.createContext({
    intervals,
    location: { hostname, hash: options.hash ?? "#t=local-token" }, URLSearchParams,
    addEventListener: (name: string, callback: (event?: any) => void) => {
      const previous = events[name];
      events[name] = (event) => { previous?.(event); callback(event); };
    }, events,
    navigator: { onLine: !options.offline },
    localStorage: { getItem: (key: string) => { if (options.storageThrows) throw Error("storage denied"); return stored.get(key); }, setItem: (key: string, value: string) => { if (options.storageThrows) throw Error("storage denied"); stored.set(key, value); } },
    sessionStorage: { getItem: () => null, setItem: () => {} },
    document: {
      getElementById: (id: string) => {
        if (!elements.has(id)) {
          const listeners: Record<string, (event: any) => void> = {};
          const attributes: Record<string, string> = {};
          elements.set(id, { listeners, attributes, addEventListener: (name: string, callback: (event: any) => void) => { listeners[name] = callback; }, setAttribute: (name: string, value: string) => { attributes[name] = value; }, querySelectorAll: () => [], classList: { add: () => {}, remove: () => {} } });
        }
        return elements.get(id);
      },
      querySelectorAll: () => [],
    },
    // Faits d’état calculés comme le fait le serveur (jobView), pour les tâches créées dans le test.
    withFacts: (value: any) => { for (const j of Array.isArray(value) ? value : [value]) j.facts = jobFacts(j); return value; },
    fetch: options.fetch ?? (() => new Promise(() => {})), setInterval: (callback: () => void, ms: number) => { intervals.set(ms, callback); return 0; }, setTimeout: () => 0, clearTimeout: () => {},
  });
  const now = new Date(2026, 10, 14, 11, 8).getTime();
  vm.runInContext(`const NativeDate = Date; Date = class extends NativeDate {
    constructor(...args) { super(...(args.length ? args : [${now}])); }
    static now() { return ${now}; }
  };`, context);
  const html = assembleDashboard();
  vm.runInContext(html.match(/<script>([\s\S]*?)<\/script>/)![1], context);
  return context;
}
