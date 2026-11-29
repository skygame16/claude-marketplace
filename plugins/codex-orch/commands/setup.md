---
description: Vérifie Codex (installation, login ChatGPT, modèle) et propose d'installer les règles execpolicy
allowed-tools: mcp__plugin_codex-orch_codex-orch__codex_check, mcp__plugin_codex-orch_codex-orch__codex_install_rules, mcp__plugin_codex-orch_codex-orch__codex_install_statusline, mcp__plugin_codex-orch_codex-orch__codex_dashboard_service
---

Configure codex-orch pour cet utilisateur.

1. Appelle `codex_check` avec `probe: true`. Cet appel minimal en lecture seule vérifie que le modèle par défaut est accepté et consomme un tout petit peu de quota.
2. Montre le rapport tel quel, en une seule fois. Pour chaque ligne marquée ✗, donne la commande à lancer :
   - `codex` absent : `npm i -g @openai/codex` ;
   - non connecté ou connecté par clé API : `codex login`, puis « Sign in with ChatGPT » ;
   - modèle indisponible : définir `CODEX_ORCH_MODEL` (le rapport propose une valeur si le repli fonctionne).
3. Si les règles execpolicy sont absentes, **demande l'accord de l'utilisateur** avant de les installer. Explique-lui :
   - qu'elles interdisent `rm -rf`, `git push`, `git reset --hard`, `git checkout`/`git switch` et `git worktree remove`/`prune`/`move` ;
   - qu'elles s'appliquent aussi à son usage normal de Codex ;
   - qu'il suffit de supprimer `~/.codex/rules/codex-orch.rules` pour les retirer.

   Seulement s'il accepte, appelle `codex_install_rules` avec `user_confirmed: true` et montre le résultat. Si les règles sont rejetées par la version installée, le plugin reste utilisable : le dire simplement.
4. **Quotas Claude dans le tableau de bord.** Propose d'installer la status line codex-orch, **avec l'accord de l'utilisateur**. Explique qu'elle modifie `~/.claude/settings.json` (clé `statusLine`), qu'elle affiche les quotas Claude en bas des sessions terminal, et que l'éventuelle status line existante est conservée et affichée avant. S'il accepte, appelle `codex_install_statusline` avec `user_confirmed: true`.
5. **Tableau de bord au démarrage (recommandé).** Appelle `codex_dashboard_service` avec `action: "status"`. S'il n'est pas installé (`taskPresent` et `startupShortcut` à false), propose-le : explique qu'il lance le tableau de bord (http://127.0.0.1:8787, local uniquement) à chaque ouverture de session Windows, via une tâche planifiée ou, sans droits administrateur, un raccourci du dossier Démarrage, qu'il est relancé automatiquement après une mise à jour du plugin, et qu'une seconde tâche (`codex-orch-dashboard-watch`) vérifie toutes les 5 min que le service répond et le relance s'il est arrêté ou figé, y compris sur batterie quand l'enregistrement PowerShell réussit. **Avec son accord**, appelle `action: "install"` et `user_confirmed: true`. Pour le retirer plus tard : `action: "uninstall"`.
6. **Accès à distance (facultatif).** Seulement si l'utilisateur veut consulter le tableau de bord depuis un autre appareil : refais `install` **avec son accord**, en ajoutant le nom d'hôte public, le nom d'équipe Cloudflare, l'AUD tag et son e-mail. Rappelle les étapes Cloudflare (route du tunnel vers `http://127.0.0.1:8787`, application Access avec une politique sur son e-mail) décrites dans le README.
7. Termine par une ligne : prêt ou non, et ce qui reste à faire.

Arguments éventuels : $ARGUMENTS
