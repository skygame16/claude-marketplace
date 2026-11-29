import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { jobFacts } from "../src/job-store.ts";

function client() {
  const elements = new Map<string, any>();
  const get = (id: string) => {
    if (!elements.has(id)) elements.set(id, {innerHTML:"", listeners:{}, querySelectorAll:() => [],
      addEventListener(name: string, callback: any) { this.listeners[name] = callback; }});
    return elements.get(id);
  };
  const context = vm.createContext({
    location:{hostname:"localhost",hash:""}, navigator:{onLine:true},
    localStorage:{getItem:() => null}, document:{getElementById:get},
    readToken:() => "", registerView:() => {}, clockRenderKey:(html: string) => html,
    elapsedClockText:() => "", robotSvg:() => "", navigationModal:() => {},
    navigate:() => {}, toast:() => {}, tick:async () => {},
  });
  for (const file of ["00-core", "07-motion", "70-projects", "85-history", "87-core-models", "65-images", "90-detail"]) {
    vm.runInContext(fs.readFileSync(new URL(`../src/dashboard/scripts/${file}.js`, import.meta.url), "utf8"), context);
  }
  vm.runInContext('let currentTab="historique", selected=null, detailOpen=false;', context);
  return {context, get, run:(code: string) => vm.runInContext(code, context)};
}

const now = new Date().toISOString();
function job(id: string, state = "merged", project = "p", incomplete = false) {
  const value = {id,state,title:`Tâche ${id}`,project:{key:project,name:project},
    createdAt:now,updatedAt:now,claudeSession:{id:"s",name:"Session <principale>"},
    usage:{input_tokens:100,cached_input_tokens:80,output_tokens:20},usageIncomplete:incomplete,runs:[]};
  return {...value,facts:jobFacts(value as any)};
}

test("détail : miniatures de la session triées de la plus récente à la plus ancienne", () => {
  const {run} = client();
  const html = run(`imageThreads=[
    {thread:"session", images:[{name:"ancienne.png",mtime:100},{name:"récente.png",mtime:200}]},
    {thread:"other", images:[{name:"autre.png",mtime:300}]},
    {thread:"empty", images:[]}
  ]; detailImagesHtml({sessionId:"session"})`);
  assert.match(html, /^<section class="detail-images"><h3>Images<\/h3><div class="image-grid">/);
  assert.match(html, /class="image-thumb"[^>]+data-image-name="récente.png" tabindex="0"/);
  assert.match(html, /class="image-thumb"[^>]+data-image-name="ancienne.png" tabindex="-1"/);
  assert.ok(html.indexOf("récente.png") < html.indexOf("ancienne.png"));
  assert.doesNotMatch(html, /autre\.png/);
  assert.equal(run('detailImagesHtml({sessionId:"missing"})'), "");
  assert.equal(run('detailImagesHtml({sessionId:"empty"})'), "");
});

test("historique : projet et groupe serveur se combinent, totaux et valeurs absentes restent exacts", () => {
  const c = client();
  c.context.fixture = [job("fusion"),job("review","done"),job("other","done","q"),job("active","running"),job("unknown","failed","p",true)];
  c.run("jobs=fixture; renderHistory()");
  const html = c.get("recentAgents").innerHTML;
  assert.equal((html.match(/data-agent-id=/g) || []).length,4);
  assert.match(html,/360 tokens mesurés · total incomplet/);
  assert.match(html,/Session &lt;principale&gt;/);
  assert.match(html,/Vérif. Claude/);
  assert.doesNotMatch(html,/data-agent-id="active"/);
  c.run('historyFilter="p"; historyStateFilter="review"; renderHistory()');
  assert.equal((c.get("recentAgents").innerHTML.match(/data-agent-id=/g) || []).length,1);
  assert.match(c.get("recentAgents").innerHTML,/data-agent-id="review"/);
  assert.match(c.get("recentAgents").innerHTML,/120 tokens/);
  assert.match(c.get("historyFilters").innerHTML,/data-history-state="review" aria-pressed="true"/);
  c.run('historyStateFilter="closed"; renderHistory()');
  assert.match(c.get("recentAgents").innerHTML,/Aucune tâche pour ces filtres/);
  assert.equal(c.run('historyTokenTotal([{}])'),"Tokens non mesurés");
  assert.equal(c.run('historyTokenTotal([{facts:{tokens:0}}])'),"0 tokens");
  assert.equal(c.run('historyDay("invalid").label'),"Date inconnue");
});

