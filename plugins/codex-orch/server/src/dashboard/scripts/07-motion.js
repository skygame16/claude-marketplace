// Motion is optional: renderers always write the final, accessible state first.
const motionCounters = new Map(), motionBars = new Map(), motionSeen = new Set(), motionHalos = new Set();
let motionContext = null, motionArrived = false;
const motionMedia = globalThis.gsap && globalThis.matchMedia ? gsap.matchMedia() : null;
if (motionMedia) {
  if (globalThis.Flip) gsap.registerPlugin(Flip);
  motionMedia.add({full:"(prefers-reduced-motion: no-preference)", reduced:"(prefers-reduced-motion: reduce)"}, (context) => {
    motionContext = context.conditions.full ? context : null;
    return () => {
      motionContext = null;
      for (const halo of motionHalos) halo.remove();
      motionHalos.clear();
      // GSAP reverts transforms; proxy counters also need their exact final text.
      for (const counter of motionCounters.values()) {
        counter.value = counter.target;
        counter.el.textContent = counter.text;
      }
      for (const ring of document.querySelectorAll("[data-motion-ring]")) ring.setAttribute("stroke-dasharray", ring.dataset.motionValue + " 100");
    };
  });
}
// Hidden tab: requestAnimationFrame is paused, so a tween would leave the bar at 0; show the final state instead.
function motionRun(animate) { if (motionContext && !document.hidden) motionContext.add(animate); }
function motionBeforeHtml(root) {
  if (!globalThis.gsap || !root.querySelectorAll) return;
  gsap.killTweensOf([...root.querySelectorAll("*")]);
  for (const halo of motionHalos) if (root.contains?.(halo)) { halo.remove(); motionHalos.delete(halo); }
  for (const counter of motionCounters.values()) if (root.contains?.(counter.el)) gsap.killTweensOf(counter);
}
function motionAfterHtml(root) {
  if (!globalThis.gsap || !root.querySelectorAll) return;
  for (const el of root.querySelectorAll('.tab-count, [data-motion-count]')) {
    const key = root.id + ":" + (el.dataset.motionCount || "tab");
    const target = Number(el.dataset.motionValue ?? el.textContent), text = el.textContent;
    if (!Number.isFinite(target) || el.dataset.motionValue === "") continue;
    const previous = motionCounters.get(key);
    const counter = {el, target, text, value:previous?.value ?? 0};
    motionCounters.set(key, counter);
    if (previous?.target === target || !motionContext) { counter.value = target; continue; }
    motionRun(() => {
      const format = (value) => el.dataset.motionFormat === "percent"
        ? value.toLocaleString("fr-FR", {maximumFractionDigits:el.dataset.motionPrecision === "0" ? 0 : 1}) + " %" : String(Math.round(value));
      const update = gsap.quickTo(counter, "value", {duration:.4, ease:"power3.out", overwrite:"auto",
        onUpdate:() => { el.textContent = format(counter.value); },
        onComplete:() => { el.textContent = text; }});
      update(target);
    });
  }
  for (const el of root.querySelectorAll('[data-motion-bar]')) {
    const key = el.dataset.motionBar, target = Number(el.dataset.motionValue);
    const previous = motionBars.get(key);
    motionBars.set(key, target);
    if (previous === target) continue;
    motionRun(() => {
      gsap.set(el, {scaleX:previous ?? 0, transformOrigin:"left"});
      gsap.quickTo(el, "scaleX", {duration:.6, ease:"power3.out", overwrite:"auto"})(target);
    });
  }
  // Header rings: the final dasharray is already in the HTML; only the sweep is animated.
  for (const el of root.querySelectorAll('[data-motion-ring]')) {
    const key = "ring:" + el.dataset.motionRing, target = Number(el.dataset.motionValue);
    const previous = motionBars.get(key);
    motionBars.set(key, target);
    if (previous === target || !Number.isFinite(target)) continue;
    motionRun(() => {
      const sweep = {value:previous ?? 0}, draw = () => el.setAttribute("stroke-dasharray", sweep.value + " 100");
      draw();
      gsap.to(sweep, {value:target, duration:.6, ease:"power3.out", onUpdate:draw});
    });
  }
  for (const el of root.querySelectorAll('[data-agent-id], [data-decision-key]')) {
    const key = el.dataset.decisionKey ? "decision:" + el.dataset.decisionKey : "job:" + el.dataset.agentId;
    if (motionSeen.has(key)) continue;
    motionSeen.add(key);
    motionRun(() => {
      gsap.fromTo(el, {scale:.98, opacity:0}, {scale:1, opacity:1, duration:.3, ease:"power3.out", overwrite:"auto", clearProps:"transform,opacity"});
      if (el.dataset.decisionKey) {
        // A static accent ring fades out; only its opacity is animated.
        const halo = document.createElement("span");
        halo.className = "motion-decision-halo"; halo.setAttribute("aria-hidden", "true"); el.append(halo); motionHalos.add(halo);
        gsap.fromTo(halo, {opacity:1}, {opacity:0, duration:.5, ease:"expo.out", overwrite:"auto", onComplete:() => { halo.remove(); motionHalos.delete(halo); }});
      }
    });
  }
}
// Capture the whole list transaction, including moves between active and review.
function withFlip(container, render) {
  if (!motionContext || !globalThis.Flip) return render();
  let state;
  const before = [...container.querySelectorAll('[data-flip-id]')];
  const ids = new Set(before.map((el) => el.dataset.flipId));
  motionRun(() => { state = Flip.getState(before); });
  const changed = render();
  if (changed && before.length) motionRun(() => {
    const targets = [...container.querySelectorAll('[data-flip-id]')].filter((el) => ids.has(el.dataset.flipId));
    if (targets.length) Flip.from(state, {targets, duration:.4, scale:true, prune:true, ease:"power3.out", overwrite:"auto"});
  });
  return changed;
}
function motionArrival() {
  if (motionArrived) return;
  motionArrived = true;
  motionRun(() => {
    const targets = [...document.querySelectorAll('header, #livePanel > section, #projectsTitle, main > section:not(#detail), #list')]
      .filter((el) => !el.closest('[hidden]'));
    gsap.fromTo(targets, {y:12, opacity:0}, {y:0, opacity:1, duration:.4, stagger:.05, ease:"power3.out", overwrite:"auto", clearProps:"transform,opacity"});
  });
}
function motionTab(panel) {
  motionRun(() => {
    gsap.killTweensOf(panel);
    gsap.fromTo(panel, {x:8, opacity:0}, {x:0, opacity:1, duration:.2, ease:"power3.out", overwrite:"auto", clearProps:"transform,opacity"});
    // Bars are rendered while their tab is hidden: fill them when the tab is shown.
    for (const bar of panel.querySelectorAll("[data-motion-bar]")) {
      gsap.fromTo(bar, {scaleX:0}, {scaleX:Number(bar.dataset.motionValue), duration:.6, delay:.1, ease:"power3.out", overwrite:"auto"});
    }
  });
}
function motionDetail(panel) {
  motionRun(() => {
    gsap.killTweensOf(panel);
    const small = globalThis.matchMedia("(max-width: 719px)").matches;
    gsap.fromTo(panel, {x:small ? 0 : 16, y:small ? 16 : 0, opacity:0}, {x:0, y:0, opacity:1, duration:.3, ease:"power3.out", overwrite:"auto", clearProps:"transform,opacity"});
  });
}
