// Seed only a disposable, empty workspace. No user files, external course, or HTTP mocks.
import assert from 'node:assert/strict';
import {lstat, readdir, readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {ClassroomStore} from '../../../../app/packages/core/src/classroom.ts';
export const coursePath = '/learning/classroom/native-render-test#geometry';

export async function seedClassroom(data) {
  assert((await lstat(data)).isDirectory(), 'Expected a real scratch directory');
  assert.deepEqual(await readdir(data), [], 'Refusing to seed a nonempty directory');
  const blocks=[{type:'text', markdown:'Inspect the sphere, then watch the lift.'}];
  for(const [file,id,title] of [['sphere','sphere','Interactive geometry'],['lift-iso','lift','Isometric lift']]){
    const scene=JSON.parse(await readFile(new URL('../../../../app/fixtures/motion/'+file+'.json',import.meta.url),'utf8'));
    blocks.push({type:'visual',visual:{id,type:'scene',title,data:scene},fallback:title});
  }
  await writeFile(join(data,'.tesseract-prototype-workspace'),'',{flag:'wx'});
  const store=new ClassroomStore(data);
  const result=store.submit({request_id:'native-render-seed',bundle:{
    schema_version:2,course_id:'native-render-test',title:'Native Classroom proof',language:'en',
    sources:[{id:'fixture',title:'Synthetic fixture',url:'https://example.invalid/fixture',accessed_on:'2026-01-01',rights:'reference-only',summary:'Local test data.'}],
    lessons:[{id:'geometry',title:'Geometry lesson',layout:'inline',objective:'Compare two projections.',source_ids:['fixture'],
      guidance:{question:'What moves?',takeaways:['Look at the projection.']},blocks,labs:[],
      questions:[{id:'check',type:'explain',prompt:'What moved?',rubric:['Name the box.'],model_answer:'The box moved.'}]}],
  }});
  assert(result.ok, JSON.stringify(result));
  store.publish(result.revision_id);
  assert.equal(store.getPublished('native-render-test')?.revision_id,result.revision_id);
}
