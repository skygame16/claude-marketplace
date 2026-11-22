// 86-live-stats: scripts; globals: renderAttention, renderStats.
function renderAttention() {
  const items = attentionItems(), focused = document.activeElement?.closest("#attention [data-attention-id]")?.dataset.attentionId;
  $("attention").hidden = !items.length;
  $("attentionHeading").hidden = !items.length;
  const status = `${items.length} ${items.length === 1 ? "décision t'attend" : "décisions t'attendent"}`;
  if ($("attentionStatus").textContent !== status) $("attentionStatus").textContent = status;
  const changed = setHtml($("attentionList"), items.map((item) => decisionHtml(item)).join(""));
  if (changed && focused !== undefined) refocus([...$("attentionList").querySelectorAll("[data-attention-id]")].find((el) => el.dataset.attentionId === focused) || $("attentionList").querySelector?.("summary") || $("agentsTitle"));
}
$("attentionList").addEventListener("toggle", (event) => rememberDecision(event.target), true);
$("attentionStats").addEventListener("click", () => {
  selectTab("direct"); $("headerMenu").open = false; $("attention").scrollIntoView?.({block:"start"});
  refocus($("attentionList").querySelector?.("summary"));
});
function renderStats() {
  const focused = document.activeElement?.id;
  const active = jobs.filter((j) => isActive(j)).length;
  const attention = attentionItems(), review = jobs.filter((j) => facts(j).group === "review").length;
  const changed = setHtml($("stats"), `<button class="stat-pill" id="activeJobs" aria-pressed="${esc(taskFilter === "active")}" title="Tâches en file ou en cours">${esc(active)}/${esc(meta.maxParallel ?? "?")} en cours</button>` +
    (review ? `<button class="stat-pill review" id="reviewJobs" aria-pressed="${esc(taskFilter === "review")}" title="${esc(reviewExplanation())}">${logo("claude", 16)}${esc(review)} Vérif. Claude</button>` : ""));
  $("attentionStats").hidden = !attention.length;
  $("attentionStats").setAttribute("aria-label", `À toi : ${attention.length} ${attention.length === 1 ? "décision" : "décisions"}`);
  setHtml($("attentionStats"), attention.length ? `<span class="decision-light" aria-hidden="true"></span>À toi : ${esc(attention.length)}` : "");
  if (!attention.length && focused === "attentionStats") refocus($("activityIndicator"));
  if (changed && ["activeJobs", "reviewJobs"].includes(focused)) refocus($(focused));
}
registerView({id:"attention", tab:"direct", render:renderAttention, deps:["overview"], root:() => $("attention"), clocks:{
  "data-decision-since":(el) => waitingSince(el.dataset.decisionSince),
}});
registerView({id:"stats", render:renderStats, deps:["jobs", "overview", "nav"]});
