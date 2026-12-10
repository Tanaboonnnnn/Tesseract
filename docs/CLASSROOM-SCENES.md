# Classroom motion scenes (v1)

A scene is an English UI with author-supplied labels and lesson copy in any language. It is a typed data block, not HTML; diagrams, plots and inspect panels share a single clock. Choose one observable teaching point per beat, explain why the state changed, and give readable fallback text. Do not imitate a UI from a fixed subject template.

New and revised MCP drafts use the orthographic 3D `explainer` stage for instructional illustrations. The 2D exception is a typed `chart` or `plot` with labeled axes and a quantitative series or function. Existing scenes and local imports keep their compatibility.

For model-designed scene shapes, see [Studio model authoring](TACTILE-STUDIO.md#add-your-own-illustration-เจ้าของคอร์สหรือ-ai-ผู้เขียนทำได้). No app rebuild is needed; old scenes are unchanged.

1. Ask MCP `classroom_format` with `include_scene_schema: true` for the input contract and an example.
2. Use stable IDs, a single explainer stage, and positive solid dimensions. Animate a visible object in world X, Y, or Z for at least 300 ms between meaningful positions. A control cannot conflict with its animated track. Turn on `loop` only for a genuinely repeating process.
3. Use labeled `chart` or `plot` for quantitative data or functions, not a scene with a flat diagram. Formulas and brief definitions can accompany the graphic in the lesson text.
4. Pass the scene's `data` as `scene` to `validate_course_visual`. It checks structure, references, stage, and spatial motion without writing. It cannot verify the explanation or source claims.
5. Stage the validated block via the existing draft flow and current revision anchor. Preview before the owner publishes. Use direct references and text fallbacks. There is no execution or publish tool in the new flow. Never retry an uncertain write without checking the original request ID.
6. Autoplay is local to each learner browser. Only one visible scene plays, it stops off-screen, and reduced motion disables automatic playback. App styles supply the colors and controls; no custom CSS, HTML, remote media, or script is accepted in the scene.

Legacy (and manually imported) scenes can still use flat diagram, plot, or inspect panels. Their optional upright or tabletop mesh supports depth-buffered 3D spheres and boxes with camera controls. Opening a 3D view is explicit; a 2D drawing and named selectable objects remain available without WebGL. It does not load external models.

Development fixtures in `app/fixtures/motion` use synthetic teaching data, not live classroom content.

## Inline lessons and pacing

Place a text block, then a scene, then the next text block in the course's existing block array. If the lesson has a scene, Learn keeps this ordering and does not pull all visuals into a gallery. For an inline data lesson without a scene, choose `layout: "inline"` and use a labeled chart or plot. Put equations in the reading text when they accompany an illustration. Older lessons that do not request inline layout and have no scene keep their existing layout. Include a sentence introducing what to look at and a follow-up explaining what the learner saw.

Use the default linear timeline for data. A track may opt into `step` for a real state change or `ease-in-out` for a purely illustrative motion. Do not change measured data to make it look smoother. Off-screen and reduced-motion behavior still applies.

### A shared visual standard, not a fixed shape

Keep the learner in the lesson: establish the idea and a prediction in prose, put the explanatory image next to that idea, and follow it with an interpretation or self-check. The scene is not a replacement for the text. Use the course's language for labels, legend, step captions, and fallback copy.

Prefer a quiet stage, readable labels close to their subject, semantically distinct colors, one focal change per step, and compact playback. A network can use equipment, a physics lesson can use actual spatial primitives, and a graph can remain flat. Use depth to explain the topic, not as decoration. Do not reuse a network rack's shape in unrelated subjects.

A mesh panel may use `path` with the same bounded XY points as a diagram; use its `z` to place that path on a plane. Both renderers share the same entities, timeline, seek position, and captions. Optional scene `legend` entries are plain label/tone pairs. Optional box `appearance` values `equipment-rack` and `display` draw simple equipment details without external assets. These additions do not change old scenes. The Load Balancing fixture is the reference for coordinating paths and counter-flow, not a subject-specific runtime.

The shared 3D presentation follows the user's Smooth Explainer reference: stable readable framing, purposeful short motion, softly settling camera, clear objects and paths, and progress explained in the nearby lesson. The Load Balancing and depth-marker fixtures deliberately use different shapes and subject matter. In a legacy WebGL mesh panel, the third coordinate of an optional XYZ path point is absolute at a path entity z of 50; changing the path's z moves the whole path. The 2D fallback projects XY only. The camera is presentation state and does not move model entities or change the lesson timeline.

For a mesh, optional legacy stage tabletop places the illustration on a world-space plane with a camera-relative grid, suitable for systems, machines or layouts. Keep upright (the default) where vertical or oblique spatial motion is the teaching point. Both stages retain document-localized controls and one narrator caption; avoid saturated whole-object flashes or stacking extra cards around playback.
# Native orthographic explainer

Use the existing validated course scene, timeline and Learning page rather than
importing the demo HTML. `mesh.stage: "explainer"` is the standard for new MCP Classroom illustrations. Existing scenes and actual
workspace course revisions are unchanged.
Orthographic projection and the shared light/dark palette are fixed. A team can
change the objects, their positions, routes, captions and steps with data alone.

For this stage, `x`, `y`, `z` are world units; boxes have width on X, depth on Y,
and height on Z. Treat the origin of a box as its lower back corner. Prefer
whole or half grid positions. A path's points are relative to its origin.
A `point` draws a traveling token; `circle` is a cylinder with a centered
origin and width as its diameter. The existing `tracks` animate the position.
Keep every animated token on its route by reusing all route corners in its
position keyframes. Use `focus` to activate a path; `fault` names one solid.
`label_offset` shifts the leader endpoint from its anchor in viewBox pixels.
Keep label nouns short and avoid overlap. The fixture pair exercises the same
drawing code with contrasting subjects; they are not shipped as user courses.

Verification: validate both fixtures with the exact runtime schema; reject
pre-existing executable content and invalid fault targets. Use the isolated
Learning preview fixture to inspect actual route/packet motion, the fault and
reroute, light/dark and narrow behavior. Run typecheck, tests, and desktop build.
