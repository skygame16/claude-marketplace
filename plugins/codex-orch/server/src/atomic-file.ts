// Écritures de fichiers d'état partagés entre processus (serveur MCP, worker, tableau de bord,
// status line) : jamais de fichier à moitié écrit, et « le relevé le plus récent gagne ».
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const TRANSIENT = ["EPERM", "EACCES", "EBUSY"];

/** Réessaie une opération de fichier : sous Windows, un rename échoue tant qu'un lecteur a le fichier ouvert. */
export function retryFs<T>(fn: () => T, tries = 40, transientSyntax = false): T {
  for (let i = 0; ; i++) {
    try {
      return fn();
    } catch (e) {
      const transient = TRANSIENT.includes((e as NodeJS.ErrnoException).code ?? "") || (transientSyntax && e instanceof SyntaxError);
      if (!transient || i >= tries) throw e;
      sleepSync(25);
    }
  }
}

export interface AtomicOptions {
  /** Droits du fichier (0o600 pour les fichiers sensibles). */
  mode?: number;
  /** Appelé juste avant de remplacer le fichier ; false abandonne l'écriture. */
  shouldReplace?: () => boolean;
}

/**
 * Écrit `content` dans un fichier temporaire unique puis le renomme sur `file`.
 * Renvoie false si `shouldReplace` a refusé l'écriture.
 */
export function writeFileAtomic(file: string, content: string | Buffer, opts: AtomicOptions = {}): boolean {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { flag: "wx", ...(opts.mode === undefined ? {} : { mode: opts.mode }) });
    if (opts.shouldReplace && !opts.shouldReplace()) return false;
    retryFs(() => fs.renameSync(tmp, file));
    return true;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function writeJsonAtomic(file: string, value: unknown, opts: AtomicOptions & { pretty?: boolean } = {}): boolean {
  return writeFileAtomic(file, JSON.stringify(value, null, opts.pretty ? 2 : undefined) + (opts.pretty ? "\n" : ""), opts);
}

/**
 * Relevé horodaté (`observedAt`) : n'écrase jamais un relevé plus récent déjà présent.
 * Règle commune aux deux sources des quotas Claude (status line et relevé direct).
 */
export function writeNewestSnapshot(file: string, snapshot: { observedAt: string }): boolean {
  const at = Date.parse(snapshot.observedAt);
  return writeJsonAtomic(file, snapshot, {
    shouldReplace: () => {
      try {
        const current = JSON.parse(fs.readFileSync(file, "utf8"));
        if (typeof current?.observedAt === "string" && Date.parse(current.observedAt) > at) return false;
      } catch { /* absent ou illisible : on écrit */ }
      return true;
    },
  });
}
