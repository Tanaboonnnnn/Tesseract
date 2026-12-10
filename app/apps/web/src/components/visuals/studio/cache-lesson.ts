import type { Scene } from "@tesseract/core";
import type { Flow, Status, StepInfo, Studio } from "./model.ts";

export type CacheMode="hit"|"miss";
const PAGE="board", INTERVAL=2500;
const node=(id:string,label:string,x:number,y:number,ap:NonNullable<Scene["entities"][number]["appearance"]>):Scene["entities"][number]=>({
 id,panel:PAGE,kind:"box",label,x,y,z:0,width:1.65,depth:1.2,height:.88,appearance:ap,label_offset:[0,-24],
});
const cable=(id:string,label:string,points:[number,number,number][]):Scene["entities"][number]=>({id,panel:PAGE,kind:"path",label,x:0,y:0,z:0,points});
const nodes:Studio["nodes"]={cpu:{variant:"client-edge",detail:"CPU • consumer of the requested word"},cache:{variant:"cache-module",detail:"L1 • tag and valid-bit check"},dram:{variant:"memory-cell",detail:"Main memory • backing store"}};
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
 const entities=[node("cpu","CPU",.35,1.2,"display"),node("cache","L1 cache",3.2,1.2,"slab"),node("dram","Main memory",6.15,2.5,"slab"),
  cable("cpu-bus","CPU / L1 link",[[2,1.8,.35],[3.2,1.8,.35]]),
  cable("memory-bus","Memory bus",[[4.85,1.8,.35],[5.28,1.8,.35],[5.44,1.86,.35],[5.5,2.02,.35],[5.5,2.87,.35],[5.57,3.04,.35],[5.73,3.1,.35],[6.15,3.1,.35]])];
 return {scene:{schema_version:1,style:"minimal-technical",duration_ms:steps.length*INTERVAL,panels:[{id:PAGE,kind:"mesh",stage:"explainer",label:"Cache-board model"}],entities,
  beats:steps.map((s,i)=>({id:s.id,at_ms:i*INTERVAL,label:s.title,text:s.caption,focus:[...Object.keys(s.info.nodes),...(s.info.flows??[]).map(f=>f.id)]}))},
  studio:{nodes,steps:Object.fromEntries(steps.map(s=>[s.id,s.info]))}};
}

