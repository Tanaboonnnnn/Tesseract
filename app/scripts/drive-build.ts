import { parseReleaseDriveConfig } from "../apps/server/src/drive-release-config.ts";

/**
 * Only explicitly-distributable installed app settings belong in a sidecar.
 * Never pass raw secrets as CLI arguments or echo malformed values into CI.
 * An unset value is an unconfigured, bring-your-own-client development build.
 */
export function driveBuildDefines(env: Record<string,string|undefined> = process.env) {
  const raw = env.TESSERACT_PUBLIC_DRIVE_CONFIG;
  if (raw === undefined || raw === "") return { __TESSERACT_BUILTIN_DRIVE_CONFIG__: "null" };
  const invalid = () => new Error("Invalid public Drive package configuration.");
  if (raw.length > 4096) throw invalid();
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw invalid(); }
  const config = parseReleaseDriveConfig(value);
  if (!config || !config.installed.client_id.startsWith(config.picker.projectNumber + "-")) throw invalid();
  return { __TESSERACT_BUILTIN_DRIVE_CONFIG__: JSON.stringify(config) };
}
