import { build } from "esbuild";
import { driveBuildDefines } from "./drive-build.ts";

await build({
  entryPoints: ["apps/server/src/main.ts"],
  bundle: true, platform: "node", format: "esm", target: "node22", splitting: true,
  outdir: "apps/server/dist", entryNames: "server", chunkNames: "chunk-[hash]",
  outExtension: { ".js": ".mjs" }, logLevel: "warning",
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  define: driveBuildDefines()
});
