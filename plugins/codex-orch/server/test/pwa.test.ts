import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

test("SW : API toujours réseau, shell hors ligne, pas de cache d'erreur, purge versionnée", async () => {
  const handlers: Record<string, (event: any) => void> = {};
  const saved = new Map<string, Response>();
  const removed: string[] = [], precached: string[] = [];
  const cache = {
    async addAll(urls: string[]) { precached.push(...urls); },
    async put(request: { url: string }, response: Response) { saved.set(request.url, response); },
    async match(request: string | { url: string }) { return saved.get(typeof request === "string" ? request : request.url)?.clone(); },
  };
  const context = vm.createContext({
    URL,
    self: { location: { origin: "https://orch.test" }, addEventListener: (name: string, fn: any) => { handlers[name] = fn; }, async skipWaiting() {}, clients: { async claim() {} } },
    caches: { async open() { return cache; }, async keys() { return ["other-app", "codex-orch-shell-old", "codex-orch-shell-test"]; }, async delete(key: string) { removed.push(key); return true; } },
    fetch: async () => new Response("shell", { status: 200 }),
  });
  const source = fs.readFileSync(new URL("../src/sw.js", import.meta.url), "utf8");
  assert.match(source, /url.pathname.startsWith\("\/api\/"\)\) return/);
  vm.runInContext(source.replace("__PLUGIN_VERSION__", "test"), context);
  let pending: Promise<unknown> = Promise.resolve();
  handlers.install({ waitUntil(promise: Promise<unknown>) { pending = promise; } }); await pending;
  assert.ok(precached.includes("/")); assert.ok(precached.includes("/assets/icon-512.png"));
  assert.ok(precached.every((url) => !url.startsWith("/api/")));
  handlers.activate({ waitUntil(promise: Promise<unknown>) { pending = promise; } }); await pending;
  assert.deepEqual(removed, ["codex-orch-shell-old"]);
  function request(path: string, method = "GET", origin = "https://orch.test"): Promise<Response> | undefined {
    let response: Promise<Response> | undefined;
    handlers.fetch({ request: { url: origin + path, method, mode: "navigate" }, respondWith(promise: Promise<Response>) { response = promise; } });
    return response;
  }
  assert.equal(request("/api/jobs"), undefined); assert.equal(request("/api/overview"), undefined);
  assert.equal(request("/", "POST"), undefined); assert.equal(request("/", "GET", "https://external.test"), undefined);
  assert.equal(await (await request("/"))!.text(), "shell");
  assert.equal(await (await request("/assets/mark.png"))!.text(), "shell");
  context.fetch = async () => { throw Error("offline"); };
  assert.equal(await (await request("/"))!.text(), "shell");
  assert.equal(await (await request("/assets/mark.png"))!.text(), "shell");
  assert.equal(request("/api/jobs"), undefined);
  context.fetch = async () => new Response("Access denied", { status: 403 });
  assert.equal((await request("/"))!.status, 403);
  context.fetch = async () => { throw Error("offline"); };
  assert.equal(await (await request("/"))!.text(), "shell");
});
