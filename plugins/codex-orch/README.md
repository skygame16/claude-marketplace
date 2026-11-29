# codex-orch : Claude orchestre, Codex code

`codex-orch` est un plugin Claude Code qui répartit le travail ainsi :

- **Claude** planifie, découpe, vérifie et valide.
- **Codex CLI** écrit le code avec votre abonnement ChatGPT, sans clé API, via `codex exec`. Il travaille toujours dans un **git worktree isolé**.

Claude ne reçoit que des **résumés compacts** : 30 lignes au maximum et environ 1 500 tokens par réponse d'outil. Il lit un `git diff --stat` et les seules erreurs de test. Le but est d'économiser ses tokens.

## Installation (nouvel utilisateur)

Comptez une dizaine de minutes. Ce guide suppose Windows 10 ou 11. Le plugin marche aussi sur d'autres systèmes, mais le démarrage automatique du tableau de bord est réservé à Windows.

### Prérequis

| Outil | Rôle | Vérification |
|---|---|---|
| **Claude Code** (app de bureau ou CLI) | Claude planifie et vérifie le travail | `/help` dans Claude Code |
| **Node.js 22 ou plus** | fait tourner le serveur du plugin et Codex CLI | `node -v` |
| **git** | Codex travaille dans des worktrees git isolés | `git --version` |
| **Un abonnement ChatGPT** (Plus, Pro, Business…) | Codex consomme votre quota ChatGPT, **jamais une clé API payante** | — |
| **Accès au dépôt `valouvdi/claude-marketplace`** | la marketplace est privée | voir ci-dessous |

Pour obtenir l'accès au dépôt :

1. Demandez une invitation GitHub au propriétaire du dépôt, puis acceptez-la.
2. Connectez git à GitHub avec `gh auth login`, puis `gh auth setup-git`. Un premier `git clone` réussi du dépôt suffit aussi.

### Étapes

1. **Installez Codex CLI et connectez-vous avec ChatGPT** :

   ```bash
   npm i -g @openai/codex
   ```

   ```bash
   codex login
   ```

   Choisissez « Sign in with ChatGPT ». `codex login status` doit afficher `Logged in using ChatGPT`.

   - N'utilisez pas de clé API : le plugin retire volontairement `OPENAI_API_KEY` de l'environnement de Codex.
   - Le plugin a été testé avec `codex-cli 0.169.0`. Une version ancienne comme la 0.85 refuse les modèles `gpt-6.x`.

2. **Ajoutez la marketplace et installez le plugin**, dans Claude Code :

   ```
   /plugin marketplace add valouvdi/claude-marketplace
   ```

   ```
   /plugin install codex-orch@valouvdi
   ```

   Lancez ensuite `/reload-plugins`, ou redémarrez la session.

3. **Lancez la configuration guidée** :

   ```
   /codex-orch:setup
   ```

   Elle vérifie Codex (version, login, modèle). Elle vous propose ensuite quatre installations, **chacune avec votre accord** :

   - **Les règles execpolicy**, qui interdisent à Codex `git push`, `rm -rf`, `git reset --hard`…
   - **La status line**, qui affiche les quotas Claude et les transmet au tableau de bord.
   - **Le tableau de bord au démarrage**, sur http://127.0.0.1:8787. Il se lance à chaque ouverture de session Windows et se relance seul après une mise à jour du plugin ou un arrêt.
   - **L'accès à distance via Cloudflare**, facultatif : voir plus bas.

4. **Faites un essai** dans un dépôt git :

   - Demandez par exemple « délègue à Codex l'ajout d'un test pour la fonction X », ou lancez `/codex-orch:delegate <tâche>`.
   - Lancez `/codex-orch:dashboard` pour suivre l'agent en direct.

### Ce qu'il faut savoir

- **Votre seule action est de répondre à Claude** quand il vous pose une question. Le bandeau « À toi de répondre » du tableau de bord vous le signale. Le reste est fait par Claude :
  - il écrit la spec ;
  - il lance Codex ;
  - il vérifie les tests et le diff ;
  - il fusionne en local.

  Rien n'est jamais poussé sans votre accord.
- **Les agents consomment votre quota ChatGPT.** Le tableau de bord affiche les fenêtres de 5 h et de 7 jours.
  - Jusqu'à 8 agents peuvent tourner en parallèle (réglable avec `CODEX_ORCH_MAX_PARALLEL`).
  - Quand le quota est épuisé, le job s'arrête proprement. Claude le reprend après le reset.
