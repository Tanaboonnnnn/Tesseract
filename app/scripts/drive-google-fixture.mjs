// Preloaded only by drive-settings-smoke.mjs in an isolated child. Never forward a request.
// Persist the synthetic Google side across launches, not a Tesseract access/refresh token.
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";

if (process.env.TESSERACT_SUPERVISED !== "1" || !basename(process.cwd()).startsWith("tesseract-drive-smoke-")) {
  throw Error("Use only from the isolated Drive test");
}
const file = "fake-drive.json";
const db = JSON.parse(readFileSync(file, "utf8"));
const save = () => writeFileSync(file, JSON.stringify(db), { mode: 0o600 });
const privateFile = { ownedByMe: true, shared: false, trashed: false };
const sessions = new Map();
const uploadPath = "/upload/drive/v3/files";
const folderType = "application/vnd.google-apps.folder";
function reject() {
  db.rejected++;
  save();
  throw Error("Unexpected call in synthetic Google transport");
}

globalThis.fetch = async (input, options = {}) => {
  const url = new URL(input);
  const method = options.method ?? "GET";
  if (options.redirect !== "error" || options.credentials !== "omit") return reject();
  if (url.href === "https://oauth2.googleapis.com/token" && method === "POST") {
    const form = new URLSearchParams(options.body);
    const refresh = form.get("grant_type") === "refresh_token";
    if (form.get("client_secret") !== "synthetic-secret" ||
        (refresh ? form.get("refresh_token") !== "synthetic-refresh"
          : form.get("code") !== "synthetic-code" || !form.get("code_verifier"))) return reject();
    if (refresh) db.refreshes++;
    else db.grantCodes=(db.grantCodes??0)+1;
    save();
    return Response.json({
      access_token: "synthetic-access", token_type: "Bearer", expires_in: 3600,
      scope: "https://www.googleapis.com/auth/drive.file", ...(!refresh && { refresh_token: "synthetic-refresh" }),
    });
  }
  if (url.origin !== "https://www.googleapis.com" ||
      new Headers(options.headers).get("authorization") !== "Bearer synthetic-access") return reject();

  const path = url.pathname;
  if (method === "GET" && path === "/drive/v3/about") {
    return Response.json({ user: { me: true, permissionId: "12345", emailAddress: "learner@example.invalid" } });
  }
  if (method === "POST" && path === "/drive/v3/files" && !db.folder) {
    const { name, mimeType } = JSON.parse(options.body);
    if (mimeType !== folderType || name !== "Study on both") return reject();
    db.folder = { id: "folder_A", name, mimeType, ...privateFile, capabilities: { canAddChildren: true } };
    save();
    return Response.json(db.folder);
  }
  if (method === "GET" && path === "/drive/v3/files") {
    const query = url.searchParams.get("q") ?? "";
    if (query.includes(folderType)) return Response.json({ files: db.folder ? [db.folder] : [] });
    if (!db.folder || !query.includes("'folder_A' in parents")) return reject();
    db.listings++;
    save();
    return Response.json({ files: db.files.map(f => f.meta) });
  }
  if (method === "GET" && path === "/drive/v3/files/folder_A" && db.folder) return Response.json(db.folder);
  if (method === "POST" && path === uploadPath && url.searchParams.get("uploadType") === "resumable") {
    const meta = JSON.parse(options.body);
    if (!db.folder || meta.parents?.[0] !== db.folder.id || meta.mimeType !== "application/octet-stream") return reject();
    const id = randomUUID();
    sessions.set(id, meta);
    return new Response(null, { headers: { Location: url.origin + path + "?uploadType=resumable&upload_id=" + id } });
  }
  if (method === "PUT" && path === uploadPath) {
    const id = url.searchParams.get("upload_id");
    const info = sessions.get(id);
    if (!info) return reject();
    sessions.delete(id);
    const data = Buffer.from(options.body);
    const meta = { id, ...info, ...privateFile, capabilities: { canDownload: true }, size: String(data.length),
      sha256Checksum: createHash("sha256").update(data).digest("hex") };
    db.files.push({ meta, payload: data.toString("base64") });
    save();
    return Response.json(meta);
  }
  if (method === "GET" && url.searchParams.get("alt") === "media") {
    const part = db.files.find(f => path === "/drive/v3/files/" + f.meta.id);
    if (!part) return reject();
    db.downloads++;
    save();
    return new Response(Buffer.from(part.payload, "base64"));
  }
  return reject();
};
