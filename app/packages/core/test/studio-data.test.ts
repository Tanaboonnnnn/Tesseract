import { expect, test } from 'vitest';
import { readFileSync } from 'node:fs';
import { SceneSchema } from '../src/scene.ts';
import { readCoursePackage } from '../src/course-package.ts';
import { checkClassroomAuthoringVisual } from '../src/classroom.ts';
const raw=readFileSync(new URL('../../../fixtures/studio-queue-course.json',import.meta.url));
const course=()=>JSON.parse(raw.toString('utf8')), scene=(c=course())=>c.lessons[0].blocks[1].visual.data;
test('unbundled external manifest validates through Classroom package and new-draft motion checks',()=>{
 const parsed=readCoursePackage(raw,'json');expect(parsed.lessons[0]!.blocks[1]).toMatchObject({visual:{data:{studio:{version:1,nodes:{tray:{form:{id:'queue-tray'}}}}}}});
 expect(checkClassroomAuthoringVisual(course().lessons[0].blocks[1].visual,'visual')).toEqual([]);
 expect(SceneSchema.parse(scene()).studio).toStrictEqual(scene().studio);
});
test('v1/v2 scene data is not decorated or migrated when studio is absent',()=>{
 const s=scene();delete s.studio;expect(SceneSchema.parse(s)).toEqual(s);
 const v1=course();v1.schema_version=1;delete v1.lessons[0].guidance;delete scene(v1).studio;
 expect(readCoursePackage(Buffer.from(JSON.stringify(v1)),'json').schema_version).toBe(1);
});
test('malformed contours, unsafe fields and undeclared semantic references fail before import',()=>{
 for(const makeBad of [
 (s:any)=>s.studio.version=2,(s:any)=>s.studio.nodes['constructor']=s.studio.nodes.tray,
 (s:any)=>s.studio.nodes.ghost=s.studio.nodes.tray,(s:any)=>s.studio.steps.wrong=s.studio.steps.queue,
 (s:any)=>s.studio.nodes.tray.form.parts[0].url='https://example.com/model',
 (s:any)=>s.studio.nodes.tray.form.parts[0].outline=[[0,0],[1,1],[1,0],[0,1]],
 (s:any)=>s.studio.nodes.tray.form.parts[0].size=[1.05,.2,.3],
 (s:any)=>s.studio.links={tray:{kind:'wire'}},(s:any)=>s.studio.steps.queue.nodes.ghost={state:'data',reading:'oops'},
 (s:any)=>s.studio.steps.queue.flows=[{id:'token',direction:'forward',status:'active',period:850}],
 (s:any)=>s.studio.nodes.tray.detail='<svg onload="no"/>',
 (s:any)=>s.panels[0].stage='tabletop']) {const c=course();makeBad(scene(c));expect(SceneSchema.safeParse(scene(c)).success).toBe(false);expect(()=>readCoursePackage(Buffer.from(JSON.stringify(c)),'json')).toThrow();}
});
