import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("does not duplicate an INSERT accepted before actual process exit, and releases the cross-process lease", () => {
  const dir = mkdtempSync(join(tmpdir(), "tesseract-calendar-durability-"));
  try {
    const fixture = fileURLToPath(new URL("./durability.fixture.mjs", import.meta.url));
    const result = spawnSync(process.execPath, [fixture, dir], { encoding: "utf8", timeout: 12_000 });
    expect(result.status, result.stderr || String(result.error ?? "")).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true }); // only this test's newly created directory
  }
}, 15_000);
