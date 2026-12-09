# Prototype evidence — 2026-12-09

Approved architecture: Portable Node 24 + ESM (GitHub #3). Local branch: prototype/tauri-v2-sidecar; base: v0.6.8-rc.3 / e88e38e4c77f91ced04751760a09fcb0b5fa51d8. Gemini source remains in the RC-based tree. No package was released or pushed.

| Layer | Observed result |
| --- | --- |
| Existing workspaces | Typecheck passed; npm test 345 passed, 2 skipped on Debian x64; included a new isolated packaged MCP path test. |
| Runtime staging | Official Node 24.22.3 archive checksum verified; real Vite build; ESM server, stdio and shared chunks. |
| Packaged backend | 9/9: empty PATH, Thai/spaced fixture paths, exact session and assets, Classroom SQLite draft persistence, authenticated HTTP MCP, independent stdio, EOF cleanup and foreign listener untouched. |
| Launcher | Debian fixture 6/6: Quit, EOF, direct launcher crash, forced fallback, terminate the owned launcher group, protocol-only stdio. Real staged launcher also exercised exact session and clean Quit. Windows x86_64-pc-windows-msvc launcher cargo check passed, not executed. |
| Integration | Offline fixtures passed Calendar PKCE/state/loopback, Gemini token state across processes and the original gateway reconnect flow, plus Local MCP HTTP. No live credentials, provider sign-in or Funnel changes. |
| Shell | Native Debian debug build; 4/4 Rust unit tests, including identity, fixture admission/separation and safe new-window URL admission. Actual visible native UI was not exercised in the available display environment. |
| Target desktops | **Not tested** on Windows 11 WebView2 or Ubuntu WebKitGTK. 3D/ISO, palettes, visible opacity, actual end-to-end sign-in, restart persistence through the GUI, and native teardown all need acceptance. No final installer bytes or WebView idle figures. |

Single final staged backend run on Debian 13 x64 (no WebView): first process launch to exact session 206 ms; restart 375 ms. These are fresh process starts on a warm filesystem, not OS cold launches. At five idle seconds, separate RSS samples were 100,644 KiB server and 84,980 KiB stdio; RSS records are not additive unique memory. Logical staging bytes: Node 127,049,840; backend 2,187,278; web 4,147,058; notices 2,153; launcher 617,032. Separately, Debian debug shell 22,702,720 bytes, unstripped. None of these is an installer delta.

Review changes: fail closed on wrong launch/session or backend death, bound shutdown to an owned handle, detach Linux guardian from the launcher's terminal group, never kill by a PID sourced from a fixture file, isolate environment and disallow overlapping workspace/profile fixture paths. On Linux, deliberate guardian termination is not a general cgroup guarantee for already-spawned grandchildren. The Calendar popup receives a constrained system-browser handoff; only the URL admission rules have been verified here. Native opacity is a startup flag, not the old slider wired into Tauri. Keep #5 open.
