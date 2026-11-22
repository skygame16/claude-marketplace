// 10-tabs: scripts; globals: renderTabs, selectTab.
function renderTabs() {
  $("list").hidden = currentTab !== "direct";
  for (const tab of TABS) {
    const selected = currentTab === tab.key;
    $(tab.panel).hidden = !selected;
    $(tab.id).setAttribute("aria-selected", String(selected)); $(tab.id).setAttribute("tabindex", selected ? "0" : "-1");
    const count = tab.key === "direct" ? jobs.filter(isActive).length : tab.key === "historique" ? jobs.filter((j) => !isActive(j)).length : null;
    // Reserve the final digit width while its visual counter is interpolated.
    $(tab.id).style?.setProperty("--counter-digits", String(count ?? 0).length);
    $(tab.id).setAttribute("aria-label", `${tab.label}${count === null ? "" : ` · ${count} ${tab.key === "direct" ? count === 1 ? "agent au travail" : "agents au travail" : count === 1 ? "tâche" : "tâches"}`}`);
    setHtml($(tab.id), `${icon(tab.icon)}<span>${esc(tab.label)}</span>${count === null ? "" : `<span class="tab-count" aria-hidden="true">${esc(count)}</span>`}`);
  }
  // Mobile : la barre d'onglets défile, l'onglet actif doit rester visible.
  const active = TABS.find((tab) => tab.key === currentTab);
  const nav = $("dashboardTabs"), el = active && $(active.id);
  if (el && nav.scrollWidth > nav.clientWidth && (el.offsetLeft < nav.scrollLeft || el.offsetLeft + el.offsetWidth > nav.scrollLeft + nav.clientWidth)) nav.scrollLeft = el.offsetLeft - 16;
  syncViewNavigation();
}
registerView({id:"tabs", render:renderTabs, deps:["jobs", "nav"]});
function selectTab(tab, persist = true) {
  return navigate({tab}, {persist});
}
$("dashboardTabs").addEventListener("click", (event) => {
  const tab = event.target.closest("[data-tab]"); if (tab) selectTab(tab.dataset.tab);
});
$("dashboardTabs").addEventListener("keydown", (event) => {
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
  event.preventDefault();
  const index = TABS.findIndex((tab) => tab.key === currentTab), step = event.key === "ArrowLeft" ? -1 : 1;
  const next = event.key === "Home" ? 0 : event.key === "End" ? TABS.length - 1 : (index + step + TABS.length) % TABS.length;
  selectTab(TABS[next].key); refocus($(TABS[next].id));
});

