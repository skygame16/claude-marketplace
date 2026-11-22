import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

// Exercise the navigation interface with a DOM/history model, independently of renderers.
async function client(hash = "#t=secret", mobile = true) {
  const events: Record<string, (event?: any) => void> = {};
  let context: vm.Context;
  class Element {
    id: string;
    dataset: Record<string, string>;
    tagName = "BUTTON";
    parentElement: Element | null = null;
    children: Element[] = [];
    isConnected = true;
    inert = false;
    attributes: Record<string, string> = {};
    classList = {toggle() {}};
    constructor(id: string, dataset = {}) { this.id = id; this.dataset = dataset; }
    append(element: Element) { element.parentElement = this; this.children.push(element); return element; }
    closest(): Element | undefined { return this.id ? this : this.parentElement?.closest(); }
    querySelectorAll(): Element[] { return this.children.flatMap((el) => [el, ...el.querySelectorAll()]); }
    setAttribute(key: string, value: string) { this.attributes[key] = value; }
    removeAttribute(key: string) { delete this.attributes[key]; }
    getClientRects() { return [1]; }
    focus() { context.document.activeElement = this; }
  }
  const body = new Element("body"), header = body.append(new Element("header"));
  const live = body.append(new Element("livePanel")), main = body.append(new Element("main"));
  const list = main.append(new Element("list")), extra = main.append(new Element("futurePanel"));
  const detail = main.append(new Element("detail"));
  const first = detail.append(new Element("backDetail")), last = detail.append(new Element("last"));
  const tabs = body.append(new Element("tabs"));
  const definitions = ["direct", "historique", "consommation", "quotas", "legende"].map((key) => ({key, id:key+"Tab"}));
  for (const tab of definitions) tabs.append(new Element(tab.id));
  const elements = () => [body, ...body.querySelectorAll()];
  const entries = [hash];
  let index = 0;
  const location = {hash, reload:() => { context.reloaded = true; }};
  const history = {
    pushState(_state: any, _title: string, value: string) { entries.splice(++index); entries.push(value); location.hash = value; },
    replaceState(_state: any, _title: string, value: string) { entries[index] = value; location.hash = value; },
    back() { if (index) { location.hash = entries[--index]; events.popstate(); events.hashchange(); } },
    forward() { if (index < entries.length - 1) { location.hash = entries[++index]; events.popstate(); events.hashchange(); } },
  };
  context = vm.createContext({
    location, history, URLSearchParams, TABS:definitions, localMode:true, token:"secret",
    localStorage:{getItem:() => "secret", setItem() {}},
    document:{body, activeElement:header, querySelectorAll:() => elements()},
    $:(id: string) => elements().find((el) => el.id === id),
    mobile:() => mobile, refocus:(el: Element) => el?.focus(),
    addEventListener:(name: string, callback: any) => { events[name] = callback; },
    projectDisclosure:new Map(), projectFilter:null, taskFilter:null, inactiveExpanded:false, detail:null,
    projectGroups:() => [{key:"p / &", active:true}],
    renders:[], loads:[],
    renderTabs:() => {}, renderList:() => { context.renders.push("list"); },
    renderHistory:() => { context.renders.push("history"); }, renderConsumption:() => { context.renders.push("consumption"); },
    renderDetail:() => { context.renders.push("detail"); }, loadDetail:() => { context.loads.push(vm.runInContext("navState().job", context)); },
  });
  vm.runInContext(fs.readFileSync(new URL("../src/dashboard/scripts/05-navigation.js", import.meta.url), "utf8"), context);
  await Promise.resolve();
  const run = (code: string) => vm.runInContext(code, context);
  return {context, run, events, history, location, body, header, live, list, extra, detail, first, last,
    origin:(data = {}, parent = list) => parent.append(new Element("", data)), Element};
}

