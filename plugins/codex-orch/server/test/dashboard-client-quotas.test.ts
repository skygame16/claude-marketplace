import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { dashboardClient } from "./dashboard-helpers.ts";
import { CSRF_HEADER, TOKEN_HEADER } from "../src/dashboard.ts";

test("quotas : jour local, aujourd'hui/demain, compte à rebours, seuils, reset et échappement", () => {
  const client = dashboardClient();
  assert.equal(vm.runInContext("resetDate(new Date(2026, 10, 14, 14, 51).getTime()/1000)", client), "14:51");
  assert.equal(vm.runInContext("resetDate(new Date(2026, 10, 15, 14, 51).getTime()/1000)", client), "dim. 15 nov. 14:51");
  assert.equal(vm.runInContext("resetDate(new Date(2026, 10, 21, 14, 51).getTime()/1000)", client), "sam. 21 nov. 14:51");
  assert.equal(vm.runInContext("countdown(Date.now()/1000 + 3*3600 + 43*60)", client), "dans 3 h 43 min");
  assert.equal(vm.runInContext("countdown(Date.now()/1000 + 30*3600)", client), "dans 1 j 6 h");
  assert.equal(vm.runInContext("countdown(Date.now()/1000 - 1)", client), "maintenant");
  for (const [percent, label] of [[0, "Normal"], [62, "Normal"], [69.9, "Normal"], [70, "Bas"], [71, "Bas"], [89.9, "Bas"], [90, "Critique"], [91, "Critique"]]) {
    const markup = vm.runInContext(`quotaWindow({usedPercent:${percent}}, "5 h", "Claude")`, client);
    assert.match(markup, new RegExp(String(label)));
    assert.ok(markup.includes(`aria-valuenow="${Math.round(100 - Number(percent))}"`));
    assert.ok(markup.includes(`Claude 5 h : ${Math.round(100 - Number(percent))} % restant`));
    assert.doesNotMatch(markup, /% utilisés/);
    assert.doesNotMatch(markup, /Disponible/);
  }
  const reset = vm.runInContext('quotaWindow({reset:true,usedPercent:99}, "<img>", "Claude")', client);
  assert.match(reset, /aria-valuenow="100"/);
  assert.match(reset, /Réinitialisé/);
  assert.match(reset, /&lt;img&gt;/);
  assert.doesNotMatch(reset, /<img>/);
  assert.doesNotMatch(vm.runInContext('quotaWindow(null, "5 h", "Claude")', client), /role="progressbar"/);
});

