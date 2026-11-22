// 74-loop-overview: scripts; globals: loadOverview.
async function loadOverview() {
  try {
    overview = await api("/api/overview");
    checkSessionAlerts(sessions());
    checkQuotaAlerts(overview);
    $("overviewError").textContent = "";
    $("accessUser").hidden = overview.mode !== "remote" || !overview.user;
    $("accessUser").textContent = overview.mode === "remote" ? overview.user || "" : "";
    invalidate("overview");
  } catch (e) { $("overviewError").textContent = e.message; }
}

