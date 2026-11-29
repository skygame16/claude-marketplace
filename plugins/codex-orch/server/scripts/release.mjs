import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);
const plugin = "plugins/codex-orch";
const manifest = plugin + "/.claude-plugin/plugin.json";
const installFile = "INSTALLATION.md";
const windows = process.platform === "win32";
const versionPattern = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?![\s\S])/;
const pushCommand = "git push origin main";
const usage = "npm run release -- <version> [--push] [--out <dossier>] [--dry-run]";

class ReleaseError extends Error {}

export function parseArgs(args) {
  const [version, ...flags] = args;
  if (!versionPattern.test(version ?? "")) {
    throw new ReleaseError("Version attendue au format x.y.z. " + usage);
  }
  const options = { version, push: false, dryRun: false, out: undefined };
  const seen = new Set();
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i];
    if (seen.has(flag)) throw new ReleaseError("Option répétée. " + usage);
    seen.add(flag);
    if (flag === "--push") options.push = true;
    else if (flag === "--dry-run") options.dryRun = true;
    else if (flag === "--out") {
      const folder = flags[++i];
      if (!folder || folder.startsWith("--")) throw new ReleaseError("--out attend un dossier.");
      options.out = folder;
    } else {
      throw new ReleaseError("Option inconnue. " + usage);
    }
  }
  return options;
}

export function compareVersions(left, right) {
  if (!versionPattern.test(left) || !versionPattern.test(right)) {
    throw new ReleaseError("La version du plugin doit être au format x.y.z.");
  }
  const a = left.split(".").map(BigInt);
  const b = right.split(".").map(BigInt);
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
  }
  return 0;
}

export function isNewer(version, current) {
  return compareVersions(version, current) > 0;
}

function sameWindowsSegment(a, b) {
  a = a.toUpperCase();
  b = b.toUpperCase();
  if (a === b) return true;
  const fits = (short, long) => {
    const alias = /^([^~.]{1,6})~[1-9]\d*(?:\.([^.]{1,3}))?$/.exec(short);
    if (!alias || long.includes("~")) return false;
    const { name, ext } = path.win32.parse(long);
    return name.replace(/[ .]/g, "").startsWith(alias[1]) &&
      ext.slice(1).replaceAll(" ", "").slice(0, 3) === (alias[2] ?? "");
  };
  return fits(a, b) || fits(b, a);
}

export function zipEntryName(root, file) {
  const invalid = () => new ReleaseError("Entrée ZIP hors du dossier de préparation ou chemin invalide.");
  const windowsPaths = [root, file].some((value) => /^[a-z]:|^\\\\/i.test(value));
  if (windowsPaths) {
    const split = (value) => {
      const full = path.win32.normalize(value);
      const { root: drive } = path.win32.parse(full);
      return { drive: drive.toUpperCase(), parts: full.slice(drive.length).split("\\").filter(Boolean) };
    };
    const base = split(root);
    const entry = split(file);
    // Les alias 8.3 usuels sont comparés par composant. En production les chemins
    // proviennent tous du même parcours, qui conserve l'orthographe du dossier racine.
    if (base.drive !== entry.drive || base.parts.length >= entry.parts.length ||
        !base.parts.every((segment, i) => sameWindowsSegment(segment, entry.parts[i]))) throw invalid();
    const relative = entry.parts.slice(base.parts.length);
    if (relative.some((segment) => segment === ".." || segment.includes(":"))) throw invalid();
    return relative.join("/");
  }
  const relative = path.posix.relative(root, file);
  if (!relative || relative === ".." || relative.startsWith("../") || relative.includes("\\")) throw invalid();
  return relative;
}

export function renderInstall(template, version) {
  return template.replaceAll("{{VERSION}}", () => version);
}

