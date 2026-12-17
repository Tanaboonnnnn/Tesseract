import { execFile } from "node:child_process";
import { win32 } from "node:path";
import { DriveProviderError } from "./drive-provider-http.ts";

const MAX_TOKEN = 8_192;
const text = (value: string) => value.length <= MAX_TOKEN && /^[\x21-\x7e]+$/.test(value);
const unavailable = () => new DriveProviderError("setup", "Check this device's private Drive settings directory and account access.");
const safeHelper = (exe?: string): exe is string => !!exe && /^(?:[A-Za-z]:[\\/]|\\\\\?\\[A-Za-z]:\\)/.test(exe)
  && !exe.slice(exe.indexOf(":") + 1).includes(":") && !/[\x00-\x1f]/.test(exe)
  && win32.basename(exe).toLowerCase() === "tesseract-sidecar.exe";

// The verified desktop launcher sets this executable to itself, not to a search
// path, credential file, API argument, or a user's configured shell.
export async function protectNativeDrive(exe: string | undefined, value: string, encrypt: boolean): Promise<string> {
  if (!safeHelper(exe) || !text(value)) throw unavailable();
  const input = Buffer.from(value, encrypt ? "utf8" : "base64");
  if (!encrypt && (input.length <= 32 || input.toString("base64") !== value)) {
    input.fill(0);
    throw unavailable();
  }

  const frame = Buffer.alloc(4 + input.length);
  frame.writeUInt32LE(input.length);
  input.copy(frame, 4);
  input.fill(0);
  return new Promise((resolve, reject) => {
    try {
      const child = execFile(exe, ["drive-dpapi", encrypt ? "protect" : "unprotect"],
        { encoding: "buffer", timeout: 12_000, maxBuffer: 16_384, windowsHide: true }, (error, output) => {
          // Never surface child errors, stderr, or bytes outside this private pipe.
          try {
            if (error || !Buffer.isBuffer(output) || output.length === 0 || (encrypt && output.length <= 32)) return reject(unavailable());
            const result = output.toString(encrypt ? "base64" : "utf8");
            if (!text(result) || result === value) return reject(unavailable());
            resolve(result);
          } finally {
            if (Buffer.isBuffer(output)) output.fill(0);
          }
        });
      if (!child.stdin) { child.kill(); frame.fill(0); reject(unavailable()); return; }
      child.stdin.once("error", () => { frame.fill(0); reject(unavailable()); });
      child.stdin.end(frame, () => frame.fill(0));
    } catch {
      frame.fill(0);
      reject(unavailable());
    }
  });
}
