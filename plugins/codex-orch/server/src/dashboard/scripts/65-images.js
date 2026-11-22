// Authenticated image library and viewer; blobs belong to their visible consumers.
let imageThreads = [], imagesAt = 0, imagesLoading = false;
const imageBlobs = new Map(), imagePending = new WeakSet(), imageObserved = new Set();
let imageObserver = null, viewerItems = [], viewerIndex = 0, viewerSource = null, viewerBlob = null, viewerGeneration = 0;
function imageTitle(entry) {
  const job = entry.job;
  return job ? [job.title || job.spec, job.claudeSession?.name, job.project?.name].filter(Boolean).join(" · ") : "Conversation Codex hors codex-orch";
}
function imageGrid(entry) {
  return `<div class="image-grid">${entry.images.map((image) => `<button class="image-thumb" data-image-thread="${esc(entry.thread)}" data-image-name="${esc(image.name)}" aria-label="Agrandir ${esc(image.name)}"><img alt="${esc(image.name)}" loading="lazy"><span>${esc(image.name)}</span></button>`).join("")}</div>`;
}
function detailImagesHtml(job) {
  const entry = imageThreads.find((entry) => entry.thread === job.sessionId);
  return entry ? `<section class="detail-images"><h3>Images</h3>${imageGrid(entry)}</section>` : "";
}
function renderImages() {
  const root = $("imageLibrary");
  const opened = new Set([...(root.querySelectorAll?.("details[open]") || [])].map((el) => el.dataset.imageGroup));
  const changed = setHtml(root, imageThreads.length ? imageThreads.map((entry) => `<details class="image-group" data-image-group="${esc(entry.thread)}"><summary>${esc(imageTitle(entry))}<span>${esc(fmtTime(entry.images[0]?.mtime))} · ${entry.images.length} images</span></summary>${imageGrid(entry)}</details>`).join("") : '<p class="note">Aucune image générée.</p>');
  if (changed) root.querySelectorAll?.("details").forEach((group) => {
    group.open = opened.has(group.dataset.imageGroup);
    group.addEventListener("toggle", () => { releaseImageBlobs(); if (group.open) bindImageThumbnails(group); });
  });
  bindImageThumbnails(root);
}
function imageVisible(button) {
  return button.isConnected && !button.closest("[hidden]") && !button.closest("details:not([open])");
}
function releaseImageBlobs() {
  for (const button of imageObserved) if (!imageVisible(button)) { imageObserver?.unobserve(button); imageObserved.delete(button); }
  for (const [button, url] of imageBlobs) if (!imageVisible(button)) {
    URL.revokeObjectURL(url); imageBlobs.delete(button); button.querySelector("img")?.removeAttribute("src");
  }
}
async function loadThumbnail(button) {
  if (!imageVisible(button) || imageBlobs.has(button) || imagePending.has(button)) return;
  imagePending.add(button);
  try {
    const blob = await api(`/api/images/${encodeURIComponent(button.dataset.imageThread)}/${encodeURIComponent(button.dataset.imageName)}`, {imageBlob:true});
    if (!imageVisible(button)) return;
    const url = URL.createObjectURL(blob); imageBlobs.set(button, url); button.querySelector("img").src = url;
  } catch { button.setAttribute("title", "Image indisponible"); }
  finally { imagePending.delete(button); }
}
function bindImageThumbnails(root) {
  releaseImageBlobs();
  if (!imageObserver && typeof IntersectionObserver !== "undefined") imageObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) if (entry.isIntersecting) { imageObserver.unobserve(entry.target); imageObserved.delete(entry.target); loadThumbnail(entry.target); }
  });
  root.querySelectorAll?.(".image-thumb").forEach((button) => {
    if (!imageVisible(button) || imageBlobs.has(button) || imagePending.has(button)) return;
    if (imageObserver) { imageObserved.add(button); imageObserver.observe(button); } else loadThumbnail(button);
  });
}
async function refreshImages() {
  if (imagesLoading || Date.now() - imagesAt < 30000 || !(currentTab === "images" || detailOpen) || document.hidden) return;
  imagesLoading = true; imagesAt = Date.now();
  try {
    const result = await api("/api/images");
    imageThreads = Array.isArray(result) ? result : [];
    invalidate("images");
  } catch (error) { toast("Images : " + error.message); }
  finally { imagesLoading = false; }
}
async function showViewerImage() {
  const generation = ++viewerGeneration, item = viewerItems[viewerIndex];
  if (!item) return;
  if (viewerBlob) URL.revokeObjectURL(viewerBlob);
  viewerBlob = null; $("viewerImage").removeAttribute("src");
  $("viewerCaption").textContent = item.name + " · " + fmtTime(item.mtime);
  $("imagePrevious").disabled = viewerIndex === 0;
  $("imageNext").disabled = viewerIndex === viewerItems.length - 1;
  $("imageJob").hidden = !item.job;
  try {
    const blob = await api(`/api/images/${encodeURIComponent(item.thread)}/${encodeURIComponent(item.name)}`, {imageBlob:true});
    if (generation !== viewerGeneration || !$("imageViewer").open) return;
    viewerBlob = URL.createObjectURL(blob); $("viewerImage").src = viewerBlob; $("viewerImage").alt = item.name;
  } catch (error) { if (generation === viewerGeneration) $("viewerCaption").textContent = "Image indisponible : " + error.message; }
}
function openImage(button) {
  const entry = imageThreads.find((entry) => entry.thread === button.dataset.imageThread);
  if (!entry) return;
  viewerItems = entry.images.map((image) => ({...image, thread:entry.thread, job:entry.job}));
  viewerIndex = Math.max(0, viewerItems.findIndex((image) => image.name === button.dataset.imageName));
  viewerSource = button; $("imageViewer").showModal(); showViewerImage();
}
for (const id of ["imageLibrary", "detail"]) $(id).addEventListener("click", (event) => {
  const button = event.target.closest(".image-thumb"); if (button) openImage(button);
});
$("imagePrevious").addEventListener("click", () => { if (viewerIndex > 0) { viewerIndex--; showViewerImage(); } });
$("imageNext").addEventListener("click", () => { if (viewerIndex < viewerItems.length - 1) { viewerIndex++; showViewerImage(); } });
$("imageClose").addEventListener("click", () => $("imageViewer").close());
$("imageJob").addEventListener("click", () => {
  const job = viewerItems[viewerIndex]?.job; $("imageViewer").close(); if (job) navigate({job:job.jobId});
});
$("imageViewer").addEventListener("close", () => {
  viewerGeneration++; if (viewerBlob) URL.revokeObjectURL(viewerBlob); viewerBlob = null;
  $("viewerImage").removeAttribute("src"); const replacement = [...(document.querySelectorAll?.(".image-thumb") || [])].find((button) => imageVisible(button) && button.dataset.imageThread === viewerSource?.dataset.imageThread && button.dataset.imageName === viewerSource?.dataset.imageName);
  refocus(viewerSource?.isConnected ? viewerSource : replacement || $("imagesTab")); viewerItems = [];
});
globalThis.addEventListener?.("pagehide", () => { for (const url of imageBlobs.values()) URL.revokeObjectURL(url); imageBlobs.clear(); if (viewerBlob) URL.revokeObjectURL(viewerBlob); });
registerView({id:"images", tab:"images", render:renderImages, deps:["images", "nav"]});
registerView({id:"image-refresh", render:() => {
  releaseImageBlobs(); refreshImages();
  if (currentTab === "images") bindImageThumbnails($("imageLibrary"));
  if (detailOpen) bindImageThumbnails($("detail"));
}, deps:["nav", "clock", "jobs"]});
