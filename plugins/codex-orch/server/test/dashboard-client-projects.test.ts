import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { dashboardClient } from "./dashboard-helpers.ts";

test("historique : tous les agents inactifs, jours, filtre et ouverture du détail", () => {
  const client = dashboardClient(), run = (code: string) => vm.runInContext(code, client);
  run(`jobs=withFacts(Array.from({length:57},(_,i)=>({id:String(i),state:i===0?"running":"done",title:"Tâche "+i,
    project:{key:i%2?"p":"q",name:i%2?"P":"Q"},updatedAt:new Date(Date.now()-(i===1?0:i===2?86400000:2*86400000)).toISOString(),usage:{input_tokens:100,output_tokens:20}}))); invalidate("jobs"); selectTab("historique")`);
  const history = run('$("recentAgents").innerHTML');
  assert.equal((history.match(/data-agent-id=/g) || []).length, 56);
  for (const text of ["Aujourd’hui", "Hier", "12 novembre 2026", "120 tokens", "Vérif. Claude"]) assert.ok(history.includes(text), text);
  assert.doesNotMatch(history, /data-agent-id="0"/);
  run('$("historyFilters").listeners.click({target:{closest:()=>({dataset:{historyFilter:"p"}})}})');
  assert.equal((run('$("recentAgents").innerHTML').match(/data-agent-id=/g) || []).length, 28);
  run('selectTab("historique"); $("recentAgents").listeners.click({target:{closest:()=>({dataset:{agentId:"1"}})}})');
  assert.equal(run('selected'), "1");
  assert.equal(run('returnTarget.dataset.agentId'), "1");
});

