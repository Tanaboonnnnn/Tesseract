import type { Scene } from "@tesseract/core";
import type { Studio,StepInfo } from "./model.ts";
import { pointerCard,intSlot } from "./authored-forms.ts";
export type PointerMode="a"|"b";
export function pointerLesson(target:PointerMode):{scene:Scene;studio:Studio}{
 const selected=target==="a"?{address:"0x1000",value:17}:{address:"0x1004",value:23};const ptr="points-to-"+target;
 const card=(id:string,label:string,x:number,y:number,width:number,depth:number,height:number,label_offset:[number,number]):Scene["entities"][number]=>({id,panel:"board",kind:"box",label,x,y,z:0,width,depth,height,label_offset});
 const node=(reading:string)=>({state:"active" as const,reading});
 const seq:{id:string;label:string;text:string;info:StepInfo;focus:string[]}[]=[
  {id:"layout",label:"Meet the variables",text:"Two live local integers have different addresses. The four-byte spacing and addresses are for this example, not a guarantee of C object layout.",focus:["a","b"],info:{nodes:{a:node("0x1000 contains 17"),b:node("0x1004 contains 23")},telemetry:"int a = 17; int b = 23;"}},
  {id:"assign",label:"Take an address",text:`The & operator produces the address of ${target}. Store that address in p. This does not copy the integer into p.`,focus:["p",target,ptr],info:{nodes:{p:node("Holds "+selected.address),[target]:node("Address taken")},telemetry:`p = &${target}  ·  p = ${selected.address}`}},
  {id:"follow",label:"Follow the pointer",text:"The arrow is a reference, not a moving packet. Choose either variable to inspect its address and contents.",focus:["p",target,ptr],info:{nodes:{p:node("Read the stored address"),[target]:node("Selected location "+selected.address)},telemetry:`p → ${target} at ${selected.address}`}},
  {id:"read",label:"Read the integer",text:`*p reads the value at the pointed-to address. The result is ${selected.value}; the other variable is unchanged.`,focus:[target,ptr],info:{nodes:{[target]:node("Value = "+selected.value),p:node("Still holds "+selected.address)},telemetry:`*p = ${selected.value}  ·  contents, not the address`}},
 ];
 const y=target==="a"?.9:3.1;
 const entities=[card("p","p · pointer",.3,1.35,2.05,1.55,.38,[-14,-28]),card("a","a = 17  ·  0x1000",4.5,.4,2.65,1.22,.29,[20,-24]),card("b","b = 23  ·  0x1004",4.5,2.6,2.65,1.22,.29,[30,27]),
 {id:ptr,panel:"board",label:`p points to ${target}`,kind:"path" as const,x:0,y:0,z:0,opacity:0,points:[[2.35,2.11,.12],[3.08,2.11,.12],[3.43,y,.12],[4.51,y,.12]] as [number,number,number][]}];
 const scene:Scene={schema_version:1,style:"minimal-technical",duration_ms:10000,panels:[{kind:"mesh",id:"board",stage:"explainer",label:"Memory table · referenced objects"}],entities,beats:seq.map((b,i)=>({id:b.id,label:b.label,text:b.text,focus:b.focus,at_ms:i*2500})),tracks:[{entity:ptr,property:"opacity",easing:"step",frames:[{at_ms:0,value:0},{at_ms:2500,value:100}]}]};
 const studio:Studio={version:1,nodes:{p:{form:pointerCard,detail:"p • local int pointer; its stored value is an address"},a:{form:intSlot,detail:"a • example address 0x1000, integer value 17"},b:{form:intSlot,detail:"b • example address 0x1004, integer value 23"}},links:{[ptr]:{kind:"pointer"}},steps:Object.fromEntries(seq.map(s=>[s.id,s.info]))};
 scene.studio=studio;return {scene,studio};
}
