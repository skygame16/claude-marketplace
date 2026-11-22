import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { dashboardClient } from "./dashboard-helpers.ts";
import fs from "node:fs";

test("onglets : compteurs, sélection ARIA, clavier et jeton préservé", () => {
  const client = dashboardClient(), run = (code: string) => vm.runInContext(code, client);
  run('jobs=withFacts([{id:"live",state:"running"},{id:"old",state:"merged"}]); invalidate("jobs")');
  assert.equal(run('$("liveTab").attributes["aria-selected"]'), "true");
  assert.equal(run('$("historyPanel").hidden'), true);
  assert.match(run('$("liveTab").innerHTML'), /En direct.*class="tab-count" aria-hidden="true">1</);
  assert.match(run('$("historyTab").innerHTML'), /Historique.*class="tab-count" aria-hidden="true">1</);
  run('$("dashboardTabs").listeners.click({target:{closest:()=>({dataset:{tab:"historique"}})}})');
  assert.equal(run('$("historyTab").attributes["aria-selected"]'), "true");
  assert.equal(run('$("liveTab").attributes.tabindex'), "-1");
  assert.equal(run('$("livePanel").hidden && $("list").hidden'), true);
  assert.equal(run('$("historyPanel").hidden'), false);
  assert.equal(run('new URLSearchParams(location.hash.slice(1)).get("t")'), "local-token");
  assert.equal(run('new URLSearchParams(location.hash.slice(1)).get("tab")'), "historique");
  run('$("dashboardTabs").listeners.keydown({key:"ArrowRight",preventDefault(){}})');
  assert.equal(run('$("consumptionTab").attributes["aria-selected"]'), "true");
  run('$("dashboardTabs").listeners.keydown({key:"End",preventDefault(){}})');
  assert.equal(run('$("legendTab").attributes["aria-selected"]'), "true");
  run('$("dashboardTabs").listeners.keydown({key:"ArrowRight",preventDefault(){}})');
  assert.equal(run('$("liveTab").attributes["aria-selected"]'), "true");
  run('$("dashboardTabs").listeners.keydown({key:"ArrowLeft",preventDefault(){}})');
  assert.equal(run('$("legendPanel").hidden'), false);
  const restored = dashboardClient("localhost", {hash:"#t=secret&tab=historique", storageThrows:true});
  assert.equal(vm.runInContext('$("historyPanel").hidden', restored), false);
  assert.equal(vm.runInContext('token', restored), "secret");
  for (const [key, panel] of [["consommation","consumptionPanel"],["quotas","quotasPanel"],["legende","legendPanel"]]) {
    const restoredTab = dashboardClient("localhost", {hash:`#t=secret&tab=${key}`});
    assert.equal(vm.runInContext(`$("${panel}").hidden`, restoredTab), false);
  }
});

test("navigation : les enveloppes du détail préservent les Projets, même à la seconde fermeture", () => {
  const client = dashboardClient(), run = (code: string) => vm.runInContext(code, client);
  run('expandProject("p"); projectFilter="p"; taskFilter="review"; expandedProjects.add("closed"); inactiveExpanded=false');
  const snapshot = () => run('JSON.stringify({projectFilter,taskFilter,disclosure:[...projectDisclosure],expanded:[...expandedProjects],inactiveExpanded})');
  const before = snapshot();
  run('navigate({job:"job"})');
  assert.equal(run('navState().job'), "job");
  assert.equal(snapshot(), before);
  run('closeDetail(); closeDetail()');
  assert.equal(run('navState().job'), null);
  assert.equal(run('navState().project'), "p");
  assert.equal(snapshot(), before);
});

test("rafraîchissement : aucun détail ouvert sans action de l'utilisateur dans les cinq vues", async () => {
  const client = dashboardClient(), run = (code: string) => vm.runInContext(code, client);
  client.fetch = async () => ({ok:true,json:async()=>({jobs:[{id:"live",state:"running",facts:{active:true},project:{key:"p",name:"P"}}]})});
  run('ticking=false');
  for (const tab of ["direct","historique","consommation","quotas","legende"]) {
    run(`selectTab("${tab}")`);
    await run('tick()');
    assert.equal(run('selected'), null, tab); assert.equal(run('$("detail").hidden'), true, tab);
  }
});

