import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { hookChecks } from "../src/hook.ts";
import { tempDir } from "./tmp.ts";

const DAY = 24 * 60 * 60 * 1000;

function fixture() {
  const home = tempDir("codex-orch-hook-");
  const binary = path.join(home, "codex.mjs");
  const record = path.join(home, "calls.jsonl");
  fs.writeFileSync(binary, `import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(record)}, JSON.stringify(process.argv.slice(2)) + "\\n");
if (process.argv[2] === "--version") console.log("codex-cli test");
else console.log("Logged in using ChatGPT");
`);
  const codex = { command: process.execPath, prefixArgs: [binary] };
  const calls = () => fs.readFileSync(record, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  return { home, binary, record, codex, calls, cache: path.join(home, "hook-cache.json") };
}

test("hook : cache partagé 24 h, invalidé à expiration, par mtime et par chemin", async () => {
  const f = fixture();
  const now = Date.now();
  const first = await hookChecks(f.home, f.codex, now);
  assert.deepEqual(first, { ver: "codex-cli test", login: { ok: true, text: "Logged in using ChatGPT", apiKeyMode: false } });
  assert.deepEqual(f.calls().sort(), [["--version"], ["login", "status"]].sort());
  assert.deepEqual(await hookChecks(f.home, f.codex, now + DAY - 1), first);
  assert.equal(f.calls().length, 2, "aucun sous-processus pour un cache valide");
  await hookChecks(f.home, f.codex, now + DAY);
  assert.equal(f.calls().length, 4);
  const changed = new Date(Date.now() + 10_000);
  fs.utimesSync(f.binary, changed, changed);
  await hookChecks(f.home, f.codex, now + DAY + 1);
  assert.equal(f.calls().length, 6);
  const other = path.join(f.home, "other-codex.mjs");
  fs.copyFileSync(f.binary, other);
  fs.utimesSync(other, changed, changed);
  await hookChecks(f.home, { ...f.codex, prefixArgs: [other] }, now + DAY + 2);
  assert.equal(f.calls().length, 8);
});

test("hook : cache corrompu, incomplet ou daté dans le futur => diagnostic habituel", async () => {
  const f = fixture();
  const now = Date.now();
  await hookChecks(f.home, f.codex, now);
  const valid = JSON.parse(fs.readFileSync(f.cache, "utf8"));
  for (const invalid of ["{", "null", JSON.stringify({ ...valid, login: {} }), JSON.stringify({ ...valid, checkedAt: now + DAY })]) {
    const before = f.calls().length;
    fs.writeFileSync(f.cache, invalid);
    assert.equal((await hookChecks(f.home, f.codex, now)).login.ok, true);
    assert.equal(f.calls().length, before + 2);
  }
});

test("hook : cache inaccessible sans blocage et résultat négatif jamais mis en cache", async () => {
  const f = fixture();
  fs.mkdirSync(f.cache);
  assert.equal((await hookChecks(f.home, f.codex)).login.ok, true);
  fs.rmdirSync(f.cache);
  fs.writeFileSync(f.binary, `import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(f.record)}, "{}\\n");
if (process.argv[2] === "--version") console.log("codex-cli test");
else { console.error("Not logged in"); process.exitCode = 1; }
`);
  const now = Date.now();
  const result = await hookChecks(f.home, f.codex, now);
  assert.equal(result.login.ok, false);
  // Après un `codex login`, le diagnostic suivant doit relancer les vérifications.
  const count = f.calls().length;
  assert.deepEqual(await hookChecks(f.home, f.codex, now + 1), result);
  assert.ok(f.calls().length > count);
  assert.equal(fs.existsSync(f.cache), false);
});
