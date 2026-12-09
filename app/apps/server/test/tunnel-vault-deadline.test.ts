import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { desktopTunnelVault } from "../src/tunnel-vault.ts";

const runHelper = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawnSync: runHelper,
}));

// Real DPAPI round trips stay covered by tunnel-vault.test.ts on Windows.
// These simulated failures must never send potentially sensitive helper output
// or raw errors to callers, retry a credential write, or fall back to plaintext.
it.runIf(["win32", "linux"].includes(process.platform)).each([
  ["ETIMEDOUT", "The operating system credential store timed out. Try again."],
  ["ENOENT", "The operating system credential store is unavailable. Unlock it and try again."],
])("reports a secret-free diagnosis when the helper fails with %s", (code, expected) => {
  const dir = mkdtempSync(join(tmpdir(), "tesseract-vault-failure-"));
  try {
    const secret = "synthetic-must-not-appear";
    runHelper.mockReset().mockReturnValue({
      status: null, error: Object.assign(new Error(secret), { code }),
      stdout: secret, stderr: secret,
    });
    const save = () => desktopTunnelVault(dir).save("fixture", secret);
    expect(save).toThrow(new Error(expected));
    expect(runHelper).toHaveBeenCalledTimes(1);
    expect(runHelper.mock.calls[0]?.[2]).toMatchObject({
      timeout: process.platform === "win32" ? 12_000 : 4_000,
      windowsHide: true,
      maxBuffer: 16_384,
    });
    expect(readdirSync(dir)).toEqual([]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
