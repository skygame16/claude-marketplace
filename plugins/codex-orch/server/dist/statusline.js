import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);

// src/statusline-main.ts
import fs2 from "node:fs";
import path3 from "node:path";
import { spawn as spawn2 } from "node:child_process";

// src/config.ts
import os from "node:os";
import path from "node:path";
var ALLOWED_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
var TIERS = ["light", "standard", "heavy"];
function int(v, def, min = 1) {
  const n = v === void 0 || v === "" ? NaN : Number.parseInt(v, 10);
  return Number.isFinite(n) && n >= min ? n : def;
}
function validateEffort(e) {
  const v = e.trim().toLowerCase();
  if (v === "ultra") {
    throw new Error(
      "L'effort 'ultra' est interdit par codex-orch : il lance des sous-agents en parall\xE8le et vide le quota. Utilisez au plus 'max'."
    );
  }
  if (!ALLOWED_EFFORTS.includes(v)) {
    throw new Error(`Effort inconnu '${e}'. Valeurs permises : ${ALLOWED_EFFORTS.join(", ")}.`);
  }
  return v;
}
function loadConfig(env = process.env) {
  const mm = (env.CODEX_ORCH_MERGE_MODE ?? "squash").toLowerCase();
  const model = env.CODEX_ORCH_MODEL || "gpt-6.2-sol";
  const effort = validateEffort(env.CODEX_ORCH_EFFORT || "medium");
  const tiers = {
    // Effort sobre par défaut : xhigh seulement sur demande explicite (il multiplie les tokens).
    light: { model: "gpt-6-luna", effort: "medium" },
    standard: { model, effort: effort === "low" ? "medium" : effort },
    heavy: { model, effort: "high" }
  };
  for (const tier of TIERS) {
    const value = env[`CODEX_ORCH_TIER_${tier.toUpperCase()}`];
    const parts = value?.split(":").map((s) => s.trim());
    if (!parts || parts.length !== 2 || !parts[0] || !parts[1]) continue;
    if (parts[1].toLowerCase() === "ultra") validateEffort(parts[1]);
    try {
      const tierEffort = validateEffort(parts[1]);
      tiers[tier] = { model: parts[0], effort: tierEffort === "low" ? "medium" : tierEffort };
    } catch {
    }
  }
  return {
    model,
    effort,
    tiers,
    fallback: env.CODEX_ORCH_FALLBACK || "gpt-6-luna",
    timeoutOverrideMin: int(env.CODEX_ORCH_TIMEOUT, int(env.CODEX_ORCH_TIMEOUT_MIN, 0)) || void 0,
    tierTimeoutMin: { light: 10, standard: 20, heavy: 30 },
    freshFixTokens: int(env.CODEX_ORCH_FRESH_FIX_TOKENS, 15e5),
    retentionDays: int(env.CODEX_ORCH_RETENTION_DAYS, 30, 0),
    maxFix: int(env.CODEX_ORCH_MAX_FIX, 3),
    maxSummaryLines: int(env.CODEX_ORCH_MAX_SUMMARY_LINES, 30),
    maxParallel: int(env.CODEX_ORCH_MAX_PARALLEL, 8),
    mergeMode: mm === "no-ff" ? "no-ff" : "squash",
    home: env.CODEX_ORCH_HOME || path.join(os.homedir(), ".cache", "codex-orch"),
    codexBin: env.CODEX_ORCH_CODEX_BIN || void 0,
    toolBudgetTokens: int(env.CODEX_ORCH_TOOL_BUDGET, 1500),
    codexSessions: env.CODEX_ORCH_QUOTA_ADAPT === "0" ? null : path.join(env.CODEX_HOME || path.join(os.homedir(), ".codex"), "sessions")
  };
}

// src/codex-runner.ts
import { spawn, spawnSync } from "node:child_process";
function killTree(pid, force) {
  try {
    if (process.platform === "win32") {
      const args = ["/PID", String(pid), "/T"];
      if (force) args.push("/F");
      const result = spawnSync("taskkill", args, { stdio: "ignore", windowsHide: true });
      if (force && (result.error || result.status !== 0)) process.kill(pid, "SIGKILL");
    } else {
      process.kill(-pid, force ? "SIGKILL" : "SIGINT");
    }
  } catch {
    try {
      process.kill(pid, force ? "SIGKILL" : "SIGINT");
    } catch {
    }
  }
}

