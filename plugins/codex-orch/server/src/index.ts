// Serveur MCP codex-orch (stdio).
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { loadConfig, ALLOWED_EFFORTS, type Config } from "./config.ts";
import { reconcile } from "./jobs.ts";
import { syncRuntime } from "./runtime.ts";
import * as t from "./tools.ts";

type Text = { content: { type: "text"; text: string }[]; isError?: boolean };

function wrap<A>(fn: (a: A) => string | Promise<string>): (a: A) => Promise<Text> {
  return async (a: A) => {
    try {
      return { content: [{ type: "text", text: await fn(a) }] };
    } catch (e) {
      return { content: [{ type: "text", text: `Erreur : ${(e as Error).message}` }], isError: true };
    }
  };
}

export function buildServer(cfg: Config): McpServer {
  const s = new McpServer({ name: "codex-orch", version: "0.3.0" });
  const jobId = z.string().describe("Identifiant renvoyé par codex_implement");

  s.registerTool(
    "codex_check",
    {
      description:
        "Vérifie codex : version, login ChatGPT, modèle par défaut, règles execpolicy, clés API dans l'environnement. probe=true fait un appel minimal (consomme un peu de quota) pour vérifier que le modèle est accepté.",
      inputSchema: { probe: z.boolean().optional() },
    },
    wrap((a) => t.toolCheck(cfg, a)),
  );

  s.registerTool(
    "codex_install_rules",
    {
      description:
        "Installe ~/.codex/rules/codex-orch.rules (interdit rm -rf, git push, reset --hard, checkout/switch, worktree remove). Ces règles s'appliquent aussi à l'usage normal de Codex : n'appeler qu'après l'accord explicite de l'utilisateur.",
      inputSchema: { user_confirmed: z.boolean() },
    },
    wrap((a) => t.toolInstallRules(cfg, a)),
  );

  s.registerTool(
    "codex_install_statusline",
    {
      description:
        "Installe (ou retire avec remove=true) la status line codex-orch dans ~/.claude/settings.json : elle transmet au tableau de bord les quotas Claude (5 h et 7 jours) et le modèle de chaque session, et conserve l'éventuelle status line existante. Modifie les réglages de l'utilisateur : n'appeler qu'après son accord explicite.",
      inputSchema: { user_confirmed: z.boolean(), remove: z.boolean().optional() },
    },
    wrap((a) => t.toolInstallStatusline(cfg, a)),
  );

  s.registerTool(
    "codex_implement",
    {
      description:
        "Crée un git worktree isolé (branche codex-orch/<job_id>) et y lance Codex en arrière-plan sur un fichier de spec. Renvoie immédiatement un job_id. Ne recopiez pas de contexte : Codex lit lui-même les fichiers.",
      inputSchema: {
        spec_path: z.string().describe("Chemin du fichier de spec (absolu ou relatif à workdir)"),
        workdir: z.string().describe("Répertoire du dépôt git"),
        files_hint: z.array(z.string()).optional().describe("Fichiers à regarder en priorité"),
        tier: z.enum(["light", "standard", "heavy"]).optional().describe("light : tâche locale et mécanique (1–2 fichiers, motif existant, tests fournis) ; standard : défaut ; heavy : plusieurs modules ou algorithme délicat"),
        model: z.string().optional(),
        effort: z.enum(ALLOWED_EFFORTS).optional().describe("'ultra' est interdit"),
        timeout: z.number().int().positive().optional().describe("Minutes"),
      },
    },
    wrap((a) => t.toolImplement(cfg, a)),
  );

  s.registerTool(
    "codex_status",
    {
      description: "État d'un job en une ligne (queued, running, done, failed, timeout, quota, cancelled) avec le dernier événement. Sans job_id : liste les jobs non clos.",
      inputSchema: { job_id: z.string().optional() },
    },
    wrap((a) => t.toolStatus(cfg, a)),
  );

  s.registerTool(
    "codex_result",
    {
      description:
        "Résultat d'un job. mode=summary (défaut, ≤30 lignes : JSON structuré, git diff --stat, tokens Codex) ; mode=diff avec files=[…] pour un diff ciblé ; mode=full : événements bruts, débogage uniquement (coûteux).",
      inputSchema: {
        job_id: jobId,
        mode: z.enum(["summary", "diff", "full"]).optional(),
        files: z.array(z.string()).optional().describe("Chemins relatifs au dépôt (mode diff)"),
      },
    },
    wrap((a) => t.toolResult(cfg, a)),
  );

  s.registerTool(
    "codex_fix",
    {
      description:
        "Relance Codex avec un rapport de correction et remontée d'un palier (limite CODEX_ORCH_MAX_FIX), ou reprend sans rapport après quota, timeout ou annulation, après le reset connu, en conservant modèle, palier et compteur, et restaure le worktree si nécessaire.",
      inputSchema: {
        job_id: jobId,
        failure_report_path: z.string().optional().describe("Rapport obligatoire sauf pour reprendre un job quota, timeout ou cancelled"),
        tier: z.enum(["light", "standard", "heavy"]).optional().describe("Palier imposé pour cette correction ; sinon remontée automatique d'un palier"),
      },
    },
    wrap((a) => t.toolFix(cfg, a)),
  );

  s.registerTool("codex_cancel", { description: "Arrête un job en cours.", inputSchema: { job_id: jobId } }, wrap((a) => t.toolCancel(cfg, a)));

  s.registerTool(
    "codex_merge",
    {
      description: "Fusionne localement la branche du job dans la branche de départ (squash ou --no-ff selon CODEX_ORCH_MERGE_MODE), puis supprime worktree et branche. Jamais de push. À appeler seulement après validation.",
      inputSchema: { job_id: jobId },
    },
    wrap((a) => t.toolMerge(cfg, a)),
  );

  s.registerTool(
    "codex_discard",
    {
      description: "Clôt un job sans codex_merge : arrête Codex si besoin, supprime le worktree et la branche. integrated=true : travail livré par PR (squash, retouches) → marqué fusionné, avec la raison et pr_url. Sinon fusionné seulement si git retrouve le commit ou son contenu dans une branche, abandonné autrement.",
      inputSchema: {
        job_id: jobId,
        reason: z.string().max(300).optional().describe("Raison de la clôture, en une phrase : affichée dans le tableau de bord"),
        integrated: z.boolean().optional().describe("true si le travail du job a été intégré par une PR : force l'état fusionné"),
        pr_url: z.string().max(500).optional().describe("Lien http(s) de la PR (avec integrated=true)"),
      },
    },
    wrap((a) => t.toolDiscard(cfg, a)),
  );

  s.registerTool(
    "codex_wait",
    {
      description:
        "Attend la fin d'un job (ou du premier d'une liste ; all=true : de tous) en lisant son état, puis renvoie une ligne d'état par job. Sans job_ids : tous les jobs actifs. timeout_sec par défaut 540, max 1800. À utiliser au lieu de boucles codex_status ou de surveiller les processus.",
      inputSchema: {
        job_ids: z.array(z.string()).optional(),
        timeout_sec: z.number().int().positive().optional(),
        all: z.boolean().optional(),
      },
    },
    wrap((a) => t.toolWait(cfg, a)),
  );

  s.registerTool(
    "codex_dashboard",
    {
      description:
        "Ouvre (ou réutilise) le tableau de bord web local des jobs : états, activité en direct, fichiers modifiés, tokens Codex, bouton Annuler. Ne consomme aucun token pendant que l'utilisateur le regarde. open=false : renvoie seulement l'URL.",
      inputSchema: { open: z.boolean().optional() },
    },
    wrap((a) => t.toolDashboard(cfg, a)),
  );
  s.registerTool(
    "codex_dashboard_service",
    {
      description: "Installe, retire ou inspecte le service Windows du tableau de bord. install/uninstall exigent l'accord explicite de l'utilisateur (user_confirmed=true). Les hôtes distants exigent Cloudflare Access.",
      inputSchema: {
        action: z.enum(["install", "uninstall", "status"]),
        user_confirmed: z.boolean().optional(),
        port: z.number().int().min(1).max(65535).optional(),
        hosts: z.array(z.string()).optional(),
        access_team: z.string().optional(),
        access_aud: z.string().optional(),
        access_emails: z.array(z.string()).optional(),
      },
    },
    wrap((a) => t.toolDashboardService(cfg, a)),
  );
  return s;
}

async function main() {
  const cfg = loadConfig();
  try {
    reconcile(cfg);
  } catch (e) {
    process.stderr.write(`[codex-orch] réconciliation : ${(e as Error).message}\n`);
  }
  await syncRuntime(cfg);
  await buildServer(cfg).connect(new StdioServerTransport());
}

main().catch((e) => {
  process.stderr.write(`[codex-orch] ${(e as Error).message}\n`);
  process.exit(1);
});
