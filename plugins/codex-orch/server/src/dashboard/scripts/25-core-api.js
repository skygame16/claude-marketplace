// 25-core-api: scripts; globals: api.
async function api(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (token && localMode) headers["x-codex-orch-token"] = token;
  if ((opts.method || "GET").toUpperCase() === "POST") headers["x-codex-orch-csrf"] = "1";
  let r;
  try { r = await fetch(path, { cache: "no-cache", ...opts, headers }); }
  catch (error) { $("offline").hidden = false; throw error; }
  updateOffline();
  if (opts.imageBlob && r.ok) return r.blob();
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(r.status === 403
    ? localMode ? "Ouvrez le tableau de bord depuis /codex-orch:dashboard ou https://<hôte distant>" : "Session Cloudflare expirée, rechargez la page"
    : body?.error || ("HTTP " + r.status));
  return body || {};
}


