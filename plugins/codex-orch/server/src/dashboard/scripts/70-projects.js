// 70-projects: scripts; globals: sessions, projectGroups, renderProjectFilters, visibleJobs, filterProject.
function sessions() {
  return Array.isArray(overview?.sessions) ? overview.sessions.filter((s) => s && typeof s === "object") : [];
}

function projectGroups() {
  const groups = new Map();
  const add = (item, kind) => {
    const project = projectIdentity(item.project || {key: item.repoRoot || item.cwd || "unknown", name: item.repoName || "Projet inconnu", root: item.repoRoot || item.cwd || "—"});
    if (!groups.has(project.key)) groups.set(project.key, {...project, sessions: [], jobs: [], active: false, priority: false, at: 0});
    const group = groups.get(project.key);
    group[kind].push(item);
    group.priority ||= kind === "sessions" ? item.awaitsUser === true : isActive(item) || needsReview(item);
    group.at = Math.max(group.at, Date.parse(kind === "sessions" ? item.lastActivityAt : item.updatedAt || item.createdAt) || 0);
  };
  sessions().forEach((s) => add(s, "sessions"));
  jobs.forEach((j) => add(j, "jobs"));
  for (const group of groups.values()) group.active = group.priority || group.sessions.some((session) => session.active === true) || group.at >= Date.now() - 7 * 86400000;
  return [...groups.values()].sort((a, b) => Number(b.priority) - Number(a.priority) || b.at - a.at || a.name.localeCompare(b.name));
}

function renderProjectFilters() {
  const focused = document.activeElement?.closest("[data-project-filter]")?.dataset.projectFilter;
  const changed = setHtml($("projectFilters"), `<button class="project-chip" data-project-filter="" aria-pressed="${esc(projectFilter === null)}">Tous</button>` + projectGroups().filter((p) => showClosed || p.active || p.key === projectFilter).map((p) => projectChip(p, {filter:"project-filter", selected:projectFilter, mascot:true})).join(""));
  if (changed && focused !== undefined) refocus([...$("projectFilters").querySelectorAll("[data-project-filter]")].find((el) => el.dataset.projectFilter === focused));
}

function visibleJobs() {
  return jobs.filter((j) => (projectFilter === null || j.project?.key === projectFilter) && (showClosed || expandedProjects.has(j.project?.key) || !isClosed(j)));
}

function filterProject(key, from) {
  return navigate({project:key || null, filter:key || null, job:null, from});
}

$("projectFilters").addEventListener("click", (e) => {
  const button = e.target.closest("[data-project-filter]");
  if (button) filterProject(button.dataset.projectFilter, button);
});
registerView({id:"projectFilters", tab:"direct", render:renderProjectFilters, deps:["jobs", "overview", "nav"]});

