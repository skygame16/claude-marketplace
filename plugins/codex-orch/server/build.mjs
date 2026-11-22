// Build server bundles and the inline dashboard; globals: none.
import { assembleDashboard } from "./src/dashboard/assemble.mjs";
import { build } from "esbuild";
import fs from "node:fs";
await build({
  entryPoints: { index: "src/index.ts", worker: "src/worker.ts", hook: "src/hook.ts", dashboard: "src/dashboard-main.ts", wait: "src/wait-main.ts", statusline: "src/statusline-main.ts" },
  outdir: "dist",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  logLevel: "warning",
});
fs.writeFileSync("dist/dashboard.html", assembleDashboard());
for (const file of ["sw.js", "manifest.webmanifest"]) fs.copyFileSync(`src/${file}`, `dist/${file}`);
fs.cpSync("src/dashboard-assets", "dist/dashboard-assets", { recursive: true });
console.log("build ok");
