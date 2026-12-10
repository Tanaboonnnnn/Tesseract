import { modelFor } from "./studio/form.ts";
import type { UV } from "./studio/outline.ts";
import { pointOnRoute, phaseAt } from "./studio/model.ts";
import type { SceneClock, Studio, Vec as RouteVec } from "./studio/model.ts";
import { nativeColor, nativePrism, surfaces } from "./studio/native-materials.ts";
import { lessonLabels } from "../../lib/lesson-language.ts";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Scene } from "@tesseract/core";

type Entity=Scene["entities"][number] & {opacity:number;z:number};
type Vec=[number,number,number];
export type Camera={yaw:number;pitch:number;zoom:number};
export type CameraMemory={current:Camera|null};
type Stage="upright"|"tabletop";
const worldPoint=(x:number,y:number,z:number,stage:Stage):Vec=>stage==="tabletop"
  ? [(x-50)/50,(z-50)/50,(y-50)/50] : [(x-50)/50,(50-y)/50,(z-50)/50];
type Target={id:string;entity:Entity;position:Vec;radius:number;color:Vec};
const upright={yaw:.48,pitch:.28,zoom:1};
const tabletop={yaw:.18,pitch:.84,zoom:1.07};
const colors:Record<NonNullable<Entity["tone"]>,Vec>={neutral:[.50,.63,.73],primary:[.48,.83,.92],secondary:[.52,.78,.67],caution:[.86,.68,.49]};
const minus=(a:Vec,b:Vec):Vec=>[a[0]-b[0],a[1]-b[1],a[2]-b[2]];
const cross=(a:Vec,b:Vec):Vec=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
const norm=(a:Vec):Vec=>{const size=Math.hypot(...a)||1;return [a[0]/size,a[1]/size,a[2]/size];};
const dot=(a:Vec,b:Vec)=>a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
function basis({yaw:y,pitch:p}:Camera):[Vec,Vec,Vec] {
  return [[Math.cos(y),0,-Math.sin(y)],[-Math.sin(y)*Math.sin(p),Math.cos(p),-Math.cos(y)*Math.sin(p)],[Math.sin(y)*Math.cos(p),Math.sin(p),Math.cos(y)*Math.cos(p)]];
}
function shader(gl:WebGLRenderingContext,type:number,code:string) {
  const s=gl.createShader(type);
  if(!s) throw Error("Shader unavailable");
  gl.shaderSource(s,code);
  gl.compileShader(s);
  if(!gl.getShaderParameter(s,gl.COMPILE_STATUS)){gl.deleteShader(s);throw Error("Shader unavailable");}
  return s;
}
function geometry(kind:Entity["kind"]) {
  // Unit geometry; interleaved position then normal. Educational shapes, not physical simulation.
  const out:number[]=[];
  const point=(i:number,j:number):Vec=> {
    const p=Math.PI*i/8, q=2*Math.PI*j/12;
    return [Math.sin(p)*Math.cos(q),Math.cos(p),Math.sin(p)*Math.sin(q)];
  };
  if(kind==="box"){
    const coords=[[-1,-1],[1,-1],[1,1],[-1,1]];
    for(let axis=0;axis<3;axis++) for(const sign of [-1,1]){
      const n:Vec=[0,0,0];n[axis]=sign;
      for(const i of [0,1,2,0,2,3]){
        const v:Vec=[0,0,0];v[axis]=sign;v[(axis+1)%3]=coords[i]![0]!;v[(axis+2)%3]=coords[i]![1]!;
        out.push(...v,...n);
      }
    }
  } else {
    for(let i=0;i<8;i++) for(let j=0;j<12;j++){
      const a=point(i,j),b=point(i+1,j),c=point(i+1,j+1),d=point(i,j+1);
      for(const v of [a,b,c,a,c,d]) out.push(...v,...v);
    }
  }
  return new Float32Array(out);
}
function tube(points:NonNullable<Entity["points"]>,stage:Stage,pointer=false,guide=false) {
  const world=points.map(([x,y,z=50])=>worldPoint(x,y,z,stage));
  const radial=(u:Vec,v:Vec,j:number):Vec=>{
    const a=j*Math.PI/3,c=Math.cos(a),s=Math.sin(a);
    return [u[0]*c+v[0]*s,u[1]*c+v[1]*s,u[2]*c+v[2]*s];
  };
  const out:number[]=[];
  const radius=guide?.0035:.014;const emit=(pt:Vec,n:Vec)=>out.push(pt[0]+n[0]*radius,pt[1]+n[1]*radius,pt[2]+n[2]*radius,...n);
  for(let i=1;i<world.length;i++){
    const a=world[i-1]!,b=world[i]!,d=minus(b,a);
    if(Math.hypot(...d)<.00001)continue;
    const axis=norm(d),u=norm(cross(axis,Math.abs(axis[2])<.9?[0,0,1]:[0,1,0])),v=cross(axis,u);
    for(let j=0;j<6;j++){
      const n=radial(u,v,j),m=radial(u,v,j+1);
      emit(a,n);emit(b,n);emit(b,m);emit(a,n);emit(b,m);emit(a,m);
    }
  }
  if(pointer&&world.length>=2){const tip=world.at(-1)!,prev=world.at(-2)!,w=norm(minus(tip,prev)),u=norm(cross(w,Math.abs(w[1])<.9?[0,1,0]:[1,0,0])),v=cross(w,u);
    const base:Vec=[tip[0]-w[0]*.11,tip[1]-w[1]*.11,tip[2]-w[2]*.11];
    for(let j=0;j<6;j++){const a=radial(u,v,j),b=radial(u,v,j+1);
      out.push(...tip,...a,base[0]+a[0]*.052,base[1]+a[1]*.052,base[2]+a[2]*.052,...a,base[0]+b[0]*.052,base[1]+b[1]*.052,base[2]+b[2]*.052,...b);
    }
  }
  return new Float32Array(out);
}

