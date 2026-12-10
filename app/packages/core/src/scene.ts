import { z } from "zod";
import { StudioSchema } from "./studio.ts";

const id = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);
const label = z.string().trim().min(1).max(100);
const description = z.string().trim().min(1).max(600);
const coordinate = z.number().finite().min(0).max(100);
const time = z.number().int().min(0).max(180_000);
const property = z.enum(["x", "y", "z", "opacity"]);
const panel = z.discriminatedUnion("kind", [
  z.strictObject({ id, kind: z.literal("diagram"), label, projection: z.enum(["flat","isometric"]).optional() }),
  z.strictObject({ id, kind: z.literal("plot"), label, x_label: label, y_label: label }),
  z.strictObject({ id, kind: z.literal("mesh"), label, stage: z.enum(["upright","tabletop","explainer"]).optional() }),
  z.strictObject({ id, kind: z.literal("inspect"), label, tex:z.string().min(1).max(400).optional() }),
]);
const entity = z.strictObject({
  id, panel: id, label,
  kind: z.enum(["point","circle","box","path","text"]),
  x: coordinate, y: coordinate,
  width: coordinate.optional(), height: coordinate.optional(), z: coordinate.optional(), depth: coordinate.optional(),
  points: z.array(z.union([z.tuple([coordinate,coordinate]),z.tuple([coordinate,coordinate,coordinate])])).min(2).max(100).optional(),
  tone: z.enum(["neutral","primary","secondary","caution"]).optional(),
  opacity: coordinate.optional(),
  appearance: z.enum(["equipment-rack","display","splitter","slab"]).optional(),
  label_offset: z.tuple([z.number().finite().min(-120).max(120),z.number().finite().min(-120).max(120)]).optional(),
});
export const SceneSchema = z.strictObject({
  schema_version: z.literal(1), style: z.literal("minimal-technical"),
  studio: StudioSchema.optional(),
  legend: z.array(z.strictObject({label,tone:z.enum(["neutral","primary","secondary","caution"])})).max(6).optional(),
  duration_ms: time.min(1), loop: z.boolean().optional(),
  panels: z.array(panel).min(1).max(6),
  entities: z.array(entity).min(1).max(100),
  beats: z.array(z.strictObject({ id, at_ms: time, label, text: description, focus: z.array(id).max(12).optional(), fault: id.optional() })).min(1).max(30),
  tracks: z.array(z.strictObject({
    entity: id, property, easing: z.enum(["linear","ease-in-out","step"]).optional(),
    frames: z.array(z.strictObject({ at_ms: time, value: coordinate })).min(1).max(100),
  })).max(100).optional(),
  controls: z.array(z.strictObject({
    id, label, min: coordinate, max: coordinate, initial: coordinate, target: id, property,
  })).max(6).optional(),
  bindings: z.array(z.strictObject({
    id, panel: id, term: label, target_ids: z.array(id).min(1).max(12), explanation: description,
  })).max(24).optional(),
}).superRefine((s, ctx) => {
  const issue = (path: (string|number)[], message: string) => ctx.addIssue({code:"custom", path, message});
  if (new TextEncoder().encode(JSON.stringify(s)).byteLength > 256 * 1024) issue([], "Scene exceeds 256 KiB");
  for (const field of ["panels","entities","beats","controls","bindings"] as const) {
    const seen = new Set<string>();
    for (const [i, item] of (s[field] ?? []).entries()) {
      if (seen.has(item.id)) issue([field,i,"id"], "Duplicate ID");
      seen.add(item.id);
    }
  }
  const panels = new Map(s.panels.map(p => [p.id,p.kind]));
  const entities = new Map(s.entities.map(e => [e.id, e]));
  const explainer = s.panels.find(p=>p.kind==="mesh" && p.stage==="explainer");
  if (explainer) {
    if (s.panels.length!==1) issue(["panels"], "An isometric explainer has one stage");
    if (s.entities.filter(e=>e.kind==="box"||e.kind==="circle").length>8) issue(["entities"], "Use at most eight labeled objects");
    if (s.entities.length>36) issue(["entities"], "Use at most 36 stage elements");
  }
  s.entities.forEach((e,i) => {
    const target = panels.get(e.panel);
    if (!target || target === "inspect") issue(["entities",i,"panel"], "Choose a diagram, plot or mesh panel");
    if (target === "mesh" && !["point","box","circle","path"].includes(e.kind)) issue(["entities",i,"kind"], "Mesh panels use points, spheres, boxes and paths");
    if (target !== "mesh" && (e.z !== undefined || e.depth !== undefined)) issue(["entities",i,"z"], "Depth is available only in mesh panels");
    if(target!=="mesh" && e.points?.some(point=>point.length===3)) issue(["entities",i,"points"], "3D path points require a mesh panel");
    if(e.appearance && e.kind!=="box") issue(["entities",i,"appearance"], "Equipment appearance is only for boxes");
    if (!explainer && (e.label_offset || e.appearance==="splitter" || e.appearance==="slab")) issue(["entities",i],"This detail requires an explainer stage");
    if (explainer && e.kind==="box" && (!e.width || !e.depth || !e.height)) issue(["entities",i],"Supply positive width, depth and height in grid units");
    if (e.kind === "path" && !e.points) issue(["entities",i,"points"], "A path needs points");
  });
  const checkOrder = (current: number, previous: number|undefined, path: (string|number)[]) => {
    if (current > s.duration_ms || (previous !== undefined && current <= previous)) issue(path, "Times must strictly increase and stay within duration");
  };
  if (s.beats[0]!.at_ms !== 0) issue(["beats",0,"at_ms"], "Start the first beat at zero");
  s.beats.forEach((b,i) => {
    checkOrder(b.at_ms,s.beats[i-1]?.at_ms,["beats",i,"at_ms"]);
    if (b.focus?.some(target => !entities.has(target))) issue(["beats",i,"focus"], "Unknown focus target");
    if (b.fault && (!explainer || !["box","circle"].includes(entities.get(b.fault)?.kind??""))) issue(["beats",i,"fault"], "An explainer fault needs an existing solid object");
  });
  if(s.studio){
    const st=s.studio;
    if(!explainer) issue(['studio'],'Studio needs exactly one mesh panel with stage=explainer.');
    const own=(v:object,k:string)=>Object.hasOwn(v,k);
    if([...s.entities,...s.beats].some(n=>["constructor","prototype","__proto__"].includes(n.id)))issue(["studio"],"Reserved IDs cannot be used by a studio scene.");
    for(const node of Object.keys(st.nodes)) if(entities.get(node)?.kind!=='box')issue(['studio','nodes',node],'Model node must reference an existing box; its dimensions locate the authored form.');
    for(const edge of Object.keys(st.links??{})) if(entities.get(edge)?.kind!=='path')issue(['studio','links',edge],'Relation must reference an existing path.');
    for(const [key,step] of Object.entries(st.steps)){
      const beat=s.beats.find(b=>b.id===key);if(!beat)issue(['studio','steps',key],'Unknown beat ID.');
      for(const n of Object.keys(step.nodes))if(!own(st.nodes,n))issue(['studio','steps',key,'nodes',n],'Unknown modeled node.');
      const seen=new Set<string>();
      for(const [i,f] of (step.flows??[]).entries()){
        const kind=st.links&&own(st.links,f.id)?st.links[f.id]?.kind:undefined;
        if((kind!=='logical'&&kind!=='wire')||!beat?.focus?.includes(f.id)||seen.has(f.id))issue(['studio','steps',key,'flows',i],'A signal needs a distinct wire/logical path declared and focused in this beat; a pointer or callout is not traffic.');
        seen.add(f.id);
      }
    }
  }
  const destinations = new Set<string>();
  const checkTarget = (target:string, prop:string, path:(string|number)[]) => {
    const entity = entities.get(target);
    if (!entity) issue(path, "Unknown target");
    else if (prop === "z" && panels.get(entity.panel) !== "mesh") issue(path, "The z property is available only in mesh panels");
    const key = target + ":" + prop;
    if (destinations.has(key)) issue(path, "Only one track or control may drive a property");
    destinations.add(key);
  };
  let total = 0;
  (s.tracks ?? []).forEach((t,i) => {
    checkTarget(t.entity,t.property,["tracks",i,"entity"]);
    total += t.frames.length;
    t.frames.forEach((f,j) => checkOrder(f.at_ms,t.frames[j-1]?.at_ms,["tracks",i,"frames",j,"at_ms"]));
  });
  if (total > 500) issue(["tracks"],"Use at most 500 keyframes");
  (s.controls ?? []).forEach((c,i) => {
    checkTarget(c.target,c.property,["controls",i,"target"]);
    if (c.min >= c.max || c.initial < c.min || c.initial > c.max) issue(["controls",i,"initial"], "Need min < max and initial within bounds");
  });
  s.panels.forEach((p,i)=>{
    if(p.kind!=="inspect" || !p.tex) return;
    const terms = new Set((s.bindings ?? []).filter(b=>b.panel===p.id).map(b=>b.id));
    const used = Array.from(p.tex.matchAll(/\\term\{([a-z][a-z0-9-]{0,39})\}\{/g),m=>m[1]!);
    if (/\\(?:href|url|html\w*|includegraphics|class|style|cssId|def|gdef|edef|newcommand|renewcommand|let|require)\b/i.test(p.tex) ||
        (p.tex.match(/\\term\b/g)?.length ?? 0)!==used.length || used.some(term=>!terms.has(term))) issue(["panels",i,"tex"],"Use math only, with declared inspect term IDs");
  });
  (s.bindings ?? []).forEach((b,i) => {
    if (panels.get(b.panel) !== "inspect") issue(["bindings",i,"panel"], "Choose an inspect panel");
    if (new Set(b.target_ids).size !== b.target_ids.length || b.target_ids.some(target => !entities.has(target))) issue(["bindings",i,"target_ids"], "Use distinct existing scene entity IDs");
  });
});
export type Scene = z.output<typeof SceneSchema>;
