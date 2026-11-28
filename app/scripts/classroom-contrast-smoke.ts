/** Production Chromium check for fenced/inline code across every supported appearance. */
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { serve } from "@hono/node-server";
import { ClassroomStore, Store } from "@tesseract/core";
import { createApp } from "../apps/server/src/app.ts";
import { createServer } from "../apps/mcp/src/server.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const entry = process.env.TESSERACT_PLAYWRIGHT_ENTRY;
if (!entry) throw new Error("Set TESSERACT_PLAYWRIGHT_ENTRY to Playwright Core index.mjs");
const { chromium } = await import(pathToFileURL(resolve(entry)).href);
const appDir = dirname(import.meta.dirname);
const temp = mkdtempSync(join(tmpdir(), "classroom-contrast-"));
const dataDir = join(temp, "data");
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
let server: ReturnType<typeof serve> | undefined;
const client = new Client({name:"contrast-qa",version:"1"});
const fixture = [
  "## Code and terminal output",
  "Run `terraform plan` to inspect the proposed change.",
  '~~~hcl\nresource "terraform_data" "lab" {\n  input = "v1"\n}\n~~~',
  "~~~text\n" + "very_long_cli_argument_".repeat(14) + "\n~~~",
].join("\n\n");

try {
  cpSync(join(appDir, "fixtures/sample-data"), dataDir, { recursive: true });
  const store = new Store({ dataDir, agent:"contrast-qa" });
  const [cli,srv] = InMemoryTransport.createLinkedPair();
  await createServer(store,{profile:"classroom"}).connect(srv);
  await client.connect(cli);
  const call = async (name:string,args:Record<string,unknown>) => {
    const result = await client.callTool({name,arguments:args});
    assert(!result.isError);
    const first = (result.content as {text:string}[])[0];
    return JSON.parse(first!.text);
  };
  const format = await call("classroom_format",{});
  format.example.lessons[0].blocks[0].markdown=fixture;
  const receipt = await call("submit_course_draft",{request_id:"contrast-qa-001",bundle:format.example});
  assert(receipt.ok,JSON.stringify(receipt));
  new ClassroomStore(dataDir).publish(receipt.revision_id);
  let port=0;
  const makeApp = () => createApp(store,{allowedHosts:[`127.0.0.1:${port}`],webDir:process.env.TESSERACT_WEB_DIST ?? join(appDir,"apps/web/dist")});
  let app=makeApp();
  await new Promise<void>((done,reject)=>{
    server=serve({fetch:(request,...args)=>app.fetch(request,...args),port,hostname:"127.0.0.1"},info=>{
      port=info.port; app=makeApp(); done();
    }).once("error",reject);
  });
  const course = `http://127.0.0.1:${port}/learning/classroom/${receipt.course_id}`;
  const themeSource=readFileSync(join(appDir,"apps/web/src/lib/theme.ts"),"utf8");
  const prefIds = (key:string) => [...(themeSource.split(`export const ${key} = [`)[1]?.split("] as const;")[0]??"").matchAll(/\{ id: "([^"]+)"/g)].map(m=>m[1]!);
  const layouts=prefIds("LAYOUTS"), palettes=prefIds("PALETTES");
  assert(layouts.length>0 && palettes.length>0,"Could not read appearance options");
  browser=await chromium.launch({headless:true, executablePath:process.env.TESSERACT_CHROMIUM, args:["--no-sandbox"]});
  let checks=0, minimum=100, failures:string[]=[];
  for (const width of [390,1440]) for (const dark of [false,true]) {
    if (dark && process.argv.includes("--light-only")) continue;
    const context=await browser.newContext({viewport:{width,height:900}, reducedMotion:"reduce"});
    const page=await context.newPage();
    // The first request sets real shell preferences; each layout below gets a reload.
    await page.goto(course);
    for (const layout of process.argv.includes("--motion-only") ? [] : layouts) {
      await page.evaluate(({layout,dark}:{layout:string,dark:boolean})=>{
        localStorage.setItem("theme",dark?"dark":"light");
        localStorage.setItem("sb-ui",layout);
      },{layout,dark});
      await page.reload();
      await page.locator(".prose-note pre code").first().waitFor();
      const verdicts=await page.evaluate(({palettes,layout,dark}:{palettes:string[],layout:string,dark:boolean})=>{
        const root=document.documentElement;
        if ((root.dataset.ui??"system")!==layout || root.classList.contains("dark")!==dark) throw Error("The requested layout or mode did not mount.");
        const ctx=document.createElement("canvas").getContext("2d")!;
        ctx.canvas.width=1;ctx.canvas.height=1;
        const luminance=(color:string)=>{
          ctx.clearRect(0,0,1,1);
          ctx.fillStyle=color;ctx.fillRect(0,0,1,1);
          const rgba=ctx.getImageData(0,0,1,1).data;
          if (rgba[3]!==255) throw Error("Code ink and surfaces must be opaque: "+color);
          const lin=(n:number)=>n/255<=.04045?n/255/12.92:((n/255+.055)/1.055)**2.4;
          return .2126*lin(rgba[0]!)+.7152*lin(rgba[1]!)+.0722*lin(rgba[2]!);
        };
        const ratio=(a:string,b:string)=>{
          const x=luminance(a),y=luminance(b);
          return (Math.max(x,y)+.05)/(Math.min(x,y)+.05);
        };
        const all=[...document.querySelectorAll(".prose-note code")];
        const narrow=document.querySelectorAll(".prose-note pre")[1]!;
        if (all.length!==3 || !narrow) throw Error("Unexpected code sample structure");
        return palettes.map(palette=>{
          if (palette==="blue") root.removeAttribute("data-palette"); else root.dataset.palette=palette;
          const contrast=Math.min(...all.map(code=>{
            const block = code.closest("pre");
            const style = getComputedStyle(code);
            return ratio(style.color,block ? getComputedStyle(block).backgroundColor : style.backgroundColor);
          }));
          return {palette,contrast, scroll:narrow.scrollWidth>narrow.clientWidth && getComputedStyle(narrow).overflowX==="auto",
            pageFits:root.scrollWidth<=innerWidth+1};
        });
      },{palettes,layout,dark});
      for (const v of verdicts) {
        checks++;
        minimum=Math.min(minimum,v.contrast);
        if (v.contrast<4.5 || !v.scroll || !v.pageFits) failures.push(JSON.stringify({layout,dark,width,...v}));
      }
      const shotDir=process.env.TESSERACT_QA_SCREENSHOTS;
      if (layout==="instrument"&&shotDir) {
        await page.evaluate(()=>{document.documentElement.dataset.palette="instrument-paper";});
        await page.locator(".classroom-reading__text").first().screenshot({path:join(shotDir,`code-${width}-${dark?"dark":"light"}.png`)});
      }
    }
    if (!process.argv.includes("--contrast-only")) {
      const stage=page.locator("[data-iso-stage]");
      await stage.scrollIntoViewIfNeeded();
      const pending=await stage.locator("[data-iso-packet=parcel]").getAttribute("data-position");
      await page.waitForTimeout(300);
      assert.equal(await stage.locator("[data-iso-packet=parcel]").getAttribute("data-position"),pending,"Reduced motion must not auto-play");
      const packet=stage.locator("[data-iso-packet=parcel]");
      const timeline=page.locator("input[type=range]").first();
      const positions:string[]=[];
      const seek = (at:number) => timeline.evaluate((el:HTMLInputElement,ms:number)=>{
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value")!.set!.call(el,String(ms));
          el.dispatchEvent(new Event("input",{bubbles:true}));
          el.dispatchEvent(new Event("change",{bubbles:true}));
        },at);
      for (const at of [850,1550,2350,3500]) {
        await seek(at);
        positions.push((await packet.getAttribute("data-position"))!);
      }
      assert.equal(new Set(positions).size,4,"The parcel must move between, not just at, the cue changes");
      const errors=await stage.evaluate((svg:SVGElement)=>{
        const bounds=svg.getBoundingClientRect();
        const labels=[...svg.querySelectorAll("text")].map(label=>label.getBoundingClientRect());
        const outside=labels.some(r=>r.left<bounds.left-1||r.right>bounds.right+1||r.top<bounds.top-1||r.bottom>bounds.bottom+1);
        const overlap=labels.some((r,i)=>labels.slice(i+1).some(s=>Math.min(r.right,s.right)>Math.max(r.left,s.left)&&Math.min(r.bottom,s.bottom)>Math.max(r.top,s.top)));
        return {outside,overlap};
      });
      assert.deepEqual(errors,{outside:false,overlap:false});
      const shotDir=process.env.TESSERACT_QA_SCREENSHOTS;
      if (shotDir) await stage.screenshot({path:join(shotDir,`motion-${width}-${dark?"dark":"light"}.png`)});
      await page.evaluate(()=>{
        localStorage.setItem("tesseract:scene-autoplay","off");
        window.dispatchEvent(new Event("tesseract-scene-autoplay"));
      });
      await page.emulateMedia({reducedMotion:"no-preference"});
      await seek(0);
      await page.getByRole("button",{name:"Play",exact:true}).click();
      await page.waitForFunction(() => Number((document.querySelector(".tess-scene-layout input[type=range]") as HTMLInputElement)?.value)>1550);
      const inTransit=await packet.getAttribute("data-position");
      assert.notEqual(inTransit,positions[0],"Play must leave Intake");
      assert.notEqual(inTransit,positions[3],"Play must show the parcel in transit before Dispatch");
      await page.waitForFunction(() => Number((document.querySelector(".tess-scene-layout input[type=range]") as HTMLInputElement)?.value)>4400);
      assert.equal(await packet.getAttribute("data-position"),positions[3],"Play must complete the actual transfer");
    }
    await context.close();
  }
  if (checks) console.log(`${checks} appearance/viewport combinations; minimum code contrast ${minimum.toFixed(2)}:1; ${failures.length} failed`);
  if (!process.argv.includes("--contrast-only")) console.log("3D playback, reduced motion, and stage label checks passed");
  assert.deepEqual(failures,[]);
} finally {
  await browser?.close();
  await client.close();
  if(server) await new Promise<void>(done=>{server!.close(()=>done());server!.closeAllConnections?.();});
  rmSync(temp,{recursive:true,force:true});
}