test("quotas : données invalides, courbe et prévision expliquées, fenêtres absentes", () => {
  const client = dashboardClient(), run = (code: string) => vm.runInContext(code, client);
  for (const value of ["undefined", "null", '"42"', "NaN", "Infinity"]) {
    const markup = run(`quotaWindow({usedPercent:${value}}, "5 h", "Claude")`);
    assert.match(markup, /Données absentes/);
    assert.doesNotMatch(markup, /role="progressbar"|NaN|Infinity/);
  }
  const unknown = run('quotaWindow({usedPercent:40}, "5 h", "Claude")');
  assert.match(unknown, /% restants/);
  assert.match(unknown, /3 relevés sur 15 min/);
  assert.match(unknown, /Prévision indisponible/);
  const later = run('quotaWindow({usedPercent:40,resetsAt:Date.now()/1000+3600}, "5 h", "Claude", [], Date.now()+7200000)');
  assert.match(later, /Pas d&#39;épuisement prévu avant le reset/);
  assert.doesNotMatch(later, /Épuisement estimé/);
  assert.match(run('quotaWindow({usedPercent:100}, "5 h", "Claude")'), /Quota épuisé/);
  assert.doesNotMatch(run('quotaWindow({usedPercent:40,resetsAt:Date.now()/1000+3600}, "5 h", "Claude", [], Date.now()-1)'), /Épuisement estimé/);
  const missing = run('quotaCard(null, "ChatGPT", true)');
  assert.match(missing, /5 heures/); assert.match(missing, /7 jours/);
  assert.equal((missing.match(/Données absentes/g) || []).length, 2);
});

test("client PWA : jeton persistant, stockage refusé, 403 local, hors ligne et installation", async () => {
  for (const options of [{ hash: "", storedToken: "remembered" }, { hash: "#t=fresh", storedToken: "old" }, { hash: "#t=fresh", storageThrows: true }]) {
    const c = dashboardClient("localhost", options);
    assert.equal(vm.runInContext("token", c), options.hash ? "fresh" : "remembered");
    if (!options.storageThrows) assert.equal(vm.runInContext('localStorage.getItem("codex-orch-token")', c), options.hash ? "fresh" : "remembered");
    c.fetch = async () => ({ ok: false, status: 403, json: async () => ({ error: "Jeton invalide" }) });
    await assert.rejects(vm.runInContext('api("/api/jobs")', c), /Ouvrez le tableau de bord depuis \/codex-orch:dashboard ou https:\/\/<hôte distant>/);
  }
  const c = dashboardClient("localhost", { offline: true });
  const run = (code: string) => vm.runInContext(code, c);
  assert.equal(run('$("offline").hidden'), false);
  run('navigator.onLine = true; events.online()'); assert.equal(run('$("offline").hidden'), true);
  run('navigator.onLine = false; events.offline()'); assert.equal(run('$("offline").hidden'), false);
  run('globalThis.prompted = 0; events.beforeinstallprompt({preventDefault(){}, async prompt(){prompted++}, userChoice:Promise.resolve({outcome:"accepted"})})');
  assert.equal(run('$("install").hidden'), false);
  await run('$("install").listeners.click()');
  assert.equal(run("prompted"), 1); assert.equal(run('$("install").hidden'), true);
});

test("modèles et jauges : libellés, 5 crans accessibles, remontée, repli et détail", () => {
  const c = dashboardClient(), run = (code: string) => vm.runInContext(code, c);
  for (const [i, effort] of ["low", "medium", "high", "xhigh", "max"].entries()) {
    const html = run(`effortGauge(${JSON.stringify(effort)})`);
    assert.equal((html.match(/class="filled"/g) || []).length, i + 1);
    assert.match(html, new RegExp(`${i + 1} sur 5`)); assert.match(html, new RegExp(`title="${effort}"`));
  }
  assert.equal(run('modelName("claude-opus-5-5")'), "Opus 5.5");
  assert.equal(run('modelName("claude-sonnet-5-5")'), "Sonnet 5.5");
  assert.equal(run('modelName("claude-haiku-5-5")'), "Haiku 5.5");
  assert.equal(run('modelName("claude-fable-5-2")'), "Fable 5.2");
  assert.match(run('modelChip("<model>")'), /&lt;model&gt;/);
  run(`const job = withFacts({id:"model-job", state:"done",model:"gpt-6.1-sol",effort:"high",tier:"heavy",runs:[{tier:"standard",model:"gpt-6.1-sol",effort:"medium"},{tier:"heavy",model:"gpt-6-luna",effort:"high"}]}); detail=job; renderDetail()`);
  for (const html of [run("cardHtml(job)"), run('$("detail").innerHTML')]) {
    assert.match(html, /GPT-6.1 Sol/); assert.match(html, /Effort : élevé, 3 sur 5/); assert.match(html, /↑ remonté/); assert.match(html, /repli : GPT-6 Luna/);
  }
  assert.doesNotMatch(run('modelSettings({...job,model:"new-model",runs:[{tier:"light",model:"old-model"},{tier:"heavy",model:"new-model"}]})'), /repli :/);
});

test("client : jeton local uniquement, CSRF sur POST et expiration Access", async () => {
  for (const hostname of ["localhost", "public.example.fr"]) {
    const client = dashboardClient(hostname);
    let headers: Record<string, string> = {};
    client.fetch = async (_url: string, options: { headers: Record<string, string> }) => {
      headers = options.headers;
      return { ok: true, json: async () => ({ ok: true }) };
    };
    await vm.runInContext('api("/api/jobs/test/cancel", {method:"POST"})', client);
    assert.equal(headers[CSRF_HEADER], "1");
    assert.equal(headers[TOKEN_HEADER], hostname === "localhost" ? "local-token" : undefined);
    if (hostname !== "localhost") {
      client.fetch = async () => ({ ok: false, status: 403, json: async () => ({}) });
      await assert.rejects(vm.runInContext('api("/api/overview")', client), /Session Cloudflare expirée, rechargez la page/);
    }
  }
});

test("en-tête et quotas : compteurs, relevés des deux fournisseurs, statut et logos", () => {
  const client = dashboardClient();
  const run = (code: string) => vm.runInContext(code, client);
  run(`jobs = withFacts([{state:"running", usage:{input_tokens:12300}}, {state:"done"}, {state:"cancelled", usage:{input_tokens:999999}}]); meta = {maxParallel:2}; renderStats()`);
  let html = run('$("stats").innerHTML');
  assert.match(html, /1\/2 en cours/);
  assert.match(html, /1 Vérif\. Claude/);
  assert.doesNotMatch(html, /tokens ChatGPT/);
  assert.match(html, /Codex a terminé.*Claude relit et teste/);
  run('jobs = []; renderStats()');
  assert.match(run('$("stats").innerHTML'), /0\/2 en cours/);
  run('jobs = withFacts([{state:"running"}, {state:"queued"}]); renderStats()');
  assert.match(run('$("stats").innerHTML'), /2\/2 en cours/);
  run(`overview = {codexRefreshAvailable:true, claudeUsageStatus:{status:"expired", message:"Connexion expirée"}}`);
  for (const codex of [false, true]) {
    html = run(`quotaCard({planType:"Pro", observedAt:new Date(Date.now()-120000).toISOString(), source:${JSON.stringify(codex ? "codex-app-server" : "claude-statusline")}, primary:{usedPercent:42}}, ${JSON.stringify(codex ? "ChatGPT" : "Claude")}, ${codex})`);
    assert.match(html, /Pro/);
    assert.match(html, /relevé il y a 2\smin/);
    assert.match(html, codex ? /title="relevé direct"/ : /title="status line"/);
    if (codex) assert.match(html, /aria-label="Rafraîchir les quotas ChatGPT"/);
    else assert.match(html, /Connexion expirée/);
  }
  for (const name of ["claude", "chatgpt"]) {
    html = run(`logo(${JSON.stringify(name)}, 28)`);
    assert.match(html, /aria-hidden="true"/);
    assert.match(html, /width="28"/);
    assert.doesNotMatch(html, /https?:/);
  }
});

test("quota et échec : carte courte, détail partiel échappé, effort de secours et journal fermé", () => {
  const client = dashboardClient(), run = (code: string) => vm.runInContext(code, client);
  run('const q=withFacts({id:"technical-id",state:"quota",resetAt:Date.now()+3600000,error:"<raw technical error>",usageIncomplete:true,effort:"high",runs:[{kind:"implement"}],partial:{commit:"9720ad4",files:15,insertions:330,deletions:107},progressNotes:["<note>"]}); detail=q; renderDetail()');
  const card = run('cardHtml(q)'), detail = run('$("detail").innerHTML');
  assert.match(card, /Interrompue : quota ChatGPT · reprise après/); assert.match(card, /non mesurés/);
  assert.doesNotMatch(card, /technical-id<|raw technical error|Session :/);
  for (const value of ["Ce qui s'est passé", "Travail partiel commité : 9720ad4 — 15 fichiers, +330 / −107", "&lt;note&gt;", "&lt;raw technical error&gt;", "Reprise : Claude relancera", "Effort : élevé"]) assert.ok(detail.includes(value), value);
  assert.match(detail, /<details id="technicalLog"><summary id="technicalLogSummary">Journal technique/);
  assert.ok(detail.indexOf("Ce qui s'est passé") < detail.indexOf("Fichiers modifiés"));
  assert.ok(detail.indexOf("Exécutions") < detail.indexOf("Journal technique"), "exécutions visibles, hors du journal replié");
  run('q.state="failed"; withFacts(q); detail=q; renderDetail()');
  assert.doesNotMatch(run('$("detail").innerHTML'), /reprise après|Reprise :/);
  assert.match(run('cardHtml(withFacts({...q,state:"quota",resetAt:undefined}))'), /reset inconnu/);
});

test("cercles : quatre fenêtres, restant, seuils exacts, reset, données absentes et navigation", () => {
  const client = dashboardClient(), run = (code: string) => vm.runInContext(code, client);
  for (const [used, css, label] of [[0, "low", "Normal"], [69.9, "low", "Normal"], [70, "mid", "Attention"], [89.9, "mid", "Attention"], [90, "high", "Critique"], [100, "high", "Critique"]]) {
    const html = run(`quotaRing({usedPercent:${used},resetsAt:Date.now()/1000+3600}, "Claude 5 h", "c")`);
    assert.match(html, new RegExp(`class="quota-ring ${css}"`));
    assert.match(html, new RegExp(`${label}`));
    assert.match(html, /% utilisés/);
    const left = Math.round(100 - Number(used));
    assert.ok(html.includes(`${left} % restants`));
    assert.ok(html.includes(`data-motion-ring="c" data-motion-value="${left}" stroke-dasharray="${left} 100"`));
    assert.ok(html.includes(`data-motion-count="c" data-motion-value="${left}">${left}</span><small>%</small>`));
    assert.match(html, /data-reset-at=/);
  }
  for (const value of ["null", "{}", "{usedPercent:NaN}", '{usedPercent:"90"}']) {
    const html = run(`quotaRing(${value}, "<Claude>", "<key>")`);
    assert.match(html, /quota-ring missing/); assert.match(html, /Données absentes/); assert.match(html, /—/);
    assert.match(html, /stroke-dasharray="0 100"/);
    assert.match(html, /data-quota-ring="&lt;key&gt;"/);
    assert.match(html, /&lt;Claude&gt;/);
    assert.doesNotMatch(html, /<Claude>|<key>|NaN/);
  }
  for (const value of ['{reset:true,usedPercent:99}', '{reset:true}', '{usedPercent:-10}']) {
    const full = run(`quotaRing(${value},"Claude 5 h","c")`);
    assert.match(full, /stroke-dasharray="100 100"/);
    assert.match(full, /0 % utilisés · 100 % restants · Normal/);
    assert.match(full, /data-motion-count="c" data-motion-value="100"/);
  }
  assert.match(run('quotaRing({usedPercent:120},"Claude 5 h","c")'), /100 % utilisés · 0 % restants · Critique/);
  assert.match(run('quotaRing({usedPercent:28},"Claude 5 h","c")'), /aria-label="Claude 5 h : 28 % utilisés · 72 % restants · Normal · Ouvrir Quotas"/);
  run('overview={claude:{primary:{usedPercent:15},secondary:{usedPercent:73}},codex:{primary:{usedPercent:91}}}; invalidate("overview")');
  const html = run('$("headerQuotas").innerHTML');
  for (const label of ["Claude 5 h", "Claude 7 j", "ChatGPT 5 h", "ChatGPT 7 j"]) assert.ok(html.includes(label));
  assert.equal((html.match(/data-quota-ring=/g) || []).length, 4);
  run('$("headerQuotas").listeners.click({target:{closest:()=>({dataset:{quotaRing:"claude-5h"}})}})');
  assert.equal(run('currentTab'), "quotas"); assert.equal(run('$("quotasPanel").hidden'), false);
  assert.equal(run('$("livePanel").hidden'), true);
});

test("consommation : cache inclus, périodes, projets, modèles, histogramme et mesures incomplètes", () => {
  const client = dashboardClient(), run = (code: string) => vm.runInContext(code, client);
  run(`const make=(id,hours,project,model,input,cache,output)=>({id,createdAt:new Date(Date.now()-hours*3600000).toISOString(),project:{key:project,name:project},model,usage:{input_tokens:input,cached_input_tokens:cache,output_tokens:output}});
    jobs=[make("recent",1,"P <a>","gpt-6.1-sol",100,60,20),make("week",48,"Q","<model>",300,50,100),make("month",240,"Q","<model>",600,200,40),make("old",744,"Old","old",999,0,1),make("future",-1,"Future","future",999,0,1),{id:"unmeasured",createdAt:new Date().toISOString(),project:{key:"p",name:"Partial"},requestedModel:"fallback",usageIncomplete:true}];`);
  assert.equal(run('consumptionData("24h").total'), 120);
  assert.equal(run('consumptionData("24h").input'), 40);
  assert.equal(run('consumptionData("24h").cache'), 60);
  assert.equal(run('consumptionData("24h").output'), 20);
  assert.equal(run('consumptionData("7d").total'), 520);
  assert.equal(run('consumptionData("30d").total'), 1160);
  for (const [period, hours] of [["24h",24],["7d",168],["30d",720]]) {
    assert.equal(run(`(() => {const original=jobs; jobs=[make("boundary",${hours},"P","m",1,0,0),make("outside",${hours}+0.0001,"P","m",50,0,0)]; const result=consumptionData("${period}").total; jobs=original; return result;})()`), 1);
  }
  assert.equal(run('consumptionData("7d").projects[0].project.key'), "Q");
  assert.equal(run('consumptionData("7d").models[0].model'), "<model>");
  assert.equal(run('consumptionData("7d").models.find(m=>m.model==="fallback").total'), 0);
  for (const [period, length] of [["24h",24], ["7d",7], ["30d",30]]) {
    assert.equal(run(`consumptionData("${period}").buckets.length`), length);
    assert.equal(run(`consumptionData("${period}").buckets.reduce((s,b)=>s+b.total,0)===consumptionData("${period}").total`), true);
  }
  run('selectTab("consommation")');
  assert.match(run('$("consumptionProjects").innerHTML'), /P &lt;a&gt;/);
  assert.match(run('$("consumptionProjects").innerHTML'), /Entrée hors cache : 40 · cache : 60 · sortie : 20 · total : 120 tokens/);
  assert.match(run('$("consumptionModels").innerHTML'), /&lt;model&gt;/);
  assert.doesNotMatch(run('$("consumptionModels").innerHTML'), /<model>/);
  assert.match(run('$("consumptionIncomplete").textContent'), /1 tâche non mesurée/);
  run('$("consumptionPeriods").listeners.click({target:{closest:()=>({dataset:{period:"24h"}})}})');
  assert.equal(run('consumptionPeriod'), "24h"); assert.equal(run('$("consumptionTotal").textContent'), "120");
  assert.equal((run('$("consumptionDaily").innerHTML').match(/class="histogram-bar"/g) || []).length, 24);
  assert.equal(run('JSON.stringify(usageParts({usage:{input_tokens:5,cached_input_tokens:99,output_tokens:-1}}))'), '{"input":0,"cache":5,"output":0,"total":5}');
  run('jobs=[]; renderConsumption()');
  assert.equal(run('$("consumptionTotal").textContent'), "0"); assert.equal(run('$("consumptionIncomplete").hidden'), true);
  assert.doesNotMatch(run('$("consumptionModels").innerHTML'), /NaN|Infinity/);
});

test("légende complète et courbes réservées aux quotas", () => {
  const client = dashboardClient(), run = (code: string) => vm.runInContext(code, client);
  run('renderLegend()');
  const legend = run('$("legendStates").innerHTML');
  for (const label of ["Ton action", "Géré par Claude / Codex", "Codex a terminé, Claude vérifie.", "Claude attend ta réponse", "Réponds dans la session Claude."]) assert.ok(legend.includes(label), label);
  assert.doesNotMatch(legend, /attend votre revue|Examiner, tester|Vous gardez la main/);
  for (const state of ["queued","running","fixing","done","merged","discarded","failed","timeout","quota","cancelled","stale","decision"]) {
    assert.ok(legend.includes(`data-legend-state="${state}"`), state);
    assert.ok(legend.includes(run(`badge("${state}")`)), state);
  }
  assert.equal((legend.match(/Signification/g) || []).length, 12); assert.equal((legend.match(/À faire/g) || []).length, 12);
  assert.match(run('$("legendNotes").innerHTML'), /70.*90/);
  assert.match(run('$("legendNotes").innerHTML'), /Entrée hors cache/);
  assert.match(run('$("legendNotes").innerHTML'), /Effort/);
  assert.match(run('$("legendNotes").innerHTML'), /Ambre/);
  assert.doesNotMatch(run('$("legendNotes").innerHTML'), /Bleu/);
  run('overview={claude:{primary:{usedPercent:65,resetsAt:Date.now()/1000+3600}},history:{claude:{"5h":[[Date.now()-1200000,5],[Date.now()-600000,35],[Date.now(),65]]}},forecast:{claude:{"5h":Date.now()+1800000}}}; renderQuotas()');
  assert.match(run('$("quotas").innerHTML'), /sparkline/); assert.match(run('$("quotas").innerHTML'), /Épuisement estimé/);
  for (const key of ["consommation","quotas","legende"]) {
    run(`selectTab("${key}")`); assert.equal(run('$("livePanel").hidden'), true); assert.equal(run('$("list").hidden'), true);
  }
});

test("consommation : cache dominant, échelle distincte, valeurs exactes et zéro", () => {
  const client = dashboardClient(), run = (code: string) => vm.runInContext(code, client);
  run('const cachedProject={project:{key:"<cached>",name:"Cache <dominant>"},input:1,cache:999998,output:1,total:1000000}');
  const markup = run('consumptionProject(cachedProject, 1000000)');
  assert.match(markup, /échelle agrandie/);
  assert.match(markup, /uncached-track/);
  assert.equal((markup.match(/width:50%/g) || []).length, 2);
  assert.match(markup, /Entrée hors cache : 1/);
  assert.match(markup, /sortie : 1/);
  assert.match(markup, /tabindex="0"/);
  assert.match(markup, /Cache &lt;dominant&gt;/);
  assert.doesNotMatch(markup, /<cached>|<dominant>|NaN|Infinity/);
  for (const parts of ['{input:0,cache:0,output:0,total:0}', '{input:0,cache:50,output:0,total:50}', '{input:10,cache:0,output:5,total:15}']) {
    const plain = run(`consumptionProject({...${parts},project:cachedProject.project},50)`);
    assert.doesNotMatch(plain, /uncached-track|NaN|Infinity/);
  }
});

test("quotas : rafraîchissement unique, succès et erreur sans perte du relevé", async () => {
  const client = dashboardClient(), run = (code: string) => vm.runInContext(code, client);
  run('overview={codex:{primary:{usedPercent:20}}}; globalThis.refreshCalls=0; toast=()=>{}; api=()=>{refreshCalls++;return new Promise(resolve=>{globalThis.releaseRefresh=resolve})}');
  const first = run('refreshCodex()');
  await run('refreshCodex()');
  assert.equal(run('refreshCalls'), 1);
  assert.equal(run('refreshingCodex'), true);
  run('releaseRefresh({ok:true,codex:{primary:{usedPercent:42}}})');
  await first;
  assert.equal(run('overview.codex.primary.usedPercent'), 42);
  assert.equal(run('refreshingCodex'), false);
  assert.equal(run('$("overviewError").textContent'), "");
  run('api=async()=>{throw Error("Relevé indisponible")}');
  await run('refreshCodex()');
  assert.equal(run('overview.codex.primary.usedPercent'), 42);
  assert.equal(run('refreshingCodex'), false);
  assert.equal(run('$("overviewError").textContent'), "Relevé indisponible");
});

test("quotas : survol de la courbe, point le plus proche, libellé, clavier et sortie", () => {
  const client = dashboardClient(), run = (code: string) => vm.runInContext(code, client);
  const html = run(`(() => { const now = Date.now(); return sparkline([[now - 3600000, 10], [now - 1800000, 40], [now - 60000, 75]], "5h", ""); })()`);
  const encoded = /data-points="([^"]+)"/.exec(html)![1].replace(/&quot;/g, '"').replace(/&amp;/g, "&");
  const points = JSON.parse(encoded);
  assert.equal(points.length, 3);
  assert.deepEqual([points[0].used, points[2].used], [10, 75]);
  assert.match(html, /tabindex="0"/);
  assert.match(html, /class="quota-tooltip" role="status" aria-live="polite" hidden/);
  client.points = points;
  assert.equal(run("nearestQuotaPoint(points, 0)"), 0);
  assert.equal(run("nearestQuotaPoint(points, points[1].x + 1)"), 1);
  assert.equal(run("nearestQuotaPoint(points, 100)"), 2);
  assert.equal(run("nearestQuotaPoint([], 50)"), -1);
  assert.match(run("quotaPointLabel(points[2])"), /^25 % restant · 75 % utilisé · aujourd'hui \d{2}:\d{2}$/);
  // Clavier : bornes sur le premier et le dernier point.
  const attrs: Record<string, unknown> = {};
  const tip = { hidden: true, textContent: "", style: {} as Record<string, string> };
  const svg = { dataset: { points: encoded }, classList: { add() {}, remove() {} }, querySelector: () => ({ setAttribute: (k: string, v: unknown) => { attrs[k] = v; } }), parentElement: { querySelector: () => tip }, contains: () => false } as Record<string, unknown>;
  svg.closest = () => svg;
  client.svg = svg;
  run('quotaTip({key:"ArrowRight", target:svg})');
  assert.equal(svg.quotaIndex, 0);
  run('quotaTip({key:"ArrowLeft", target:svg})');
  assert.equal(svg.quotaIndex, 0);
  run('quotaTip({key:"ArrowRight", target:svg}); quotaTip({key:"ArrowRight", target:svg}); quotaTip({key:"ArrowRight", target:svg})');
  assert.equal(svg.quotaIndex, 2);
  assert.equal(tip.hidden, false);
  assert.match(tip.textContent, /25 % restant/);
  run("hideQuotaTip(svg)");
  assert.equal(tip.hidden, true);
});
