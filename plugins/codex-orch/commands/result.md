---
description: Résultat compact d'un job codex-orch (summary, diff <fichiers> ou full)
argument-hint: <job_id> [summary|diff|full] [fichiers…]
allowed-tools: mcp__plugin_codex-orch_codex-orch__codex_result
---

Arguments : `$ARGUMENTS`. Le premier est le `job_id`, le deuxième éventuel est le mode (`summary` par défaut), et les suivants sont les fichiers pour le mode `diff`.

Appelle `codex_result` avec ces paramètres et affiche la réponse. Si le mode est `full`, préviens d'abord que c'est volumineux et réservé au débogage.
