# Studio: the 1.0 visual engine

From **Learning → Open the 3D cache lab**, switch between two read-only examples. Neither is inserted into your workspace.

- **CPU cache:** a cutaway processor package, a magnified piece of its on-die L1 SRAM (not a separate device or to scale), and a long DIMM with a keyed edge/contacts. Choose a hit or miss and step through the request, tag check, and return. Dotted links are logical transfers, not physical cables.
- **C pointers:** folded index-card shapes, memory slots and a single directed address relation; no hardware chassis or traffic lights. Comparing `p = &a` with `p = &b` shows what the pointer stores and the value that `*p` reads. The pictured four-byte integer layout is an example, not a guarantee of C.
- Inspect parts with pointer/touch or the labeled keyboard buttons. Choose **Orbit in 3D** for a real, optional WebGL renderer. If graphics are unavailable or the context is lost, the orthographic SVG view retains the same timeline and selected step. These projected diagrams are not photographs or scans.

## The model belongs to the lesson

Both built-ins use one sampled lesson clock, including step, scrub, speed, focus, motion and theme changes. The camera, controls and a small set of material roles are shared, **not the silhouette**. Each lesson authors local dimensions, part composition, label anchors, relations and reading for each step. The projections use the same part and relation declarations. No network model, HDR map, shader input, compulsory bloom, CDN or video export is needed.

`app/apps/web/src/components/visuals/studio/` contains examples the app team can edit: `authored-forms.ts` (form declarations), `cache-lesson.ts` and `pointer-lesson.ts` (lesson layout/relations), `form.ts` (validation), and `outline.ts` (deterministic triangulation). Each form contains:

| Field | Meaning |
|---|---|
| `id`, `anchor` | Local reusable shape ID and normalized XYZ label anchor. |
| `parts[].at/size` | Lower corner and extents in a normalized cube; the scene provides actual width/depth/height. |
| `shape`, `role` | Box, beveled rectangle, cylinder, or an editable extruded contour; palette roles for paper/ink/wood, silicon/substrate/contacts, or neutral finishes. Signals are optional, never implied. |
| `outline` | For a profile only: a simple counterclockwise polygon with 3–24 local points in [0,1]. A concave notch is real negative space in SVG and the WebGL mesh. Crossing, degenerate, duplicate, clockwise, or out-of-range profiles are refused. No holes/CSG or external materials. |

A form may have up to 96 parts. A studio board has at most 8 nodes, 256 total parts and 1,024 authored profile vertices (including repeated instances). Shapes are validated/frozen once and GPU geometry is cached for the active renderer. Compose arrays or reuse a recipe; no compulsory device preset or subject-name matching. **Any lesson author, including an AI author, may provide this data in an external course. No app rebuild or in-app 3D editor is required.** A camera can orbit/zoom on true 3D, or use Front / Side / Top / Three-quarter / Home; a chart or flat diagram does not get a fake orbit control.

### Add your own illustration (เจ้าของคอร์สหรือ AI ผู้เขียนทำได้)

1. Ask the connected model for `classroom_format({include_scene_schema:true})`. It returns the machine-readable scene schema, a valid ordinary scene, a small Studio example, and author instructions. For a full editable file, copy [the FIFO model course](../app/fixtures/studio-queue-course.json). It uses a paper rail and round token, not a preset device. Customize its IDs, explanatory text, learning question, shape proportions, polygon, layout and tracks.
2. The optional `lessons[].blocks[].visual.data.studio` uses `version:1` and requires a genuine `mesh` panel with `stage:"explainer"`. Its `nodes` keys match authored scene boxes; each has `form` and plain-text `detail`. `steps` keys match scene beat IDs. Each contains `nodes` (per-node state and plain-text reading), `telemetry`, and optionally `flows` bound to a distinct focused wire/logical path. `links` keys match paths, with `wire`, `logical`, `pointer`, or `callout` semantics. Pointer/callout paths aren't traffic. Geometry cannot request URLs, scripts or shaders. Declare a position track if you're sending a new MCP lesson; decorating a static object or changing opacity alone does not satisfy the motion policy.
3. Call `validate_course_visual({scene: <visual.data>})` for read-only preflight; `submit_course_draft` stages an accepted v2 course. Only its owner publishes. Alternatively save a v1/v2 content manifest as `course.json`, use **Learning → Import course → Course file → Save draft for review**, then open the draft and inspect it. Invalid geometry fails validation before a revision is written. The usual 256 KiB course/package budget remains.
4. **Download course.json** in the local draft/current revision to edit or transfer its authored content, including its answer keys; it does not export answers from learners, progress, credentials, or the full workspace. Another current app can import it. Old files without Studio remain intact; clients older than this release do not understand a *new* Studio course, so keep an earlier version when sharing with those clients.

**สั้น ๆ:** ให้ AI ออกแบบรูปร่างตามเนื้อหาบท แล้วส่ง JSON ให้แอปวาด อยากเพิ่มบทถัดไปก็สร้างไฟล์คอร์สหรือส่งร่างผ่าน MCP ไม่ต้องแก้โค้ดหรือติดตั้งแอปใหม่

## Existing courses

- No authoring schema, existing JSON, published revision, course content, learner progress, gateway, or checksum is rewritten.
- Published explainer stages keep **Original** by default. An explicitly tagged display/rack/splitter can be previewed in **Studio**. Its positions, paths, old colors, focus, fault, time and labels stay authoritative, including a splitter's fork symbol. Old tabletop/upright scenes retain the original WebGL presentation; hardware materials can be previewed when explicitly tagged.
- Plots, charts, generic/slab solids, physics/electrical symbols and embedded legacy content are not reinterpreted. The ISO catalogue retains its route, view hints, opacity, cutaways and semantic colors; neutral material shading is refreshed. No traffic, reverse transitions or metrics are inferred. A generic cube labeled “router” remains a cube.
- Reduced motion shows the instructional state without requiring continuous movement. Status readings and pointer direction have non-color cues.

## Reproduce the evidence

From `app/`: `npm ci`, `npm run typecheck`, `npm test`, `npm run build:desktop`. With local Playwright Core and Chromium, set `TESSERACT_PLAYWRIGHT_ENTRY` (absolute index.mjs), `TESSERACT_CHROMIUM` (browser binary), and optionally `TESSERACT_STUDIO_EVIDENCE` (screenshot output), then run `node scripts/tactile-studio-smoke.ts`. The script creates a disposable synthetic SQLite fixture; it does not open a real user's profile. Run `node scripts/studio-manifest-smoke.mjs` with the same variables to additionally freeze the byte hashes of already built frontend/backend artifacts, generate a one-off external shape, import, restart the sidecar, export this one revision and reimport it in a second clean profile.

Stable release gates are separate: both native installed builds; Candidate-to-stable upgrade retaining data; staged server/MCP; paired frame-time and memory comparisons on equivalent scenes and runners. This browser test, or an idle working set from a personal PC, cannot establish an installer upgrade result or a GTX 1650 frame rate.
