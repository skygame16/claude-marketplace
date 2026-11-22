// 88-projects-list: scripts; globals: PROJECT_FILTERS, PROJECT_GROUPS, projectView, projectJobGroup, projectJobState, projectJobBadge, projectJobs, projectRowHtml, projectSessionHtml, projectActivityHtml, projectStateBar, projectHtml, projectCost, costLabel, costTitle, costSummary, renderList.
const PROJECT_FILTERS = [["all", "Tout"], ["active", "En cours"], ["review", "Vérif. Claude"], ["merged", "Fusionnées"], ["discarded", "Abandonnées"], ["failures", "Échecs/interrompues"], ["cancelled", "Annulées"]];
const PROJECT_GROUPS = [["active", "En cours"], ["review", "Vérif. Claude"], ["failures", "Échecs/interrompues"], ["merged", "Fusionnées"], ["discarded", "Abandonnées"], ["cancelled", "Annulées"]];
function projectView(key) {
  if (!projectViews.has(key)) projectViews.set(key, {filter:"all", mode:"state"});
  return projectViews.get(key);
}
function projectJobGroup(job) {
  const group = facts(job).group;
  if (group === "live" || isActive(job)) return "active";
  if (group === "review" || needsReview(job)) return "review";
  if (group === "merged") return "merged";
  return group === "closed" && ["discarded", "cancelled"].includes(job.state) ? job.state : "failures";
}
function projectJobState(job) {
  return facts(job).fixing ? "fixing" : isStale(job) ? "stale" : needsReview(job) ? "done" : Object.hasOwn(LABEL, job.state) ? job.state : "stale";
}
function projectJobBadge(job) {
  const state = projectJobState(job), label = facts(job).label || LABEL[state];
  return `<span class="badge s-${esc(state)}" title="${esc(needsReview(job) ? reviewExplanation() : "Géré par Claude / Codex")}">${icon(STATE_ICONS[state] || "alert")}${esc(label)}${logo("claude", 16)}</span>`;
}
function projectJobs(p) {
  const filter = projectView(p.key).filter;
  return p.jobs.filter((job) => (filter === "all" || projectJobGroup(job) === filter) && (!taskFilter || projectJobGroup(job) === (taskFilter === "active" ? "active" : "review")));
}
function projectRowHtml(job) {
  const state = projectJobState(job), tokens = facts(job).tokens;
  return `<button class="agent-history-row project-event" style="${projectStyle(jobProject(job))}" data-id="${esc(job.id)}" aria-pressed="${esc(selected === job.id)}"><span class="timeline-dot state-${esc(state)}" aria-hidden="true"></span><span class="project-event-copy"><span class="title" title="${esc(job.spec)}">${esc(job.title || job.spec)}</span><span class="project-event-metrics"><span title="Lancée le">${icon("calendar")}${esc(fmtDay(job.createdAt))}</span><span title="Heure de lancement">${icon("clock")}${esc(fmtHour(job.createdAt))}</span><span>${icon("chrono")}<span data-elapsed="${esc(job.id)}">${esc(fmtDur(elapsed(job)))}</span></span><span>${icon("tokens")}${tokens == null ? "Tokens non mesurés" : esc(fmtTok(tokens)) + " tokens"}</span>${job.closeReason ? `<span class="close-reason" title="${esc(job.closeReason)}">${icon(job.state === "merged" ? "check" : "ban")}${esc(job.closeReason)}</span>` : ""}<span>${logo("claude", 16)}${job.claudeSession?.name ? `Session Claude « ${esc(job.claudeSession.name)} »` : "Session Claude non identifiée"}</span></span></span>${projectJobBadge(job)}</button>`;
}
function projectSessionHtml(session) {
  const decision = session.awaitsUser === true, busy = session.active === true && session.status === "busy";
  const state = decision ? "À toi" : busy ? "Claude travaille" : session.active === true ? "Claude disponible" : "Claude inactive";
  const note = decision ? sessionDecision(session) : busy ? "" : session.recap || session.lastAssistantText;
  return `<div class="session-item"><div class="session-row" tabindex="-1" data-session-id="${esc(session.sessionId)}">${logo("claude", 16)}<span class="session-name">${esc(session.name || "Sans nom")}</span>${modelChip(session.model, "claude")}<span class="session-status ${decision ? "decision" : busy ? "busy" : "idle"}">${decision ? '<span class="decision-light" aria-hidden="true"></span>' : ""}${esc(state)}</span>${session.jobCount > 0 ? `<span class="session-info">${esc(session.jobCount)} ${session.jobCount === 1 ? "tâche" : "tâches"}</span>` : ""}</div>${note ? `<p class="session-note${decision ? " session-question" : ""}" title="${esc(note)}">${esc(note)}</p>` : ""}</div>`;
}
function projectActivityHtml(p) {
  const view = projectView(p.key), shown = projectJobs(p);
  if (view.mode === "chronology") {
    const days = new Map();
    for (const job of [...shown].sort((a,b) => (Date.parse(b.updatedAt || b.createdAt) || 0) - (Date.parse(a.updatedAt || a.createdAt) || 0))) {
      const day = historyDay(job.updatedAt || facts(job).endedAt || job.createdAt);
      if (!days.has(day.key)) days.set(day.key, {label:day.label, jobs:[]});
      days.get(day.key).jobs.push(job);
    }
    return [...days.values()].map((day) => `<section class="project-day"><h4>${esc(day.label)} · ${esc(day.jobs.length)}</h4><div class="project-events">${day.jobs.map(projectRowHtml).join("")}</div></section>`).join("") || '<p class="note">Aucune tâche pour ce filtre.</p>';
  }
  return PROJECT_GROUPS.map(([key, label]) => {
    const group = shown.filter((job) => projectJobGroup(job) === key), count = group.length;
    if (!count) return "";
    const control = JSON.stringify([p.key, key]), open = projectGroupDisclosure.get(control) !== false;
    return `<details class="project-job-group group-${esc(key)}" data-project-group="${esc(control)}" data-job-group="${esc(key)}"${open ? " open" : ""}><summary data-project-control="${esc(control)}" aria-expanded="${esc(open)}">${logo("claude", 16)}${esc(label)}<span class="group-count">${esc(count)}</span></summary><div class="project-events">${group.map(projectRowHtml).join("")}</div></details>`;
  }).join("") || '<p class="note">Aucune tâche pour ce filtre.</p>';
}
function projectStateBar(p) {
  const counts = new Map();
  for (const job of p.jobs) {
    const state = projectJobState(job), entry = counts.get(state) || {count:0, label:facts(job).label || LABEL[state]};
    entry.count++;
    counts.set(state, entry);
  }
  if (!p.jobs.length) return "";
  const description = [...counts.values()].map(({label, count}) => label + " : " + count).join(" · ");
  return `<div class="project-state-bar" role="img" aria-label="${esc("Répartition des " + p.jobs.length + " tâches — " + description)}">${[...counts].map(([state, {count, label}]) => `<span class="state-segment state-${esc(state)}" style="flex-grow:${esc(count)}" title="${esc(label + " : " + count)}" aria-hidden="true"></span>`).join("")}</div>`;
}
function projectHtml(p, maxTokens = 1) {
  const cost = projectCost(p.jobs), tokens = cost.input + cost.output, open = projectDisclosure.get(p.key) === true, view = projectView(p.key);
  const working = p.jobs.filter(isActive).length, review = p.jobs.filter(needsReview).length, decisions = p.sessions.filter((session) => session.awaitsUser === true).length;
  const counter = (n, label, name, title = "", decision = false) => n ? `<span class="project-counter${decision ? " project-counter-decision" : ""}" aria-label="${esc(n + " " + label)}"${title ? ` title="${esc(title)}"` : ""}>${icon(name)}<b>${esc(n)}</b><span>${esc(label)}</span></span>` : "";
  const counters = counter(working, working === 1 ? "agent actif" : "agents actifs", "users") + counter(review, "Vérif. Claude", "eye", reviewExplanation()) + counter(p.sessions.length, p.sessions.length === 1 ? "session" : "sessions", "layers") + counter(decisions, "À toi", "person", "Claude attend ta réponse", true);
  const kind = ({rust:"Rust", node:"Node.js", python:"Python", dotnet:".NET", go:"Go", web:"Web", docs:"Documentation"})[p.kind] || "Projet";
  return `<details class="project" style="${projectStyle(p)}" data-project-key="${esc(p.key)}"${open ? " open" : ""}><summary aria-expanded="${esc(open)}"><span class="project-identity">${mascotHtml(p)}<span class="project-identity-copy"><h3>${esc(p.name)}</h3><span class="project-kind">${kindIcon(p.kind)}${esc(kind)}</span></span><span class="project-disclosure" aria-hidden="true">${icon("chevron-down")}</span></span><span class="project-counters">${counters || '<span class="project-idle">Rien en cours</span>'}</span><span class="project-last-activity">${icon("clock")}Dernière activité ${p.at ? `<time datetime="${esc(new Date(p.at).toISOString())}" data-project-activity="${esc(p.at)}">${esc(fmtTime(p.at))}</time>` : "inconnue"}</span><span class="project-token-row"><span>Tokens · 7 j</span><span class="token-track" aria-hidden="true"><span style="width:${esc(Math.min(100, tokens / Math.max(1, maxTokens) * 100))}%"></span></span><strong title="${esc(costTitle(cost))}">${esc(fmtTok(tokens))}</strong></span></summary>
    <div class="project-detail"><p class="project-root mono">${esc(p.root || "—")}<button class="btn project-rename" data-project-rename="${esc(p.key)}" data-project-control="${esc(JSON.stringify([p.key,"rename"]))}" aria-label="${esc("Renommer le projet " + p.name)}">${icon("pencil")}Renommer</button></p>
    ${projectStateBar(p)}<div class="project-state-filters" role="group" aria-label="Filtrer les tâches par état">${PROJECT_FILTERS.map(([key,label]) => `<button class="btn" data-project-state="${esc(p.key)}" data-state-filter="${esc(key)}" data-project-control="${esc(JSON.stringify([p.key,"filter",key]))}" aria-pressed="${esc(view.filter === key)}">${key === "review" ? logo("claude",16) : ""}${esc(label)} <span>${esc(key === "all" ? p.jobs.length : p.jobs.filter((job) => projectJobGroup(job) === key).length)}</span></button>`).join("")}</div>
    ${p.sessions.length ? `<h4>Sessions Claude <span class="group-count">${esc(p.sessions.length)}</span></h4><div class="session-list">${p.sessions.map(projectSessionHtml).join("")}</div>` : ""}
    <div class="project-view-modes" role="group" aria-label="Présentation de l'activité">${[["state","Par état"],["chronology","Chronologie"]].map(([key,label]) => `<button class="btn" data-project-mode="${esc(p.key)}" data-mode="${esc(key)}" data-project-control="${esc(JSON.stringify([p.key,"mode",key]))}" aria-pressed="${esc(view.mode === key)}">${icon(key === "chronology" ? "clock" : "layers")}${esc(label)}</button>`).join("")}</div>
    <div class="project-activity">${projectActivityHtml(p)}</div></div>
  </details>`;
}
function projectCost(projectJobs) {
  const since = Date.now() - 7 * 86400000;
  return projectJobs.filter((j) => Date.parse(j.createdAt) >= since && Date.parse(j.createdAt) <= Date.now()).reduce((total, j) => {
    const number = (n) => typeof n === "number" && Number.isFinite(n) ? Math.max(0, n) : 0;
    total.input += number(j.usage?.input_tokens); total.cache += number(j.usage?.cached_input_tokens); total.output += number(j.usage?.output_tokens); total.count++; total.incomplete ||= facts(j).tokens === null || j.usageIncomplete === true;
    return total;
  }, {input:0, cache:0, output:0, count:0, incomplete:false});
}
function costLabel(cost) { return `Consommation 7 j : ${cost.incomplete ? "tokens ChatGPT non mesurés" : fmtTok(cost.input + cost.output) + " tokens ChatGPT"} · ${cost.count} ${cost.count === 1 ? "tâche" : "tâches"}`; }
function costTitle(cost) { return `${cost.incomplete ? "Total partiel : certains tokens non mesurés (7 j). " : ""}Entrée : ${cost.input.toLocaleString("fr-FR")} · dont cache : ${cost.cache.toLocaleString("fr-FR")} · sortie : ${cost.output.toLocaleString("fr-FR")}`; }
function costSummary() {
  const total = projectCost(jobs);
  return `<div class="cost-summary" title="${esc(costTitle(total))}">${esc(costLabel(total))}</div>`;
}
function renderList() {
  const focused = document.activeElement?.closest("#list [data-id], #list [data-closed-project], #list [data-session-id]");
  const focusedId = focused?.dataset.id, focusedProject = focused?.dataset.closedProject, focusedSession = focused?.dataset.sessionId;
  const disclosureFocus = document.activeElement?.closest("[data-project-key]")?.dataset.projectKey;
  const inactiveFocused = document.activeElement?.id === "inactiveSummary";
  const control = document.activeElement?.closest("#list [data-project-control]")?.dataset.projectControl;
  const groups = projectGroups().filter((p) => (projectFilter === null || p.key === projectFilter) && (!taskFilter || p.jobs.some((j) => taskFilter === "active" ? isActive(j) : needsReview(j))));
  const current = groups.filter((p) => p.active);
  const inactive = groups.filter((p) => !current.includes(p));
  const maxTokens = Math.max(1, ...projectGroups().map((p) => { const cost = projectCost(p.jobs); return cost.input + cost.output; }));
  const changed = setHtml($("list"), (groups.length
    ? current.map((p) => projectHtml(p, maxTokens)).join("") + (inactive.length ? `<details class="inactive-projects" id="inactiveProjects"${inactiveExpanded ? " open" : ""}><summary id="inactiveSummary">Projets inactifs (${esc(inactive.length)})</summary><div class="project-grid">${inactive.map((p) => projectHtml(p, maxTokens)).join("")}</div></details>` : "")
    : `<div class="empty">${icon("stack")}<strong>Aucun projet</strong>Les sessions et les tâches apparaîtront ici.</div>`));
  if (!changed) return;
  const summary = [...$("list").querySelectorAll("[data-project-key]")].find((el) => el.dataset.projectKey === disclosureFocus)?.querySelector("summary");
  if (focusedId !== undefined) refocus([...$("list").querySelectorAll("[data-id]")].find((el) => el.dataset.id === focusedId) || summary);
  if (focusedProject !== undefined) refocus([...$("list").querySelectorAll("[data-closed-project]")].find((el) => el.dataset.closedProject === focusedProject) || summary);
  if (focusedSession !== undefined) refocus([...$("list").querySelectorAll("[data-session-id]")].find((el) => el.dataset.sessionId === focusedSession) || summary);
  if (inactiveFocused) refocus($("inactiveSummary"));
  if (control !== undefined) refocus([...$("list").querySelectorAll("[data-project-control]")].find((el) => el.dataset.projectControl === control) || summary);
  if (!focused && disclosureFocus && control === undefined) refocus([...$("list").querySelectorAll("[data-project-key]")].find((el) => el.dataset.projectKey === disclosureFocus)?.querySelector("summary"));
}
// L'événement toggle ne remonte pas : on l'écoute en phase de capture, une seule fois.
$("list").addEventListener("toggle", (event) => {
  const panel = event.target;
  if (panel.isConnected === false) return;
  if (panel?.dataset?.decisionKey !== undefined) { rememberDecision(panel); }
  else if (panel?.dataset?.projectGroup !== undefined) {
    projectGroupDisclosure.set(panel.dataset.projectGroup, panel.open);
    panel.querySelector?.("summary")?.setAttribute("aria-expanded", String(panel.open));
  }
  else if (panel?.dataset?.projectKey !== undefined) {
    if (panel.open === (projectDisclosure.get(panel.dataset.projectKey) === true)) return;
    navigate({project:panel.open ? panel.dataset.projectKey : null, from:panel.querySelector("summary")});
  }
  else if (panel?.id === "inactiveProjects") inactiveExpanded = panel.open;
}, true);
registerView({id:"projects", tab:"direct", render:renderList, deps:["jobs", "overview", "nav"], root:() => $("list"), clocks:{
  "data-elapsed":elapsedClockText,
  "data-project-activity":(el) => fmtTime(Number(el.dataset.projectActivity)),
  "data-decision-since":(el) => waitingSince(el.dataset.decisionSince),
}});

