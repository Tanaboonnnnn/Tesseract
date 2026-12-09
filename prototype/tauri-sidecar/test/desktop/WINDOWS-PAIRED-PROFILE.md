# Candidate package and responsiveness comparison

`Windows paired installer profile (diagnostic)` runs separately **after** the correctness matrix on a new Windows Server runner. It needs no credentials, data, PC access, publish permission, or access to an existing Windows installation. It downloads the exact released unsigned Preview (27,644,910 bytes and the SHA-256 pinned in the runner script) and the **same tested** Candidate artifact from the current GitHub run. Both SHA-256 values are rechecked before opening the installers.

The JSON report contains:

- Compressed setup bytes and exact installer SHA, installed regular-file bytes by native launcher/shell, bundled Node, backend, web, license/provenance, and other components. Separate persistent state is not counted as installed package.
- One fresh-profile paired launch and five alternating-order paired restarts; each app closes normally before its counterpart starts. These are not computer-cold starts or cold filesystem-cache measurements. Preview always recreates its temporary profile; Candidate keeps a private profile by design.
- API readiness, top-level native window availability, and rendered Home accessibility markers as **three separate timings**. The Home marker occurs only after overview content is available (not the splash/window). When Windows accessibility is unavailable for any pair, Home is not measured comparably. It does not prove physical display timing, an interaction initiated by the user, GPU throughput, or FPS.
- Attributed process working sets and private working sets (where Windows exposes the latter), after a five-second idle period. These are split by shell, launcher/guardian, owned bundled Node, WebView2 and other owned descendants. Raw working sets can contain shared pages. No actual MCP client, Calendar, or public Gemini traffic is present.

The diagnostics job may be skipped/fail without rewriting installer evidence or blocking the separate correctness gate. Never infer Windows 11 client or hardware performance from hosted Server alone. Functional visual-scene QA is separate and does not produce an FPS claim.

## Baseline payload audit

A local Linux x64 staging on Node 24.22.3 contained 133,389,190 bytes: a single verified Node executable (126,891,984 bytes, about 95.1%), 2,189,648 bytes of backend, 4,147,549 bytes of web payload, and licenses/provenance. These are **not** final Windows installed or compressed setup sizes. The 1.61 MB of vendor charting libraries serve offline classroom visuals; they are not removable extras. Typeface assets include Thai and legacy-format compatibility; removing them is not justified by timing evidence. The Vite build manifest is an internal analysis input; excluding ~25 KB alone would not materially shrink the package. There is no reason to remove runtime assets or license material just to change a headline figure.
