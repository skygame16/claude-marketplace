// 68-plan: project plans and task navigation; globals: refreshPlan, renderPlan, planStatusHtml.
const PLAN_STATES = {
  todo:["○", "À faire"], doing:["▶", "En cours"], done:["✓", "Terminée"],
  blocked:["🔒", "Bloquée"], dropped:["⊘", "Abandonnée"]
};
const PLAN_FILTERS = {all:"Tout", todo:"À faire", doing:"En cours", done:"Terminé", blocked:"Bloqué"};
const planDetails = new Map();
const planIndex = {data:null, error:false, loading:false, at:-Infinity};
const planContent = $("planContent");
let planKey = null, planFilter = "all", planFocusId = null, planHighlightTimer;
const planRelativeTime = new Intl.RelativeTimeFormat("fr", {numeric:"auto"});

function planUpdatedAt(value) {
  const minutes = Math.round((new Date(value).getTime() - Date.now()) / 60000);
  if (!Number.isFinite(minutes) || !value) return "Date de mise à jour inconnue";
  if (minutes === 0) return "Mis à jour à l’instant";
  const absolute = Math.abs(minutes);
  const [unit, divisor] = absolute >= 1440 ? ["day", 1440] : absolute >= 60 ? ["hour", 60] : ["minute", 1];
  return "Mis à jour " + planRelativeTime.format(Math.trunc(minutes / divisor), unit);
}

function planStatusHtml(status) {
  const [symbol, label] = Object.hasOwn(PLAN_STATES, status) ? PLAN_STATES[status] : PLAN_STATES.todo;
  return `<span class="plan-status" data-plan-status="${esc(status)}"><span aria-hidden="true">${symbol}</span> ${label}</span>`;
}

function planProgress(tasks, label) {
  const total = tasks.filter((task) => task.status !== "dropped").length;
  const done = tasks.filter((task) => task.status === "done").length;
  const percent = total ? Math.round(100 * done / total) : 0;
  return `<div class="plan-progress"><progress aria-label="${esc(label)}" max="${esc(total || 1)}" value="${esc(done)}"></progress><span>${esc(done)} / ${esc(total)} terminées · ${esc(percent)} %</span></div>`;
}

function planTaskHtml(task, knownIds) {
  // The API supplies linked jobs in recency order. Prefer an active job when available.
  const job = task.jobs.find((item) => ["queued", "running", "fixing"].includes(item.state)) || task.jobs[0];
  const blocked = task.status === "blocked" && task.blockedBy.length
    ? `Bloquée par ${task.blockedBy.join(", ")} (${task.blockedBy.length > 1 ? "pas terminées" : "pas terminée"})` : "";
  const jobState = job && (Object.hasOwn(LABEL, job.state) ? LABEL[job.state] : job.state);
  const badge = job ? `<span class="plan-job" title="${esc(job.title)}">Codex · ${esc(jobState)} · ${esc(job.id.slice(0, 8))}${task.jobs.length > 1 ? ` · +${esc(task.jobs.length - 1)}` : ""}</span>` : "";
  const face = `class="plan-task-face" data-plan-task="${esc(task.id)}" tabindex="${task.id === planFocusId ? "0" : "-1"}"`;
  const text = `${planStatusHtml(task.status)}<span class="plan-task-title"><span class="plan-task-id">${esc(task.id)}</span> <strong>${esc(task.title)}</strong>${task.size ? ` <span class="plan-size">${esc(task.size)}</span>` : ""}</span>${badge}${blocked ? `<span class="plan-blocked-reason">${esc(blocked)}</span>` : ""}`;
  const control = job ? `<button type="button" ${face} data-plan-job="${esc(job.id)}">${text}</button>` : `<div ${face}>${text}</div>`;
  const deps = task.deps.map((id) => knownIds.has(id)
    ? `<button type="button" class="plan-dependency" data-plan-dependency="${esc(id)}">dépend de ${esc(id)}</button>`
    : `<span class="plan-dependency">dépend de ${esc(id)}</span>`).join("");
  return `<li class="plan-card${task.status === "blocked" ? " plan-blocked" : ""}"${blocked ? ` title="${esc(blocked)}"` : ""}>${control}${deps ? `<div class="plan-dependencies">${deps}</div>` : ""}</li>`;
}

function planCheckpoints(checkpoints) {
  if (!checkpoints.length) return "";
  return `<ul class="plan-checkpoints">${checkpoints.map(({title, items}) => `<li class="plan-checkpoint"><h5><span aria-hidden="true">◆</span> Point de contrôle · ${esc(title)}</h5><ul>${items.map(({text, status}) => `<li>${planStatusHtml(status)} · ${esc(text)}</li>`).join("")}</ul></li>`).join("")}</ul>`;
}

