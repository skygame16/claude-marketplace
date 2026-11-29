// Authenticated image library and viewer; blobs belong to their visible consumers.
let imageThreads = null, imagesAt = 0, imagesLoading = false;
const imageBlobs = new Map(), imagePending = new WeakSet(), imageObserved = new Set();
let imageObserver = null;
let visibleImageItems = [], imageSearchTimer;
const imageFields = {
  query: { id:"imageSearch", param:"iq" },
  project: { id:"imageProject", param:"ip", dynamic:true },
  thread: { id:"imageConversation", param:"ic", dynamic:true },
  format: { id:"imageFormat", param:"if", values:["png", "jpeg", "webp"] },
  period: { id:"imagePeriod", param:"id", values:["today", "7d", "30d"] },
  orientation: { id:"imageOrientation", param:"io", values:["portrait", "landscape", "square"] },
  sort: { id:"imageSort", param:"is", values:["old", "size"] },
  group: { id:"imageGrouping", param:"ig", values:["day", "project", "thread"] },
};
const imageDefaults = Object.fromEntries(Object.entries(imageFields).map(([key, field]) => [key, field.dynamic ? null : ""]));
const imageState = {...imageDefaults};
const imageDensities = ["small", "medium", "large"];
const imageDensityKey = "codex-orch-image-density";
let imageDensity = "medium";
try {
  const stored = localStorage.getItem(imageDensityKey);
  if (imageDensities.includes(stored)) imageDensity = stored;
} catch {}

