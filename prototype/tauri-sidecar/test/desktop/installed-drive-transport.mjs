// Loaded only by the disposable installed payload test, never bundled.
import "../../../../app/scripts/drive-google-fixture.mjs";
import { readFileSync } from "node:fs";

const syntheticFetch = globalThis.fetch;
globalThis.fetch = (input, options) => {
  const variant = readFileSync("synthetic-mode.txt", "ascii");
  if (variant === "offline") throw new TypeError("Synthetic offline");
  if (variant === "grant-revoked" && new URL(input).href === "https://oauth2.googleapis.com/token" &&
      new URLSearchParams(options?.body).get("grant_type") === "refresh_token") {
    return Promise.resolve(Response.json({ error: "invalid_grant" }, { status: 400 }));
  }
  return syntheticFetch(input, options); // Never forward to any real destination.
};
