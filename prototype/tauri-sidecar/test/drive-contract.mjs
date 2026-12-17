// Exercise a real supervised desktop with an isolated profile, before any account is connected.
import assert from "node:assert/strict";

export async function assertDriveDisconnected(origin) {
  const response = await fetch(origin + "/api/drive", {redirect: "error", signal: AbortSignal.timeout(5000)});
  assert.equal(response.status, 200, "Installed Drive status API missing");
  const status = await response.json();
  // Fail closed: raw credentials, tokens and arbitrary nested diagnostics must not be returned or logged.
  const expected = {available: true, configured: false, account: null, folder: null, busy: false,
    phase: "disconnected", lastSync: null, error: null, incoming: [], recovery: null, canUse: false};
  const fields = new Set([...Object.keys(expected), "pendingAuth", "clientFile", "restorePending"]);
  assert(Object.keys(status).every(k => fields.has(k)), "Unexpected disconnected Drive status field");
  for (const [key, value] of Object.entries(expected)) {
    assert(JSON.stringify(status[key]) === JSON.stringify(value), "Unexpected disconnected Drive status: " + key);
  }
  if ("pendingAuth" in status) assert(status.pendingAuth === false, "Unexpected Drive sign-in");
  if ("restorePending" in status) assert(status.restorePending === false, "Fresh desktop must not have an interrupted restore");
  if ("clientFile" in status) assert(typeof status.clientFile === "string" && status.clientFile.endsWith("google-drive-client.json"));
}
