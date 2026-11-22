// 91-resize: scripts; globals: setListShare.
// Poignée entre la liste des projets et le détail d'une tâche (écran large) : souris, tactile ou flèches.
const LIST_SHARE_KEY = "codex-orch-list-share";
function setListShare(share, save = true) {
  const main = $("detailResizer").parentElement;
  if (share == null) {
    main.style.removeProperty("--list-share");
    $("detailResizer").setAttribute("aria-valuenow", "58");
    try { if (save) localStorage.removeItem(LIST_SHARE_KEY); } catch {}
    return;
  }
  const value = Math.round(Math.min(75, Math.max(25, share)));
  main.style.setProperty("--list-share", value + "%");
  $("detailResizer").setAttribute("aria-valuenow", String(value));
  try { if (save) localStorage.setItem(LIST_SHARE_KEY, String(value)); } catch {}
}
try { const saved = Number(localStorage.getItem(LIST_SHARE_KEY)); if (saved) setListShare(saved, false); } catch {}

$("detailResizer").addEventListener("pointerdown", (event) => {
  const handle = event.currentTarget, main = handle.parentElement;
  event.preventDefault();
  handle.setPointerCapture?.(event.pointerId);
  handle.classList.add("dragging");
  const move = (e) => { const box = main.getBoundingClientRect(); setListShare((e.clientX - box.left) / box.width * 100); };
  const stop = () => {
    handle.classList.remove("dragging");
    handle.removeEventListener("pointermove", move);
    handle.removeEventListener("pointerup", stop);
    handle.removeEventListener("pointercancel", stop);
  };
  handle.addEventListener("pointermove", move);
  handle.addEventListener("pointerup", stop);
  handle.addEventListener("pointercancel", stop);
});
$("detailResizer").addEventListener("keydown", (event) => {
  const now = Number(event.currentTarget.getAttribute("aria-valuenow")) || 58;
  if (event.key === "ArrowLeft" || event.key === "ArrowRight") { event.preventDefault(); setListShare(now + (event.key === "ArrowLeft" ? -5 : 5)); }
  else if (event.key === "Home") { event.preventDefault(); setListShare(25); }
  else if (event.key === "End") { event.preventDefault(); setListShare(75); }
});
// Double-clic : retour à la répartition par défaut.
$("detailResizer").addEventListener("dblclick", () => setListShare(null));
