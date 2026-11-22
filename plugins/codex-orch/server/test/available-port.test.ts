import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { startOnAvailablePort } from "./available-port.ts";

test("port configuré : une collision réelle relance le processus sans modifier le port demandé", async () => {
  let attempts = 0;
  const { child, port, output } = await startOnAvailablePort((port) => {
    const collide = attempts++ === 0;
    return spawn(process.execPath, ["--input-type=module", "-e", `
      import http from "node:http";
      const server = http.createServer();
      server.listen(${port}, "127.0.0.1", () => {
        if (${collide}) {
          const duplicate = http.createServer();
          duplicate.on("error", error => { console.error(error.code); server.close(); process.exitCode = 1; });
          duplicate.listen(${port}, "127.0.0.1");
        } else console.log("Tableau de bord codex-orch : http://127.0.0.1:" + server.address().port);
      });
    `], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  });
  try {
    assert.equal(attempts, 2);
    assert.ok(port > 0);
    assert.ok(output.includes("http://127.0.0.1:" + port));
  } finally {
    const exited = once(child, "exit");
    child.kill();
    await exited;
  }
});

test("port configuré : les erreurs autres qu'une collision restent des échecs", async () => {
  let attempts = 0;
  await assert.rejects(startOnAvailablePort(() => {
    attempts++;
    return spawn(process.execPath, ["-e", 'console.error("startup failure"); process.exitCode = 1'], {
      windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    });
  }), /startup failure/);
  assert.equal(attempts, 1);
});