test("détail : Qui agit respecte awaitsUser, active et fixing sans déduire une demande du statut", () => {
  const c = client();
  c.context.fixture = job("review","done");
  c.run('overview={sessions:[{sessionId:"s",status:"waiting",active:true,awaitsUser:false}]}; detail=fixture; renderDetail()');
  assert.match(c.get("detail").innerHTML,/Claude vérifie/);
  assert.doesNotMatch(c.get("detail").innerHTML,/decision-light/);
  c.run('overview.sessions[0].active=false; renderDetail()');
  assert.match(c.get("detail").innerHTML,/Vérification par Claude en attente/);
  c.run('overview.sessions[0].awaitsUser=true; overview.sessions[0].pendingAsk="Option <A> ?"; renderDetail()');
  assert.match(c.get("detail").innerHTML,/decision-light/);
  assert.match(c.get("detail").innerHTML,/Option &lt;A&gt; \?/);
  c.run('overview.sessions[0].awaitsUser=false; detail.facts={group:"live",active:true,fixing:true,label:"Correction serveur"}; renderDetail()');
  assert.match(c.get("detail").innerHTML,/Codex corrige/);
  assert.match(c.get("detail").innerHTML,/Correction serveur/);
  assert.match(c.get("detail").innerHTML,/id="cancelDetail"/);
  assert.doesNotMatch(c.get("detail").innerHTML,/decision-light/);
});

