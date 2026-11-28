import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ClassroomStore } from "../src/classroom.ts";
import { VISUAL_EXAMPLES } from "../src/visuals.ts";
import type { Scene } from "../src/scene.ts";

let dir: string;
let store: ClassroomStore;
beforeEach(() => { dir=mkdtempSync(join(tmpdir(),"classroom-motion-")); store=new ClassroomStore(dir); });
afterEach(() => rmSync(dir,{force:true,recursive:true}));

const scene = ():Scene => ({
  schema_version:1, style:"minimal-technical", duration_ms:2400,
  panels:[{id:"stage",kind:"mesh",stage:"explainer",label:"Stage"}],
  entities:[
    {id:"marker",panel:"stage",kind:"box",label:"Marker",x:3,y:4,z:0,width:2,depth:1,height:1},
  ],
  beats:[{id:"start",at_ms:0,label:"Start",text:"Watch the marker."}],
  tracks:[{entity:"marker",property:"z",frames:[{at_ms:0,value:0},{at_ms:1800,value:3}]}],
});
const visual = (data=scene()) => ({ type:"scene", id:"marker-motion", title:"Move the marker", data });
function submission(learn:unknown, lab?:unknown) {
  const wrap = (v:unknown) => ({visual:v,fallback:"Visual description."});
  return {request_id:"test-authoring-3d",bundle:{schema_version:2,course_id:"motion-fixture",title:"Motion",language:"en",
    sources:[{id:"ref",title:"Ref",url:"https://example.com",accessed_on:"2026-01-01",rights:"reference-only",summary:"Example source."}],
    lessons:[{id:"lesson",title:"Motion",objective:"Understand the transfer.",source_ids:["ref"],
      guidance:{question:"Where does it land?",takeaways:["Follow the process."]},
      questions:[{id:"check",type:"explain",prompt:"Why?",rubric:["Names the transfer."],model_answer:"It moved."}],
      blocks:[{type:"text",markdown:"Watch it move."},{type:"visual",...wrap(learn)}],
      labs:lab?[{title:"Try it",platform:"both",environment:"offline",steps:["Move the marker."],prerequisites:[],expected:"It moved.",visuals:[{after_step:1,...wrap(lab)}]}]:[],
    }],
  }};
}
const strict = {requireAuthoringRules:true};

it("stages visible 3D movement in Learn and optional Lab without publishing",()=>{
  const copy = {...visual(),id:"lab-marker"};
  expect(store.submit(submission(visual(),copy),strict)).toMatchObject({ok:true,status:"staged"});
  expect(store.listPublished()).toEqual([]);
});

it.each(["static","step","duplicates","opacity","hidden","snap","projection-cancel"] as const)("rejects %s motion without writing", (kind)=>{
  const value=scene(), t=value.tracks![0]!;
  switch(kind) {
    case "static": value.tracks=[]; break;
    case "step": t.easing="step"; break;
    case "duplicates": t.frames[1]!.value=0; break;
    case "opacity": t.property="opacity"; break;
    case "hidden": value.entities[0]!.opacity=0; break;
    case "snap": t.frames[1]!.at_ms=1; break;
    case "projection-cancel": value.tracks!.push(
      {entity:"marker",property:"x",frames:[{at_ms:0,value:3},{at_ms:1800,value:6}]},
      {entity:"marker",property:"y",frames:[{at_ms:0,value:4},{at_ms:1800,value:7}]},
    ); break;
  }
  const payload=submission(visual(value));
  expect(store.submit(payload,strict)).toMatchObject({ok:false,issues:[
    {rule:"classroom-visual-motion",path:"bundle.lessons.0.blocks.1.visual",fix:expect.stringContaining("300 ms")},
  ]});
  expect(store.getReceipt(payload.request_id)).toBeNull();
  expect(store.listDrafts()).toEqual([]);
});

it("rejects a scene whose initial view is the old flat mesh fallback",()=>{
  const value=scene();
  value.panels=[{id:"stage",kind:"mesh",stage:"tabletop",label:"Stage"}];
  expect(store.submit(submission(visual(value)),strict)).toMatchObject({ok:false,issues:[{rule:"classroom-visual-3d"}]});
});

it.each(["chart","plot"] as const)("allows a labeled quantitative %s", type=>{
  const graph={...VISUAL_EXAMPLES[type].example,id:"learn-graph"};
  expect(store.submit(submission(graph),strict)).toMatchObject({ok:true});
});

it("rejects an annotation-only plot rather than accepting it as a chart exception",()=>{
  const annotation={type:"plot",id:"not-graph",title:"Labels",data:{
    x:{label:"x"},y:{label:"y"},traces:[{id:"note",kind:"text",at:[0,0],text:"Not data"}],
  }};
  expect(store.submit(submission(visual(),annotation),strict)).toMatchObject({ok:false,issues:[
    {rule:"classroom-chart-data",path:"bundle.lessons.0.labs.0.visuals.0.visual.data"},
  ]});
});

it("preserves an imported/published illustration and its historical receipt",()=>{
  const v=scene(); v.tracks=[];
  const payload=submission(visual(v));
  const old=store.submit(payload);
  if(!old.ok) throw Error(JSON.stringify(old));
  store.publish(old.revision_id);
  expect(store.getPublished(payload.bundle.course_id)?.revision_id).toBe(old.revision_id);
  expect(store.submit(payload,strict)).toEqual(old);
  expect(store.submit({...payload,request_id:"new-after-upgrade",base_revision:old.revision_id},strict))
    .toMatchObject({ok:false,issues:[{rule:"classroom-visual-motion"}]});
  expect(store.listDrafts()).toHaveLength(1);
});
