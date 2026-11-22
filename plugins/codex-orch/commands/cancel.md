---
description: Arrête un job codex-orch en cours
argument-hint: <job_id>
allowed-tools: mcp__plugin_codex-orch_codex-orch__codex_cancel
---

Appelle `codex_cancel` avec `job_id` = `$ARGUMENTS` et affiche la réponse. Le worktree est conservé : propose `codex_fix` pour reprendre ou `codex_discard` pour abandonner.
