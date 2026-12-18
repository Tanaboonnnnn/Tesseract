import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
const file=process.env.TESSERACT_FIXTURE_PROVIDER_STATE;
if(file) globalThis.fetch=async (input, init)=>{
  const req=new Request(input,init), u=new URL(req.url);
  assert.equal(u.origin,"https://www.googleapis.com","Mock package check forbids all other outbound fetches");
  assert.equal(req.headers.get("authorization"),"Bearer fixture-access-not-a-credential");
  const state=JSON.parse(readFileSync(file,"utf8"));
  const load=(body,status=200)=>Response.json(body,{status});
  if(req.method==="GET"&&u.pathname==="/calendar/v3/calendars/fixture-calendar") return load({id:"fixture-calendar"});
  if(req.method==="GET"&&u.pathname==="/calendar/v3/calendars/fixture-calendar/events") {
    const token=String(state.events.length);
    return load({items:u.searchParams.get("syncToken")===token?[]:state.events,nextSyncToken:token});
  }
  if(req.method==="POST"&&u.pathname==="/calendar/v3/calendars/fixture-calendar/events"){
    const body=await req.json();
    assert.equal(body.summary,"Synthetic extra calendar event");
    assert.equal(state.events.length,0,"No duplicate INSERT allowed");
    const g={...body,id:body.id??"legacy-fixture-id",updated:new Date().toISOString()};
    state.events.push(g);
    writeFileSync(file,JSON.stringify(state),{mode:0o600});
    return load(g);
  }
  throw new Error("Unexpected request in synthetic Calendar fixture");
};
