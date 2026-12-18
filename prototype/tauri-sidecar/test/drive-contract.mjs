// Exercise a real supervised desktop with an isolated profile, before any account is connected.
import assert from "node:assert/strict";

export async function assertDriveDisconnected(origin, { requirePublicationPending = false } = {}) {
  const response = await fetch(origin + "/api/drive", {redirect: "error", signal: AbortSignal.timeout(5000)});
  assert.equal(response.status, 200, "Installed Drive status API missing");
  const status = await response.json();
  // Fail closed: raw credentials, tokens and arbitrary nested diagnostics must not be returned or logged.
  const expected = {available: true, account: null, folder: null, busy: false,
    phase: "disconnected", lastSync: null, error: null, incoming: [], recovery: null, canUse: false, transfers: null};
  const fields = new Set([...Object.keys(expected), "configured", "pendingAuth", "clientFile", "restorePending", "pickerMode", "publicationPending"]);
  if (requirePublicationPending || "publicationPending" in status) {
    assert.equal(status.publicationPending, false, "Fresh desktop must not have a pending publication");
  }
  assert(Object.keys(status).every(k => fields.has(k)), "Unexpected disconnected Drive status field");
  for (const [key, value] of Object.entries(expected)) {
    assert(JSON.stringify(status[key]) === JSON.stringify(value), "Unexpected disconnected Drive status: " + key);
  }
  assert.equal(typeof status.configured, "boolean", "Missing Drive setup status");
  assert.equal(status.configured, process.env.TESSERACT_EXPECT_BUNDLED_DRIVE === "1", "Unexpected OAuth-client source in test build");
  if ("pendingAuth" in status) assert(status.pendingAuth === false, "Unexpected Drive sign-in");
  if ("restorePending" in status) assert(status.restorePending === false, "Fresh desktop must not have an interrupted restore");
  if ("clientFile" in status) assert(typeof status.clientFile === "string" && status.clientFile.endsWith("google-drive-client.json"));
}
