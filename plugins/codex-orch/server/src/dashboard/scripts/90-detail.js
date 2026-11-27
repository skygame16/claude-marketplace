// 90-detail: task overview, actor, metrics and technical disclosures; navigation owns focus/close.
const pendingDetailActions = new Set();
const closableDetailStates = new Set(["done", "failed", "timeout", "quota", "cancelled"]);
const defaultCloseReason = "Marquée fusionnée depuis le tableau de bord";
let detailDisclosureJob = null;
function detailActorHtml(job) {
  const f = facts(job), id = job.claudeSession?.id || job.claudeSession?.sessionId;
  const session = id ? sessions().find((item) => item.sessionId === id) : null;
  let actor, message;
  if (session?.awaitsUser === true) {
    actor = "À toi de répondre";
    message = `Réponds dans la session Claude « ${session.name || job.claudeSession?.name || "Sans nom"} ».`;
  } else if (f.group === "live") {
    actor = f.fixing ? "Codex corrige" : job.state === "queued" ? "Codex attend un créneau" : "Codex travaille";
    message = f.fixing ? "Claude pilote cette correction et vérifiera le résultat." : "Claude vérifiera le résultat de cette exécution.";
  } else if (f.group === "review") {
    actor = session?.active === true ? "Claude vérifie" : "Vérification par Claude en attente";
    message = reviewExplanation(job);
  } else if (f.group === "failed") {
    actor = "Claude gère la reprise";
    message = "Le travail partiel est conservé. Claude décide de la suite.";
  } else {
    actor = "Aucune action en cours";
    message = "Cette tâche est rangée dans l’historique.";
  }
  return `<section class="detail-actor" aria-labelledby="detailActorTitle"><h3 id="detailActorTitle">Qui agit</h3><p class="detail-actor-name">${session?.awaitsUser === true ? '<span class="decision-light" aria-hidden="true"></span>' : icon(f.group === "live" ? "code" : f.group === "review" ? "eye" : "pause")}<strong>${esc(actor)}</strong></p><p>${esc(message)}</p>${session?.awaitsUser === true && (session.pendingAsk || session.lastAssistantText) ? `<p class="detail-question">${esc(session.pendingAsk || session.lastAssistantText)}</p>` : ""}</section>`;
}
function detailUsageValue(job, key) {
  const value = job.usage?.[key];
  return job.usageIncomplete || !Number.isFinite(value) ? "Non mesurés" : fmtTok(value);
}
function runTier(run, previous) {
  const ranks = { light: 0, standard: 1, heavy: 2 };
  const increased = previous && Object.hasOwn(ranks, previous.tier) && Object.hasOwn(ranks, run.tier) && ranks[run.tier] > ranks[previous.tier];
  return `${tierBadge(run.tier)}${increased ? `<span class="tier-rise">↑ ${esc(tierName(previous.tier))} → ${esc(tierName(run.tier))}</span>` : ""}`;
}

