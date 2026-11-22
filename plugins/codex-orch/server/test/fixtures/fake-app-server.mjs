import fs from "node:fs";
import readline from "node:readline";
import assert from "node:assert/strict";

assert.deepEqual(process.argv.slice(2), ["app-server"]);
const record = (value) => {
  if (process.env.FAKE_LIMITS_RECORD) fs.appendFileSync(process.env.FAKE_LIMITS_RECORD, JSON.stringify(value) + "\n");
};
record({ pid: process.pid, envKeys: Object.keys(process.env) });
const mode = process.env.FAKE_LIMITS_MODE;
if (mode === "exit") process.exit(1);
setInterval(() => {}, 1000);
let stage = 0;
for await (const line of readline.createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  record(message);
  if (stage === 0) {
    assert.deepEqual(message, { jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "codex-orch", version: "0.4.0" } } });
    if (mode === "hang") continue;
    console.log("diagnostic non JSON");
    console.log(JSON.stringify({ jsonrpc: "2.0", method: "notice" }));
    console.log(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }));
  } else if (stage === 1) {
    assert.deepEqual(message, { jsonrpc: "2.0", method: "initialized" });
  } else if (stage === 2) {
    assert.deepEqual(message, { jsonrpc: "2.0", id: 2, method: "account/rateLimits/read", params: { excludeResetCreditDetails: true } });
    const rateLimits = mode === "nullable" ? { primary: null, secondary: { usedPercent: null }, planType: null } : {
      primary: { usedPercent: 68, windowDurationMins: 300, resetsAt: 2_000_000_000 },
      secondary: { usedPercent: 41, windowDurationMins: 10080, resetsAt: 2_000_600_000 }, planType: "plus",
    };
    const response = mode === "error" ? { error: { code: -1, message: "unavailable" } } : { result: { rateLimits } };
    const text = JSON.stringify({ jsonrpc: "2.0", id: 2, ...response }) + "\n";
    // Réponse découpée pour vérifier le buffering JSONL.
    process.stdout.write(text.slice(0, 20));
    setTimeout(() => process.stdout.write(text.slice(20)), 10);
  } else {
    assert.fail("Aucun autre message, en particulier aucun prompt, n'est autorisé");
  }
  stage++;
}