function planTreeHtml(project, plan) {
  const tasks = plan.phases.flatMap((phase) => phase.tasks);
  const visible = (task) => planFilter === "all" || task.status === planFilter;
  const visibleTasks = tasks.filter(visible);
  if (!visibleTasks.some((task) => task.id === planFocusId)) planFocusId = visibleTasks[0]?.id ?? null;
  const knownIds = new Set(tasks.map((task) => task.id));
  const filters = Object.entries(PLAN_FILTERS).map(([key, label]) => {
    const count = key === "all" ? tasks.length : tasks.filter((task) => task.status === key).length;
    return `<button type="button" class="btn" data-plan-filter="${key}" aria-pressed="${key === planFilter}">${label} <span>(${esc(count)})</span></button>`;
  }).join("");
  const branches = plan.phases.map((phase) => {
    const phaseTasks = phase.tasks.filter(visible);
    const title = esc(phase.title);
    const progress = planProgress(phase.tasks, "Progression · " + phase.title);
    const checkpoints = planCheckpoints(phase.checkpoints);
    const body = phaseTasks.length
      ? `<div class="plan-phase-heading"><h4>${title}</h4>${progress}</div><ul class="plan-tasks">${phaseTasks.map((task) => planTaskHtml(task, knownIds)).join("")}</ul>${checkpoints}`
      : `<details class="plan-phase-empty"><summary><strong>${title}</strong><span>Aucune tâche pour ce filtre.</span></summary>${checkpoints}</details>${progress}`;
    return `<li class="plan-phase">${body}</li>`;
  }).join("");
  return `<div class="plan-filters" role="group" aria-label="Filtrer les tâches">${filters}</div>
    <div class="plan-tree" id="planTree" role="region" aria-label="Organigramme du plan">
      <div class="plan-organigram">
        <div class="plan-root"><h3>${esc(project.name)}</h3>${plan.title ? `<p>${esc(plan.title)}</p>` : ""}
          <time data-plan-updated="${esc(plan.updatedAt)}" datetime="${esc(plan.updatedAt)}">${esc(planUpdatedAt(plan.updatedAt))}</time>
          ${planProgress(tasks, "Progression globale")}
        </div>
        ${branches ? `<ul class="plan-phases" aria-label="Phases">${branches}</ul>` : ""}
      </div>
    </div>`;
}

function renderPlan() {
  const projects = planIndex.data;
  const select = $("planProject");
  $("planPicker").hidden = !projects?.length;
  if (projects?.length) {
    setHtml(select, projects.map(({key, name, hasPlan, done, total}) =>
      `<option value="${esc(key)}">${esc(name)} · ${hasPlan ? `${esc(done)}/${esc(total)}` : "aucun plan"}</option>`).join(""));
    select.value = planKey;
  }

  const entry = planDetails.get(planKey);
  let html;
  if (planIndex.error || entry?.error) {
    html = '<p class="note" role="status">Impossible de charger le plan.</p><button type="button" class="btn" data-plan-retry>Réessayer</button>';
  } else if (!projects || (planKey !== null && !entry?.data)) {
    html = '<p class="note" role="status">Chargement du plan…</p>';
  } else if (!projects.length) {
    html = '<p class="note" role="status">Aucun projet.</p>';
  } else if (!entry.data.plan) {
    html = '<p class="note" role="status">Aucun plan : crée <code>tasks/todo.md</code> avec la skill <code>planning-and-task-breakdown</code>.</p>';
  } else {
    html = planTreeHtml(entry.data.project, entry.data.plan);
  }
  const origin = planContent.contains?.(document.activeElement) ? navigationTarget(document.activeElement) : null;
  const scrollLeft = $("planTree")?.scrollLeft;
  if (!setHtml(planContent, html)) return;
  if (scrollLeft !== undefined && $("planTree")) $("planTree").scrollLeft = scrollLeft;
  if (origin?.element.dataset?.planRetry !== undefined) {
    refocus(planContent.querySelector("[data-plan-retry]") || (projects?.length ? select : $("planTab")));
  } else if (origin) navigationRefocus(origin);
}

function writePlanKey(key) {
  const params = new URLSearchParams(location.hash.slice(1));
  if (params.get("plan") === key) return;
  if (key === null) params.delete("plan"); else params.set("plan", key);
  const hash = "#" + params.toString();
  if (hash === location.hash) return;
  if (globalThis.history?.replaceState) history.replaceState(null, "", hash);
  else location.hash = hash;
}

function loadPlanResource(entry, path, force, accept = (data) => data) {
  if (entry.loading || (!force && Date.now() - entry.at < 30000)) return;
  entry.at = Date.now();
  entry.loading = true;
  return api(path).then((data) => {
    entry.data = accept(data);
    entry.error = false;
  }).catch(() => {
    entry.error = true;
  }).finally(() => {
    entry.loading = false;
  });
}