function renderDetail() {
  const d = detail, el = $("detail"), focused = document.activeElement?.closest("#detail button, #detail summary")?.id;
  // Pendant le chargement, le panneau reste en place (pas de saut de mise en page).
  if (!d && !(selected && detailOpen)) { el.hidden = true; setHtml(el, ""); return; }
  const entering = el.hidden;
  el.hidden = false;
  if (entering) motionDetail(el);
  navigationModal();
  if (!d) { detailDisclosureJob = null; setHtml(el, `<button class="btn detail-back" id="backDetail">${icon("arrow-left")} Retour</button><p class="note">Chargement du détail…</p>`); return; }
  // Garde ouverts les blocs repliables que l'utilisateur a dépliés.
  const opened = new Set(detailDisclosureJob === d.id ? [...(el.querySelectorAll?.("details") || [])].filter((x) => x.open).map((x) => x.id || x.querySelector("summary")?.textContent) : []);
  detailDisclosureJob = d.id;
  const active = isActive(d), res = d.result || {};
  const pending = pendingDetailActions.has(d.id);
  const cmds = Array.isArray(res.commands_run) ? res.commands_run : [], qs = Array.isArray(res.open_questions) ? res.open_questions : [];
  const changed = setHtml(el, `
    <div class="detail-toolbar"><button class="btn detail-back" id="backDetail">${icon("arrow-left")} Retour</button><button class="btn btn--icon" id="closeDetail" aria-label="Fermer le détail">${icon("close")}</button></div>
    <div class="detail-heading"><div class="detail-project" style="${projectStyle(jobProject(d))}">${mascotHtml(jobProject(d))}${projectChip(jobProject(d))}</div>
    <h2 title="${esc(d.spec)}">${esc(d.title || d.spec)}</h2><div class="detail-actions">${taskStatusBadge(d)}
    ${active ? `<button class="btn danger" id="cancelDetail"${pending ? " disabled" : ""}>${icon("stop")}${pending ? "Annulation…" : "Annuler"}</button>` : ""}
    ${closableDetailStates.has(d.state) ? `<button class="btn" id="mergeDetail"${pending ? " disabled" : ""}>${icon("check")}${esc(pending ? "Clôture…" : "Marquer fusionné")}</button>` : ""}</div></div>
    ${detailActorHtml(d)}
    ${detailImagesHtml(d)}
    <section class="detail-metrics" aria-labelledby="detailMetricsTitle"><h3 id="detailMetricsTitle">Exécution</h3>${modelSettings(d)}
    <dl class="kv"><dt>Lancée le</dt><dd>${esc(fmtDateTime(d.createdAt))}</dd><dt>Durée</dt><dd>${icon("chrono")} <span data-elapsed="${esc(d.id)}">${esc(fmtDur(elapsed(d)))}</span></dd>
    <dt>Tokens ChatGPT</dt><dd>${!Number.isFinite(facts(d).tokens) ? "Non mesurés" : active && !facts(d).tokens ? "Comptés en fin de tour" : esc(fmtTok(facts(d).tokens))}</dd>
    <dt>Tokens entrée</dt><dd>${esc(detailUsageValue(d, "input_tokens"))}</dd><dt>Dont cache</dt><dd>${esc(detailUsageValue(d, "cached_input_tokens"))}</dd><dt>Tokens sortie</dt><dd>${esc(detailUsageValue(d, "output_tokens"))}</dd>
    <dt>Corrections</dt><dd>${esc(d.fixCount ?? 0)}${Number.isFinite(meta.maxFix) ? " / " + esc(meta.maxFix) : ""}</dd>
    ${d.claudeSession?.name || d.claudeSession?.id ? `<dt>Session</dt><dd>${esc(d.claudeSession.name || d.claudeSession.id)}</dd>` : ""}</dl></section>
    ${d.runs?.length ? `<h3>Exécutions</h3><div class="table-scroll"><table class="runs-table"><thead><tr><th>Type</th><th>Début</th><th>Fin</th><th>Durée</th><th>Issue</th><th>Modèle</th><th>Effort</th><th>Palier</th><th>Tokens</th></tr></thead><tbody>
    ${d.runs.map((run, i) => `<tr><td data-label="Type">${esc(run.kind === "fix" ? "Correction" : "Implémentation")}${run.resumed ? " (reprise)" : ""}</td><td data-label="Début">${fmtStamp(run.startedAt)}</td><td data-label="Fin">${run.endedAt ? fmtStamp(run.endedAt) : "…"}</td><td class="nowrap" data-label="Durée">${run.endedAt ? esc(fmtDur(Date.parse(run.endedAt) - Date.parse(run.startedAt))) : "…"}</td><td data-label="Issue">${esc(["ok", "success"].includes(run.outcome) ? "Terminée" : LABEL[run.outcome] || (run.outcome ? "Échec" : "En cours"))}</td><td data-label="Modèle">${esc(modelName(run.model))}</td><td data-label="Effort">${run.effort || d.effort ? effortGauge(run.effort || d.effort, true) : "—"}</td><td data-label="Palier">${runTier(run, d.runs[i - 1])}</td><td data-label="Tokens">${d.usageIncomplete ? "non mesurés" : run.usage ? esc(fmtTok(run.usage.input_tokens + run.usage.output_tokens)) : "—"}</td></tr>`).join("")}</tbody></table></div>` : ""}
    ${isInterrupted(d) ? `<section class="incident"><h3>Ce qui s'est passé</h3><p>${esc(issueLabel(d))}</p>
      ${d.partial ? `<p>Travail partiel commité : ${esc(d.partial.commit)} — ${esc(d.partial.files)} fichiers, +${esc(d.partial.insertions)} / −${esc(d.partial.deletions)}</p>` : ""}
      ${d.progressNotes?.length ? `<ul>${d.progressNotes.map((note) => `<li>${esc(note)}</li>`).join("")}</ul>` : ""}
      ${d.state === "quota" ? '<p>Reprise : Claude relancera la tâche après le reset.</p>' : ""}</section>` : ""}
    ${d.closeReason ? `<p class="note close-reason">${icon(d.state === "merged" ? "check" : "ban")}${esc(d.state === "merged" ? "Clôture" : "Raison de l'abandon")} : ${esc(d.closeReason)}${/^https?:\/\//i.test(d.prUrl || "") ? ` · <a href="${esc(d.prUrl)}" target="_blank" rel="noopener noreferrer">Voir la PR</a>` : ""}</p>` : ""}
    ${d.warning ? `<p class="note">Avertissement : ${esc(d.warning)}</p>` : ""}
    <section class="detail-result"><h3>Résumé de Codex</h3>${d.result || d.rawFinal || d.summary ? `<p class="detail-summary">${esc(d.result ? res.summary || "Aucun résumé fourni." : d.summary || d.rawFinal)}</p>` : '<p>Aucun résumé disponible pour le moment.</p>'}
    ${qs.length ? `<h4>Questions ouvertes</h4><ul class="files">${qs.map((q) => `<li>${esc(q)}</li>`).join("")}</ul>` : ""}</section>
    <h3>Fichiers modifiés</h3>${d.stat ? `<pre>${esc(d.stat)}</pre>` : Array.isArray(res.files_changed) && res.files_changed.length ? `<ul class="files detail-files">${res.files_changed.map((file) => `<li>${esc(file)}</li>`).join("")}</ul>` : '<p class="note">Aucune modification de fichier suivi.</p>'}
    ${d.untracked?.length ? `<p class="note">Nouveaux fichiers :</p><ul class="files">${d.untracked.map((file) => `<li>${esc(file)}</li>`).join("")}</ul>` : ""}
    <details id="technicalLog"><summary id="technicalLogSummary">Journal technique</summary>
      ${d.error ? `<pre>${esc(d.error)}</pre>` : ""}
      ${cmds.length ? `<table><thead><tr><th>Commande</th><th>Code</th></tr></thead><tbody>${cmds.map((cmd) => `<tr><td class="mono">${esc(cmd.command)}</td><td class="${cmd.exit_code === 0 ? "code-ok" : "code-bad"}">${esc(cmd.exit_code)}</td></tr>`).join("")}</tbody></table>` : ""}
      <dl class="kv"><dt>Identifiant technique</dt><dd class="mono">${esc(d.id)}</dd><dt>Branche</dt><dd class="mono">${esc(d.branch)} ← ${esc(d.baseBranch)}</dd><dt>Worktree</dt><dd class="mono">${esc(d.worktree)}</dd><dt>Dernière mise à jour</dt><dd>${esc(fmtTime(d.updatedAt))}</dd><dt>Délai maximal</dt><dd>${esc(d.timeoutMin)} min</dd></dl>
      ${d.events?.length ? `<ul class="events" id="events">${d.events.map((event) => `<li>${esc(event)}</li>`).join("")}</ul>` : '<p class="note">Aucun événement.</p>'}
      ${d.specText ? `<details id="detailSpec"><summary id="detailSpecSummary">Spécification</summary><pre>${esc(d.specText)}</pre></details>` : ""}
      ${d.stderrTail ? `<details id="detailStderr"><summary id="detailStderrSummary">Sortie d'erreur</summary><pre>${esc(d.stderrTail)}</pre></details>` : ""}
    </details>`);
  bindImageThumbnails(el);
  if (!changed) return;
  el.querySelectorAll?.("details").forEach((x) => { if (opened.has(x.id || x.querySelector("summary")?.textContent)) x.open = true; });
  if (focused) refocus($(focused));
}
$("detail").addEventListener("click", async (event) => {
  if (event.target.closest("#backDetail, #closeDetail")) { closeDetail(); return; }
  if (!detail || pendingDetailActions.has(detail.id)) return;
  const closing = event.target.closest("#mergeDetail") && closableDetailStates.has(detail.state);
  const cancelling = event.target.closest("#cancelDetail") && isActive(detail);
  if (!closing && !cancelling) return;
  const id = detail.id;
  const buttonId = closing ? "mergeDetail" : "cancelDetail";
  const restoreFocus = document.activeElement?.id === buttonId;
  const options = {method:"POST"};
  if (closing) {
    const reason = prompt("Raison de la clôture", defaultCloseReason);
    if (reason === null) return;
    const prUrl = prompt("Lien de PR (facultatif)", "");
    if (prUrl === null) return;
    options.headers = {"content-type":"application/json"};
    options.body = JSON.stringify({reason, prUrl});
  }
  pendingDetailActions.add(id); renderDetail();
  try {
    await api(`/api/jobs/${encodeURIComponent(id)}/${closing ? "close" : "cancel"}`, options);
    await tick();
    if (selected === id) await loadDetail();
  } catch (error) { toast((closing ? "Échec de la clôture : " : "Échec de l’annulation : ") + error.message); }
  finally {
    pendingDetailActions.delete(id); renderDetail();
    if (restoreFocus && selected === id && detailOpen && document.activeElement === document.body) refocus($(buttonId) || (mobile() ? $("backDetail") : $("closeDetail")));
  }
});
function syncDetailModal() { navigationModal(); }
function closeDetail() { return navigate({job:null}, {replace:true}); }
async function loadDetail() {
  if (!selected) { detail = null; renderDetail(); return; }
  const id = selected, wasOpen = detailOpen;
  try {
    const result = await api(`/api/jobs/${encodeURIComponent(id)}`);
    if (selected !== id || wasOpen && !detailOpen) return;
    detail = result;
    lastDetailAt = Date.now();
    renderDetail();
  } catch (e) {
    if (selected !== id) return;
    // Un échec passager (réseau) garde le détail déjà affiché ; sinon on referme proprement.
    if (!detail) { if (detailOpen) closeDetail(); else renderDetail(); }
    toast("Échec : " + e.message);
  }
}
registerView({id:"detail", render:renderDetail, deps:["overview", "images"], visible:() => !!detail || detailOpen, root:() => $("detail"), clocks:{
  "data-elapsed":elapsedClockText,
}});

