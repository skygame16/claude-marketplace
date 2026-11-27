// 30-quotas: scripts; globals: dataAge, countdown, resetDate, remaining, sparkline, forecastLabel, quotaWindow, quotaCard, logo, observedLabel, renderQuotas, quotaRing, renderHeaderQuotas.
function dataAge(observedAt) {
  const ms = Date.now() - (typeof observedAt === "number" ? observedAt : Date.parse(observedAt));
  if (!Number.isFinite(ms)) return "âge inconnu";
  if (ms < 60000) return "à l'instant";
  const minutes = Math.floor(ms / 60000);
  if (minutes < 60) return "il y a " + minutes + " min";
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? "il y a " + hours + " h" : "il y a " + Math.floor(hours / 24) + " j";
}

function countdown(resetsAt) {
  const minutes = Math.ceil((resetsAt * 1000 - Date.now()) / 60000);
  if (minutes <= 0) return "maintenant";
  if (minutes < 60) return "dans " + minutes + " min";
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? "dans " + hours + " h " + minutes % 60 + " min" : "dans " + Math.floor(hours / 24) + " j " + hours % 24 + " h";
}
function resetDate(resetsAt) {
  const date = new Date(resetsAt * 1000);
  if (!Number.isFinite(date.getTime())) return "—";
  if (date.toDateString() === new Date().toDateString()) return fmtTime(date);
  return date.toLocaleString("fr-FR", { weekday:"short", day:"numeric", month:"short", hour:"2-digit", minute:"2-digit" }).replace(/ à |, /g, " ");
}
const remaining = (used) => Math.round(100 - Math.min(100, Math.max(0, Number(used) || 0)));
function sparkline(points, name, color) {
  const valid = (Array.isArray(points) ? points : []).filter((p) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1])).sort((a, b) => a[0] - b[0]);
  if (valid.length < 3) return "";
  const end = Date.now(), span = name === "5h" ? 86400000 : 7 * 86400000;
  const visible = valid.filter((p) => p[0] >= end - span && p[0] <= end);
  if (visible.length < 3 || visible.at(-1)[0] - visible[0][0] < 15 * 60000) return "";
  const range = visible.at(-1)[0] - visible[0][0];
  const coords = visible.map(([t, u]) => [1 + 98 * (t - visible[0][0]) / range, 27 - remaining(u) * .26]);
  const path = coords.map(([x, y]) => `${x.toFixed(2)},${y.toFixed(2)}`).join(" ");
  const values = visible.map((p) => remaining(p[1]));
  const title = `${Math.min(...values)}–${Math.max(...values)} % restant sur ${name === "5h" ? "24 h" : "7 j"}`;
  const data = visible.map(([time, used], i) => ({ time, used: Math.min(100, Math.max(0, Number(used))), x: coords[i][0], y: coords[i][1] }));
  return `<svg class="sparkline${color}" viewBox="0 0 100 28" preserveAspectRatio="none" role="img" tabindex="0" aria-label="${esc(title)}" data-points="${esc(JSON.stringify(data))}"><title>${esc(title)}</title><polygon points="${esc(coords[0][0] + ',28 ' + path + ' ' + coords.at(-1)[0] + ',28')}" fill="currentColor" fill-opacity=".15"/><polyline points="${esc(path)}" fill="none" stroke="currentColor" stroke-width="1.5"/><line class="sparkline-marker" x1="0" x2="0" y1="0" y2="28"/><circle class="sparkline-dot" cx="0" cy="0" r="1.8"/></svg><span class="quota-tooltip" role="status" aria-live="polite" hidden></span>`;
}
function nearestQuotaPoint(points, x) {
  if (!Array.isArray(points) || !points.length) return -1;
  return points.reduce((best, point, i) => Math.abs(point.x - x) < Math.abs(points[best].x - x) ? i : best, 0);
}
function quotaPointLabel(point) {
  const date = new Date(point.time), today = new Date();
  const day = date.toDateString() === today.toDateString() ? "aujourd'hui" : date.toDateString() === new Date(today.getTime() - 86400000).toDateString() ? "hier" : resetDate(date.getTime() / 1000);
  return `${remaining(point.used)} % restant · ${Math.round(point.used)} % utilisé · ${day} ${fmtTime(date)}`;
}
const quotaTip = (event) => {
  const svg = event.target?.closest?.("svg[data-points]"); if (!svg) return;
  let points; try { points = JSON.parse(svg.dataset.points); } catch { return; }
  const rect = svg.getBoundingClientRect?.();
  const x = rect?.width ? (event.clientX - rect.left) / rect.width * 100 : 0;
  const index = event.key ? Math.max(0, Math.min(points.length - 1, (svg.quotaIndex ?? (event.key === "ArrowLeft" ? points.length : -1)) + (event.key === "ArrowLeft" ? -1 : 1))) : nearestQuotaPoint(points, x);
  svg.quotaIndex = index;
  const point = points[index], line = svg.querySelector?.(".sparkline-marker"), dot = svg.querySelector?.(".sparkline-dot"), tip = svg.parentElement?.querySelector?.(".quota-tooltip");
  line?.setAttribute("x1", point.x); line?.setAttribute("x2", point.x); dot?.setAttribute("cx", point.x); dot?.setAttribute("cy", point.y);
  if (tip) { tip.textContent = quotaPointLabel(point); tip.style.left = point.x + "%"; tip.style.transform = `translate(-${point.x}%, -100%)`; tip.hidden = false; }
  svg.classList.add("active");
};
$("quotas").addEventListener("pointermove", quotaTip);
$("quotas").addEventListener("pointerdown", quotaTip);
function hideQuotaTip(svg) {
  svg.classList.remove("active");
  const tip = svg.parentElement?.querySelector?.(".quota-tooltip");
  if (tip) tip.hidden = true;
}
$("quotas").addEventListener("keydown", (event) => {
  const svg = event.target?.closest?.("svg[data-points]");
  if (event.key === "Escape" && svg) hideQuotaTip(svg);
  else if (event.key === "ArrowLeft" || event.key === "ArrowRight") { event.preventDefault(); quotaTip(event); }
});
// pointerleave ne remonte pas jusqu'au conteneur délégué : pointerout, filtré sur la sortie réelle de la courbe.
$("quotas").addEventListener("pointerout", (event) => {
  const svg = event.target?.closest?.("svg[data-points]");
  if (svg && !svg.contains(event.relatedTarget)) hideQuotaTip(svg);
});
function forecastLabel(points, prediction, value, name) {
  if (!value || value.reset || !Number.isFinite(prediction) || prediction < Date.now() || !Number.isFinite(value.resetsAt) || prediction >= value.resetsAt * 1000) return "";
  return `<span class="quota-forecast warn">${esc("Épuisement estimé : " + resetDate(prediction / 1000))}</span>`;
}
function quotaWindow(window, name, provider, points = [], prediction = null, windowName = "5h") {
  if (!window || (!window.reset && (typeof window.usedPercent !== "number" || !Number.isFinite(window.usedPercent)))) return `<div class="quota-window"><span>${esc(name)}</span><span class="note quota-missing">Données absentes</span></div>`;
  const percent = window.reset ? 100 : remaining(window.usedPercent);
  const used = window.reset ? 0 : Math.min(100, Math.max(0, window.usedPercent));
  const resetAt = typeof window.resetsAt === "number" && Number.isFinite(window.resetsAt) && Number.isFinite(new Date(window.resetsAt * 1000).getTime()) ? window.resetsAt : null;
  const color = used < 70 ? "" : used < 90 ? " mid" : " high";
  const state = used < 70 ? "Normal" : used < 90 ? "Bas" : "Critique";
  const curve = sparkline(points, windowName, color);
  const forecast = used >= 100 ? "" : forecastLabel(points, prediction, window, windowName);
  const forecastStatus = used >= 100 ? "Quota épuisé." : Number.isFinite(prediction) && resetAt !== null && prediction >= resetAt * 1000 && resetAt * 1000 > Date.now() ? "Pas d'épuisement prévu avant le reset." : "Prévision indisponible : rythme insuffisant ou nouveau cycle.";
  const trend = (curve ? `<span class="quota-trend-label">Restant · ${windowName === "5h" ? "24 h" : "7 j"}</span>${curve}` : '<span class="note">Courbe disponible après 3 relevés sur 15 min.</span>') + (forecast || `<span class="quota-forecast">${esc(forecastStatus)}</span>`);
  return `<div class="quota-window">
    <span class="note">${esc(name)}</span>
    <div class="quota-track" role="progressbar" aria-label="${esc(provider + " " + name + " : " + percent + " % restant")}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${esc(percent)}"><div class="quota-fill${color}" data-motion-bar="${esc(provider + ":" + windowName)}" data-motion-value="${esc(percent / 100)}" style="transform:scaleX(${esc(percent / 100)})"></div></div>
    <span class="quota-value" title="${esc(state)}" aria-label="${esc(percent + " % restants")}"><span data-motion-count="${esc(provider + ":" + windowName)}" data-motion-value="${esc(percent)}" aria-hidden="true">${esc(percent)}</span>&nbsp;<small>% restants</small></span>
    <span class="quota-state${color}">${esc(state)}</span><div class="note quota-reset">${window.reset ? "Réinitialisé · " : ""}Reset ${resetAt === null ? "—" : `<span data-reset-date="${esc(resetAt)}">${esc(resetDate(resetAt))}</span>`}${resetAt === null ? "" : ` · <span data-reset-at="${esc(resetAt)}">${esc(countdown(resetAt))}</span>`}</div>
    ${trend ? `<div class="quota-trend">${trend}</div>` : ""}
  </div>`;
}

