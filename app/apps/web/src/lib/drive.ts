import { queryOptions, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { api } from "./api.ts";

export const driveStatus = queryOptions({
  queryKey: ["drive"],
  queryFn: ({ signal }) => api.drive(signal),
  networkMode: "always",
  retry: false,
});

// A completed pull can change the open dashboard and other cached views, but not device settings.
const deviceQueries = new Set(["session", "drive", "drive-folders", "phone", "local-mcp", "remote", "gemini", "window", "google", "vendor"]);
export function refreshAfterSync(client: QueryClient) {
  return client.invalidateQueries({ predicate: ({ queryKey }) => !deviceQueries.has(String(queryKey[0])) });
}

/** Startup sync belongs to the desktop host. Observe it even when Settings is closed; never start it from React. */
export function useDriveUpdates(enabled: boolean) {
  const client = useQueryClient();
  const { data } = useQuery({
    ...driveStatus, enabled,
    refetchInterval: ({ state }) => !state.error && state.data?.available && state.data.busy ? 1500 : false,
  });
  const openedAt = useRef(Date.now());
  const previous = useRef<string | null | undefined>(undefined);
  const lastSync = enabled && data?.available ? data.lastSync : undefined;
  useEffect(() => {
    if (lastSync === undefined) return;
    const prior = previous.current;
    previous.current = lastSync;
    if (!lastSync || prior === lastSync || (prior === undefined && Date.parse(lastSync) < openedAt.current)) return;
    void refreshAfterSync(client);
  }, [lastSync, client]);
}

/** Only allow the desktop Drive grant to leave this window. Never persist a login URL. */
export function driveAuthUrl(value: string, mode: "connect" | "pick" = "connect", appOrigin?: string): string | null {
  try {
    const url = new URL(value);
    // The browser Picker uses a one-use loopback handoff. The fragment isn't
    // sent to the server in a GET and no Google credentials are in the URL.
    if (mode === "pick" && /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/drive-picker#[A-Za-z0-9_-]{43}$/.test(value) &&
        url.href === value && url.origin !== appOrigin && Number(url.port) >= 1024 && Number(url.port) <= 65535) return value;
    const params = url.searchParams;
    if (url.origin !== "https://accounts.google.com" || url.pathname !== "/o/oauth2/v2/auth" ||
        url.username || url.password || url.hash || new Set(params.keys()).size !== params.size ||
        params.get("scope") !== "https://www.googleapis.com/auth/drive.file" ||
        params.get("response_type") !== "code" || params.get("code_challenge_method") !== "S256" ||
        !params.get("code_challenge") || !params.get("state") || !params.get("client_id")) return null;
    const allowed = new Set(["client_id", "state", "response_type", "redirect_uri", "code_challenge", "code_challenge_method", "scope", "access_type", "prompt"]);
    if (mode === "pick") {
      if (params.get("trigger_onepick") !== "true" || params.get("allow_folder_selection") !== "true" ||
          params.get("mimetypes") !== "application/vnd.google-apps.folder" || params.get("prompt") !== "consent") return null;
      for (const key of ["trigger_onepick", "allow_folder_selection", "mimetypes", "login_hint"]) allowed.add(key);
    }
    if (Array.from(params.keys()).some(key => !allowed.has(key))) return null;
    const callback = new URL(params.get("redirect_uri") ?? "");
    if (callback.protocol !== "http:" || callback.hostname !== "127.0.0.1" || !Number(callback.port) ||
        callback.pathname !== "/callback" || callback.username || callback.password || callback.search || callback.hash) return null;
    return url.href;
  } catch {
    return null;
  }
}

export function driveFolderId(value: string): string | null {
  if (value.length > 2048) return null;
  const raw = value.trim();
  const id = /^https:\/\/drive\.google\.com\/drive\/(?:u\/\d+\/)?folders\/([\w-]+)\/?(?:[?#].*)?$/.exec(raw)?.[1] ?? raw;
  return id !== "root" && /^[\w-]{1,200}$/.test(id) ? id : null;
}
