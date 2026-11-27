// Gestion des git worktrees : création, commit, diff, fusion, nettoyage.
// Codex ne touche jamais à la branche de l'utilisateur ; rien n'est poussé.
import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

export const ORCH_DIR = ".codex-orch";
const IDENT_NAME = "codex-orch";
const IDENT_EMAIL = "codex-orch@localhost";

export class GitError extends Error {}

export function git(cwd: string, args: string[], allowFail = false): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw new GitError(`git introuvable : ${r.error.message}`);
  if (r.status !== 0 && !allowFail) {
    throw new GitError(`git ${args.join(" ")} : ${(r.stderr || r.stdout).trim().split("\n").slice(-4).join(" | ")}`);
  }
  return (r.stdout ?? "").replace(/\s+$/, "");
}

/** Branches locales ou distantes qui contiennent déjà ce commit, hors branches de tâches codex-orch (dont celle-ci) ; `first` en tête. */
export function branchesContaining(root: string, commit: string, first?: string): string[] {
  const refs = git(root, ["for-each-ref", "--contains", commit, "--format=%(refname)", "refs/heads", "refs/remotes"], true)
    .split(/\r?\n/).map((ref) => ref.trim())
    .filter((ref) => ref && !ref.includes("/codex-orch/") && !ref.endsWith("/HEAD"))
    .map((ref) => ref.replace(/^refs\/(heads|remotes)\//, ""));
  return first && refs.includes(first) ? [first, ...refs.filter((ref) => ref !== first)] : refs;
}

/**
 * Le travail base..head est déjà dans `target` (squash, cherry-pick, même après d'autres commits) :
 * le fusionner à blanc ne change pas l'arbre de `target`. Conflit ou git trop ancien : non.
 */
export function alreadyIn(root: string, base: string, head: string, target: string): boolean {
  const r = spawnSync("git", ["merge-tree", "--write-tree", `--merge-base=${base}`, target, head], { cwd: root, encoding: "utf8", windowsHide: true });
  if (r.status !== 0) return false;
  const merged = (r.stdout ?? "").split(/\r?\n/)[0]?.trim();
  return !!merged && merged === git(root, ["rev-parse", `${target}^{tree}`], true);
}

/** Aucun fichier modifié ni non suivi dans le worktree (ou worktree absent). */
export function worktreeClean(wt: string): boolean {
  if (!fs.existsSync(wt)) return true;
  return gitOk(wt, ["diff", "--quiet", "HEAD"]) && git(wt, ["status", "--porcelain"], true) === "";
}

function gitOk(cwd: string, args: string[]): boolean {
  return spawnSync("git", args, { cwd, windowsHide: true, stdio: "ignore" }).status === 0;
}

export function repoRoot(workdir: string): string {
  if (!fs.existsSync(workdir)) throw new GitError(`Répertoire introuvable : ${workdir}`);
  const top = git(workdir, ["rev-parse", "--show-toplevel"], true);
  if (!top) throw new GitError(`${workdir} n'est pas un dépôt git.`);
  return path.resolve(top);
}

/** Ajoute `.codex-orch/` à info/exclude (partagé par tous les worktrees). */
export function ensureExcluded(root: string): void {
  let common = git(root, ["rev-parse", "--git-common-dir"]);
  if (!path.isAbsolute(common)) common = path.join(root, common);
  const f = path.join(common, "info", "exclude");
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const cur = fs.existsSync(f) ? fs.readFileSync(f, "utf8") : "";
  if (!cur.split(/\r?\n/).includes(`/${ORCH_DIR}/`)) {
    fs.appendFileSync(f, `${cur && !cur.endsWith("\n") ? "\n" : ""}# codex-orch (specs, worktrees)\n/${ORCH_DIR}/\n`);
  }
}

export function worktreesDir(root: string): string {
  return path.join(root, ORCH_DIR, "worktrees");
}

export interface WorktreeInfo {
  path: string;
  branch: string;
  baseCommit: string;
  baseBranch: string;
  /** Fichiers suivis modifiés mais non commités chez l'utilisateur (absents du worktree). */
  dirtyWarning?: string;
}

export function createWorktree(root: string, jobId: string): WorktreeInfo {
  if (!gitOk(root, ["rev-parse", "--verify", "HEAD"])) {
    throw new GitError("Le dépôt n'a encore aucun commit : faites un premier commit avant de déléguer.");
  }
  ensureExcluded(root);
  const baseCommit = git(root, ["rev-parse", "HEAD"]);
  const baseBranch = git(root, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const branch = `codex-orch/${jobId}`;
  const wt = path.join(worktreesDir(root), jobId);
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git(root, ["worktree", "add", "-b", branch, wt, baseCommit]);
  const dirty = git(root, ["status", "--porcelain", "--untracked-files=no"]);
  return {
    path: wt,
    branch,
    baseCommit,
    baseBranch,
    dirtyWarning: dirty
      ? `Attention : ${dirty.split("\n").length} fichier(s) suivi(s) non commités chez vous ne sont pas dans le worktree.`
      : undefined,
  };
}

function identityArgs(cwd: string): string[] {
  const has = git(cwd, ["config", "user.email"], true) && git(cwd, ["config", "user.name"], true);
  return has ? [] : ["-c", `user.name=${IDENT_NAME}`, "-c", `user.email=${IDENT_EMAIL}`];
}

/** Commite tout le travail du worktree (hors .codex-orch/). Renvoie le sha ou null si rien à commiter. */
export function commitAll(wt: string, message: string): string | null {
  // .codex-orch/ est déjà ignoré via info/exclude ; on le retire de l'index par sécurité.
  git(wt, ["add", "-A"]);
  git(wt, ["rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", ORCH_DIR]);
  if (gitOk(wt, ["diff", "--cached", "--quiet"])) return null;
  git(wt, [...identityArgs(wt), "commit", "-q", "--no-verify", "-m", message]);
  return git(wt, ["rev-parse", "HEAD"]);
}

interface BranchFallback {
  repoRoot: string;
  branch: string;
}

export function isWorktree(root: string, wt: string): boolean {
  if (!fs.existsSync(wt)) return false;
  const normalize = (p: string) => process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p);
  try {
    if (normalize(git(wt, ["rev-parse", "--show-toplevel"])) !== normalize(wt)) return false;
    return git(root, ["worktree", "list", "--porcelain"]).split("\n")
      .some((line) => line.startsWith("worktree ") && normalize(line.slice(9)) === normalize(wt));
  } catch {
    return false;
  }
}

function diffSource(wt: string, fallback?: BranchFallback): { cwd: string; head: string } {
  return fallback && !isWorktree(fallback.repoRoot, wt)
    ? { cwd: fallback.repoRoot, head: fallback.branch }
    : { cwd: wt, head: "HEAD" };
}

export function diffStat(wt: string, base: string, fallback?: BranchFallback): string {
  const { cwd, head } = diffSource(wt, fallback);
  return git(cwd, ["diff", "--stat=100", `${base}..${head}`]);
}

/**
 * Ce qu'une tâche a modifié depuis son commit de base, pour l'affichage : diff --stat (hors .codex-orch)
 * et nouveaux fichiers non suivis. Worktree présent : inclut le travail pas encore commité (run en cours).
 * Worktree disparu : lit la branche, qui garde le travail commité (arrêt sur quota, par exemple).
 */
export function jobChanges(j: BranchFallback & { worktree: string; baseCommit: string }): { stat: string; untracked: string[] } {
  const statArgs = ["diff", "--stat=100", "--stat-graph-width=24"];
  const scope = ["--", ".", `:(exclude)${ORCH_DIR}`];
  try {
    if (!isWorktree(j.repoRoot, j.worktree)) {
      return { stat: git(j.repoRoot, [...statArgs, j.baseCommit, j.branch, ...scope], true), untracked: [] };
    }
    const stat = git(j.worktree, [...statArgs, j.baseCommit, ...scope], true);
    const others = git(j.worktree, ["ls-files", "--others", "--exclude-standard"], true);
    const untracked = others ? others.split("\n").filter((f) => f && !f.startsWith(`${ORCH_DIR}/`)) : [];
    return { stat, untracked: untracked.slice(0, 50) };
  } catch {
    return { stat: "", untracked: [] };
  }
}

export function diffFiles(wt: string, base: string, files: string[], fallback?: BranchFallback): string {
  const { cwd, head } = diffSource(wt, fallback);
  return git(cwd, ["diff", `${base}..${head}`, "--", ...(files.length ? files : ["."])]);
}

export interface PartialWork {
  commit: string;
  files: number;
  insertions: number;
  deletions: number;
}

export function partialWork(root: string, base: string, head: string): PartialWork {
  const stat = git(root, ["diff", "--shortstat", `${base}..${head}`]);
  return {
    commit: head,
    files: Number(/(\d+) files? changed/.exec(stat)?.[1] ?? 0),
    insertions: Number(/(\d+) insertions?\(\+\)/.exec(stat)?.[1] ?? 0),
    deletions: Number(/(\d+) deletions?\(-\)/.exec(stat)?.[1] ?? 0),
  };
}

/** Restaure le worktree sur sa branche existante, sans créer de nouvelle branche. */
export function restoreWorktree(root: string, wt: string, branch: string): void {
  if (isWorktree(root, wt)) return;
  const real = (p: string) => { try { return fs.realpathSync.native(p).toLowerCase(); } catch { return path.resolve(p).toLowerCase(); } };
  if (real(path.dirname(wt)) !== real(worktreesDir(root))) throw new GitError("Chemin de worktree hors du dépôt du job.");
  // Un dossier vide laissé par une suppression interrompue est sans risque à retirer.
  if (fs.existsSync(wt) && fs.statSync(wt).isDirectory() && fs.readdirSync(wt).length === 0) fs.rmdirSync(wt);
  if (fs.existsSync(wt)) throw new GitError(`Le chemin du worktree existe mais n'est plus enregistré : ${wt}. Préservez son contenu avant de le déplacer.`);
  git(root, ["rev-parse", "--verify", `refs/heads/${branch}`]);
  git(root, ["worktree", "prune"]);
  git(root, ["worktree", "add", wt, branch]);
}

export interface MergeResult {
  ok: boolean;
  message: string;
  commit?: string;
}

export function merge(
  root: string,
  opts: { branch: string; baseBranch: string; mode: "squash" | "no-ff"; message: string },
): MergeResult {
  const current = git(root, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (current !== opts.baseBranch) {
    return { ok: false, message: `La branche courante est '${current}', le job part de '${opts.baseBranch}'. Revenez sur '${opts.baseBranch}' avant de fusionner.` };
  }
  const dirty = git(root, ["status", "--porcelain", "--untracked-files=no"]);
  if (dirty) {
    return { ok: false, message: `Modifications non commitées dans le dépôt principal :\n${dirty.split("\n").slice(0, 10).join("\n")}\nCommitez-les ou mettez-les de côté avant de fusionner.` };
  }
  if (gitOk(root, ["merge-base", "--is-ancestor", opts.branch, "HEAD"])) {
    return { ok: false, message: "Rien à fusionner : la branche du job n'apporte aucun commit." };
  }
  if (opts.mode === "squash") {
    const r = spawnSync("git", ["merge", "--squash", opts.branch], { cwd: root, encoding: "utf8", windowsHide: true });
    if (r.status !== 0) {
      git(root, ["reset", "--merge"], true);
      return { ok: false, message: `Conflit de fusion, rien n'a été modifié :\n${(r.stdout + r.stderr).trim().split("\n").slice(-8).join("\n")}` };
    }
    git(root, [...identityArgs(root), "commit", "-q", "-m", opts.message]);
  } else {
    const r = spawnSync("git", [...identityArgs(root), "merge", "--no-ff", "-m", opts.message, opts.branch], {
      cwd: root,
      encoding: "utf8",
      windowsHide: true,
    });
    if (r.status !== 0) {
      git(root, ["merge", "--abort"], true);
      return { ok: false, message: `Conflit de fusion, rien n'a été modifié :\n${(r.stdout + r.stderr).trim().split("\n").slice(-8).join("\n")}` };
    }
  }
  return { ok: true, message: "Fusion locale effectuée (aucun push).", commit: git(root, ["rev-parse", "--short", "HEAD"]) };
}

export function removeWorktree(root: string, wt: string, branch: string): void {
  try {
    if (fs.existsSync(wt)) {
      git(root, ["worktree", "remove", "--force", wt], true);
      if (fs.existsSync(wt)) fs.rmSync(wt, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  } finally {
    try {
      git(root, ["worktree", "prune"], true);
    } finally {
      git(root, ["branch", "-D", branch], true);
    }
  }
}

const execFileAsync = promisify(execFile);

export async function removeWorktreeAsync(root: string, wt: string, branch: string): Promise<void> {
  const runGit = async (args: string[]): Promise<void> => {
    try {
      await execFileAsync("git", args, { cwd: root, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
    } catch (e) {
      const error = e as { code?: string | number; signal?: NodeJS.Signals };
      // Un code de retour ou un signal est toléré, comme pour git(..., true).
      if (typeof error.code !== "number" && !error.signal) throw error;
    }
  };
  try {
    if (fs.existsSync(wt)) {
      await runGit(["worktree", "remove", "--force", wt]);
      if (fs.existsSync(wt)) {
        await fs.promises.rm(wt, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      }
    }
  } finally {
    try {
      await runGit(["worktree", "prune"]);
    } finally {
      await runGit(["branch", "-D", branch]);
    }
  }
}