function quotaCard(limits, provider, codex) {
  const key = codex ? "chatgpt" : "claude";
  const history = overview?.history?.[key] || {}, predictions = overview?.forecast?.[key] || {};
  const refresh = codex && overview?.codexRefreshAvailable;
  const claudeStatus = overview?.claudeUsageStatus?.status;
  const emptyClaude = claudeStatus === "no-credentials" ? "Connexion Claude absente : lancez `claude auth login` dans un terminal"
    : claudeStatus === "expired" ? "Connexion Claude expirée : relancez `claude auth login`"
    : "Relevé Claude indisponible : lancez claude auth login sur ce PC, puis rechargez.";
  const loginEnd = overview?.claudeUsageStatus?.loginExpiresAt;
  const loginSoon = !codex && loginEnd && loginEnd - Date.now() < 3 * 86_400_000;
  const source = limits?.source === "claude-statusline" ? "status line" : "relevé direct";
  return `<section class="quota-card" aria-label="${esc(provider)}">
    <div class="quota-heading">${logo(codex ? "chatgpt" : "claude")}<h2>${esc(provider)}</h2><span class="note">${esc(limits?.planType || "—")}</span><span class="note" title="${esc(source)}" data-observed-at="${esc(limits?.observedAt || "")}">${esc(observedLabel(limits?.observedAt))}</span>${refresh ? `<button class="btn refresh-quota" id="refreshCodex" aria-label="${refreshingCodex ? "Rafraîchissement en cours" : "Rafraîchir les quotas ChatGPT"}"${refreshingCodex ? " disabled" : ""}>${icon("refresh")}</button>` : ""}</div>
    ${quotaWindow(limits?.primary, "5 heures", provider, history["5h"], predictions["5h"], "5h")}${quotaWindow(limits?.secondary, "7 jours", provider, history["7d"], predictions["7d"], "7d")}
    ${!limits ? `<div class="note">${esc(codex ? "Pas encore de données ChatGPT" : emptyClaude)}</div>` : ""}
    ${loginSoon ? `<div class="note" role="status">${esc(loginEnd > Date.now() ? `Connexion Claude à renouveler avant le ${fmtDateTime(loginEnd)}` : "Connexion Claude terminée")} : lancez claude auth login dans un terminal</div>` : ""}
    ${!codex && overview?.claudeUsageStatus && claudeStatus !== "ok" && !(claudeStatus === "throttled" && limits?.observedAt && Date.now() - Date.parse(limits.observedAt) < 30 * 60_000) ? `<div class="note">${esc(overview.claudeUsageStatus.message || emptyClaude)}</div>` : ""}
  </section>`;
}