test("client : titres de tâche échappés, nom de fichier en infobulle et repli", () => {
  const client = dashboardClient(), run = (code: string) => vm.runInContext(code, client);
  run('const titledJob=withFacts({id:"titled",state:"running",title:"Mon <titre> & tâche",spec:"spec-\\\"agent\\\".md",repoName:"Projet",model:"gpt-6.1-sol",runs:[]})');
  for (const renderer of ["agentCardHtml", "agentHistoryHtml", "cardHtml"]) {
    const markup = run(`${renderer}(titledJob)`);
    assert.match(markup, />Mon &lt;titre&gt; &amp; tâche<\//, renderer);
    assert.match(markup, /title="spec-&quot;agent&quot;\.md"/, renderer);
    assert.doesNotMatch(markup, /<titre>/, renderer);
    assert.match(run(`${renderer}({...titledJob,title:undefined})`), />spec-&quot;agent&quot;\.md<\//, renderer);
  }
  assert.match(run('agentCardHtml(titledJob)'), /aria-label="Agent : Mon &lt;titre&gt; &amp; tâche, En cours"/);
  run('detail=titledJob; renderDetail()');
  assert.match(run('$("detail").innerHTML'), /<h2 title="spec-&quot;agent&quot;\.md">Mon &lt;titre&gt; &amp; tâche<\/h2>/);
  run('detail={...titledJob,title:undefined}; renderDetail()');
  assert.match(run('$("detail").innerHTML'), />spec-&quot;agent&quot;\.md<\/h2>/);
});

test("projets client : regroupement, tri, filtres et jobs clos indépendants", () => {
  const client = dashboardClient();
  vm.runInContext(`
    const pa = {key: "a", name: "<Projet A>", root: '/a/"test"'};
    const pb = {key: "b", name: "Projet B", root: "/b"};
    const pc = {key: "c", name: "Projet C", root: "/c"};
    overview = {sessions: [{sessionId:"sa", name:"<Session>", status:"busy", model:"opus", jobCount:2, project:pa}, {sessionId:"sb", status:"idle", project:pb, lastActivityAt:"2026-11-14"}]};
    jobs = withFacts([
      {id:"done-a", state:"done", project:pa, claudeSession:{id:"sb", name:"Session B"}, createdAt:"2026-11-13"},
      {id:"closed-a", state:"merged", project:pa, createdAt:"2026-11-12"},
      {id:"cancelled-b", state:"cancelled", project:pb, createdAt:"2026-11-14"},
      {id:"closed-c", state:"discarded", project:pc, createdAt:"2026-11-14", updatedAt:"2026-11-01"}
    ]);
    invalidate("nav");
  `, client);
  const run = (code: string) => vm.runInContext(code, client);
  assert.equal(run('projectGroups().map((p) => p.key).join()'), "a,b,c");
  assert.equal(run('projectGroups()[0].jobs[0].id'), "done-a");
  let html = run('$("list").innerHTML');
  assert.match(html, /Sessions/);
  assert.match(html, /data-job-group="review"/);
  assert.match(html, /En cours/);
  assert.match(html, /Claude inactive/);
  assert.match(html, /1 Vérif\. Claude/);
  assert.match(html, /&lt;Projet A&gt;/);
  assert.match(html, /&lt;Session&gt;/);
  assert.match(html, /&quot;test&quot;/);
  assert.match(html, /Projets inactifs \(1\)/);
  assert.doesNotMatch(run('$("projectFilters").innerHTML'), /data-project-filter="c"/);
  assert.match(run('$("projectFilters").innerHTML'), /data-project-filter="b"/);
  // La vue d'un projet explique aussi les tâches déjà fusionnées ou abandonnées.
  assert.match(html, /data-id="cancelled-b"/);
  assert.match(html, /data-id="closed-a"/);
  assert.match(html, /data-id="closed-c"/);
  run('expandedProjects.add("a"); invalidate("nav")');
  html = run('$("list").innerHTML');
  assert.match(html, /data-id="closed-a"/);
  assert.match(html, /data-id="closed-c"/);
  run('showClosed = true; invalidate("nav")');
  assert.match(run('$("projectFilters").innerHTML'), /data-project-filter="c"/);
  assert.match(run('$("list").innerHTML'), /data-id="cancelled-b"/);
  assert.match(run('$("list").innerHTML'), /data-id="closed-c"/);
  run('filterProject("b")');
  assert.equal(run('visibleJobs().map((j) => j.id).join()'), "cancelled-b");
  assert.doesNotMatch(run('$("list").innerHTML'), /data-id="done-a"/);
  run('$("stats").listeners.click({target:{closest:(selector)=>selector === "#reviewJobs"}})');
  assert.equal(run('selected'), "done-a");
  assert.equal(run('projectFilter'), "a");
});

test("tuiles : compteurs non nuls, dernière activité, tokens et projets inactifs", () => {
  const client = dashboardClient(), run = (code: string) => vm.runInContext(code, client);
  run(`const now = Date.now(), iso = (age) => new Date(now - age).toISOString();
    const p = (key) => ({key, name:key, root:'/long/chemin/<projet>/' + key});
    overview = {sessions:[
      {sessionId:'waiting', status:'waiting', awaitsUser:true, active:true, project:p('action'), lastActivityAt:iso(600000)},
      {sessionId:'ask', status:'idle', awaitsUser:true, active:true, pendingAsk:'Une décision ?', project:p('action'), lastActivityAt:iso(300000)},
      {sessionId:'busy', status:'busy', awaitsUser:false, active:true, project:p('session'), lastActivityAt:iso(60000), updatedAt:iso(0)},
      {sessionId:'old', status:'idle', project:p('old'), lastActivityAt:iso(8*86400000)},
      {sessionId:'empty', status:'idle', project:p('empty'), lastActivityAt:iso(3600000)}
    ]};
    jobs = withFacts([
      {id:'run', state:'running', project:p('work'), updatedAt:iso(120000), createdAt:iso(300000)},
      {id:'review', state:'done', project:p('work'), updatedAt:iso(180000), createdAt:iso(300000), usage:{input_tokens:123,output_tokens:4}},
      {id:'closed', state:'merged', project:p('recent'), updatedAt:iso(30000), createdAt:iso(300000)},
      {id:'old-job', state:'discarded', project:p('older'), updatedAt:iso(9*86400000), createdAt:iso(10*86400000)}
    ]); invalidate("nav");`);
  assert.equal(run('projectGroups().map(p=>p.key).join()'), 'work,action,recent,session,empty,old,older');
  assert.equal(run('projectGroups().find(p=>p.key==="session").at'), run('Date.now()-60000'));
  const work = run('projectHtml(projectGroups()[0])');
  for (const text of ['1 agent actif', '1 Vérif. Claude', 'Tokens · 7 j', '>127<', 'agent-robot', 'aria-expanded="false"', '&lt;projet&gt;', 'Dernière activité', 'data-project-activity=', 'token-track']) assert.ok(work.includes(text), text);
  assert.doesNotMatch(work, /aria-label="0 |\* tokens|>0<\/b>/);
  const action = run('projectHtml(projectGroups()[1])');
  for (const text of ['aria-label="2 À toi"', 'aria-label="2 sessions"', 'decision-light', 'Une décision ?']) assert.ok(action.includes(text), text);
  const quiet = run('projectHtml(projectGroups().find(p=>p.key==="recent"))');
  assert.match(quiet, /Rien en cours/);
  assert.doesNotMatch(quiet, /class="project-counter[" ]/);
  assert.doesNotMatch(run('projectHtml(projectGroups().find(p=>p.key==="empty"))'), /Tâches ChatGPT|Aucune tâche ouverte|data-closed-project/);
  assert.match(run('$("list").innerHTML'), /Projets inactifs \(2\)/);
  assert.doesNotMatch(run('$("projectFilters").innerHTML'), /data-project-filter="old"/);
  run('expandProject("work"); invalidate("nav")');
  assert.match(run('$("list").innerHTML'), /data-project-key="work" open><summary aria-expanded="true"/);
  run('filterProject("action")');
  assert.equal(run('[...projectDisclosure.keys()].join()'), 'action');
  assert.equal(run('projectFilter'), 'action');
  run('events.keydown({key:"Escape",preventDefault(){}})');
  assert.equal(run('projectDisclosure.size'), 0);
  assert.equal(run('projectFilter'), 'action');
});

test("projet ouvert : faits serveur, correction, états et chronologie sans décisions dupliquées", () => {
  const client = dashboardClient(), run = (code: string) => vm.runInContext(code, client);
  run(`const p={key:'p',name:'Projet',kind:'node'};
    jobs=withFacts([
      {id:'fix',state:'running',title:'Corriger <le titre>',spec:'fix.md',project:p,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString(),runs:[{kind:'fix',startedAt:new Date(Date.now()-120000).toISOString()}],usage:{input_tokens:100,output_tokens:20},claudeSession:{name:'Session <travail>'}},
      {id:'merged',state:'merged',project:p,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString(),usageIncomplete:true},
      {id:'closed',state:'cancelled',project:p,createdAt:new Date().toISOString(),updatedAt:'2026-11-01'}
    ]);
    overview={sessions:[
      {sessionId:'s',name:'Session',status:'idle',awaitsUser:true,active:true,pendingAsk:'Quelle <option> ?',project:p},
      {sessionId:'false-wait',status:'waiting',pendingAsk:'Ancienne question',awaitsUser:false,active:false,project:p}
    ]}; expandProject('p'); renderList();`);
  const html = run('$("list").innerHTML');
  assert.match(html, /project-kind.*Node\.js/);
  assert.match(html, /state-fixing/);
  assert.match(html, /s-fixing.*Correction/);
  assert.match(html, /Répartition des 3 tâches — Correction : 1 · Fusionnée : 1 · En suspens : 1/);
  assert.ok(html.indexOf('project-state-filters') < html.indexOf('Sessions Claude'));
  assert.match(html, /Corriger &lt;le titre&gt;/);
  assert.match(html, /Session &lt;travail&gt;/);
  assert.match(html, /data-elapsed="fix">2 min/);
  assert.match(html, /120 tokens/);
  assert.match(html, /<strong title="Total partiel : certains tokens non mesurés \(7 j\)/);
  assert.doesNotMatch(html, /\*|data-job-group="decision"|>Ancienne question<|s-decision/);
  assert.equal(run('projectSessionHtml(overview.sessions[1]).includes("decision-light")'), false);
  assert.equal(run('projectJobGroup({...jobs[0],state:"done",facts:{group:"failed",active:false,needsReview:false}})'), 'failures');
  assert.equal(run('projectGroups()[0].sessions.filter(s=>s.awaitsUser===true).length'), 1);
  run('projectView("p").filter="merged"; renderList()');
  assert.match(run('$("list").innerHTML'), /data-id="merged"/);
  assert.doesNotMatch(run('$("list").innerHTML'), /data-id="fix"|data-id="closed"/);
  run('projectView("p").mode="chronology"; renderList()');
  assert.match(run('$("list").innerHTML'), /project-day.*Aujourd’hui/);
  assert.match(run('$("list").innerHTML'), /data-id="merged"/);
  assert.doesNotMatch(run('$("list").innerHTML'), /data-id="fix"/);
});

test("projet : filtres mémorisés, barre d'états, ordre des groupes et chronologie", () => {
  const c = dashboardClient(), run = (code: string) => vm.runInContext(code, c);
  run(`const p={key:"p",name:"Projet <P>",root:"/path/<p>"};
    overview={sessions:[{sessionId:"ask",name:"Dev",status:"waiting",awaitsUser:true,active:true,pendingAsk:"Question <entière>",recap:"Tour terminé",project:p}]};
    jobs=withFacts(["running","done","failed","merged","discarded","cancelled","quota"].map((state,i)=>({id:state,state,project:p,title:"Tâche "+state,updatedAt:new Date(Date.now()-(i===3?86400000:0)).toISOString(),createdAt:new Date().toISOString(),claudeSession:{id:"ask",name:"Dev"},usage:{input_tokens:10,output_tokens:5}})));`);
  let html = run('projectHtml(projectGroups()[0])');
  for (const value of ["project-state-bar", "Tout", "En cours", "Vérif. Claude", "Fusionnées", "Abandonnées", "Échecs/interrompues", "Annulées", "Chronologie", "/path/&lt;p&gt;", "Session Claude « Dev »"]) assert.ok(html.includes(value), value);
  let previous = -1;
  for (const key of ["active","review","failures","merged","discarded","cancelled"]) {
    const index = html.indexOf(`data-job-group="${key}"`); assert.ok(index > previous, key); previous = index;
  }
  run('$("list").listeners.click({target:{closest:(selector)=>selector==="[data-project-state]"?{dataset:{projectState:"p",stateFilter:"merged"}}:null}})');
  assert.equal(run('projectJobs(projectGroups()[0]).map(j=>j.id).join()'), "merged");
  assert.equal(run('projectView("q").filter'), "all");
  run('expandProject(null); invalidate("nav"); expandProject("p"); invalidate("nav")');
  assert.equal(run('projectView("p").filter'), "merged");
  run('$("list").listeners.click({target:{closest:(selector)=>selector==="[data-project-mode]"?{dataset:{projectMode:"p",mode:"chronology"}}:null}})');
  html = run('projectActivityHtml(projectGroups()[0])');
  assert.match(html, /Hier/); assert.doesNotMatch(html, /data-id="running"/);
  run('projectView("p").filter="all"');
  html = run('projectActivityHtml(projectGroups()[0])');
  assert.match(html, /Aujourd’hui/); assert.ok(html.indexOf("Aujourd’hui") < html.indexOf("Hier"));
  run('projectView("p").mode="state"; $("list").listeners.toggle({target:{dataset:{projectGroup:JSON.stringify(["p","merged"])},open:false}})');
  html = run('projectActivityHtml(projectGroups()[0])');
  assert.doesNotMatch(html, /data-job-group="merged" open/);
  assert.match(run('projectHtml(projectGroups()[0])'), /Question &lt;entière&gt;/);
  assert.doesNotMatch(html, /Question &lt;entière&gt;|data-job-group="decision"/);
});

test("registre : vues masquées différées jusqu'à la navigation, en-tête toujours rendu", () => {
  const client = dashboardClient(), run = (code: string) => vm.runInContext(code, client);
  run(`let hiddenRenders=0, headerRenders=0;
    registerView({id:"test-hidden",tab:"quotas",deps:["jobs"],render:()=>hiddenRenders++});
    registerView({id:"test-header",deps:["jobs"],render:()=>headerRenders++});
    invalidate("nav"); headerRenders=0; invalidate("jobs"); invalidate("jobs");`);
  assert.equal(run('hiddenRenders'), 0);
  assert.equal(run('headerRenders'), 2);
  run('selectTab("quotas")');
  assert.equal(run('hiddenRenders'), 1);
  assert.equal(run('headerRenders'), 2);
  run('selectTab("direct"); invalidate("jobs")');
  assert.equal(run('hiddenRenders'), 1);
  run('selectTab("quotas")');
  assert.equal(run('hiddenRenders'), 2);
});

test("registre : overview ne redessine pas les vues dépendant seulement de jobs", async () => {
  const client = dashboardClient(), run = (code: string) => vm.runInContext(code, client);
  run(`let jobRenders=0, overviewRenders=0;
    registerView({id:"test-jobs",deps:["jobs"],render:()=>jobRenders++});
    registerView({id:"test-overview",deps:["overview"],render:()=>overviewRenders++});
    invalidate("nav"); jobRenders=0; overviewRenders=0;`);
  client.fetch = async () => ({ok:true,json:async()=>({sessions:[]})});
  await run('loadOverview()');
  assert.equal(run('jobRenders'), 0);
  assert.equal(run('overviewRenders'), 1);
  await run('loadOverview()');
  assert.equal(run('jobRenders'), 0);
  assert.equal(run('overviewRenders'), 2);
  run('invalidate("jobs")');
  assert.equal(run('jobRenders'), 1);
  assert.equal(run('overviewRenders'), 2);
});

test("registre : horloge déclarée chaque seconde, requêtes limitées à la vue visible et HTML stable", () => {
  const client = dashboardClient(), run = (code: string) => vm.runInContext(code, client);
  run(`let clockValue="1", clockRenders=0, clockWrites=0, clockText="";
    const testClock={get textContent(){return clockText},set textContent(value){clockText=value;clockWrites++}};
    registerView({id:"test-clock",tab:"direct",deps:[],render:()=>clockRenders++,
      root:()=>({querySelectorAll:(selector)=>selector==="[data-test-clock]"?[testClock]:[]}),
      clocks:{"data-test-clock":()=>clockValue}});
    invalidate("nav"); clockWrites=0;
    const stable={}; setHtml(stable,'<span data-other="x" data-test-clock="t">1</span>');
    stable.innerHTML="focus conservé";
    setHtml(stable,'<span data-other="x" data-test-clock="t">2</span>');
    clockValue="2"; intervals.get(1000)();`);
  assert.equal(run('clockText'), "2");
  assert.equal(run('clockWrites'), 1);
  assert.equal(run('clockRenders'), 1);
  assert.equal(run('stable.innerHTML'), "focus conservé");
  run('intervals.get(1000)()');
  assert.equal(run('clockWrites'), 1);
  run('clockValue="3"; intervals.get(1000)()');
  assert.equal(run('clockText'), "3");
  run('selectTab("quotas"); clockValue="4"; intervals.get(1000)()');
  assert.equal(run('clockText'), "3");
  run('selectTab("direct")');
  assert.equal(run('clockText'), "4");
  run('document.hidden=true; clockValue="5"; intervals.get(1000)()');
  assert.equal(run('clockText'), "4");
  assert.equal(run('intervals.has(2000) && intervals.has(10000)'), true);
});
