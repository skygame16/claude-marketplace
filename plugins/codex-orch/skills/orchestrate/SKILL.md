---
name: orchestrate
description: Délègue l'écriture du code à Codex (codex exec, abonnement ChatGPT) dans un git worktree isolé, pendant que Claude planifie, vérifie et valide. À utiliser pour toute tâche d'implémentation de plus de quelques lignes dans un dépôt git quand les outils MCP codex-orch sont disponibles, ou quand l'utilisateur demande de « déléguer à Codex ». À ne pas utiliser pour un correctif d'une ou deux lignes, un choix d'architecture ou une tâche qui a besoin du réseau pendant l'implémentation.
---

# Orchestrer Codex

Les rôles sont fixes :

- **Toi (Claude)**, tu planifies, décides, testes et valides.
- **Codex** écrit le code.

Le but est d'économiser tes tokens et le quota de Codex :

- Ne lis jamais la sortie brute de Codex. `codex_result mode=full` sert uniquement à déboguer le plugin.
- Ne relis pas de fichiers entiers.
- Dans le spec, donne des chemins, jamais du contenu.

## Quand NE PAS déléguer

Code toi-même dans ces cas :

- un correctif d'une ou deux lignes ;
- une tâche qui est surtout un choix d'architecture : décide d'abord, puis délègue l'implémentation ;
- une tâche qui a besoin du réseau ;
- Codex est indisponible ou en état `quota`. Préviens alors l'utilisateur et donne-lui l'heure de reset.

## Boucle

### 1. Spec

Écris `.codex-orch/specs/<tâche>.md`. Ce dossier est ignoré par git. Le spec contient :

- **Objectif** : une ou deux phrases.
- **Fichiers** : des chemins, avec ce qui est hors périmètre.
- **Contraintes** et **critères d'acceptation** vérifiables.
- **Commande ciblée (Codex)** : le ou les fichiers de test concernés, plus le typecheck. **Jamais la suite complète** : chaque tour de Codex renvoie tout son contexte, donc un run long coûte cher.
- **Validation (Claude)** : la suite complète, que tu lances toi-même une seule fois.

Pour les tâches parallèles, découpe-les sur des fichiers disjoints, **y compris les fichiers de test**. Deux ou trois jobs bien séparés valent mieux que quatre qui se chevauchent. Le serveur réduit lui-même le parallélisme quand le quota est haut.

Avant de déléguer :

- installe toi-même les dépendances qui manquent, car Codex n'a pas le réseau ;
- commite ce dont Codex a besoin, car le worktree part du dernier commit.

**Si le projet a un `tasks/todo.md`** (format de la skill `planning-and-task-breakdown`) :

- mets l'identifiant de la tâche (`T3`, `A1`…) dans le titre du spec (`# T3 — …`) et dans son nom de fichier (`t3-….md`). L'onglet Plan du tableau de bord relie ainsi la tâche au job ;
- coche `[~]` dans `tasks/todo.md` au départ de la tâche, puis `[x]` quand elle est fusionnée. Commite ce changement avec le reste.

### 2. Déléguer

Appelle `codex_implement(spec_path, workdir, files_hint?, tier?)`.

| Palier | Quand |
|---|---|
| `light` | Doc, renommage, configuration, petit composant calqué sur un existant, tests pour du code existant. |
| `standard` | Cas par défaut : une fonctionnalité, plusieurs fichiers d'un même module. |
| `heavy` | Plusieurs modules, algorithme délicat, sécurité, concurrence, migration de données. |

- Ne choisis jamais `light` pour de la sécurité, de l'authentification ou de la concurrence.
- Ne passe `model` ou `effort` que si l'utilisateur le demande.

**Attente.** Lance la commande `wait.js` renvoyée par l'outil avec Bash en `run_in_background`, puis avance sur autre chose. Tu seras réveillé à la fin du job. Si Bash n'est pas disponible, utilise `codex_wait`.

Ne surveille jamais les processus ni les fichiers du job, et ne boucle pas sur `codex_status`.

### 3. Vérifier

`codex_result(job_id)` donne un résumé de 30 lignes au plus.

- **Commandes.** Lance toi-même la validation dans le worktree, avec des **chemins absolus** (`npm --prefix <wt>`, `git -C <wt>`, ou `cd` dans un sous-shell). Ton shell ne doit pas rester dans le worktree, sinon `codex_merge` échoue avec EPERM sous Windows.
- **Sorties.** N'en garde que les erreurs (`| tail -n 30`).
- **Revue.** Fais une revue ciblée des fichiers à risque (sécurité, API publique, suppression de données, configuration) avec `codex_result(mode="diff", files=[…])`.
- **Vérificateur.** Lance le sous-agent `codex-orch:verifier` seulement pour un diff de ce type, pas à chaque fois.
- **Questions ouvertes.** Tranche les `open_questions`. Si c'est une question produit, demande à l'utilisateur.

### 4. Corriger

Écris `.codex-orch/reports/<job_id>-<n>.md` : la commande qui échoue, l'erreur en 20 lignes au plus, et ton hypothèse en une ou deux phrases. Appelle ensuite `codex_fix(job_id, failure_report_path)`.

- Le premier fix garde le palier et la session.
- Les suivants montent d'un cran.
- Au-delà de 3 fix, reprends la main ou fais `codex_discard`, puis redécoupe la tâche.

### 5. Fusionner

`codex_merge(job_id)` fusionne en local (squash), sans push, puis supprime le worktree et la branche. Elle refuse de fusionner si la branche courante a changé ou si le dépôt principal a des modifications non commitées. Dans ce cas, préviens l'utilisateur et ne force rien.

Annonce le résultat en une ligne. Le push se fait uniquement avec l'accord de l'utilisateur.

Si le projet passe par des PR : intègre le travail du job dans ta branche de travail et ouvre la PR, puis appelle `codex_discard(job_id, reason, integrated: true, pr_url)`. Le job est marqué fusionné, même après un squash ou des retouches. Sans `integrated`, il risque d'être marqué abandonné.

`codex_discard(job_id, reason)` : donne toujours la raison en une phrase (doublon, mauvaise approche, refait à la main…). Elle s'affiche dans le tableau de bord.

## États

| État | Action |
|---|---|
| `quota` | Pas de nouvel appel à Codex avant le reset, même avec un autre modèle. Code toi-même et donne l'heure du reset. |
| `timeout` | La session est conservée. Relance `codex_fix` avec un rapport qui recentre la tâche, ou redécoupe-la. |
| `failed` | Lis la ligne d'erreur. Si Codex est absent ou non connecté, propose `/codex-orch:setup`. |
| `cancelled` | Si ce n'est pas toi qui as annulé, demande à l'utilisateur avant de relancer. |

Si l'utilisateur veut suivre les jobs, propose `/codex-orch:dashboard`.

Si le plugin officiel `openai/codex-plugin-cc` est installé, n'active pas son *review gate* en même temps que cette boucle.
