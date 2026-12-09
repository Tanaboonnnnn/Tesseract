// Shared native-page checks. The automation transport supplies execute(fn,...args).
// All page-side functions are closure-free so W3C and CDP exercise the same UI.
import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
import {coursePath} from './classroom-fixture.mjs';

async function until(label,fn) {
  const end=Date.now()+20000; let result;
  do { result=await fn(); if(result)return result; await sleep(100); }while(Date.now()<end);
  throw Error('Native classroom timed out: '+label);
}
export async function probeClassroom(execute){
  await until('published lesson and both real visual blocks',()=>execute(path=>{
    const lesson=document.getElementById('geometry');
    return location.pathname+location.hash===path && !!lesson && lesson.textContent.includes('Inspect the sphere') &&
      !!lesson.querySelector('[aria-label="Interactive geometry"] svg[data-projection="isometric"]') &&
      !!lesson.querySelector('[aria-label="Isometric lift"] svg[data-iso-stage] [data-iso-entity="load"] polygon');
  },coursePath));
  // Exercise the real production CSS on this throwaway lesson and restore it.
  // This proves the light/dark style rules take effect, not the Settings UI.
  const palettes=await execute(()=>{
    const root=document.documentElement,wasDark=root.classList.contains('dark');
    const svg=document.querySelector('[aria-label="Isometric lift"] [data-iso-stage]');
    function color(dark){root.classList.toggle('dark',dark);
      return {background:getComputedStyle(svg).backgroundColor,ink:getComputedStyle(svg.querySelector('.iso-label')).fill};}
    try{return {light:color(false),dark:color(true)};} finally{root.classList.toggle('dark',wasDark);}
  });
  assert.notEqual(palettes.light.background,palettes.dark.background,'Light/dark scene backgrounds must differ');
  assert.notEqual(palettes.light.ink,palettes.dark.ink,'Light/dark scene labels must differ');
  await execute(()=>{
    const lift=document.querySelector('[aria-label="Isometric lift"]');
    lift.scrollIntoView({block:'center'}); lift.querySelector('.tess-scene-step').click();
  });
  const before=await execute(()=>document.querySelector('[aria-label="Isometric lift"] [data-iso-entity="load"] polygon').getAttribute('points'));
  await execute(()=>document.querySelectorAll('[aria-label="Isometric lift"] .tess-scene-step')[2].click());
  const after=await until('load polygon changes projection in the last step',()=>execute(prev=>{
    const lift=document.querySelector('[aria-label="Isometric lift"]');
    const points=lift.querySelector('[data-iso-entity="load"] polygon').getAttribute('points');
    return lift.querySelectorAll('.tess-scene-step')[2].getAttribute('aria-current')==='step' && points!==prev && points;
  },before));
  try {
    await execute(()=>{
      const section=document.querySelector('[aria-label="Interactive geometry"]');
      section.scrollIntoView({block:'center'}); section.querySelector('.tess-scene-step').click(); // pause at known scene time
      const proto=globalThis.WebGLRenderingContext?.prototype;
      if(!proto)throw Error('WebGL 1 unavailable in native engine; 2D fallback is not a pass');
      const original=proto.drawArrays;
      const state=window.__nativeMeshProof={draws:0,armed:true,sample:null,restore:()=>{proto.drawArrays=original;}};
      proto.drawArrays=function(mode,first,count){
        const value=original.call(this,mode,first,count);
        if(mode!==this.TRIANGLES||count<3||!this.canvas.closest('[aria-label="Interactive geometry"] .tess-scene-mesh-stage'))return value;
        ++state.draws;
        if(!state.armed)return value;
        state.armed=false;
        // Capture the renderer's completed scene before the nonpreserved drawing buffer is presented.
        queueMicrotask(()=>{
          const w=this.drawingBufferWidth,h=this.drawingBufferHeight;
          if(w<32||h<32||w*h>2000000){state.armed=true;return;}
          const pixels=new Uint8Array(w*h*4);
          this.readPixels(0,0,w,h,this.RGBA,this.UNSIGNED_BYTE,pixels);
          const colors=new Set();let opaque=0,hash=0x811c9dc5;
          for(let y=0;y<h;y+=3)for(let x=0;x<w;x+=3){
            const i=4*(y*w+x);if(pixels[i+3]>32){opaque++;colors.add((pixels[i]<<16)|(pixels[i+1]<<8)|pixels[i+2]);}
            for(let j=0;j<4;j++)hash=Math.imul(hash^pixels[i+j],16777619);
          }
          const debug=this.getExtension('WEBGL_debug_renderer_info');
          state.sample={w,h,opaque,colors:colors.size,hash:hash>>>0,draws:state.draws,renderer:debug?this.getParameter(debug.UNMASKED_RENDERER_WEBGL):this.getParameter(this.RENDERER)};
          if(opaque<20||colors.size<3)state.armed=true;
        });
        return value;
      };
      const open=[...section.querySelectorAll('button')].find(b=>b.textContent.trim()==='Open 3D view');
      if(!open)throw Error('Missing real mesh toggle');
      open.click();
    });
    const grab=()=>execute(()=>{
      const root=document.querySelector('[aria-label="Interactive geometry"]');
      if(root.textContent.includes('3D is unavailable'))throw Error('Native WebGL fell back to 2D');
      const q=window.__nativeMeshProof, p=q?.sample;
      return !!root.querySelector('.tess-scene-mesh-stage canvas') && p?.opaque>=20 && p.colors>=3 && p;
    });
    const mesh=await until('colored nontransparent WebGL triangle pixels',grab);
    await execute(()=>{
      const q=window.__nativeMeshProof; q.armed=true; q.sample=null;
      document.querySelector('[aria-label="Interactive geometry"] [aria-label="Rotate right"]').click();
    });
    const rotated=await until('camera movement changes rendered pixels',async()=>{
      const p=await grab();
      if(p&&p.w===mesh.w&&p.h===mesh.h&&p.draws>mesh.draws&&p.hash!==mesh.hash)return p;
      await execute(()=>{window.__nativeMeshProof.armed=true;});return false;
    });
    return {lesson:coursePath,iso:{before,after},palettes,mesh,rotated};
  } finally {
    await execute(()=>{window.__nativeMeshProof?.restore();delete window.__nativeMeshProof;});
  }
}
