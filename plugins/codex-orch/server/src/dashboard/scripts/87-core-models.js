// 87-core-models: scripts; globals: modelName, modelChip, effortGauge, tierName, tierBadge, issueLabel, modelSettings, cardHtml.
function modelName(model) {
  const names = {"gpt-6.2-sol":"GPT-6.2 Sol", "gpt-6.1-sol":"GPT-6.1 Sol", "gpt-6-luna":"GPT-6 Luna", "claude-opus-5-5":"Opus 5.5", "claude-sonnet-5-5":"Sonnet 5.5", "claude-haiku-5-5":"Haiku 5.5", "claude-fable-5-2":"Fable 5.2"};
  return Object.hasOwn(names, model) ? names[model] : model || "—";
}
function modelChip(model, provider = "chatgpt") { return `<span class="model-chip">${icon("chip")}${esc(modelName(model))}</span>`; }
function effortGauge(effort, compact = false) {
  const values = ["low", "medium", "high", "xhigh", "max"], labels = ["faible", "moyen", "élevé", "très élevé", "maximal"];
  const index = values.indexOf(effort), level = index + 1, label = labels[index] || "—";
  return `<span class="effort effort-${esc(level)}" role="img" aria-label="${esc("Effort : " + label + ", " + level + " sur 5")}" title="${esc(effort || "—")}">${icon("gauge")}<span class="effort-bars" aria-hidden="true">${values.map((_, i) => `<i class="${i < level ? "filled" : ""}"></i>`).join("")}</span><span aria-hidden="true">${compact ? "" : "effort "}${esc(label)}</span></span>`;
}
const tierName = (tier) => ({light:"Léger", standard:"Standard", heavy:"Renforcé"})[tier] || "";
const tierBadge = (tier) => tierName(tier) ? `<span class="badge tier">${esc(tierName(tier))}</span>` : "";
function issueLabel(job) {
  return job.state === "quota" ? "Interrompue : quota ChatGPT · " + (Number.isFinite(job.resetAt) ? "reprise après " + fmtTime(job.resetAt) : "reset inconnu") : job.state === "timeout" ? "Délai dépassé" : "Échec";
}
function modelSettings(job) {
  const runs = Array.isArray(job.runs) ? job.runs : [];
  const ranks = {light:0, standard:1, heavy:2};
  const risen = runs.some((run, i) => i && ranks[run.tier] > ranks[runs[i - 1].tier]) || runs.length && ranks[job.tier] > ranks[runs[0].tier];
  const requested = job.requestedModel || job.model;
  const fallback = [...new Set(runs.filter((run) => run.model && run.model !== requested && (!run.tier || !job.tier || run.tier === job.tier)).map((run) => run.model))];
  return `<span class="model-settings">${modelChip(requested)}${job.effort ? effortGauge(job.effort) : ""}${tierBadge(job.tier)}${risen ? '<span class="tier-rise">↑ remonté</span>' : ""}${fallback.map((model) => `<span class="model-fallback">repli : ${esc(modelName(model))}</span>`).join("")}</span>`;
}
function cardHtml(j) {
  const active = isActive(j);

  return `<button class="card${j.id === selected ? " sel" : ""}" style="${projectStyle(jobProject(j))}" data-id="${esc(j.id)}" aria-pressed="${esc(j.id === selected)}">
    <span class="row">${mascotHtml(jobProject(j))}${projectChip(jobProject(j))}${badge(j.state, j)}</span>
    ${modelSettings(j)}
    <span class="meta"><span title="${esc(j.spec)}">${esc(j.title || j.spec)}</span><span class="nowrap" data-elapsed="${esc(j.id)}">${esc(fmtDur(elapsed(j)))}</span>${j.fixCount ? `<span>fix ${esc(j.fixCount)}/${esc(meta.maxFix)}</span>` : ""}<span>${facts(j).tokens === null ? "non mesurés" : active && !facts(j).tokens ? "tokens comptés en fin de tour" : esc(fmtTok(facts(j).tokens)) + " tokens"}</span></span>
    ${j.claudeSession?.name ? `<span class="meta">Session : ${esc(j.claudeSession.name)}</span>` : ""}

    ${!active && !isInterrupted(j) && j.summary ? `<span class="meta">${esc(j.summary.split("\n")[0].slice(0, 140))}</span>` : ""}
    ${isInterrupted(j) ? `<span class="err-line">${esc(issueLabel(j))}</span>` : ""}
    ${isStale(j) ? `<span class="meta">En suspens : aucune reprise ${esc(waitingSince(j.updatedAt))}</span>` : ""}
  </button>`;
}

