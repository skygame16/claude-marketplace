// 97-live-events: scripts; globals: none (event listeners).

$("stats").addEventListener("click", (event) => {
  if (currentTab !== "direct") selectTab("direct");
  if (event.target.closest("#activeJobs")) { taskFilter = taskFilter === "active" ? null : "active"; projectFilter = null; invalidate("nav"); $("projectsTitle").scrollIntoView?.({block:"start"}); return; }
  if (!event.target.closest("#reviewJobs")) return;
  taskFilter = taskFilter === "review" ? null : "review";
  const first = jobs.find((job) => facts(job).group === "review");
  projectFilter = first?.project?.key || null;
  invalidate("nav");
  if (first) navigate({project:jobProject(first).key, job:first.id, from:event.target.closest("#reviewJobs")});
});

