import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

const appConfig={
  installed:{client_id:"12345-demo.apps.googleusercontent.com",client_secret:"public-test-value"},
  picker:{apiKey:"AIza"+"A".repeat(35), projectNumber:"12345"}
};

test("only an explicit, well-formed public installed app identity may be embedded", async () => {
  const mod = await import("./drive-build.ts").catch(()=>null);
  assert.ok(mod?.driveBuildDefines, "the packager must validate Drive configuration before esbuild");
  assert.deepEqual(mod.driveBuildDefines({}),{__TESSERACT_BUILTIN_DRIVE_CONFIG__:"null"});
  for(const unsafe of ["not-json-DONOTPRINT", JSON.stringify({...appConfig,refresh_token:"DONOTPRINT"}),
      JSON.stringify({...appConfig,installed:{...appConfig.installed,access_token:"DONOTPRINT"}}),
      JSON.stringify({...appConfig,installed:{...appConfig.installed,client_id:"12346-demo.apps.googleusercontent.com"}}),
      JSON.stringify({web:appConfig.installed,picker:appConfig.picker}), "[]", " ", "null"]) {
    assert.throws(()=>mod.driveBuildDefines({TESSERACT_PUBLIC_DRIVE_CONFIG:unsafe}),
        (err:unknown)=>err instanceof Error && !err.message.includes("DONOTPRINT") && /public Drive/.test(err.message));
  }
  const define=mod.driveBuildDefines({TESSERACT_PUBLIC_DRIVE_CONFIG:JSON.stringify(appConfig)});
  const result=await build({stdin:{contents:"export default __TESSERACT_BUILTIN_DRIVE_CONFIG__;",resolveDir:process.cwd()},
    write:false,define,platform:"node",format:"esm",bundle:true});
  const encoded=Buffer.from(result.outputFiles[0]!.text).toString("base64");
  assert.deepEqual((await import("data:text/javascript;base64,"+encoded)).default,appConfig);
});
