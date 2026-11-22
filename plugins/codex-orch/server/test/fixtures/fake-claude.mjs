import fs from "node:fs";
import assert from "node:assert/strict";

assert.deepEqual(process.argv.slice(2), ["agents", "--json"]);
if (process.env.FAKE_CLAUDE_RECORD) fs.appendFileSync(process.env.FAKE_CLAUDE_RECORD, "call\n");
if (process.env.FAKE_CLAUDE_MODE === "fail") process.exit(1);
if (process.env.FAKE_CLAUDE_MODE === "hang") {
  setInterval(() => {}, 1000);
} else if (process.env.FAKE_CLAUDE_MODE === "invalid") {
  console.log("invalid JSON");
} else {
  console.log(JSON.stringify([
    { pid: Number(process.env.FAKE_CLAUDE_PID) || 1234, sessionId: "session-a", name: "Travail", cwd: "/demo", status: process.env.FAKE_CLAUDE_MODE === "waiting" ? "waiting" : "working", ...(process.env.FAKE_CLAUDE_WAITING_FOR ? { waitingFor: process.env.FAKE_CLAUDE_WAITING_FOR } : {}), kind: "interactive", startedAt: "2026-11-14T08:00:00Z" },
    { pid: 5678, sessionId: "session-b", name: null, cwd: "/other", status: "idle", kind: null, startedAt: null },
  ]));
}
