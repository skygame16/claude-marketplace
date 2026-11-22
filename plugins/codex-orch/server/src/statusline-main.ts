// Commande de status line Claude Code : collecte locale et sortie toujours réussie.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { loadConfig } from "./config.ts";
import { killTree } from "./codex-runner.ts";
import type { LimitWindow, LimitsSnapshot } from "./usage.ts";
import { writeJsonAtomic, writeNewestSnapshot } from "./atomic-file.ts";


function limit(value: any, minutes: number, now: number): LimitWindow | null {
  if (!value || typeof value.used_percentage !== "number" || !Number.isFinite(value.used_percentage)) return null;
  const resetsAt = typeof value.resets_at === "number" && Number.isFinite(value.resets_at) ? value.resets_at : null;
  const reset = resetsAt !== null && resetsAt * 1000 <= now;
  return { usedPercent: reset ? 0 : value.used_percentage, windowMinutes: minutes, resetsAt, reset };
}

function chain(command: string, input: string): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn(command, { shell: true, windowsHide: true, detached: process.platform !== "win32", stdio: ["pipe", "pipe", "pipe"] });
    let output = "";
    let done = false;
    const finish = (stop = false) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (stop) {
        if (child.pid) killTree(child.pid, true);
        child.kill("SIGKILL");
      }
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      resolve(output.replace(/\s+/g, " ").trim());
    };
    const timer = setTimeout(() => finish(true), 3000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (data: string) => {
      output += data;
      if (output.length > 64 * 1024) { output = output.slice(0, 64 * 1024); finish(true); }
    });
    child.stderr.resume();
    child.on("error", () => finish());
    child.on("close", () => finish());
    child.stdin.on("error", () => { /* commande terminée avant stdin */ });
    child.stdin.end(input);
  });
}

async function main(): Promise<void> {
  let text = "codex-orch";
  let prefix = "";
  let input = "";
  let home: string | undefined;
  try {
    for await (const chunk of process.stdin) input += chunk.toString();
    home = loadConfig().home;
    const data = JSON.parse(input);
    const now = Date.now();
    const primary = limit(data?.rate_limits?.five_hour, 300, now);
    const secondary = limit(data?.rate_limits?.seven_day, 10080, now);
    const snapshot: LimitsSnapshot = {
      source: "claude-statusline", observedAt: new Date(now).toISOString(), planType: null, primary, secondary,
    };
    const parts: string[] = [];
    if (primary) parts.push(`5h ${Math.round(primary.usedPercent)}%`);
    if (secondary) parts.push(`7j ${Math.round(secondary.usedPercent)}%`);
    if (primary?.resetsAt !== null && primary?.resetsAt !== undefined && !primary.reset) {
      const reset = new Date(primary.resetsAt * 1000);
      parts.push(`reset ${String(reset.getHours()).padStart(2, "0")}:${String(reset.getMinutes()).padStart(2, "0")}`);
    }
    if (parts.length) text = parts.join(" · ");
    if (typeof data?.session_id === "string" && /^[a-z0-9_-]+$/i.test(data.session_id)) {
      try {
        writeJsonAtomic(path.join(home, "claude", "sessions", `${data.session_id}.json`), {
          sessionId: data.session_id, sessionName: data.session_name ?? null,
          model: data.model?.display_name ?? data.model?.id ?? null, modelId: data.model?.id ?? null,
          cwd: data.workspace?.current_dir ?? data.cwd ?? "", transcriptPath: data.transcript_path ?? null,
          rateLimits: data.rate_limits ?? null, updatedAt: snapshot.observedAt,
        });
      } catch { /* un échec d'écriture ne bloque pas la status line */ }
    }
    if (data?.rate_limits && typeof data.rate_limits === "object") {
      try { writeNewestSnapshot(path.join(home, "claude-limits.json"), snapshot); } catch { /* état non accessible */ }
    }
  } catch { /* stdin invalide ou configuration indisponible */ }
  try {
    if (home) {
      const config = JSON.parse(fs.readFileSync(path.join(home, "statusline-chain.json"), "utf8"));
      if (typeof config?.command === "string" && config.command.trim()) prefix = await chain(config.command, input);
    }
  } catch { /* chaînage facultatif */ }
  console.log(prefix ? `${prefix} | ${text}` : text);
}

main().catch(() => { console.log("codex-orch"); }).finally(() => { process.exitCode = 0; });
