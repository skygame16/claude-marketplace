// 99-loop: scripts; globals: prevStates, ticking, pageHidden, tick.
let prevStates = "", ticking = false;
const pageHidden = () => typeof document !== "undefined" && document.hidden === true;
async function tick() {
  // Pas de requêtes empilées si le serveur répond lentement, ni de travail onglet masqué.
  if (ticking || pageHidden()) return;
  ticking = true;
  try {
    const r = await api("/api/jobs");
    jobs = Array.isArray(r.jobs) ? r.jobs.filter((j) => j && typeof j === "object") : []; meta = r;
    checkJobAlerts(jobs);
    $("conn").textContent = "à jour";
    $("conn").className = "conn";
    // Une tâche ouverte reste affichée même si elle devient close (fusionnée, abandonnée…).
    const keepOpen = detailOpen && jobs.some((j) => j.id === selected);
    if (!keepOpen && !visibleJobs().some((j) => j.id === selected)) {
      selected = null;
      if (!selected && detailOpen) { detailOpen = false; syncDetailModal(); }
      detail = null; renderDetail();
    }
    invalidate("jobs");
    const sel = jobs.find((j) => j.id === selected);
    const states = jobs.map((j) => j.id + j.state + j.updatedAt).join();
    if (sel && (isActive(sel) || states !== prevStates || !detail || detail.id !== sel.id) && Date.now() - lastDetailAt > 2500) loadDetail();
    prevStates = states;
  } catch (e) {
    $("conn").textContent = "hors ligne";
    $("conn").className = "conn bad";
  } finally { ticking = false; }
}
setInterval(tick, 2000);
setInterval(() => { if (!pageHidden()) loadOverview(); }, 10000);
setInterval(() => { if (!pageHidden()) invalidate("clock"); }, 1000);
// Retour sur l'onglet : données fraîches tout de suite plutôt qu'au prochain intervalle.
globalThis.document?.addEventListener?.("visibilitychange", () => { if (!pageHidden()) { tick(); loadOverview(); } });
invalidate("nav");
motionArrival();
tick(); loadOverview();