function updateManifest(text, version) {
  let depth = 0;
  let updated;
  for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}\[\]]/g)) {
    const value = token[0];
    if (value === "{" || value === "[") depth++;
    else if (value === "}" || value === "]") depth--;
    else if (depth === 1 && JSON.parse(value) === "version") {
      const afterKey = token.index + value.length;
      const field = /^(\s*:\s*)"(?:[^"\\]|\\.)*"/.exec(text.slice(afterKey));
      if (field) updated = text.slice(0, afterKey) + field[1] + JSON.stringify(version) +
        text.slice(afterKey + field[0].length);
    }
  }
  if (updated === undefined) throw new ReleaseError("Champ version introuvable dans plugin.json.");
  return updated;
}

async function run(command, args, label, options = {}) {
  try {
    const { stdout } = await execute(command, args, { windowsHide: true, ...options });
    return stdout;
  } catch (error) {
    const detail = error.code === "ENOENT" ? "commande introuvable" :
      typeof error.code === "number" ? "code " + error.code :
        error.signal ? "interrompu (" + error.signal + ")" : "échec d’exécution";
    throw new ReleaseError(label + " : " + detail + ".");
  }
}

const git = (cwd, args, label) => run("git", args, label, {
  cwd, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
});

function npmCommand(script) {
  const npmCli = process.env.npm_execpath;
  if (npmCli) return [process.execPath, [npmCli, script]];
  if (windows) {
    return [process.execPath, [path.join(path.dirname(process.execPath), "node_modules/npm/bin/npm-cli.js"), script]];
  }
  return ["npm", [script]];
}