async function refreshPlan(force = false) {
  if (currentTab !== "plan" || document.hidden) return;
  const listRequest = loadPlanResource(planIndex, "/api/plans", force && planIndex.error, planProjectList);
  if (listRequest) await listRequest;
  if (currentTab !== "plan" || document.hidden) return;
  const projects = planIndex.data;
  const previousKey = planKey;
  if (projects && !planIndex.error) {
    const requested = new URLSearchParams(location.hash.slice(1)).get("plan");
    const project = projects.find(({key}) => key === requested) || projects[0];
    planKey = project?.key ?? null;
    if (planKey !== previousKey) {
      planFilter = "all";
      planFocusId = null;
    }
    writePlanKey(planKey);
  }
  if (listRequest || planKey !== previousKey) invalidate("plan");
  if (planKey === null || planIndex.error) return;

  const key = planKey;
  if (!planDetails.has(key)) planDetails.set(key, {data:null, error:false, loading:false, at:-Infinity});
  const entry = planDetails.get(key);
  const detailRequest = loadPlanResource(entry, "/api/plans/" + encodeURIComponent(key), force && entry.error);
  if (!detailRequest) return;
  await detailRequest;
  if (key === planKey) invalidate("plan");
}

function planProjectList({projects}) {
  return [...projects].sort((a, b) => Number(b.hasPlan) - Number(a.hasPlan));
}

function setPlanTabStop(target) {
  planFocusId = target.dataset.planTask;
  for (const task of planContent.querySelectorAll("[data-plan-task]")) task.tabIndex = task === target ? 0 : -1;
}

function focusPlanTask(target) {
  setPlanTabStop(target);
  refocus(target);
  target.scrollIntoView?.({block:"nearest", inline:"nearest"});
}

function followPlanDependency(id) {
  const find = () => [...planContent.querySelectorAll("[data-plan-task]")].find((task) => task.dataset.planTask === id);
  let target = find();
  if (!target && planFilter !== "all") {
    planFilter = "all";
    renderPlan();
    target = find();
  }
  if (!target) return;
  focusPlanTask(target);
  const card = target.closest(".plan-card");
  planContent.querySelector(".plan-highlight")?.classList.remove("plan-highlight");
  card.classList.add("plan-highlight");
  clearTimeout(planHighlightTimer);
  planHighlightTimer = setTimeout(() => card.classList.remove("plan-highlight"), 2000);
}

$("planProject").addEventListener("change", (event) => {
  writePlanKey(event.target.value);
  refreshPlan();
});
planContent.addEventListener("click", (event) => {
  const button = event.target.closest("button");
  if (!button) return;
  const {planFilter:filter, planDependency, planJob, planRetry} = button.dataset;
  if (filter !== undefined) {
    planFilter = filter;
    renderPlan();
  } else if (planDependency !== undefined) {
    followPlanDependency(planDependency);
  } else if (planJob !== undefined) {
    navigate({job:planJob, from:button});
    if (!mobile()) $("detail").scrollIntoView?.({block:"nearest"});
  } else if (planRetry !== undefined) {
    refreshPlan(true);
  }
});
planContent.addEventListener("focusin", (event) => {
  if (event.target.dataset?.planTask !== undefined) setPlanTabStop(event.target);
});
planContent.addEventListener("keydown", (event) => {
  const task = event.target;
  if (task.dataset?.planTask === undefined) return;
  const phases = [...planContent.querySelectorAll(".plan-phase")]
    .map((phase) => [...phase.querySelectorAll("[data-plan-task]")]).filter((cards) => cards.length);
  const column = phases.findIndex((cards) => cards.includes(task));
  if (column < 0) return;
  const row = phases[column].indexOf(task);
  const adjacent = phases[column + (event.key === "ArrowLeft" ? -1 : 1)];
  let next;
  switch (event.key) {
    case "ArrowUp": next = phases[column][row - 1]; break;
    case "ArrowDown": next = phases[column][row + 1]; break;
    case "ArrowLeft":
    case "ArrowRight": next = adjacent?.[Math.min(row, adjacent.length - 1)]; break;
    case "Home": next = phases[0][0]; break;
    case "End": next = phases.at(-1).at(-1); break;
    default: return;
  }
  event.preventDefault();
  if (next) focusPlanTask(next);
});
registerView({id:"plan", tab:"plan", render:renderPlan, deps:["plan", "nav"],
  clocks:{"data-plan-updated":(el) => planUpdatedAt(el.dataset.planUpdated)}});
registerView({id:"plan-refresh", tab:"plan", render:refreshPlan, deps:["nav", "clock"]});