function createRenderer(canvas:HTMLCanvasElement,stage:Stage) {
  const gl=canvas.getContext("webgl",{alpha:true,depth:true,antialias:true});
  if(!gl) throw Error("WebGL unavailable");
  const v=shader(gl,gl.VERTEX_SHADER,`attribute vec3 p,n; uniform vec3 center,right,up,view,scale; uniform vec2 fit; varying vec3 normal;
  void main(){vec3 q=p*scale+center;gl_Position=vec4(dot(q,right)*fit.x,dot(q,up)*fit.y,-dot(q,view)*.3,1.0);normal=n;}`);
  let f:WebGLShader;
  try { f=shader(gl,gl.FRAGMENT_SHADER,`precision mediump float; varying vec3 normal; uniform vec3 tint;uniform float finish;
  void main(){vec3 n=normalize(normal);float d=max(0.0,dot(n,normalize(vec3(-.38,.83,.48))));
  vec3 c=tint*(.49+.51*d);
  if(finish>0.){float fill=max(0.,dot(n,normalize(vec3(.84,.46,-.66))));c=tint*(.62+.27*d+.10*fill)*vec3(1.014,1.,.989)+vec3(.80,.87,1.)*.026*fill;
   if(finish>1.5)c+=vec3(.075,.084,.096)*pow(max(0.,n.y),3.);
   if(finish>2.5)c=tint;
  }gl_FragColor=vec4(c,1.0);}`); }
  catch(e){gl.deleteShader(v);throw e;}
  const program=gl.createProgram();
  if(!program){gl.deleteShader(v);gl.deleteShader(f);throw Error("Program unavailable");}
  gl.attachShader(program,v);gl.attachShader(program,f);gl.linkProgram(program);
  gl.deleteShader(v);gl.deleteShader(f);
  if(!gl.getProgramParameter(program,gl.LINK_STATUS)){gl.deleteProgram(program);throw Error("Program unavailable");}
  const uniforms=Object.fromEntries(["center","right","up","view","scale","fit","tint","finish"].map(n=>[n,gl.getUniformLocation(program,n)]));
  const p=gl.getAttribLocation(program,"p"), n=gl.getAttribLocation(program,"n");
  const box=geometry("box"),sphere=geometry("circle");
  const buffers=[box,sphere,nativePrism(),nativePrism(true)].map(data=>{
    const handle=gl.createBuffer();gl.bindBuffer(gl.ARRAY_BUFFER,handle);gl.bufferData(gl.ARRAY_BUFFER,data,gl.STATIC_DRAW);
    return {handle,count:data.length/6};
  });
  // The same point list is reused by every sampled frame; upload each path once.
  const paths=new Map<NonNullable<Entity["points"]>,{handle:WebGLBuffer,count:number}>();
  const pathFor=(points:NonNullable<Entity["points"]>,pointer:boolean,guide:boolean)=>{
    const existing=paths.get(points);if(existing)return existing;
    const handle=gl.createBuffer();if(!handle)throw Error("Path unavailable");
    const vertices=tube(points,stage,pointer,guide);
    gl.bindBuffer(gl.ARRAY_BUFFER,handle);gl.bufferData(gl.ARRAY_BUFFER,vertices,gl.STATIC_DRAW);
    const path={handle,count:vertices.length/6};paths.set(points,path);return path;
  };
  const outlines=new Map<readonly UV[],number>();
  const profileFor=(outline:readonly UV[])=>{const existing=outlines.get(outline);if(existing!==undefined)return existing;
    const data=nativePrism(false,outline),handle=gl.createBuffer();if(!handle)throw Error("Profile buffer unavailable");
    gl.bindBuffer(gl.ARRAY_BUFFER,handle);gl.bufferData(gl.ARRAY_BUFFER,data,gl.STATIC_DRAW);const i=buffers.push({handle,count:data.length/6})-1;outlines.set(outline,i);return i;
  };
  const scaffold=gl.createBuffer();
  const grid:number[]=[];
  if(stage==="tabletop") {
    for(let i=-5;i<=5;i++){
      const v=i*.23;
      for(const [x,z] of [[v,-1.15],[v,1.15],[-1.15,v],[1.15,v]]){
        grid.push(x!,-.035,z!,0,1,0);
      }
    }
  }
  gl.bindBuffer(gl.ARRAY_BUFFER,scaffold);gl.bufferData(gl.ARRAY_BUFFER,new Float32Array(grid),gl.STATIC_DRAW);
  gl.enable(gl.DEPTH_TEST);
  return {
    draw(targets:Target[], entities:Entity[], camera:Camera,highlighted:ReadonlySet<string>,tactile:boolean,dark:boolean,studio?:Studio,step?:Scene["beats"][number],ms=0,reduced=false) {
      if(gl.isContextLost()) throw Error("WebGL context lost");
      const css=canvas.getBoundingClientRect();
      const ratio=Math.min(1.5,window.devicePixelRatio||1,900/Math.max(1,css.width),600/Math.max(1,css.height));
      const w=Math.max(1,Math.min(900,Math.round(css.width*ratio))),h=Math.max(1,Math.min(600,Math.round(css.height*ratio)));
      if(canvas.width!==w||canvas.height!==h){canvas.width=w;canvas.height=h;}
      const [right,up,view]=basis(camera);
      const fit:[number,number]=[Math.min(1,h/w)*camera.zoom,Math.min(1,w/h)*camera.zoom];
      gl.viewport(0,0,w,h); gl.clearColor(0,0,0,0); gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT);
      gl.useProgram(program);
      gl.uniform3fv(uniforms.right!,right);gl.uniform3fv(uniforms.up!,up);gl.uniform3fv(uniforms.view!,view);
      gl.uniform2fv(uniforms.fit!,fit);
      const palette=surfaces[dark?1:0],live=step&&studio?.steps[step.id];gl.uniform1f(uniforms.finish!,0);
      const shape=(index:number,pos:Vec,size:Vec,color:Vec,finish=1)=>{
        const buf=buffers[index]!;gl.bindBuffer(gl.ARRAY_BUFFER,buf.handle);
        gl.enableVertexAttribArray(p);gl.vertexAttribPointer(p,3,gl.FLOAT,false,24,0);gl.enableVertexAttribArray(n);gl.vertexAttribPointer(n,3,gl.FLOAT,false,24,12);
        gl.uniform3fv(uniforms.center!,pos);gl.uniform3fv(uniforms.scale!,size);gl.uniform3fv(uniforms.tint!,color);gl.uniform1f(uniforms.finish!,finish);
        gl.drawArrays(gl.TRIANGLES,0,buf.count);
      };
      if(grid.length) {
        gl.uniform3fv(uniforms.center!,[0,0,0]);gl.uniform3fv(uniforms.scale!,[1,1,1]);gl.uniform3fv(uniforms.tint!,tactile?palette.grid:[.175,.243,.30]);
        gl.bindBuffer(gl.ARRAY_BUFFER,scaffold);
        gl.enableVertexAttribArray(p);gl.vertexAttribPointer(p,3,gl.FLOAT,false,24,0);
        gl.enableVertexAttribArray(n);gl.vertexAttribPointer(n,3,gl.FLOAT,false,24,12);
        gl.drawArrays(gl.LINES,0,grid.length/6);
      }
      for(const e of entities) {
        if(e.kind!=="path" || e.opacity<=0 || !e.points) continue;
        const pointer=studio?.links?.[e.id]?.kind==="pointer";
        const color=studio?.links?.[e.id]?.kind==="callout"?palette.steel:pointer?palette.ink:highlighted.has(e.id)?colors.primary:[.29,.40,.48];
        const path=pathFor(e.points,pointer,studio?.links?.[e.id]?.kind==="callout");
        gl.uniform3fv(uniforms.center!,stage==="tabletop"?[e.x/50,(e.z-50)/50,e.y/50]:[e.x/50,-e.y/50,(e.z-50)/50]);gl.uniform3fv(uniforms.scale!,[1,1,1]);gl.uniform3fv(uniforms.tint!,color);
        gl.bindBuffer(gl.ARRAY_BUFFER,path.handle);
        gl.enableVertexAttribArray(p);gl.vertexAttribPointer(p,3,gl.FLOAT,false,24,0);
        gl.enableVertexAttribArray(n);gl.vertexAttribPointer(n,3,gl.FLOAT,false,24,12);
        gl.drawArrays(gl.TRIANGLES,0,path.count);
      }
      for(const t of targets){
        const e=t.entity;
        const form=tactile&&modelFor(e,studio);
        if(form) {
          const [x,y,z]=t.position,w=t.radius,h=(e.height??e.width??16)/100,d=(e.depth??e.width??16)/100;
          const status=live?.nodes[e.id]?.state??(step?.fault===e.id?"error":highlighted.has(e.id)?"data":"idle");
          if(studio)shape(3,[x,-.0355,z],[w*1.02,.001,d*1.025],palette.shade,3);
          for(const part of form.parts){
            const [a,b,c]=part.at,[aw,bw,ch]=part.size;
            shape(part.outline?profileFor(part.outline):part.shape==="chamfer"?2:part.shape==="drum"?3:0,
              [x+(2*a+aw-1)*w,y+(2*c+ch-1)*h,z+(2*b+bw-1)*d],[aw*w,ch*h,bw*d],
              nativeColor(part.role,status,dark),part.role==="signal"?3:(part.role==="steel"||part.role==="contact")?2:1);
          }continue;
        }
        gl.uniform1f(uniforms.finish!,0);
        const buffer=buffers[e.kind==="box"?0:1]!;
        const size=t.radius;
        gl.uniform3fv(uniforms.center!,t.position);gl.uniform3fv(uniforms.tint!,t.color);
        gl.uniform3fv(uniforms.scale!,[size,e.kind==="box"?(e.height??e.width??16)/100:size,e.kind==="box"?(e.depth??e.width??16)/100:size]);
        gl.bindBuffer(gl.ARRAY_BUFFER,buffer.handle);
        gl.enableVertexAttribArray(p);gl.vertexAttribPointer(p,3,gl.FLOAT,false,24,0);
        gl.enableVertexAttribArray(n);gl.vertexAttribPointer(n,3,gl.FLOAT,false,24,12);
        gl.drawArrays(gl.TRIANGLES,0,buffer.count);
        if(e.kind==="box" && e.appearance) {
          const [x,y,z]=t.position;
          const face=z+(e.depth??e.width??16)/100;
          const h=(e.height??e.width??16)/100;
          const detail=(cx:number,cy:number,cz:number,sx:number,sy:number,color:Vec)=>{
            gl.uniform3fv(uniforms.center!,[cx,cy,cz]);
            gl.uniform3fv(uniforms.scale!,[sx,sy,.004]);
            gl.uniform3fv(uniforms.tint!,color);
            gl.drawArrays(gl.TRIANGLES,0,buffer.count);
          };
          if(e.appearance==="display") {
            detail(x,y+h*.1,face,size*.78,h*.62,[.09,.18,.24]);
            detail(x,y+h*.42,face+.008,size*.55,h*.1,colors.primary);
          } else {
            for(const dy of [-h*.49,0,h*.49]){
              detail(x,y+dy,face,size*.79,h*.17,[.13,.24,.31]);
              detail(x+size*.55,y+dy,face+.008,size*.08,h*.07,colors.secondary);
            }
          }
        }
      }
      for(const flow of live?.flows??[]){const e=entities.find(e=>e.id===flow.id && e.opacity>0);if(!e?.points || !step)continue;
        const v=pointOnRoute(e.points as RouteVec[],phaseAt(reduced?step.at_ms+flow.period:ms,step.at_ms,flow.period,flow.direction));
        shape(1,worldPoint(v[0]+e.x,v[1]+e.y,v[2]+e.z-50,stage),[.028,.028,.028],nativeColor("signal",flow.status,dark),3);
      }
    },
    dispose(){for(const b of buffers)gl.deleteBuffer(b.handle);for(const path of paths.values())gl.deleteBuffer(path.handle);paths.clear();outlines.clear();gl.deleteBuffer(scaffold);gl.deleteProgram(program);},
  };
}