async function redactTestOutput(lines) {
  const { loadConfig } = await import("../src/config.ts");
  const { readState } = await import("../src/dashboard-launch.ts");
  const secrets = Object.entries(process.env)
    .filter(([name, value]) => value && /token|secret|password|api.?key|credential/i.test(name))
    .map(([, value]) => value);
  const token = readState(loadConfig())?.token;
  if (token) secrets.push(token);
  secrets.sort((a, b) => b.length - a.length);
  return lines.map((line) => {
    let clean = line.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
      .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1[masqué]@")
      .replace(/(\b(?:Bearer|Basic)\s+)[^\s"',]+/gi, "$1[masqué]")
      .replace(/((?:token|secret|password|api[_-]?key|authorization|credential)["']?\s*[:=]\s*["']?)[^"'\s,}]+/gi, "$1[masqué]");
    for (const secret of secrets) {
      clean = clean.replaceAll(secret, "[masqué]");
    }
    return clean;
  }).join("\n");
}

async function runTests(cwd) {
  const [command, args] = npmCommand("test");
  const child = spawn(command, args, { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const lines = [];
  for (const stream of [child.stdout, child.stderr]) {
    createInterface({ input: stream }).on("line", (line) => {
      lines.push(line);
      if (lines.length > 30) lines.shift();
    });
  }
  const result = await new Promise((resolve) => {
    child.once("error", () => resolve("impossible de démarrer npm"));
    child.once("close", (code) => resolve(code === 0 ? null : "code " + (code ?? "inconnu")));
  });
  if (result) {
    let output = "";
    try { output = await redactTestOutput(lines); } catch { /* Ne jamais afficher la sortie brute. */ }
    if (output) console.error(output);
    throw new ReleaseError("npm test : " + result + ".");
  }
}

function powershell(script, vars, label) {
  return run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "$ErrorActionPreference='Stop'; " + script],
    label, { env: { ...process.env, ...vars } });
}

function archiveEntries(root, dir = root) {
  const entries = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    const name = zipEntryName(root, file);
    if (entry.isDirectory()) entries.push({ file, name: name + "/" }, ...archiveEntries(root, file));
    else if (entry.isFile()) entries.push({ file, name });
    else throw new ReleaseError("Le contenu du ZIP doit être composé de fichiers et dossiers ordinaires.");
  }
  return entries;
}

async function createZip(root, temp, zip, version) {
  const payload = path.join(temp, "contenu");
  const tar = path.join(temp, "plugin.tar");
  fs.mkdirSync(payload);
  await git(root, ["archive", "--format=tar", "--prefix=codex-orch/", "--output=" + tar, "HEAD:" + plugin], "git archive");
  // Chemins relatifs : GNU tar (celui de Git pour Windows) lit « C:\… » comme une archive distante « hôte:fichier ».
  await run("tar", ["-xf", path.basename(tar), "-C", path.basename(payload)], "Extraction de git archive", { cwd: temp });
  const install = fs.readFileSync(path.join(root, "release", installFile), "utf8");
  fs.writeFileSync(path.join(payload, installFile), renderInstall(install, version));
  const entries = archiveEntries(payload);
  if (windows) {
    const list = path.join(temp, "entries.json");
    fs.writeFileSync(list, JSON.stringify(entries));
    await powershell([
      "Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem",
      "$entries = Get-Content -LiteralPath $env:CO_ZIP_ENTRIES -Raw -Encoding UTF8 | ConvertFrom-Json",
      "$archive = [IO.Compression.ZipFile]::Open($env:CO_ZIP, [IO.Compression.ZipArchiveMode]::Create)",
      "try { foreach ($entry in $entries) { if ($entry.name.EndsWith('/')) { [void]$archive.CreateEntry($entry.name) }",
      "else { [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, $entry.file, $entry.name) } } }",
      "finally { $archive.Dispose() }",
    ].join("\n"), { CO_ZIP: zip, CO_ZIP_ENTRIES: list }, "Création ZIP avec ZipFile");
  } else {
    await run("zip", ["-q", "-r", zip, "codex-orch", installFile], "Création ZIP avec la commande zip", { cwd: payload });
  }
}

async function validateMcp(entry, home) {
  const child = spawn(process.execPath, [entry], {
    env: { ...process.env, CODEX_ORCH_HOME: home, CODEX_ORCH_QUOTA_ADAPT: "0" },
    stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
  });
  const exited = new Promise((resolve) => child.once("close", resolve));
  const lines = createInterface({ input: child.stdout });
  let timer;
  try {
    await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new ReleaseError("Démarrage MCP : aucune réponse initialize en 15 s.")), 15_000);
      const fail = () => reject(new ReleaseError("Démarrage MCP : le serveur s’est arrêté avant de répondre à initialize."));
      child.once("error", fail);
      child.once("close", fail);
      child.stdin.on("error", fail);
      lines.on("line", (line) => {
        let message;
        try { message = JSON.parse(line); } catch { return; }
        if (message?.jsonrpc === "2.0" && message.id === 1) {
          if (message.result?.serverInfo) resolve();
          else reject(new ReleaseError("Réponse MCP initialize sans serverInfo."));
        }
      });
      child.stdin.write(JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "codex-orch-release", version: "1.0.0" } },
      }) + "\n");
    });
  } finally {
    clearTimeout(timer);
    lines.close();
    child.kill();
    await exited;
  }
}

async function validateZip(zip, temp, claude) {
  const extracted = path.join(temp, "validation");
  fs.mkdirSync(extracted);
  if (windows) {
    await powershell(
      "Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::ExtractToDirectory($env:CO_ZIP, $env:CO_DEST)",
      { CO_ZIP: zip, CO_DEST: extracted }, "Extraction du ZIP de validation");
  } else {
    await run("unzip", ["-q", zip, "-d", extracted], "Extraction du ZIP de validation avec unzip");
  }
  const root = path.join(extracted, "codex-orch");
  await claude(["plugin", "validate", root], "claude plugin validate");
  await validateMcp(path.join(root, "server", "dist", "index.js"), path.join(temp, "mcp-home"));
}

