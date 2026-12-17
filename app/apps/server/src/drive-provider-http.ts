/** Host-only transport. Never surface remote response text, URLs, request bodies or native errors. */
export type DriveErrorCode = "setup" | "auth" | "auth-cancelled" | "picker" | "offline" | "folder" | "quota" | "corrupt" | "sync-pending" | "sync-not-dispatched" | "unavailable";

const guidance: Record<DriveErrorCode, string> = {
  setup: "Check the dedicated Google Drive desktop client file and enable the Drive API for its project.",
  auth: "Reconnect the same Google account in Settings, then try again.",
  "auth-cancelled": "Google sign-in was cancelled or timed out. Use Connect again when ready.",
  picker: "Google Drive folder selection did not finish. Try again, create a private folder, or reuse one Tesseract can access.",
  offline: "Google Drive could not be reached. Check the connection and try Sync now.",
  folder: "Select a private writable My Drive folder already authorized for this app, or create one.",
  quota: "Check available Google Drive storage and try again later.",
  corrupt: "Drive data could not be verified. Check the selected folder and retry.",
  "sync-pending": "Drive has not confirmed this copy yet. Keep your local workspace.",
  "sync-not-dispatched": "The request to finish this Drive copy was canceled before it was sent.",
  unavailable: "Google Drive is unavailable. Try Sync now again later.",
};

export class DriveProviderError extends Error {
  readonly code: DriveErrorCode;
  constructor(code: DriveErrorCode, message = guidance[code]) {
    super(message);
    this.name = "DriveProviderError";
    this.code = code;
  }
}

export class DriveNotDispatched extends DriveProviderError {
  constructor() { super("sync-not-dispatched"); }
}

export type JsonObject = Record<string, unknown>;
export function object(value: unknown): JsonObject {
  if (typeof value !== "object" || !value || Array.isArray(value)) throw new DriveProviderError("corrupt");
  return value as JsonObject;
}
export const API = "https://www.googleapis.com";
export const TOKEN = "https://oauth2.googleapis.com/token";

export async function bounded(response: Response, limit: number): Promise<Buffer> {
  const reader = response.body?.getReader();
  if (!reader) throw new DriveProviderError("corrupt");
  try {
    const length = response.headers.get("content-length");
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > limit)) throw new DriveProviderError("corrupt");
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new DriveProviderError("corrupt");
      chunks.push(value);
    }
    return Buffer.concat(chunks, size);
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error instanceof DriveProviderError ? error : new DriveProviderError("offline");
  } finally {
    reader.releaseLock();
  }
}

export async function json(response: Response, limit = 64 * 1024): Promise<JsonObject> {
  const body = await bounded(response, limit);
  try {
    return object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)));
  } catch {
    throw new DriveProviderError("corrupt");
  }
}

async function failure(response: Response, isAuth: boolean): Promise<DriveProviderError> {
  const status = response.status;
  const payload = await json(response, 32 * 1024).catch(() => null);
  if (status === 429) return new DriveProviderError("quota");
  if (status >= 500 || status === 408) return new DriveProviderError("unavailable");
  if (payload?.error === "invalid_client" || payload?.error === "unauthorized_client") return new DriveProviderError("setup");
  if (isAuth || status === 401) return new DriveProviderError("auth");
  if (status === 403) {
    const reason = (payload?.error as { errors?: { reason?: unknown }[] } | undefined)?.errors?.[0]?.reason;
    switch (reason) {
      case "accessNotConfigured": case "serviceDisabled": return new DriveProviderError("setup");
      case "storageQuotaExceeded": case "rateLimitExceeded": case "userRateLimitExceeded":
      case "dailyLimitExceeded": case "downloadQuotaExceeded": return new DriveProviderError("quota");
      case "insufficientPermissions": return new DriveProviderError("auth");
    }
  }
  if (status === 404 || status === 403 || status === 410) return new DriveProviderError("folder");
  return new DriveProviderError("unavailable");
}

export async function request(fetchFn: typeof fetch, url: URL, init: RequestInit, signal: AbortSignal,
  beforeDispatch?:()=>void): Promise<Response> {
  const token = url.href === TOKEN;
  if ((!token && url.origin !== API) || url.username || url.password || url.hash) throw new DriveProviderError("unavailable");
  if (signal.aborted) throw new DriveProviderError("auth");
  const timeout = init.method === "PUT" || url.searchParams.get("alt") === "media" ? 90_000 : 20_000;
  const options:RequestInit={
    ...init, redirect: "error", cache: "no-store", credentials: "omit",
    signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
  };
  // Persist the exact publish fence after authorization, before fetch sees the body.
  beforeDispatch?.();
  if (options.signal?.aborted) {
    if (beforeDispatch) throw new DriveNotDispatched();
    throw new DriveProviderError("auth");
  }
  try {
    const response = await fetchFn(url.href,options);
    if (!response.ok) throw await failure(response, token);
    return response;
  } catch (error) {
    throw error instanceof DriveProviderError ? error : new DriveProviderError(signal.aborted ? "auth" : "offline");
  }
}
