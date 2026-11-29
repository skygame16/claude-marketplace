import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { tempDir } from "./tmp.ts";

const script = new URL("../scripts/release.mjs", import.meta.url);
const { parseArgs, compareVersions, isNewer, zipEntryName, renderInstall } = await import(script.href);

function fixture() {
  const repo = tempDir("codex-orch-release-test-");
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: path.join(repo, ".git", "fixture-config"), GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env: gitEnv, encoding: "utf8" });
  git("init", "--initial-branch=main", "--template=");
  const manifest = path.join(repo, "plugins", "codex-orch", ".claude-plugin", "plugin.json");
  const original = '{\r\n  "name": "codex-orch",\r\n  "version": "0.14.8"\r\n}\r\n';
  fs.mkdirSync(path.dirname(manifest), { recursive: true });
  fs.writeFileSync(manifest, original);
  git("add", "--", ".");
  git("-c", "user.name=Release Test", "-c", "user.email=release@example.invalid", "-c", "commit.gpgsign=false",
    "commit", "-m", "Release fixture");

  function dryRun(...args: string[]) {
    return spawnSync(process.execPath, [fileURLToPath(script), ...args, "--dry-run"], {
      cwd: path.dirname(manifest), env: gitEnv, encoding: "utf8", timeout: 10_000,
    });
  }
  return { repo, git, manifest, original, dryRun };
}

test("parseArgs accepte la version et les options explicites", () => {
  assert.deepEqual(parseArgs(["1.2.3"]), { version: "1.2.3", push: false, dryRun: false, out: undefined });
  assert.deepEqual(parseArgs(["0.15.0", "--dry-run", "--out", "mes zips", "--push"]), {
    version: "0.15.0", push: true, dryRun: true, out: "mes zips",
  });
  for (const args of [[], ["v1.2.3"], ["1.2"], ["01.2.3"], ["1.2.3-alpha"], ["1.2.3+build"], ["1.2.3\n"]]) {
    assert.throws(() => parseArgs(args), /x\.y\.z/);
  }
  assert.throws(() => parseArgs(["1.2.3", "--out", "--push"]), /--out attend/);
  assert.throws(() => parseArgs(["1.2.3", "--push", "--push"]), /répétée/);
  assert.throws(() => parseArgs(["1.2.3", "--unknown"]), /inconnue/);
});

test("compareVersions compare numériquement chaque composant", () => {
  assert.equal(compareVersions("0.10.0", "0.9.9"), 1);
  assert.equal(compareVersions("1.0.0", "2.0.0"), -1);
  assert.equal(compareVersions("1.2.3", "1.2.3"), 0);
  assert.equal(compareVersions("1.2.9007199254740993", "1.2.9007199254740992"), 1);
  assert.equal(isNewer("0.15.0", "0.14.8"), true);
  assert.equal(isNewer("0.14.8", "0.14.8"), false);
  assert.throws(() => compareVersions("1.0.0", "bad"), /x\.y\.z/);
});

test("zipEntryName conserve uniquement le chemin relatif avec des slashs", () => {
  assert.equal(zipEntryName("/tmp/stage", "/tmp/stage/codex-orch/server/dist/index.js"),
    "codex-orch/server/dist/index.js");
  assert.equal(zipEntryName("C:\\Temp\\stage", "c:/temp/stage/codex-orch/server/dist/index.js"),
    "codex-orch/server/dist/index.js");
  assert.equal(zipEntryName("\\\\host\\share\\stage", "\\\\HOST\\SHARE\\stage\\INSTALLATION.md"), "INSTALLATION.md");
  assert.throws(() => zipEntryName("/tmp/stage", "/tmp/stage-other/index.js"), /hors du dossier/);
  assert.throws(() => zipEntryName("C:\\Temp\\stage", "C:\\Temp\\stage\\..\\index.js"), /hors du dossier/);
  assert.throws(() => zipEntryName("C:\\Temp\\stage", "D:\\Temp\\stage\\index.js"), /hors du dossier/);
  assert.throws(() => zipEntryName("C:\\Temp\\stage", "C:\\Temp\\stage"), /hors du dossier/);
});

test("zipEntryName reconnaît les formes courte et longue d’une racine Windows", () => {
  const short = "C:\\Users\\RELEAS~1\\AppData\\Local\\Temp\\CODEXO~1";
  const long = "c:\\Users\\Release User\\AppData\\Local\\Temp\\CodexOrch Release";
  assert.equal(zipEntryName(short, long + "\\codex-orch\\README.md"), "codex-orch/README.md");
  assert.equal(zipEntryName(long, short + "\\INSTALLATION.md"), "INSTALLATION.md");
  assert.equal(zipEntryName(short, short + "\\INSTALLATION.md"), "INSTALLATION.md");
  assert.throws(() => zipEntryName(short, "C:\\Users\\Other User\\AppData\\Local\\Temp\\CodexOrch Release\\file"),
    /hors du dossier/);
});

test("renderInstall remplace chaque marqueur et conserve les fins de ligne", () => {
  assert.equal(renderInstall("# {{VERSION}}\r\ncodex-orch-{{VERSION}}.zip\r\n", "0.15.0"),
    "# 0.15.0\r\ncodex-orch-0.15.0.zip\r\n");
});

test("--dry-run refuse un dépôt sale", () => {
  const { repo, dryRun } = fixture();
  fs.writeFileSync(path.join(repo, "untracked.txt"), "dirty");
  const run = dryRun("0.15.0");
  assert.ifError(run.error);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /pas propre/);
  assert.equal(run.stdout, "");
});

test("--dry-run refuse les versions égales et inférieures", () => {
  const { dryRun } = fixture();
  for (const version of ["0.14.8", "0.14.7"]) {
    const run = dryRun(version);
    assert.ifError(run.error);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /strictement supérieure à 0\.14\.8/);
    assert.equal(run.stdout, "");
  }
});

test("--dry-run affiche le plan dans l’ordre sans modifier le dépôt ni la sortie", () => {
  const { repo, manifest, git, original, dryRun } = fixture();
  const out = path.join(repo, "sortie avec espaces");
  const head = git("rev-parse", "HEAD");
  const index = fs.readFileSync(path.join(repo, ".git", "index"));
  const plans = [
    /branche main/,
    /champ version/,
    /npm run build puis npm test/,
    /git add .* puis git commit/,
    /git archive .* INSTALLATION\.md/,
    /claude plugin validate .*\(initialize\)/,
    /anciens zips/,
  ];
  for (const push of [false, true]) {
    const run = dryRun("0.15.0", "--out", out, ...(push ? ["--push"] : []));
    assert.ifError(run.error);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stderr, "");
    const lines = run.stdout.split(/\r?\n/);
    const expected = [
      ...plans,
      push ? /Exécuter git push origin main/ : /Afficher la commande pour pousser.*git push origin main/,
      ...(push ? [/marketplace/, /\/api\/health/] : []),
      /résumé/,
    ];
    expected.forEach((pattern, i) => assert.match(lines[i + 1], pattern));
    assert.ok(lines.includes("Zip prévu : " + path.join(out, "codex-orch-0.15.0.zip")));
  }
  assert.equal(fs.readFileSync(manifest, "utf8"), original);
  assert.equal(git("rev-parse", "HEAD"), head);
  assert.deepEqual(fs.readFileSync(path.join(repo, ".git", "index")), index);
  assert.equal(git("status", "--porcelain"), "");
  assert.equal(fs.existsSync(out), false);
});