async function recycleOldZips(out, newZip) {
  const old = fs.readdirSync(out, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /^codex-orch-.*\.zip$/.test(entry.name) && entry.name !== path.basename(newZip));
  if (!windows) {
    console.log("Les anciens zips sont conservés sur cette plateforme.");
    return;
  }
  for (const entry of old) {
    await powershell(
      "Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($env:CO_OLD_ZIP, 'OnlyErrorDialogs', 'SendToRecycleBin', 'ThrowException')",
      { CO_OLD_ZIP: path.join(out, entry.name) }, "Envoi d’un ancien zip à la Corbeille");
  }
}

async function waitForService(cfg, readState, healthy, seconds) {
  const deadline = Date.now() + seconds * 1000;
  do {
    const info = readState(cfg);
    if (info && await healthy(info)) return info;
    await delay(Math.min(250, Math.max(0, deadline - Date.now())));
  } while (Date.now() < deadline);
}

async function updateService(source, version) {
  const { syncRuntime, TASK_NAME, SHORTCUT_NAME } = await import("../src/runtime.ts");
  const { loadConfig } = await import("../src/config.ts");
  const { readState, healthy } = await import("../src/dashboard-launch.ts");
  const cfg = loadConfig();
  await syncRuntime(cfg, { sourceFile: source });
  let info = await waitForService(cfg, readState, healthy, 10);
  if (!info && windows) {
    const shortcut = process.env.APPDATA && path.join(process.env.APPDATA,
      "Microsoft", "Windows", "Start Menu", "Programs", "Startup", SHORTCUT_NAME);
    if (shortcut && fs.existsSync(shortcut)) {
      await powershell("Invoke-Item -LiteralPath $env:CO_SHORTCUT", { CO_SHORTCUT: shortcut }, "Relance par le raccourci Démarrage");
    } else {
      await run("schtasks.exe", ["/run", "/tn", TASK_NAME], "Relance de la tâche planifiée");
    }
    info = await waitForService(cfg, readState, healthy, 10);
  }
  if (!info) throw new ReleaseError("Le service du tableau de bord ne répond pas.");
  let health;
  try {
    const response = await fetch("http://127.0.0.1:" + info.port + "/api/health", {
      headers: { "x-codex-orch-token": info.token },
      signal: AbortSignal.timeout(1500), redirect: "error",
    });
    if (response.ok) health = await response.json();
  } catch { /* Le jeton et la réponse restent privés. */ }
  if (health?.pid !== info.pid || health.version !== version) {
    throw new ReleaseError("/api/health ne confirme pas la version " + version + ".");
  }
}