test("détail : métriques, résumé échappé, fichiers conservés après fusion et journal replié", () => {
  const c = client();
  c.context.fixture = {...job("merged"),fixCount:2,model:"gpt-6.1-sol",effort:"high",tier:"heavy",
    result:{summary:"Corrige <script>\nDeuxième ligne",files_changed:["src/<file>.ts"],commands_run:[{command:"npm test",exit_code:0}]}};
  c.run("detail=fixture; meta.maxFix=3; renderDetail()");
  const html = c.get("detail").innerHTML;
  assert.match(html,/<dt>Tokens entrée<\/dt><dd>100<\/dd>/);
  assert.match(html,/<dt>Dont cache<\/dt><dd>80<\/dd>/);
  assert.match(html,/<dt>Tokens sortie<\/dt><dd>20<\/dd>/);
  assert.match(html,/<dt>Corrections<\/dt><dd>2 \/ 3<\/dd>/);
  assert.match(html,/Corrige &lt;script&gt;/);
  assert.match(html,/src\/&lt;file&gt;\.ts/);
  assert.doesNotMatch(html,/id="cancelDetail"/);
  assert.match(html,/<details id="technicalLog"><summary/);
  assert.ok(html.indexOf("Résumé de Codex") < html.indexOf("Fichiers modifiés"));
  assert.ok(html.indexOf("npm test") > html.indexOf('<details id="technicalLog">'));
  c.run("detail.usageIncomplete=true; renderDetail()");
  assert.match(c.get("detail").innerHTML,/<dt>Dont cache<\/dt><dd>Non mesurés<\/dd>/);
  c.run('detail.closeReason="Livrée par la PR #80"; detail.prUrl="https://github.com/o/r/pull/80?a=1&b=<x>"; renderDetail()');
  assert.match(c.get("detail").innerHTML,/Clôture : Livrée par la PR #80 · <a href="https:\/\/github\.com\/o\/r\/pull\/80\?a=1&amp;b=&lt;x&gt;" target="_blank" rel="noopener noreferrer">Voir la PR<\/a>/);
  c.run('detail.prUrl="javascript:alert(1)"; renderDetail()');
  assert.doesNotMatch(c.get("detail").innerHTML,/Voir la PR/);
});

test("détail : annulation unique en cours, erreur visible et nouvelle tentative possible", async () => {
  const c = client();
  c.context.fixture = job("active","running");
  let rejectRequest: (error: Error) => void = () => {};
  let calls = 0;
  const messages: string[] = [];
  c.context.toast = (message: string) => messages.push(message);
  c.context.api = (url: string, options: any) => {
    calls++;
    assert.equal(url,"/api/jobs/active/cancel");
    assert.equal(options.method,"POST");
    return new Promise((_,reject) => { rejectRequest=reject; });
  };
  c.run('detail=fixture; selected="active"; renderDetail()');
  const click = c.get("detail").listeners.click;
  const event = {target:{closest:(selector: string) => selector === "#cancelDetail"}};
  const pending = click(event);
  assert.match(c.get("detail").innerHTML,/id="cancelDetail" disabled/);
  await click(event);
  assert.equal(calls,1);
  rejectRequest(Error("Connexion perdue"));
  await pending;
  assert.match(messages[0],/Connexion perdue/);
  assert.doesNotMatch(c.get("detail").innerHTML,/id="cancelDetail" disabled/);
});

test("détail : Marquer fusionné apparaît uniquement dans les états clôturables", () => {
  const c = client();
  for (const state of ["done", "failed", "timeout", "quota", "cancelled", "running", "merged"]) {
    c.context.fixture = job("task", state);
    c.run("detail=fixture; renderDetail()");
    const button = /id="mergeDetail"[^>]*>.*Marquer fusionné/;
    const html = c.get("detail").innerHTML;
    if (state === "running" || state === "merged") assert.doesNotMatch(html, button, state);
    else assert.match(html, button, state);
  }
});

test("détail : clôture unique avec raison et PR, puis rafraîchissement", async () => {
  const c = client();
  c.context.fixture = job("task", "done");
  const requests: {url: string; method?: string; body?: string}[] = [];
  const prompts: string[] = [];
  const prUrl = "https://github.com/o/r/pull/80";
  c.context.prompt = (message: string, value: string) => {
    prompts.push(message);
    if (prompts.length === 1) {
      assert.equal(value, "Marquée fusionnée depuis le tableau de bord");
      return "Livrée par la PR #80";
    }
    return prUrl;
  };
  let finishRequest: () => void = () => {};
  c.context.api = (url: string, options?: {method: string; body: string}) => {
    requests.push({url, method: options?.method, body: options?.body});
    if (!options) return Promise.resolve(job("task", "merged"));
    return new Promise<void>((resolve) => { finishRequest = resolve; });
  };
  let ticks = 0;
  c.context.tick = async () => { ticks++; };
  c.run('detail=fixture; selected="task"; detailOpen=true; renderDetail()');
  const click = c.get("detail").listeners.click;
  const event = {target:{closest:(selector: string) => selector === "#mergeDetail"}};
  const pending = click(event);
  assert.match(c.get("detail").innerHTML,/id="mergeDetail" disabled/);
  await click(event);
  assert.equal(prompts.length, 2);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "/api/jobs/task/close");
  assert.equal(requests[0].method, "POST");
  assert.deepEqual(JSON.parse(requests[0].body!), {reason:"Livrée par la PR #80", prUrl});
  finishRequest();
  await pending;
  assert.equal(ticks, 1);
  assert.equal(requests[1].url, "/api/jobs/task");
  assert.doesNotMatch(c.get("detail").innerHTML,/id="mergeDetail"/);
});

test("détail : annuler l'une des invitations de clôture n'envoie rien", async () => {
  const c = client();
  c.context.fixture = job("task", "done");
  let requests = 0;
  c.context.api = () => { requests++; };
  c.run("detail=fixture; renderDetail()");
  const click = c.get("detail").listeners.click;
  const event = {target:{closest:(selector: string) => selector === "#mergeDetail"}};
  for (const answers of [[null], ["Livrée", null]]) {
    let promptCalls = 0;
    c.context.prompt = () => answers[promptCalls++];
    await click(event);
    assert.equal(promptCalls, answers.length);
  }
  assert.equal(requests, 0);
  assert.doesNotMatch(c.get("detail").innerHTML,/id="mergeDetail" disabled/);
});
