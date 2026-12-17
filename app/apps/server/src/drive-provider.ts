import { createHash } from "node:crypto";
import { createDriveAuth, type Account, type Consent, type DriveOptions } from "./drive-provider-auth.ts";
import { API, DriveProviderError, bounded, json, object, type JsonObject } from "./drive-provider-http.ts";
export { DriveNotDispatched, DriveProviderError } from "./drive-provider-http.ts";

type Folder = { id: string; name: string };
type Blob = Folder & { size: number; sha256Checksum: string };

export interface DriveProvider {
  state(): { configured: boolean; account: Account | null; pickerMode?: "browser" | "native" };
  connect(): Promise<Consent>;
  pickFolder(): Promise<Consent<Folder>>;
  disconnect(): Promise<void>;
  folders(): Promise<Folder[]>;
  createFolder(name: string): Promise<Folder>;
  folder(idOrLink: string): Promise<Folder>;
  list(folderId: string): Promise<Blob[]>;
  get(id: string, maxBytes: number): Promise<Buffer>;
  put(folderId: string, name: string, bytes: Buffer, beforeCommit?:()=>void): Promise<{ id: string }>;
}

const FILES = "/drive/v3/files";
const UPLOAD = "/upload/drive/v3/files";
const FOLDER = "application/vnd.google-apps.folder";
const TYPE = "application/octet-stream";
const FIELDS = "id,name,mimeType,ownedByMe,shared,trashed,driveId,capabilities(canAddChildren,canDownload),parents,size,sha256Checksum";
const MAX_BLOB = 32 * 1024 * 1024;
const MAX_ENTRIES = 50_000;
const isID = (value: unknown): value is string =>
  typeof value === "string" && value !== "root" && /^[A-Za-z0-9_-]{1,200}$/.test(value);
