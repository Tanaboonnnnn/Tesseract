// Seed only a disposable, empty workspace. No user files, external course, or HTTP mocks.
import assert from 'node:assert/strict';
import {lstat, readdir, readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {ClassroomStore} from '../../../../app/packages/core/src/classroom.ts';
import {fixtureLinks} from './classroom-links.mjs';
export const olderCourseId = "native-render-test";
export const newerCourseId = "native-second-course";
export const coursePath = '/learning/classroom/native-render-test#geometry';

export async function seedClassroom(data) {
  assert((await lstat(data)).isDirectory(), 'Expected a real scratch directory');
  assert.deepEqual(await readdir(data), [], 'Refusing to seed a nonempty directory');
  const blocks=[{type:'text', markdown:'Inspect the sphere, then watch the lift. [Inline reading]('+fixtureLinks.markdown+')'}];
  for(const [file,id,title] of [['sphere','sphere','Interactive geometry'],['lift-iso','lift','Isometric lift']]){
    const scene=JSON.parse(await readFile(new URL('../../../../app/fixtures/motion/'+file+'.json',import.meta.url),'utf8'));
    blocks.push({type:'visual',visual:{id,type:'scene',title,data:scene},fallback:title});
  }
  await writeFile(join(data,'.tesseract-prototype-workspace'),'',{flag:'wx'});
  const store=new ClassroomStore(data);
  const lesson={id:'geometry',title:'Geometry lesson',layout:'inline',objective:'Compare two projections.',source_ids:['fixture','fixture-pcap'],
    guidance:{question:'What moves?',takeaways:['Look at the projection.']},blocks,labs:[],
    questions:[{id:'check',type:'explain',prompt:'What moved?',rubric:['Name the box.'],model_answer:'The box moved.'}]};
  const bundle={
    schema_version:2,course_id:olderCourseId,title:'Native Classroom proof',language:'en',
    sources:[{id:'fixture',title:'Synthetic fixture',url:fixtureLinks.source,accessed_on:'2026-01-01',rights:'reference-only',summary:'Local test data.'},
      {id:'fixture-pcap',title:'Synthetic packet capture',url:fixtureLinks.practice,accessed_on:'2026-01-01',rights:'reference-only',summary:'No real packet data or download.'}],
    lessons:[{...lesson,id:'intro',title:'Introduction',blocks:blocks.map(b=>b.type==='visual'
      ? {...b,visual:{...b.visual,id:'intro-'+b.visual.id,title:'Intro: '+b.visual.title},fallback:'Intro: '+b.fallback} : {...b,markdown:'Intro text.'})},lesson],
  };
  const publish=(request_id,next)=>{
    const result=store.submit({request_id,bundle:next});
    assert(result.ok, JSON.stringify(result));
    store.publish(result.revision_id);
    assert.equal(store.getPublished(next.course_id)?.revision_id,result.revision_id);
  };
  publish('native-render-seed',bundle);
  await new Promise(resolve=>setTimeout(resolve,10));
  publish('native-render-newer',{...bundle,course_id:newerCourseId,title:'Newer course',lessons:[bundle.lessons[0]]});
  const older=store.getPublished(olderCourseId), newer=store.getPublished(newerCourseId);
  assert(older.created_at<newer.created_at,'fixture must distinguish resume from latest-course fallback');
}
