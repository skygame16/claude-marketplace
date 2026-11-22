// 80-live: scripts; globals: waitingLabel, awaitsDecision, sessionDecision, attentionItems, decisionHtml, rememberDecision, waitingSince, robotSvg, agentStateLabel, agentBadgeHtml, agentCardHtml, agentHistoryHtml, renderAgents, reviewWaitMessage, reviewCardHtml.
// Ce que la session attend de l'utilisateur, en clair.
function waitingLabel(waitingFor) {
  const raw = String(waitingFor || "");
  if (/permission|approv|authori/i.test(raw)) return "autorisation à valider";
  if (!raw || /input|question|answer/i.test(raw)) return "réponse à donner";
  return raw;
}
// Le serveur décide si une réponse est attendue, y compris après une fin de tour.
const awaitsDecision = (s) => s.awaitsUser === true;
const sessionDecision = (s) => s.pendingAsk || s.lastAssistantText || (s.waitingFor ? waitingLabel(s.waitingFor) : "Claude attend ta réponse.");
function attentionItems() {
  return sessions().filter(awaitsDecision).map((s) => ({
    kind:"session", id:s.sessionId, name:s.name || "Sans nom", project:s.project, at:s.lastActivityAt || s.startedAt,
    decision:true, label:"Décision à prendre", ask:sessionDecision(s), recap:s.recap || "",
  }))
    .sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0));
}
function decisionHtml(item, scope = "live") {
  const key = scope + ":" + item.id, open = expandedDecisions.has(key);
  return `<details class="attention-item" data-decision-key="${esc(key)}"${open ? " open" : ""}><summary class="attention-row" data-attention-id="${esc(item.id)}" data-attention-kind="session" data-project-control="${esc(key)}" aria-expanded="${esc(open)}"><span class="decision-light" aria-hidden="true"></span><span class="attention-question" title="${esc(item.ask)}">${esc(item.ask)}</span>${mascotHtml(item.project)}<span class="decision-session" title="${esc(item.name)}">${esc(item.name)}</span><span class="decision-age" data-decision-since="${esc(item.at || "")}">${esc(waitingSince(item.at))}</span></summary><div class="decision-body"><p class="decision-question">${esc(item.ask)}</p><p class="decision-instruction">Réponds dans la session Claude « ${esc(item.name)} ».</p>${projectChip(item.project)}${item.recap ? `<h4>Résumé de Claude</h4><p class="decision-recap">${esc(item.recap)}</p>` : ""}</div></details>`;
}
function rememberDecision(panel) {
  const key = panel?.dataset?.decisionKey;
  if (key === undefined) return;
  if (panel.open) expandedDecisions.add(key); else expandedDecisions.delete(key);
  panel.querySelector?.("summary")?.setAttribute("aria-expanded", String(panel.open));
}
function waitingSince(at) {
  const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(at)) / 60000));
  if (!Number.isFinite(minutes)) return "depuis une durée inconnue";
  return minutes < 60 ? "depuis " + minutes + " min" : minutes < 1440 ? "depuis " + Math.floor(minutes / 60) + " h" : "depuis " + Math.floor(minutes / 1440) + " j";
}
function robotSvg(state) {
  const tone = ({running:"live", fixing:"live", done:"ok", merged:"ok", failed:"error", timeout:"error", cancelled:"error", quota:"quota"})[state] || "muted";
  const eyes = state === "sleeping" ? '<path d="M14 25h5m6 0h5"/>' : '<g class="robot-eyes"><circle cx="16" cy="25" r="2" fill="currentColor"/><circle cx="28" cy="25" r="2" fill="currentColor"/></g>';
  return `<svg class="agent-robot robot-${esc(tone)}" width="44" height="44" viewBox="0 0 44 44" aria-hidden="true"><path d="M22 14V9M6 24H3v7h3m32-7h3v7h-3"/><circle class="robot-antenna" cx="22" cy="6" r="3" fill="currentColor"/><rect x="6" y="14" width="32" height="25" rx="8"/>${eyes}<path d="M17 33h10"/></svg>`;
}
const agentStateLabel = (j) => facts(j).label || "État inconnu";
function agentBadgeHtml(job) {
  const f = facts(job), state = f.group === "review" ? "done" : f.fixing ? "fixing" : job.state;
  return `<span class="badge s-${esc(state)}" title="${esc(f.group === "review" ? reviewExplanation(job) : "Géré par Claude / Codex")}">${icon(STATE_ICONS[state] || "pause")}${esc(agentStateLabel(job))}</span>`;
}
function agentCardHtml(j) {
  const activity = j.lastEvent || "En attente du premier événement…";
  const p = jobProject(j), f = facts(j);
  return `<button class="agent-card" style="${projectStyle(p)}" data-agent-id="${esc(j.id)}" data-flip-id="job-${esc(j.id)}" aria-label="${esc("Agent : " + (j.title || j.spec) + ", " + agentStateLabel(j))}">
    <span class="agent-heading">${mascotHtml(p)}${projectChip(p)}${agentBadgeHtml(j)}</span>
    <span class="agent-title" title="${esc(j.spec)}">${esc(j.title || j.spec)}</span>
    <span class="agent-activity" title="${esc(activity)}">${esc(activity)}</span>
    <span class="agent-footer"><span title="Durée">${icon("chrono")}<span data-clock="${esc(j.id)}">${esc(fmtClock(elapsed(j)))}</span></span><span title="Tokens consommés">${icon("tokens")}${f.tokens == null ? "Tokens non mesurés" : esc(fmtTok(f.tokens)) + " tokens"}</span><span>${modelChip(j.model || j.requestedModel)}</span>${j.effort ? effortGauge(j.effort, true) : `<span>${icon("gauge")}Effort non renseigné</span>`}</span>
  </button>`;
}
function agentHistoryHtml(j) {
  const p = jobProject(j), tokens = facts(j).tokens;
  return `<button class="agent-history-row" style="${projectStyle(p)}" data-agent-id="${esc(j.id)}" data-flip-id="job-${esc(j.id)}" aria-label="${esc("Agent : " + (j.title || j.spec) + ", " + agentStateLabel(j))}">${mascotHtml(p)}${projectChip(p)}<span class="agent-history-spec" title="${esc(j.spec)}">${esc(j.title || j.spec)}</span>${badge(j.state, j)}<span class="history-duration">${icon("chrono")}<span data-elapsed="${esc(j.id)}">${esc(fmtDur(elapsed(j)))}</span></span><span class="history-tokens">${icon("tokens")}${tokens === null ? "Tokens non mesurés" : esc(fmtTok(tokens)) + " tokens"}</span>${needsReview(j) && j.state !== "done" ? `<span class="agent-review" title="${esc(reviewExplanation(j))}">Vérif. Claude</span>` : ""}</button>`;
}
function renderAgents() {
  return withFlip($("agents"), () => {
    const focusedId = document.activeElement?.closest("#agents [data-agent-id]")?.dataset.agentId;
    const active = jobs.filter(isActive);
    $("agentsCount").textContent = active.length;
    const changed = setHtml($("activeAgents"), active.length ? active.map(agentCardHtml).join("") : `<div class="agent-empty">${mascotHtml({}, true)}Aucun agent au travail</div>`);
    const review = jobs.filter((job) => facts(job).group === "review");
    $("reviewAgentsCount").textContent = review.length;
    $("reviewAgentsPanel").hidden = !review.length;
    const reviewChanged = setHtml($("reviewAgents"), review.map(reviewCardHtml).join(""));
    if ((changed || reviewChanged) && focusedId !== undefined) refocus([...$("agents").querySelectorAll("[data-agent-id]")].find((el) => el.dataset.agentId === focusedId) || $("agentsTitle"));
    return changed || reviewChanged;
  });
}
function reviewWaitMessage(job) {
  if (facts(job).group !== "review") return "";
  const ended = Date.parse(facts(job).endedAt || job.updatedAt || job.createdAt);
  if (!Number.isFinite(ended) || Date.now() - ended <= 2 * 3600000) return "";
  const id = job.claudeSession?.id || job.claudeSession?.sessionId;
  const session = id ? sessions().find((s) => s.sessionId === id) : null;
  if (session?.active === true) return "";
  return `En attente — la session Claude « ${session?.name || job.claudeSession?.name || "qui l'a lancé"} » est inactive`;
}
function reviewCardHtml(job) {
  const waiting = reviewWaitMessage(job);
  return `<button class="agent-history-row" data-agent-id="${esc(job.id)}" data-flip-id="job-${esc(job.id)}" style="${projectStyle(jobProject(job))}" aria-label="${esc((job.title || job.spec) + ", " + agentStateLabel(job))}">${mascotHtml(jobProject(job))}${projectChip(jobProject(job))}<span class="review-task">${esc(job.title || job.spec)}${waiting ? `<small>${esc(waiting)}</small>` : ""}</span>${agentBadgeHtml(job)}</button>`;
}
registerView({id:"agents", tab:"direct", render:renderAgents, deps:["jobs", "overview"], root:() => $("agents"), clocks:{
  "data-clock":(el) => {
    const job = jobs.find((j) => j.id === el.dataset.clock);
    return job ? fmtClock(elapsed(job)) : undefined;
  },
}});
