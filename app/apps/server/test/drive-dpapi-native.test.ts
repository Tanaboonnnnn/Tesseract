import { beforeEach, describe, expect, it, vi } from "vitest";
import { protectNativeDrive } from "../src/drive-dpapi-native.ts";

const execFile = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ execFile }));

const native = String.raw`C:\Program Files\Tesseract\tesseract-sidecar.exe`;
const token = "synthetic-refresh";
const ciphertext = Buffer.from(Array.from({ length: 64 }, (_, i) => i));
function child(result: Buffer, error: Error | null = null) {
  const end = vi.fn();
  execFile.mockImplementation((_, __, ___, callback) => {
    queueMicrotask(() => callback(error, Buffer.from(result)));
    return { stdin: { end, once: vi.fn() }, kill: vi.fn() };
  });
  return end;
}

describe("packaged Windows Drive credential protection", () => {
  beforeEach(() => { execFile.mockReset(); });
  it("keeps CurrentUser raw DPAPI ciphertext in the existing canonical Base64 envelope", async () => {
    const send = child(ciphertext);
    expect(await protectNativeDrive(native, token, true)).toBe(ciphertext.toString("base64"));
    expect(execFile).toHaveBeenCalledExactlyOnceWith(native, ["drive-dpapi", "protect"],
      { encoding: "buffer", timeout: 12_000, maxBuffer: 16_384, windowsHide: true }, expect.any(Function));
    const input = send.mock.calls[0]![0] as Buffer;
    expect(input.readUInt32LE()).toBe(Buffer.byteLength(token));
    expect(input.subarray(4).toString()).toBe(token);
  });

  it("passes the existing ciphertext bytes to native unprotect and demands a valid token", async () => {
    const send = child(Buffer.from(token));
    expect(await protectNativeDrive(native, ciphertext.toString("base64"), false)).toBe(token);
    expect(execFile.mock.calls[0]!.at(1)).toEqual(["drive-dpapi", "unprotect"]);
    const input = send.mock.calls[0]![0] as Buffer;
    expect(input.readUInt32LE()).toBe(ciphertext.length);
    expect(input.subarray(4)).toEqual(ciphertext);

    child(Buffer.from("unexpected space or control\n"));
    await expect(protectNativeDrive(native, ciphertext.toString("base64"), false)).rejects.toMatchObject({ code: "setup" });
  });

  it("allows the installer's extended local path but never a network path", async () => {
    child(ciphertext);
    const extended = String.raw`\\?\C:\ข้อมูล\tesseract-sidecar.exe`;
    expect(await protectNativeDrive(extended, token, true)).toBe(ciphertext.toString("base64"));
    expect(execFile.mock.calls[0]![0]).toBe(extended);
  });

  it("fails closed on invalid executable identity or ciphertext without starting a process", async () => {
    for (const exe of [undefined, "tesseract-sidecar.exe", String.raw`\local\tesseract-sidecar.exe`,

      String.raw`\\.\pipe\tesseract-sidecar.exe`, String.raw`\\?\GLOBALROOT\tesseract-sidecar.exe`,
      String.raw`\\server\share\tesseract-sidecar.exe`, String.raw`\\?\UNC\server\share\tesseract-sidecar.exe`, String.raw`C:\Program Files\Tesseract\a.cmd`, String.raw`C:\private:stream\tesseract-sidecar.exe`, String.raw`\\?\C:\private:stream\tesseract-sidecar.exe`]) {
      await expect(protectNativeDrive(exe, token, true)).rejects.toMatchObject({ code: "setup" });
    }
    for (const invalid of ["%%%", "YWJj=", "YWJj", "SGVsbG8!"]) {
      await expect(protectNativeDrive(native, invalid, false)).rejects.toMatchObject({ code: "setup" });
    }
    expect(execFile).not.toHaveBeenCalled();
  });

  it("does not return plaintext, retry, or expose any subprocess error", async () => {
    child(Buffer.from(token), new Error("synthetic refresh token must not appear"));
    await expect(protectNativeDrive(native, token, true)).rejects.toMatchObject({ code: "setup" });
    child(Buffer.from(token));
    await expect(protectNativeDrive(native, token, true)).rejects.toMatchObject({ code: "setup" });
    expect(execFile).toHaveBeenCalledTimes(2);
  });
});
