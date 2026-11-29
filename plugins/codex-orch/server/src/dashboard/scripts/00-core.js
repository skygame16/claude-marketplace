// 00-core: scripts; globals: LABEL, facts, isActive, isStale, isClosed, isInterrupted, needsReview, $, readToken, localMode, token, installPrompt, updateOffline, jobs, meta, selected, detail, lastDetailAt, overview, projectFilter, refreshingCodex, expandedProjects, inactiveExpanded, taskFilter, detailOpen, returnTarget, expandedDecisions, projectViews, projectGroupDisclosure, historyFilter, TABS, currentTab, consumptionPeriod, projectDisclosure, expandProject, mobile, refocus, setHtml, activeSession, showClosed, esc, fmtTok, fmtDur, fmtClock, elapsed, fmtTime, reviewExplanation, STATE_ICONS, badge, icon, projectIdentity, jobProject, projectStyle, kindIcon, mascotHtml, projectChip.
"use strict";
const LABEL = { queued: "En file", running: "En cours", fixing: "Claude corrige", done: "Vérif. Claude", failed: "Échec", timeout: "Délai dépassé", quota: "Interrompue (quota)", cancelled: "Annulée", merged: "Fusionnée", discarded: "Abandonnée", stale: "En suspens", decision: "Décision à prendre" };
// Règles d’état calculées par le serveur (jobFacts, job-store.ts) : la page ne les redéfinit pas.
const facts = (j) => (j && typeof j.facts === "object" && j.facts) || {};
const isActive = (j) => facts(j).active === true;
// Une tâche en suspens (interrompue sans suite depuis 12 h) est rangée avec les closes.
const isStale = (j) => facts(j).stale === true;
const isClosed = (j) => facts(j).closed === true || isStale(j);
const isInterrupted = (j) => facts(j).interrupted === true;
const needsReview = (j) => facts(j).needsReview === true;
const $ = (id) => document.getElementById(id);

