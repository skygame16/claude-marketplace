// 85-history: history filters, daily totals and rows; taskStatusBadge is also used by detail.
let historyStateFilter = null;
function taskStatusBadge(job) {
  const f = facts(job);
  const tone = f.group === "failed" ? "failed" : f.group === "merged" ? "merged" : f.group === "live" && !f.fixing ? "running" : "queued";
  const symbol = f.fixing ? "refresh" : f.stale ? "pause" : f.group === "review" ? "eye" : STATE_ICONS[job.state] || "alert";
  return `<span class="badge s-${tone}">${icon(symbol)}${esc(f.label || "État inconnu")}</span>`;
}
function historyRowHtml(job) {
  const p = jobProject(job), f = facts(job), title = job.title || job.spec;
  return `<button class="agent-history-row" style="${projectStyle(p)}" data-agent-id="${esc(job.id)}" data-flip-id="job-${esc(job.id)}" aria-label="${esc(title + ", " + (f.label || "État inconnu"))}">
    ${mascotHtml(p)}${projectChip(p)}<span class="agent-history-spec" title="${esc(title)}">${esc(title)}</span>${taskStatusBadge(job)}
    <span class="history-duration" aria-label="${esc("Durée : " + fmtDur(elapsed(job)))}">${icon("chrono")}<span data-elapsed="${esc(job.id)}">${esc(fmtDur(elapsed(job)))}</span></span>
    <span class="history-tokens">${icon("tokens")}${Number.isFinite(f.tokens) ? esc(fmtTok(f.tokens)) + " tokens" : "Non mesurés"}</span>
    <span class="history-session" title="${esc(job.claudeSession?.name || job.claudeSession?.id || "Session non renseignée")}">${esc(job.claudeSession?.name || job.claudeSession?.id || "—")}</span></button>`;
}
function historyTokenTotal(dayJobs) {
  const measured = dayJobs.filter((job) => Number.isFinite(facts(job).tokens));
  const total = measured.reduce((sum, job) => sum + facts(job).tokens, 0);
  return measured.length === dayJobs.length ? fmtTok(total) + " tokens" : measured.length ? fmtTok(total) + " tokens mesurés · total incomplet" : "Tokens non mesurés";
}
function historyDay(value) {
  const date = new Date(value), today = new Date(), yesterday = new Date(); yesterday.setDate(today.getDate() - 1);
  if (!Number.isFinite(date.getTime())) return {key:"unknown", label:"Date inconnue"};
  return {key:date.toDateString(), label:date.toDateString() === today.toDateString() ? "Aujourd’hui" : date.toDateString() === yesterday.toDateString() ? "Hier" : date.toLocaleDateString("fr-FR", {day:"numeric", month:"long", year:"numeric"})};
}
function renderHistory() {
  if (currentTab !== "historique") return;
  const focusedId = document.activeElement?.closest("#historyPanel [data-agent-id]")?.dataset.agentId;
  const focusedFilter = document.activeElement?.closest("[data-history-filter]")?.dataset.historyFilter;
  const focusedState = document.activeElement?.closest("[data-history-state]")?.dataset.historyState;
  const states = [["review", "Vérif. Claude"], ["merged", "Fusionnées"], ["failed", "Interrompues"], ["closed", "Closes"]];
  const filterChanged = setHtml($("historyFilters"), `<div class="history-filter-group" role="group" aria-label="Filtrer par projet"><span class="history-filter-label">Projet</span><button class="btn" data-history-filter="" aria-pressed="${esc(historyFilter === null)}">Tous</button>` + projectGroups().filter((p) => p.jobs.some((j) => !isActive(j))).map((p) => projectChip(p, {filter:"history-filter", selected:historyFilter, mascot:true})).join("") + `</div><div class="history-filter-group" role="group" aria-label="Filtrer par état"><span class="history-filter-label">État</span><button class="btn" data-history-state="" aria-pressed="${esc(historyStateFilter === null)}">Tous</button>${states.map(([key,label]) => `<button class="btn" data-history-state="${key}" aria-pressed="${esc(historyStateFilter === key)}">${esc(label)}</button>`).join("")}</div>`);
  const at = (job) => job.updatedAt || facts(job).endedAt || job.createdAt;
  const recent = jobs.filter((j) => !isActive(j) && (historyFilter === null || jobProject(j).key === historyFilter) && (historyStateFilter === null || facts(j).group === historyStateFilter)).sort((a,b) => (Date.parse(at(b)) || 0) - (Date.parse(at(a)) || 0));
  const days = new Map();
  for (const j of recent) {
    const day = historyDay(j.updatedAt || facts(j).endedAt || j.createdAt);
    if (!days.has(day.key)) days.set(day.key, {label:day.label, jobs:[]});
    days.get(day.key).jobs.push(j);
  }
  const changed = withFlip($("recentAgents"), () => setHtml($("recentAgents"), [...days.values()].map((day) => `<section aria-label="${esc(day.label)}"><h3 class="history-day"><span>${esc(day.label)}</span><span class="history-day-tokens">${icon("tokens")}${esc(historyTokenTotal(day.jobs))}</span></h3>${day.jobs.map(historyRowHtml).join("")}</section>`).join("") || `<p class="note">${historyFilter !== null || historyStateFilter !== null ? "Aucune tâche pour ces filtres." : "Aucune tâche dans l’historique."}</p>`));
  if (changed && focusedId !== undefined) refocus([...$("recentAgents").querySelectorAll("[data-agent-id]")].find((el) => el.dataset.agentId === focusedId) || $("historyTab"));
  if (filterChanged && focusedFilter !== undefined) refocus([...$("historyFilters").querySelectorAll("[data-history-filter]")].find((el) => el.dataset.historyFilter === focusedFilter));
  if (filterChanged && focusedState !== undefined) refocus([...$("historyFilters").querySelectorAll("[data-history-state]")].find((el) => el.dataset.historyState === focusedState));
}
$("historyFilters").addEventListener("click", (event) => {
  const button = event.target.closest("[data-history-filter]");
  if (button) { historyFilter = button.dataset.historyFilter || null; renderHistory(); }
  const state = event.target.closest("[data-history-state]");
  if (state) { historyStateFilter = state.dataset.historyState || null; renderHistory(); }
});
$("recentAgents").addEventListener("click", (event) => {
  const card = event.target.closest("[data-agent-id]");
  if (card) navigate({job:card.dataset.agentId, from:card});
});
$("agents").addEventListener("click", (event) => {
  const card = event.target.closest("[data-agent-id]");
  if (!card) return;
  navigate({job:card.dataset.agentId, from:card});
  if (!mobile()) $("detail").scrollIntoView?.({block:"nearest"});
});
registerView({id:"history", tab:"historique", render:renderHistory, deps:["jobs", "nav"], root:() => $("historyPanel"), clocks:{
  "data-elapsed":elapsedClockText,
}});