// src/atomic-file.ts
import crypto from "node:crypto";
import fs from "node:fs";
import path2 from "node:path";
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
var TRANSIENT = ["EPERM", "EACCES", "EBUSY"];
function retryFs(fn, tries = 40, transientSyntax = false) {
  for (let i = 0; ; i++) {
    try {
      return fn();
    } catch (e) {
      const transient = TRANSIENT.includes(e.code ?? "") || transientSyntax && e instanceof SyntaxError;
      if (!transient || i >= tries) throw e;
      sleepSync(25);
    }
  }
}
function writeFileAtomic(file, content, opts = {}) {
  fs.mkdirSync(path2.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { flag: "wx", ...opts.mode === void 0 ? {} : { mode: opts.mode } });
    if (opts.shouldReplace && !opts.shouldReplace()) return false;
    retryFs(() => fs.renameSync(tmp, file));
    return true;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
function writeJsonAtomic(file, value, opts = {}) {
  return writeFileAtomic(file, JSON.stringify(value, null, opts.pretty ? 2 : void 0) + (opts.pretty ? "\n" : ""), opts);
}
function writeNewestSnapshot(file, snapshot) {
  const at = Date.parse(snapshot.observedAt);
  return writeJsonAtomic(file, snapshot, {
    shouldReplace: () => {
      try {
        const current = JSON.parse(fs.readFileSync(file, "utf8"));
        if (typeof current?.observedAt === "string" && Date.parse(current.observedAt) > at) return false;
      } catch {
      }
      return true;
    }
  });
}

// src/statusline-main.ts
function limit(value, minutes, now) {
  if (!value || typeof value.used_percentage !== "number" || !Number.isFinite(value.used_percentage)) return null;
  const resetsAt = typeof value.resets_at === "number" && Number.isFinite(value.resets_at) ? value.resets_at : null;
  const reset = resetsAt !== null && resetsAt * 1e3 <= now;
  return { usedPercent: reset ? 0 : value.used_percentage, windowMinutes: minutes, resetsAt, reset };
}
function chain(command, input) {
  return new Promise((resolve) => {
    const child = spawn2(command, { shell: true, windowsHide: true, detached: process.platform !== "win32", stdio: ["pipe", "pipe", "pipe"] });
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
    const timer = setTimeout(() => finish(true), 3e3);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (data) => {
      output += data;
      if (output.length > 64 * 1024) {
        output = output.slice(0, 64 * 1024);
        finish(true);
      }
    });
    child.stderr.resume();
    child.on("error", () => finish());
    child.on("close", () => finish());
    child.stdin.on("error", () => {
    });
    child.stdin.end(input);
  });
}
async function main() {
  let text = "codex-orch";
  let prefix = "";
  let input = "";
  let home;
  try {
    for await (const chunk of process.stdin) input += chunk.toString();
    home = loadConfig().home;
    const data = JSON.parse(input);
    const now = Date.now();
    const primary = limit(data?.rate_limits?.five_hour, 300, now);
    const secondary = limit(data?.rate_limits?.seven_day, 10080, now);
    const snapshot = {
      source: "claude-statusline",
      observedAt: new Date(now).toISOString(),
      planType: null,
      primary,
      secondary
    };
    const parts = [];
    if (primary) parts.push(`5h ${Math.round(primary.usedPercent)}%`);
    if (secondary) parts.push(`7j ${Math.round(secondary.usedPercent)}%`);
    if (primary?.resetsAt !== null && primary?.resetsAt !== void 0 && !primary.reset) {
      const reset = new Date(primary.resetsAt * 1e3);
      parts.push(`reset ${String(reset.getHours()).padStart(2, "0")}:${String(reset.getMinutes()).padStart(2, "0")}`);
    }
    if (parts.length) text = parts.join(" \xB7 ");
    if (typeof data?.session_id === "string" && /^[a-z0-9_-]+$/i.test(data.session_id)) {
      try {
        writeJsonAtomic(path3.join(home, "claude", "sessions", `${data.session_id}.json`), {
          sessionId: data.session_id,
          sessionName: data.session_name ?? null,
          model: data.model?.display_name ?? data.model?.id ?? null,
          modelId: data.model?.id ?? null,
          cwd: data.workspace?.current_dir ?? data.cwd ?? "",
          transcriptPath: data.transcript_path ?? null,
          rateLimits: data.rate_limits ?? null,
          updatedAt: snapshot.observedAt
        });
      } catch {
      }
    }
    if (data?.rate_limits && typeof data.rate_limits === "object") {
      try {
        writeNewestSnapshot(path3.join(home, "claude-limits.json"), snapshot);
      } catch {
      }
    }
  } catch {
  }
  try {
    if (home) {
      const config = JSON.parse(fs2.readFileSync(path3.join(home, "statusline-chain.json"), "utf8"));
      if (typeof config?.command === "string" && config.command.trim()) prefix = await chain(config.command, input);
    }
  } catch {
  }
  console.log(prefix ? `${prefix} | ${text}` : text);
}
main().catch(() => {
  console.log("codex-orch");
}).finally(() => {
  process.exitCode = 0;
});
