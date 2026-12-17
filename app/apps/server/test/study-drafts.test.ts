import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveDataDir, Store } from "@tesseract/core";
import { afterEach, describe, expect, it } from "vitest";
import { createApp, type AppOptions } from "../src/app.ts";

const HOST = "localhost:4320";
const quiz = "/api/quizzes/2026-11-23-kubernetes-deployments";
const course = "/api/classroom/published/course-fixture";
const roots: string[] = [];
function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), "tesseract-draft-http-"));
  roots.push(dataDir);
  cpSync(resolveDataDir(), dataDir, { recursive: true });
  return (options: Partial<AppOptions> = {}) => {
    const store = new Store({ dataDir, agent: "web-ui", now: () => new Date(2026, 10, 23, 12, 0, 0) });
    const api = createApp(store, { allowedHosts:[HOST], remoteAddress: () => "127.0.0.1", ...options });
    return (path: string, body?: unknown, method = body === undefined ? "GET" : "PUT", extra: Record<string,string> = {}) =>
      api.request(path, {method, headers: {host: HOST, "content-type": "application/json", ...extra},
        ...(body === undefined ? {} : {body: JSON.stringify(body)})});
  };
}
afterEach(() => { for (const dataDir of roots.splice(0)) rmSync(dataDir, {recursive:true, force:true}); });

describe("study drafts over the paired API", () => {
  it("restores incomplete answers with their cursor across reopen, never grades a save or resurrects a clear", async () => {
    const reopen = setup(), req = reopen(), path = quiz+"/draft";
    const first = await req(path);
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toMatch(/no-store/);
    const initial = await first.json();
    expect(initial).toEqual({revision:expect.any(String),token:null,index:null,answers:[null,null,null,null]});
    const draft = {...initial,index:2,answers:[0,null,1,null]};
    const saved = await (await req(path,draft)).json();
    expect(saved).toEqual({...draft,token:expect.any(String)});
    expect(await (await reopen()(path)).json()).toEqual(saved);
    expect(await (await setup()()(path)).json()).toEqual(initial);
    const info = await (await req(quiz)).json();
    expect(info.status).not.toBe("done");
    expect(info.questions[0]).not.toHaveProperty("answer");
    const changed = await (await req(path,{...saved,index:3})).json();
    expect((await req(path,{...saved,index:1})).status).toBe(409);
    const cleared = await (await req(path,{...initial,token:changed.token,clear:true})).json();
    expect(cleared).toEqual({...initial,token:expect.any(String)});
    expect(cleared.token).not.toBe(changed.token);
    expect((await req(path,{...changed,index:1})).status).toBe(409);
    expect((await req(quiz+"/submit",{answers:[1,1,0,1],draftToken:changed.token,draftRevision:changed.revision},"POST")).status).toBe(409);
    const ready = await (await req(path,{...cleared,index:3,answers:[1,1,0,1]})).json();
    const submission = {answers:ready.answers,draftToken:ready.token,draftRevision:ready.revision};
    expect((await req(quiz+"/submit",submission,"POST")).status).toBe(200);
    expect((await req(quiz+"/submit",submission,"POST")).status).toBe(409);
    expect((await req(path,ready)).status).toBe(409);
    expect((await (await req(quiz)).json()).status).toBe("done");
  });

  it("keeps unsent lesson answers separate from graded attempts, scoped by published revision", async () => {
    const reopen = setup(), req = reopen();
    const bundle = {
      schema_version:1, course_id:"course-fixture", title:"Draft fixture", language:"en",
      sources:[{id:"src",title:"Example",url:"https://example.org",accessed_on:"2026-11-25",rights:"reference-only",summary:"Fixture"}],
      lessons:[{id:"lesson",title:"Test lesson",objective:"Draft",source_ids:["src"],
        blocks:[{type:"text",markdown:"Fixture text"}], questions:["q","r"].map(id=>({id,type:"single",prompt:"Pick",choices:["A","B"],correct:[0],explanation:"Protected answer."}))}]
    };
    const file = {format:"json",contents:Buffer.from(JSON.stringify(bundle)).toString("base64"),confirm:true,request_id:"draft-fixture"};
    const staged = await req("/api/classroom/import",file,"POST");
    expect(staged.status).toBe(201);
    const revision = (await staged.json()).revision_id;
    expect((await req("/api/classroom/drafts/"+revision+"/publish",{},"POST")).status).toBe(200);
    const path = course+"/draft?revision="+revision+"&lesson=lesson";
    const first = await req(path);
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toMatch(/no-store/);
    const initial = await first.json();
    expect(initial).toEqual({revision,lesson:"lesson",token:null,index:null,answers:{}});
    const draft = {...initial,index:1,answers:{q:[1],r:[0]}};
    const saved = await (await req(path,draft)).json();
    expect(saved).toEqual({...draft,token:expect.any(String)});
    expect(await (await reopen()(path)).json()).toEqual(saved);
    expect(await (await req(course+"/attempts")).json()).toEqual([]);
    expect((await req(path,{...saved,revision:"old"})).status).toBe(409);
    expect((await req(course+"/draft?lesson=lesson")).status).toBe(400);
    const attempt = {revision_id:revision,attempt_id:"attempt-fixture",lesson_id:"lesson",question_id:"q",answer:[1],draftToken:saved.token,draftRevision:revision};
    expect((await req(course+"/attempts",attempt,"POST")).status).toBe(201);
    expect((await req(course+"/attempts",attempt,"POST")).status).toBe(201);
    expect(await (await req(course+"/attempts")).json()).toHaveLength(1);
    expect((await (await reopen()(path)).json()).answers).toEqual({r:[0]});
    expect((await req(path,saved)).status).toBe(409);
  });

  it("enforces preview, pairing, JSON and size boundaries on private drafts", async () => {
    const reopen = setup(), path = quiz+"/draft", local = reopen();
    const remote = reopen({remoteAddress:()=>"192.168.1.4", token:"test-only"});
    expect((await remote(path)).status).toBe(401);
    expect((await remote(path,{})).status).toBe(401);
    expect((await remote(path,undefined,"GET",{authorization:"Bearer test-only"})).status).toBe(200);
    expect((await reopen({recoveryPreview:true})(path,{})).status).toBe(403);
    expect((await local(path,{},"PUT",{origin:"https://elsewhere.example"})).status).toBe(403);
    expect((await local(path,{},"PUT",{"content-type":"text/plain"})).status).toBe(415);
    expect((await local(path,{answers:["x".repeat(1024*1024)]})).status).toBe(413);
    expect((await local(path,{})).status).toBe(400);
  });
});
