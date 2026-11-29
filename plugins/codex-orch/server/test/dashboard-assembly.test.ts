// Frozen dashboard assembly regression checks; globals: none.
import vm from "node:vm";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assembleDashboard } from "../src/dashboard/assemble.mjs";

test("dashboard : structure préservée depuis 0.9.2, JavaScript assemblé valide, navigation chargée après le cœur", () => {
  const frozen = fs.readFileSync(new URL("./fixtures/dashboard-0.9.2.html", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const html = assembleDashboard();
  // Header, tabs and the live layout evolve; preserve the other panels exactly.
  const structure = (page: string) => page.slice(page.indexOf("<body>"))
    .replace(/<script>[\s\S]*?<\/script>/, "<script></script>")
    .replace(/^  <button [^\r\n]*id="planTab"[^\r\n]*<\/button>\r?\n/m, "")
    .replace(/<header>[\s\S]*?<\/nav>/, "<!-- app controls -->")
    .replace(/<div id="livePanel"[\s\S]*?<main /, "<!-- live layout --><main ")
    .replace(/  <section class="view-panel" id="imagesPanel"[\s\S]*?<\/section>\r?\n/, "")
    .replace(/  <section class="view-panel" id="planPanel"[^\r\n]*<\/section>\r?\n/, "")
    .replace(/<dialog id="imageViewer"[\s\S]*?<\/dialog>\r?\n/, "")
    .replace(/  <div class="detail-resizer"[^>]*><\/div>\r?\n/, "")
    .replace(/>[^<]*</g, "><");
  assert.equal(structure(html), structure(frozen));
  for (const [, id] of frozen.matchAll(/id="([^"]+)"/g)) assert.ok(html.includes(`id="${id}"`), `conteneur conservé : ${id}`);
  assert.doesNotMatch(html, /Activité des projets|Sessions Claude et tâches Codex/);
  const script = html.match(/<script>([\s\S]*?)<\/script>/)![1];
  assert.doesNotThrow(() => new vm.Script(script));
  assert.ok(script.indexOf("function navigationHash()") > script.indexOf('"use strict"'));
  assert.ok(script.indexOf("function navigationHash()") < script.indexOf("function renderTabs()"));
});

test("dashboard : répertoire explicite, un seul script/style inline et aucun marqueur résiduel", () => {
  const html = assembleDashboard(fileURLToPath(new URL("../src/dashboard/", import.meta.url)));
  assert.equal(html, assembleDashboard());
  assert.equal([...html.matchAll(/<script>/g)].length, 1);
  assert.equal([...html.matchAll(/<style>/g)].length, 1);
  assert.doesNotMatch(html, /DASHBOARD_(STYLES|SCRIPTS|VENDOR)|<script[^>]+src=|<link[^>]+rel="stylesheet"/);
});


test("assembleur : sources sans en-tête préservées et commentaires complets seulement retirés", (t) => {
  const dir = fs.mkdtempSync(path.join(process.cwd(), "dashboard-assembly-"));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(dir)), process.cwd());
    fs.rmSync(dir, {recursive:true, force:true});
  });
  fs.mkdirSync(path.join(dir, "styles")); fs.mkdirSync(path.join(dir, "scripts"));
  fs.writeFileSync(path.join(dir, "template.html"), '<!doctype html>\r\n<style><!-- DASHBOARD_STYLES -->\r\n</style><script><!-- DASHBOARD_SCRIPTS -->\r\n</script>');
  fs.writeFileSync(path.join(dir, "styles/00.css"), 'body { color: red; }\r\n');
  fs.writeFileSync(path.join(dir, "scripts/00.js"), 'const firstLine = 42;\r\n');
  fs.writeFileSync(path.join(dir, "scripts/01.js"), '// header\nconst second = firstLine;\n');
  fs.writeFileSync(path.join(dir, "scripts/02.js"), '/* header */\nconst third = second;\n');
  fs.writeFileSync(path.join(dir, "scripts/03.js"), '/* multiline\n * header */\nconst fourth = third;\n');
  fs.writeFileSync(path.join(dir, "scripts/04.js"), '/* keep code */ const fifth = fourth;\n');
  assert.equal(assembleDashboard(dir), '<!doctype html>\n<style>body { color: red; }\n</style><script>const firstLine = 42;\nconst second = firstLine;\nconst third = second;\n/* multiline\n * header */\nconst fourth = third;\n/* keep code */ const fifth = fourth;\n</script>');
  fs.writeFileSync(path.join(dir, "scripts/05.js"), '/* comment */ const sixth = fifth; /* trailing */\n');
  assert.ok(assembleDashboard(dir).includes('/* comment */ const sixth = fifth; /* trailing */\n'));
  fs.writeFileSync(path.join(dir, "template.html"), '<!-- header --> <main>keep</main> <!-- trailing -->\n<!-- DASHBOARD_SCRIPTS -->\n');
  assert.ok(assembleDashboard(dir).startsWith('<!-- header --> <main>keep</main> <!-- trailing -->\n'));
  fs.writeFileSync(path.join(dir, "template.html"), '<!-- header -->\n<!-- DASHBOARD_SCRIPTS -->\n');
  assert.ok(assembleDashboard(dir).startsWith('const firstLine = 42;\n'));
});
