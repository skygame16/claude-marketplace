// Plan tab regression tests against the assembled dashboard; globals: none.
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { dashboardClient } from "./dashboard-helpers.ts";

const project = {key:"repo/plan", name:"Projet & équipe", hue:140, mascot:1, kind:"node"};
const noPlan = {...project, key:"empty", name:"Autre projet"};
const projects = [{...noPlan, hasPlan:false}, {...project, hasPlan:true, done:1, total:5}];
const task = (id: string, title: string, status: string, extras = {}) =>
  ({id, title, status, mark:status === "blocked" ? "todo" : status, deps:[], blockedBy:[], jobs:[], line:1, ...extras});
const plan = {title:"Plan de livraison", updatedAt:"2026-11-13T09:00:00Z", phases:[
  {title:"Phase A", tasks:[
    task("T1", "<img src=x onerror=1>", "blocked", {size:"M", deps:["T2", "T9"], blockedBy:["T2", "T9"]}),
    task("T2", "Travail en cours", "doing", {jobs:[
      {id:"completed", title:"Ancien job", state:"merged"},
      {id:"abcdefgh123456", title:'T2 "actif"', state:"running"},
    ]}),
    task("T3", "Travail à faire", "todo"),
  ], checkpoints:[{title:"Jalon de phase", items:[{text:"Relire le résultat", status:"done"}]}]},
  {title:"Phase B", tasks:[task("T4", "Travail terminé", "done"), task("T5", "Travail abandonné", "dropped")], checkpoints:[]},
]};

