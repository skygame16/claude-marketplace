// 20-alerts: scripts; globals: alertsEnabled, notified, observedJobs, observedSessions, observedQuotas, renderAlerts, notifyOnce, checkJobAlerts, checkSessionAlerts, checkQuotaAlerts.
let alertsEnabled = false;
try { alertsEnabled = localStorage.getItem("codex-orch-alerts") === "1"; } catch {}
const notified = new Set();
let observedJobs = null;
let observedSessions = null;
const observedQuotas = new Map();
function renderAlerts() {
  const supported = typeof Notification !== "undefined";
  const denied = supported && Notification.permission === "denied";
  const enabled = supported && !denied && alertsEnabled && Notification.permission === "granted";
  const button = $("alerts");
  button.innerHTML = icon("bell") + (enabled ? " Alertes : activées" : " Alertes : désactivées"); button.disabled = !supported || denied;
  button.setAttribute("aria-pressed", String(enabled));
  button.title = !supported ? "Alertes indisponibles dans ce navigateur" : denied ? "Alertes refusées : autorisez-les dans les paramètres du navigateur" : enabled ? "Alertes activées" : "Alertes désactivées";
}
$("alerts").addEventListener("click", async () => {
  if (typeof Notification === "undefined" || Notification.permission === "denied") return;
  try {
    if (alertsEnabled && Notification.permission === "granted") alertsEnabled = false;
    else alertsEnabled = (await Notification.requestPermission()) === "granted";
    try { localStorage.setItem("codex-orch-alerts", alertsEnabled ? "1" : "0"); } catch {}
  } catch { alertsEnabled = false; }
  renderAlerts();
});
function notifyOnce(id, title, jobId) {
  if (!alertsEnabled || typeof Notification === "undefined" || Notification.permission !== "granted" || notified.has(id)) return;
  const key = "codex-orch-alert:" + id;
  try { if (sessionStorage.getItem(key)) { notified.add(id); return; } } catch {}
  try {
    const notification = new Notification(title);
    notified.add(id);
    try { sessionStorage.setItem(key, "1"); } catch {}
    notification.onclick = () => {
      window.focus();
      if (jobId) {
        const job = jobs.find((j) => j.id === jobId);
        if (job) {
          navigate({tab:"direct", project:job.project?.key, filter:job.project?.key, job:job.id});
        }
      }
      notification.close();
    };
  } catch { /* Notification non prise en charge sur certaines plateformes. */ }
}
function checkJobAlerts(next) {
  if (observedJobs) for (const job of next) {
    const previous = observedJobs.get(job.id);
    if (previous === job.state) continue;
    const event = JSON.stringify([job.id, job.state, job.runs?.length || 0]);
    // La revue est du travail de Claude, pas une sollicitation de l'utilisateur.
    if (isInterrupted(job)) notifyOnce("failure:" + event, `Claude s'en occupe · ${issueLabel(job)} : ${job.spec || "Tâche sans titre"}`, job.id);
  }
  observedJobs = new Map(next.map((j) => [j.id, j.state]));
}
function checkSessionAlerts(next) {
  if (observedSessions) for (const session of next) {
    const decision = sessionDecision(session), previous = observedSessions.get(session.sessionId);
    if (awaitsDecision(session) && previous !== decision) {
      notifyOnce(JSON.stringify(["decision", session.sessionId, decision, session.lastActivityAt || session.startedAt || ""]), "À toi de répondre · " + (session.name || "Sans nom") + " · " + decision);
    }
  }
  observedSessions = new Map(next.map((s) => [s.sessionId, awaitsDecision(s) ? sessionDecision(s) : null]));
}
function checkQuotaAlerts(data) {
  for (const [provider, snapshot] of [["claude", data.claude], ["chatgpt", data.codex]]) {
    for (const [name, value] of [["5h", snapshot?.primary], ["7d", snapshot?.secondary]]) {
      if (!value || !Number.isFinite(value.usedPercent)) continue;
      const key = provider + ":" + name, previous = observedQuotas.get(key);
      const current = { reset: value.resetsAt ?? null, used: value.reset ? 0 : value.usedPercent, at: Date.parse(snapshot.observedAt) };
      if (previous && current.at < previous.at) continue;
      if (previous) for (const threshold of [80, 95]) {
        const before = previous.reset === current.reset ? previous.used : 0;
        if (before <= threshold && current.used > threshold) notifyOnce(JSON.stringify([key, current.reset, threshold]), `Quota ${provider === "claude" ? "Claude" : "ChatGPT"} ${name === "5h" ? "5 heures" : "7 jours"} : plus que ${remaining(current.used)} %`);
      }
      observedQuotas.set(key, current);
    }
  }
  renderAlerts();
}
renderAlerts();

