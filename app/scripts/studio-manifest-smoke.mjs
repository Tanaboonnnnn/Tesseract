/** Offline functional proof: start the already-built desktop web + backend artifacts, then author a fresh
 * external JSON, import, persist through a server restart, export, and import into a different empty profile.
 * No access to any existing user state or integration accounts. Requires Playwright and Chromium paths. */
import assert from "node:assert/strict";
import { cpSync,existsSync,mkdtempSync,mkdirSync,readFileSync,readdirSync,rmSync,writeFileSync } from "node:fs";
import {tmpdir} from "node:os";import {join,resolve,relative} from "node:path";import {pathToFileURL} from "node:url";
import {createHash,randomUUID} from "node:crypto";import {createServer} from "node:net";import {spawn} from "node:child_process";import {once} from "node:events";
const app=resolve(import.meta.dirname,".."),server=join(app,"apps/server/dist/server.mjs"),web=join(app,"apps/web/dist"),sandbox=mkdtempSync(join(tmpdir(),"tess-external-model-"));
const evidence=process.env.TESSERACT_STUDIO_EVIDENCE;if(evidence)mkdirSync(evidence,{recursive:true});
const sha=b=>createHash("sha256").update(b).digest("hex");
const tree=dirs=>sha(dirs.flatMap(dir=>readdirSync(dir,{recursive:true,withFileTypes:true}).filter(e=>e.isFile()).map(e=>{const p=join(e.parentPath,e.name);return relative(app,p)+":"+sha(readFileSync(p));})).sort().join("\n"));
const bins=[join(app,"apps/server/dist"),web];let proc=null,browser,page,ctx,base,port;
const wait=ms=>new Promise(r=>setTimeout(r,ms));
async function freshPort(){const p=createServer();p.listen(0,"127.0.0.1");await once(p,"listening");const result=p.address().port;await new Promise(r=>p.close(r));return result;}
async function start(id){const h=join(sandbox,"home-"+id),d=join(sandbox,"data-"+id);mkdirSync(h,{recursive:true});if(!existsSync(d))cpSync(join(app,"fixtures/sample-data"),d,{recursive:true});
 proc=spawn(process.execPath,[server,"--data",d,"--port",String(port)],{cwd:sandbox,env:{PATH:process.env.PATH,HOME:h,USERPROFILE:h,XDG_CONFIG_HOME:join(h,"config"),XDG_DATA_HOME:join(h,"data"),TESSERACT_WEB_DIR:web,BRAIN_GIT_COMMIT:"0"},stdio:["ignore","pipe","pipe"]});
 // Do not inherit the user's environment or print any credentials.
 let ready=false;proc.stdout.on("data",d=>{if(String(d).includes("127.0.0.1:"+port)||String(d).includes("localhost:"+port))ready=true;});proc.stderr.resume();
 for(let i=0;i<140;i++){if(proc.exitCode!==null)throw Error("test server exited on reserved port");if(ready&&await fetch(base+"/api/session").then(x=>x.ok).catch(()=>false))return;await wait(45);}throw Error("test server not ready");}
