import type { Scene } from "@tesseract/core";
import { hardwareFor, hardwareParts } from "./model.ts";
import type { Part, Studio, Vec, Variant } from "./model.ts";
import { triangles } from "./outline.ts";
export type Form={id:string;anchor:Vec;parts:readonly Part[]};
const roles=new Set(["base","body","plate","steel","socket","signal","substrate","die","contact","cell","paper","paper-shadow","ink","chalk","wood"]);
const shapes=new Set(["box","chamfer","drum","profile"]);
const vec=(v:unknown):v is Vec=>Array.isArray(v)&&v.length===3&&v.every(n=>Number.isFinite(n)&&n>=0&&n<=1);
const obj=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==="object"&&!Array.isArray(v);
const keys=(v:object,names:string[])=>Object.keys(v).every(k=>names.includes(k));
/** Lightweight local convenience validation when constructing examples. Imported courses are validated by the shared strict core schema. */
export function checkedForm(value:unknown):Form|undefined{
 if(!obj(value)||!keys(value,["id","anchor","parts"])||typeof value.id!=="string"||!(/^[a-z][a-z0-9-]{0,39}$/).test(value.id)||!vec(value.anchor)
  ||!Array.isArray(value.parts)||value.parts.length<1||value.parts.length>96)return;
 for(const p of value.parts){if(!obj(p)||!keys(p,["role","shape","at","size","outline"])||!roles.has(String(p.role))||!shapes.has(String(p.shape))
  ||!vec(p.at)||!vec(p.size))return;const at=p.at;
  if(p.size.some((n,i)=>n<=0||at[i]!+n>1.000001))return;
  if(p.shape==="profile"){if(!Array.isArray(p.outline)||!triangles(p.outline))return;}else if(p.outline!==undefined)return;
 }
 return value as unknown as Form;
}
const presets=new Map<Variant,Form>();
export function modelFor(e:Pick<Scene["entities"][number],"id"|"kind"|"appearance">,studio?:Studio):Form|undefined{
 if(e.kind!=="box")return;
 // Declaring Studio opts into exactly the authored nodes. Neighbouring original solids are not
 // silently turned into hardware or counted outside the scene-wide part budget.
 if(studio)return Object.hasOwn(studio.nodes,e.id)?studio.nodes[e.id]?.form:undefined;
 const v=hardwareFor(e,studio);if(!v)return;let f=presets.get(v);
 if(!f){f={id:v,anchor:[.5,.5,1],parts:hardwareParts(v)};presets.set(v,f);}return f;
}
export function authorForm(id:string,anchor:Vec,parts:Part[]):Form{
 const f=checkedForm({id,anchor,parts});if(!f)throw Error("Invalid local model form: "+id);
 // Local definitions, never foreign user blobs. Prevent later mutation from invalidating the checked form.
 for(const p of parts){Object.freeze(p.at);Object.freeze(p.size);if(p.outline){p.outline.forEach(Object.freeze);Object.freeze(p.outline);}Object.freeze(p);}
 Object.freeze(parts);Object.freeze(anchor);return Object.freeze(f);
}


/** Recheck the scene-wide ceiling at renderer entry, in addition to core ingress validation,
 * including repeated instances, so an internal author cannot accidentally flood a small device. */
export function verifyBudget(nodes:Studio["nodes"]):void{
 const entries=Object.values(nodes);if(entries.length>8)throw Error("Too many studio shapes");
 let count=0,vertices=0;for(const n of entries){if(!n.form)continue;count+=n.form.parts.length;for(const p of n.form.parts)vertices+=p.outline?.length??0;}
 if(count>256||vertices>1024)throw Error("Studio scene exceeds geometry budget");
}
