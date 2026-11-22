import { assembleDashboard } from "../src/dashboard/assemble.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { forecast, quotaOverview, readHistory, recordQuota, type QuotaPoint } from "../src/quota-history.ts";
import type { LimitsSnapshot } from "../src/usage.ts";
import { jobFacts } from "../src/job-store.ts";

const MIN = 60_000, DAY = 86_400_000;
function home(t: { after(fn: () => void): void }) {
  const dir = fs.mkdtempSync(path.join(process.cwd(), "quota-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function snapshot(t: number, u = 20): LimitsSnapshot {
  const window = { usedPercent: u, windowMinutes: 300, resetsAt: Math.floor((t + DAY) / 1000), reset: false };
  return { source: "claude-api", observedAt: new Date(t).toISOString(), planType: null, primary: window, secondary: { ...window, windowMinutes: 10080 } };
}
function point(t: number, u: number, r: number | null, w: "5h" | "7d" = "5h"): QuotaPoint {
  return { t, u, r, w, p: "claude" };
}

test("historique : déduplication, ordre et intervalle de cinq minutes par couple", (t) => {
  const dir = home(t), now = Date.now();
  recordQuota(dir, "claude", snapshot(now - 10 * MIN));
  recordQuota(dir, "claude", snapshot(now - 10 * MIN));
  recordQuota(dir, "claude", snapshot(now - 11 * MIN));
  recordQuota(dir, "claude", snapshot(now - 6 * MIN));
  recordQuota(dir, "claude", snapshot(now - 5 * MIN));
  recordQuota(dir, "chatgpt", snapshot(now - 6 * MIN));
  assert.deepEqual(readHistory(dir, "claude", "5h", 0).map((p) => p.t), [now - 10 * MIN, now - 5 * MIN]);
  assert.equal(readHistory(dir, "claude", "7d", 0).length, 2);
  assert.equal(readHistory(dir, "chatgpt", "5h", 0).length, 1);
  assert.equal(fs.readFileSync(path.join(dir, "quota-history.jsonl"), "utf8").trim().split("\n").length, 6);
  recordQuota(dir, "claude", { ...snapshot(now - 5 * MIN), secondary: null });
  assert.equal(readHistory(dir, "claude", "5h", 0).length, 2);
});

test("démarrage : huit jours, lignes invalides, tri et déduplication après relecture", (t) => {
  const dir = home(t), now = Date.now();
  const points = [point(now - DAY, 10, null), point(now - 9 * DAY, 5, null), point(now - 2 * DAY, 8, null)];
  fs.writeFileSync(path.join(dir, "quota-history.jsonl"), [...points.map((p) => JSON.stringify(p)), "invalide", '{"t":null}', '{"t":'].join("\n"));
  recordQuota(dir, "claude", { ...snapshot(now - DAY), secondary: null });
  assert.deepEqual(readHistory(dir, "claude", "5h", now - 8 * DAY).map((p) => p.u), [8, 10]);
  assert.equal(fs.readFileSync(path.join(dir, "quota-history.jsonl"), "utf8").trim().split("\n").length, 2);
  assert.deepEqual(fs.readdirSync(dir), ["quota-history.jsonl"]);
});

test("élagage horaire et plafond de 2 Mio : conservation des points les plus récents", (t) => {
  const dir = home(t), now = Date.now();
  const points = Array.from({length: 40000}, (_, i) => point(now - DAY + i * 1000, i % 100, null));
  fs.writeFileSync(path.join(dir, "quota-history.jsonl"), points.reverse().map((p) => JSON.stringify(p)).join("\n"));
  const kept = readHistory(dir, "claude", "5h", 0);
  assert.ok(fs.statSync(path.join(dir, "quota-history.jsonl")).size <= 2 * 1024 * 1024);
  assert.ok(kept.length < points.length);
  assert.equal(kept.at(-1)!.t, now - DAY + 39999 * 1000);
  const mtime = fs.statSync(path.join(dir, "quota-history.jsonl")).mtimeMs;
  t.mock.method(Date, "now", () => now + 30 * MIN);
  readHistory(dir, "claude", "5h", 0);
  assert.equal(fs.statSync(path.join(dir, "quota-history.jsonl")).mtimeMs, mtime);
  t.mock.method(Date, "now", () => now + 9 * DAY);
  assert.deepEqual(readHistory(dir, "claude", "5h", 0), []);
});

test("prévision : pente positive, nulle, insuffisante, fenêtre passée ou dépassement du reset", () => {
  const now = Date.now(), reset = (now + 2 * 3600000) / 1000;
  const points = [point(now - 20 * MIN, 60, reset), point(now - 10 * MIN, 70, reset), point(now, 80, reset)];
  assert.equal(forecast(points, now), now + 20 * MIN);
  assert.equal(forecast(points.map((p) => ({ ...p, u: 20 })), now), null);
  assert.equal(forecast(points.slice(1), now), null);
  assert.equal(forecast(points.map((p) => ({ ...p, r: (now + MIN) / 1000 })), now), null);
  assert.equal(forecast(points.map((p) => ({ ...p, r: now / 1000 })), now), null);
  assert.equal(forecast(points.map((p) => ({ ...p, r: null })), now), now + 20 * MIN);
});

test("prévision : changement de reset et horizons de deux heures / vingt-quatre heures", () => {
  const now = Date.now(), reset = (now + DAY) / 1000;
  const old = [point(now - 30 * MIN, 50, reset - 100), point(now - 20 * MIN, 60, reset - 100)];
  const recent = [point(now - 10 * MIN, 5, reset), point(now, 10, reset)];
  assert.equal(forecast([...old, ...recent], now), null);
  assert.equal(forecast([...old, ...recent, point(now + 10 * MIN, 15, reset)], now + 10 * MIN), now + 180 * MIN);
  const long = [point(now - 3 * 3600000, 10, reset), point(now - 2 * 3600000, 20, reset), point(now - 3600000, 30, reset)];
  assert.equal(forecast(long, now), null);
  assert.equal(forecast(long.map((p) => ({ ...p, w: "7d" })), now), now + 6 * 3600000);
});

test("overview : horizons, sous-échantillonnage borné, extrémités et prévision sur tous les points", (t) => {
  const dir = home(t), now = Date.now();
  const points = Array.from({ length: 2016 }, (_, i) => point(now - i * 5 * MIN, 10, null, "7d"));
  fs.writeFileSync(path.join(dir, "quota-history.jsonl"), [...points, point(now - 2 * DAY, 5, null)].map((p) => JSON.stringify(p)).join("\n"));
  const data = quotaOverview(dir, now);
  assert.equal(data.history.claude["7d"].length, 300);
  assert.equal(data.history.claude["7d"][0][0], points.at(-1)!.t);
  assert.equal(data.history.claude["7d"].at(-1)![0], now);
  assert.deepEqual(data.history.claude["5h"], []);
  assert.equal(data.forecast.chatgpt["5h"], null);
});

function client(notification = true) {
  const elements = new Map<string, any>(), stored = new Map<string, string>(), sent: any[] = [];
  class Notice {
    static permission = "granted";
    static requests = 0;
    static async requestPermission() { Notice.requests++; return Notice.permission; }
    title: string;
    onclick?: () => void;
    constructor(title: string) { this.title = title; sent.push(this); }
    close() {}
  }
  const context = vm.createContext({
    ...(notification ? { Notification: Notice } : {}),
    withFacts: (value: any) => { for (const j of Array.isArray(value) ? value : [value]) j.facts = jobFacts(j); return value; },
    location: { hostname: "localhost", hash: "" }, URLSearchParams,
    window: { focus() {} },
    localStorage: { getItem: () => null, setItem() {} },
    sessionStorage: { getItem: (key: string) => stored.get(key), setItem: (key: string, value: string) => stored.set(key, value) },
    document: { getElementById(id: string) {
      if (!elements.has(id)) elements.set(id, { addEventListener(name: string, fn: any) { this[name] = fn; }, setAttribute(name: string, value: string) { this[name] = value; }, querySelectorAll: () => [], classList: { add() {}, remove() {} } });
      return elements.get(id);
    }, querySelectorAll: () => [] },
    fetch: () => new Promise(() => {}), setInterval() {}, setTimeout() {}, clearTimeout() {},
  });
  const html = assembleDashboard();
  vm.runInContext(html.match(/<script>([\s\S]*?)<\/script>/)![1], context);
  return { run: (code: string) => vm.runInContext(code, context), sent, elements, Notice };
}

test("alertes : permission au clic, transitions seulement, événements uniques et sélection", async () => {
  const c = client();
  assert.equal(c.Notice.requests, 0);
  await c.elements.get("alerts").click();
  assert.equal(c.Notice.requests, 1);
  c.run('jobs = withFacts([{id:"a", state:"done", spec:"spec", project:{key:"p",name:"Projet"}}]); checkJobAlerts(jobs)');
  assert.equal(c.sent.length, 0);
  c.run('jobs[0].state = "running"; checkJobAlerts(withFacts(jobs)); jobs[0].state = "failed"; checkJobAlerts(withFacts(jobs)); checkJobAlerts(jobs)');
  assert.equal(c.sent.length, 1);
  assert.equal(c.sent[0].title, "Claude s'en occupe · Échec : spec");
  c.sent[0].onclick();
  assert.equal(c.run("selected"), "a");
  c.run('checkJobAlerts(withFacts([{...jobs[0],state:"running"}])); checkJobAlerts(jobs)');
  assert.equal(c.sent.length, 1);
  c.run('checkJobAlerts(withFacts([{...jobs[0],state:"running",runs:[{},{}]}])); checkJobAlerts(withFacts([{...jobs[0],runs:[{},{}]}]))');
  assert.equal(c.sent.length, 2);
  const unsupported = client(false);
  assert.equal(unsupported.elements.get("alerts").disabled, true);
});

test("alertes quota : seuils 80 / 95, réarmement au reset et premier relevé silencieux", () => {
  const c = client();
  c.run('alertsEnabled = true; const data = {claude:{observedAt:new Date().toISOString(),primary:{usedPercent:82,resetsAt:1000}}}; checkQuotaAlerts(data)');
  assert.equal(c.sent.length, 0);
  c.run('data.claude.primary.usedPercent = 96; checkQuotaAlerts(data); checkQuotaAlerts(data)');
  assert.equal(c.sent.length, 1);
  c.run('data.claude.primary.resetsAt = 2000; data.claude.primary.usedPercent = 2; checkQuotaAlerts(data); data.claude.primary.usedPercent = 82; checkQuotaAlerts(data); data.claude.primary.usedPercent = 97; checkQuotaAlerts(data)');
  assert.equal(c.sent.length, 3);
  assert.equal(c.sent[1].title, "Quota Claude 5 heures : plus que 18 %");
});

test("alertes sessions : faits serveur, premier relevé silencieux et anti-doublon", () => {
  const c = client();
  c.run('alertsEnabled = true; const s = {sessionId:"session",name:"Ma session",status:"busy",awaitsUser:false}; checkSessionAlerts([s]); s.status="waiting"; s.awaitsUser=true; s.lastActivityAt="2026-11-14T10:00:00Z"; checkSessionAlerts([s]); checkSessionAlerts([s])');
  assert.equal(c.sent.length, 1); assert.equal(c.sent[0].title, "À toi de répondre · Ma session · Claude attend ta réponse.");
  c.run('s.status="busy"; s.awaitsUser=false; checkSessionAlerts([s]); s.status="waiting"; s.awaitsUser=true; checkSessionAlerts([s])');
  assert.equal(c.sent.length, 1);
  c.run('s.status="busy"; s.awaitsUser=false; checkSessionAlerts([s]); s.status="waiting"; s.awaitsUser=true; s.lastActivityAt="2026-11-14T11:00:00Z"; checkSessionAlerts([s])');
  assert.equal(c.sent.length, 2);
  const first = client();
  first.run('alertsEnabled=true; checkSessionAlerts([{sessionId:"session",status:"waiting",awaitsUser:true}])');
  assert.equal(first.sent.length, 0);
});

test("page : courbes, absence de prévision inexploitable et coûts incluant les jobs clos", () => {
  const c = client();
  assert.equal(c.run('sparkline([[Date.now(),10]],"5h","")'), "");
  assert.equal(c.run('sparkline([[Date.now()-1200000,10],[Date.now(),80]],"5h","")'), "");
  assert.equal(c.run('sparkline([[Date.now()-600000,10],[Date.now()-300000,40],[Date.now(),80]],"5h","")'), "");
  assert.match(c.run('sparkline([[Date.now()-900000,10],[Date.now()-300000,40],[Date.now(),80]],"5h","")'), /preserveAspectRatio="none"/);
  assert.match(c.run('sparkline([[Date.now()-1200000,10],[Date.now()-600000,40],[Date.now(),80]],"5h"," mid")'), /fill-opacity=".15"/);
  assert.equal(c.run('forecastLabel([],null,{resetsAt:Date.now()/1000+3600},"5h")'), "");
  c.run('const project={key:"p",name:"<Projet>",root:"/p"}; jobs=withFacts([{id:"a",state:"merged",project,createdAt:new Date().toISOString(),usage:{input_tokens:1200000,cached_input_tokens:200000,output_tokens:100}},{id:"b",state:"discarded",project,createdAt:new Date(Date.now()-8*86400000).toISOString(),usage:{input_tokens:9000000}}]); renderList()');
  assert.equal(c.run('projectCost(jobs).count'), 1);
  assert.equal(c.run('projectCost(jobs).input'), 1200000);
  assert.match(c.run('$("list").innerHTML'), /Tokens · 7 j/);
  assert.match(c.run('$("list").innerHTML'), /<strong title="[^"]*">1,2\sM<\/strong>/);
  assert.match(c.run('$("list").innerHTML'), /dont cache/);
  assert.match(c.run('projectHtml(projectGroups()[0])'), /&lt;Projet&gt;/);
  assert.doesNotMatch(c.run('costSummary()'), /Projet|Total tous projets/);
  assert.doesNotMatch(c.run('costSummary()'), /<Projet>/);
});
