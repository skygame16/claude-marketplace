import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { dashboardClient } from "./dashboard-helpers.ts";

test("images : navigation, groupes, titres échappés et détail lié à la session", () => {
  const client = dashboardClient("localhost", {hash:"#t=secret&tab=images"});
  const run = (code: string) => vm.runInContext(code, client);
  assert.equal(run('$("imagesPanel").hidden'), false);
  assert.equal(run('$("imagesTab").attributes["aria-selected"]'), "true");
  assert.equal(run('TABS[TABS.findIndex(tab => tab.key === "consommation") + 1].key'), "images");
  run('imageThreads=[{thread:"thread",images:[{name:"one.png",mtime:100,size:3}],job:{jobId:"j",title:"<Title>",claudeSession:{name:"<Claude>"},project:{name:"<Project>"}}},{thread:"other",images:[{name:"two.png",mtime:200,size:4}],job:null}]; renderImages()');
  const html = run('$("imageLibrary").innerHTML');
  assert.match(html, /<details class="image-group"/); assert.match(html, /&lt;Title&gt; · &lt;Claude&gt; · &lt;Project&gt;/);
  assert.match(html, /Conversation Codex hors codex-orch/); assert.match(html, /1 images/);
  assert.doesNotMatch(html, /<Title>|src="\/api\/images/);
  assert.match(run('detailImagesHtml({sessionId:"thread"})'), /<h3>Images<\/h3>.*one.png/);
  assert.equal(run('detailImagesHtml({sessionId:"missing"})'), "");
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
  const requested: any[] = [], revoked: string[] = [];
  let created = 0;
  client.URL = {createObjectURL:() => "blob:" + ++created, revokeObjectURL:(url: string) => revoked.push(url)};
  client.fetch = async (url: string, options: any) => {requested.push({url,options}); return {ok:true,blob:async()=>({})};};
  run(`const thumbImage={removeAttribute(){delete this.src}};
    const thumb={isConnected:true,dataset:{imageThread:"thread",imageName:"one.png"},closed:true,
      closest(selector){return selector.startsWith("details") && this.closed ? {} : null},querySelector(){return thumbImage},focus(){this.focused=true}};
    const thumbRoot={querySelectorAll(){return [thumb]}};
    imageThreads=[{thread:"thread",images:[{name:"one.png",mtime:100},{name:"two.png",mtime:200}],job:{jobId:"job"}}];
    $("imageViewer").showModal=function(){this.open=true};
    $("imageViewer").close=function(){this.open=false;this.listeners.close()};
    $("viewerImage").removeAttribute=function(){delete this.src};`);
  run('bindImageThumbnails(thumbRoot)'); assert.equal(requested.length, 0);
  await run('thumb.closed=false; loadThumbnail(thumb)');
  assert.equal(requested[0].url, "/api/images/thread/one.png");
  assert.equal(requested[0].options.headers["x-codex-orch-token"], "local-token");
  assert.equal(run('thumbImage.src'), "blob:1");
  run('thumb.closed=true; releaseImageBlobs()'); assert.deepEqual(revoked, ["blob:1"]);
  run('thumb.closed=false; openImage(thumb)'); await new Promise((resolve) => setImmediate(resolve));
  assert.equal(run('$("imageViewer").open'), true); assert.equal(run('$("viewerImage").src'), "blob:2");
  assert.equal(run('$("imagePrevious").disabled'), true); assert.equal(run('$("imageJob").hidden'), false);
  run('$("imageNext").listeners.click()'); await new Promise((resolve) => setImmediate(resolve));
  assert.equal(run('$("viewerImage").src'), "blob:3"); assert.equal(run('$("imageNext").disabled'), true);
  run('$("imageClose").listeners.click()'); assert.equal(run('thumb.focused'), true);
  assert.deepEqual(revoked, ["blob:1", "blob:2", "blob:3"]);
});
