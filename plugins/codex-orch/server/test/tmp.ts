import { after } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dirs: string[] = [];

/** Dossier temporaire dans %TEMP%, supprimé à la fin du fichier de test. */
export function tempDir(prefix = "codex-orch-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

// Enregistré à l'import, donc au niveau racine du fichier de test : s'exécute après tous ses tests.
after(() => {
  for (const dir of dirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* fichier encore verrouillé : on ne fait pas échouer la suite */ }
  }
});
