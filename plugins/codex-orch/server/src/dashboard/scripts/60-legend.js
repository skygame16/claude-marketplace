// 60-legend: scripts; globals: renderLegend.
function renderLegend() {
  const states = [
    ["queued", "Claude attend un créneau pour Codex.", "Rien. Claude gère la file."],
    ["running", "Codex réalise la tâche pour Claude.", "Rien. Claude suit l'exécution."],
    ["fixing", "Claude fait corriger le travail de Codex.", "Rien. Claude s'en occupe."],
    ["done", "Codex a terminé, Claude vérifie.", "Rien. Claude vérifie puis décide de l'intégration."],
    ["merged", "Les changements sont intégrés.", "Aucune action."],
    ["discarded", "Claude a écarté le résultat.", "Rien. Claude décide de la suite."],
    ["failed", "L'exécution de Codex a échoué.", "Rien. Claude analyse l'erreur et gère la reprise."],
    ["timeout", "Codex a atteint le temps maximal.", "Rien. Claude ajuste le délai et gère la reprise."],
    ["quota", "La limite d'usage est atteinte.", "Rien. Claude gère la reprise après réinitialisation."],
    ["cancelled", "L'exécution a été interrompue.", "Rien. Claude décide de la suite."],
    ["stale", "La tâche interrompue n'a pas été reprise depuis longtemps.", "Rien. Claude gère le travail partiel."],
    ["decision", "Claude attend ta réponse.", "Réponds dans la session Claude."]
  ];
  const card = ([state, meaning, action]) => `<article class="legend-card" data-legend-state="${esc(state)}"><div class="row">${badge(state)}</div><p><strong>Signification :</strong> ${esc(meaning)}</p><p><strong>À faire :</strong> ${esc(action)}</p></article>`;
  setHtml($("legendStates"), `<section class="legend-column" data-actor="user"><h3>Ton action</h3>${states.filter(([state]) => state === "decision").map(card).join("")}</section><section class="legend-column" data-actor="managed"><h3>Géré par Claude / Codex</h3><div class="managed-legend">${states.filter(([state]) => state !== "decision").map(card).join("")}</div></section>`);
  setHtml($("legendNotes"), `<section class="legend-note"><h3>Quotas restants</h3><p><span class="quota-state">Vert · plus de 30 % · Normal</span></p><p><span class="quota-state mid">Ambre · de plus de 10 à 30 % · Bas</span></p><p><span class="quota-state high">Rouge · 10 % ou moins · Critique</span></p><p>Les seuils correspondent à 70 % puis 90 % utilisés. « Données absentes » : aucun relevé disponible.</p><p>Le reset est en heure locale. La prévision dépend du rythme mesuré ; elle peut changer.</p></section><section class="legend-note"><h3>Segments de tokens</h3><div class="segment-legend"><span><i class="segment-key"></i>Entrée hors cache</span><span><i class="segment-key cache"></i>Cache</span><span><i class="segment-key output"></i>Sortie</span></div><p>Entrée hors cache : tokens lus sans réutilisation. Cache : entrée réutilisée. Sortie : tokens produits.</p><p>Le cache est soustrait de l'entrée pour compter chaque token une fois. L'agrandissement hors cache utilise une échelle distincte.</p><p>Survole une barre pour lire les valeurs exactes, ou sélectionne-la au clavier.</p></section><section class="legend-note"><h3>${icon("gauge")} Effort</h3><p>Intensité de raisonnement demandée au modèle, de 1 à 5. Ce n'est pas une progression.</p>${["low", "medium", "high", "xhigh", "max"].map((effort) => effortGauge(effort, true)).join("")}<p>Aucune action. Claude choisit l'effort adapté à la tâche.</p></section><section class="legend-note"><h3>États du plan</h3><ul><li>À faire · tâche à démarrer.</li><li>En cours · case <code>[~]</code> ou job Codex actif lié.</li><li>Terminée · case <code>[x]</code>.</li><li>Bloquée · une dépendance reste à terminer.</li><li>Abandonnée · case <code>[-]</code>.</li><li>Point de contrôle · jalon de fin de phase avec ses items de vérification.</li></ul><p>Une tâche est liée à un job Codex quand son identifiant <code>Tn</code> figure dans le titre du job ou dans le nom du spec.</p></section>`);
}
registerView({id:"legend", tab:"legende", render:renderLegend});

