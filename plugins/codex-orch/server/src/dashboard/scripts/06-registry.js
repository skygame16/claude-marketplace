// View registry: dependencies, deferred hidden renders and view-owned clocks.
const views = new Map(), clockAttributes = new Set();
let renderedViewTab = currentTab, flushingViews = false;

// root scopes clock queries to the view; visible also supports the detail panel.
function registerView({id, tab, render, deps = [], clocks = {}, root, visible}) {
  if (views.has(id)) throw new Error("Vue déjà enregistrée : " + id);
  for (const attr of Object.keys(clocks)) {
    if (!/^data-[a-z][a-z0-9-]*$/.test(attr)) throw new Error("Attribut d'horloge invalide : " + attr);
    clockAttributes.add(attr);
  }
  views.set(id, {tab, render, deps, clocks, root, visible, dirty:true});
}

const viewVisible = (view) => (!view.tab || view.tab === currentTab) && (!view.visible || view.visible());
function updateViewClocks(view) {
  if (!Object.keys(view.clocks).length) return;
  const root = view.root ? view.root() : view.tab ? $(TABS.find((tab) => tab.key === view.tab)?.panel) : document;
  for (const [attr, text] of Object.entries(view.clocks)) {
    root?.querySelectorAll("[" + attr + "]").forEach((el) => {
      const value = text(el);
      if (value !== undefined && el.textContent !== value) el.textContent = value;
    });
  }
}

function invalidate(dep) {
  for (const view of views.values()) if (view.deps.includes(dep)) view.dirty = true;
  if (flushingViews) return;
  flushingViews = true;
  try {
    for (const view of views.values()) {
      if (!viewVisible(view)) continue;
      if (view.dirty) { view.dirty = false; view.render(); }
      if (dep === "clock" || dep === "nav") updateViewClocks(view);
    }
  } finally { flushingViews = false; }
}

// Called by the tab chrome, keeping navigation and its focus/hash handlers intact.
function syncViewNavigation() {
  if (renderedViewTab === currentTab) return;
  renderedViewTab = currentTab;
  invalidate("nav");
  motionTab($(TABS.find((tab) => tab.key === currentTab).panel));
}

// The same declarations drive in-place updates and setHtml's stable render key.
function clockRenderKey(html) {
  if (!clockAttributes.size) return html;
  const text = new RegExp('((?:' + [...clockAttributes].join('|') + ')="[^"]*"[^>]*>)[^<]*', 'g');
  return html.replace(text, "$1");
}
function elapsedClockText(el) {
  const job = jobs.find((j) => j.id === el.dataset.elapsed) || (detail?.id === el.dataset.elapsed ? detail : null);
  return job ? fmtDur(elapsed(job)) : undefined;
}
