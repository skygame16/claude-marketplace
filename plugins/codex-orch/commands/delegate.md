---
description: Délègue une tâche d'implémentation à Codex dans un worktree isolé (boucle complète)
argument-hint: <description de la tâche>
---

Utilise la skill `orchestrate` (codex-orch) pour réaliser cette tâche en déléguant l'écriture du code à Codex :

$ARGUMENTS

Suis la boucle de la skill :

1. Écris le spec dans `.codex-orch/specs/`.
2. Prépare les dépendances si besoin.
3. Appelle `codex_implement`.
4. Vérifie toi-même dans le worktree.
5. Corrige avec `codex_fix` (3 itérations au maximum).
6. Fusionne avec `codex_merge`.

Ne fusionne que si tous les critères d'acceptation sont vérifiés. Termine par un résumé d'une ligne.
