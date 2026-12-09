# Offline protocol regressions

Run from the repository root, after installing the lockfile dependencies in `app/`:

    node prototype/tauri-sidecar/test/integration/protocol-regression.mjs

This exercises the real RC gateway and Local MCP HTTP implementation on ephemeral loopback ports; not a production Google authorization, public Funnel, WebView, or installed-binary test. Each invocation isolates HOME, TEMP and all fixture credentials. The repo's Gemini regression pairs, restarts the gateway, verifies refresh-token rotation, lists tools with the rotated access token and revokes the session. The Local HTTP suite uses the MCP SDK client to initialize and list/call tools.

Calendar needs no external dependencies and may also run alone with Node 24:

    node --test prototype/tauri-sidecar/test/integration/calendar-loopback.mjs

Only the Calendar provider exchange is stubbed. The callback is real HTTP and validates PKCE/state; the resulting simulated token must be readable from a temporary path with Thai characters and spaces. Tests do not visit the provider page, invoke a browser, enable a Funnel, or read account credentials.

For credential-state persistence alone, a dependency-free companion starts two separate processes against a synthetic issuer/database, rotates the refresh token after process exit/restart, then revokes:

    node prototype/tauri-sidecar/test/integration/gemini-pairing.mjs

That narrow test covers the pairing layer, not the served HTTP routes.
