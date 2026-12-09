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

## Candidate: reopen the staged Gemini backend without pairing again

After staging the platform-specific resources (no installed Tesseract, Google
account, or Tailscale installation is required), run:

    node prototype/tauri-sidecar/test/integration/candidate-reconnect.mjs prototype/tauri-sidecar/src-tauri/staged

Use a disposable CI runner with loopback port 43821 free. The test refuses to
start on an occupied port; never stop another process to make a test pass.
Each run creates synthetic HOME, USERPROFILE and classroom directories. It
launches fresh copies of the staged executable and ESM server. Only the
external Tailscale status responses are simulated, with subprocesses blocked
for all other commands. The staged child cannot make outbound fetch/TCP calls.
All harness HTTP requests target loopback, and the synthetic
Google-shaped callback is parsed but never visited.

The test checks default-off behavior; initial PKCE consent; automatic restore
and token refresh without a new PIN; refusal to inherit the credential when
either workspace or profile changes; a blocked contender clearing its own
settings without querying or removing another listener’s managed route;
recovery after an unrelated local listener
occupies the gateway port; and isolation of Gemini and Local MCP tokens. Output
has check names, mock call counts and readiness timings, not credentials; the test checks for plaintext issued
secrets in ordinary status, the synthetic pairing record and child logs, and
verifies that disconnect removes the saved pairing. This
is backend evidence, not a real GUI no-argument reopen, live provider sign-in,
public ingress, Windows DPAPI persistence or an end-user latency benchmark.
Run `test/backend-smoke.mjs` alongside it for independent stdio and HTTP MCP.
