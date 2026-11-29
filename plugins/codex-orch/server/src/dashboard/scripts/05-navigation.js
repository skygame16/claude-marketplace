// 05-navigation: owns tabs, project disclosure, detail, focus, history and modal behavior.
function readToken() {
  const h = new URLSearchParams(location.hash.slice(1)).get("t");
  try { if (h) localStorage.setItem("codex-orch-token", h); else return localStorage.getItem("codex-orch-token") || ""; } catch {}
  return h || "";
}
function navigationTab(tab) {
  // Les projets font partie de la vue En direct ; accepte les liens partagés « projets ».
  return tab === "projets" ? "direct" : TABS.some((item) => item.key === tab) ? tab : "direct";
}
function navigationHash() {
  const params = new URLSearchParams(location.hash.slice(1));
  return {tab:navigationTab(params.get("tab")), project:params.get("project"), job:params.get("job")};
}
let currentTab = navigationHash().tab, selected = null, detailOpen = false, returnTarget = null;
let navigationProject = null, projectReturnTarget = null, detailReturn = null;
let navigationLayout = mobile(), navigationStarted = false;
const navigationInert = new Map();
function navState() { return {tab:currentTab, project:navigationProject, job:detailOpen ? selected : null, from:returnTarget}; }

// Une origine est un élément, jamais un type d'onglet. Les attributs stables permettent
// de retrouver son remplaçant si un rafraîchissement a reconstruit la carte entre-temps.
function navigationTarget(element) {
  if (!element?.focus) return null;
  const scope = element.parentElement?.closest?.("[id]")?.id;
  const data = Object.entries(element.dataset || {});
  const parentData = Object.entries(element.parentElement?.dataset || {});
  return {element, id:element.id, scope, data, parentData, tag:element.tagName};
}
function navigationRefocus(target) {
  let element = target?.element;
  if (element?.isConnected === false) {
    const root = target.scope ? $(target.scope) : document;
    element = target.id ? $(target.id) : [...(root?.querySelectorAll?.("*") || [])]
      .find((item) => target.data.length
        ? target.data.every(([key, value]) => item.dataset?.[key] === value)
        : target.parentData.length && item.tagName === target.tag && target.parentData.every(([key, value]) => item.parentElement?.dataset?.[key] === value));
  }
  refocus(element || $(TABS.find((tab) => tab.key === currentTab).id));
}
function navigationModal() {
  const modal = mobile() && detailOpen, panel = $("detail");
  document.body?.classList.toggle("detail-open", modal);
  panel.setAttribute("data-mobile-open", String(detailOpen));
  panel.setAttribute("role", modal ? "dialog" : "region");
  if (modal) panel.setAttribute("aria-modal", "true"); else panel.removeAttribute?.("aria-modal");
  // Rend inertes tous les frères du détail et de ses ancêtres : aucun registre de
  // panneaux à maintenir, et aucun ancêtre du dialogue ne devient lui-même inert.
  if (modal) {
    for (let branch = panel; branch?.parentElement; branch = branch.parentElement) {
      for (const sibling of branch.parentElement.children) {
        if (sibling === branch || navigationInert.has(sibling)) continue;
        navigationInert.set(sibling, sibling.inert); sibling.inert = true;
      }
      if (branch.parentElement === document.body) break;
    }
  } else {
    for (const [element, inert] of navigationInert) element.inert = inert;
    navigationInert.clear();
  }
}
function navigationWriteHash(replace) {
  const params = new URLSearchParams(location.hash.slice(1));
  params.set("tab", currentTab);
  for (const [key, value] of [["project", navigationProject], ["job", detailOpen ? selected : null]]) {
    if (value == null) params.delete(key); else params.set(key, value);
  }
  const hash = "#" + params.toString();
  if (hash === location.hash) return;
  const method = replace ? "replaceState" : "pushState";
  if (globalThis.history?.[method]) globalThis.history[method](null, "", hash);
  else location.hash = hash;
}
function navigate(next = {}, options = {}) {
  navigationStarted = true;
  const previousTab = currentTab, previousJob = detailOpen ? selected : null;
  const tab = next.tab === undefined ? currentTab : navigationTab(next.tab);
  const project = Object.hasOwn(next, "project") ? next.project || null : navigationProject;
  const projectChanged = project !== navigationProject;
  const job = Object.hasOwn(next, "job") ? next.job || null : tab !== currentTab ? null : previousJob;
  const closing = previousJob !== null && job === null;
  const origin = detailReturn;
  currentTab = tab;
  if (projectChanged || options.force) {
    navigationProject = project;
    projectDisclosure.clear();
    if (project !== null) {
      projectDisclosure.set(project, true);
      const group = projectGroups().find((item) => item.key === project);
      if (!group || !group.active) inactiveExpanded = true;
    }
    if (next.from) projectReturnTarget = navigationTarget(next.from);
  }
  if (Object.hasOwn(next, "filter")) { projectFilter = next.filter || null; taskFilter = null; }
  if (job !== previousJob || options.force) {
    selected = job; detailOpen = job !== null; detail = null;
    if (job !== null) {
      returnTarget = next.from || null; detailReturn = navigationTarget(returnTarget);
    } else { returnTarget = null; detailReturn = null; }
  }
  if (options.persist !== false) navigationWriteHash(options.replace === true);
  if (projectChanged || Object.hasOwn(next, "filter") || options.force) renderList();
  renderTabs();
  if (previousTab !== currentTab || options.force) {
    if (currentTab === "historique") renderHistory();
    if (currentTab === "consommation") renderConsumption();
  }
  if (job !== previousJob || options.force) renderDetail();
  navigationModal();
  if (job !== null && (job !== previousJob || options.force)) {
    if (mobile()) refocus($("backDetail"));
    loadDetail();
  } else if (closing) navigationRefocus(previousTab === currentTab ? origin : null);
  return navState();
}
function back() {
  if (detailOpen) return navigate({job:null}, {replace:true});
  if (navigationProject !== null) {
    const target = projectReturnTarget;
    navigate({project:null}, {replace:true}); navigationRefocus(target);
  }
  return navState();
}
// Compatibilité avec les appelants existants ; toute transition passe ici.
function expandProject(project, from) { return navigate({project, from}); }
function navigationFromHash() {
  if (localMode) {
    const nextToken = readToken();
    if (nextToken && nextToken !== token) { location.reload(); return; }
  }
  const next = navigationHash();
  const samePlanTab = currentTab === "plan" && next.tab === "plan";
  navigate(next, {persist:false});
  if (samePlanTab) refreshPlan();
}
globalThis.addEventListener?.("hashchange", navigationFromHash);
globalThis.addEventListener?.("popstate", navigationFromHash);
globalThis.addEventListener?.("resize", () => {
  if (mobile() === navigationLayout) return;
  navigationLayout = mobile(); navigationModal();
  if (navigationLayout && detailOpen) refocus($("backDetail"));
});
globalThis.addEventListener?.("keydown", (event) => {
  if (event.key === "Escape" && (detailOpen || navigationProject !== null)) {
    event.preventDefault(); back(); return;
  }
  if (event.key !== "Tab" || !detailOpen || !mobile()) return;
  const targets = [...$("detail").querySelectorAll('button:not(:disabled), summary, a[href], [tabindex="0"]')]
    .filter((element) => element.getClientRects().length);
  const first = targets[0], last = targets.at(-1), active = document.activeElement;
  if (!targets.length) { event.preventDefault(); refocus($("backDetail")); }
  else if (!targets.includes(active) || event.shiftKey && active === first || !event.shiftKey && active === last) {
    event.preventDefault(); refocus(event.shiftKey ? last : first);
  }
});
// Les scripts suivants et leurs écouteurs doivent être installés avant le premier rendu.
Promise.resolve().then(() => { if (!navigationStarted) navigate(navigationHash(), {persist:false, force:true}); });
