import "../../../../app/scripts/drive-google-fixture.mjs";
import { readFileSync, writeFileSync, existsSync } from "node:fs";

const syntheticFetch=globalThis.fetch;
let dropped=false;
globalThis.fetch=async(input,options={})=>{
  const variant=readFileSync("synthetic-mode.txt","ascii"), url=new URL(input);
  if(variant==="offline")throw new TypeError("Synthetic offline");
  if(variant==="grant-revoked" && url.href==="https://oauth2.googleapis.com/token" &&
    new URLSearchParams(options?.body).get("grant_type")==="refresh_token")
    return Response.json({error:"invalid_grant"},{status:400});
  const reply=await syntheticFetch(input,options); // never forward to real Google
  if(!reply.ok) return reply;
  const field="pending-fixture-object.txt";
  if((options.method??"GET")==="PUT" && variant==="hide-new"){
    const meta=await reply.clone().json();
    if(meta.name?.endsWith(".json")) writeFileSync(field,meta.id,{mode:0o600});
  }
  if((options.method??"GET")!=="GET"||url.pathname!=="/drive/v3/files"||
    !(url.searchParams.get("q")??"").includes("in parents"))return reply;
  const {files}=await reply.clone().json();const manifest=files.find(f=>f.name.endsWith(".json"));
  const blob=files.find(f=>!f.name.endsWith(".json"));
  if(variant==="hide-new"&&existsSync(field)){
    const id=readFileSync(field,"utf8");return Response.json({files:files.filter(f=>f.id!==id)});
  }
  if(manifest&&blob&&variant==="lag-one-post-blob"&&!dropped){
    dropped=true;return Response.json({files:files.filter(f=>f.id!==blob.id)});
  }
  if(manifest&&variant==="lag-one-manifest"&&!dropped){
    dropped=true;return Response.json({files:files.filter(f=>f!==manifest)});
  }
  if(blob&&variant==="wrong-present-size"){blob.size=String(Number(blob.size)+1);return Response.json({files});}
  return reply;
};
