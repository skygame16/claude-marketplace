// Installation de la status line dans un settings.json temporaire.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { loadConfig, type Config } from "../src/config.ts";
import { installStatusline, uninstallStatusline } from "../src/statusline-install.ts";
import { toolInstallStatusline } from "../src/tools.ts";
import { tempDir } from "./tmp.ts";

let cfg: Config;
let settings: string;
let env: NodeJS.ProcessEnv;

before(() => {
  const home = tempDir("codex-orch-slinst-");
  settings = path.join(tempDir("codex-orch-claude-"), "settings.json");
  env = { ...process.env, CODEX_ORCH_CLAUDE_SETTINGS: settings };
  process.env.CODEX_ORCH_HOME = home;
  cfg = loadConfig();
  fs.mkdirSync(path.join(home, "runtime"), { recursive: true });
  fs.writeFileSync(path.join(home, "runtime", "statusline.js"), "");
});

test("refusée sans accord", () => {
  assert.match(toolInstallStatusline(cfg, { user_confirmed: false }), /Refusé/);
});

test("installe, conserve les autres réglages et chaîne l'ancienne status line, puis la rétablit", () => {
  fs.writeFileSync(settings, JSON.stringify({ enabledPlugins: { "x@y": true }, statusLine: { type: "command", command: "echo ancien" } }, null, 2));
  assert.match(installStatusline(cfg, env), /installée/);
  const after = JSON.parse(fs.readFileSync(settings, "utf8"));
  assert.deepEqual(after.enabledPlugins, { "x@y": true });
  assert.match(after.statusLine.command, /codex-orch[\\/]+.*runtime[\\/]+statusline\.js|runtime[\\/]+statusline\.js/);
  assert.equal(after.statusLine.refreshInterval, 60);
  assert.equal(JSON.parse(fs.readFileSync(path.join(cfg.home, "statusline-chain.json"), "utf8")).command, "echo ancien");
  assert.ok(fs.existsSync(`${settings}.codex-orch.bak`));
  assert.match(installStatusline(cfg, env), /déjà installée/);

  assert.match(uninstallStatusline(cfg, env), /rétablie/);
  const restored = JSON.parse(fs.readFileSync(settings, "utf8"));
  assert.equal(restored.statusLine.command, "echo ancien");
  assert.equal(fs.existsSync(path.join(cfg.home, "statusline-chain.json")), false);
});

test("réglages illisibles : rien n'est modifié", () => {
  fs.writeFileSync(settings, "{ pas du json");
  assert.throws(() => installStatusline(cfg, env), /illisible/);
  assert.equal(fs.readFileSync(settings, "utf8"), "{ pas du json");
});