function imageTitle(entry) {
  const job = entry.job;
  return job ? [job.title || job.spec || job.jobId, job.claudeSession?.name, job.project?.name].filter(Boolean).join(" · ") : "Conversation Codex hors codex-orch";
}
function imagesForThread(entry) {
  const {thread, job} = entry;
  const title = imageTitle(entry), projectKey = job?.project?.key ?? "", projectName = job?.project?.name || "Hors codex-orch";
  return entry.images.map(({name, size, mtime, format, width, height}) => {
    const extension = name.includes(".") ? name.split(".").pop() : "";
    const type = (format || extension).toLowerCase();
    return {thread, name, size, mtime, format:type === "jpg" ? "jpeg" : type, width, height, job, title, projectKey, projectName};
  });
}
function imageItems() {
  return (imageThreads || []).flatMap(imagesForThread);
}
const normalizeImageSearch = (value) => value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
const hasImageDimensions = ({width, height}) => Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0;
function filterImages(items, state) {
  const query = normalizeImageSearch(state.query || "").trim();
  const now = Date.now();
  const start = state.period === "today" ? new Date(now).setHours(0, 0, 0, 0)
    : state.period === "7d" ? now - 7 * 86400000
    : state.period === "30d" ? now - 30 * 86400000 : null;
  return items.filter((item) => {
    if (state.project != null && item.projectKey !== state.project) return false;
    if (state.thread != null && item.thread !== state.thread) return false;
    if (state.format && item.format !== state.format) return false;
    if (start !== null && !(item.mtime >= start && item.mtime <= now)) return false;
    if (state.orientation) {
      if (!hasImageDimensions(item)) return false;
      const ratio = item.width / item.height;
      const orientation = ratio < .95 ? "portrait" : ratio > 1.05 ? "landscape" : "square";
      if (orientation !== state.orientation) return false;
    }
    return !query || normalizeImageSearch([item.title, item.job?.spec, item.projectName, item.thread, item.name].join(" ")).includes(query);
  }).sort((a, b) => {
    const order = state.sort === "old" ? a.mtime - b.mtime : state.sort === "size" ? b.size - a.size : b.mtime - a.mtime;
    return order || a.name.localeCompare(b.name, "fr");
  });
}
function imageGroups(items, state) {
  if (!imageFields.group.values.includes(state.group)) return [{title:"", items}];
  const groups = new Map();
  for (const item of items) {
    let key, title;
    switch (state.group) {
      case "day": key = title = fmtDay(item.mtime); break;
      case "project": key = item.projectKey; title = item.projectName; break;
      case "thread": key = item.thread; title = item.title; break;
    }
    if (!groups.has(key)) groups.set(key, {title, items:[]});
    groups.get(key).items.push(item);
  }
  return [...groups.values()];
}
function imageChoices(items) {
  return {
    project: new Map(items.map((item) => [item.projectKey, item.projectName])),
    thread: new Map(items.map((item) => [item.thread, item.title])),
  };
}
function validateImageChoices(choices) {
  for (const [key, options] of Object.entries(choices)) {
    if (imageState[key] !== null && !options.has(imageState[key])) imageState[key] = null;
  }
}
function cancelImageSearch() {
  if (imageSearchTimer === undefined) return;
  clearTimeout(imageSearchTimer);
  imageSearchTimer = undefined;
}
function readImageState() {
  cancelImageSearch();
  const params = new URLSearchParams(location.hash.slice(1));
  for (const [key, {param, values}] of Object.entries(imageFields)) {
    const value = params.get(param);
    imageState[key] = value !== null && (!values || values.includes(value)) ? value : imageDefaults[key];
  }
  if (imageThreads !== null) validateImageChoices(imageChoices(imageItems()));
  $("imageSearch").value = imageState.query;
  return imageState;
}
function writeImageState() {
  const params = new URLSearchParams(location.hash.slice(1));
  for (const [key, {param}] of Object.entries(imageFields)) {
    if (imageState[key] === imageDefaults[key]) params.delete(param);
    else params.set(param, imageState[key]);
  }
  const hash = params.size ? "#" + params.toString() : "";
  if (hash === location.hash) return;
  if (globalThis.history?.replaceState) history.replaceState(history.state, "", hash || location.pathname + location.search);
  else location.hash = hash;
}
function resetImageFilters() {
  cancelImageSearch();
  Object.assign(imageState, imageDefaults);
  $("imageSearch").value = "";
  writeImageState();
  renderImages();
}
function syncImageReset() {
  const count = Object.keys(imageFields).filter((key) => key !== "query" && imageState[key] !== imageDefaults[key]).length;
  $("imageFiltersToggle").textContent = count ? "Filtres · " + count : "Filtres";
  $("imageReset").disabled = !$("imageSearch").value && !count;
}
function syncImageControls(choices) {
  for (const [key, {id, dynamic}] of Object.entries(imageFields)) {
    if (key === "query") continue;
    const control = $(id);
    if (dynamic) {
      const options = [...choices[key]].sort((a, b) => a[1].localeCompare(b[1], "fr"));
      setHtml(control, '<option value="">Tous</option>' + options.map(([value, label]) =>
        `<option value=":${esc(value)}">${esc(label)}</option>`).join(""));
    }
    control.value = dynamic && imageState[key] !== null ? ":" + imageState[key] : imageState[key] ?? "";
  }
  syncImageReset();
}
function applyImageDensity() {
  const root = $("imageLibrary");
  root.classList.remove(...imageDensities.map((density) => "image-density-" + density));
  root.classList.add("image-density-" + imageDensity);
  $("imageDensity").querySelectorAll?.("[data-image-density]").forEach((button) =>
    button.setAttribute("aria-pressed", String(button.dataset.imageDensity === imageDensity)));
}
const imageCount = (count) => count + (count === 1 ? " image" : " images");
const imageDimensions = (item) => hasImageDimensions(item) ? item.width + " × " + item.height + " px" : "Dimensions inconnues";
function imageWeight(size) {
  if (!Number.isFinite(size)) return "Poids inconnu";
  const unit = size >= 1048576 ? "Mio" : size >= 1024 ? "Kio" : "o";
  const value = size / (unit === "Mio" ? 1048576 : unit === "Kio" ? 1024 : 1);
  return value.toLocaleString("fr-FR", {maximumFractionDigits:1}) + " " + unit;
}
function imageMetadata(item) {
  return [imageDimensions(item), fmtTime(item.mtime), item.projectName].join(" · ");
}
function imageGrid(items, library = false) {
  return `<div class="image-grid">${items.map((item, index) => {
    const dimensions = hasImageDimensions(item) ? ` width="${esc(item.width)}" height="${esc(item.height)}"` : "";
    const metadata = esc(imageMetadata(item));
    return `<button type="button" class="image-thumb" data-image-thread="${esc(item.thread)}" data-image-name="${esc(item.name)}" tabindex="${!library && index === 0 ? 0 : -1}" aria-label="${esc(item.name)} · ${metadata}">
      <span class="image-preview"><img alt=""${dimensions}><span class="image-unavailable" role="status">${icon("image")} Indisponible</span><span class="image-overlay" aria-hidden="true">${metadata}</span></span>
      <span class="image-filename">${esc(item.name)}</span><span class="image-properties">${esc(imageDimensions(item))} · ${esc(imageWeight(item.size))}</span>
    </button>`;
  }).join("")}</div>`;
}
function detailImageItems(thread) {
  const entry = imageThreads?.find((entry) => entry.thread === thread);
  return entry ? filterImages(imagesForThread(entry), imageDefaults) : [];
}
function detailImagesHtml(job) {
  const items = detailImageItems(job.sessionId);
  return items.length ? `<section class="detail-images"><h3>Images</h3>${imageGrid(items)}</section>` : "";
}
const imageMatchesButton = (item, button) => item.thread === button.dataset.imageThread && item.name === button.dataset.imageName;
function renderImages() {
  const root = $("imageLibrary"), items = imageItems(), choices = imageChoices(items);
  const loading = imageThreads === null;
  if (!loading) validateImageChoices(choices);
  syncImageControls(choices);
  applyImageDensity();
  const groups = imageGroups(filterImages(items, imageState), imageState);
  visibleImageItems = groups.flatMap((group) => group.items);
  const count = loading ? "" : imageCount(visibleImageItems.length) + " sur " + items.length;
  const counter = $("imageCount");
  if (counter.textContent !== count) counter.textContent = count;
  root.setAttribute("aria-busy", String(loading));
  let html;
  if (loading) html = '<div class="image-grid" aria-hidden="true">' + '<div class="image-placeholder image-preview"></div>'.repeat(8) + '</div>';
  else if (!items.length) html = '<div class="image-empty"><h3>Aucune image générée</h3><p>Les images créées par Codex dans <code>~/.codex/generated_images</code> apparaîtront ici.</p></div>';
  else if (!visibleImageItems.length) html = '<div class="image-empty"><h3>Aucune image ne correspond à ces filtres</h3><button type="button" class="btn" data-reset-image-filters>Réinitialiser les filtres</button></div>';
  else html = groups.map(({title, items: groupItems}) => imageState.group
    ? `<section class="image-group"><h3>${esc(title)} <span>· ${imageCount(groupItems.length)}</span></h3>${imageGrid(groupItems, true)}</section>`
    : imageGrid(groupItems, true)).join("");
  const previous = root.querySelector?.(".image-thumb[tabindex='0']");
  const restoreFocus = previous && previous === document.activeElement;
  if (setHtml(root, html)) {
    const buttons = [...(root.querySelectorAll?.(".image-thumb") || [])];
    const next = previous && buttons.find((button) => imageMatchesButton({
      thread:previous.dataset.imageThread, name:previous.dataset.imageName,
    }, button)) || buttons[0];
    if (next) next.tabIndex = 0;
    if (restoreFocus) refocus(next || $("imageSearch"));
  }
  bindImageThumbnails(root);
}
function imageVisible(button) {
  return button.isConnected && !button.closest("[hidden]") && !button.closest("details:not([open])");
}
function releaseImageBlobs() {
  for (const button of imageObserved) if (!imageVisible(button)) { imageObserver?.unobserve(button); imageObserved.delete(button); }
  for (const button of imageBlobs.keys()) if (!imageVisible(button)) releaseThumbnail(button);
}
function releaseThumbnail(button) {
  const url = imageBlobs.get(button);
  if (!url) return;
  URL.revokeObjectURL(url);
  imageBlobs.delete(button);
  const image = button.querySelector("img");
  image.onload = image.onerror = null;
  image.removeAttribute("src");
  button.classList.remove("is-loaded");
}
const fetchImageBlob = (thread, name) => api(`/api/images/${encodeURIComponent(thread)}/${encodeURIComponent(name)}`, {imageBlob:true});
async function loadThumbnail(button) {
  if (!imageVisible(button) || imageBlobs.has(button) || imagePending.has(button)) return;
  imagePending.add(button);
  try {
    const blob = await fetchImageBlob(button.dataset.imageThread, button.dataset.imageName);
    if (!imageVisible(button)) return;
    const image = button.querySelector("img");
    const url = URL.createObjectURL(blob);
    imageBlobs.set(button, url);
    image.onload = () => button.classList.add("is-loaded");
    image.onerror = () => {
      releaseThumbnail(button);
      button.classList.add("is-unavailable");
    };
    image.src = url;
  } catch { button.classList.add("is-unavailable"); }
  finally { imagePending.delete(button); }
}
function bindImageThumbnails(root) {
  releaseImageBlobs();
  if (!imageObserver && typeof IntersectionObserver !== "undefined") imageObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) if (entry.isIntersecting) { imageObserver.unobserve(entry.target); imageObserved.delete(entry.target); loadThumbnail(entry.target); }
  });
  root.querySelectorAll?.(".image-thumb").forEach((button) => {
    if (!imageVisible(button) || imageBlobs.has(button) || imagePending.has(button) || imageObserved.has(button) || button.classList.contains("is-unavailable")) return;
    if (imageObserver) { imageObserved.add(button); imageObserver.observe(button); } else loadThumbnail(button);
  });
}

