// Assemble the inline dashboard in source order; globals: assembleDashboard (export).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Only a complete first-line header comment is omitted; code and multiline comments stay intact.
function source(file) {
  return fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n").replace(/^[ \t]*(?:\/\/[^\n]*|\/\*(?:(?!\*\/)[^\n])*\*\/[ \t]*|<!--(?:(?!-->)[^\n])*-->[ \t]*)(?:\n|$)/, "");
}

/** @param {string} [dir] Directory containing template.html, styles/ and scripts/. */
export function assembleDashboard(dir = path.dirname(fileURLToPath(import.meta.url))) {
  const concatenate = (folder, extension) => fs.readdirSync(path.join(dir, folder))
    .filter((file) => file.endsWith(extension)).sort()
    .map((file) => source(path.join(dir, folder, file))).join("");
  return source(path.join(dir, "template.html")).replace(
    /<!-- DASHBOARD_(STYLES|SCRIPTS|VENDOR) -->\n/g,
    // Vendor files (GSAP, licence banner kept) are inlined verbatim: the CSP allows no external script.
    (_, section) => section === "STYLES" ? concatenate("styles", ".css") : section === "VENDOR"
      ? ["gsap.min.js", "Flip.min.js"].map((file) => fs.readFileSync(path.join(dir, "vendor", file), "utf8") + "\n").join("")
      : concatenate("scripts", ".js"),
  );
}
