/** REAL browser, disposable SQLite/legacy fixtures, loopback-only assets. No writes to any user's workspace. */
import assert from "node:assert/strict";
import { mkdtempSync, cpSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { serve } from "@hono/node-server";
import { ClassroomStore, Store } from "@tesseract/core";
import { createApp } from "../apps/server/src/app.ts";
const driver=process.env.TESSERACT_PLAYWRIGHT_ENTRY;
if(!driver)throw Error("Set TESSERACT_PLAYWRIGHT_ENTRY to Playwright Core index.mjs; optionally TESSERACT_CHROMIUM and TESSERACT_STUDIO_EVIDENCE.");
const {chromium}=await import(pathToFileURL(resolve(driver)).href);
const root=resolve(import.meta.dirname,".."),tmp=mkdtempSync(join(tmpdir(),"tess-studio-smoke-")),data=join(tmp,"data");
const evidence=process.env.TESSERACT_STUDIO_EVIDENCE;if(evidence)mkdirSync(evidence,{recursive:true});
let browser,server;const output:Record<string,unknown>={};
try{
 cpSync(join(root,"fixtures/sample-data"),data,{recursive:true});
 const use=new ClassroomStore(data);const oldScene=JSON.parse(readFileSync(join(root,"fixtures/motion/load-balancer-iso.json"),"utf8"));
 const source={id:"fixture",title:"Fixture",url:"https://example.org/static",accessed_on:"2026-12-01",rights:"reference-only",summary:"Local test scene."};
 const receipt=use.submit({request_id:"studio-legacy-accept",bundle:{schema_version:1,course_id:"legacy-model-check",title:"Original load balancer",language:"en",sources:[source],
 lessons:[{id:"routes",title:"Routes",objective:"Compare paths.",source_ids:["fixture"],blocks:[{type:"text",markdown:"Compare the authored routes."},{type:"visual",fallback:"Authored network",visual:{id:"network-model",title:"Reference model",type:"scene",data:oldScene}}]}]}});
 assert(receipt.ok,JSON.stringify(receipt));use.publish(receipt.revision_id);
 const prior=JSON.stringify(use.getRevision(receipt.revision_id)?.bundle);
 const store=new Store({dataDir:data,agent:"tactile-smoke"});let port=0;
 const make=()=>createApp(store,{allowedHosts:[`127.0.0.1:${port}`],webDir:join(root,"apps/web/dist")});
 let app=make();await new Promise<void>(ok=>{server=serve({hostname:"127.0.0.1",port:0,fetch:(r,...rest)=>app.fetch(r,...rest)},info=>{port=info.port;app=make();ok();});});
 const base=`http://127.0.0.1:${port}`;browser=await chromium.launch({headless:true,executablePath:process.env.TESSERACT_CHROMIUM,args:["--use-angle=swiftshader","--enable-unsafe-swiftshader"]});
 const context=await browser.newContext({viewport:{width:1280,height:1000},reducedMotion:"no-preference"});
 await context.addInitScript(()=>{localStorage.setItem("tesseract:scene-autoplay","off");});
 const page=await context.newPage();page.setDefaultTimeout(8500);
 const errors:string[]=[],external:string[]=[];page.on("pageerror",e=>errors.push(e.message));
 await context.route("**/*",r=>{const u=new URL(r.request().url());if(u.origin!==base){external.push(u.origin);return r.abort();}return r.continue();});
 await page.goto(base+"/learning");await page.getByRole("link",{name:"Open the 3D cache lab"}).click();
 const scene=page.locator(".tess-scene-layout"),timeline=scene.getByRole("slider"),theme=async(dark:boolean)=>{await page.evaluate(d=>document.documentElement.classList.toggle("dark",d),dark);};
 const value=async()=>Number(await timeline.inputValue());
 const seek=async(ms:number)=>{await timeline.fill(String(ms));await page.waitForFunction(m=>Number((document.querySelector(".tess-scene-transport input[type=range]") as HTMLInputElement)?.value)===m,ms);};
 await scene.locator('[data-model-form="on-die-sram"]').waitFor();assert.equal(await scene.locator('[data-hardware]').count(),3);
 await scene.getByRole("button",{name:/^L1 · on-die inset$/}).focus();await page.keyboard.press("Enter");
 assert.match(await scene.locator(".studio-reading").first().innerText(),/magnified on-die/);
 await seek(400);const bead=scene.locator('[data-studio-bead="cpu-bus"]'),frozen=await bead.getAttribute("transform");
 await page.waitForTimeout(180);assert.equal(await bead.getAttribute("transform"),frozen,"paused bead moved");
 const svg=scene.locator(".tess-iso-stage");const light=await svg.evaluate(el=>getComputedStyle(el).backgroundColor);
 if(evidence)await scene.screenshot({path:join(evidence,"studio-light.png")});
 await theme(true);const dark=await svg.evaluate(el=>getComputedStyle(el).backgroundColor);assert.notEqual(light,dark);assert.equal(await value(),400);
 assert.equal(await bead.getAttribute("transform"),frozen);if(evidence)await scene.screenshot({path:join(evidence,"studio-dark.png")});
 const speeds:Record<string,number>={};
 for(const rate of [.5,1,1.5,2]){
  await seek(120);await scene.getByRole("combobox").selectOption(String(rate));await scene.getByRole("button",{name:"Play",exact:true}).click();
  const mark=await page.evaluate(()=>performance.now());const first=await value();await page.waitForTimeout(630);await scene.getByRole("button",{name:"Pause",exact:true}).click();
  const elapsed=await page.evaluate(()=>performance.now())-mark,advance=await value()-first;assert.ok(advance/elapsed>rate*.54&&advance/elapsed<rate*1.38,`rate ${rate}: ${advance}/${elapsed}`);speeds[String(rate)]=+(advance/elapsed).toFixed(2);
 }
 output.rates=speeds;
 await page.getByRole("button",{name:"Cache miss",exact:true}).click();await seek(8000);
 assert.equal(await scene.locator('[data-studio-bead="memory-bus"]').getAttribute("data-direction"),"reverse");
 await scene.getByRole("button",{name:"Orbit in 3D"}).click();
 const canvas=scene.locator("canvas");await canvas.waitFor();const handle=await canvas.evaluate(el=>{const gl=el.getContext("webgl")!;return gl.getParameter(gl.RENDERER);});assert.ok(handle);
 for(let k=0;k<8;k++)await scene.locator('.tess-camera-tools button').nth(3).click();
 await page.waitForTimeout(500);const pitch=Number(await scene.locator('[data-studio-pitch]').getAttribute('data-studio-pitch'));assert.ok(pitch>=Math.PI/2-Math.PI/2.25-.002);
 const live=await value();await theme(false);assert.equal(await value(),live);if(evidence)await scene.screenshot({path:join(evidence,"studio-orbit.png")});
 await canvas.evaluate(c=>{const gl=c.getContext("webgl")!;const ext=gl.getExtension("WEBGL_lose_context");if(!ext)throw Error("Missing test loss extension");ext.loseContext();});
 await scene.getByRole("status").filter({hasText:"graphics are unavailable"}).waitFor();assert.equal(await value(),live);
 assert.equal(await scene.locator('[data-studio-bead="memory-bus"]').getAttribute("data-direction"),"reverse");
 await page.goto(base+"/learning/classroom/legacy-model-check");const old=page.locator(".tess-scene-layout");
 await old.getByRole("button",{name:"Original",exact:true}).waitFor();assert.equal(await old.getByRole("button",{name:"Original",exact:true}).getAttribute("aria-pressed"),"true");await old.getByRole("button",{name:"Studio",exact:true}).click();await old.locator('[data-authored-symbol="fork"]').waitFor();const oldSlider=old.getByRole("slider").first();await oldSlider.fill("2450");
 const before=await old.locator('[data-iso-packet]').evaluateAll(es=>es.map(e=>e.getAttribute("data-position")));
 await old.getByRole("button",{name:"Original",exact:true}).click();assert.equal(await oldSlider.inputValue(),"2450");assert.equal(await old.locator("[data-hardware]").count(),0);
 await old.getByRole("button",{name:"Studio",exact:true}).click();assert.equal(await oldSlider.inputValue(),"2450");assert.ok(await old.locator("[data-hardware]").count()>0);
 const after=await old.locator('[data-iso-packet]').evaluateAll(es=>es.map(e=>e.getAttribute("data-position")));assert.deepEqual(after,before);
 assert.equal(JSON.stringify(use.getRevision(receipt.revision_id)?.bundle),prior);
 await page.emulateMedia({reducedMotion:"reduce"});await page.setViewportSize({width:390,height:844});await page.goto(base+"/learning/studio/cache");
 await scene.getByRole("button",{name:"Next step",exact:true}).click();assert.equal(await scene.locator(".tess-scene-step[aria-current=step]").innerText().then(s=>s.includes("Compare the tag")),true);
 await page.waitForTimeout(150);assert.equal(await scene.getByRole("button",{name:"Pause",exact:true}).count(),0);
 assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth),true);
 await scene.getByRole("button",{name:/^L1 · on-die inset$/}).tap({timeout:300}).catch(()=>scene.getByRole("button",{name:/^L1 · on-die inset$/}).click());
 await page.getByRole("link",{name:"C pointers",exact:true}).click();await page.getByRole("button",{name:"p = &b",exact:true}).click();await seek(8100);
 assert.equal(await scene.locator('[data-pointer-head="points-to-b"]').count(),1);
 assert.equal(await scene.locator('[data-studio-bead]').count(),0);assert.match(await scene.getByLabel("Step telemetry").innerText(),/23/);
 assert.equal(await scene.locator('[data-model-form="integer-slot"]').count(),2);
 if(evidence){await page.setViewportSize({width:1280,height:1000});await theme(false);await scene.screenshot({path:join(evidence,"pointer-light.png")});await theme(true);await scene.screenshot({path:join(evidence,"pointer-dark.png")});}
 await boardPointerOrbit();
 async function boardPointerOrbit(){
  await scene.getByRole("button",{name:"Orbit in 3D"}).click();const board=scene.locator("canvas");await board.waitFor();await scene.getByRole("group",{name:"Camera views"}).getByRole("button",{name:"Top",exact:true}).click();
  await page.waitForFunction(()=>Math.abs(Number(document.querySelector("[data-studio-pitch]")?.getAttribute("data-studio-pitch"))-Math.PI/2)<.01);
  if(evidence)await scene.screenshot({path:join(evidence,"pointer-orbit-top.png")});
  await board.evaluate(c=>{const g=c.getContext("webgl")!;g.getExtension("WEBGL_lose_context")!.loseContext();});
  await scene.getByRole("status").filter({hasText:"graphics are unavailable"}).waitFor();
  assert.equal(await value(),8100);assert.equal(await scene.locator('[data-pointer-head="points-to-b"]').count(),1);assert.match(await scene.getByLabel("Step telemetry").innerText(),/23/);
 }
 output.css={light,dark};output.softwareWebGL={renderer:handle,clampedPitch:pitch,forcedLossFallback:"passed"};output.mutableCourseWrites=0;output.errors=errors;output.externalRequests=external;
 assert.deepEqual(errors,[]);assert.deepEqual(external,[]);console.log(JSON.stringify(output,null,2));
} finally {await browser?.close();if(server){await new Promise<void>(ok=>{server.close(()=>ok());server.closeAllConnections?.();});}rmSync(tmp,{recursive:true,force:true});}