async function stop(){if(!proc||proc.exitCode!==null)return;const p=proc,done=once(p,"exit");p.kill("SIGTERM");await Promise.race([done,wait(3800)]);if(p.exitCode===null&&p.signalCode===null){p.kill("SIGKILL");await done;}proc=null;}
async function preview(file){await page.goto(base+"/learning");await page.getByRole("button",{name:"Import course",exact:true}).click();await page.getByLabel("Course file").setInputFiles(file);}
async function importOK(file){await preview(file);await page.getByRole("button",{name:"Save draft for review"}).click();await page.waitForURL("**/learning/drafts/**");return page.url();}
try{
 assert.ok(existsSync(server)&&existsSync(join(web,"index.html")),"Build desktop artifacts before running this test.");
 const immutable=tree(bins),c=JSON.parse(readFileSync(join(app,"fixtures/studio-queue-course.json"),"utf8"));
 const nonce=randomUUID().slice(0,12),model="paper-"+nonce,scene=c.lessons[0].blocks[1].visual.data;
 c.course_id="external-"+nonce;c.title="One-off "+nonce;scene.studio.nodes.tray.form.id=model;
 // Produce a previously unseen symmetric channel shape after the build; not a registry/preset.
 const cut=.18+parseInt(nonce.slice(0,2),16)/255*.16;
 scene.studio.nodes.tray.form.parts[0].outline=[[0,0],[1,0],[1,1],[1-cut,1],[1-cut,.31],[cut,.31],[cut,1],[0,1]];
 const input=join(sandbox,"unbundled-course.json");writeFileSync(input,JSON.stringify(c));const sourceHash=sha(readFileSync(input));
 const exported=join(sandbox,"course.json"),bad=structuredClone(c);bad.lessons[0].blocks[1].visual.data.studio.nodes.tray.form.parts[0].outline=[[0,0],[1,1],[1,0],[0,1]];
 writeFileSync(join(sandbox,"invalid.json"),JSON.stringify(bad));
 const cl=await import(pathToFileURL(resolve(process.env.TESSERACT_PLAYWRIGHT_ENTRY)).href);
 browser=await cl.chromium.launch({executablePath:process.env.TESSERACT_CHROMIUM,headless:true,args:["--use-angle=swiftshader","--enable-unsafe-swiftshader"]});
 ctx=await browser.newContext({viewport:{width:1280,height:920},reducedMotion:"no-preference",acceptDownloads:true});
 await ctx.addInitScript(()=>{if(location.protocol==="http:"&&location.hostname==="127.0.0.1")localStorage.setItem("tesseract:scene-autoplay","off");});
 const unexpected=[],errors=[];port=await freshPort();base="http://127.0.0.1:"+port;
 await ctx.route("**/*",r=>{if(new URL(r.request().url()).origin!==base){unexpected.push(r.request().url());return r.abort();}return r.continue();});
 page=await ctx.newPage();page.setDefaultTimeout(8000);page.on("pageerror",e=>errors.push(e.message));
 await start("first");const list=()=>fetch(base+"/api/classroom/drafts").then(x=>x.json());
 const old=await list();await preview(join(sandbox,"invalid.json"));await page.getByText(/counterclockwise|contour|outline/i).first().waitFor();
 assert.deepEqual(await list(),old,"Invalid preview must not stage a draft");
 const draft=await importOK(input),board=page.locator(".tess-scene-layout"),time=board.getByRole("slider"),modelTag=board.locator('[data-model-form="'+model+'"]');
 await modelTag.waitFor();
 const assertLabelLayout=async()=>{
   const labels=await board.locator(".iso-label").evaluateAll(es=>es.map(e=>{const r=e.getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height};}));
   assert.equal(labels.length,2);const [a,b]=labels;
   assert.ok(a.x+a.w<=b.x||b.x+b.w<=a.x||a.y+a.h<=b.y||b.y+b.h<=a.y,"The two authored labels overlap.");
   const order=await board.locator("[data-iso-entity]").evaluateAll(es=>es.map(e=>e.getAttribute("data-iso-entity")));assert.ok(order.indexOf("tray")<order.indexOf("token"),"Elevated job must not be hidden behind its tray.");
 };
 for(const t of [100,3000,3750,5000,5900]){await time.fill(String(t));await assertLabelLayout();}
 await time.fill("3500");const before=await board.locator('[data-model-form="job-disc"]').evaluate(e=>e.getAttribute("transform"));
 await time.fill("5400");const after=await board.locator('[data-model-form="job-disc"]').evaluate(e=>e.getAttribute("transform"));assert.notEqual(before,after);
 const rates={};for(const rate of [.5,1,1.5,2]){await time.fill("150");await board.getByRole("combobox").selectOption(String(rate));await board.getByRole("button",{name:"Play",exact:true}).click();const stamp=await page.evaluate(()=>performance.now()),last=Number(await time.inputValue());await wait(600);await board.getByRole("button",{name:"Pause",exact:true}).click();const dt=await page.evaluate(()=>performance.now())-stamp;
   const v=(Number(await time.inputValue())-last)/dt;assert.ok(v>rate*.52&&v<rate*1.45,"Expected sampled speed "+rate+" got "+v);rates[rate]=+v.toFixed(2);}
 await time.fill("3750");await board.getByRole("button",{name:"Queue tray",exact:true}).click();await board.getByRole("button",{name:"Orbit in 3D"}).click();
 const canvas=board.locator("canvas");await canvas.waitFor();const views=board.getByRole("group",{name:"Camera views"});const stage=board.locator("[data-camera-yaw]");
 for(const [name,id,pitch] of [["Top","top",Math.PI/2],["Front","front",0],["Side","side",0],["Three-quarter","three-quarter",.68],["Home","home",.84]]){
   await views.getByRole("button",{name,exact:true}).click();await page.waitForFunction(([n,p])=>{const el=document.querySelector("[data-camera-preset='"+n+"']");return !!el&&Math.abs(Number(el.getAttribute("data-studio-pitch"))-p)<.008;},[id,pitch]);
   assert.equal(await time.inputValue(),"3750");assert.equal(await board.getByRole("button",{name:"Queue tray",exact:true}).getAttribute("aria-pressed"),"true");}
 await canvas.focus();await page.keyboard.press("ArrowRight");await page.keyboard.press("+");await wait(450);const z=Number(await stage.getAttribute("data-camera-zoom"));assert.ok(z>1.12);
 await views.getByRole("button",{name:"Three-quarter"}).click();await wait(500);
 const angle=Number(await stage.getAttribute("data-camera-yaw"));await board.getByRole("button",{name:"Studio",exact:true}).click();await modelTag.waitFor();await board.getByRole("button",{name:"Orbit in 3D"}).click();await canvas.waitFor();assert.ok(Math.abs(Number(await stage.getAttribute("data-camera-yaw"))-angle)<.02);
 if(evidence){await board.screenshot({path:join(evidence,"external-queue-orbit.png")});await board.getByRole("button",{name:"Studio",exact:true}).click();await board.screenshot({path:join(evidence,"external-queue.png")});}
 await page.goto("about:blank");await stop();await start("first");await page.goto(draft);await modelTag.waitFor();await time.fill("3750");await assertLabelLayout();
 const dload=page.waitForEvent("download");await page.getByRole("button",{name:"Download course.json",exact:true}).click();const downloaded=await dload;assert.equal(downloaded.suggestedFilename(),"course.json");await downloaded.saveAs(exported);
 const out=JSON.parse(readFileSync(exported,"utf8"));assert.deepEqual(out.lessons[0].blocks[1].visual.data,scene);assert.ok(!("attempts" in out)&&!("revision_id" in out));assert.equal(out.course_id,c.course_id);
 await page.goto("about:blank");await stop();await start("second");await importOK(exported);await modelTag.waitFor();
 assert.equal(sha(readFileSync(input)),sourceHash);assert.equal(tree(bins),immutable);assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]);
 console.log(JSON.stringify({buildTreeSHA256:immutable,distinctAfterBuildModel:model,persistedAfterBackendRestart:true,invalidPreviewWrote:false,exportedSceneEqual:true,newProfileReimport:true,measuredRates:rates,namedViews:5,keyboardZoom:z,errors,unexpected},null,2));
}finally{await browser?.close();await stop();rmSync(sandbox,{recursive:true,force:true});}