function logo(provider, size = 20) {
  const px = [16, 20, 28].includes(size) ? size : 20;
  const rays = Array.from({length: 10}, (_, i) => `<path d="M16 4v7" transform="rotate(${esc(i * 36)} 16 16)"/>`).join("");
  const loops = Array.from({length: 6}, (_, i) => `<path d="M16 7c-8-5-15 7-7 12l7 4 7-4v-8l-7-4-7 4v8" transform="rotate(${esc(i * 60)} 16 16)"/>`).join("");
  return `<svg class="provider-logo" width="${esc(px)}" height="${esc(px)}" viewBox="0 0 32 32" aria-hidden="true" fill="none" stroke="${provider === "claude" ? "#D97757" : "currentColor"}" stroke-width="${provider === "claude" ? "3" : "1.5"}" stroke-linecap="round" stroke-linejoin="round">${provider === "claude" ? rays : loops}</svg>`;
}
function observedLabel(iso) {
  const date = new Date(iso);
  return iso && Number.isFinite(date.getTime()) ? "relevé " + dataAge(iso) : "relevé indisponible";
}

function renderQuotas() {
  const focused = document.activeElement?.id === "refreshCodex";
  if (setHtml($("quotas"), quotaCard(overview?.claude, "Claude", false) + quotaCard(overview?.codex, "ChatGPT", true)) && focused) refocus($("refreshCodex"));
}

