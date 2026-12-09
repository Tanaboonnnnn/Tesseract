// No external DNS, sockets, Funnel, or accounts: exercise RC pairing persistence across process boundaries.
import {strict as assert} from "node:assert";
import {spawnSync} from "node:child_process";
import {createHash, randomBytes} from "node:crypto";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {createPairing} from "../../../../app/apps/server/src/gemini/pairing.mjs";

const [mode,db]=process.argv.slice(2);
const issuer="https://gateway.invalid/tesseract-gemini", redirect="https://callback.invalid/test", resource=issuer+"/mcp";
if(mode==="pair"){
  const gateway=await createPairing({db,issuer,redirect});
  const {pin,client,secret}=await gateway.arm({manual:true});
  const verifier=randomBytes(32).toString("base64url");
  const challenge=createHash("sha256").update(verifier).digest("base64url");
  const code=await gateway.authorize({client,redirect,method:"S256",challenge,resource,state:"synthetic"},pin);
  const tokens=await gateway.exchange({client,secret,redirect,resource,code,verifier});
  // Inter-process pipe only; not retained on disk or emitted by the test runner.
  process.stdout.write(JSON.stringify({client,secret,tokens}));
} else if(mode==="resume"){
  const gateway=await createPairing({db,issuer,redirect});
  const input=[];for await(const chunk of process.stdin)input.push(chunk);
  const {client,secret,tokens}=JSON.parse(Buffer.concat(input));
  assert.equal(await gateway.canResume(),true);
  const params={client,secret,token:tokens.refresh_token,resource};
  const rotated=await gateway.refresh(params);
  await assert.rejects(gateway.refresh(params));
  assert.equal(await gateway.verify(tokens.access_token),false);
  assert.equal(await gateway.verify(rotated.access_token),true);
  await gateway.revoke();
  assert.equal(await gateway.canResume(),false);
} else {
  const dir=await mkdtemp(join(tmpdir(),"Tesseract ทดสอบ "));
  try{
    const child=(m,input)=>spawnSync(process.execPath,[fileURLToPath(import.meta.url),m,join(dir,"pairing.json")],{input,timeout:5000,encoding:"utf8",env:{HOME:dir,USERPROFILE:dir,...(process.env.SystemRoot?{SystemRoot:process.env.SystemRoot}:{})}});
    const a=child("pair");assert.equal(a.status,0,a.stderr);
    const b=child("resume",a.stdout);assert.equal(b.status,0,b.stderr);
    console.log("PASS isolated Gemini pairing: distinct processes, persistent state, refresh rotation, revocation");
  }finally{await rm(dir,{force:true,recursive:true});}
}