const localMode = ["127.0.0.1", "localhost"].includes(location.hostname);
let token = localMode ? readToken() : "";
let installPrompt = null;
globalThis.addEventListener?.("beforeinstallprompt", (event) => {
  event.preventDefault(); installPrompt = event; $("install").hidden = false;
});
$("install").addEventListener("click", async () => {
  const prompt = installPrompt;
  if (!prompt) return;
  installPrompt = null; $("install").hidden = true;
  try { await prompt.prompt(); await prompt.userChoice; } catch {}
});
globalThis.addEventListener?.("appinstalled", () => { installPrompt = null; $("install").hidden = true; });
function updateOffline() { $("offline").hidden = typeof navigator === "undefined" || navigator.onLine !== false; }
globalThis.addEventListener?.("online", () => { updateOffline(); tick(); loadOverview(); });
globalThis.addEventListener?.("offline", updateOffline);
updateOffline();
if (typeof navigator !== "undefined" && "serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
let jobs = [], meta = {}, detail = null, lastDetailAt = 0;
let overview = null, projectFilter = null, refreshingCodex = false;
const expandedProjects = new Set();
let inactiveExpanded = false;
let taskFilter = null;
const expandedDecisions = new Set(), projectViews = new Map(), projectGroupDisclosure = new Map();
let historyFilter = null;
const TABS = [
  {key:"direct", id:"liveTab", panel:"livePanel", label:"En direct", icon:"bolt"},
  {key:"historique", id:"historyTab", panel:"historyPanel", label:"Historique", icon:"clock"},
  {key:"plan", id:"planTab", panel:"planPanel", label:"Plan", icon:"stack"},
  {key:"consommation", id:"consumptionTab", panel:"consumptionPanel", label:"Consommation", icon:"chart"},
  {key:"images", id:"imagesTab", panel:"imagesPanel", label:"Images", icon:"image"},
  {key:"quotas", id:"quotasTab", panel:"quotasPanel", label:"Quotas", icon:"layers"},
  {key:"legende", id:"legendTab", panel:"legendPanel", label:"Légende", icon:"book"}
];
let consumptionPeriod = "7d";
const projectDisclosure = new Map();
// Même seuil que le CSS : en une colonne, le détail s'ouvre en plein écran.
const mobile = () => globalThis.matchMedia?.("(max-width: 1099px)").matches || false;
// Remet le focus sans faire défiler la page (sinon le navigateur saute vers l'élément).
const refocus = (el) => el?.focus?.({preventScroll:true});
// Ne reconstruit le HTML que s'il a changé : garde le défilement, le survol et le focus.
function setHtml(el, html) {
  const key = clockRenderKey(html)
    .replace(/(data-(?:decision-key|job-group)="[^"]*") open/g, "$1")
    .replace(/(data-project-control="[^"]*") aria-expanded="(?:true|false)"/g, "$1");
  if (el.renderKey === key) return false;
  motionBeforeHtml(el);
  el.innerHTML = html; el.renderKey = key;
  motionAfterHtml(el);
  return true;
}
const activeSession = (session) => ["busy", "waiting"].includes(session.status) || session.status === "idle" && Date.now() - Date.parse(session.lastActivityAt) < 12 * 3600000;
let showClosed = false;
try { showClosed = localStorage.getItem("codex-orch-show-closed") === "1"; } catch {}
$("showClosed").checked = showClosed;
$("showClosed").addEventListener("change", (e) => {
  showClosed = e.target.checked;
  if (showClosed) inactiveExpanded = true;
  try { localStorage.setItem("codex-orch-show-closed", showClosed ? "1" : "0"); } catch {}
  invalidate("nav");
});

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmtTok = (n) => !n ? "0" : n >= 1e6 ? (n / 1e6).toLocaleString("fr-FR", {maximumFractionDigits: 1}) + " M" : n >= 1000 ? (n / 1000).toLocaleString("fr-FR", {maximumFractionDigits: 1}) + " k" : String(n);
function fmtDur(ms) {
  if (!Number.isFinite(ms)) return "—";
  const minutes = Math.max(0, Math.floor(ms / 60000));
  if (minutes < 1) return Math.max(0, Math.round(ms / 1000)) + " s";
  return minutes < 60 ? minutes + " min" : Math.floor(minutes / 60) + " h " + (minutes % 60) + " min";
}
function fmtClock(ms) {
  if (!Number.isFinite(ms)) return "—";
  const seconds = Math.max(0, Math.floor(ms / 1000)), minutes = Math.floor(seconds / 60);
  const pad = (n) => String(n).padStart(2, "0");
  return (minutes >= 60 ? Math.floor(minutes / 60) + ":" + pad(minutes % 60) : pad(minutes)) + ":" + pad(seconds % 60);
}
function elapsed(j) {
  const f = facts(j), start = Date.parse(f.startedAt), end = f.endedAt ? Date.parse(f.endedAt) : Date.now();
  return Number.isFinite(end - start) ? Math.max(0, end - start) : 0;
}
const fmtDateTime = (value) => {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString("fr-FR", {day:"numeric", month:"short", year:"numeric", hour:"2-digit", minute:"2-digit", second:"2-digit"}).replace(/[\u00a0\u202f]/g, " ").replace(/ à |, /g, " ") : "—";
};
// Date sur une ligne, heure sur la suivante : les colonnes étroites ne se chevauchent plus.
const fmtStamp = (value) => { const text = fmtDateTime(value), cut = text.lastIndexOf(" "); return cut < 0 ? esc(text) : esc(text.slice(0, cut)) + "<br>" + esc(text.slice(cut + 1)); };
const fmtDay = (value) => { const date = new Date(value); return Number.isFinite(date.getTime()) ? date.toLocaleDateString("fr-FR", {day:"numeric", month:"short", year:"numeric"}) : "—"; };
const fmtHour = (value) => { const date = new Date(value); return Number.isFinite(date.getTime()) ? date.toLocaleTimeString("fr-FR", {hour:"2-digit", minute:"2-digit"}) : "—"; };
const fmtTime = (value) => {
  if (value === null || value === undefined || value === "") return "—";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "—";
  return date.toLocaleString("fr-FR", { ...(date.toDateString() === new Date().toDateString() ? {} : {day:"numeric", month:"short"}), hour:"2-digit", minute:"2-digit" }).replace(/ à |, /g, " ");
};
const reviewExplanation = () => "Codex a terminé. Claude relit et teste son travail avant de le fusionner ou de l'abandonner.";
const STATE_ICONS = {queued:"hourglass", running:"play", fixing:"refresh", done:"eye", merged:"check", discarded:"ban", failed:"x-circle", timeout:"clock", quota:"layers", cancelled:"stop", stale:"pause", decision:"person"};
const badge = (s, j) => {
  const state = needsReview(j) ? "done" : isStale(j) ? "stale" : s;
  return `<span class="badge s-${esc(state)}" title="${esc(state === "done" ? reviewExplanation() : state === "decision" ? "À toi : Claude attend ta réponse" : "Géré par Claude / Codex")}">${icon(STATE_ICONS[state] || "alert")}${esc(LABEL[state] || state)}${state === "decision" ? "" : logo("claude", 16)}</span>`;
};
const icon = (name) => {
  const paths = {
    calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>',
    pencil: '<path d="M4 20h4L19 9l-4-4L4 16v4ZM14 6l4 4"/>',
    image: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8" cy="8" r="2"/><path d="m3 18 6-6 4 4 3-3 5 5"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-8h.01"/>',
    download: '<path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4"/>',
    copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
    orbit: '<ellipse cx="12" cy="12" rx="10" ry="4" transform="rotate(-35 12 12)"/><ellipse cx="12" cy="12" rx="10" ry="4" transform="rotate(35 12 12)"/>',
    refresh: '<path d="M20 7v5h-5M4 17v-5h5M6 6a8 8 0 0 1 13 2M18 18a8 8 0 0 1-13-2"/>',
    stack: '<path d="m12 3 9 5-9 5-9-5 9-5Zm-9 9 9 5 9-5M3 16l9 5 9-5"/>',
    bell: '<path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4"/>',
    person: '<circle cx="12" cy="7" r="4"/><path d="M4 22v-3a8 8 0 0 1 16 0v3"/>',
    chrono: '<circle cx="12" cy="13" r="8"/><path d="M12 9v4l3 2M9 2h6m-3 0v3m6 1 2-2"/>',
    tokens: '<path d="m12 3 9 5-9 5-9-5 9-5Zm-9 9 9 5 9-5M3 16l9 5 9-5"/>',
    layers: '<path d="m12 3 9 5-9 5-9-5 9-5Zm-9 9 9 5 9-5M3 16l9 5 9-5"/>',
    chip: '<rect x="6" y="6" width="12" height="12" rx="2"/><path d="M9 1v5m6-5v5M9 18v5m6-5v5M1 9h5m-5 6h5m12-6h5m-5 6h5M10 10h4v4h-4Z"/>',
    gauge: '<path d="M3 18a10 10 0 1 1 18 0M12 13l5-5M6 13h.01M12 6h.01M18 13h.01"/><circle cx="12" cy="13" r="1"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 6v6l4 2"/>',
    eye: '<path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>',
    check: '<circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/>',
    ban: '<circle cx="12" cy="12" r="9"/><path d="m6 6 12 12"/>',
    'x-circle': '<circle cx="12" cy="12" r="9"/><path d="m9 9 6 6m0-6-6 6"/>',
    hourglass: '<path d="M5 3h14M5 21h14M7 3v4l10 10v4M17 3v4L7 17v4"/>',
    play: '<path d="m6 3 15 9-15 9Z"/>',
    stop: '<rect x="4" y="4" width="16" height="16" rx="2"/>',
    pause: '<path d="M8 4v16M16 4v16"/>',
    book: '<path d="M12 5v16M12 5C8 2 4 3 2 4v16c4-2 7-1 10 1 3-2 6-3 10-1V4c-2-1-6-2-10 1Z"/>',
    chart: '<path d="M4 20V10m8 10V4m8 16V8"/>',
    bolt: '<path d="m13 2-9 12h7l-1 8 10-13h-8Z"/>',
    users: '<circle cx="9" cy="8" r="3"/><path d="M2 21v-3a7 7 0 0 1 14 0v3M16 5a3 3 0 0 1 0 6m3 4a6 6 0 0 1 3 6"/>',
    alert: '<circle cx="12" cy="12" r="9"/><path d="M12 7v6m0 4h.01"/>',
    external: '<path d="M14 3h7v7m0-7L11 13M10 4H4v16h16v-6"/>',
    search: '<circle cx="10.5" cy="10.5" r="7.5"/><path d="m16 16 5 5"/>',
    close: '<path d="m6 6 12 12M6 18 18 6"/>',
    more: '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
    'arrow-left': '<path d="M20 12H4m7-7-7 7 7 7"/>',
    'arrow-right': '<path d="M4 12h16m-7-7 7 7-7 7"/>',
    'chevron-down': '<path d="m6 9 6 6 6-6"/>',
    folder: '<path d="M3 7V4h6l2 3h10v13H3Z"/>',
    code: '<path d="m8 5-6 7 6 7m8-14 6 7-6 7m-3-16-2 18"/>',
  };
  return `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${paths[name] || paths.alert}</svg>`;
};

function projectIdentity(project = {}) {
  const key = String(project.key || project.root || "unknown");
  let hash = 0;
  for (const char of key) hash = (Math.imul(hash, 31) + char.charCodeAt(0)) >>> 0;
  return {...project, key, name:project.name || "Projet inconnu",
    hue:Number.isInteger(project.hue) && project.hue >= 0 && project.hue < 360 ? project.hue : hash % 360,
    mascot:Number.isInteger(project.mascot) && project.mascot >= 1 && project.mascot <= 8 ? project.mascot : hash % 8 + 1,
    kind:["rust", "node", "python", "dotnet", "go", "web", "docs", "other"].includes(project.kind) ? project.kind : "other"};
}
const jobProject = (j) => projectIdentity(j.project || {key:j.repoRoot || j.repoName, name:j.repoName, root:j.repoRoot});
const projectStyle = (p) => `--p-hue:${projectIdentity(p).hue}`;
function kindIcon(kind) {
  const paths = {
    rust:'<path d="m9 3 1-2h4l1 2 3 1 2 3-1 2 1 3-2 3-3 1-1 2h-4l-1-2-3-1-2-3 1-3-1-2 2-3Z" transform="translate(0 2)"/><circle cx="12" cy="12" r="4"/>',
    node:'<path d="m12 2 9 5v10l-9 5-9-5V7Z"/><path d="M8 15V9l8 6V9"/>',
    python:'<path d="M5 12V7a4 4 0 0 1 4-4h5a3 3 0 0 1 3 3v6H7a4 4 0 0 0-4 4v1M19 12v5a4 4 0 0 1-4 4h-5a3 3 0 0 1-3-3v-6h10a4 4 0 0 0 4-4V7"/><path d="M10 6h1m2 12h1"/>',
    dotnet:'<path d="m9 3-3 18M18 3l-3 18M3 9h18M2 15h18"/>',
    go:'<path d="M2 7h8M1 12h6M3 17h7M21 8a7 7 0 1 0 0 8v-4h-6"/>',
    web:'<circle cx="12" cy="12" r="9"/><ellipse cx="12" cy="12" rx="4" ry="9"/><path d="M3 12h18"/>',
    docs:'<path d="M5 2h9l5 5v15H5ZM14 2v6h5M8 12h8M8 16h8"/>',
    other:'<path d="m8 5-6 7 6 7m8-14 6 7-6 7m-3-16-2 18"/>'
  };
  return `<svg class="kind-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${paths[kind] || paths.other}</svg>`;
}
function mascotHtml(project, idle = false) {
  const p = projectIdentity(project);
  return `<span class="mascot" style="${projectStyle(p)}" aria-hidden="true"><img src="/assets/mascot-${idle ? "idle" : p.mascot}.png" width="128" height="128" alt="">${robotSvg(idle ? "sleeping" : "project")}</span>`;
}
// L'événement error ne remonte pas : capture aussi les images ajoutées par les rafraîchissements.
globalThis.document?.addEventListener?.("error", (event) => {
  const image = event.target;
  if (image?.tagName === "IMG" && image.parentElement?.classList.contains("mascot")) image.parentElement.classList.add("image-failed");
}, true);
function projectChip(project, options = {}) {
  const p = projectIdentity(project), tag = options.filter ? "button" : "span";
  return `<${tag} class="project-chip" style="${projectStyle(p)}"${options.filter ? ` data-${options.filter}="${esc(p.key)}" aria-pressed="${esc(options.selected === p.key)}"` : ""}><span class="project-dot" aria-hidden="true"></span>${options.mascot ? mascotHtml(p) : ""}${kindIcon(p.kind)}<span class="project-chip-name" title="${esc(p.name)}">${esc(p.name)}</span></${tag}>`;
}
