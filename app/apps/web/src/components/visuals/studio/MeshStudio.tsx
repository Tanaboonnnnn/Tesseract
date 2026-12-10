import { lazy, Suspense, useCallback, useMemo, useState } from "react";
import type { ReactNode } from "react";
import type { Scene } from "@tesseract/core";
import type { Entity, Studio, SceneClock } from "./model.ts";
import { fitExplainer, toNative } from "./explainer-fit.ts";
const SceneMesh=lazy(()=>import("../SceneMesh.tsx"));
/** A new authored board can open its real GPU view. Never reinterpret an old arbitrary explainer as GL. */
export function MeshStudio({show,scene,entities,panel,beat,studio,clock,reduced,fallback,onSelect,inspected}:{show:boolean;scene:Scene;entities:Entity[];panel:string;beat:Scene["beats"][number];studio:Studio;clock:SceneClock;reduced:boolean;fallback:ReactNode;onSelect:(id:string)=>void;inspected:string|null}){
 const [failed,setFailed]=useState(false);
 const unavailable=useCallback(()=>setFailed(true),[]);
 const fit=useMemo(()=>fitExplainer(scene,panel),[scene,panel]);
 const native=useMemo(()=>show&&!failed?toNative(entities.filter(e=>e.panel===panel),fit):[],[show,failed,entities,panel,fit]);
 const active=useMemo(()=>new Set([...(beat.focus??[]),...(inspected?[inspected]:[])]),[beat,inspected]);
 if(!show||failed)return <>{show&&failed&&<p role="status" className="text-sm">3D graphics are unavailable. The interactive model below keeps your place.</p>}{fallback}</>;
 return <Suspense fallback={fallback}><SceneMesh stage="tabletop" entities={native} highlighted={active} onSelect={onSelect} onUnavailable={unavailable} label={scene.panels.find(p=>p.id===panel)?.label??"Board"}
  studio={studio} step={beat} clock={clock} reduced={reduced}/></Suspense>;
}

