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