async function publish(options, cwd) {
  const root = (await git(cwd, ["rev-parse", "--show-toplevel"], "Recherche de la racine Git")).replace(/\r?\n$/, "");
  if ((await git(root, ["branch", "--show-current"], "Lecture de la branche")).trim() !== "main") {
    throw new ReleaseError("La publication exige la branche main.");
  }
  if (await git(root, ["status", "--porcelain", "--untracked-files=all"], "Contrôle de l’état Git")) {
    throw new ReleaseError("Le dépôt Git n’est pas propre.");
  }
  const manifestFile = path.join(root, manifest);
  let original, current;
  try {
    original = fs.readFileSync(manifestFile, "utf8");
    current = JSON.parse(original).version;
  } catch {
    throw new ReleaseError("Impossible de lire un fichier plugin.json valide.");
  }
  const { version, push } = options;
  if (!isNewer(version, current)) throw new ReleaseError("La version doit être strictement supérieure à " + current + ".");
  const out = options.out ? path.resolve(cwd, options.out) : path.dirname(root);
  const zip = path.join(out, "codex-orch-" + version + ".zip");

  const steps = [
    "Contrôler la racine Git, la branche main, la propreté du dépôt et la version",
    "Mettre à jour le champ version de plugin.json",
    "Exécuter npm run build puis npm test",
    "Exécuter git add " + plugin + " puis git commit",
    "Créer le zip à partir de git archive et ajouter INSTALLATION.md",
    "Vérifier le zip avec claude plugin validate et le démarrage MCP (initialize)",
    "Traiter les anciens zips",
  ];
  if (push) steps.push(
    "Exécuter " + pushCommand,
    "Actualiser la marketplace et le plugin installé",
    "Synchroniser le runtime et vérifier la version du service via /api/health",
  );
  else steps.push("Afficher la commande pour pousser : " + pushCommand);
  steps.push("Afficher le résumé de publication");
  if (options.dryRun) {
    console.log("Simulation de la publication " + current + " → " + version);
    for (const [i, step] of steps.entries()) console.log((i + 1) + ". " + step);
    console.log("Zip prévu : " + zip);
    return;
  }
  if (fs.existsSync(zip)) throw new ReleaseError("Un zip existe déjà pour cette version dans le dossier de sortie.");

  fs.writeFileSync(manifestFile, updateManifest(original, version));
  const server = path.join(root, plugin, "server");
  const [npm, build] = npmCommand("run");
  console.log(steps[2]);
  await run(npm, [...build, "build"], "npm run build", { cwd: server });
  await runTests(server);
  console.log(steps[3]);
  await git(root, ["add", "--", plugin], "git add");
  await git(root, ["commit", "-m", "codex-orch " + version], "git commit");
  const commit = (await git(root, ["rev-parse", "--short", "HEAD"], "Lecture du commit créé")).trim();

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "codex-orch-release-"));
  let claude;
  try {
    const stagedZip = path.join(temp, "release.zip");
    console.log(steps[4]);
    await createZip(root, temp, stagedZip, version);
    console.log(steps[5]);
    const { findClaudeBin } = await import("../src/sessions.ts");
    const bin = process.env.CLAUDE_BIN || findClaudeBin();
    if (!bin) throw new ReleaseError("Claude Code introuvable. Renseignez CLAUDE_BIN.");
    claude = (args, label) => /\.(?:mjs|cjs|js)$/i.test(bin)
      ? run(process.execPath, [bin, ...args], label, { cwd: root })
      : run(bin, args, label, { cwd: root });
    await validateZip(stagedZip, temp, claude);
    fs.mkdirSync(out, { recursive: true });
    fs.copyFileSync(stagedZip, zip, fs.constants.COPYFILE_EXCL);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  console.log(steps[6]);
  await recycleOldZips(out, zip);
  if (push) {
    const market = JSON.parse(fs.readFileSync(path.join(root, ".claude-plugin/marketplace.json"), "utf8")).name;
    if (typeof market !== "string" || !/^[a-z0-9][a-z0-9_-]*$/i.test(market)) {
      throw new ReleaseError("Nom de marketplace invalide dans marketplace.json.");
    }
    await git(root, ["push", "origin", "main"], pushCommand);
    await claude(["plugin", "marketplace", "update", market], "claude plugin marketplace update");
    await claude(["plugin", "update", "codex-orch@" + market], "claude plugin update");
    const claudeHome = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
    const source = path.join(claudeHome, "plugins", "cache", market, "codex-orch", version, "server", "dist", "index.js");
    if (!fs.existsSync(source)) throw new ReleaseError("Le runtime de la nouvelle version est absent du cache Claude Code.");
    await updateService(source, version);
  } else {
    console.log("Pour pousser le commit : " + pushCommand);
  }
  console.log("Version " + version + " (" + commit + ")");
  console.log("Zip : " + zip + " (" + fs.statSync(zip).size + " octets)");
  console.log(push ? "Service du tableau de bord sain, version " + version + "." : "Service du tableau de bord non vérifié.");
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    await publish(parseArgs(process.argv.slice(2)), process.cwd());
  } catch (error) {
    const message = error instanceof ReleaseError ? error.message :
      "Impossible de poursuivre la publication. Vérifiez les fichiers et les permissions de l’étape en cours.";
    console.error(message);
    process.exitCode = 1;
  }
}
