// Private packaged one-shot, not a network service. The native host supplies the stage
// path and keeps preview digests private. Never echo paths, record contents or raw errors.
import { desktopImport, ImportFailure, type ImportRequest } from "./desktop-import.ts";
try {
  if (process.argv.length!==2) throw new ImportFailure("BAD_REQUEST");
  const data:Buffer[]=[];let len=0;
  for await(const chunk of process.stdin){const b=Buffer.from(chunk);len+=b.length;if(len>64*1024)throw new ImportFailure("BAD_REQUEST");data.push(b);}
  let req:ImportRequest;
  try{req=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(data)));}catch{throw new ImportFailure("BAD_REQUEST");}
  const allowed=req?.op==="preview"?["op","sourcePath"]:["op","sourcePath","stagePath","expectedDigest","offlineConfirmed","sourceKind"];
  if(!req||Object.keys(req).some(k=>!allowed.includes(k)))throw new ImportFailure("BAD_REQUEST");
  process.stdout.write(JSON.stringify(desktopImport(req))+"\n");
}catch(e){
  process.stdout.write(JSON.stringify({ok:false,code:e instanceof ImportFailure?e.code:"IMPORT_FAILED",...(e instanceof ImportFailure&&e.count?{count:e.count}:{})})+"\n");
  process.exitCode=1;
}
