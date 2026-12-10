# Tactile Engineering Studio implementation plan

> **For agentic workers:** use superpowers:executing-plans; each box below has a checkable result.

**Goal:** Teach through tactile offline models without rewriting a course, guessing a subject, or spending CPU when nothing moves.

**Architecture:** Adapt `scene` data at render time; use authored appearances/focus and the player's existing sampled clock. Keep generic geometry and optional SVG/GL fallback. Provide a built-in two-mode cache lesson with explicit hardware/traffic/metrics, exposed from Learning; do not create or import sample user data.

**Tech stack:** Existing React 19, TypeScript, SVG and WebGL1, Node 24 and Vitest. No new package, remote model, font, HDR or postprocessing pass.

**Spec:** SPEC.md §§4.16, 11 and docs/CLASSROOM-SCENES.md; owner's Tactile Engineering Model brief, adapted to existing renderer.

1. [ ] Add RED model/markup tests for opt-in hardware mapping (never infer labels), equal-length path sampling/reverse flow, scene validity/safe vs miss routes and chart/geometry preservation. Snapshot actual failures before behavior exists.
2. [ ] Implement a stateless studio vocabulary and bounded procedural vector components in `apps/web/src/components/visuals/studio/`. Use it in the compulsory SVG explainer path, existing ISO colour map and lazy native mesh path. Keep accessible labels and existing IDs/keys; one clock, selection controls, no hidden background work; no invented packets in old lessons.
3. [ ] Add lazy Learning studio page, exact five source-authored steps for CPU cache hit/miss, keyboard/pointer inspection and deterministic telemetry. Exercise light/dark, direction, seek/stop/speed, stacked layouts, old generic shapes and both renderers; preserve actual GL triangle functionality.
4. [ ] Run focused tests, workspace typecheck/tests/production build and offline interaction smoke on a **temporary** workspace. Report measurements with environment/method, not assumed hardware FPS.
5. [ ] Stable packaging owned separately: explicitly run new-branch Windows/Ubuntu installed checks, compare current Candidate→1.0 upgrade and new install with original data/relaunch, confirm coexisting identities & old ports; no rename, new tag or claim of stable merely because online CI is green/skipped.

## Design revision: different subjects must have different forms
The owner rejected uniformly boxed equipment. Keep clock, teaching controls, inspection, projection and theme shared; silhouettes and layout belong to authored data. Prove this with two different real lesson assets, not extra named variants of a plinth.

- [ ] RED: CPU/SRAM/DIMM have distinct dimensions and directly authored, bounded primitive lists. No external URLs/scriptable geometry. A conceptual pointer lesson uses table slots and one literal pointer relation, not an electrical signal. Legacy visuals remain opt-in and unchanged.
- [ ] GREEN: author analogues for package / enlarged on-die cache / DIMM and a C stack pointer diagram; both use one SVG/GL draw path. Re-run unit and headless tests and compare legibility in dark/light/orbit. Retain an honest native release gate.