function planClient(hash = "#t=secret&tab=plan", index = projects) {
  const requests: {url:string; token:string}[] = [];
  const replacements: string[] = [];
  const client = dashboardClient("localhost", {hash, fetch:async (url, options) => {
    if (!url.startsWith("/api/plans")) return new Promise(() => {});
    requests.push({url, token:options.headers["x-codex-orch-token"]});
    const data = url === "/api/plans" ? {projects:index}
      : url.endsWith("/empty") ? {project:noPlan, plan:null} : {project, plan};
    return {ok:true, json:async () => data};
  }});
  client.history = { replaceState: (_state: unknown, _title: string, value: string) => {
    replacements.push(value);
    client.location.hash = value;
  }};
  const run = (code: string) => vm.runInContext(code, client);
  return {client, run, requests, replacements, html:() => run('$("planContent").innerHTML') as string};
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("plan : onglet, organigramme, progression, dépendances et jalon", async () => {
  const {run, requests, html} = planClient();
  await settle();
  assert.equal(run('TABS[TABS.findIndex(tab => tab.key === "historique") + 1].key'), "plan");
  assert.equal(run('$("planPanel").hidden'), false);
  assert.equal(run('$("planTab").attributes["aria-selected"]'), "true");
  assert.deepEqual(requests, [{url:"/api/plans",token:"secret"}, {url:"/api/plans/repo%2Fplan",token:"secret"}]);
  assert.match(run('$("planProject").innerHTML'), /Projet &amp; équipe · 1\/5.*Autre projet · aucun plan/);
  const markup = html();
  assert.match(markup, /Plan de livraison/);
  assert.match(markup, /Mis à jour /);
  assert.match(markup, /Phase A/);
  assert.match(markup, /Phase B/);
  assert.match(markup, /aria-label="Progression globale" max="4" value="1"/);
  assert.match(markup, /1 \/ 4 terminées · 25 %/);
  assert.match(markup, /aria-label="Progression · Phase A" max="3" value="0"/);
  assert.match(markup, /aria-label="Progression · Phase B" max="1" value="1"/);
  assert.match(markup, /plan-size">M/);
  assert.match(markup, /Codex · En cours · abcdefgh · \+1/);
  assert.match(markup, /T2 &quot;actif&quot;/);
  for (const label of ["À faire", "En cours", "Terminée", "Bloquée", "Abandonnée"]) assert.ok(markup.includes(label));
  assert.match(markup, /&lt;img src=x onerror=1&gt;/);
  assert.doesNotMatch(markup, /<img src=x onerror=1>/);
  assert.match(markup, /Bloquée par T2, T9 \(pas terminées\)/);
  assert.match(markup, /<button[^>]+data-plan-dependency="T2">dépend de T2/);
  assert.match(markup, /<span class="plan-dependency">dépend de T9/);
  assert.match(markup, /Point de contrôle · Jalon de phase/);
  assert.match(markup, /Terminée<\/span> · Relire le résultat/);
});

test("plan : chaque filtre, compteurs et phases repliées", async () => {
  const {run, html} = planClient();
  await settle();
  for (const [filter, ids] of Object.entries({todo:["T3"], doing:["T2"], done:["T4"], blocked:["T1"], all:["T1","T2","T3","T4","T5"]})) {
    run(`$("planContent").listeners.click({target:{closest:()=>({dataset:{planFilter:"${filter}"}})}})`);
    assert.match(html(), new RegExp(`data-plan-filter="${filter}" aria-pressed="true">[^<]+<span>\\(${ids.length}\\)`));
    assert.deepEqual([...html().matchAll(/data-plan-task="([^"]+)"/g)].map((match) => match[1]), ids);
    if (filter !== "all") assert.match(html(), /<details class="plan-phase-empty"><summary>.*Aucune tâche pour ce filtre/);
  }
});

test("plan : projet mémorisé dans le hash, sans plan et aucun projet", async () => {
  const {client, run, replacements, html} = planClient("#t=secret&tab=plan&project=live");
  await settle();
  assert.equal(new URLSearchParams(client.location.hash.slice(1)).get("plan"), project.key);
  client.location.hash += "&job=job-1";
  run('$("planProject").listeners.change({target:{value:"empty"}})');
  await settle();
  assert.deepEqual(Object.fromEntries(new URLSearchParams(replacements.at(-1)!.slice(1))),
    {t:"secret", tab:"plan", project:"live", job:"job-1", plan:"empty"});
  assert.match(html(), /Aucun plan : crée <code>tasks\/todo.md<\/code>.*planning-and-task-breakdown/);
  client.location.hash = "#t=secret&tab=plan&project=live&plan=repo%2Fplan";
  run("events.popstate()");
  await settle();
  assert.match(html(), /Plan de livraison/);

  const empty = planClient("#t=secret&tab=plan", []);
  await settle();
  assert.match(empty.html(), /Aucun projet/);
  assert.equal(empty.run('$("planPicker").hidden'), true);
  assert.equal(empty.requests.length, 1);
});

test("plan : chargement différé, délai de rafraîchissement et nouvelle tentative après erreur", async () => {
  const {client, run, requests, html} = planClient("#t=secret&tab=direct");
  const fetchPlan = client.fetch;
  let failed = false;
  client.fetch = async (url: string, options: unknown) => {
    if (url === "/api/plans" && !failed) {
      failed = true;
      return {ok:false, status:500, json:async () => ({})};
    }
    return fetchPlan(url, options);
  };
  await settle();
  await run("refreshPlan()");
  assert.equal(failed, false);
  run('navigate({tab:"plan"})');
  await settle();
  assert.match(html(), /Impossible de charger le plan.*Réessayer/);
  run('$("planContent").listeners.click({target:{closest:()=>({dataset:{planRetry:""}})}})');
  await settle();
  assert.match(html(), /Plan de livraison/);
  await run("refreshPlan()");
  assert.equal(requests.length, 2);
  await run('planIndex.at -= 30000; planDetails.get(planKey).at -= 30000; refreshPlan()');
  assert.equal(requests.length, 4);
  await run('navigate({tab:"direct"}); planIndex.at -= 30000; refreshPlan()');
  assert.equal(requests.length, 4);
});

test("plan : focus itinérant, lien de dépendance et retour depuis le détail", async () => {
  const {run} = planClient();
  await settle();
  run(`const testPlanCards = ["T1", "T2", "T3", "T4"].map((id) => {
    const classes = new Set();
    const card = {classList:{add:(name)=>classes.add(name), remove:(name)=>classes.delete(name)}};
    return {dataset:{planTask:id}, classes, tabIndex:id === "T1" ? 0 : -1, focus(){document.activeElement=this}, scrollIntoView(){this.scrolled=true}, closest:()=>card};
  });
  const testPlanBranches = [testPlanCards.slice(0,3), testPlanCards.slice(3)].map((cards) => ({querySelectorAll:()=>cards}));
  planContent.querySelectorAll = (selector) => selector === ".plan-phase" ? testPlanBranches : testPlanCards;
  planContent.querySelector = () => null;
  const planKeyDown = (key, index) => planContent.listeners.keydown({key,target:testPlanCards[index],preventDefault(){}});
  planKeyDown("ArrowDown", 0);`);
  assert.equal(run("document.activeElement.dataset.planTask"), "T2");
  run('planKeyDown("ArrowRight", 1)');
  assert.equal(run("document.activeElement.dataset.planTask"), "T4");
  run('planKeyDown("Home", 3); planKeyDown("End", 0)');
  assert.equal(run("document.activeElement.dataset.planTask"), "T4");
  run('followPlanDependency("T2")');
  assert.equal(run("testPlanCards[1].tabIndex"), 0);
  assert.equal(run("testPlanCards[3].tabIndex"), -1);
  assert.equal(run("testPlanCards[1].scrolled"), true);
  assert.equal(run('testPlanCards[1].classes.has("plan-highlight")'), true);
  run(`const testJobButton = testPlanCards[1];
    testJobButton.dataset.planJob = "abcdefgh123456";
    planContent.listeners.click({target:{closest:()=>testJobButton}});`);
  assert.equal(run("selected"), "abcdefgh123456");
  assert.equal(run("returnTarget === testJobButton"), true);
  run('document.activeElement = {closest:()=>null}; back()');
  assert.equal(run("document.activeElement === testJobButton"), true);
});