let viewerItems = [], viewerIndex = 0, viewerSource = null, viewerSourceRoot = null, viewerObserver = null, viewerVersion = 0;
const viewerBlobs = new Map();
const viewerZoom = {scale:1, x:0, y:0, fit:1, width:0, height:0};
const viewerPointers = new Map();
let viewerGesture = null, viewerTap = null;

function setViewerInfo(expanded) {
  $("imageInfo").setAttribute("aria-expanded", String(expanded));
  $("viewerInfo").hidden = !expanded;
}
function renderViewerMetadata(item) {
  const size = item.size;
  const weight = Number.isFinite(size)
    ? (size / (size >= 1e6 ? 1e6 : 1e3)).toLocaleString("fr-FR", {maximumFractionDigits:2}) + (size >= 1e6 ? " Mo" : " Ko")
    : "Inconnu";
  const fields = [
    ["Nom", item.name], ["Dimensions", hasImageDimensions(item) ? item.width + " × " + item.height : "inconnues"],
    ["Poids", weight], ["Date", fmtTime(item.mtime)], ["Format", item.format.toUpperCase() || "Inconnu"],
    ["Projet", item.projectName], ["Conversation", item.thread], ["Job", item.job?.title || item.job?.spec || item.job?.jobId || "—"],
  ];
  setHtml($("viewerMetadata"), fields.map(([label, value]) => `<dt>${esc(label)}</dt><dd>${esc(value)}</dd>`).join(""));
  $("imageJob").hidden = !item.job?.jobId;
}
function mountViewerStrip() {
  const strip = $("viewerStrip");
  setHtml(strip, viewerItems.map((item, index) => `<button type="button" class="image-viewer-thumb" data-viewer-index="${index}" data-image-thread="${esc(item.thread)}" data-image-name="${esc(item.name)}" aria-label="${esc(item.name)}" title="${esc(item.name)}"><img alt=""></button>`).join(""));
  if (typeof IntersectionObserver === "undefined") return;
  viewerObserver = new IntersectionObserver((entries, observer) => {
    if (observer !== viewerObserver || !$("imageViewer").open) return;
    for (const {target, isIntersecting} of entries) if (isIntersecting) {
      observer.unobserve(target);
      loadThumbnail(target);
    }
  }, {root:strip});
  strip.querySelectorAll(".image-viewer-thumb").forEach((button) => viewerObserver.observe(button));
}
function releaseViewerBlob(index) {
  const record = viewerBlobs.get(index);
  if (record.url) URL.revokeObjectURL(record.url);
  viewerBlobs.delete(index);
}
function loadViewerBlob(index) {
  if (viewerBlobs.has(index)) return viewerBlobs.get(index).promise;
  const item = viewerItems[index], record = {};
  viewerBlobs.set(index, record);
  record.promise = fetchImageBlob(item.thread, item.name).then((blob) => {
    if (!$("imageViewer").open || viewerBlobs.get(index) !== record) return null;
    record.url = URL.createObjectURL(blob);
    record.blob = blob;
    return record;
  }).catch(() => {
    if (viewerBlobs.get(index) === record) viewerBlobs.delete(index);
    return null;
  });
  return record.promise;
}
function showViewerStatus(message) {
  const status = $("viewerLoadStatus");
  status.textContent = message;
  status.hidden = !message;
}
async function showViewerImage() {
  const version = ++viewerVersion;
  const index = viewerIndex, item = viewerItems[index], image = $("viewerImage");
  image.onload = image.onerror = null;
  image.hidden = true;
  image.removeAttribute("src");
  resetViewerZoom();
  $("viewerFeedback").textContent = "";
  $("viewerPosition").textContent = (index + 1) + " / " + viewerItems.length;
  $("viewerCaption").textContent = $("viewerCaption").title = image.alt = item.name;
  $("imagePrevious").disabled = index === 0;
  $("imageNext").disabled = index === viewerItems.length - 1;
  $("imageDownload").disabled = $("imageCopy").disabled = true;
  renderViewerMetadata(item);
  $("viewerStrip").querySelectorAll(".image-viewer-thumb").forEach((button, i) => {
    if (i === index) {
      button.setAttribute("aria-current", "true");
      button.scrollIntoView({block:"nearest", inline:"nearest", behavior:globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth"});
    } else button.removeAttribute("aria-current");
  });
  for (const cached of viewerBlobs.keys()) if (Math.abs(cached - index) > 1) releaseViewerBlob(cached);
  showViewerStatus("Chargement…");
  const current = loadViewerBlob(index);
  for (const neighbor of [index - 1, index + 1]) if (viewerItems[neighbor]) loadViewerBlob(neighbor);
  const record = await current;
  if (!$("imageViewer").open || version !== viewerVersion) return;
  if (!record) { showViewerStatus("Image indisponible"); return; }
  $("imageDownload").disabled = $("imageCopy").disabled = false;
  image.onload = () => {
    image.hidden = false;
    fitViewerImage();
    showViewerStatus("");
  };
  image.onerror = () => showViewerStatus("Image indisponible");
  image.src = record.url;
}
function openImage(button, fromLibrary = button.closest("#imageLibrary") !== null) {
  const thread = button.dataset.imageThread;
  let items = fromLibrary ? visibleImageItems : detailImageItems(thread);
  if (!fromLibrary && detail?.id && detail.sessionId === thread) {
    const job = {jobId:detail.id, title:detail.title, spec:detail.spec, project:detail.project};
    items = items.map((item) => ({...item, job, projectName:job.project?.name || item.projectName}));
  }
  const index = items.findIndex((image) => imageMatchesButton(image, button));
  if (index < 0 || $("imageViewer").open) return;
  clearViewer();
  viewerItems = items;
  viewerIndex = index;
  viewerSource = button;
  viewerSourceRoot = $(fromLibrary ? "imageLibrary" : "detail");
  setViewerInfo(globalThis.matchMedia?.("(width > 1100px)").matches ?? false);
  $("imageCopy").hidden = !(typeof ClipboardItem === "function" && navigator.clipboard?.write);
  $("imageViewer").showModal();
  mountViewerStrip();
  showViewerImage();
}
function goToViewerImage(index) {
  if (index === viewerIndex || !viewerItems[index]) return;
  viewerIndex = index;
  showViewerImage();
}
function clearViewer() {
  viewerVersion++;
  const strip = $("viewerStrip"), image = $("viewerImage");
  viewerObserver?.disconnect();
  viewerObserver = null;
  strip.querySelectorAll(".image-viewer-thumb").forEach(releaseThumbnail);
  setHtml(strip, "");
  image.onload = image.onerror = null;
  image.hidden = true;
  image.removeAttribute("src");
  for (const index of viewerBlobs.keys()) releaseViewerBlob(index);
  resetViewerZoom();
  viewerItems = [];
  viewerSource = viewerSourceRoot = null;
}

function applyViewerZoom() {
  const stage = $("viewerStage"), image = $("viewerImage");
  const maxX = Math.max(0, (viewerZoom.width * viewerZoom.scale - stage.clientWidth) / 2);
  const maxY = Math.max(0, (viewerZoom.height * viewerZoom.scale - stage.clientHeight) / 2);
  viewerZoom.x = Math.max(-maxX, Math.min(maxX, viewerZoom.x));
  viewerZoom.y = Math.max(-maxY, Math.min(maxY, viewerZoom.y));
  image.style.transform = `translate(${viewerZoom.x}px, ${viewerZoom.y}px) scale(${viewerZoom.scale})`;
  stage.classList.toggle("is-pannable", maxX > 0 || maxY > 0);
  $("imageZoom").disabled = !viewerZoom.width || viewerZoom.fit === 1 && viewerZoom.scale === 1;
  $("imageZoom").textContent = viewerZoom.scale === 1 ? "Ajusté" : "Réinitialiser le zoom";
  $("imageZoom").setAttribute("aria-label", viewerZoom.scale === 1 ? "Ajusté. Afficher à 100 %" : "Revenir au zoom ajusté");
  const percent = viewerZoom.scale * viewerZoom.fit * 100;
  $("viewerZoomLevel").textContent = viewerZoom.width ? percent.toLocaleString("fr-FR", {maximumFractionDigits:percent < 1 ? 2 : 0}) + " %" : "";
}
function resetViewerZoom() {
  Object.assign(viewerZoom, {scale:1, x:0, y:0, fit:1, width:0, height:0});
  viewerPointers.clear();
  viewerGesture = viewerTap = null;
  applyViewerZoom();
}
function fitViewerImage() {
  const stage = $("viewerStage"), image = $("viewerImage");
  if (image.hidden || !image.naturalWidth || !stage.clientWidth || !stage.clientHeight) return;
  viewerZoom.fit = Math.min(1, stage.clientWidth / image.naturalWidth, stage.clientHeight / image.naturalHeight);
  viewerZoom.width = image.naturalWidth * viewerZoom.fit;
  viewerZoom.height = image.naturalHeight * viewerZoom.fit;
  image.style.width = viewerZoom.width + "px";
  image.style.height = viewerZoom.height + "px";
  applyViewerZoom();
}
function zoomViewer(scale, clientX, clientY, dx = 0, dy = 0) {
  if (!viewerZoom.width) return;
  const zoom = Math.max(1, Math.min(8, scale));
  if (zoom === 1) viewerZoom.x = viewerZoom.y = 0;
  else {
    const rect = $("viewerStage").getBoundingClientRect();
    const x = clientX === undefined ? 0 : clientX - rect.left - rect.width / 2;
    const y = clientY === undefined ? 0 : clientY - rect.top - rect.height / 2;
    const ratio = zoom / viewerZoom.scale;
    viewerZoom.x = x + (viewerZoom.x - x) * ratio + dx;
    viewerZoom.y = y + (viewerZoom.y - y) * ratio + dy;
  }
  viewerZoom.scale = zoom;
  applyViewerZoom();
}
function toggleViewerZoom(x, y) {
  zoomViewer(viewerZoom.scale === 1 ? 1 / viewerZoom.fit : 1, x, y);
}
function panViewer(dx, dy) {
  viewerZoom.x += dx;
  viewerZoom.y += dy;
  applyViewerZoom();
}
function handleViewerKeys(event) {
  // Tab and Escape belong to the native dialog while it covers the detail drawer.
  event.stopPropagation();
  if (event.altKey || event.ctrlKey || event.metaKey) return;
  const step = 48;
  switch (event.key) {
    case "+": case "=": zoomViewer(viewerZoom.scale * 1.25); break;
    case "-": zoomViewer(viewerZoom.scale / 1.25); break;
    case "0": zoomViewer(1); break;
    case "Home": goToViewerImage(0); break;
    case "End": goToViewerImage(viewerItems.length - 1); break;
    case "ArrowLeft": viewerZoom.scale > 1 ? panViewer(step, 0) : goToViewerImage(viewerIndex - 1); break;
    case "ArrowRight": viewerZoom.scale > 1 ? panViewer(-step, 0) : goToViewerImage(viewerIndex + 1); break;
    case "ArrowUp": if (viewerZoom.scale === 1) return; panViewer(0, step); break;
    case "ArrowDown": if (viewerZoom.scale === 1) return; panViewer(0, -step); break;
    default: return;
  }
  event.preventDefault();
}

const viewerPoint = (event) => ({x:event.clientX, y:event.clientY});
const viewerDistance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const viewerMidpoint = (a, b) => ({x:(a.x + b.x) / 2, y:(a.y + b.y) / 2});
function startViewerPointer(event) {
  if (event.button !== 0 || event.target.closest("button") || viewerPointers.size >= 2) return;
  const point = viewerPoint(event);
  if (!viewerPointers.size) viewerGesture = {start:point, scale:viewerZoom.scale, moved:false, pinched:false};
  else { viewerGesture.pinched = true; viewerTap = null; }
  viewerPointers.set(event.pointerId, point);
  event.currentTarget.setPointerCapture(event.pointerId);
}
function moveViewerPointer(event) {
  const previous = viewerPointers.get(event.pointerId);
  if (!previous) return;
  const point = viewerPoint(event);
  viewerPointers.set(event.pointerId, point);
  if (viewerDistance(viewerGesture.start, point) > 12) viewerGesture.moved = true;
  if (viewerPointers.size === 2) {
    const other = [...viewerPointers].find(([id]) => id !== event.pointerId)[1];
    const before = viewerMidpoint(previous, other), after = viewerMidpoint(point, other);
    const ratio = viewerDistance(point, other) / Math.max(1, viewerDistance(previous, other));
    zoomViewer(viewerZoom.scale * ratio, before.x, before.y, after.x - before.x, after.y - before.y);
  } else if (viewerZoom.scale > 1) panViewer(point.x - previous.x, point.y - previous.y);
}
function finishViewerPointer(event) {
  if (!viewerPointers.delete(event.pointerId) || viewerPointers.size) return;
  const gesture = viewerGesture, point = viewerPoint(event);
  viewerGesture = null;
  if (event.type !== "pointerup" || event.pointerType !== "touch" || gesture.pinched) return;
  const dx = point.x - gesture.start.x, dy = point.y - gesture.start.y;
  if (gesture.scale === 1 && Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy)) {
    viewerTap = null;
    goToViewerImage(viewerIndex + (dx < 0 ? 1 : -1));
  } else if (!gesture.moved && viewerDistance(gesture.start, point) <= 12) {
    const now = Date.now();
    if (viewerTap && now - viewerTap.time < 350 && viewerDistance(viewerTap, point) < 32) {
      viewerTap = null;
      toggleViewerZoom(point.x, point.y);
    } else viewerTap = {...point, time:now};
  } else viewerTap = null;
}

function viewerFeedback(message) {
  toast(message);
  if ($("imageViewer").open) $("viewerFeedback").textContent = message;
}
function downloadViewerImage() {
  const record = viewerBlobs.get(viewerIndex);
  if (!record?.url) return;
  const link = document.createElement("a");
  link.href = record.url;
  link.download = viewerItems[viewerIndex].name;
  link.click();
}
async function copyViewerImage() {
  const blob = viewerBlobs.get(viewerIndex)?.blob;
  if (!blob) return;
  try {
    await navigator.clipboard.write([new ClipboardItem({[blob.type]:blob})]);
    viewerFeedback("Image copiée");
  } catch {
    viewerFeedback("Impossible de copier l’image");
  }
}
for (const [id, name] of Object.entries({
  imageInfo:"info", imageDownload:"download", imageCopy:"copy", imageClose:"close",
  imagePrevious:"arrow-left", imageNext:"arrow-right",
})) setHtml($(id), icon(name));
$("imageInfo").addEventListener("click", () => setViewerInfo($("viewerInfo").hidden));
$("imageDownload").addEventListener("click", downloadViewerImage);
$("imageCopy").addEventListener("click", copyViewerImage);
$("imagePrevious").addEventListener("click", () => goToViewerImage(viewerIndex - 1));
$("imageNext").addEventListener("click", () => goToViewerImage(viewerIndex + 1));
$("imageZoom").addEventListener("click", () => toggleViewerZoom());
$("imageClose").addEventListener("click", () => $("imageViewer").close());
$("imageJob").addEventListener("click", () => {
  const job = viewerItems[viewerIndex]?.job?.jobId;
  if (job) {
    clearViewer();
    $("imageViewer").close();
    navigate({job});
  }
});
$("viewerStrip").addEventListener("click", (event) => {
  const button = event.target.closest("[data-viewer-index]");
  if (button) goToViewerImage(Number(button.dataset.viewerIndex));
});
$("viewerStage").addEventListener("wheel", (event) => {
  event.preventDefault();
  const rate = event.deltaMode === 1 ? .05 : event.deltaMode === 2 ? .5 : .002;
  zoomViewer(viewerZoom.scale * Math.exp(-event.deltaY * rate), event.clientX, event.clientY);
}, {passive:false});
$("viewerStage").addEventListener("dblclick", (event) => {
  if (!event.target.closest("button") && (!event.pointerType || event.pointerType === "mouse") && !event.sourceCapabilities?.firesTouchEvents) toggleViewerZoom(event.clientX, event.clientY);
});
$("viewerStage").addEventListener("pointerdown", startViewerPointer);
$("viewerStage").addEventListener("pointermove", moveViewerPointer);
for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) $("viewerStage").addEventListener(type, finishViewerPointer);
if (typeof ResizeObserver !== "undefined") new ResizeObserver(fitViewerImage).observe($("viewerStage"));
$("imageViewer").addEventListener("keydown", handleViewerKeys);
$("imageViewer").addEventListener("close", () => {
  if ($("imageViewer").open) return;
  const source = viewerSource;
  const replacement = source && [...viewerSourceRoot.querySelectorAll(".image-thumb")].find((button) =>
    imageVisible(button) && imageMatchesButton({thread:source.dataset.imageThread, name:source.dataset.imageName}, button));
  const focus = source && imageVisible(source) ? source : replacement ||
    (viewerSourceRoot === $("detail") ? $("backDetail") : $("imagesTab"));
  clearViewer();
  if (source) refocus(focus);
});
globalThis.addEventListener?.("pagehide", () => {
  if ($("imageViewer").open) $("imageViewer").close();
  if (viewerSource) clearViewer();
  for (const url of imageBlobs.values()) URL.revokeObjectURL(url);
  imageBlobs.clear();
});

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
const imageGridRoot = (button) => button.closest(".detail-images") || $("imageLibrary");
function moveImageTabStop(button) {
  const previous = imageGridRoot(button).querySelector(".image-thumb[tabindex='0']");
  if (previous && previous !== button) previous.tabIndex = -1;
  button.tabIndex = 0;
}
function imageRowTarget(button, buttons, direction) {
  const siblings = [...button.parentElement.querySelectorAll(".image-thumb")];
  const offsets = [...new Set(siblings.map((item) => item.offsetTop))];
  const row = offsets.indexOf(button.offsetTop);
  if (offsets.length === 1) return buttons[buttons.indexOf(button) + direction];
  const rowOffset = offsets[row + direction];
  if (rowOffset === undefined) {
    const boundary = siblings[direction < 0 ? 0 : siblings.length - 1];
    return buttons[buttons.indexOf(boundary) + direction];
  }
  const next = siblings.filter((item) => item.offsetTop === rowOffset);
  const column = siblings.filter((item) => item.offsetTop === button.offsetTop).indexOf(button);
  return next[Math.min(column, next.length - 1)];
}
function handleImageKeys(event) {
  const button = event.target.closest(".image-thumb");
  if (!button || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const buttons = [...imageGridRoot(button).querySelectorAll(".image-thumb")], index = buttons.indexOf(button);
  let next;
  switch (event.key) {
    case "Home": next = buttons[0]; break;
    case "End": next = buttons.at(-1); break;
    case "ArrowLeft": next = buttons[index - 1]; break;
    case "ArrowRight": next = buttons[index + 1]; break;
    case "ArrowUp": next = imageRowTarget(button, buttons, -1); break;
    case "ArrowDown": next = imageRowTarget(button, buttons, 1); break;
    default: return;
  }
  event.preventDefault();
  if (next) { moveImageTabStop(next); next.focus(); }
}
function applyImageFilters() {
  cancelImageSearch();
  imageState.query = $("imageSearch").value;
  writeImageState();
  renderImages();
}
if (location.hash) readImageState();
globalThis.addEventListener?.("hashchange", () => { readImageState(); invalidate("images"); });
$("imageSearch").addEventListener("input", () => {
  cancelImageSearch();
  syncImageReset();
  imageSearchTimer = setTimeout(applyImageFilters, 150);
});
for (const [key, {id, dynamic}] of Object.entries(imageFields)) {
  if (key === "query") continue;
  $(id).addEventListener("change", (event) => {
    const {value} = event.target;
    imageState[key] = dynamic ? (value ? value.slice(1) : null) : value;
    applyImageFilters();
  });
}
$("imageReset").addEventListener("click", resetImageFilters);
$("imageFiltersToggle").addEventListener("click", (event) => {
  const button = event.currentTarget;
  button.setAttribute("aria-expanded", String(button.getAttribute("aria-expanded") !== "true"));
});
$("imageDensity").addEventListener("click", (event) => {
  const density = event.target.closest("[data-image-density]")?.dataset.imageDensity;
  if (!imageDensities.includes(density)) return;
  imageDensity = density;
  try { localStorage.setItem(imageDensityKey, density); } catch {}
  applyImageDensity();
});
for (const id of ["imageLibrary", "detail"]) {
  $(id).addEventListener("keydown", handleImageKeys);
  $(id).addEventListener("focusin", (event) => {
    const button = event.target.closest(".image-thumb");
    if (button) moveImageTabStop(button);
  });
}
for (const id of ["imageLibrary", "detail"]) $(id).addEventListener("click", (event) => {
  if (id === "imageLibrary" && event.target.closest("[data-reset-image-filters]")) {
    resetImageFilters();
    refocus($("imageSearch"));
    return;
  }
  const button = event.target.closest(".image-thumb");
  if (button) openImage(button, id === "imageLibrary");
});
registerView({id:"images", tab:"images", render:renderImages, deps:["images", "nav"]});
registerView({id:"image-refresh", render:() => {
  releaseImageBlobs(); refreshImages();
  if (currentTab === "images") bindImageThumbnails($("imageLibrary"));
  if (detailOpen) bindImageThumbnails($("detail"));
}, deps:["nav", "clock", "jobs"]});
