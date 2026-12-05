# Gemini via Tailscale Funnel

Tesseract adds opt-in OAuth-protected Gemini MCP on **HTTPS port 443**. It uses separate Tesseract paths and leaves ComGu, Local MCP, the OpenAI Tunnel, and your workspace's web UI unchanged. You need a Gemini account that offers **Custom apps** and a Tailscale node allowed to use Funnel.

## Connect once

1. Open Tesseract on the computer with your workspace and make sure Tailscale is signed in. Go to **Settings → Gemini · Tailscale**.
2. Upgrading from the old `8443` URL? Click **Disconnect Gemini** for that old address, then **Open Gemini**. Otherwise, click **Open Gemini** directly.
3. Select **Open Gemini connected apps**, then use **Copy MCP URL**, **Client ID**, and **Client Secret** to add the custom app. The new MCP URL ends in `/tesseract-gemini/mcp` and has no `:8443`. Treat the Client Secret as private.
4. Enter the one-time pairing code on the Tesseract approval page and select **Continue to Gemini**. Confirm the first connection from Gemini, then verify a real tool call. A green local status alone does not prove that Gemini can reach the public endpoint.

## Routing and disconnection

- **Open Gemini** starts only the dedicated authenticated loopback gateway. On an already-public Tailscale HTTPS listener it may add only Tesseract's MCP and OAuth discovery paths. It refuses to make an existing private service public or replace another handler.
- ComGu's root handler is never repointed. Unprefixed ComGu endpoints, ChatGPT and Local MCP keep their previous authentication modes. Publishing and Classroom Trash stay owner-only in the local Tesseract UI.
- **Disconnect Gemini** revokes authorization and removes only the dedicated paths created by this workspace, if they still point at Tesseract. Manually configured routes are not removed. When upgrading, an old manually configured `8443` listener can be removed separately by its owner; the new feature does not change it.
- Keep Tailscale and Tesseract running to accept Google requests. A port conflict, a private 443 listener, or missing Tailscale permission is surfaced in Settings without resetting existing routes.

References: [Gemini Custom apps](https://support.google.com/gemini/answer/17209137), [Google's MCP HTTPS guidance](https://developers.google.com/connected-apps/mcp/server-optimization), [Tailscale Funnel CLI](https://tailscale.com/docs/reference/tailscale-cli/funnel).
