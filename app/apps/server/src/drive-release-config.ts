/** Public installed-app identity; never include user credentials or a confidential web client. */
export type DriveDesktopClient = { client_id: string; client_secret: string };
export type DriveBrowserPickerConfig = { apiKey: string; projectNumber: string };
export type DriveReleaseConfig = { installed: DriveDesktopClient; picker: DriveBrowserPickerConfig };

declare const __TESSERACT_BUILTIN_DRIVE_CONFIG__: unknown;

const record = (raw: unknown): Record<string, unknown> | null =>
  typeof raw === "object" && raw !== null && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
const exact = (raw: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(raw).length === keys.length && keys.every(key => Object.hasOwn(raw, key));

export function parseDriveDesktopClient(raw: unknown): DriveDesktopClient | null {
  const o = record(raw);
  if (!o || typeof o.client_id !== "string" || !/^[A-Za-z0-9_-]{1,250}\.apps\.googleusercontent\.com$/.test(o.client_id)
    || typeof o.client_secret !== "string" || !/^[A-Za-z0-9_-]{1,256}$/.test(o.client_secret)) return null;
  return { client_id: o.client_id, client_secret: o.client_secret };
}

export function parseDriveBrowserPickerConfig(raw: unknown): DriveBrowserPickerConfig | null {
  const o = record(raw);
  if (!o || !exact(o, ["apiKey", "projectNumber"]) || typeof o.apiKey !== "string" || !/^AIza[A-Za-z0-9_-]{25,80}$/.test(o.apiKey)
    || typeof o.projectNumber !== "string" || !/^[1-9][0-9]{3,19}$/.test(o.projectNumber)) return null;
  return { apiKey: o.apiKey, projectNumber: o.projectNumber };
}

/** The packager validates an explicit release-owner-supplied identity before injecting it as a literal. */
export function parseReleaseDriveConfig(raw: unknown): DriveReleaseConfig | null {
  const o = record(raw), client = record(o?.installed);
  if (!o || !client || !exact(o, ["installed", "picker"]) || !exact(client, ["client_id", "client_secret"])) return null;
  const installed = parseDriveDesktopClient(client), picker = parseDriveBrowserPickerConfig(o.picker);
  return installed && picker ? { installed, picker } : null;
}

export const builtInDriveConfig = typeof __TESSERACT_BUILTIN_DRIVE_CONFIG__ === "undefined"
  ? null : parseReleaseDriveConfig(__TESSERACT_BUILTIN_DRIVE_CONFIG__);
