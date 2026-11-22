import { assembleDashboard } from "../src/dashboard/assemble.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { jobFacts } from "../src/job-store.ts";

// Native CDP keeps this layout check dependency-free and entirely local.
const browser = [process.env.CHROME_BIN, "C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "/usr/bin/chromium", "/usr/bin/google-chrome"].find((file) => file && fs.existsSync(file));

test("dashboard navigateur : tuiles, onglets, identités, focus, thèmes et détail de 375 à 1440 px", { skip: !browser, timeout: 45000 }, async (t) => {
  const now = Date.now(), project = { key:"p", name:"Projet principal", root:"E:\\Claude\\Dev\\SwitChill" };
  const jobs = Array.from({length:7}, (_, i) => ({id:"task-" + i, state:i ? "done" : "quota", project, repoName:project.name, spec:"Une tâche avec un titre", model:"gpt-6.1-sol", effort:"high", createdAt:new Date(now).toISOString(), updatedAt:new Date(now).toISOString(), resetAt:now + 3600000, usageIncomplete:true, error:"raw English technical error", progressNotes:["Étape enregistrée"], partial:{commit:"9720ad4", files:15, insertions:330, deletions:107}, runs:[]})).map((job) => ({...job, facts:jobFacts(job as any)}));
  const limits = { planType:"Pro", observedAt:new Date(now - 120000).toISOString(), primary:{usedPercent:31, resetsAt:(now+4*86400000)/1000}, secondary:{usedPercent:92, resetsAt:(now+3600000)/1000} };
  Object.assign(jobs[0], {usage:{input_tokens:1000000,cached_input_tokens:999000,output_tokens:1000}});
  const sessions = [{sessionId:"s", name:"Session principale", model:"claude-opus-5-5", status:"waiting", awaitsUser:true, active:true, waitingFor:"input needed", project, jobCount:3, lastActivityAt:new Date(now-60000).toISOString(), lastAssistantText:"Un extrait de réponse", pendingAsk:"Quelle option choisir pour la suite ? <Question complète>", recap:"Le tour est terminé et les tests sont passés."}, {sessionId:"quiet", name:"Session calme", status:"idle", project:{key:"quiet",name:"Projet calme",root:"E:\\Dev\\Calme"}, lastActivityAt:new Date(now-3600000).toISOString()}, {sessionId:"old", name:"Session ancienne", status:"idle", project:{key:"old",name:"Ancien projet",root:"E:\\Dev\\Old"}, lastActivityAt:new Date(now-8*86400000).toISOString()}];
  const html = assembleDashboard();
  let cancelRequests = 0;
  const server = http.createServer((request, response) => {
    if (/^\/assets\/(?:mark|mascot-(?:[1-8]|idle))\.png$/.test(request.url || "")) {
      response.setHeader("content-type", "image/png");
      response.end(fs.readFileSync(new URL("../src/dashboard-assets/" + request.url!.split("/").at(-1), import.meta.url)));
      return;
    }
    response.setHeader("content-type", request.url === "/" ? "text/html" : "application/json");
    if (request.method === "POST" && request.url === "/api/jobs/task-0/cancel") {
      cancelRequests++;
      jobs[0].state = "cancelled";
      jobs[0].facts = jobFacts(jobs[0] as any);
      response.end(JSON.stringify({ok:true}));
      return;
    }
    const history = {"5h":[[now-1200000,10],[now-600000,20],[now,31]],"7d":[[now-1200000,80],[now-600000,86],[now,92]]};
    const forecast = {"5h":now+3600000,"7d":now+1800000};
    const overview = {claude:limits,codex:limits,codexRefreshAvailable:true,sessions,history:{claude:history,chatgpt:history},forecast:{claude:forecast,chatgpt:forecast}, claudeUsageStatus:{status:"ok",message:"Relevé direct à jour"}};
    response.end(request.url === "/" ? html : JSON.stringify(request.url?.split("?")[0] === "/api/jobs" ? {jobs,maxParallel:4} : request.url === "/api/overview" ? overview : jobs.find((job) => request.url === "/api/jobs/"+job.id) || {}));
  });
  await new Promise<void>((resolve) => server.listen(0,"127.0.0.1",resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const profile = fs.mkdtempSync(path.join(process.cwd(), "dashboard-browser-"));
  const child = spawn(browser!, ["--headless=new", "--no-sandbox", "--disable-gpu", "--disable-background-networking", "--disable-extensions", "--no-first-run", "--remote-debugging-port=0", "--user-data-dir="+profile, "about:blank"], {windowsHide:true,stdio:["ignore","ignore","pipe"]});
  let socket: WebSocket | undefined;
  t.after(async () => {
    socket?.close(); child.kill();
    if (child.exitCode === null) await Promise.race([once(child,"exit"),new Promise((resolve) => setTimeout(resolve,2000))]);
    fs.rmSync(profile,{recursive:true,force:true,maxRetries:20,retryDelay:100});
  });
  const endpoint = await new Promise<string>((resolve,reject) => {
    let output="";
    child.stderr!.on("data",(data) => { output+=data; const match=output.match(/DevTools listening on (ws:\/\/\S+)/); if(match) resolve(match[1]); });
    child.once("error",reject); child.once("exit",() => reject(Error("Browser exited before CDP connected")));
  });
  socket = new WebSocket(endpoint);
  await once(socket,"open");
  let sequence=0;
  const pending=new Map<number,{resolve(value:any):void;reject(error:Error):void}>();
  socket.addEventListener("message",(event) => {
    const message=JSON.parse(String(event.data)), callback=pending.get(message.id);
    if(!callback) return;
    pending.delete(message.id);
    if(message.error) callback.reject(Error(message.error.message)); else callback.resolve(message.result);
  });
  const command=(method:string,params:object={},sessionId?:string):Promise<any> => new Promise((resolve,reject) => {
    const id=++sequence; pending.set(id,{resolve,reject}); socket!.send(JSON.stringify({id,method,params,sessionId}));
  });
  const target=await command("Target.createTarget",{url:"about:blank"});
  const {sessionId}=await command("Target.attachToTarget",{targetId:target.targetId,flatten:true});
  const evaluate=async (expression:string) => {
    const result=await command("Runtime.evaluate",{expression,returnByValue:true,awaitPromise:true},sessionId);
    if(result.exceptionDetails) throw Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  const waitFor = async (expression: string) => {
    const deadline = Date.now() + 5000;
    while (!(await evaluate(expression))) {
      assert.ok(Date.now() < deadline, "Condition navigateur non satisfaite : " + expression);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  const captureProject = async (name: string, width: number, theme: string) => {
    if (!process.env.PROJECTS_SCREENSHOT_DIR || ![375,1440].includes(width)) return;
    const dir = path.resolve(process.env.PROJECTS_SCREENSHOT_DIR);
    assert.ok(dir.startsWith(process.cwd() + path.sep));
    fs.mkdirSync(dir, {recursive:true});
    await evaluate('document.activeElement.blur(); window.scrollTo(0,0); new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    const clip=await evaluate('(() => {const r=document.querySelector("#list").getBoundingClientRect(); return {x:r.x+scrollX,y:r.y+scrollY,width:r.width,height:r.height,scale:1};})()');
    const capture=await command("Page.captureScreenshot",{format:"png",captureBeyondViewport:true,clip},sessionId);
    fs.writeFileSync(path.join(dir, name+"-"+width+"-"+theme+".png"),Buffer.from(capture.data,"base64"));
  };
  await command("Emulation.setDeviceMetricsOverride",{width:375,height:812,deviceScaleFactor:1,mobile:true},sessionId);
  await command("Page.navigate",{url:`http://127.0.0.1:${(server.address() as {port:number}).port}/`},sessionId);
  for(let i=0;i<100;i++) {
    if(await evaluate('document.querySelector("[data-id=task-0]") !== null')) break;
    await new Promise((resolve) => setTimeout(resolve,25));
  }
  assert.equal(await evaluate('document.querySelectorAll(".project[data-project-key][open]").length'),0);
  assert.equal(await evaluate('getComputedStyle(document.querySelector("#list")).gridTemplateColumns.split(" ").length'),1);
  assert.equal(await evaluate('document.querySelector("#inactiveSummary").textContent'),"Projets inactifs (1)");
  assert.equal(await evaluate('document.querySelector("[data-project-key=quiet]").textContent.includes("Tâches ChatGPT")'),false);
  await evaluate('document.querySelector("[data-project-key=p] > summary").focus()');
  await command("Input.dispatchKeyEvent",{type:"keyDown",key:"Enter",code:"Enter",windowsVirtualKeyCode:13,text:"\r"},sessionId);
  await command("Input.dispatchKeyEvent",{type:"keyUp",key:"Enter",code:"Enter",windowsVirtualKeyCode:13},sessionId);
  assert.equal(await evaluate('document.querySelector("[data-project-key=p] > summary").getAttribute("aria-expanded")'),"true");
  for (const theme of ["light","dark"]) {
    await command("Emulation.setEmulatedMedia",{features:[{name:"prefers-color-scheme",value:theme},{name:"prefers-reduced-motion",value:"reduce"}]},sessionId);
    assert.equal(await evaluate("document.documentElement.scrollWidth"),375,theme);
    assert.equal(await evaluate('getComputedStyle(document.querySelector("header")).position'),"sticky");
    assert.equal(await evaluate('getComputedStyle(document.querySelector("[data-id=task-0]")).transitionDuration'),"0s");
    assert.ok(await evaluate(`(() => {
      const style=getComputedStyle(document.documentElement);
      const luminance=(name) => {
        const hex=style.getPropertyValue(name).trim().slice(1);
        const rgb=[0,2,4].map(offset => parseInt(hex.slice(offset,offset+2),16)/255).map(value => value<=.04045 ? value/12.92 : ((value+.055)/1.055)**2.4);
        return .2126*rgb[0]+.7152*rgb[1]+.0722*rgb[2];
      };
      const pairs=[["--text","--opaque"],["--muted","--opaque"],["--muted","--bg"],["--muted","--panel-2"],["--ok","--ok-soft"],["--warn","--warn-soft"],["--err","--err-soft"],["--run","--run-soft"],["--info","--info-soft"],["--accent","--accent-soft"],["--on-accent","--accent"]];
      return pairs.every(([text,bg]) => { const a=luminance(text),b=luminance(bg); return (Math.max(a,b)+.05)/(Math.min(a,b)+.05)>=4.5; });
    })()`),theme + " text contrast");
  }
  assert.equal(await evaluate('document.querySelectorAll("#attention .attention-row").length'),1);
  assert.equal(await evaluate('document.querySelectorAll("#attention .s-done").length'),0);
  assert.equal(await evaluate('document.querySelectorAll("#reviewAgents [data-agent-id]").length'),6);
  assert.ok(await evaluate('document.querySelector("#attention .attention-row").getBoundingClientRect().height') <= 64, "décision compacte, 2 lignes au plus");
  assert.ok(await evaluate('document.querySelector("#attentionStatus").textContent.includes("1 décision")'));
  await evaluate('document.querySelector("#attention .attention-row").focus()');
  await command("Input.dispatchKeyEvent",{type:"keyDown",key:"Enter",code:"Enter",windowsVirtualKeyCode:13,text:"\r"},sessionId);
  await command("Input.dispatchKeyEvent",{type:"keyUp",key:"Enter",code:"Enter",windowsVirtualKeyCode:13},sessionId);
  assert.equal(await evaluate('document.querySelector("#attention .attention-item").open'),true);
  assert.ok(await evaluate('document.querySelector("#attention .decision-body").textContent.includes("Le tour est terminé")'));
  // The native toggle event records disclosure asynchronously, before simulating polling.
  await evaluate('new Promise(resolve => { const panel=document.querySelector("#attention .attention-item"); if (expandedDecisions.has(panel.dataset.decisionKey)) resolve(); else panel.addEventListener("toggle",resolve,{once:true}); })');
  await evaluate('overview.sessions[0].recap="Résumé mis à jour"; renderAttention()');
  assert.equal(await evaluate('document.activeElement.dataset.attentionId'),"s");
  assert.equal(await evaluate('document.querySelector("#attention .attention-item").open'),true);
  assert.equal(await evaluate('getComputedStyle(document.querySelector("#attention .decision-light")).animationName'),"none");
  assert.equal(await evaluate('getComputedStyle(document.querySelector("#attention .decision-light")).boxShadow'),"none");
  await command("Emulation.setEmulatedMedia",{features:[{name:"prefers-reduced-motion",value:"no-preference"}]},sessionId);
  assert.equal(await evaluate('getComputedStyle(document.querySelector("#attention .decision-light")).animationName'),"none");
  await evaluate('document.querySelector("#attention .attention-row").click()');
  await command("Emulation.setEmulatedMedia",{features:[{name:"prefers-reduced-motion",value:"reduce"}]},sessionId);
  assert.equal(await evaluate('document.querySelectorAll("#livePanel .sparkline").length'),0);
  await evaluate('selectTab("quotas")');
  assert.equal(await evaluate('document.querySelector(".sparkline").getBoundingClientRect().height'),28);
  assert.ok(await evaluate('document.querySelector(".sparkline").getBoundingClientRect().width >= document.querySelector(".quota-window").getBoundingClientRect().width - 1'));
  assert.ok(await evaluate('Array.from(document.querySelectorAll("button, summary")).filter(el => el.getClientRects().length).every(el => el.getBoundingClientRect().height >= 44)'));
  await command("Emulation.setDeviceMetricsOverride",{width:720,height:812,deviceScaleFactor:1,mobile:false},sessionId);
  assert.equal(await evaluate('document.querySelectorAll(".quota-card")[0].getBoundingClientRect().top === document.querySelectorAll(".quota-card")[1].getBoundingClientRect().top'),true);
  await evaluate('selectTab("direct")');
  await command("Emulation.setDeviceMetricsOverride",{width:375,height:812,deviceScaleFactor:1,mobile:true},sessionId);
  assert.equal(await evaluate('document.querySelector("#attentionStats").textContent.includes("À toi : 1")'),true);
  assert.equal(await evaluate('document.querySelector("[data-project-key=old]").open'),false);
  assert.equal(await evaluate('document.querySelector("#list").textContent.includes("raw English")'),false);
  assert.equal(await evaluate('document.querySelector("#quotas").textContent.includes("Relevé direct à jour")'),false);
  await evaluate('document.querySelector("[data-id=task-0]").click()');
  await waitFor("detailOpen && detail?.id === selected && document.activeElement.id === 'backDetail'");
  assert.equal(await evaluate('document.querySelector("#detail").getAttribute("role")'),"dialog");
  assert.equal(await evaluate('document.querySelector("#technicalLog").open'),false);
  assert.equal(await evaluate('document.activeElement.id'),"backDetail");
  assert.equal(await evaluate('document.querySelector("#closeDetail").getClientRects().length'),0);
  assert.equal(await evaluate('document.querySelector("header").inert'),true);
  assert.equal(await evaluate('document.documentElement.scrollWidth'),375);
  await command("Input.dispatchKeyEvent",{type:"keyDown",key:"Escape",code:"Escape"},sessionId);
  assert.equal(await evaluate('document.activeElement.dataset.id'),"task-0");
  assert.equal(await evaluate('document.querySelector("header").inert'),false);
  await command("Input.dispatchKeyEvent",{type:"keyDown",key:"Escape",code:"Escape"},sessionId);
  assert.equal(await evaluate('document.querySelectorAll(".project[data-project-key][open]").length'),0);
  assert.equal(await evaluate('document.activeElement.parentElement.dataset.projectKey'),"p");
  await evaluate('document.querySelector("[data-project-key=p] > summary").click(); document.querySelector("[data-project-key=quiet] > summary").click()');
  assert.equal(await evaluate('document.querySelectorAll(".project[data-project-key][open]").length'),1);
  assert.equal(await evaluate('document.querySelector("[data-project-key=p] > summary").getAttribute("aria-expanded")'),"false");
  assert.equal(await evaluate('document.querySelector("[data-project-key=quiet]").open'),true);
  // Un rafraîchissement et un changement réel de contenu gardent le focus.
  await waitFor("!ticking");
  await evaluate('document.querySelector("[data-project-key=p] > summary").focus(); tick()');
  assert.equal(await evaluate('document.activeElement.parentElement.dataset.projectKey'),"p");
  await evaluate('jobs[1].title="Titre modifié"; renderList()');
  assert.equal(await evaluate('document.activeElement.parentElement.dataset.projectKey'),"p");
  await command("Emulation.setDeviceMetricsOverride",{width:800,height:812,deviceScaleFactor:1,mobile:false},sessionId);
  assert.equal(await evaluate('getComputedStyle(document.querySelector("#list")).gridTemplateColumns.split(" ").length'),2);
  await evaluate('document.querySelector("[data-project-key=p] > summary").click()');
  assert.equal(await evaluate('document.querySelector("[data-project-key=p]").getBoundingClientRect().width === document.querySelector("#list").getBoundingClientRect().width'),true);
  await evaluate('document.querySelector("[data-id=task-0]").focus(); jobs[1].title="Autre titre"; renderList()');
  assert.equal(await evaluate('document.activeElement.dataset.id'),"task-0");
  await evaluate('document.querySelector("[data-session-id=s]").focus(); jobs[1].title="Encore un titre"; renderList()');
  assert.equal(await evaluate('document.activeElement.dataset.sessionId'),"s");
  await evaluate('document.querySelector("[data-id=task-0]").click()');
  await waitFor("detailOpen && detail?.id === selected && document.activeElement.id === 'backDetail'");
  assert.equal(await evaluate('document.querySelector("#detail").getAttribute("role")'),"dialog");
  assert.equal(await evaluate('document.querySelector("#detail").getBoundingClientRect().width'),800);
  assert.equal(await evaluate('document.querySelector("#list").inert'),true);
  assert.equal(await evaluate('document.documentElement.scrollWidth'),800);
  await evaluate('document.querySelector("#technicalLog > summary").focus()');
  await command("Input.dispatchKeyEvent",{type:"keyDown",key:"Tab",code:"Tab"},sessionId);
  assert.equal(await evaluate('document.activeElement.id'),"backDetail");
  await command("Input.dispatchKeyEvent",{type:"keyDown",key:"Escape",code:"Escape"},sessionId);
  await evaluate('navigate({job:"task-1", from:document.activeElement})');
  await waitFor("detailOpen && detail?.id === selected && document.activeElement.id === 'backDetail'");
  assert.ok(await evaluate('document.querySelector("#detail").textContent.includes("Codex a terminé. Claude relit")'));
  await command("Emulation.setDeviceMetricsOverride",{width:1100,height:812,deviceScaleFactor:1,mobile:false},sessionId);
  await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
  assert.equal(await evaluate('document.querySelector("#detail").getAttribute("role")'),"region");
  assert.equal(await evaluate('document.querySelector("#backDetail").getClientRects().length'),0);
  assert.equal(await evaluate('document.querySelector("#closeDetail").getClientRects().length'),1);
  assert.equal(await evaluate('document.querySelector("#detail").hasAttribute("aria-modal")'),false);
  assert.equal(await evaluate('document.querySelector("#list").inert'),false);
  assert.ok(await evaluate('document.querySelector("#detail").getBoundingClientRect().left > document.querySelector("#list").getBoundingClientRect().right'));
  await command("Emulation.setDeviceMetricsOverride",{width:1099,height:812,deviceScaleFactor:1,mobile:false},sessionId);
  await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
  assert.equal(await evaluate('document.querySelector("#detail").getAttribute("role")'),"dialog");
  assert.equal(await evaluate('document.activeElement.id'),"backDetail");
  await evaluate('closeDetail()');
  await evaluate('document.querySelector("[data-project-key=p]").open=false; new Promise(resolve=>setTimeout(resolve,25))');
  await evaluate('renderList()');
  assert.equal(await evaluate('document.querySelector("[data-project-key=p]").open'),false);
  await command("Emulation.setDeviceMetricsOverride",{width:1024,height:812,deviceScaleFactor:1,mobile:false},sessionId);
  assert.equal(await evaluate('getComputedStyle(document.querySelector("header")).position'),"sticky");
  assert.ok(await evaluate('document.querySelector("header").getBoundingClientRect().height <= 160'));
  // Les vues partagent le détail, mais seuls les agents actifs occupent la vue En direct.
  jobs[0].state = "running";
  jobs[0].facts = jobFacts(jobs[0] as any);
  await evaluate('jobs[0].state="running"; jobs[0].facts={...jobs[0].facts,active:true}; renderAgents(); document.querySelector("#liveTab").focus()');
  assert.equal(await evaluate('document.querySelectorAll("#activeAgents [data-agent-id]").length'),1);
  await command("Emulation.setEmulatedMedia",{features:[{name:"prefers-reduced-motion",value:"no-preference"}]},sessionId);
  assert.equal(await evaluate('getComputedStyle(document.querySelector(".agent-card")).animationName'),"none");
  assert.equal(await evaluate('getComputedStyle(document.querySelector(".activity-dot")).animationName'),"none");
  assert.equal(await evaluate('getComputedStyle(document.querySelector(".decision-light")).animationName'),"none");
  assert.ok(await evaluate('Array.from(document.querySelectorAll("body *")).every(el=>getComputedStyle(el).animationName==="none" || el.classList.contains("decision-light") || el.matches(".quota-ring.high .ring-value"))'));
  await evaluate('jobs[0].lastEvent="Nouvelle activité"; renderAgents()');
  assert.equal(await evaluate('getComputedStyle(document.querySelector(".agent-card")).animationName'),"none");
  assert.equal(await evaluate('document.querySelector("#activeAgents .project-chip").textContent'),"Projet principal");
  // Le panneau masqué est rendu seulement à sa première sélection.
  assert.equal(await evaluate('document.querySelectorAll("#recentAgents [data-agent-id]").length'),0);
  await command("Input.dispatchKeyEvent",{type:"keyDown",key:"ArrowRight",code:"ArrowRight"},sessionId);
  assert.equal(await evaluate('document.activeElement.id'),"historyTab");
  assert.equal(await evaluate('document.querySelectorAll("#recentAgents [data-agent-id]").length'),6);
  assert.equal(await evaluate('document.querySelector("#historyTab").getAttribute("aria-selected")'),"true");
  assert.equal(await evaluate('document.querySelector("#livePanel").hidden && document.querySelector("#list").hidden'),true);
  await evaluate('document.querySelector("#historyFilters [data-history-filter=p]").focus(); jobs[1].title="Historique modifié"; renderHistory()');
  assert.equal(await evaluate('document.activeElement.dataset.historyFilter'),"p");
  await evaluate('document.querySelector("#recentAgents [data-agent-id]").focus(); jobs[1].title="Historique encore modifié"; renderHistory()');
  assert.equal(await evaluate('document.activeElement.dataset.agentId'),"task-1");
  // Les assets de la prochaine fusion sont absents ici : error doit montrer le robot teinté.
  await evaluate('document.querySelector("#recentAgents img").dispatchEvent(new Event("error"))');
  assert.equal(await evaluate('getComputedStyle(document.querySelector("#recentAgents .mascot .agent-robot")).visibility'),"visible");
  await evaluate('jobs[1].project={...jobs[1].project,name:"P"}; jobs[2].project={...jobs[2].project,name:"Projet au nom extrêmement long pour vérifier les ellipses"}; renderHistory()');
  await evaluate('document.querySelector("[data-history-filter=p]").click(); document.querySelector("[data-history-state=review]").click()');
  assert.equal(await evaluate('document.querySelectorAll("#recentAgents [data-agent-id]").length'),6);
  await evaluate('document.querySelector("[data-history-state=closed]").click()');
  assert.ok(await evaluate('document.querySelector("#recentAgents").textContent.includes("Aucune tâche pour ces filtres")'));
  assert.equal(await evaluate('document.querySelector("[data-history-filter=p]").getAttribute("aria-pressed")'),"true");
  await evaluate('document.querySelector("[data-history-state=review]").focus(); jobs[1].title="Mise à jour avec filtre"; renderHistory()');
  assert.equal(await evaluate('document.activeElement.dataset.historyState'),"review");
  await evaluate('document.querySelector("[data-history-state=review]").click(); document.querySelector("[data-history-filter]").click(); document.querySelector("[data-history-state]").click()');
  assert.equal(await evaluate('document.querySelectorAll(".history-day-tokens").length'),1);
  assert.ok(await evaluate('document.querySelector(".history-day-tokens").textContent.includes("Tokens non mesurés")'));
  for (const width of [375,768,800,1024,1440]) {
    await command("Emulation.setDeviceMetricsOverride",{width,height:900,deviceScaleFactor:1,mobile:width===375},sessionId);
    for (const theme of ["light","dark"]) {
      await command("Emulation.setEmulatedMedia",{features:[{name:"prefers-color-scheme",value:theme},{name:"prefers-reduced-motion",value:"reduce"}]},sessionId);
      const historyOverflow = await evaluate('({viewport:[innerWidth,document.documentElement.clientWidth,document.documentElement.scrollWidth],elements:Array.from(document.querySelectorAll("body *")).filter(el=>{const r=el.getBoundingClientRect();return r.width && r.right>document.documentElement.clientWidth}).slice(0,12).map(el=>({tag:el.tagName,class:el.className,right:el.getBoundingClientRect().right}))})');
      assert.equal(await evaluate('document.documentElement.scrollWidth === document.documentElement.clientWidth'),true,`${theme} ${width} historique ${JSON.stringify(historyOverflow)}`);
      assert.ok(await evaluate(`(() => {
        const style=getComputedStyle(document.documentElement);
        const sizes=["label","small","body","card","section","screen"].map(role=>parseFloat(style.getPropertyValue("--text-"+role)));
        return sizes.every((size,i)=>!i || size/sizes[i-1]>=1.25);
      })()`),`${theme} ${width} échelle typographique`);
      assert.ok(await evaluate('Array.from(document.querySelectorAll("#historyPanel button")).every(el=>el.getBoundingClientRect().height>=44)'));
      if (width >= 720) {
        assert.equal(await evaluate('new Set(Array.from(document.querySelectorAll(".agent-history-spec"),el=>el.getBoundingClientRect().x)).size'),1,"titres alignés");
        assert.equal(await evaluate('getComputedStyle(document.querySelector(".agent-history-row .project-chip-name")).textOverflow'),"ellipsis");
      }
      assert.ok(await evaluate(`(() => {
        const chip=document.querySelector("#historyPanel .project-chip"), originalHue=chip.style.getPropertyValue("--p-hue");
        const rgb=color=>color.match(/[\\d.]+/g).map(Number);
        const blend=(fg,bg)=>fg.slice(0,3).map((v,i)=>v*(fg[3]??1)+bg[i]*(1-(fg[3]??1)));
        const lum=c=>c.map(v=>v/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4).reduce((s,v,i)=>s+v*[.2126,.7152,.0722][i],0);
        const root=rgb(getComputedStyle(document.body).backgroundColor);
        for(let hue=0;hue<360;hue++) {
          chip.style.setProperty("--p-hue",hue);
          const style=getComputedStyle(chip), a=lum(rgb(style.color)), b=lum(blend(rgb(style.backgroundColor),root));
          if((Math.max(a,b)+.05)/(Math.min(a,b)+.05)<4.5) return false;
        }
        chip.style.setProperty("--p-hue",originalHue); return true;
      })()`),`${theme} contraste des 360 couleurs projet`);
      await evaluate('selectTab("direct")');
      assert.equal(await evaluate('document.documentElement.scrollWidth === document.documentElement.clientWidth'),true,`${theme} ${width} direct`);
      await captureProject("tiles", width, theme);
      assert.equal(await evaluate('getComputedStyle(document.querySelector(".attention-row > .mascot")).width'),"24px");
      assert.equal(await evaluate('getComputedStyle(document.querySelector(".project-identity > .mascot")).width'),"40px");
      assert.ok(await evaluate('document.querySelector("#attention .attention-row").getBoundingClientRect().height') <= 64);
      assert.equal(await evaluate('document.querySelector("#attention .attention-item").open'),false);
      await evaluate('expandProject("p"); projectView("p").filter="all"; projectView("p").mode="state"; renderList()');
      assert.equal(await evaluate('document.documentElement.scrollWidth === document.documentElement.clientWidth'),true,`${theme} ${width} projet par état`);
      assert.equal(await evaluate('document.querySelectorAll("[data-project-key=p] .session-status .decision-light").length'),1);
      assert.ok(await evaluate('Array.from(document.querySelectorAll("[data-project-key=p] .project-state-filters button")).every(el=>el.getBoundingClientRect().height>=44)'));
      await captureProject("states", width, theme);
      await evaluate(`document.querySelector('[data-project-state="p"][data-state-filter="review"]').click()`);
      assert.equal(await evaluate('document.querySelectorAll("[data-project-key=p] .project-event").length'),6);
      await evaluate(`document.querySelector('[data-project-mode="p"][data-mode="chronology"]').click()`);
      assert.ok(await evaluate('document.querySelector("[data-project-key=p] .project-activity").textContent.includes("Aujourd’hui")'));
      assert.equal(await evaluate('document.documentElement.scrollWidth === document.documentElement.clientWidth'),true,`${theme} ${width} projet chronologie`);
      await captureProject("chronology", width, theme);
      await evaluate('expandProject(null); renderList(); expandProject("p"); renderList()');
      assert.equal(await evaluate('document.querySelectorAll("[data-project-key=p] .project-event").length'),6);
      await evaluate('projectView("p").filter="all"; projectView("p").mode="state"; renderList(); expandProject(null); renderList()');
      assert.equal(await evaluate('document.querySelectorAll("#headerQuotas .quota-ring").length'),4);
      assert.equal(await evaluate('document.querySelector("#headerQuotas").scrollWidth <= document.querySelector("#headerQuotas").clientWidth'),true,theme+" "+width+" quotas sans défilement");
      assert.equal(await evaluate('new Set(Array.from(document.querySelectorAll("#headerQuotas .quota-ring"),el=>el.getBoundingClientRect().top)).size'),1);
      assert.ok(await evaluate(`Array.from(document.querySelectorAll("#headerQuotas .quota-ring")).every(el => {
        const button=el.getBoundingClientRect(), dial=el.querySelector(".ring-dial").getBoundingClientRect(), number=el.querySelector(".ring-number").getBoundingClientRect();
        return button.height>=44 && el.scrollWidth<=el.clientWidth && Math.abs((number.left+number.right)/2-(dial.left+dial.right)/2)<1.5 && Math.abs((number.top+number.bottom)/2-(dial.top+dial.bottom)/2)<1.5;
      })`),`${theme} ${width} pourcentage centré dans chaque cercle`);
      assert.equal(await evaluate('document.querySelector(".brand-wordmark").getBoundingClientRect().height'),20);
      assert.ok(await evaluate(`Array.from(document.querySelectorAll("header > *")).filter(el=>!el.hidden).every((el,i,all)=>all.slice(i+1).every(other=>{
        const a=el.getBoundingClientRect(), b=other.getBoundingClientRect();
        return a.right<=b.left || b.right<=a.left || a.bottom<=b.top || b.bottom<=a.top;
      }))`),`${theme} ${width} en-tête sans chevauchement`);
      assert.equal(await evaluate('document.querySelector(".brand-name").textContent'),"codex-orch");
      assert.equal(await evaluate('getComputedStyle(document.querySelector(".quota-ring.high .ring-value")).animationName'),"none");
      assert.ok(await evaluate('getComputedStyle(document.querySelector("#liveTab .tab-count")).display !== "none" && document.querySelector("#liveTab .tab-count").getBoundingClientRect().width > 0'));
      assert.equal(await evaluate('document.querySelector("#reviewAgents .agent-history-row").getBoundingClientRect().height'),44);
      assert.equal(await evaluate('getComputedStyle(document.querySelector(".agent-card .model-chip")).paddingTop'),"4px");
      assert.equal(await evaluate('getComputedStyle(document.querySelector("#reviewAgents .badge")).color === getComputedStyle(document.querySelector(".decision-age")).color'),true);
      if (width===1440) {
        assert.ok(await evaluate('document.querySelector("header").getBoundingClientRect().height <= 72'));
        assert.equal(await evaluate('new Set(Array.from(document.querySelectorAll("header > *"),el=>Math.round(el.getBoundingClientRect().top+el.getBoundingClientRect().height/2))).size'),1);
      }

      for (const tab of ["consommation", "quotas", "legende"]) {
        await evaluate(`selectTab("${tab}")`);
        assert.equal(await evaluate('document.documentElement.scrollWidth === document.documentElement.clientWidth'),true,`${theme} ${width} ${tab}`);
        assert.equal(await evaluate('document.querySelectorAll("[role=tab][aria-selected=true]").length'),1);
      }
      await evaluate(`document.querySelector('#consumptionTab').click(); document.querySelector('[data-period="24h"]').click()`);
      await evaluate('jobs[0].usage={input_tokens:1000000,cached_input_tokens:999000,output_tokens:1000}; renderConsumption()');
      assert.ok(await evaluate('document.querySelector(".uncached-track .input")?.getBoundingClientRect().width > 30'),theme + " " + width + " entrée hors cache lisible");
      assert.ok(await evaluate('document.querySelector(".uncached-track .output").getBoundingClientRect().width > 30'),theme + " " + width + " sortie lisible");
      assert.equal(await evaluate('getComputedStyle(document.querySelector("#consumptionPanel .page-heading > p")).display'),"none");
      for (const selector of [".project-segments", ".histogram-column", ".model-share"]) {
        await evaluate("document.querySelector('"+selector+"').focus(); jobs[0].usage.output_tokens++; renderConsumption()");
        assert.equal(await evaluate("document.activeElement.matches('"+selector+"')"),true,theme + " " + width + " focus " + selector);
      }
      await evaluate('selectTab("quotas")');
      assert.equal(await evaluate('getComputedStyle(document.querySelector(".quota-state.high")).color === getComputedStyle(document.querySelector(".quota-fill.high")).backgroundColor'),true);
      await evaluate('selectTab("consommation")');
      assert.equal(await evaluate('document.querySelectorAll("#consumptionDaily .histogram-bar").length'),24);
      assert.equal(await evaluate(`document.querySelector('[data-period="24h"]').getAttribute('aria-pressed')`),"true");
      assert.equal(await evaluate('document.querySelectorAll("[data-legend-state]").length'),12);
      await evaluate('selectTab("historique")');
    }
  }
  // Exercise real pointer states, including reduced motion while the pointer stays on a card.
  await command("Emulation.setDeviceMetricsOverride",{width:1440,height:900,deviceScaleFactor:1,mobile:false},sessionId);
  await command("Emulation.setEmulatedMedia",{features:[{name:"prefers-reduced-motion",value:"no-preference"}]},sessionId);
  await evaluate('selectTab("historique"); document.querySelector("#historyPanel .agent-history-row").scrollIntoView({block:"center"})');
  const historyPoint = await evaluate('(()=>{const r=document.querySelector("#historyPanel .agent-history-row").getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2,top:r.top}})()');
  const historyBackground = await evaluate('getComputedStyle(document.querySelector("#historyPanel .agent-history-row")).backgroundColor');
  await command("Input.dispatchMouseEvent",{type:"mouseMoved",x:historyPoint.x,y:historyPoint.y},sessionId);
  await evaluate('new Promise(resolve=>setTimeout(resolve,220))');
  assert.equal(await evaluate('getComputedStyle(document.querySelector("#historyPanel .agent-history-row")).transform'),"none");
  assert.equal(await evaluate('document.querySelector("#historyPanel .agent-history-row").getBoundingClientRect().top'),historyPoint.top);
  assert.notEqual(await evaluate('getComputedStyle(document.querySelector("#historyPanel .agent-history-row")).backgroundColor'),historyBackground);
  await evaluate('selectTab("direct"); window.scrollTo(0,0)');
  const cardPoint=await evaluate('(()=>{const r=document.querySelector(".agent-card").getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()');
  await command("Input.dispatchMouseEvent",{type:"mouseMoved",...cardPoint},sessionId);
  await evaluate('new Promise(resolve=>setTimeout(resolve,220))');
  assert.equal(await evaluate('new DOMMatrixReadOnly(getComputedStyle(document.querySelector(".agent-card")).transform).m42'),-2);
  assert.equal(await evaluate('getComputedStyle(document.querySelector(".agent-card")).borderLeftWidth'),"1px");
  await command("Emulation.setEmulatedMedia",{features:[{name:"prefers-reduced-motion",value:"reduce"}]},sessionId);
  assert.equal(await evaluate('getComputedStyle(document.querySelector(".agent-card")).transform'),"none");
  assert.equal(await evaluate('getComputedStyle(document.querySelector(".decision-light")).animationName'),"none");
  await command("Emulation.setEmulatedMedia",{features:[{name:"prefers-reduced-motion",value:"no-preference"}]},sessionId);
  const buttonPoint=await evaluate('(()=>{const r=document.querySelector("#liveTab").getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()');
  await command("Input.dispatchMouseEvent",{type:"mouseMoved",...buttonPoint},sessionId);
  await command("Input.dispatchMouseEvent",{type:"mousePressed",button:"left",clickCount:1,...buttonPoint},sessionId);
  await evaluate('new Promise(resolve=>setTimeout(resolve,220))');
  assert.equal(await evaluate('new DOMMatrixReadOnly(getComputedStyle(document.querySelector("#liveTab")).transform).m42'),1);
  await command("Input.dispatchMouseEvent",{type:"mouseReleased",button:"left",clickCount:1,...buttonPoint},sessionId);
  await command("Emulation.setEmulatedMedia",{features:[{name:"prefers-reduced-motion",value:"reduce"}]},sessionId);
  await evaluate('selectTab("historique")');
  await command("Emulation.setDeviceMetricsOverride",{width:375,height:812,deviceScaleFactor:1,mobile:true},sessionId);
  await evaluate('document.querySelector("#recentAgents [data-agent-id=" + CSS.escape("task-1") + "]").click()');
  await waitFor("detailOpen && detail?.id === selected && document.activeElement.id === 'backDetail'");
  assert.equal(await evaluate('document.querySelector("#detail").getAttribute("role")'),"dialog");
  assert.equal(await evaluate('document.querySelector("#historyPanel").inert'),true);
  assert.equal(await evaluate('document.querySelectorAll("#detail .detail-project .project-chip").length'),1);
  assert.equal(await evaluate('document.querySelectorAll("#detail .detail-actor").length'),1);
  assert.ok(await evaluate('document.querySelector("#detail").textContent.includes("Dont cache")'));
  await evaluate('document.querySelector("#technicalLog").open=true; document.querySelector("#technicalLogSummary").focus(); detail.warning="État actualisé"; renderDetail()');
  assert.equal(await evaluate('document.querySelector("#technicalLog").open'),true);
  assert.equal(await evaluate('document.activeElement.id'),"technicalLogSummary");
  await evaluate('document.querySelector("#technicalLog").open=false');
  await command("Input.dispatchKeyEvent",{type:"keyDown",key:"Escape",code:"Escape"},sessionId);
  assert.equal(await evaluate('document.activeElement.dataset.agentId'),"task-1");
  // Navigation réelle : liens profonds au chargement et au rechargement, puis retour navigateur.
  const deepURL = `http://127.0.0.1:${(server.address() as {port:number}).port}/#t=navigation-token&tab=projets&project=p&job=task-1`;
  await command("Page.navigate",{url:deepURL},sessionId);
  for (let i=0;i<100;i++) {
    if (await evaluate('typeof navState === "function" && navState().job === "task-1" && detail?.id === "task-1"')) break;
    await new Promise((resolve) => setTimeout(resolve,25));
  }
  assert.equal(await evaluate('navState().project'),"p");
  assert.equal(await evaluate('document.querySelector("[data-project-key=p]").open'),true);
  assert.equal(await evaluate('detail.id'),"task-1");
  await evaluate("globalThis.navigationReloadMarker=true");
  await command("Page.reload",{},sessionId);
  for (let i=0;i<100;i++) {
    if (await evaluate('typeof navigationReloadMarker === "undefined" && typeof navState === "function" && detail?.id === "task-1"')) break;
    await new Promise((resolve) => setTimeout(resolve,25));
  }
  assert.equal(await evaluate('navState().job'),"task-1");
  assert.equal(await evaluate('new URLSearchParams(location.hash.slice(1)).get("t")'),"navigation-token");
  await evaluate('back(); navigate({job:"task-0",from:document.querySelector("[data-id=task-0]")}); history.back(); new Promise(resolve=>setTimeout(resolve,100))');
  assert.equal(await evaluate('navState().job'),null);
  assert.equal(await evaluate('document.activeElement.dataset.id'),"task-0");
  await evaluate('navigate({job:"task-1"}); navigate({tab:"quotas"})');
  assert.equal(await evaluate('navState().job'),null);
  assert.equal(await evaluate('document.querySelector("#detail").hidden'),true);
  assert.equal(await evaluate('document.querySelector("#quotasPanel").hidden'),false);
  await evaluate('navigate({job:"task-0"}); new Promise(resolve=>setTimeout(resolve,100))');
  await evaluate('document.querySelector("#cancelDetail").focus(); document.querySelector("#cancelDetail").click()');
  for (let i=0;i<100;i++) {
    if (await evaluate('detail?.facts?.active === false && !document.querySelector("#cancelDetail")')) break;
    await new Promise((resolve) => setTimeout(resolve,25));
  }
  assert.equal(cancelRequests,1);
  assert.equal(await evaluate('detail.facts.active'),false);
  assert.equal(await evaluate('document.activeElement.id'),"backDetail");
  await evaluate('closeDetail()');
  if (process.env.DASHBOARD_SCREENSHOT_DIR) {
    // Optional local artifacts for comparison with the supplied mockups, without dependencies.
    const outputDir = path.resolve(process.env.DASHBOARD_SCREENSHOT_DIR);
    assert.ok(outputDir.startsWith(process.cwd() + path.sep));
    fs.mkdirSync(outputDir, {recursive:true});
    await command("Emulation.setDeviceMetricsOverride",{width:1440,height:1050,deviceScaleFactor:1,mobile:false},sessionId);
    await command("Emulation.setEmulatedMedia",{features:[{name:"prefers-color-scheme",value:"dark"},{name:"prefers-reduced-motion",value:"reduce"}]},sessionId);
    // Let any in-flight local response finish before replacing data for the preview.
    await evaluate('tick=async()=>{}; loadOverview=async()=>{}; new Promise(resolve=>setTimeout(()=>{ticking=true;resolve()},100))');
    await evaluate(`(() => {
      const names=["Marketplace","Design System","Data Pipeline","API Gateway","Studio Web","Mobile App","DevTools","Documentation"];
      const hues=[0,30,55,150,185,215,270,325];
      jobs=names.map((name,i)=>({id:"preview-"+i,state:i===3||i===4?"running":i===0?"done":"merged",title:i===3?"Fiabiliser la reprise des connexions":i===4?"Optimiser le chargement des médias":"Refonte du tableau de bord",spec:"spec.md",lastEvent:i===3?"Exécution des tests de reconnexion…":"Analyse du cache et des ressources…",model:"gpt-6.1-sol",effort:"high",project:{key:name,name,hue:hues[i],mascot:i+1},createdAt:new Date().toISOString(),updatedAt:new Date().toISOString(),usage:{input_tokens:(8-i)*400000,cached_input_tokens:(8-i)*130000,output_tokens:(8-i)*200000},facts:{group:i===3||i===4?"live":i===0?"review":"merged",label:i===3||i===4?"En cours":i===0?"Vérif. Claude":"Fusionnée",fixing:false,active:i===3||i===4,needsReview:i===0,closed:i!==0&&i!==3&&i!==4,startedAt:new Date(Date.now()-582000).toISOString(),tokens:1200000}}));
      const base=jobs[0];
      for (const [i,state] of ["merged","failed","discarded","cancelled"].entries()) jobs.push({...base,id:"past-"+state,state,title:"Itération précédente · "+state,updatedAt:new Date(Date.now()-(i+1)*86400000).toISOString(),facts:{...base.facts,group:state==="failed"?"failed":state==="merged"?"merged":"closed",label:state,needsReview:false,closed:state==="merged"||state==="discarded",interrupted:state==="failed"}});
      overview.sessions=[{sessionId:"preview-session",name:"Session interface",status:"waiting",awaitsUser:true,active:true,pendingAsk:"Tu préfères conserver la navigation actuelle ou essayer cette variante ?",recap:"Codex a terminé la première itération. Les tests ont passé.",project:base.project,lastActivityAt:new Date(Date.now()-240000).toISOString()}];
      meta.maxParallel=8; projectFilter=null; projectDisclosure.clear(); closeDetail(); renderList(); renderAgents(); renderAttention(); renderStats(); renderConsumption(); invalidate("jobs"); invalidate("overview");
      for (const job of jobs) {
        job.facts.group=job.facts.active?"live":job.state==="done"?"review":job.state==="merged"?"merged":job.state==="failed"?"failed":"closed";
        job.facts.label=LABEL[job.state];
        job.claudeSession={id:"preview-session",name:"Session interface"};
      }
      invalidate("jobs");
    })()`);
    for (const [tab, file] of [["direct","en-direct"],["consommation","consommation"],["legende","legende"]]) {
      await evaluate(`selectTab("${tab}"); document.activeElement.blur(); window.scrollTo(0,0); new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))`);
      const capture = await command("Page.captureScreenshot",{format:"png",captureBeyondViewport:true},sessionId);
      fs.writeFileSync(path.join(outputDir,file+".png"),Buffer.from(capture.data,"base64"));
    }
    for (const [mode,file] of [["state","projet-etats"],["chronology","projet-chronologie"]]) {
      await evaluate(`selectTab("direct"); expandProject("Marketplace"); projectView("Marketplace").mode="${mode}"; renderList(); window.scrollTo(0,0); new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))`);
      const capture=await command("Page.captureScreenshot",{format:"png",captureBeyondViewport:true},sessionId);
      fs.writeFileSync(path.join(outputDir,file+".png"),Buffer.from(capture.data,"base64"));
    }
    for (const width of [1440,375]) {
      await command("Emulation.setDeviceMetricsOverride",{width,height:900,deviceScaleFactor:1,mobile:width===375},sessionId);
      for (const theme of ["light","dark"]) {
        await command("Emulation.setEmulatedMedia",{features:[{name:"prefers-color-scheme",value:theme},{name:"prefers-reduced-motion",value:"reduce"}]},sessionId);
        for (const tab of ["direct","historique","consommation","quotas","legende"]) {
          await evaluate(`selectTab("${tab}"); expandProject(null); renderList(); document.activeElement.blur(); window.scrollTo(0,0); new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))`);
          assert.equal(await evaluate('document.documentElement.scrollWidth === document.documentElement.clientWidth'),true,`${theme} ${width} capture ${tab}`);
          const capture=await command("Page.captureScreenshot",{format:"png",captureBeyondViewport:true},sessionId);
          fs.writeFileSync(path.join(outputDir,`${tab}-${width}-${theme}.png`),Buffer.from(capture.data,"base64"));
          if (tab === "historique") {
            await evaluate('detail={...jobs[0],result:{summary:"Le tableau de bord affiche les tâches par jour. Les filtres de projet et d’état se combinent.",files_changed:["src/dashboard/scripts/85-history.js","src/dashboard/styles/50-history.css"]},fixCount:1,tier:"standard"}; selected=detail.id; detailOpen=true; renderDetail(); window.scrollTo(0,0)');
            assert.equal(await evaluate('document.documentElement.scrollWidth === document.documentElement.clientWidth'),true,`${theme} ${width} détail`);
            const detailCapture=await command("Page.captureScreenshot",{format:"png",captureBeyondViewport:true},sessionId);
            fs.writeFileSync(path.join(outputDir,`detail-${width}-${theme}.png`),Buffer.from(detailCapture.data,"base64"));
            await evaluate('closeDetail()');
          }
        }
      }
    }
  }
  // Real GSAP: changed values animate, identical polling does not restart them,
  // and switching to reduced motion restores exact text immediately.
  await evaluate('tick=async()=>{}; loadOverview=async()=>{}');
  await command("Emulation.setEmulatedMedia",{features:[{name:"prefers-reduced-motion",value:"no-preference"}]},sessionId);
  // CDP changes the media value before the browser dispatches its change event.
  await evaluate('new Promise(resolve=>{ const ready=()=>motionContext ? resolve() : requestAnimationFrame(ready); ready(); })');
  await evaluate('overview.claude.primary.usedPercent=47.3; renderHeaderQuotas()');
  const animationState = await evaluate('({enabled:!!motionContext, conditions:motionMedia?.contexts[0].conditions, contexts:motionMedia?.contexts.length, value:motionCounters.get("headerQuotas:claude-5h").value, media:matchMedia("(prefers-reduced-motion: no-preference)").matches})');
  assert.notEqual(animationState.value,53,JSON.stringify(animationState));
  await evaluate('new Promise(resolve=>setTimeout(resolve,500))');
  assert.equal(await evaluate('document.querySelector("[data-motion-count=claude-5h]").textContent'),"53");
  assert.ok(await evaluate('Math.abs(parseFloat(document.querySelector("[data-motion-ring=claude-5h]").getAttribute("stroke-dasharray"))-53)<.5'));
  assert.equal(await evaluate('getComputedStyle(document.querySelector(".quota-ring.high .ring-value")).animationName'),"ring-critical");
  assert.equal(await evaluate('const node=document.querySelector("[data-motion-count=claude-5h]"); renderHeaderQuotas(); node === document.querySelector("[data-motion-count=claude-5h]")'),true);
  await evaluate('overview.claude.primary.usedPercent=63.7; renderHeaderQuotas()');
  await command("Emulation.setEmulatedMedia",{features:[{name:"prefers-reduced-motion",value:"reduce"}]},sessionId);
  await evaluate('new Promise(resolve=>{ const ready=()=>!motionContext ? resolve() : requestAnimationFrame(ready); ready(); })');
  assert.equal(await evaluate('document.querySelector("[data-motion-count=claude-5h]").textContent'),"36");
  assert.equal(await evaluate('document.querySelector("[data-motion-ring=claude-5h]").getAttribute("stroke-dasharray")'),"36 100");
  assert.equal(await evaluate('document.querySelectorAll(".motion-decision-halo").length'),0);
  await command("Browser.close");
});
