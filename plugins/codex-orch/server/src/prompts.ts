// Prompts envoyés à Codex. Claude ne recopie jamais le contexte : on donne
// des chemins de fichiers, Codex les lit lui-même.

export const PREAMBLE = `# Règles codex-orch (obligatoires)
- Tu travailles dans un git worktree isolé : ne sors jamais de ce répertoire.
- Exécute réellement les commandes demandées ; rapporte leurs vraies sorties et leurs vrais codes de retour dans \`commands_run\`. N'invente jamais un résultat. Si une commande ne peut pas tourner, dis-le.
- Ne commite pas, ne crée pas de branche, ne change pas de branche, ne pousse rien : l'orchestrateur s'en charge.
- Le réseau est coupé : n'installe pas de dépendances. S'il en manque une, indique-le dans \`open_questions\`.
- N'utilise pas \`rm -rf\`, \`git reset --hard\`, \`git checkout\`/\`git switch\`, \`git worktree\`.
- Ignore le dossier \`.codex-orch/\` sauf pour y lire la spécification.
- Économise les tokens : cherche avec \`rg\` et lis des plages de lignes plutôt que des fichiers entiers ; ne relis pas un fichier inchangé. Lance uniquement la commande de test ciblée indiquée par la spécification (section *Commande ciblée*) ; ne lance jamais la suite complète : l'orchestrateur s'en charge. Si aucune commande ciblée n'est donnée, lance seulement les tests des fichiers que tu modifies. Pas de captures navigateur sauf si la spécification les demande.
- Ta réponse finale est un objet JSON conforme au schéma imposé (status, summary, files_changed, commands_run, open_questions).
`;

export function implementPrompt(specRel: string, filesHint?: string[]): string {
  const hint = filesHint?.length ? `\nFichiers à regarder en priorité : ${filesHint.map((f) => `\`${f}\``).join(", ")}.\n` : "";
  return `${PREAMBLE}
# Tâche
Lis la spécification \`${specRel}\` et implémente-la entièrement dans ce répertoire.
Respecte ses contraintes et ses critères d'acceptation, puis exécute la commande ciblée qu'elle indique.
${hint}`;
}

export function fixPrompt(report: string): string {
  return `Les vérifications de l'orchestrateur ont échoué. Corrige le code dans ce même répertoire, relance seulement les tests concernés et réponds selon le schéma. Mêmes règles qu'avant (pas de commit, pas de réseau, pas de résultat inventé).

# Rapport d'échec
${report}
`;
}

/** Repli si la reprise de session échoue : nouvel exec avec le spec et le rapport. */
export function freshFixPrompt(specRel: string, report: string): string {
  return `${PREAMBLE}
# Tâche
Une première implémentation de la spécification \`${specRel}\` est déjà présente dans ce répertoire, mais des vérifications échouent.
Lis la spécification, puis corrige le code.

# Rapport d'échec
${report}
`;
}

/** Reprise d'une interruption, sans correction ni montée de palier. */
export function resumePrompt(reason: string, specRel?: string, notes: string[] = []): string {
  const label = ({ quota: "quota ChatGPT épuisé", timeout: "délai maximal atteint", cancelled: "annulation" } as Record<string, string>)[reason] ?? reason;
  const instruction = `Tu as été interrompu (${label}). Reprends la tâche du spec là où tu t'étais arrêté ; ton travail précédent est commité sur la branche. Termine, vérifie, puis rends le JSON final.`;
  if (!specRel) return `${PREAMBLE}\n${instruction}\n`;
  return `${implementPrompt(specRel)}\n${instruction}\n\nDernières notes de progression :\n${notes.slice(-3).map((note) => note.slice(0, 300)).join("\n")}\n`;
}
