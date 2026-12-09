// Real loopback callback and persistence; synthetic offline exchange. Never follows the consent URL.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startAuth, loadToken } from "../../../../app/packages/gcal/src/oauth.ts";
import { googlePaths, writeJson } from "../../../../app/packages/gcal/src/files.ts";

test("Calendar desktop PKCE: accept valid loopback, persist token; reject invalid state", {timeout: 12000}, async t=>{
  const dir=await mkdtemp(join(tmpdir(),"Tesseract ทดสอบ "));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const paths=googlePaths(dir);
  writeJson(paths.client,{installed:{client_id:"fixture",client_secret:"fixture-only"}});
  for(const valid of [false,true]){
    let calls=0, consent;
    const pending=await startAuth(paths,async(url, opts)=>{
      calls++;
      assert.equal(url,"https://oauth2.googleapis.com/token");
      const form=opts.body;
      assert.equal(form.get("code"),"fixture-code");
      assert.equal(form.get("redirect_uri"),consent.searchParams.get("redirect_uri"));
      assert.equal(createHash("sha256").update(form.get("code_verifier")).digest("base64url"),consent.searchParams.get("code_challenge"));
      return Response.json({access_token:"fixture-a",refresh_token:"fixture-r",expires_in:3600});
    });
    try {
      consent=new URL(pending.url);
      assert.equal(consent.searchParams.get("code_challenge_method"),"S256");
      const cb=new URL(consent.searchParams.get("redirect_uri"));
      assert.equal(cb.origin,"http://127.0.0.1:"+cb.port);
      cb.search=new URLSearchParams({code:"fixture-code",state:valid?consent.searchParams.get("state"):"invalid"});
      const response=await fetch(cb,{redirect:"error",signal:AbortSignal.timeout(4000)});
      await response.text();
      assert.equal(response.status,valid?200:400);
      if(valid) await pending.done; else await assert.rejects(pending.done,/State mismatch/);
      assert.equal(calls,valid?1:0);
      assert.equal(loadToken(paths)?.refresh_token,valid?"fixture-r":undefined);
    } finally {pending.cancel();}
  }
});
