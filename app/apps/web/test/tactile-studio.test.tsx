import { expect, test } from 'vitest';
import { SceneSchema } from '../../../packages/core/src/scene.ts';
import { sampleScene } from '../../../packages/core/src/scene-model.ts';
import { hardwareFor, hardwareParts, pointOnRoute, phaseAt } from '../src/components/visuals/studio/model.ts';
import { cacheLesson } from '../src/components/visuals/studio/cache-lesson.ts';
import { fitExplainer, toNative } from '../src/components/visuals/studio/explainer-fit.ts';

test('never infers domain meaning from labels, generic geometry or a plain slab',()=>{
 const e={id:'x',label:'Cache router',kind:'box',panel:'stage',x:0,y:0} as const;
 expect(hardwareFor(e)).toBeUndefined(); expect(hardwareFor({...e,appearance:'slab'})).toBeUndefined();
 expect(hardwareFor({...e,appearance:'equipment-rack'})).toBe('server-blade');
 expect(hardwareFor({...e,kind:'circle'})).toBeUndefined();
 for(const v of ['client-edge','server-blade','cache-module','network-node','memory-cell','storage-stack'] as const){
  const parts=hardwareParts(v);expect(parts.length).toBeGreaterThanOrEqual(7);expect(parts.some(x=>x.role==='signal')).toBe(true);
  expect(parts.some(x=>x.shape==='chamfer')).toBe(true);expect(parts.every(x=>x.size.every(n=>n>0))).toBe(true);
 }
});
test('uniform path distance and reverse signal are a function of authored time alone',()=>{
 const route=[[0,0,0],[3,0,0],[3,4,0]] as const;
 expect(pointOnRoute(route,3/7)).toEqual([3,0,0]); expect(pointOnRoute(route,5/7)).toEqual([3,2,0]);
 expect(phaseAt(1250,1000,1000,'forward')).toEqual(.25);
 expect(phaseAt(1250,1000,1000,'reverse')).toEqual(.75);
 expect(pointOnRoute([[1,1,1],[1,1,1]],1)).toEqual([1,1,1]);
});
test.each(['hit','miss'] as const)('five authored cache steps validate and routes obey outcome: %s',mode=>{
 const {scene,studio}=cacheLesson(mode); const saved=JSON.stringify(scene);expect(SceneSchema.safeParse(scene).success).toBe(true);
 expect(scene.beats).toHaveLength(5);expect(Object.keys(studio.steps)).toEqual(scene.beats.map(b=>b.id));
 const ids=new Set(scene.entities.map(e=>e.id));for(const id of Object.keys(studio.nodes))expect(ids.has(id)).toBe(true);
 const flows=Object.values(studio.steps).flatMap(s=>s.flows??[]);expect(flows.some(x=>x.direction==='reverse')).toBe(true);
 expect(flows.some(x=>x.id==='memory-bus')).toBe(mode==='miss');
 for(const f of flows)expect(scene.entities.find(e=>e.id===f.id)?.kind).toBe('path');
 const snap=sampleScene(scene,400);const fit=fitExplainer(scene,'board');const es=toNative(snap.entities,fit);
 const origin=snap.entities.find(e=>e.id==='cpu')!;const cpu=es.find(e=>e.id==='cpu')!;
 expect(cpu.x).toBeCloseTo(fit.x(origin.x+origin.width!/2));expect(cpu.z).toBeCloseTo(fit.z(origin.z+origin.height!/2));
 expect(cpu.width).toBeCloseTo(origin.width!*fit.scale);expect(cpu.height).toBeCloseTo(origin.height!*fit.scale);
 expect(es.find(e=>e.id==='cpu-bus')?.points?.[0]).toEqual(expect.arrayContaining([expect.any(Number)]));expect(JSON.stringify(scene)).toBe(saved);
});

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { ExplainerStage } from '../src/components/visuals/ExplainerStage.tsx';
import { studioCopy } from '../src/components/visuals/studio/copy.ts';
import { createSceneClock } from '../src/components/visuals/studio/model.ts';

