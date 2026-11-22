// 40-activity: scripts; globals: renderActivityIndicator.
function renderActivityIndicator() {
  const active = jobs.filter(isActive), count = active.length;
  // Au repos, la section « Agents au travail » le dit déjà : pas de pastille en double.
  $("activityIndicator").hidden = !count;
  $("activityIndicator").className = "activity-indicator" + (count ? " is-active" : "");
  $("activityIndicator").setAttribute("aria-label", `${count ? "En cours · " + count + " / " + (meta.maxParallel ?? "—") + " agents actifs" : "Au repos · Aucun agent actif"} · Voir les agents au travail`);
  setHtml($("activityIndicator"), `<span class="activity-dot" aria-hidden="true"></span><span class="mascot-stack" aria-hidden="true">${count ? active.slice(0, 4).map((j) => mascotHtml(jobProject(j))).join("") : mascotHtml({}, true)}${count > 4 ? `<span class="mascot-overflow">+${esc(count - 4)}</span>` : ""}</span><span class="activity-copy"><strong>${count ? "En cours" : "Au repos"}</strong><span class="activity-separator" aria-hidden="true">·</span><span>${count ? esc(count) + " / " + esc(meta.maxParallel ?? "—") + " agents actifs" : "Aucun agent actif"}</span></span>`);
}
$("activityIndicator").addEventListener("click", () => {
  selectTab("direct"); $("agents").scrollIntoView?.({block:"start"}); refocus($("agentsTitle"));
});
registerView({id:"activityIndicator", render:renderActivityIndicator, deps:["jobs"]});