- **Mettre à jour** : `/plugin marketplace update valouvdi`, puis `/reload-plugins`.
- **Désinstaller** : `/plugin uninstall codex-orch@valouvdi`. Avant ça :
  - retirez le démarrage automatique (demandez à Claude `codex_dashboard_service` avec `uninstall`, ou supprimez `codex-orch-dashboard.lnk` du dossier Démarrage de Windows) ;
  - retirez les règles en supprimant `~/.codex/rules/codex-orch.rules`.

### Dépannage

| Symptôme | Solution |
|---|---|
| `/plugin marketplace add` échoue | Vous n'avez pas accès au dépôt privé. Acceptez l'invitation GitHub, puis lancez `gh auth login` et `gh auth setup-git`. Si vous n'avez pas de clé SSH, définissez `CLAUDE_CODE_PLUGIN_PREFER_HTTPS=1`. |
| Le setup indique « non connecté » ou « clé API » | Lancez `codex login`, puis choisissez « Sign in with ChatGPT ». |
| Le setup indique « modèle indisponible » | Définissez `CODEX_ORCH_MODEL` avec la valeur que propose le rapport du setup. |
| Le tableau de bord ne répond pas | Ouvrez une nouvelle session Claude : le service installé se relance seul. Sinon, lancez `/codex-orch:dashboard`. |
| « Quota Codex atteint » | Attendez l'heure de reset affichée, puis demandez à Claude de reprendre le job. |

Le serveur est livré déjà compilé dans `server/dist/`, sans dépendance à installer. Pour le reconstruire :

```bash
cd server && npm ci && npm run build && npm test
```

## Utilisation

- `/codex-orch:delegate <tâche>` lance la boucle complète :
  1. spec ;
  2. `codex_implement` ;
  3. vérification par Claude ;
  4. `codex_fix` (3 fois au maximum) ;
  5. `codex_merge`.
- La skill `orchestrate` se déclenche aussi d'elle-même pour les tâches d'implémentation.
- `/codex-orch:status [job_id]`, `/codex-orch:result <job_id> [summary|diff|full] [fichiers…]` et `/codex-orch:cancel <job_id>` servent au suivi.
- `/codex-orch:dashboard` ouvre le tableau de bord web des jobs (voir ci-dessous).
- Pour attendre la fin d'un job sans tokens, Claude lance en arrière-plan `node server/dist/wait.js <job_id>` (la commande exacte figure dans la réponse de `codex_implement`). Le processus se termine avec le job : code 0 s'il est fini, 2 si le délai (3 h par défaut, `--timeout=<s>`) est dépassé.
- Le sous-agent `verifier` fait une revue ciblée d'un diff avant la fusion. Il est optionnel.

### Tableau de bord

`/codex-orch:dashboard` lance un petit serveur web local et ouvre la page dans le navigateur. La page se met à jour toutes les 2 secondes et affiche :

- tous les jobs (ceux déjà en cours compris), avec leur état, le dépôt, le spec, le modèle, la durée, les corrections et les tokens Codex ;
- pour le job sélectionné : l'activité de Codex en direct, les fichiers modifiés (même avant le commit de fin), le résultat structuré, les exécutions, le spec et la fin de `stderr` ;
- une alerte quand le quota ChatGPT est atteint, avec l'heure de reset ;
- un bouton **Annuler** sur les jobs actifs, équivalent à `codex_cancel`. Le travail partiel reste dans le worktree.

La page lit directement les fichiers des jobs : la regarder ne coûte **aucun token** à Claude. Le serveur n'écoute que sur `127.0.0.1`, exige un jeton aléatoire (passé dans le fragment `#t=` de l'URL), refuse tout en-tête `Host` étranger et s'arrête seul après 30 minutes sans onglet ouvert. Il ne peut ni fusionner, ni abandonner, ni relancer : ces décisions restent à Claude.

Sans Claude Code : `node server/dist/dashboard.js` affiche l'URL.

En plus des jobs, la page affiche :

- **les quotas Claude et ChatGPT** (fenêtres 5 h et 7 jours) en pourcentage **restant**, avec l'heure du dernier relevé, l'heure de reset (« aujourd'hui », « demain » ou le jour), une mini-courbe sur 24 h / 7 j et une prévision « au rythme actuel : épuisé demain 14:35 » (historique local `quota-history.jsonl`, 8 jours) ;
- **« À toi de jouer »** : les sessions Claude qui attendent une réponse ou une action (question, permission), avec le début du dernier message de Claude, et les jobs à vérifier ;
- **une vue par projet** : sessions Claude et jobs ChatGPT regroupés par dépôt principal (les worktrees sont rattachés à leur dépôt ; le projet est enregistré dans chaque job à sa création) ; projets inactifs repliés ; tokens ChatGPT des 7 derniers jours par projet ;
- **le modèle et l'effort** de chaque job (puce modèle, jauge d'effort à 5 crans, palier, remontée, modèle de repli) et le modèle de chaque session Claude ;
- **des alertes du navigateur** (bouton cloche) : job à valider ou en échec, session qui attend une action, quota sous 20 % puis 5 % restant.