export default function SceneMesh({entities,highlighted,onSelect,onUnavailable,label,language,stage="upright",tactile=false,studio,step,clock,reduced=false,onHover,cameraMemory,inspected}:{cameraMemory?:CameraMemory;inspected?:string|null;onHover?:(id:string|null)=>void;tactile?:boolean;studio?:Studio;step?:Scene["beats"][number];clock?:SceneClock;reduced?:boolean;entities:Entity[];highlighted:ReadonlySet<string>;onSelect:(id:string)=>void;onUnavailable:()=>void;label:string;language?:string;stage?:Stage}) {
  const labels=lessonLabels(language);
  const mat=tactile||!!studio;
  const initial=stage==="tabletop"?tabletop:upright;
  const canvas=useRef<HTMLCanvasElement>(null);
  const renderer=useRef<ReturnType<typeof createRenderer>|null>(null);
  const [camera,setCamera]=useState(()=>cameraMemory?.current??initial);
  const [preset,setPreset]=useState<string>("");
  const desired=useRef(camera), rendered=useRef(camera), animation=useRef(0), last=useRef<number|null>(null);
  const applyCamera=(value:Camera)=>{rendered.current=value;setCamera(value);};
  const update=(to:Camera,name="")=>{
    setPreset(name);if(cameraMemory)cameraMemory.current=to;desired.current=to;
    if(window.matchMedia("(prefers-reduced-motion: reduce)").matches || document.hidden){
      if(animation.current)cancelAnimationFrame(animation.current);
      animation.current=0;last.current=null;applyCamera(to);return;
    }
    if(animation.current)return;
    const tick=(now:number)=>{
      animation.current=0;
      if(document.hidden){last.current=null;applyCamera(desired.current);return;}
      const a=rendered.current,b=desired.current;
      const dt=Math.min(50,last.current===null?16:now-last.current);
      last.current=now;
      const alpha=1-Math.exp(-dt/65);
      const delta=Math.abs(b.yaw-a.yaw)+Math.abs(b.pitch-a.pitch)+Math.abs(b.zoom-a.zoom);
      if(delta<.002){last.current=null;applyCamera(b);return;}
      applyCamera({yaw:a.yaw+(b.yaw-a.yaw)*alpha,pitch:a.pitch+(b.pitch-a.pitch)*alpha,zoom:a.zoom+(b.zoom-a.zoom)*alpha});
      animation.current=requestAnimationFrame(tick);
    };
    animation.current=requestAnimationFrame(tick);
  };
  useEffect(()=>()=>{if(animation.current)cancelAnimationFrame(animation.current);},[]);
  const [geometrySize,setGeometrySize]=useState({width:0,height:0});
  const drag=useRef<{x:number;y:number;yaw:number;pitch:number;pointer:number;moved:boolean}|null>(null);
  // Camera-only updates reuse target projections. Draw directly from the matching entity.
  const targets=useMemo(()=>entities.filter(e=>e.kind!=="path" && e.opacity>0).map(e=>({
    id:e.id,entity:e,position:worldPoint(e.x,e.y,e.z,stage),
    radius:(e.width??(e.kind==="point"?8:22))/100,
    color:e.kind==="box" ? (highlighted.has(e.id)?[.55,.72,.80] as Vec : [ .39,.49,.57 ] as Vec) :
      highlighted.has(e.id)?[.82,.69,.47] as Vec:colors[e.tone??"neutral"],
  })),[entities,highlighted,stage]);
  useEffect(()=>{
    const el=canvas.current!;
    try{renderer.current=createRenderer(el,stage);}catch{onUnavailable();return;}
    const lost=(event:Event)=>{event.preventDefault();onUnavailable();};
    const resize=new ResizeObserver(entries=>{const r=entries[0]?.contentRect;if(r)setGeometrySize({width:r.width,height:r.height});}); resize.observe(el);
    el.addEventListener("webglcontextlost",lost);
    return ()=>{resize.disconnect();el.removeEventListener("webglcontextlost",lost);renderer.current?.dispose();renderer.current=null;};
  },[onUnavailable,stage]);
  const [dark,setDark]=useState(()=>document.documentElement.classList.contains("dark"));
  useEffect(()=>{if(!mat)return;const sync=()=>setDark(document.documentElement.classList.contains("dark"));sync();const obs=new MutationObserver(sync);obs.observe(document.documentElement,{attributes:true,attributeFilter:["class"]});return ()=>obs.disconnect();},[mat]);
  useEffect(()=>{
    const draw=(ms:number)=>{try{renderer.current?.draw(targets,entities,camera,highlighted,mat,dark,studio,step,ms,reduced);}catch{onUnavailable();}};
    draw(clock?.read()??0);
    if(!reduced&&clock&&step&&studio?.steps[step.id]?.flows?.length)return clock.subscribe(draw);
  },[targets,entities,camera,geometrySize,onUnavailable,highlighted,mat,dark,studio,step,clock,reduced]);
  const clampPitch=(p:number)=>mat?Math.min(Math.PI/3,Math.max(Math.PI/2-Math.PI/2.25,p)):Math.min(1.3,Math.max(-1.3,p));
  const orbit=(yaw:number,pitch=0)=>{const c=desired.current;update({...c,yaw:c.yaw+yaw,pitch:clampPitch(c.pitch+pitch)});};
  const zoom=(direction:number)=>{const c=desired.current;update({...c,zoom:Math.min(1.65,Math.max(.6,c.zoom+direction))});};
  const hovered=useRef<string|null>(null);
  const reportHover=(next:string|null)=>{if(next!==hovered.current){hovered.current=next;onHover?.(next);}};
  const pick=(el:HTMLCanvasElement,clientX:number,clientY:number)=>{
    const b=el.getBoundingClientRect(),[r,u,v]=basis(rendered.current),span=Math.min(b.width,b.height)*rendered.current.zoom/2;
    return targets.filter(t=>Math.hypot(clientX-(b.x+b.width/2+dot(t.position,r)*span),clientY-(b.y+b.height/2-dot(t.position,u)*span))<=Math.max(10,t.radius*span))
      .sort((a,b)=>dot(b.position,v)-dot(a.position,v))[0];
  };
  const [right,up]=basis(camera);
  // Project label anchors using the same orthographic basis and pixel scale as drawing and hit testing.
  // Prioritize the pinned node, then the beat focus; hidden overlaps retain full keyboard inspector labels.
  const openLabels:{x:number;y:number;half:number}[]=[];
  const ordered=targets.filter(t=>t.entity.kind==="box").sort((a,b)=>
    (Number(b.id===inspected)*2+Number(highlighted.has(b.id)))-(Number(a.id===inspected)*2+Number(highlighted.has(a.id))));
  const width=geometrySize.width||600,height=geometrySize.height||360,span=Math.min(width,height)*camera.zoom/2;
  const nativeLabels=ordered.flatMap(t=>{
    const e=t.entity,f=modelFor(e,studio),a=f?.anchor??[.5,.5,1];
    const pos=stage==="tabletop"?worldPoint(e.x+((a[0]??.5)-.5)*(e.width??1),e.y+((a[1]??.5)-.5)*(e.depth??1),e.z+((a[2]??1)-.5)*(e.height??1),stage):t.position;
    const ax=width/2+dot(pos,right)*span,ay=height/2-dot(pos,up)*span;
    if(ax<0||ax>width||ay<0||ay>height)return [];
    const half=Math.min(width*.46,Math.max(34,Array.from(e.label).length*4.4+10));
    const x=Math.max(half+2,Math.min(width-half-2,ax));const y=Math.max(14,Math.min(height-14,ay-17));
    if(openLabels.some(l=>Math.abs(l.x-x)<l.half+half+4&&Math.abs(l.y-y)<25))return [];
    openLabels.push({x,y,half});return [{id:e.id,label:e.label,x:x/width*100,y:y/height*100}];});
  const thai=language?.startsWith("th");
  const positions=[["front",thai?"ด้านหน้า":"Front",0,0],["side",thai?"ด้านข้าง":"Side",Math.PI/2,0],["top",thai?"ด้านบน":"Top",0,Math.PI/2],["three-quarter",thai?"มุมเฉียง":"Three-quarter",Math.PI/4,.68],["home",thai?"มุมเริ่มต้น":"Home",initial.yaw,initial.pitch]] as const;
  const unit=(n:number)=>Math.max(10,Math.min(90,n));
  const button="tess-camera-button";
  return <>
    <div className={"tess-scene-canvas tess-scene-mesh-stage relative mt-2"+(mat?" tess-studio":"")} data-projection="isometric" data-stage={stage} data-studio-pitch={mat?camera.pitch:undefined} data-camera-yaw={camera.yaw} data-camera-zoom={camera.zoom} data-camera-preset={preset||undefined}>
    <canvas className="block aspect-[5/3] w-full touch-none" ref={canvas} aria-label={label+" · "+labels.scene3d} tabIndex={0} onKeyDown={e=>{const k=e.key;if(!["ArrowLeft","ArrowRight","ArrowUp","ArrowDown","+","=","-","Home"].includes(k))return;e.preventDefault();if(k==="Home")update(initial,"home");else if(k==="+"||k==="=")zoom(.12);else if(k==="-")zoom(-.12);else if(k==="ArrowLeft")orbit(-.22);else if(k==="ArrowRight")orbit(.22);else orbit(0,k==="ArrowUp"?.22:-.22);}}
      onPointerDown={e=>{e.currentTarget.setPointerCapture(e.pointerId);drag.current={x:e.clientX,y:e.clientY,pointer:e.pointerId,yaw:rendered.current.yaw,pitch:rendered.current.pitch,moved:false};}}
      onPointerMove={e=>{const d=drag.current;if(!d){if(onHover&&e.pointerType!=="touch")reportHover(pick(e.currentTarget,e.clientX,e.clientY)?.id??null);return;}if(d.pointer!==e.pointerId)return; const dx=e.clientX-d.x,dy=e.clientY-d.y;if(!d.moved && Math.hypot(dx,dy)<5)return;d.moved=true;update({...desired.current,yaw:d.yaw-dx*.01,pitch:clampPitch(d.pitch+dy*.01)});}}
      onPointerLeave={()=>reportHover(null)} onPointerCancel={()=>{drag.current=null;reportHover(null);}}
      onPointerUp={e=>{
        const d=drag.current;drag.current=null;if(!d||d.moved)return;
        const hit=pick(e.currentTarget,e.clientX,e.clientY);
        if(hit) onSelect(hit.id);
      }} />
    <div className="pointer-events-none absolute inset-0">
      {studio?nativeLabels.map(l=><span key={l.id} className="tess-scene-mesh-label" data-emphasis={highlighted.has(l.id)||undefined} style={{left:l.x+"%",top:l.y+"%"}}>{l.label}</span>):entities.filter(e=>e.kind==="box" && e.opacity>0).map(e=>{
        const target=targets.find(t=>t.id===e.id)!;
        const pos:Vec=[target.position[0],target.position[1]+.09,target.position[2]];
        const left=unit(50+50*dot(pos,right)*.6*camera.zoom);
        const top=unit(50-50*dot(pos,up)*camera.zoom-7);
        return <span key={e.id} className="tess-scene-mesh-label" data-emphasis={highlighted.has(e.id)||undefined} style={{left:left+"%",top:top+"%"}}>{e.label}</span>;
      })}
    </div>
    </div>
    <div className="tess-camera-tools">
      <button className={button} type="button" onClick={()=>orbit(-.22)} aria-label={labels.left} title={labels.left}><span aria-hidden="true">↶</span></button>
      <button className={button} type="button" onClick={()=>orbit(.22)} aria-label={labels.right} title={labels.right}><span aria-hidden="true">↷</span></button>
      <button className={button} type="button" onClick={()=>orbit(0,.22)} aria-label={labels.up} title={labels.up}><span aria-hidden="true">↑</span></button>
      <button className={button} type="button" onClick={()=>orbit(0,-.22)} aria-label={labels.down} title={labels.down}><span aria-hidden="true">↓</span></button>
      <button className={button} type="button" onClick={()=>zoom(.15)} aria-label={labels.closer} title={labels.closer}><span aria-hidden="true">+</span></button>
      <button className={button} type="button" onClick={()=>zoom(-.15)} aria-label={labels.farther} title={labels.farther}><span aria-hidden="true">−</span></button>
      <button className={button} type="button" onClick={()=>update(initial,"home")} aria-label={labels.reset} title={labels.reset}><span aria-hidden="true">↺</span></button>
    </div>
    <div className="tess-studio-menu" role="group" aria-label={thai?"มุมกล้อง":"Camera views"}>{positions.map(([id,label,yaw,pitch])=><button className={button} type="button" key={id} aria-pressed={preset===id} onClick={()=>update({yaw,pitch,zoom:id==="home"?initial.zoom:desired.current.zoom},id)}>{label}</button>)}</div>
  </>;
}
