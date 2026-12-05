# Gemini via Tailscale Funnel

Tesseract provides a separate, opt-in Gemini MCP gateway on the host computer. It does not expose the Tesseract web app, the Local MCP link, or the OpenAI Tunnel. All three may run independently. Use a Gemini personal account that already offers **Custom apps**; Google controls availability.

## Connect once

1. Start Tesseract and sign in to Tailscale on the same computer. In **Settings → Gemini · Tailscale**, select **Open Gemini**. Tesseract checks port 8443, starts the authenticated gateway, creates the dedicated HTTPS Funnel if free, and displays the MCP URL and pairing details. It does not replace another route or edit port 443. If Tailscale itself needs sign-in or Funnel permission, follow its prompt or enable that permission, then select Open Gemini again.
2. Select **Open Gemini connected apps**, create a custom app with the MCP URL, Client ID and Client Secret, and enter the pairing code on the Tesseract approval page. Select **Continue to Gemini**. This approval is required once by Gemini.

### Manual setup and diagnostics

1. Start Tesseract on the computer where its workspace lives. Sign in to Tailscale there, and make sure your tailnet permits HTTPS and Funnel.
2. Select **Check Tailscale on this PC** in the Gemini card (or run `tailscale funnel status`). Reserve **public port 8443** for Tesseract only; if another Funnel already uses it, do not replace it. Port 443 and other routes are not needed or modified.
3. Run the command shown in Tesseract **Settings → Gemini · Tailscale** on the same computer, using the Tailscale CLI:

   ```powershell
   tailscale funnel --bg --https=8443 http://127.0.0.1:43821
   ```

   This route is **public HTTPS**, not private Tailscale Serve. The target must be the dedicated authenticated gateway at **127.0.0.1:43821**. Never point Funnel at Tesseract's web UI or Local MCP listener.
4. Copy the public URL reported by Funnel (such as `https://desk.example-tail.ts.net:8443`) into the Gemini card, and select **Create pairing code**. Copy the MCP URL (ending in `/mcp`) and Client ID and Client Secret into a **Gemini → Settings → Connected Apps → Custom apps** entry. Store or paste the secrets only on your devices and in Gemini.
5. Enter the pairing code on the Tesseract approval page within five minutes, then select **Continue to Gemini**. When Gemini finishes the token exchange, Tesseract shows **Authorized**. Ask Gemini to call `get_overview` and verify that it actually invokes the Tesseract tool; authorization alone does not verify the public route or tool execution.

Gemini uses the same limited remote tool profile as the OpenAI Tunnel, independently authorized and logged as `remote-gemini`. It can read workspace summaries, perform the remote profile's specified edits and stage Classroom drafts; it cannot publish, run shell commands, control the computer or manage Trash. See [SPEC §5](../SPEC.md#5-mcp-tools-v1) for the tool scope. This is a Gemini custom app, not a Gemini Notebook importer.

## Restart and disconnect

- Restart Tesseract on the same host and workspace to restore the dedicated listener. Existing OAuth authorization can refresh without re-pairing while its refresh token is still valid (rotating, 30 days of inactivity). Port, Tailscale DNS name and workspace path must stay the same. Tailscale must remain online and the app server must still be running.
- **Disconnect Gemini** revokes tokens and stops the listener. If Open Gemini created the route and it still points only at this gateway, Disconnect also removes that exact route. Local MCP, OpenAI Tunnel and other Tailscale routes are unchanged. For a route set up manually, verify the 8443 route still belongs to Tesseract, then run `tailscale funnel --bg --https=8443 http://127.0.0.1:43821 off` and check `tailscale funnel status`. Do not run a global Funnel reset. Remove the custom app in Gemini too if no longer needed.
- If `http://127.0.0.1:43821` is already in use, stop the conflicting listener or leave the feature off; don't forward to some other port. If the Gemini account does not expose Custom apps, the gateway cannot add that account capability.
- The gateway only accepts MCP after bearer authorization and separates it from the browser Settings API. No secrets are included in the URL, and the local pairing file holds credential digests, not raw Client Secrets, PINs or access/refresh tokens.

References: [Gemini custom apps](https://support.google.com/gemini/answer/17209137), [Tailscale Funnel CLI](https://tailscale.com/docs/reference/tailscale-cli/funnel).
