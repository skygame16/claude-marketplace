// 95-projects-events: scripts; globals: none (event listeners).
$("list").addEventListener("click", async (e) => {
  const rename = e.target.closest("[data-project-rename]");
  if (rename) {
    const key = rename.dataset.projectRename, current = projectGroups().find((p) => p.key === key);
    const name = globalThis.prompt?.("Nouveau nom du projet (laisser vide pour reprendre le nom du dossier) :", current?.name || "");
    if (name == null) return;
    try {
      await api("/api/projects/name", {method:"POST", headers:{"content-type":"application/json"}, body:JSON.stringify({key, name})});
      await Promise.all([tick(), loadOverview()]);
    } catch (error) { toast("Échec du renommage : " + error.message); }
    return;
  }
  const state = e.target.closest("[data-project-state]");
  if (state) {
    if (PROJECT_FILTERS.some(([key]) => key === state.dataset.stateFilter)) projectView(state.dataset.projectState).filter = state.dataset.stateFilter;
    renderList(); return;
  }
  const mode = e.target.closest("[data-project-mode]");
  if (mode) {
    if (["state", "chronology"].includes(mode.dataset.mode)) projectView(mode.dataset.projectMode).mode = mode.dataset.mode;
    renderList(); return;
  }
  const summary = e.target.closest(".project > summary");
  if (summary) {
    e.preventDefault();
    const key = summary.closest("[data-project-key]").dataset.projectKey;
    navigate({project:navState().project === key ? null : key, from:summary});
    refocus([...$("list").querySelectorAll("[data-project-key]")].find((el) => el.dataset.projectKey === key)?.querySelector("summary"));
    return;
  }
  const toggle = e.target.closest("[data-closed-project]");
  if (toggle) {
    const key = toggle.dataset.closedProject;
    if (expandedProjects.has(key)) expandedProjects.delete(key); else expandedProjects.add(key);
    renderList(); return;
  }
  const card = e.target.closest("[data-id]");
  if (!card) return;
  navigate({job:card.dataset.id, from:card});
});