**Onglet Plan** : pour chaque projet connu, le tableau de bord lit `tasks/todo.md` (en lecture seule, sous la racine du projet, sans lien symbolique, 256 Ko au plus) et l'affiche en organigramme projet → phases → tâches :

- le format est celui de la skill `planning-and-task-breakdown` : un titre `## Phase …` par phase, une case par tâche (`- [ ] **T3 — titre** · M · dépend de : T2`) et des titres `### Point de contrôle` ;
- `[x]` = terminée, `[~]` = en cours, `[ ]` = à faire, `[-]` = abandonnée. Une tâche à faire dont une dépendance n'est pas terminée est affichée **bloquée** ;
- un job est relié à la tâche si son titre ou le nom de son spec contient l'identifiant (`T3`, sur un mot entier : `T1` ne correspond pas à `T12`). Un job actif fait passer la tâche en « en cours » ;
- la skill `orchestrate` met l'identifiant dans le titre du spec et tient les cases à jour. Le tableau de bord n'écrit jamais dans le dépôt.

**Web app** : la page est installable (manifeste + service worker ; l'API n'est jamais mise en cache). Le plus pratique est de l'installer depuis l'adresse distante Cloudflare, qui marche sur PC comme sur téléphone.

D'où viennent les quotas :

| Quota | Source |
|---|---|
| ChatGPT / Codex | Le dernier événement `token_count` des fichiers de session de Codex (`~/.codex/sessions/**/rollout-*.jsonl`), donc à jour au dernier tour de Codex ; l'âge de la donnée est affiché. Le bouton « Rafraîchir » interroge `codex app-server` (`account/rateLimits/read`), au plus une fois toutes les 5 minutes. |
| Claude | **Relevé direct (recommandé, notamment avec l'app de bureau, qui n'exécute pas la status line)** : après `claude auth login` dans un terminal (connexion séparée de l'app), le tableau de bord lit toutes les 2 min `https://api.anthropic.com/api/oauth/usage` avec la connexion de `~/.claude/.credentials.json` et renouvelle lui-même le jeton à l'approche de l'expiration (verrou, sauvegarde `.codex-orch.bak`, écriture atomique). Le jeton n'est jamais journalisé ni servi par le tableau de bord : seuls les pourcentages et heures de reset sont écrits dans `claude-limits.json`. Adresse non officielle d'Anthropic : elle peut changer. Désactivation : `CODEX_ORCH_CLAUDE_USAGE=off`. Sinon, la *status line* codex-orch (`server/dist/statusline.js`, sessions terminal uniquement), installable avec `/codex-orch:setup`. |
| Sessions Claude | `claude agents --json`, complété par la status line pour le modèle. |

### Accès à distance (Cloudflare Tunnel + Access)

Le tableau de bord peut tourner en permanence et être consulté depuis un autre ordinateur, derrière Cloudflare :

1. **Service local.** `/codex-orch:setup` propose d'installer le service (outil `codex_dashboard_service`) : une tâche planifiée Windows à l'ouverture de session (ou, si Windows la refuse faute de droits administrateur, un raccourci dans le dossier Démarrage) lance le tableau de bord sans fenêtre sur `127.0.0.1:8787`, depuis une copie stable (`~/.cache/codex-orch/runtime/`) que le plugin met à jour à chaque nouvelle version.
2. **Tunnel.** Dans le tableau de bord Cloudflare (Networking › Tunnels), ouvre ton tunnel, onglet **Routes** › **Add route** › **Published application** : `orch.<ton-domaine>` → `http://127.0.0.1:8787`.
3. **Access.** Zero Trust › Access › Applications › **Self-hosted** sur le même nom d'hôte, avec une politique **Allow** limitée à ton e-mail. Récupère le **nom d'équipe** et l'**Application Audience (AUD) Tag**.
4. **Configuration.** Donne à `codex_dashboard_service` (action `install`) le nom d'hôte, le nom d'équipe, l'AUD et ton e-mail. Ils sont écrits dans `~/.cache/codex-orch/dashboard-config.json`, jamais dans un dépôt.
5. Optionnel, en double sécurité : dans les réglages d'origine de la route, active **Protect with Access** (`access.required`).

Sécurité côté serveur : il n'écoute que sur `127.0.0.1` ; une requête arrivant avec ton nom d'hôte public doit porter un jeton Access (`Cf-Access-Jwt-Assertion`) valide, vérifié par le serveur (signature RS256, `iss`, `aud`, expiration, e-mail autorisé), sinon elle est refusée (403). Le jeton local n'est jamais accepté à distance, et le bouton Annuler exige en plus le bon en-tête `Origin` et un en-tête anti-CSRF.

### Outils MCP

| Outil | Rôle |
|---|---|
| `codex_check(probe?)` | Version, login (type de compte), modèle et disponibilité, règles, alerte si `OPENAI_API_KEY` est défini. |
| `codex_implement(spec_path, workdir, files_hint?, tier?, model?, effort?, timeout?)` | Crée le worktree `.codex-orch/worktrees/<id>` (branche `codex-orch/<id>`) et lance Codex en arrière-plan. Renvoie un `job_id`. `tier` : `light`, `standard` (défaut) ou `heavy`. |
| `codex_status(job_id?)` | Une ligne par job : `queued`, `running`, `done`, `failed`, `timeout`, `quota`, `cancelled`, avec le dernier événement. |
| `codex_result(job_id, mode, files?)` | `summary` (par défaut), `diff` (filtré par fichiers) ou `full` (événements bruts, pour le débogage). |
| `codex_fix(job_id, failure_report_path, tier?)` | `codex exec resume <session>` dans le même worktree, avec uniquement le rapport comme prompt. Remonte d'un palier à chaque correction, sauf `tier` explicite. Si la reprise échoue ou si le modèle change, nouvel exec avec le spec et le rapport. |
| `codex_fix(job_id)` sans rapport | Reprise d'une tâche interrompue (`quota`, `timeout`, `cancelled`) : Codex repart de son travail déjà commité sur la branche, sans compter comme correction ni monter de palier. Refusé tant que l'heure de reset du quota n'est pas passée ; le worktree est recréé sur la branche s'il a disparu. |
| `codex_cancel(job_id)` | SIGINT, puis SIGKILL au bout de 10 s. Sous Windows : `taskkill /T`, puis `/F`. |
| `codex_merge(job_id)` / `codex_discard(job_id)` | Fusion locale (squash ou `--no-ff`) ou clôture sans fusion (`integrated: true` et `pr_url` pour un travail livré par PR). Supprime ensuite le worktree et la branche. **Jamais de push.** |
| `codex_wait(job_ids?, timeout_sec?, all?)` | Attend la fin du premier job (ou de tous) en lisant `job.json`. 540 s par défaut, 1 800 s au maximum. Marque `failed` un job dont le worker est mort. |
| `codex_dashboard(open?)` | Lance (ou réutilise) le tableau de bord local et renvoie son URL. |
| `codex_install_rules(user_confirmed)` | Copie `rules/codex-orch.rules` dans `~/.codex/rules/` après validation par `codex execpolicy check`. |

### Paliers de modèle

Claude choisit un palier pour chaque tâche (grille dans la skill `orchestrate`). Par défaut, `light` utilise gpt-6-luna et `standard` le modèle principal, tous deux en effort `medium` ; `heavy` passe en `high`. `xhigh` et `max` ne servent que sur demande explicite. Quand le quota ChatGPT dépasse 60 % (5 h ou hebdo), le serveur baisse l'effort des paliers d'un cran et limite à 2 jobs en parallèle (1 au-delà de 85 %). `CODEX_ORCH_QUOTA_ADAPT=0` désactive cette adaptation.

| Palier | Usage | Défaut |
|---|---|---|
| `light` | Tâche basique (doc, config, renommage, tests, script simple) | gpt-6-luna, `medium` |
| `standard` | Cas général | gpt-6.2-sol, `medium` (ou `CODEX_ORCH_MODEL` / `CODEX_ORCH_EFFORT`) |
| `heavy` | Plusieurs modules, sécurité, algorithme délicat | gpt-6.2-sol, `high` |

Chaque `codex_fix` remonte d'un palier. Un palier n'est jamais réglé en dessous de `medium`, `ultra` reste interdit, et le niveau de service `priority` n'est jamais utilisé.

## Configuration

| Variable | Défaut | Rôle |
|---|---|---|
| `CODEX_ORCH_MODEL` | `gpt-6.2-sol` | Modèle principal. |
| `CODEX_ORCH_EFFORT` | `medium` | `low`, `medium`, `high`, `xhigh` ou `max`. **`ultra` est refusé**, car il vide le quota. |
| `CODEX_ORCH_FALLBACK` | `gpt-6-luna` | Une seule tentative, uniquement si le modèle est indisponible ou « at capacity ». Si le run utilise déjà ce repli, essaie le modèle principal. Jamais en cas de quota. |
| `CODEX_ORCH_TIMEOUT_MIN` (ou `CODEX_ORCH_TIMEOUT`) | par palier : light 10, standard 20, heavy 30 | Timeout d'un run, en minutes, pour tous les paliers s'il est défini. La session est conservée. |
| `CODEX_ORCH_FRESH_FIX_TOKENS` | `1500000` | Au-delà de cette entrée non mise en cache au dernier run, une correction repart d'un exec neuf au lieu de reprendre la session. |
| `CODEX_ORCH_RETENTION_DAYS` | `30` | Les tâches fusionnées ou abandonnées sont supprimées après ce délai (`0` : jamais). Leurs journaux sont compressés dès la fermeture. |
| `CODEX_ORCH_MAX_FIX` | `3` | Nombre maximal d'itérations `codex_fix`. |
| `CODEX_ORCH_MAX_SUMMARY_LINES` | `30` | Nombre de lignes du mode `summary`. |
| `CODEX_ORCH_MAX_PARALLEL` | `8` | Nombre maximal de jobs simultanés (le quota est partagé). |
| `CODEX_ORCH_MERGE_MODE` | `squash` | `squash` ou `no-ff`. |
| `CODEX_ORCH_HOME` | `~/.cache/codex-orch` | État des jobs (`jobs/<id>/job.json`, `events.jsonl`, `stderr.log`, `last_message.json`). |
| `CODEX_ORCH_TOOL_BUDGET` | `1500` | Budget, en tokens estimés, de chaque réponse d'outil hors mode `full`. |
| `CODEX_ORCH_TIER_LIGHT` / `_STANDARD` / `_HEAVY` | voir « Paliers » | Réglage `modèle:effort` de chaque palier. |
| `CODEX_ORCH_CLAUDE_BIN` | détecté | Chemin du binaire `claude` (sessions). |
| `CODEX_ORCH_DASHBOARD_HOSTS` | — | Noms d'hôte publics acceptés (Cloudflare). Aussi via `dashboard-config.json`. |
| `CODEX_ORCH_ACCESS_TEAM` / `_AUD` / `_EMAILS` | — | Vérification du jeton Cloudflare Access. Aussi via `dashboard-config.json`. |
| `CODEX_ORCH_DASHBOARD_PORT` | aléatoire | Port du tableau de bord (toujours sur `127.0.0.1`). |
| `CODEX_ORCH_DASHBOARD_IDLE_MIN` | `30` | Arrêt automatique du tableau de bord après ce nombre de minutes sans requête. |

## Quotas ⚠

L'abonnement ChatGPT impose **deux fenêtres cumulées** : une de **5 heures** et une **hebdomadaire**. Le quota est lié au **compte**, pas au modèle.

Sur `usage_limit_reached`, une erreur HTTP 429 ou le message « hit your usage limit » :

- le job passe en état `quota`, avec l'heure de reset en heure locale ;
- il n'y a ni repli de modèle ni nouvelle tentative ;
- Claude code lui-même et vous indique quand Codex redevient disponible.

Deux pratiques économisent le quota :

- surveillez le quota 5 h partagé lors des exécutions en parallèle (jusqu’à `CODEX_ORCH_MAX_PARALLEL`, 8 par défaut) ;
- n'activez pas le *review gate* du plugin officiel en même temps (voir plus bas).

## Sécurité, en défense en profondeur

- **Aucun token n'est manipulé.** Le plugin ne lit, ne copie, ne modifie et ne déplace jamais `~/.codex/auth.json`. Il ne change pas `CODEX_HOME` et n'appelle aucun endpoint OpenAI. Il se contente de lancer le binaire officiel `codex`. L'état du login vient de `codex login status`.
- **Les clés API sont retirées.** `OPENAI_API_KEY` et `CODEX_API_KEY` sont supprimées de l'environnement de chaque sous-processus Codex, quelle que soit leur casse. Un test le vérifie. Sans cela, Codex basculerait silencieusement en facturation API. `codex_check` et le hook signalent aussi un login fait par clé API.
- **Le sandbox est en `workspace-write`.** L'écriture est limitée au worktree, le réseau est coupé et `.git` est en lecture seule. Les arguments `danger-full-access`, `--yolo`, `--dangerously-bypass-approvals-and-sandbox` et `--full-auto` sont refusés dans le code. L'approbation est réglée sur `never` via `-c approval_policy="never"`, car `codex exec` n'a pas de `-a`.
- **Codex ne commite pas.** C'est le serveur qui commite dans le worktree après chaque run, y compris le travail partiel. Rien n'arrive sur votre branche sans `codex_merge`.
- **Les règles execpolicy** (`rules/codex-orch.rules`) interdisent `rm -rf`/`-r`, `git push`, `git reset --hard`, `git checkout`/`git switch` et `git worktree remove`/`prune`/`move`. Elles sont installées seulement avec votre accord, car elles s'appliquent aussi à votre usage normal de Codex. Pour les retirer, supprimez `~/.codex/rules/codex-orch.rules`.

  Le format des règles est expérimental. Si `codex execpolicy check` les rejette, elles ne sont pas installées et le plugin continue avec le sandbox et le préambule du prompt.

  Sous Windows, Codex passe ses commandes par `pwsh -Command "…"`. Les règles par préfixe peuvent alors ne pas s'appliquer à toutes les formes de commande, et le sandbox reste la barrière principale.

Vérifié sous Windows avec codex 0.169.0 : dans le sandbox, une écriture hors du worktree est refusée, `curl` échoue (réseau coupé) et `git commit` échoue.

## Cohabitation avec `openai/codex-plugin-cc`

Le plugin officiel fournit `/codex:review`, `/codex:rescue` et `/codex:status`. Il passe par le Codex app server.

`codex-orch` utilise le préfixe `/codex-orch:`, sans collision, et ajoute ce que le plugin officiel ne fait pas :

- l'isolation dans un worktree ;
- le compactage des résultats pour Claude ;
- la boucle de correction avec reprise de session.

Les deux peuvent être installés ensemble :

- `/codex:review` reste utile pour une seconde lecture, mais lancez-le à la main ;
- **n'activez pas son review gate** en même temps que cette boucle, car les deux se relanceraient et videraient le quota.

## Architecture du tableau de bord

Le tableau de bord est assemblé par `server/src/dashboard/assemble.mjs` en une page inline unique.
`template.html` contient le squelette et les deux marqueurs CSS et JavaScript.
`scripts/05-navigation.js` centralise les transitions (`navigate`, `back`, `navState`), le hash, le focus et le détail modal.
`10-tabs.js` rend les onglets et délègue les changements de vue ; `30-quotas.js`, `50-consumption.js`, `60-legend.js` leurs panneaux.
Les fichiers `70-projects*` et `88-projects*` gèrent les projets, `80-live*` et `86-live*` le direct, `85-history.js` l'historique et `90-detail.js` le détail.
Règle de travail : **un agent = un fichier de `scripts/` ou `styles/`**.
Les préfixes numériques fixent l'ordre de concaténation et de cascade CSS. Les styles sont regroupés par composant : modifier sa règle existante plutôt qu'ajouter une surcharge en fin de cascade.
`00-core.js` définit les prédicats facts, l'état global, le jeton et les helpers partagés (`esc`, `setHtml`, `icon`, `badge`, `fmt*`, `projectIdentity`, `mascotHtml`, `projectChip`).
Les compléments `25-core-api.js`, `76-core-toast.js`, `87-core-models.js` et `74-loop-overview.js` conservent leur position d'origine ; `99-loop.js` lance les rafraîchissements.
Seuls les commentaires descriptifs complets en première ligne sont retirés à l'assemblage ; le code sans en-tête et les commentaires multilignes sont conservés. La fixture `test/fixtures/dashboard-0.9.2.html` protège la structure du document ; les tests du client vérifient le JavaScript et les composants visuels dans le navigateur.

Les liens `#t=…&tab=projets&project=<key>&job=<id>` rouvrent le projet dans En direct et son détail.
La navigation préserve le jeton et les autres paramètres du hash ; le retour du navigateur ferme le détail.
Ouvrir une tâche seule conserve les filtres et les projets dépliés.

Chaque vue se déclare dans son fichier avec `registerView({id, tab?, render, deps, clocks?, root?, visible?})` (`06-registry.js`, chargé après la navigation). Les dépendances sont `jobs`, `overview`, `clock` et `nav` : les boucles invalident les données reçues, puis seules les vues visibles concernées sont rendues. Une vue masquée conserve son rendu en attente jusqu'à sa sélection ; sans `tab`, une vue reste visible (en-tête, compteurs). Le rendu des onglets appelle `syncViewNavigation()` pour signaler un changement sans modifier les gestionnaires de navigation.

Les clés de `clocks` sont les attributs HTML complets (par exemple `"data-elapsed"`) et leurs valeurs des fonctions `(el) => texte`. `root` limite les recherches au conteneur de la vue ; `visible` permet une condition supplémentaire, notamment pour le détail. Les horloges visibles sont actualisées sur place chaque seconde et à la sélection d'un onglet. Ces mêmes déclarations indiquent à `setHtml` les textes à ignorer dans sa clé de rendu, pour conserver le focus et les animations d'apparition.
## Système visuel

La fondation est dans `styles/00-base.css`, les recettes partagées dans `05-components.css`.
Les autres modules définissent la géométrie ; `90-responsive.css` regroupe les adaptations d'écran.
Espacement : `--space-4/8/12/16/24/32/48/64`, pour marges, espacements et remplissages.
Typographie : `--text-label/small/body/card/section/screen` = 12 / 15 / 18,75 / 24 / 30 / 38 px.
Chaque rôle est au moins 1,25 fois plus grand que le précédent, sur ordinateur comme sur mobile.
Titres : `--font-display` (Segoe UI Variable Display, SF Pro Display, système), graisse 600.
Texte : `--font-body` ; activité et chiffres : `--mono` (Cascadia Code, SFMono-Regular, Consolas).
Tous les chiffres sont tabulaires ; aucune police ni ressource externe n'est chargée.
Surfaces : `--bg`, `--panel`, `--panel-2` ; texte principal et secondaire : `--text`, `--muted`.
Les thèmes clair et sombre gardent au moins 4,5:1 pour le texte et les états.
États : `--ok`, `--run`, `--warn`, `--err`, `--info` et leurs fonds `-soft` ; ambre = réponse attendue.
Projets : `--p-hue` produit `--project-color` et `--project-soft`, pour pastille, mascotte et teinte légère.
Cartes : surface unie, `--hairline` unique, rayon `--radius` de 12 px, remplissage 24 px (16 sur mobile).
Boutons : `.btn` secondaire, `.btn--primary` principal, `.btn--icon` ou `.refresh-quota` icône.
Contrôles : rayon `--radius-control` de 8 px, cible de 44 px minimum et focus visible immédiat.
Puces : `.badge`, `.project-chip`, `.model-chip`, `.stat-pill` partagent la même recette et le rayon pilule.
Listes, compteurs, onglets et voyants utilisent également les recettes de `05-components.css`.
Icônes : `icon()` et `kindIcon()`, trait arrondi de 1,75 px ; logos Claude et ChatGPT locaux conservés.
Survol des cartes : élévation de 2 px, filet renforcé, seule ombre neutre `--shadow` ; appui des boutons : 1 px.
Transitions : `--motion` = 180 ms ; `prefers-reduced-motion` supprime transitions et animations.
Seul `.decision-light` peut pulser, exclusivement lorsqu'une session attend réellement une réponse.
Interdits : side-tab coloré, glow, animation décorative, emoji d'interface et textes creux sans information.

## Choix techniques

- **`codex exec --json` plutôt que l'app server**, pour des jobs ponctuels : moins de pièces mobiles et un format JSONL stable. `codex mcp-server` existe encore (expérimental) dans la 0.169, mais il ne fournit ni `--output-schema` ni le fichier de dernier message.
- **Sortie structurée.** `--output-schema schemas/result.schema.json` produit un JSON avec `status`, `summary`, `files_changed`, `commands_run` (codes de retour réels) et `open_questions`. Il alimente le mode `summary` sans aucun parsing de texte libre. À défaut, on se rabat sur `events.jsonl`, puis sur le texte brut tronqué.
- **Événements JSONL utilisés :**
  - `thread.started` : identifiant de session, stocké pour `codex_fix` ;
  - `item.*` : `command_execution` et `file_change`, pour `codex_status` ;
  - `turn.completed` : tokens Codex, journalisés ;
  - `turn.failed` et `error` : classification des erreurs.
- **Pas de `--ephemeral`** sur les jobs, pour que la reprise de session reste possible.
- **Flags figés d'après `--help` (0.169.0).** `exec resume` n'accepte ni `--cd` ni `--sandbox`. Le sandbox passe donc par `-c sandbox_mode="workspace-write"` et le répertoire par le cwd du processus.
- **Jobs détachés.** Chaque run tourne dans un processus worker détaché, avec son état dans `job.json`. Il survit à un redémarrage de Claude. Au démarrage, le serveur réconcilie l'état :
  - un worker mort fait passer son job en `failed`, le travail partiel est commité et la session est gardée ;
  - les worktrees orphelins sont supprimés.
- **Worktrees dans `<dépôt>/.codex-orch/worktrees/`**, ignorés via `.git/info/exclude`. Les outils Node y retrouvent le `node_modules` du dépôt principal. Codex n'ayant pas le réseau, Claude installe les dépendances avant de déléguer.
- **Windows.** Le shim `codex.cmd` est contourné : on lance `node …/@openai/codex/bin/codex.js`, ou `codex.exe` s'il existe. `safe.directory` est autorisé pour git dans le sous-processus, sinon on obtient « dubious ownership » avec l'utilisateur du sandbox.

## Tests

```bash
cd server && npm test
```

Ces 29 tests utilisent un faux binaire `codex`, avec ces cas :

- succès ;
- JSON invalide ;
- blocage, avec timeout et kill ;
- `usage_limit_reached` ;
- modèle inconnu, avec repli unique ;
- « at capacity » ;
- `turn.failed` ;
- binaire absent ;
- environnement sans clé API ;
- jobs et worktrees : cycle complet, reprise impossible, limites, annulation, réconciliation, fusion refusée ;
- serveur MCP réel sur stdio, avec le budget de tokens vérifié pour chaque réponse ;
- tableau de bord : jeton, contrôle de `Host`, liste et détail, bouton Annuler sur un job bloqué, lancement détaché et réutilisation ;
- attente : `codex_wait`, délai dépassé, script `wait` en arrière-plan (codes de sortie), worker mort détecté.

Il existe aussi un test de bout en bout avec le **vrai** Codex. Il consomme du quota :

```bash
cd server && node test/e2e-real.mjs [dossier]
```

## Publier une version

Depuis `plugins/codex-orch/server`, sur `main` avec un dépôt propre, vérifie les étapes puis lance la publication avec une version supérieure à celle du plugin.

```bash
npm run release -- 0.15.0 --dry-run
npm run release -- 0.15.0
```

Le script compile et teste le serveur, crée le commit et valide le zip avec Claude Code et un démarrage MCP. Le zip est placé à côté du dépôt par défaut. Utilise `--out <dossier>` pour choisir sa destination. Sous Windows, les anciens zips sont envoyés à la Corbeille après validation du nouveau. Sur les autres systèmes, `zip` et `unzip` sont requis.

Ajoute `--push` à la commande de publication pour pousser `main`, mettre à jour le plugin installé et vérifier la version du tableau de bord. Après une publication locale, le script affiche la commande Git à lancer pour pousser le commit.

## Mesure sur le dépôt exemple (13/11/2026, codex 0.169.0, gpt-6.1-sol, effort medium, Windows 11)

**Scénario.** On demande d'ajouter `slugify` à une petite bibliothèque. La boucle se déroule ainsi :

1. Claude écrit le spec.
2. `codex_implement` termine en 3 min 45 s.
3. Claude ajoute un test d'acceptation qui échoue, sur une longueur maximale de 20.
4. `codex_fix` reprend la session (`resumed: true`) et termine en 2 min.
5. Claude vérifie : 8 tests sur 8 passent dans le worktree.
6. `codex_merge` fait un squash : un seul commit sur `main`, worktree et branche supprimés, aucun push.

Pendant tout le job, `main` n'a reçu aucun changement avant `codex_merge`.

| Côté | Tokens |
|---|---|
| Codex (`turn.completed`, 2 runs) | entrée 786 k, dont 698 k en cache ; sortie 5,3 k |
| Claude : réponses d'outils lues (check, implement, ~23 status, 2 summary, fix, diff ciblé, merge) | ≈ 1 900 |
| Claude : texte écrit (spec, test d'acceptation, rapport d'échec) | ≈ 420 |
| **Claude, total orchestration** | **≈ 2 300** |
| Pour comparaison : diff final complet (60 lignes, que Claude seul aurait écrit puis relu) | ≈ 900 |
| Mode `full` (événements bruts, jamais lus en usage normal) | ≈ 5 800 |

**Lecture honnête de ces chiffres.**

- Sur une tâche aussi petite, l'orchestration **ne fait pas économiser** de tokens à Claude. Son coût fixe, environ 2 300 tokens, est du même ordre que ce que Claude aurait dépensé en codant seul. L'estimation pour Claude seul est de 2 000 à 3 000 tokens : lire deux fichiers, écrire environ 900 tokens de code, relancer une fois les tests.
- Le gain vient avec la taille. Le coût côté Claude reste à peu près constant, avec des résumés plafonnés à 30 lignes et environ 1 500 tokens par réponse. Le code écrit et les fichiers lus, eux, grandissent avec la tâche. Le critère « nettement moins de tokens » se vérifie donc sur des tâches de plusieurs centaines de lignes, pas sur ce dépôt jouet.
- Un tiers du coût vient des appels `codex_status`, faits ici toutes les 15 s. La skill demande de les espacer.
- En contrepartie, Codex consomme beaucoup de contexte, environ 390 k tokens d'entrée par run, dont 89 % en cache, ce qui pèse sur le quota ChatGPT.

Les tokens Claude sont estimés à raison de 3,5 caractères par token, sans compter le prompt système de Claude, identique dans les deux cas.
