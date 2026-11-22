// 50-consumption: scripts; globals: PERIODS, usageParts, consumptionData, usageTitle, consumptionProject, setConsumptionHtml, renderConsumption.
const PERIODS = {"24h":{hours:24, buckets:24, label:"24 heures"}, "7d":{hours:168, buckets:7, label:"7 jours"}, "30d":{hours:720, buckets:30, label:"30 jours"}};
function usageParts(job) {
  const number = (value) => typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : 0;
  const input = number(job.usage?.input_tokens), cache = Math.min(input, number(job.usage?.cached_input_tokens)), output = number(job.usage?.output_tokens);
  return {input:input - cache, cache, output, total:input + output};
}
function consumptionData(period = consumptionPeriod, now = Date.now()) {
  const config = PERIODS[period] || PERIODS["7d"], span = config.hours * 3600000, since = now - span, step = span / config.buckets;
  const projects = new Map(), models = new Map(), buckets = Array.from({length:config.buckets}, (_, i) => ({at:since + i * step, end:since + (i + 1) * step, total:0}));
  const total = {input:0, cache:0, output:0, total:0, incomplete:0, count:0};
  for (const job of jobs) {
    const at = Date.parse(job.createdAt);
    if (!Number.isFinite(at) || at < since || at > now) continue;
    const parts = usageParts(job), project = jobProject(job), model = job.model || job.requestedModel || "—";
    if (!projects.has(project.key)) projects.set(project.key, {project, input:0, cache:0, output:0, total:0});
    if (!models.has(model)) models.set(model, {model, total:0});
    for (const key of ["input", "cache", "output", "total"]) { total[key] += parts[key]; projects.get(project.key)[key] += parts[key]; }
    total.incomplete += Number(job.usageIncomplete === true || !job.usage);
    total.count++;
    models.get(model).total += parts.total;
    buckets[Math.min(config.buckets - 1, Math.floor((at - since) / step))].total += parts.total;
  }
  return {...total, projects:[...projects.values()].sort((a,b) => b.total - a.total || a.project.name.localeCompare(b.project.name)), models:[...models.values()].sort((a,b) => b.total - a.total || a.model.localeCompare(b.model)), buckets};
}
function usageTitle(parts) {
  const exact = (value) => value.toLocaleString("fr-FR");
  return `Entrée hors cache : ${exact(parts.input)} · cache : ${exact(parts.cache)} · sortie : ${exact(parts.output)} · total : ${exact(parts.total)} tokens`;
}
function consumptionProject(parts, maxProject) {
  const title = usageTitle(parts), uncached = parts.input + parts.output;
  const segment = (key, value, scale) => `<span class="${key}" style="width:${esc(value / scale * 100)}%" title="${esc(({input:"Entrée hors cache", cache:"Cache", output:"Sortie"})[key] + " : " + value.toLocaleString("fr-FR") + " tokens")}"></span>`;
  const zoom = parts.cache > 0 && uncached > 0;
  return `<div class="consumption-project" title="${esc(title)}">${mascotHtml(parts.project)}<span class="project-name">${esc(parts.project.name)}</span><div class="project-segments" data-consumption-key="${esc("project:" + parts.project.key)}" tabindex="0" role="img" aria-label="${esc(parts.project.name + " · " + title + (zoom ? " · Agrandissement hors cache sur une échelle distincte." : ""))}"><div class="segment-track" aria-hidden="true">${segment("input", parts.input, maxProject)}${segment("cache", parts.cache, maxProject)}${segment("output", parts.output, maxProject)}</div>${zoom ? `<div class="uncached-detail"><span>Hors cache · échelle agrandie</span><div class="segment-track uncached-track" aria-hidden="true">${segment("input", parts.input, uncached)}${segment("output", parts.output, uncached)}</div></div>` : ""}<span class="segment-values">Entrée ${esc(fmtTok(parts.input))} · cache ${esc(fmtTok(parts.cache))} · sortie ${esc(fmtTok(parts.output))}</span></div><strong>${esc(fmtTok(parts.total))}</strong></div>`;
}
function setConsumptionHtml(id, html) {
  const root = $(id), key = document.activeElement?.dataset?.consumptionKey;
  if (setHtml(root, html) && key !== undefined) {
    const target = [...root.querySelectorAll("[data-consumption-key]")].find((el) => el.dataset.consumptionKey === key);
    if (target) refocus(target);
  }
}
function renderConsumption() {
  if (currentTab !== "consommation") return;
  const data = consumptionData(), config = PERIODS[consumptionPeriod];
  $("consumptionTotal").textContent = fmtTok(data.total);
  $("consumptionTotal").title = data.total.toLocaleString("fr-FR") + " tokens";
  $("consumptionPeriod").textContent = "tokens sur " + config.label;
  $("consumptionIncomplete").hidden = !data.incomplete;
  $("consumptionIncomplete").textContent = `${data.incomplete} ${data.incomplete === 1 ? "tâche non mesurée" : "tâches non mesurées"} · Le total inclut uniquement les tokens connus.`;
  $("consumptionPeriods").querySelectorAll("[data-period]").forEach((button) => button.setAttribute("aria-pressed", String(button.dataset.period === consumptionPeriod)));
  const maxProject = Math.max(1, ...data.projects.map((p) => p.total));
  setConsumptionHtml("consumptionProjects", data.projects.map((parts) => consumptionProject(parts, maxProject)).join("") || '<p class="note">Aucune consommation sur cette période.</p>');
  const maxDaily = Math.max(1, ...data.buckets.map((b) => b.total));
  $("consumptionDailyTitle").textContent = consumptionPeriod === "24h" ? "Activité par heure" : "Activité quotidienne";
  $("consumptionDailyScale").textContent = "Maximum : " + fmtTok(maxDaily === 1 && !data.total ? 0 : maxDaily) + " tokens";
  setConsumptionHtml("consumptionDaily", data.buckets.map((bucket, i) => {
    const date = new Date(bucket.at), label = consumptionPeriod === "24h" ? date.getHours() + " h" : date.toLocaleDateString("fr-FR", {day:"numeric", month:"short"});
    const title = `${date.toLocaleString("fr-FR")} – ${new Date(bucket.end).toLocaleString("fr-FR")} : ${bucket.total.toLocaleString("fr-FR")} tokens`;
    const major = i === 0 || i === Math.floor(data.buckets.length / 2) || i === data.buckets.length - 1;
    const show = data.buckets.length <= 7 || i % (consumptionPeriod === "24h" ? 4 : 5) === 0 || major;
    return `<div class="histogram-column" data-consumption-key="bucket:${esc(consumptionPeriod + ":" + i)}" tabindex="0" role="img" aria-label="${esc(title)}" data-tip="${esc(label + " · " + fmtTok(bucket.total) + " tokens")}"><div class="histogram-bar" style="height:${esc(bucket.total / maxDaily * 140)}px"></div><small${major ? ' class="major-tick"' : ""}>${show ? esc(label) : "&nbsp;"}</small></div>`;
  }).join(""));
  setConsumptionHtml("consumptionModels", data.models.map((model) => {
    const share = data.total ? model.total / data.total * 100 : 0;
    return `<div class="model-share" data-consumption-key="${esc("model:" + model.model)}" tabindex="0" title="${esc(model.total.toLocaleString("fr-FR") + " tokens")}"><div class="row"><span>${esc(modelName(model.model))}</span><strong>${esc(share.toLocaleString("fr-FR", {maximumFractionDigits:1}))} %</strong></div><div class="token-track" role="img" aria-label="${esc(modelName(model.model) + " : " + model.total.toLocaleString("fr-FR") + " tokens · " + share.toLocaleString("fr-FR", {maximumFractionDigits:1}) + " %")}"><span style="width:${esc(share)}%"></span></div></div>`;
  }).join("") || '<p class="note">Aucun modèle sur cette période.</p>');
}
$("consumptionPeriods").addEventListener("click", (event) => {
  const button = event.target.closest("[data-period]");
  if (button && Object.hasOwn(PERIODS, button.dataset.period)) { consumptionPeriod = button.dataset.period; renderConsumption(); }
});
registerView({id:"consumption", tab:"consommation", render:renderConsumption, deps:["jobs", "nav"]});

