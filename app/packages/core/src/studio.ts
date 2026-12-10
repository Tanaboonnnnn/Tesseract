import { z } from 'zod';
import { triangles } from './studio-geometry.ts';
const id=z.string().regex(/^[a-z][a-z0-9-]{0,39}$/).refine(s=>!['constructor','prototype','__proto__'].includes(s),'Reserved ID');
const text=(max=300)=>z.string().trim().min(1).max(max).refine(s=>!/<\/?[a-z][^>]*>|(?:javascript:|data:|file:\/\/|https?:\/\/)/i.test(s),'Plain display text only; links, HTML and executable content are not part of a model.');
const unit=z.number().finite().min(0).max(1),v=z.tuple([unit,unit,unit]).readonly();
const uv=z.tuple([unit,unit]).readonly();
const status=z.enum(['idle','active','warning','error','data']);
const role=z.enum(['base','body','plate','steel','socket','signal','substrate','die','contact','cell','paper','paper-shadow','ink','chalk','wood']);
const part=z.strictObject({shape:z.enum(['box','chamfer','drum','profile']),role,at:v,size:v,outline:z.array(uv).min(3).max(24).readonly().optional()}).superRefine((p,c)=>{
 if(p.size.some((n,i)=>n<=0||p.at[i]!+n>1.000001))c.addIssue({code:'custom',path:['size'],message:'Supply positive extents that fit within the normalized local cube.'});
 if(p.shape==='profile' ? !p.outline||!triangles(p.outline) : p.outline!==undefined)c.addIssue({code:'custom',path:['outline'],message:'Only a profile has an outline. Supply 3–24 distinct counterclockwise points forming a simple, nondegenerate polygon.'});
});
export const StudioFormSchema=z.strictObject({id,anchor:v,parts:z.array(part).min(1).max(96).readonly()});
function keyed<T extends z.ZodType>(item:T,max:number){return z.record(id,item).refine(r=>Object.keys(r).length<=max,'Too many entries (limit '+max+').');}
const node=z.strictObject({form:StudioFormSchema,detail:text(400)});
const flow=z.strictObject({id,direction:z.enum(['forward','reverse']),period:z.number().int().min(100).max(180000),status});
export const StudioSchema=z.strictObject({version:z.literal(1),nodes:keyed(node,8),links:keyed(z.strictObject({kind:z.enum(['wire','logical','pointer','callout'])}),36).optional(),
 steps:keyed(z.strictObject({nodes:keyed(z.strictObject({state:status,reading:text(240)}),8),telemetry:text(300),flows:z.array(flow).max(8).readonly().optional()}),30)}).superRefine((s,c)=>{
 const groups=Object.values(s.nodes);if(!groups.length)c.addIssue({code:'custom',path:['nodes'],message:'Declare at least one authored model.'});
 const parts=groups.flatMap(n=>n.form.parts);
 if(parts.length>256||parts.reduce((a,p)=>a+(p.outline?.length??0),0)>1024)c.addIssue({code:'custom',path:['nodes'],message:'Scene geometry exceeds 256 parts or 1024 profile vertices.'});
});
export type AuthoredStudio=z.output<typeof StudioSchema>;
export const STUDIO_AUTHORING_EXAMPLE={
 version:1,nodes:{task:{detail:'A waiting task, depicted as a paper disk.',form:{id:'paper-task',anchor:[.5,.5,1],parts:[{shape:'drum',role:'paper',at:[.05,.05,.07],size:[.90,.90,.75]}]}}},
 steps:{wait:{nodes:{task:{state:'idle',reading:'Waiting'}},telemetry:'Queued tasks: 1'}}
} as const;
