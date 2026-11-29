import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { dashboardClient } from "./dashboard-helpers.ts";

test("images : navigation, grille unique, métadonnées échappées et détail lié à la session", () => {
  const client = dashboardClient("localhost", {hash:"#t=secret&tab=images"});
  const run = (code: string) => vm.runInContext(code, client);
  assert.equal(run('$("imagesPanel").hidden'), false);
  assert.equal(run('$("imagesTab").attributes["aria-selected"]'), "true");
  assert.equal(run('TABS[TABS.findIndex(tab => tab.key === "consommation") + 1].key'), "images");
  run(`imageThreads=[
    {thread:"thread",images:[{name:"one<script>.png",mtime:100,size:3,width:400,height:300}],
      job:{jobId:"j",title:"Titre<script>",claudeSession:{name:"Claude"},project:{key:"p",name:"Projet<script>"}}},
    {thread:"other",images:[{name:"two.png",mtime:200,size:4}],job:null}
  ]; renderImages()`);
  const html = run('$("imageLibrary").innerHTML');
  assert.equal(html.match(/class="image-grid"/g)?.length, 1);
  assert.match(html, /one&lt;script&gt;\.png/);
  assert.match(html, /Projet&lt;script&gt;/);
  assert.match(html, /width="400" height="300"/);
  assert.doesNotMatch(html, /<details|<script>|src="\/api\/images/);
  run('imageState.group="thread"; renderImages()');
  const grouped = run('$("imageLibrary").innerHTML');
  assert.match(grouped, /<h3>Titre&lt;script&gt; · Claude · Projet&lt;script&gt; <span>· 1 image<\/span>/);
  assert.match(grouped, /Conversation Codex hors codex-orch/);
  assert.doesNotMatch(grouped, /<script>/);
  assert.match(run('detailImagesHtml({sessionId:"thread"})'), /<h3>Images<\/h3>.*one&lt;script&gt;\.png/);
  assert.equal(run('detailImagesHtml({sessionId:"missing"})'), "");
});

function imageClient() {
  const client = dashboardClient("localhost", {hash:"#t=local-token&tab=images"});
  const run = (code: string) => vm.runInContext(code, client);
  run(`const hour = 3600000, now = Date.now();
    imageThreads = [
      {thread:"first-thread", job:{title:"Été",spec:"Refonte",claudeSession:{name:"Découverte"},project:{key:"a",name:"Création"}}, images:[
        {name:"été.png", size:40, mtime:now-hour, width:105, height:100},
        {name:"cover.JPG", size:50, mtime:now-hour, width:200, height:100},
        {name:"draft.png", size:25, mtime:now-10*24*hour}]},
      {thread:"second-thread", job:{spec:"Révision",project:{key:"b",name:"Studio"}}, images:[
        {name:"portrait.bin", format:"webp", size:50, mtime:now-2*24*hour, width:90, height:100},
        {name:"square.jpeg", size:15, mtime:now-2*24*hour, width:95, height:100}]},
      {thread:"standalone", job:null, images:[{name:"old.webp", size:5, mtime:now-40*24*hour}]}
    ];`);
  return {client, run};
}

function mockViewer(run: (code: string) => any) {
  run(`$("imageViewer").showModal=function(){this.open=true};
    $("imageViewer").close=function(){this.open=false;this.listeners.close()};
    const stage = $("viewerStage");
    stage.clientWidth=400; stage.clientHeight=300;
    stage.classList.toggle=()=>{};
    stage.getBoundingClientRect=()=>({left:0,top:0,width:400,height:300});
    stage.setPointerCapture=()=>{};
    const viewerImage=$("viewerImage");
    viewerImage.style={};
    viewerImage.naturalWidth=1000; viewerImage.naturalHeight=750;
    viewerImage.removeAttribute=function(){delete this.src};
    const viewerKey = (key) => $("imageViewer").listeners.keydown({key, preventDefault(){}, stopPropagation(){}});`);
}

const flushBlobs = () => new Promise((resolve) => setImmediate(resolve));

test("images : recherche, filtres, tris et regroupements", () => {
  const {run} = imageClient();
  const names = (options = {}) => JSON.parse(run(`JSON.stringify(filterImages(imageItems(), ${JSON.stringify(options)}).map(({name}) => name))`));
  const all = ["cover.JPG", "été.png", "portrait.bin", "square.jpeg", "draft.png", "old.webp"];
  assert.deepEqual(names(), all);
  for (const query of ["ETE", "refonte", "decouverte", "CREATION", "first-thread"]) {
    assert.deepEqual(names({query}), ["cover.JPG", "été.png", "draft.png"]);
  }
  assert.deepEqual(names({query:"COVER.jpg"}), ["cover.JPG"]);
  assert.deepEqual(names({project:"b"}), ["portrait.bin", "square.jpeg"]);
  assert.deepEqual(names({project:""}), ["old.webp"]);
  assert.deepEqual(names({thread:"first-thread", format:"png"}), ["été.png", "draft.png"]);
  assert.deepEqual(names({format:"jpeg"}), ["cover.JPG", "square.jpeg"]);
  assert.deepEqual(names({format:"webp"}), ["portrait.bin", "old.webp"]);
  assert.deepEqual(names({period:"today"}), all.slice(0, 2));
  assert.deepEqual(names({period:"7d"}), all.slice(0, 4));
  assert.deepEqual(names({period:"30d"}), all.slice(0, 5));
  assert.deepEqual(names({orientation:"portrait"}), ["portrait.bin"]);
  assert.deepEqual(names({orientation:"landscape"}), ["cover.JPG"]);
  assert.deepEqual(names({orientation:"square"}), ["été.png", "square.jpeg"]);
  assert.deepEqual(names({sort:"old"}), ["old.webp", "draft.png", "portrait.bin", "square.jpeg", "cover.JPG", "été.png"]);
  assert.deepEqual(names({sort:"size"}), ["cover.JPG", "portrait.bin", "été.png", "draft.png", "square.jpeg", "old.webp"]);

  const grouped = (group: string) => JSON.parse(run(`JSON.stringify(imageGroups(filterImages(imageItems(), {sort:"old"}), {group:${JSON.stringify(group)}}).map(({items}) => items.map(({name}) => name)))`));
  assert.deepEqual(grouped(""), [names({sort:"old"})]);
  assert.deepEqual(grouped("day"), [["old.webp"], ["draft.png"], ["portrait.bin", "square.jpeg"], ["cover.JPG", "été.png"]]);
  const byConversation = [["old.webp"], ["draft.png", "cover.JPG", "été.png"], ["portrait.bin", "square.jpeg"]];
  assert.deepEqual(grouped("project"), byConversation);
  assert.deepEqual(grouped("thread"), byConversation);
});

test("images : état URL, hashchange et réinitialisation sans perdre la densité", () => {
  const {client, run} = imageClient();
  const writes: string[] = [];
  client.history = {replaceState: (_state: unknown, _title: string, hash: string) => {
    writes.push(hash);
    client.location.hash = hash;
  }};
  run(`location.hash += "&project=nav&job=job";
    Object.assign(imageState, {query:"Été",project:"",thread:"standalone",format:"webp",period:"30d",orientation:"portrait",sort:"size",group:"day"});
    writeImageState(); Object.assign(imageState, imageDefaults); readImageState()`);
  const params = () => Object.fromEntries(new URLSearchParams(client.location.hash.slice(1)));
  const navigation = {t:"local-token", tab:"images", project:"nav", job:"job"};
  assert.deepEqual(params(), {...navigation, iq:"Été", ip:"", ic:"standalone", if:"webp", id:"30d", io:"portrait", is:"size", ig:"day"});
  assert.deepEqual(JSON.parse(run("JSON.stringify(imageState)")), {
    query:"Été", project:"", thread:"standalone", format:"webp", period:"30d", orientation:"portrait", sort:"size", group:"day",
  });
  run(`$("imageDensity").listeners.click({target:{closest:()=>({dataset:{imageDensity:"large"}})}});
    resetImageFilters()`);
  assert.deepEqual(params(), navigation);
  assert.equal(writes.length, 2);
  assert.equal(run('JSON.stringify(imageState) === JSON.stringify(imageDefaults)'), true);
  assert.equal(run('$("imageReset").disabled'), true);
  assert.equal(run('imageDensity'), "large");
  assert.equal(run('localStorage.getItem("codex-orch-image-density")'), "large");
  run('location.hash="#t=local-token&tab=images&iq=studio&ip=unknown&ic=unknown&if=gif&id=never&io=wide&is=random&ig=year"; events.hashchange()');
  assert.equal(run('JSON.stringify(imageState) === JSON.stringify({...imageDefaults, query:"studio"})'), true);
  assert.equal(run('$("imageSearch").value'), "studio");
  assert.equal(run('$("imageCount").textContent'), "2 images sur 6");
  assert.equal(run('$("imageFiltersToggle").textContent'), "Filtres");
  run('Object.assign(imageState, {project:"", sort:"old"}); syncImageReset()');
  assert.equal(run('$("imageFiltersToggle").textContent'), "Filtres · 2");
  run(`const toggle=$("imageFiltersToggle");
    toggle.getAttribute=function(name){return this.attributes[name]};
    toggle.listeners.click({currentTarget:toggle})`);
  assert.equal(run('toggle.attributes["aria-expanded"]'), "true");
  run('resetImageFilters(); toggle.listeners.click({currentTarget:toggle})');
  assert.equal(run('toggle.textContent'), "Filtres");
  assert.equal(run('toggle.attributes["aria-expanded"]'), "false");
});

test("images : squelettes, compteurs et états vides", () => {
  const {run} = imageClient();
  run('const original = imageThreads; imageThreads=null; renderImages()');
  assert.equal(run('$("imageLibrary").attributes["aria-busy"]'), "true");
  assert.equal(run('$("imageLibrary").innerHTML').match(/image-placeholder/g)?.length, 8);
  run('imageThreads=[]; renderImages()');
  assert.equal(run('$("imageLibrary").attributes["aria-busy"]'), "false");
  assert.match(run('$("imageLibrary").innerHTML'), /Aucune image générée.*~\/\.codex\/generated_images/);
  run('imageThreads=original; imageState.query="studio"; renderImages()');
  assert.equal(run('$("imageCount").textContent'), "2 images sur 6");
  run('imageState.query="aucun résultat"; renderImages()');
  assert.match(run('$("imageLibrary").innerHTML'), /Aucune image ne correspond à ces filtres.*Réinitialiser les filtres/);
  run('imageThreads=original.slice(2); resetImageFilters()');
  assert.equal(run('$("imageCount").textContent'), "1 image sur 1");
});

test("images : un filtre révoque la miniature retirée et la visionneuse suit le rendu", async () => {
  const {client, run} = imageClient();
  mockViewer(run);
  const revoked: string[] = [];
  client.URL = {createObjectURL: () => "blob:thumb", revokeObjectURL: (url: string) => revoked.push(url)};
  client.fetch = async () => ({ok:true, blob:async () => ({})});
  run(`const library = $("imageLibrary");
    const thumbImg = {removeAttribute(){delete this.src}};
    const oldThumb = {isConnected:true, dataset:{imageThread:"first-thread",imageName:"cover.JPG"},
      closest:()=>null, querySelector:()=>thumbImg, classList:{remove(){}}};
    renderImages();
    Object.defineProperty(library, "innerHTML", {set(){oldThumb.isConnected=false}});`);
  await run("loadThumbnail(oldThumb)");
  run('renderImages()');
  assert.deepEqual(revoked, []);
  run('imageState.period="30d"; imageState.sort="size"; imageState.group="thread"; imageState.format="webp"; renderImages()');
  assert.deepEqual(revoked, ["blob:thumb"]);
  assert.equal(run('thumbImg.src'), undefined);
  run(`imageState.format=""; renderImages();
    library.listeners.click({target:{closest:(selector)=>selector === ".image-thumb" ? oldThumb : null}})`);
  assert.equal(run('viewerIndex'), 0);
  assert.equal(run('viewerItems.map(({name})=>name).join(",")'), "cover.JPG,été.png,draft.png,portrait.bin,square.jpeg");
});

test("images : le point de tabulation suit les déplacements dans la grille", () => {
  const {run} = imageClient();
  run(`const library = $("imageLibrary");
    let focused, prevented = false;
    const grid = {querySelectorAll:()=>buttons};
    const buttons = [0, 0, 100, 100, 200].map((offsetTop, index) => ({
      offsetTop, tabIndex:-1, parentElement:grid, closest(selector){return selector === ".image-thumb" ? this : null}, focus(){focused=index}
    }));
    library.querySelector = () => buttons.find((button)=>button.tabIndex === 0);
    library.querySelectorAll = () => buttons;
    renderImages();
    const press = (index, key) => {
      prevented = false;
      library.listeners.keydown({target:buttons[index], key, preventDefault(){prevented=true}});
    };`);
  assert.equal(run('buttons.map(({tabIndex})=>tabIndex).join(",")'), "0,-1,-1,-1,-1");
  assert.equal(run('press(0,"ArrowRight"); press(1,"ArrowDown"); focused'), 3);
  assert.equal(run('press(3,"ArrowDown"); focused'), 4);
  assert.equal(run('press(4,"Home"); focused'), 0);
  assert.equal(run('press(0,"End"); focused'), 4);
  assert.equal(run('buttons.map(({tabIndex})=>tabIndex).join(",")'), "-1,-1,-1,-1,0");
  assert.equal(run('press(4,"Enter"); prevented'), false);
});

test("images : rafraîchissement limité aux vues ouvertes et à trente secondes", async () => {
  const client = dashboardClient(), run = (code: string) => vm.runInContext(code, client);
  let requests = 0;
  client.fetch = async () => {requests++; return {ok:true,json:async()=>[]};};
  await run('refreshImages()'); assert.equal(requests, 0);
  run('currentTab="images"'); await run('refreshImages()'); assert.equal(requests, 1);
  await run('refreshImages()'); assert.equal(requests, 1);
  run('imagesAt=0; currentTab="direct"; detailOpen=true'); await run('refreshImages()'); assert.equal(requests, 2);
  run('imagesAt=0; detailOpen=false'); await run('refreshImages()'); assert.equal(requests, 2);
});

test("images : chargement authentifié différé, visionneuse et révocation des blobs", async () => {
  const client = dashboardClient(), run = (code: string) => vm.runInContext(code, client);
  mockViewer(run);
  const requested: any[] = [], revoked: string[] = [];
  let created = 0;
  client.URL = {createObjectURL:() => "blob:" + ++created, revokeObjectURL:(url: string) => revoked.push(url)};
  client.fetch = async (url: string, options: any) => {requested.push({url,options}); return {ok:true,blob:async()=>({})};};
  run(`const thumbImage={removeAttribute(){delete this.src}};
    const thumbClasses=new Set();
    const thumb={isConnected:true,dataset:{imageThread:"thread",imageName:"one.png"},hidden:true,
      closest(selector){return selector === "[hidden]" && this.hidden ? {} : null},querySelector(){return thumbImage},focus(){this.focused=true},
      classList:{add:(name)=>thumbClasses.add(name),remove:(name)=>thumbClasses.delete(name),contains:(name)=>thumbClasses.has(name)}};
    const thumbRoot={querySelectorAll(){return [thumb]}};
    imageThreads=[{thread:"thread",images:[{name:"one.png",mtime:200},{name:"two.png",mtime:100}],job:{jobId:"job"}}];`);
  run('bindImageThumbnails(thumbRoot)'); assert.equal(requested.length, 0);
  await run('thumb.hidden=false; loadThumbnail(thumb)');
  assert.equal(requested[0].url, "/api/images/thread/one.png");
  assert.equal(requested[0].options.headers["x-codex-orch-token"], "local-token");
  assert.equal(run('thumbImage.src'), "blob:1");
  assert.equal(run('thumbImage.onload(); thumbClasses.has("is-loaded")'), true);
  run('thumb.hidden=true; releaseImageBlobs()'); assert.deepEqual(revoked, ["blob:1"]);
  run('thumb.hidden=false; openImage(thumb)'); await flushBlobs();
  assert.equal(run('$("imageViewer").open'), true); assert.equal(run('$("viewerImage").src'), "blob:2");
  assert.equal(run('$("imagePrevious").disabled'), true); assert.equal(run('$("imageJob").hidden'), false);
  run('$("imageNext").listeners.click()'); await flushBlobs();
  assert.equal(run('$("viewerImage").src'), "blob:3"); assert.equal(run('$("imageNext").disabled'), true);
  run('$("imageClose").listeners.click()'); assert.equal(run('thumb.focused'), true);
  assert.deepEqual(revoked, ["blob:1", "blob:2", "blob:3"]);
  client.fetch = async () => { throw new Error("échec"); };
  await run('loadThumbnail(thumb)');
  assert.equal(run('thumbClasses.has("is-unavailable")'), true);
});

test("visionneuse : navigation filtrée, zoom borné et informations échappées", async () => {
  const {client, run} = imageClient();
  mockViewer(run);
  client.fetch = async () => ({ok:true,blob:async () => ({})});
  client.URL = {createObjectURL: () => "blob:image", revokeObjectURL: () => {}};
  run(`imageThreads[0].job.title="Titre <script>";
    imageState.project="a"; imageState.sort="old"; imageState.group="project"; renderImages();
    const thumb={dataset:{imageThread:"first-thread",imageName:"cover.JPG"},closest:()=>null};
    openImage(thumb, true)`);
  await flushBlobs();
  assert.equal(run('$("viewerPosition").textContent'), "2 / 3");
  assert.equal(run('$("viewerImage").alt'), "cover.JPG");
  assert.match(run('$("viewerMetadata").innerHTML'), /<dd>Titre &lt;script&gt;<\/dd>/);
  run('$("viewerImage").onload(); viewerKey("-")');
  assert.equal(run('viewerZoom.scale'), 1);
  run('for (let i=0;i<20;i++) viewerKey("+"); viewerKey("ArrowRight")');
  assert.equal(run('viewerZoom.scale'), 8);
  assert.equal(run('viewerZoom.x'), -48);
  assert.equal(run('viewerIndex'), 1);
  run('viewerKey("0")');
  assert.equal(run('viewerZoom.scale'), 1);
  run('viewerKey("+"); $("imageNext").listeners.click()');
  assert.equal(run('viewerZoom.scale'), 1);
  assert.equal(run('$("viewerCaption").textContent'), "été.png");
  assert.equal(run('$("imageNext").disabled'), true);
  run('viewerKey("Home")');
  assert.equal(run('$("viewerCaption").textContent'), "draft.png");
  assert.equal(run('$("imagePrevious").disabled'), true);
});

test("visionneuse : détail du job, bande différée et trois blobs plein écran au plus", async () => {
  const {client, run} = imageClient();
  mockViewer(run);
  let created = 0, peak = 0;
  const live = new Set<string>(), full = new Set<string>();
  client.URL = {
    createObjectURL: ({strip}: {strip: boolean}) => {
      const url = "blob:" + ++created;
      live.add(url);
      if (!strip) { full.add(url); peak = Math.max(peak, full.size); }
      return url;
    },
    revokeObjectURL: (url: string) => { assert.ok(live.delete(url)); full.delete(url); },
  };
  client.fetch = async (_url: string) => {
    const strip = run("stripRequest");
    return {ok:true,blob:async () => ({strip})};
  };
  run(`let stripRequest=false, observer;
    globalThis.IntersectionObserver=class {
      constructor(callback, options) { Object.assign(this, {callback, root:options.root, observed:new Set()}); observer=this }
      observe(button){this.observed.add(button)}
      unobserve(button){this.observed.delete(button)}
      disconnect(){this.observed.clear()}
    };
    const strip=$("viewerStrip");
    let stripButtons=[];
    Object.defineProperty(strip,"innerHTML",{set(html){
      for (const button of stripButtons) button.isConnected=false;
      stripButtons=[...html.matchAll(/data-image-thread="([^"]+)" data-image-name="([^"]+)"/g)].map(([,imageThread,imageName])=>{
        const preview={removeAttribute(){delete this.src}};
        return {isConnected:true,attributes:{},dataset:{imageThread,imageName},querySelector:()=>preview,closest:()=>null,
          setAttribute(name,value){this.attributes[name]=value}, removeAttribute(name){delete this.attributes[name]},
          scrollIntoView(options){this.scrollOptions=options},
          classList:{add(){},remove(){}}};
      });
    }});
    strip.querySelectorAll=()=>stripButtons;
    imageThreads[0].images.push({name:"last.png",mtime:0,size:10});
    const source={isConnected:true,dataset:{imageThread:"first-thread",imageName:"draft.png"},closest:()=>null};
    openImage(source, false)`);
  await flushBlobs();
  assert.equal(run('viewerItems.map(item => item.name).join(",")'), "cover.JPG,été.png,draft.png,last.png");
  assert.equal(full.size, 3);
  assert.equal(created, 3);
  assert.equal(run('observer.root === strip && observer.observed.size === 4'), true);
  assert.equal(run('stripButtons[2].attributes["aria-current"]'), "true");
  run('stripRequest=true; observer.callback([{target:stripButtons[2],isIntersecting:true}],observer)');
  await flushBlobs();
  assert.equal(live.size, 4);
  run('stripRequest=false; viewerKey("Home")');
  await flushBlobs();
  assert.equal(full.size, 2);
  assert.equal(run('stripButtons[0].scrollOptions.inline'), "nearest");
  assert.equal(run('stripButtons[2].attributes["aria-current"]'), undefined);
  run('viewerKey("ArrowRight")');
  await flushBlobs();
  assert.equal(full.size, 3);
  assert.equal(peak, 3);
  // A preload that resolves after closing must never create an object URL.
  let finishRequest: (() => void) | undefined;
  client.fetch = () => new Promise((resolve) => { finishRequest = () => resolve({ok:true,blob:async()=>({strip:false})}); });
  run('viewerKey("End"); $("imageClose").listeners.click()');
  assert.ok(finishRequest);
  finishRequest();
  await flushBlobs();
  assert.equal(live.size, 0);
  assert.equal(run('observer.observed.size'), 0);
  assert.equal(run('viewerZoom.scale'), 1);
});
