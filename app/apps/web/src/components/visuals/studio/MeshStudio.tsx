import { lazy, Suspense, useCallback, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { Scene } from "@tesseract/core";
import type { Entity, Studio, SceneClock } from "./model.ts";
import { verifyBudget } from "./form.ts";
import { studioCopy } from "./copy.ts";
import { fitExplainer, toNative } from "./explainer-fit.ts";
const SceneMesh=lazy(()=>import("../SceneMesh.tsx"));
/** A new authored board can open its real GPU view. Never reinterpret an old arbitrary explainer as GL. */
export function MeshStudio({show,scene,entities,panel,beat,studio,clock,reduced,fallback,onSelect,inspected,language,onHover}:{onHover:(id:string|null)=>void;language?:string;show:boolean;scene:Scene;entities:Entity[];panel:string;beat:Scene["beats"][number];studio:Studio;clock:SceneClock;reduced:boolean;fallback:ReactNode;onSelect:(id:string)=>void;inspected:string|null}){
 useMemo(()=>verifyBudget(studio.nodes),[studio.nodes]);
 const camera=useRef<import("../SceneMesh.tsx").Camera|null>(null);
 const [failed,setFailed]=useState(false);
 const unavailable=useCallback(()=>setFailed(true),[]);
 const fit=useMemo(()=>fitExplainer(scene,panel),[scene,panel]);
 const native=useMemo(()=>show&&!failed?toNative(entities.filter(e=>e.panel===panel),fit):[],[show,failed,entities,panel,fit]);
 const active=useMemo(()=>new Set([...(beat.focus??[]),...(inspected?[inspected]:[])]),[beat,inspected]);
 if(!show||failed)return <>{show&&failed&&<p role="status" className="text-sm">{studioCopy(language).fallback}</p>}{fallback}</>;
 return <Suspense fallback={fallback}><SceneMesh cameraMemory={camera} inspected={inspected} language={language} stage="tabletop" entities={native} highlighted={active} onSelect={onSelect} onHover={onHover} onUnavailable={unavailable} label={scene.panels.find(p=>p.id===panel)?.label??"Board"}
  studio={studio} step={beat} clock={clock} reduced={reduced}/></Suspense>;
}