test("agents : actifs seuls, identité projet, effort et repli client borné", () => {
  const client = dashboardClient(), run = (code: string) => vm.runInContext(code, client);
  run(`const p={key:"legacy",name:"Projet <ancien>"};
    jobs=withFacts([{id:"working",state:"running",project:p,effort:"high",title:"En chantier"}, {id:"finished",state:"done",project:p,title:"Terminé"}, {id:"closed",state:"merged",project:p}]); renderAgents()`);
  const active = run('$("activeAgents").innerHTML');
  assert.match(active, /data-agent-id="working"/);
  assert.doesNotMatch(active, /finished|closed|Terminé/);
  assert.match(active, /class="project-chip"[^>]*>.*kind-icon.*Projet &lt;ancien&gt;/);
  assert.match(active, /Effort : élevé/);
  assert.match(active, /\/assets\/mascot-[1-8]\.png/);
  assert.equal(run('JSON.stringify(projectIdentity(p)) === JSON.stringify(projectIdentity({...p}))'), true);
  assert.equal(run('projectIdentity({...p,hue:200,mascot:8,kind:"rust"}).hue'), 200);
  assert.equal(run('projectIdentity({...p,hue:NaN,mascot:99}).mascot >= 1 && projectIdentity(p).mascot <= 8'), true);
  assert.doesNotMatch(run('agentCardHtml({...jobs[0],project:{...p,hue:"<bad>",mascot:"../bad"}})'), /<bad>|\.\.\/bad/);
  run('selectTab("historique")');
  assert.match(run('$("recentAgents").innerHTML'), /finished/);
  run('selectTab("direct")');
  run('jobs=[]; renderAgents()');
  assert.match(run('$("activeAgents").innerHTML'), /mascot-idle\.png.*Aucun agent au travail/);
  assert.doesNotMatch(run('$("activeAgents").innerHTML'), /class="empty/);
});

test("rafraîchissements : agents et projets mis à jour, identité des actions", () => {
  const client = dashboardClient(), run = (code: string) => vm.runInContext(code, client);
  run(`jobs=withFacts([{id:"live",state:"running",lastEvent:"Début",project:{key:"p",name:"Projet <test>",kind:"node",mascot:3}}]); renderAgents(); invalidate("nav")`);
  assert.match(run('$("list").innerHTML'), /<h3>Projet &lt;test&gt;<\/h3><span class="project-kind"><svg class="kind-icon"/);
  assert.doesNotMatch(run('$("list").innerHTML'), /<h3>.*project-chip/);
  run('jobs[0].lastEvent="Progression"; renderAgents(); invalidate("nav")');
  assert.match(run('$("activeAgents").innerHTML'), /Progression/);
  run('jobs.push(withFacts({...jobs[0],id:"new"})); renderAgents()');
  assert.match(run('$("activeAgents").innerHTML'), /class="agent-card"[^>]*data-agent-id="new"/);
  run('jobs=[]; renderAgents(); jobs=withFacts([{id:"live",state:"running"}]); renderAgents()');
  run('overview={sessions:[{sessionId:"s",name:"Session",status:"waiting",awaitsUser:true,active:true,project:{key:"p",name:"Projet <test>",mascot:3},lastActivityAt:new Date().toISOString()}]}; renderAttention()');
  const attention = run('$("attentionList").innerHTML');
  assert.match(attention, /mascot-3\.png/);
  assert.match(attention, /project-chip-name.*Projet &lt;test&gt;/);
  assert.match(attention, /class="decision-session" title="Session">Session</);
  run('jobs=[]; renderAgents()');
  assert.match(run('$("activeAgents").innerHTML'), /mascot-idle\.png"[^>]*alt=""/);
});

test("à toi : uniquement les sessions attendant une réponse, jamais un job done", () => {
  const c = dashboardClient(), run = (code: string) => vm.runInContext(code, c);
  run(`const p = {key:"p", name:"<Projet>", root:"/p"};
    const now = Date.now();
    overview = {sessions:[
      {sessionId:"waiting",name:"<Session>",status:"waiting",awaitsUser:true,active:true,waitingFor:"input needed",lastAssistantText:'<img src=x> "suite"',lastActivityAt:new Date(now-7200000).toISOString(),project:p},
      {sessionId:"idle",status:"idle",lastActivityAt:new Date(now-60000).toISOString(),project:p},
      {sessionId:"old",status:"idle",lastActivityAt:new Date(now-86400000).toISOString(),project:p},
      {sessionId:"missing",status:"idle",project:p},
      {sessionId:"busy",status:"busy",lastActivityAt:new Date(now).toISOString(),project:p}
    ]};
    jobs = withFacts([{id:"job",state:"done",spec:"<spec>",project:p,updatedAt:new Date(now-3600000).toISOString()}]);
    renderAttention(); renderStats(); invalidate("nav");`);
  assert.equal(run('attentionItems().map((i) => i.id).join()'), "waiting");
  assert.equal(run('$("attentionHeading").hidden'), false);
  const html = run('$("attentionList").innerHTML');
  for (const text of ["Réponds dans la session Claude", "depuis 2 h", "&lt;img src=x&gt; &quot;suite&quot;", "&lt;Session&gt;", "&lt;Projet&gt;"]) assert.ok(html.includes(text), text);
  assert.doesNotMatch(html, /<img src=x>|<Session>|<Projet>|data-attention-id="job"|Vérif\. Claude/);
  assert.equal((html.match(/<img src="\/assets\/mascot-[1-8]\.png"/g) || []).length, 1);
  assert.equal(run('$("attentionStats").hidden'), false);
  assert.match(run('$("attentionStats").innerHTML'), /À toi : 1/);
  assert.match(run('$("attentionStatus").textContent'), /1 décision t'attend/);
  assert.match(run('$("list").innerHTML'), /session-status decision/);
  assert.equal(run('selected'), null);
  run('delete overview.sessions[0].lastAssistantText; overview.sessions[0].waitingFor = "<permission>"; renderAttention()');
  assert.match(run('$("attentionList").innerHTML'), /autorisation à valider/);
  run('overview.sessions = []; renderAttention(); renderStats()');
  assert.equal(run('$("attentionHeading").hidden'), true);
  assert.equal(run('$("attentionStats").hidden'), true);
  assert.equal(run('$("attentionList").innerHTML'), "");
  assert.equal(run('$("attention").hidden'), true);
  assert.equal(run('$("attentionStats").innerHTML'), "");
});

test("Vérif. Claude : badge œil, explication, agents compacts et absence des décisions", () => {
  const client = dashboardClient(), run = (code: string) => vm.runInContext(code, client);
  run(`jobs=withFacts([{id:'review',state:'done',title:'<Titre> & travail',spec:'fichier.md',claudeSession:{name:'<Claude> "dev"'},project:{key:'p',name:'P'},updatedAt:new Date().toISOString()}]);
    detail=jobs[0]; renderDetail(); renderAttention(); renderStats(); renderAgents();`);
  const explanation = 'Codex a terminé. Claude relit et teste son travail avant de le fusionner ou de l&#39;abandonner.';
  assert.match(run('$("detail").innerHTML'), /<p>Codex a terminé/);
  for (const markup of [run('$("detail").innerHTML'), run('cardHtml(jobs[0])'), run('agentHistoryHtml(jobs[0])'), run('$("reviewAgents").innerHTML')]) {
    assert.ok(markup.includes(explanation));
    assert.match(markup, /Vérif\. Claude/);
    assert.doesNotMatch(markup, /À valider|Vérification requise|[Àà] vérifier|<Claude>|<Titre>/);
  }
  assert.equal(run('attentionItems().length'), 0);
  assert.equal(run('$("reviewAgentsPanel").hidden'), false);
  assert.match(run('$("reviewAgents").innerHTML'), /&lt;Titre&gt; &amp; travail/);
  run('delete detail.claudeSession; delete detail.title; renderDetail(); renderAttention()');
  assert.ok(run('$("detail").innerHTML').includes(explanation));
  assert.doesNotMatch(run('$("attentionList").innerHTML'), /fichier\.md/);
});

test("décisions : toutes les sessions attendues restent visibles en lignes repliables", () => {
  const client = dashboardClient(), run = (code: string) => vm.runInContext(code, client);
  run('overview={sessions:[{sessionId:"old",status:"idle"},...Array.from({length:7},(_,i)=>({sessionId:String(i),status:i===0?"busy":"waiting",awaitsUser:true,active:true,pendingAsk:"Question "+i,recap:"Résumé <test>",project:{key:"p",name:"P"}}))]}; jobs=withFacts(Array.from({length:7},(_,i)=>({id:String(i),state:"done"}))); renderAttention()');
  assert.equal(run('attentionItems().length'), 7);
  assert.equal((run('$("attentionList").innerHTML').match(/data-attention-id=/g) || []).length, 7);
  assert.match(run('$("attentionList").innerHTML'), /Résumé &lt;test&gt;/);
  run('$("attentionList").listeners.toggle({target:{dataset:{decisionKey:"live:0"},open:true}}); renderAttention()');
  assert.match(run('decisionHtml(attentionItems()[0])'), /data-decision-key="live:0" open/);
  run('$("attentionList").listeners.toggle({target:{dataset:{decisionKey:"live:0"},open:false}}); renderAttention()');
  assert.doesNotMatch(run('decisionHtml(attentionItems()[0])'), /data-decision-key="live:0" open/);
});

test("sessions : question de fin de tour en action requise, résumé affiché, tâche en suspens rangée avec les closes", () => {
  const c = dashboardClient(), run = (code: string) => vm.runInContext(code, c);
  run(`const p = {key:"p", name:"P", root:"/p"};
    const now = Date.now();
    overview = {sessions:[
      {sessionId:"ask",name:"Dev",status:"idle",awaitsUser:true,active:true,pendingAsk:"On attaque la piste 4 ?",recap:"Version publiée.",lastActivityAt:new Date(now-60000).toISOString(),project:p},
      {sessionId:"done",name:"Drivers",status:"idle",recap:"Pilotes corrigés.",project:p},
      {sessionId:"busy",name:"Busy",status:"busy",project:p}
    ]};
    jobs = withFacts([{id:"old",state:"quota",spec:"s",project:p,createdAt:new Date(now-3*86400000).toISOString(),updatedAt:new Date(now-2*86400000).toISOString(),runs:[]}]);
    renderAttention(); invalidate("nav");`);
  assert.equal(run('attentionItems().map((i) => i.id).join()'), "ask");
  assert.match(run('$("attentionList").innerHTML'), /On attaque la piste 4/);
  const list = run('$("list").innerHTML');
  for (const text of ["À toi", "On attaque la piste 4 ?", "Pilotes corrigés.", "En suspens"]) assert.ok(list.includes(text), text);
  assert.doesNotMatch(list, /ancienne/);
  assert.equal(run('visibleJobs().length'), 0);
});

test("indicateur : repos, mascottes empilées limitées à quatre, +N et accès aux agents", () => {
  const client = dashboardClient(), run = (code: string) => vm.runInContext(code, client);
  run('jobs=[]; meta={maxParallel:8}; invalidate("jobs")');
  assert.equal(run('$("activityIndicator").hidden'), true, "au repos, la pastille disparaît");
  assert.doesNotMatch(run('$("activityIndicator").className'), /is-active/);
  run('jobs=withFacts(Array.from({length:7},(_,i)=>({id:String(i),state:i===6?"merged":i===5?"queued":"running",project:{key:String(i),mascot:i+1}}))); invalidate("jobs")');
  const html = run('$("activityIndicator").innerHTML');
  assert.equal((html.match(/class="mascot"/g) || []).length, 4); assert.match(html, />\+2</); assert.match(html, /6 \/ 8 agents/);
  assert.match(run('$("activityIndicator").className'), /is-active/);
  assert.equal(run('$("activityIndicator").hidden'), false);
  run('selectTab("legende"); $("activityIndicator").listeners.click()');
  assert.equal(run('currentTab'), "direct");
});

test("chronos : secondes, heures et mise à jour sur place sans progression fictive", () => {
  const client = dashboardClient(), run = (code: string) => vm.runInContext(code, client);
  for (const [ms, expected] of [[0,"00:00"], [9000,"00:09"], [65000,"01:05"], [3599000,"59:59"], [3600000,"1:00:00"], [3661000,"1:01:01"]]) assert.equal(run(`fmtClock(${ms})`), expected);
  run('jobs=[{id:"clock",state:"running",title:"Chrono",facts:{group:"live",label:"En cours",active:true,startedAt:new Date(Date.now()-65000).toISOString(),tokens:120}}]; renderAgents(); const clockNode={dataset:{clock:"clock"},textContent:""}; $("agents").querySelectorAll=(selector)=>selector==="[data-clock]"?[clockNode]:[]; invalidate("clock")');
  assert.equal(run('clockNode.textContent'), "01:05");
  run('jobs[0].facts.startedAt=new Date(Date.now()-66000).toISOString(); invalidate("clock")');
  assert.equal(run('clockNode.textContent'), "01:06");
  assert.match(run('$("activeAgents").innerHTML'), /120 tokens/);
  assert.doesNotMatch(run('$("activeAgents").innerHTML'), /role="progressbar"/);
  assert.doesNotMatch(run('agentCardHtml(jobs[0])'), /aria-valuenow/);
  assert.doesNotMatch(run('agentCardHtml({...jobs[0],state:"queued"})'), /class="agent-progress"/);
  run('const clockContainer={}; setHtml(clockContainer,`<span data-clock="c">00:01</span>`); clockContainer.innerHTML="conservé"; setHtml(clockContainer,`<span data-clock="c">00:02</span>`)');
  assert.equal(run('clockContainer.innerHTML'), "conservé");
});

test("revue Claude : attente discrète après deux heures seulement si la session est inactive", () => {
  const c = dashboardClient(), run = (code: string) => vm.runInContext(code, c);
  run(`const reviewJob=withFacts({id:"review",state:"done",title:"Revue",updatedAt:new Date(Date.now()-2*3600000).toISOString(),claudeSession:{id:"claude",name:'Dev <Claude>'}}); overview={sessions:[]};`);
  assert.equal(run('reviewWaitMessage(reviewJob)'), "");
  run('reviewJob.updatedAt=new Date(Date.now()-2*3600000-1).toISOString(); withFacts(reviewJob)');
  assert.match(run('reviewWaitMessage(reviewJob)'), /En attente — la session Claude « Dev <Claude> » est inactive/);
  for (const status of ["busy","waiting"]) {
    run(`overview.sessions=[{sessionId:"claude",name:"Dev",status:"${status}",active:true}]`);
    assert.equal(run('reviewWaitMessage(reviewJob)'), "");
  }
  run('overview.sessions=[{sessionId:"claude",name:"Dev <Claude>",status:"idle",lastActivityAt:new Date().toISOString()}]; jobs=[reviewJob]; renderAgents(); detail=reviewJob; renderDetail()');
  const reviewMarkup = run('$("reviewAgents").innerHTML');
  assert.match(reviewMarkup, /Dev &lt;Claude&gt;.*est inactive/); assert.doesNotMatch(reviewMarkup, /Dev <Claude>/);
  // Le détail suit le fait serveur active, même si le statut brut reste idle.
  run('overview.sessions[0].active=true; renderDetail()');
  assert.match(run('$("detail").innerHTML'), /Claude vérifie/);
  assert.doesNotMatch(run('$("detail").innerHTML'), /est inactive/);
  run('overview.sessions[0].active=false; renderDetail()');
  assert.match(run('$("detail").innerHTML'), /Vérification par Claude en attente/);
  run('reviewJob.state="merged"; withFacts(reviewJob)');
  assert.equal(run('reviewWaitMessage(reviewJob)'), "");
});

test("notifications : une revue ne sollicite pas l'utilisateur, pendingAsk le sollicite", () => {
  const c = dashboardClient(), run = (code: string) => vm.runInContext(code, c), sent: string[] = [];
  c.Notification = class { static permission = "granted"; constructor(title: string) { sent.push(title); } };
  run('alertsEnabled=true; observedJobs=null; const j=withFacts({id:"j",state:"running"}); checkJobAlerts([j]); j.state="done"; withFacts(j); checkJobAlerts([j])');
  assert.deepEqual(sent, []);
  run('observedSessions=null; checkSessionAlerts([{sessionId:"s",name:"Dev",status:"busy"}]); checkSessionAlerts([{sessionId:"s",name:"Dev",status:"idle",awaitsUser:true,pendingAsk:"On continue ?"}])');
  assert.deepEqual(sent, ["À toi de répondre · Dev · On continue ?"]);
});

test("direct : les faits serveur priment sur les statuts et les anciens extraits", () => {
  const c=dashboardClient(), run=(code: string)=>vm.runInContext(code,c);
  run(`overview={sessions:[
    {sessionId:"resolved",status:"waiting",pendingAsk:"Ancienne question",awaitsUser:false},
    {sessionId:"ask",status:"busy",awaitsUser:true,pendingAsk:"Question <complète>",recap:"Résumé & tests",lastActivityAt:new Date().toISOString()}
  ]}; renderAttention(); renderStats();`);
  assert.equal(run('attentionItems().map(item=>item.id).join()'),"ask");
  assert.match(run('$("attentionList").innerHTML'),/Question &lt;complète&gt;/);
  assert.doesNotMatch(run('$("attentionList").innerHTML'),/Ancienne question/);
  run(`const correction=withFacts({id:"fix",state:"running",title:"Corriger la reprise",model:"gpt-6-luna",requestedModel:"gpt-6.1-sol",effort:"high",runs:[{kind:"fix",startedAt:new Date().toISOString()}]});
    jobs=[correction,{id:"review",state:"failed",title:"Relecture",facts:{group:"review",label:"Relecture serveur",active:false,needsReview:false}}]; renderAgents();`);
  assert.match(run('agentCardHtml(correction)'),/badge s-fixing[^]*Correction/);
  assert.match(run('agentCardHtml(correction)'),/GPT-6 Luna/);
  assert.doesNotMatch(run('agentCardHtml(correction)'),/GPT-6.1 Sol/);
  assert.equal(run('$("agentsCount").textContent'),1);
  assert.equal(run('$("reviewAgentsCount").textContent'),1);
  assert.match(run('$("reviewAgents").innerHTML'),/Relecture serveur/);
  assert.doesNotMatch(run('$("reviewAgents").innerHTML'),/decision-light|s-failed|review-card/);
  run(`overview.sessions=[{sessionId:"owner",status:"idle",active:true}]; const reviewing=withFacts({id:"owned",state:"done",updatedAt:new Date(Date.now()-3*3600000).toISOString(),claudeSession:{id:"owner"}});`);
  assert.equal(run('reviewWaitMessage(reviewing)'),"");
});

test("onglets : compteurs accessibles et navigation clavier conservés", () => {
  const c=dashboardClient(), run=(code: string)=>vm.runInContext(code,c);
  run('jobs=withFacts([{id:"a",state:"running"},{id:"b",state:"done"}]); invalidate("jobs")');
  assert.match(run('$("liveTab").innerHTML'),/class="tab-count" aria-hidden="true">1</);
  assert.equal(run('$("liveTab").attributes["aria-label"]'),"En direct · 1 agent au travail");
  assert.equal(run('$("historyTab").attributes["aria-label"]'),"Historique · 1 tâche");
  run('$("dashboardTabs").listeners.keydown({key:"End",preventDefault(){}})');
  assert.equal(run('currentTab'),"legende");
  assert.equal(run('$("legendTab").attributes["tabindex"]'),"0");
  run('$("dashboardTabs").listeners.keydown({key:"Home",preventDefault(){}})');
  assert.equal(run('currentTab'),"direct");
});

test("mouvement : sans GSAP ou en mouvement réduit, les compteurs sont exacts immédiatement", () => {
  const source = fs.readFileSync(new URL("../src/dashboard/scripts/07-motion.js", import.meta.url), "utf8");
  for (const reduced of [false, true]) {
    const tab = {dataset:{}, textContent:"12"};
    const quota = {dataset:{motionCount:"claude-5h", motionValue:"31.7", motionFormat:"percent"}, textContent:"31,7 %"};
    const missing = {dataset:{motionCount:"missing", motionValue:""}, textContent:"—"};
    const root = {id:"counters", hidden:false, querySelectorAll:(selector: string) => selector.includes("tab-count") ? [tab, quota, missing] : []};
    let registered = 0;
    const context = vm.createContext({root, matchMedia:() => ({matches:reduced}),
      ...(reduced ? {Flip:{}, gsap:{
        registerPlugin:() => { registered++; },
        matchMedia:() => ({add:(queries: any, callback: any) => {
          assert.equal(queries.full, "(prefers-reduced-motion: no-preference)");
          callback({conditions:{full:false, reduced:true}, add:() => assert.fail("Aucun tween en mode réduit")});
        }}),
      }} : {}),
    });
    vm.runInContext(source, context);
    vm.runInContext("motionAfterHtml(root)", context);
    assert.equal(tab.textContent, "12");
    assert.equal(quota.textContent, "31,7 %");
    assert.equal(missing.textContent, "—");
    tab.textContent = "3"; quota.textContent = "100 %"; quota.dataset.motionValue = "100";
    vm.runInContext("motionAfterHtml(root)", context);
    assert.equal(tab.textContent, "3");
    assert.equal(quota.textContent, "100 %");
    assert.equal(root.hidden, false);
    assert.equal(registered, reduced ? 1 : 0);
  }
});
