# Tesseract sidecar proof (#5)

Base: tag v0.6.8-rc.3 at e88e38e4c77f91ced04751760a09fcb0b5fa51d8. This is a disposable prototype, not a migration tool or a production update. The isolated Windows x64 Preview installer is covered by the [Preview installation and restart instructions](../../docs/RELEASE-WINDOWS-PREVIEW.md). Keep the original app and its shortcuts running normally; do not test at a port they already own. The native shell and its managed server are separate from any external client-owned stdio session.

## Build locally on the target OS (x64)

Use Rust and the Tauri v2 native prerequisites for your platform. Node.js 24 and npm are **build-time only**. From the repository root:

```text
cd app
npm ci
cd ..
node prototype/tauri-sidecar/stage.mjs
cargo build --locked --manifest-path prototype/tauri-sidecar/src-tauri/Cargo.toml
cargo test --locked --manifest-path prototype/tauri-sidecar/src-tauri/Cargo.toml
```

On Windows PowerShell, use `npm.cmd ci` if PowerShell does not allow the npm shim. The staging script verifies the official runtime archive against its pinned digest. If direct Node download is blocked, download that version from nodejs.org and pass `stage.mjs --archive <absolute path>`; the same verification still runs. Staging writes only build outputs in this checkout. Do not publish raw staging output. Only the exact tested Windows Preview setup file and checksum are candidates for a separate pre-release. Before production distribution, review dependency notices and OS-specific signing/update requirements.

For a developer build, keep the **whole native output directory** together (shell, sibling launcher and the resource directory `p5/`). Check the resource layout after building; copying the shell executable alone does not work. This proof does not make an AppImage mount path a persistent external MCP command.

## Test with fixtures only

Point `--data` and `--profile-dir` at **disjoint absolute test directories**. For a reusable workspace copied from a fixture, add an empty `.tesseract-prototype-workspace` marker to that copy and reuse the same test profile on restarts. Never mark or select your real data, home, or profile. With no arguments, the shell creates disposable paths. To avoid collision with an existing desktop session, use an unused port such as 14320 and only use 4320 in an isolated machine where it is free. Don't enable a live Tailscale Funnel or sign in with real credentials in these tests.

```text
tesseract-prototype[.exe] --data "<test copy>" --profile-dir "<separate test profile>" --port 14320 --opacity 100
```

The launcher has two modes; the server is normally owned by the shell. Independent local MCP clients can run the launcher with an explicit installed resource root and marked-off test data root: Use a disposable OS account or isolated HOME/USERPROFILE/AppData on the test machine as well. The MCP `--profile local` argument limits its tool profile; it does not isolate the OS user or credentials.

```text
tesseract-sidecar[.exe] mcp-stdio --resources "<absolute p5>" --data "<test copy>" --profile local --agent prototype
```

## Test layers and release gates

- Run `node prototype/tauri-sidecar/test/backend-smoke.mjs prototype/tauri-sidecar/src-tauri/staged` for the packaged backend (the test removes Node from the child PATH).
- Run `node prototype/tauri-sidecar/test/migration/workspace-copy-smoke.mjs` after staging. This rehearses a frozen RC3-format fixture, not an upgrade of user data or active-writer detection.
- Run `node prototype/tauri-sidecar/test/integration/protocol-regression.mjs` for mock/loopback integration checks and `launcher/smoke.py` for launcher-owned process fixtures. These are not proof of installed desktop behavior.
- The Windows CI native proof builds a separate debug-only `qa-webview` variant before using `node prototype/tauri-sidecar/test/desktop/windows-webview-smoke.mjs` on WebView2. Its loopback QA port is unavailable in the normal build and requires a marked synthetic fixture. Ubuntu uses `xvfb-run -a dbus-run-session -- node prototype/tauri-sidecar/test/desktop/ubuntu-classroom.mjs` with the matching `webkit2gtk-driver` and Mesa. The common fixture exercises real lesson data, ISO movement, native WebGL pixels and sample palette colors. It does not benchmark FPS or verify all display hardware/compositors. Windows runner evidence is Windows Server, not Windows 11.
- Follow [desktop-validation.md](desktop-validation.md) on actual Windows 11 and Ubuntu x64. Measure separately: staged bytes, native bundle bytes when available, verified backend readiness, first usable scene, and idle process memory. The startup `--opacity` flag does not replace the existing in-app slider.
- Do not close #5 until clean-boot, lifecycle, ISO rendering/palettes and actual OS measurements are collected on both target platforms. Missing native data is a gap, not a reason by itself to switch to Node SEA.

## Course-preservation gate for #2 / #5

Before considering a real upgrade: keep the old program and workspace intact, quiesce both its GUI and any independent MCP writer, and make a full offline copy including hidden entries and SQLite companions. The legacy ZIP export is not a complete Classroom backup. Reject a missing or unreadable Classroom database instead of accepting an empty classroom. Check stable course and revision IDs, unpublished drafts, lesson content, quiz attempts, and workspace assets; verify database integrity as well as what opens in the UI.

Keep the canonical workspace path only when format compatibility has been verified. A Windows Local MCP identity may depend on the path and account; browser-local “last lesson” and OAuth settings are not part of the course database. Test those separately. If the new version has accepted any writes, keep that newer copy before rolling back; never overwrite it with the old snapshot. Do not change or re-pair live integrations as part of this prototype.