test('reference educational geometry, fault IDs, paths and packet coordinates survive the opt-in overlay',()=>{
 const source=readFileSync(new URL('../../../fixtures/motion/load-balancer-iso.json',import.meta.url),'utf8');
 const scene=SceneSchema.parse(JSON.parse(source));const before=JSON.stringify(scene);
 for(const ms of [0,1500,4700,8499]){
  const {entities,beat}=sampleScene(scene,ms);
  const draw=(tactile:boolean)=>renderToStaticMarkup(createElement(ExplainerStage,{scene,entities,beat,time:ms,reduced:true,panel:'stage',tactile}));
  const a=draw(false),b=draw(true);
  expect(b).toContain('data-authored-symbol="fork"');expect(a).not.toContain('data-hardware');expect(b).not.toContain('data-studio-bead');
  for(const pattern of [/viewBox="([^"]+)"/g,/data-iso-route="([^"]+)"/g,/data-position="([^"]+)"/g,/data-iso-entity="([^"]+)"/g,/data-fault="([^"]+)"/g]){
   expect([...a.matchAll(pattern)].map(x=>x[1])).toEqual([...b.matchAll(pattern)].map(x=>x[1]));
  }
 }
 expect(JSON.stringify(scene)).toBe(before);
});
test('the old generic lifting rig retains every untagged outline without a hardware interpretation',()=>{
 const scene=SceneSchema.parse(JSON.parse(readFileSync(new URL('../../../fixtures/motion/lift-iso.json',import.meta.url),'utf8')));
 const untagged=scene.entities.filter(e=>!e.appearance);expect(untagged.every(e=>hardwareFor(e)===undefined)).toBe(true);
 expect(scene.entities.filter(e=>hardwareFor(e)).map(e=>e.id)).toEqual(['frame']);
 expect(hardwareFor(scene.entities.find(e=>e.id==='deck')!)).toBeUndefined();
 expect(hardwareFor(scene.entities.find(e=>e.id==='load')!)).toBeUndefined();
});
test('an authored route is never absent from the active step and returns the same phase after re-sampling',()=>{
 for(const mode of ['hit','miss'] as const){const {scene,studio}=cacheLesson(mode);
  for(const b of scene.beats)for(const f of studio.steps[b.id]?.flows??[]){
   expect(b.focus).toContain(f.id);expect(phaseAt(b.at_ms+f.period,b.at_ms,f.period,f.direction)).toBe(f.direction==='forward'?1:0);
  }}
 const bus=createSceneClock(),frames:number[]=[];const unsub=bus.subscribe(t=>frames.push(t));bus.publish(370);unsub();bus.publish(512);
 expect(frames).toEqual([370]);expect(bus.read()).toBe(512);
 expect(studioCopy('th-TH').original).toBe('ต้นฉบับ');expect(studioCopy('en').original).toBe('Original');
});

import { checkedForm, modelFor } from '../src/components/visuals/studio/form.ts';
import { pointerLesson } from '../src/components/visuals/studio/pointer-lesson.ts';
test('forms belong to the lesson: CPU package, on-die SRAM inset and DIMM are not three copies of one case',()=>{
 const {scene,studio}=cacheLesson('hit');const e=scene.entities.filter(e=>e.kind==='box');
 expect(new Set(e.map(x=>[x.width,x.depth,x.height].join())).size).toBe(3);
 const forms=e.map(x=>modelFor(x,studio)!);expect(forms.map(f=>f.id)).toEqual(['processor-package','on-die-sram','memory-dimm']);
 expect(forms.every(f=>checkedForm(f)===f)).toBe(true);expect(new Set(forms.map(f=>JSON.stringify(f.parts))).size).toBe(3);
 expect(forms[2]!.parts.filter(p=>p.role==='contact').length).toBeGreaterThan(8);
 expect(forms[1]!.parts.filter(p=>p.role==='cell').length).toBeGreaterThan(8);expect(studio.nodes.cache?.detail).toMatch(/on.die/i);
});
test('rejects empty, oversized and non-finite forms; tiny positive or a thin legal drawing is accepted',()=>{
 const part={shape:'drum',role:'paper',at:[0,0,0],size:[.03,.97,.02]};
 const f={id:'thin',parts:[part],anchor:[.5,.5,.1]};expect(checkedForm(f)).toBe(f);
 for(const bad of [{...f,parts:[]},{...f,parts:Array(97).fill(part)},{...f,anchor:[2,0,0]},{...f,parts:[{...part,size:[.8,1,NaN]}]},{...f,url:'https://example.com'}])expect(checkedForm(bad)).toBeUndefined();
});
test.each(['a','b'] as const)('C pointer renders an authored memory table, never hardware; *p reads exactly one chosen target %s',target=>{
 const {scene,studio}=pointerLesson(target);expect(SceneSchema.safeParse(scene).success).toBe(true);
 expect(scene.entities.filter(e=>e.kind==='path').map(e=>e.id)).toEqual(['points-to-'+target]);
 const address=target==='a'?'0x1000':'0x1004',word=target==='a'?'17':'23';
 for(const n of Object.values(studio.nodes))expect(n.form?.parts.some(p=>p.role==='signal'||p.role==='socket')).toBe(false);
 expect(studio.steps.read?.telemetry).toContain(word);expect(studio.steps.assign?.telemetry).toContain(address);
 expect(Object.values(studio.steps).every(s=>!s.flows?.length)).toBe(true);
});