test("navigation : chaque origine retrouve le focus sans modifier les Projets", async () => {
  const c = await client();
  for (const data of [{agentId:"history"}, {agentId:"agent"}, {attentionId:"action"}, {id:"tile"}, {id:"project-card"}]) {
    const origin = c.origin(data);
    c.context.origin = origin;
    c.run('projectFilter="other"; taskFilter="active"; navigate({project:"p / &"}); renders.length=0');
    c.run('navigate({job:"job / &", from:origin})');
    assert.equal(c.run("navState().from"), origin);
    assert.equal(c.context.document.activeElement, c.first);
    assert.equal(c.run("projectFilter"), "other");
    assert.equal(c.run("taskFilter"), "active");
    assert.equal(c.run('projectDisclosure.get("p / &")'), true);
    assert.equal(c.run('renders.includes("list")'), false);
    c.run("back()");
    assert.equal(c.context.document.activeElement, origin);
    assert.equal(c.run("navState().job"), null);
  }
});

test("navigation : focus retrouvé après remplacement de l'élément d'origine", async () => {
  const c = await client();
  const origin = c.origin({agentId:"same"}, c.live);
  c.context.origin = origin;
  c.run('navigate({job:"j", from:origin})');
  origin.isConnected = false;
  c.live.children.splice(c.live.children.indexOf(origin), 1);
  const replacement = c.origin({agentId:"same"}, c.live);
  c.run("back()");
  assert.equal(c.context.document.activeElement, replacement);
});

test("navigation : Échap ferme le détail puis le projet, sur les deux dispositions", async () => {
  for (const mobile of [true, false]) {
    const c = await client("#t=secret", mobile), origin = c.origin({projectKey:"p / &"});
    c.context.origin = origin;
    c.run('navigate({project:"p / &", from:origin}); navigate({job:"j", from:origin})');
    let prevented = 0;
    c.events.keydown({key:"Escape", preventDefault() { prevented++; }});
    assert.equal(c.run("navState().job"), null);
    assert.equal(c.run("navState().project"), "p / &");
    c.events.keydown({key:"Escape", preventDefault() { prevented++; }});
    assert.equal(c.run("navState().project"), null);
    assert.equal(c.context.document.activeElement, origin);
    assert.equal(prevented, 2);
  }
});

test("navigation : inert générique, état antérieur préservé et piège du focus", async () => {
  const c = await client();
  c.extra.inert = true;
  c.run('navigate({job:"j"})');
  assert.equal(c.header.inert, true);
  assert.equal(c.list.inert, true);
  assert.equal(c.extra.inert, true);
  assert.equal(c.detail.inert, false);
  assert.equal(c.detail.parentElement!.inert, false);
  assert.equal(c.detail.attributes["aria-modal"], "true");
  const tab = (shiftKey: boolean) => c.events.keydown({key:"Tab", shiftKey, preventDefault() {}});
  c.first.focus(); tab(true); assert.equal(c.context.document.activeElement, c.last);
  tab(false); assert.equal(c.context.document.activeElement, c.first);
  c.header.focus(); tab(false); assert.equal(c.context.document.activeElement, c.first);
  c.run("back()");
  assert.equal(c.header.inert, false);
  assert.equal(c.list.inert, false);
  assert.equal(c.extra.inert, true);
  assert.equal(c.detail.attributes["aria-modal"], undefined);
});

test("navigation : lien profond, jeton et paramètres conservés, retour/avance navigateur", async () => {
  const c = await client("#t=secret&tab=projets&project=p+%2F+%26&job=job+%2F+%26&extra=yes");
  assert.equal(c.run("navState().tab"), "direct");
  assert.equal(c.run("navState().project"), "p / &");
  assert.equal(c.run("navState().job"), "job / &");
  assert.equal(c.context.loads[0], "job / &");
  c.run('navigate({job:null}); navigate({job:"second"})');
  c.history.back();
  assert.equal(c.run("navState().job"), null);
  c.history.forward();
  assert.equal(c.run("navState().job"), "second");
  const params = new URLSearchParams(c.location.hash.slice(1));
  assert.equal(params.get("t"), "secret");
  assert.equal(params.get("extra"), "yes");
  assert.equal(params.get("project"), "p / &");
});

test("navigation : changer d'onglet ferme le détail et le nouveau jeton recharge la page", async () => {
  const c = await client();
  c.run('navigate({job:"j"}); navigate({tab:"historique"})');
  assert.equal(c.run("navState().job"), null);
  assert.equal(c.run("navState().tab"), "historique");
  assert.equal(new URLSearchParams(c.location.hash.slice(1)).has("job"), false);
  c.location.hash = "#t=new-secret&tab=quotas";
  c.events.hashchange();
  assert.equal(c.context.reloaded, true);
});
