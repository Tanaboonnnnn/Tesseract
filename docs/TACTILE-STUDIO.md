# Tactile Studio | visual engine for the 1.0 release branch

**Try it:** Learning → **Open the 3D cache lab**. The built-in lab is read-only and is not inserted into the workspace. Compare a hit to a miss, select a stage, change speed, or inspect a part. The green/blue/amber indicators are accompanied by words. For interactive true WebGL select **Orbit in 3D**. If the graphics context is unavailable or lost, the explanatory orthographic view continues at the same step.

## What changes for existing courses

- No authoring schema, existing JSON, published revision, image, storage, learner progress, gateway, or checksum is rewritten. A new video need not be exported. Only a presentation is adapted.
- Published explainer stages keep **Original** by default. An explicitly tagged display/rack/splitter can be previewed in **Studio**. Baked-in positions, paths, focus, fault, time and labels remain authoritative. A name like “memory” on an untagged cube is not machine-readable author intent. A splitter keeps its fork symbol. Existing tabletop/upright scenes retain an optional WebGL viewer and its original presentation; explicitly tagged hardware can turn Studio surfaces on.
- Plots, charts, generic solids (including slabs), physics/electrical symbols and embedded legacy content are not reinterpreted. The ISO catalogue retains its original routing, view hints, opacity, cutaways and semantic colors; only its neutral materials change. Existing SVG is not mislabeled as a WebGL render.
- Six procedural hardware silhouettes, studio surface shades and explicit per-beat signal/metric annotations serve the bundled cache lesson. This is an internal typed authoring interface, **not an expanded external MCP/import schema.** New data-driven annotations or arbitrary conversions require a separately reviewed additive authoring contract. No signal traffic, reverse transitions, or metrics are inferred for old material.
- A single sampled lesson clock drives the step, scrubber and packets. CSS/GL material updates do not restart the player. Studio signal motion uses imperative transforms/draws subscribed to that clock, while the readout is throttled. The lab uses fixed framing, no network model assets, no external HDR and no compositor/bloom dependency. The non-photoreal ground contact and directional material lighting are procedural, not ray-traced.

## Reproduce the evidence

From `app/`: `npm ci`, `npm run typecheck`, `npm test`, `npm run build:desktop`. With a local Playwright Core and Chromium available, run `node scripts/tactile-studio-smoke.ts` after setting `TESSERACT_PLAYWRIGHT_ENTRY` (absolute index.mjs), `TESSERACT_CHROMIUM` (binary); optionally `TESSERACT_STUDIO_EVIDENCE` (screenshots). The script creates and disposes of an isolated SQLite fixture.

Before stable release: run both actual native installer jobs on their target OS, Candidate-to-stable/rollback with retained data and safe process ownership, staged server/MCP checks, and paired frame-time and memory benchmarks on equivalent scenes and runners. A browser-only smoke pass or a measured desktop idle working set is **not** a packaged upgrade or a GTX 1650 frame-rate result.
