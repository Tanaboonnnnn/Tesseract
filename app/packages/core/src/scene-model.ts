import type { Scene } from "./scene.ts";

export function projectExplainer([x,y,z]: readonly [number,number,number]) {
  return [(x-y)*Math.sqrt(3)/2, (x+y)/2-z] as const;
}

function interpolate({frames,easing}: NonNullable<Scene["tracks"]>[number], t:number, initial:number) {
  const i = frames.findIndex(f => f.at_ms > t);
  if (i < 0) return frames.at(-1)!.value;
  const right = frames[i]!;
  const left = frames[i-1] ?? {at_ms:0,value:initial};
  const u=(t-left.at_ms)/(right.at_ms-left.at_ms);
  const mix=easing==="step"?0:easing==="ease-in-out"?u*u*(3-2*u):u;
  return left.value+(right.value-left.value)*mix;
}

/** Authoring proof, not a visual quality score: a visible solid must actually move
 * on the orthographic stage between frames, not just change color or teleport. */
export function hasExplainerMotion(scene: Scene, minimumMs: number) {
  if (scene.panels.length !== 1 || scene.panels[0]?.kind !== "mesh" || scene.panels[0].stage !== "explainer") return false;
  if (!scene.entities.some(e => e.kind === "box" || (e.kind === "circle" && e.width !== 0 && e.height !== 0))) return false;
  for (const entity of scene.entities) {
    if (entity.kind === "path" || (entity.kind === "circle" && (entity.width === 0 || entity.height === 0))) continue;
    const tracks = (scene.tracks ?? []).filter(t => t.entity === entity.id);
    const spatial = tracks.filter(t => t.property !== "opacity");
    if (!spatial.some(t => t.easing !== "step" && t.frames.length > 1)) continue;
    const times = [...new Set([0, scene.duration_ms, ...tracks.flatMap(t => t.frames.map(f => f.at_ms))])].sort((a,b) => a-b);
    const value = (property:"x"|"y"|"z"|"opacity", ms:number) => {
      const initial = entity[property] ?? (property === "opacity" ? 100 : 50);
      const track = tracks.find(t => t.property === property);
      return track ? interpolate(track, ms, initial) : scene.controls?.find(c => c.target===entity.id && c.property===property)?.initial ?? initial;
    };
    const at = (ms:number) => projectExplainer([value("x",ms), value("y",ms), value("z",ms)]);
    for (const [i,start] of times.entries()) {
      const span = (times[i+1] ?? start)-start;
      if (span < minimumMs) continue;
      const a = start+span/4, b = start+span*3/4;
      if (Math.min(value("opacity",a),value("opacity",b)) < 25) continue;
      const p = at(a), q = at(b);
      if (Math.hypot(p[0]-q[0],p[1]-q[1]) >= .25) return true;
    }
  }
  return false;
}

export function sampleScene(scene: Scene, timeMs: number, inputs: Readonly<Record<string,number>> = {}) {
  const t = Math.min(scene.duration_ms, Math.max(0,Number.isFinite(timeMs) ? timeMs : 0));
  const entities = scene.entities.map(entity => ({...entity,opacity:entity.opacity ?? 100,z:entity.z ?? 50}));
  const byId = new Map(entities.map(e => [e.id,e]));
  for (const track of scene.tracks ?? []) {
    const entity = byId.get(track.entity)!;
    entity[track.property] = interpolate(track,t,entity[track.property]);
  }
  for (const control of scene.controls ?? []) {
    const n = Object.hasOwn(inputs,control.id) ? inputs[control.id] : undefined;
    byId.get(control.target)![control.property] =
      Math.min(control.max,Math.max(control.min,n !== undefined && Number.isFinite(n) ? n : control.initial));
  }
  const beat = scene.beats.findLast(b=>b.at_ms <= t) ?? scene.beats[0]!;
  return { timeMs:t, entities, beat };
}