const isBlobName = (name: unknown): name is string => typeof name === "string" && /^tesseract-[A-Za-z0-9._-]{1,200}$/.test(name);
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function folderId(value: string) {
  if (typeof value !== "string" || value.length > 2048) throw new DriveProviderError("folder");
  const text = value.trim();
  if (isID(text)) return text;
  // A pasted link is only an ID hint, not an access grant. Never fetch the URL itself.
  const id = /^https:\/\/drive\.google\.com\/drive\/(?:u\/\d+\/)?folders\/([A-Za-z0-9_-]+)\/?(?:[?#].*)?$/.exec(text)?.[1];
  if (!isID(id)) throw new DriveProviderError("folder");
  return id;
}

function isPrivate(file: JsonObject) {
  return file.ownedByMe === true && file.shared === false && file.trashed === false && !file.driveId;
}

function folderName(value: unknown): value is string {
  return typeof value === "string" && value.length <= 128 && value.trim().length > 0 && !/^\.{1,2}$/.test(value.trim())
    && !/[\x00-\x1f\x7f/\\\u202a-\u202e\u2066-\u2069]/.test(value);
}

function privateFolder(file: JsonObject, expected?: string): Folder | null {
  if (!isID(file.id) || (expected && file.id !== expected) || !folderName(file.name)
    || file.mimeType !== FOLDER || !isPrivate(file)
    || (file.capabilities as JsonObject | undefined)?.canAddChildren !== true) return null;
  return { id: file.id, name: file.name };
}

function checkedBlob(file: JsonObject, parent: string): Blob {
  const { id, name, size, parents, sha256Checksum } = file;
  if (!isID(id) || !isBlobName(name) || !isPrivate(file) || file.mimeType !== TYPE
    || !Array.isArray(parents) || parents.length !== 1 || parents[0] !== parent
    || (file.capabilities as JsonObject | undefined)?.canDownload !== true
    || typeof size !== "string" || !/^[1-9]\d{0,7}$/.test(size) || Number(size) > MAX_BLOB
    || typeof sha256Checksum !== "string" || !/^[a-f0-9]{64}$/.test(sha256Checksum)) {
    throw new DriveProviderError("corrupt");
  }
  return { id, name, size: Number(size), sha256Checksum };
}

function sessionURL(location: string | null) {
  // The Location is a bearer capability; don't log, persist, or follow arbitrary redirects.
  try {
    const target = new URL(location ?? "");
    if (target.origin === API && target.pathname === UPLOAD && !target.username && !target.password && !target.hash
      && target.searchParams.getAll("upload_id").length === 1 && target.searchParams.get("upload_id")) return target;
  } catch { /* reject invalid response */ }
  throw new DriveProviderError("unavailable");
}

export function createDriveProvider(dir: string, options: DriveOptions = {}): DriveProvider {
  const auth = createDriveAuth(dir, options);
  let listed = new Map<string, Blob>();

  async function pages(q: string, visit: (file: JsonObject) => void) {
    const target = new URL(FILES, API);
    target.search = new URLSearchParams({
      corpora: "user", spaces: "drive", pageSize: "100",
      fields: "nextPageToken,incompleteSearch,files(" + FIELDS + ")", q,
    }).toString();
    const seen = new Set<string>();
    let count = 0;
    for (;;) {
      const result = await json(await auth.drive(target), 1024 * 1024);
      if (result.incompleteSearch || !Array.isArray(result.files)) throw new DriveProviderError("unavailable");
      for (const item of result.files) {
        if (++count > MAX_ENTRIES) throw new DriveProviderError("unavailable");
        visit(object(item));
      }
      const next = result.nextPageToken;
      if (next === undefined) return;
      if (typeof next !== "string" || !next || next.length > 8192 || seen.has(next) || seen.size >= 1000) {
        throw new DriveProviderError("unavailable");
      }
      seen.add(next);
      target.searchParams.set("pageToken", next);
    }
  }

  async function folder(idOrLink: string, drive = auth.drive) {
    const id = folderId(idOrLink);
    const target = new URL(FILES + "/" + id, API);
    target.searchParams.set("fields", FIELDS);
    const selected = privateFolder(await json(await drive(target)), id);
    if (!selected) throw new DriveProviderError("folder");
    return selected;
  }

  return {
    state: auth.state,
    connect: auth.connect,
    pickFolder: () => auth.pick({ mimeType: FOLDER, validate: folder }),
    async disconnect() {
      listed.clear();
      await auth.disconnect();
    },
    folder,
    async folders() {
      const folders: Folder[] = [];
      await pages("trashed = false and mimeType = '" + FOLDER + "' and 'me' in owners", file => {
        const selected = privateFolder(file);
        if (selected) folders.push(selected);
      });
      return folders;
    },
    async createFolder(name) {
      if (!folderName(name)) throw new DriveProviderError("folder");
      const target = new URL(FILES, API);
      target.searchParams.set("fields", FIELDS);
      const created = privateFolder(await json(await auth.drive(target, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: name.trim(), mimeType: FOLDER }),
      })));
      if (!created) throw new DriveProviderError("folder");
      return created;
    },
    async list(folderId) {
      listed.clear();
      const parent = await folder(folderId);
      const next = new Map<string, Blob>();
      await pages("trashed = false and '" + parent.id + "' in parents and name contains 'tesseract-'", file => {
        const item = checkedBlob(file, parent.id);
        if (next.has(item.id)) throw new DriveProviderError("corrupt");
        next.set(item.id, item);
      });
      listed = next;
      return [...next.values()];
    },
    async get(id, maxBytes) {
      // Only download files returned by the last complete authenticated listing.
      const file = listed.get(id);
      if (!file || !Number.isSafeInteger(maxBytes) || maxBytes < file.size) throw new DriveProviderError("corrupt");
      const target = new URL(FILES + "/" + id, API);
      target.searchParams.set("alt", "media");
      const data = await bounded(await auth.drive(target), file.size);
      if (data.byteLength !== file.size || sha256(data) !== file.sha256Checksum) throw new DriveProviderError("corrupt");
      return data;
    },
    async put(folderId, name, bytes, beforeCommit) {
      if (!isBlobName(name) || !Buffer.isBuffer(bytes) || !bytes.byteLength || bytes.byteLength > MAX_BLOB) {
        throw new DriveProviderError("corrupt");
      }
      const parent = await folder(folderId);
      const target = new URL(UPLOAD, API);
      target.search = new URLSearchParams({ uploadType: "resumable", fields: FIELDS }).toString();
      const begin = await auth.drive(target, {
        method: "POST",
        headers: {
          "content-type": "application/json; charset=UTF-8",
          "x-upload-content-type": TYPE,
          "x-upload-content-length": String(bytes.length),
        },
        body: JSON.stringify({ name, mimeType: TYPE, parents: [parent.id] }),
      });
      void begin.body?.cancel().catch(() => {});
      const upload = sessionURL(begin.headers.get("location"));
      // Single immutable object per session. A network interruption is recovered by
      // re-listing completed SHA-256 objects; never update or delete a remote file.
      let metadata = await json(await auth.drive(upload, {
        method: "PUT", headers: { "content-type": TYPE }, body: new Uint8Array(bytes),
      },beforeCommit));
      // A completed upload may return only the default file fields. Read its full
      // metadata by ID once rather than retrying a write or trusting a partial result.
      if (isID(metadata.id) && metadata.sha256Checksum === undefined) {
        const id = metadata.id;
        const inspect = new URL(FILES + "/" + id, API);
        inspect.searchParams.set("fields", FIELDS);
        metadata = await json(await auth.drive(inspect));
        if (metadata.id !== id) throw new DriveProviderError("corrupt");
      }
      const sent = checkedBlob(metadata, parent.id);
      if (sent.name !== name || sent.size !== bytes.length || sent.sha256Checksum !== sha256(bytes)) {
        throw new DriveProviderError("corrupt");
      }
      listed.set(sent.id, sent);
      return { id: sent.id };
    },
  };
}
