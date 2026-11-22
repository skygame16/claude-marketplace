// 72-quotas-refresh: scripts; globals: refreshCodex.
$("quotas").addEventListener("click", (e) => {
  if (e.target.closest("#refreshCodex")) refreshCodex();
});

async function refreshCodex() {
  if (refreshingCodex) return;
  refreshingCodex = true; invalidate("overview");
  try {
    const r = await api("/api/codex-limits/refresh", { method: "POST" });
    if (!r.ok) throw new Error(r.error || "Rafraîchissement ChatGPT impossible");
    overview = { ...overview, codex: r.codex ?? null };
    checkQuotaAlerts(overview);
    $("overviewError").textContent = "";
    toast("Quotas ChatGPT actualisés.");
  } catch (e) {
    $("overviewError").textContent = e.message;
    toast("Échec : " + e.message);
  } finally { refreshingCodex = false; invalidate("overview"); }
}