import { triangles, type UV } from '../src/components/visuals/studio/outline.ts';
import { nativePrism } from '../src/components/visuals/studio/native-materials.ts';
import { authorForm, verifyBudget } from '../src/components/visuals/studio/form.ts';
test('concave key remains empty in both the authored SVG footprint and triangulated GPU top face',()=>{
 const p:UV[]=[[0,0],[1,0],[1,1],[.6,1],[.6,.7],[.4,.7],[.4,1],[0,1]];
 const cross=(a:UV,b:UV,c:UV)=>(b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0]);
 const ts=triangles(p)!;expect(ts).toHaveLength(p.length-2);
 const sum=ts.reduce((s,[a,b,c])=>s+.5*cross(p[a]!,p[b]!,p[c]!),0);
 expect(sum).toBeCloseTo(.94);const voidPoint:UV=[.5,.9];
 expect(ts.some(([a,b,c])=>cross(p[a]!,p[b]!,voidPoint)>=0&&cross(p[b]!,p[c]!,voidPoint)>=0&&cross(p[c]!,p[a]!,voidPoint)>=0)).toBe(false);
 const verts=nativePrism(false,p),cap:UV[][]=[];for(let i=0;i<verts.length;i+=18){
  if(verts[i+4]!==1)continue;
  cap.push([0,6,12].map(k=>[(verts[i+k]!+1)/2,(verts[i+k+2]!+1)/2] as UV));}
 expect(cap).toHaveLength(p.length-2);expect(cap.reduce((v,[a,b,c])=>v+Math.abs(cross(a!,b!,c!))*.5,0)).toBeCloseTo(.94);
 const outside=new Set(p.map(([x,y])=>x.toFixed(5)+','+y.toFixed(5)));
 expect(cap.flat().every(([x,y])=>outside.has(x.toFixed(5)+','+y.toFixed(5)))).toBe(true);
});
test('outline contracts reject CW, crossing, duplicates, collinearity and too many vertices deterministically',()=>{
 const valid:UV[]=[[0,0],[1,0],[1,1],[0,1]];
 for(const p of [valid.toReversed(),[[0,0],[1,1],[1,0],[0,1]],[[0,0],[1,0],[1,0],[0,1]],
 [[0,0],[.5,1e-11],[1,0],[1,1],[0,1]],Array.from({length:25},(_,i)=>[.5+.49*Math.cos(i/25*2*Math.PI),.5+.49*Math.sin(i/25*2*Math.PI)])] as UV[][]){
  expect(triangles(p)).toBeUndefined();expect(triangles(p)).toBeUndefined();}
 expect(triangles(valid)).toEqual(triangles(valid));
});
test('scene-wide geometry budget limits instances and all vertex allocations, not only individual parts',()=>{
 const outline:UV[]=[[0,0],[1,0],[1,1],[0,1]];const p={shape:'profile',role:'paper',at:[0,0,0],size:[1,1,1],outline} as const;
 const form=authorForm('tile',[.5,.5,.5],Array(96).fill(p));const entry={form,detail:'tile'};
 expect(()=>verifyBudget({a:entry,b:entry})).not.toThrow();expect(()=>verifyBudget({a:entry,b:entry,c:entry})).toThrow(/budget/i);
 expect(()=>verifyBudget(Object.fromEntries(Array.from({length:9},(_,i)=>['n'+i,entry])))).toThrow(/too many/i);
 const many:UV[]=Array.from({length:20},(_,i)=>[.5+.48*Math.cos(i*Math.PI/10),.5+.48*Math.sin(i*Math.PI/10)]);
 const f=authorForm('ring',[.5,.5,.5],Array(56).fill({...p,outline:many}));expect(()=>verifyBudget({ring:{form:f,detail:'ring'}})).toThrow(/budget/i);
});

test('once a course supplies a custom Studio, adjacent unmodeled legacy hardware stays original and outside no budget',()=>{
 const {studio}=cacheLesson('hit');expect(modelFor({id:'spare',kind:'box',appearance:'equipment-rack'},studio)).toBeUndefined();
 expect(modelFor({id:'spare',kind:'box',appearance:'equipment-rack'})).toBeDefined();
});