function quotaRing(window, label, key) {
  const valid = window?.reset || (typeof window?.usedPercent === "number" && Number.isFinite(window.usedPercent));
  const used = valid ? window.reset ? 0 : Math.min(100, Math.max(0, window.usedPercent)) : null;
  const color = used === null ? "missing" : used < 70 ? "low" : used < 90 ? "mid" : "high";
  const state = used === null ? "Données absentes" : used < 70 ? "Normal" : used < 90 ? "Attention" : "Critique";
  const reset = Number.isFinite(window?.resetsAt) && window.resetsAt > 0 ? window.resetsAt : null;
  const left = used === null ? null : remaining(used);
  const percent = left === null ? "—" : `${left} %`;
  const description = used === null ? state : used.toLocaleString("fr-FR", {maximumFractionDigits:1}) + " % utilisés · " + percent + " restants · " + state;
  return `<button class="quota-ring ${esc(color)}" data-quota-ring="${esc(key)}" aria-label="${esc(label + " : " + description + " · Ouvrir Quotas")}" title="${esc(description)}">
    <span class="ring-dial" aria-hidden="true"><svg viewBox="0 0 40 40"><circle class="ring-track" cx="20" cy="20" r="17"/><circle class="ring-value" cx="20" cy="20" r="17" pathLength="100" data-motion-ring="${esc(key)}" data-motion-value="${esc(left ?? 0)}" stroke-dasharray="${esc(left ?? 0)} 100"/></svg><span class="ring-number"><span data-motion-count="${esc(key)}" data-motion-value="${left === null ? "" : esc(left)}">${left === null ? "—" : esc(left)}</span>${left === null ? "" : "<small>%</small>"}</span></span>
    <span class="ring-copy"><strong>${esc(label)}</strong><span class="ring-reset">${icon("refresh")}${reset === null ? "—" : `<span data-reset-at="${esc(reset)}">${esc(countdown(reset))}</span>`}</span></span></button>`;
}
function renderHeaderQuotas() {
  const focused = document.activeElement?.closest("[data-quota-ring]")?.dataset.quotaRing;
  const html = [["claude", "Claude"], ["codex", "ChatGPT"]].map(([key, label]) =>
    quotaRing(overview?.[key]?.primary, label + " 5 h", key + "-5h") + quotaRing(overview?.[key]?.secondary, label + " 7 j", key + "-7d")).join("");
  if (setHtml($("headerQuotas"), html) && focused !== undefined) refocus([...$("headerQuotas").querySelectorAll("[data-quota-ring]")].find((el) => el.dataset.quotaRing === focused));
}
$("headerQuotas").addEventListener("click", (event) => {
  if (event.target.closest("[data-quota-ring]")) { navigate({tab:"quotas", from:event.target.closest("[data-quota-ring]")}); refocus($("quotasTab")); }
});
registerView({id:"quotas", tab:"quotas", render:renderQuotas, deps:["overview"], root:() => $("quotas"), clocks:{
  "data-reset-at":(el) => countdown(Number(el.dataset.resetAt)),
  "data-reset-date":(el) => resetDate(Number(el.dataset.resetDate)),
  "data-observed-at":(el) => observedLabel(el.dataset.observedAt),
}});
registerView({id:"headerQuotas", render:renderHeaderQuotas, deps:["overview"], root:() => $("headerQuotas"), clocks:{
  "data-reset-at":(el) => countdown(Number(el.dataset.resetAt)),
}});
