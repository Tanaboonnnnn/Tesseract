import type { Scene } from "@tesseract/core";
import { processor, sram, dimm } from "./authored-forms.ts";
import type { Flow, Status, StepInfo, Studio } from "./model.ts";

export type CacheMode="hit"|"miss";
const PAGE="board", INTERVAL=2500;
const node=(id:string,label:string,x:number,y:number,width:number,depth:number,height:number,offset:[number,number]):Scene["entities"][number]=>({
 id,panel:PAGE,kind:"box",label,x,y,z:0,width,depth,height,label_offset:offset,
});
const cable=(id:string,label:string,points:[number,number,number][]):Scene["entities"][number]=>({id,panel:PAGE,kind:"path",label,x:0,y:0,z:0,points});
const nodes:Studio["nodes"]={cpu:{form:processor,detail:"CPU package • cover cut away to expose the processor die"},cache:{form:sram,detail:"L1 • magnified on-die SRAM; not a separate chip and not to scale"},dram:{form:dimm,detail:"Main memory • separate keyed DIMM with DRAM chips"}};
const flow=(id:string,direction:Flow["direction"],status:Status="data"):Flow=>({id,direction,period:2050,status});
const status=(state:Status,reading:string)=>({state,reading});
export function cacheLesson(mode:CacheMode):{scene:Scene;studio:Studio} {
 const hit=mode==="hit";
 const steps:{id:string;title:string;caption:string;info:StepInfo}[]=[
  {id:"issue",title:"Issue a load",caption:"The CPU requests the word at 0x40. The first stop is the L1 cache, not main memory.",info:{nodes:{cpu:status("data","Load [0x40]"),cache:status("data","Address received")},telemetry:"Address · 0x40",flows:[flow("cpu-bus","forward")]}},
  {id:"tag",title:"Compare the tag",caption:hit?"The selected L1 line is valid and its tag matches the address.":"The selected L1 line does not contain this address. An existing value with a different tag is not the requested word.",info:{nodes:{cache:status(hit?"active":"warning",hit?"Valid · matching tag":"Tag mismatch")},telemetry:hit?"Tag check · hit":"Tag check · miss"}},
  {id:"service",title:hit?"Read the cache line":"Request the missing line",caption:hit?"L1 selects the requested word. No main-memory transaction is needed.":"L1 requests the containing cache line from main memory.",info:{nodes:hit?{cache:status("active","Word = 42")}:{cache:status("warning","Line fill pending"),dram:status("data","Read line")},telemetry:hit?"Backing-store reads · 0":"Backing-store reads · 1",flows:hit?[]:[flow("memory-bus","forward","warning")]}},
  {id:"return",title:hit?"Return the word":"Fill the cache",caption:hit?"The selected word travels back to the CPU on the return path.":"Main memory returns the line. L1 installs it with the matching tag and valid bit.",info:{nodes:hit?{cpu:status("data","Receiving 42"),cache:status("active","Return word")}:{cache:status("active","Install cache line"),dram:status("data","Return line")},telemetry:hit?"Transfer · L1 → CPU":"Transfer · memory → L1",flows:[flow(hit?"cpu-bus":"memory-bus","reverse","active")]}},
  {id:"finish",title:hit?"Complete the load":"Deliver the word",caption:hit?"The CPU now has 42. Main memory remained idle for the whole load.":"L1 sends the requested word to the CPU. A subsequent load can hit while this line remains valid.",info:{nodes:hit?{cpu:status("active","Register = 42")}:{cpu:status("data","Receiving 42"),cache:status("active","Return word")},telemetry:hit?"Result · 42 from L1":"Result · 42 after a line fill",flows:hit?[]:[flow("cpu-bus","reverse","active")]}},
 ];
 const entities=[node("cpu","CPU package",.2,.3,2.55,2.30,.46,[-14,-28]),node("cache","L1 · on-die inset",3.70,.30,2.50,1.78,.12,[16,-32]),node("dram","DRAM · DIMM",2.85,3.70,4.4,1.09,.31,[18,33]),
  cable("cpu-bus","Logical CPU–L1 access (magnified)",[[2.73,1.25,.21],[3.71,1.25,.08]]),
  cable("zoom-top","SRAM magnification boundary",[[1.07,.7,.30],[1.07,.7,.56],[3.77,.43,.09]]),
  cable("zoom-base","SRAM magnification boundary",[[1.4,1.13,.30],[1.4,1.13,.47],[3.77,1.93,.09]]),
  cable("memory-bus","Logical path to backing memory",[[5.94,2.04,.06],[6.14,2.26,.06],[6.14,3.57,.06],[6.07,3.72,.10]])];
 const scene:Scene={schema_version:1,style:"minimal-technical",duration_ms:steps.length*INTERVAL,panels:[{id:PAGE,kind:"mesh",stage:"explainer",label:"CPU package, magnified on-die L1 and separate DIMM"}],entities,
  beats:steps.map((s,i)=>({id:s.id,at_ms:i*INTERVAL,label:s.title,text:s.caption,focus:[...Object.keys(s.info.nodes),...(s.info.flows??[]).map(f=>f.id)]}))};
 const studio:Studio={version:1,nodes,links:{"zoom-top":{kind:"callout"},"zoom-base":{kind:"callout"},"cpu-bus":{kind:"logical"},"memory-bus":{kind:"logical"}},steps:Object.fromEntries(steps.map(s=>[s.id,s.info]))};
 scene.studio=studio;return {scene,studio};
}
