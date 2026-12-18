import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { DriveAccess } from "../src/components/DriveAccess.tsx";
import { api, type DriveState } from "../src/lib/api.ts";
import { driveAuthUrl, driveFolderId, refreshAfterSync } from "../src/lib/drive.ts";

vi.mock("../src/lib/theme.ts", () => ({ useLayout: () => ["fieldbook"] }));

const base: DriveState = {
  available: true, configured: true, account: { email: "test@example.invalid" },
  folder: { id: "study_fixture", name: "My Study Folder" }, lastSync: "2026-12-17T01:00:00Z",
  busy: false, pendingAuth: false, restorePending: false, phase: "current", error: null, incoming: [], recovery: null, canUse: false,
};
const incoming = {
  id: "a".repeat(64), createdAt: "2026-12-17T00:00:00Z",
  summary: { courses: 2, notes: 5, attempts: 7, attachments: 3, records: 12 },
};
function render(changes: Partial<DriveState> = {}, local = true, desktop = true) {
  const client = new QueryClient();
  client.setQueryData(["session"], { local, desktop: desktop ? { version: "test" } : undefined });
  client.setQueryData(["drive"], { ...base, ...changes });
  client.setQueryData(["drive-folders"], { folders: [{ id: "example123456", name: "Study & write" }] });
  return renderToStaticMarkup(<QueryClientProvider client={client}><DriveAccess /></QueryClientProvider>);
}
describe("Google Drive in Settings", () => {

  it("explains an unconfirmed upload without calling the copy corrupt",()=>{
    const html=render({phase:"error",error:{code:"sync-pending",message:"DO-NOT-REPORT private/token"}});
    expect(html).toContain("Drive has not confirmed this copy yet.");
    expect(html).toContain("sync-pending");
    expect(html).not.toMatch(/DO-NOT-REPORT|private\/token|Could not verify the Drive copy/);
  });

  it("keeps a pending upload visibly read-only while leaving offline study available",()=>{
    const html=render({publicationPending:true,phase:"conflict"});
    expect(html).toContain("You can keep studying offline in this workspace.");
    expect(html).toContain("Check pending sync");
    expect(html).not.toContain("Change folder");
    expect(html).not.toContain("Choose a new folder to sync independently");
    const disconnected=render({account:null,folder:null,publicationPending:true,phase:"error",error:{code:"setup",message:""}});
    expect(disconnected).toContain("You can keep studying offline in this workspace.");
    expect(disconnected).not.toContain("Reset device link");
  });
  it("does not render cached account data to paired or non-desktop clients", () => {
    expect(render({}, false)).toBe("");
    expect(render({}, true, false)).toBe("");
  });
  it("requires opt-in and shows a local setup path only when needed", () => {
    const inactive = { account: null, folder: null, phase: "disconnected" as const, lastSync: null };
    const setup = render({ ...inactive, configured: false, clientFile: "/profile/google-drive-client.json" });
    expect(setup).toContain("/profile/google-drive-client.json");
    expect(setup).not.toContain("Connect Google Drive");
    expect(setup).toContain("work locally");
    expect(setup).not.toContain("This preview needs");
    expect(render(inactive)).toContain("Connect Google Drive");
    expect(setup).not.toContain("Reset device link");
    expect(render({ ...inactive, configured: false, phase: "error", error: { code: "setup", message: "" } })).toContain("Reset device link");
    expect(render(inactive)).not.toContain("Sync now");
    const auth = render({ ...inactive, pendingAuth: true, busy: true });
    expect(auth).toContain("Cancel sign-in");
    expect(auth).not.toContain("Connect Google Drive");
  });
  it("makes Google and create choices visible and explains access without encouraging public sharing", () => {
    const html = render({ phase: "choose-folder", folder: null, lastSync: null });
    expect(html).toContain("Study &amp; write");
    expect(html).toContain("Use an authorized folder link");
    expect(html).toContain("A link does not give Tesseract access");
    expect(html).toContain("General access: Restricted");
    expect(html).toContain("Create a new folder");
    expect(html).toContain("Choose folder");
    expect(html).toContain("Choose from Google Drive");
    expect(html).toContain("checks an existing folder without uploading");
    expect(html).toContain("one verified copy automatically");
  });
  it("names the account, folder, launch behavior, previous success, and manual action", () => {
    const html = render();
    for (const text of ["test@example.invalid", "My Study Folder", "Sync now", "Change folder", "Disconnect", "each time", "Last sync", base.lastSync!]) {
      expect(html).toContain(text);
    }
    const syncing = render({ busy: true, phase: "syncing" });
    expect(syncing).toContain("Syncing");
    expect(render({ lastSync: null, phase: "idle" })).toContain("Not synced yet");
    expect(render({ lastSync: null, phase: "syncing", busy: true })).not.toContain("Not synced yet");
    expect(render({ lastSync: null, phase: "review", incoming: [incoming] })).not.toContain("Not synced yet");
    expect(syncing).not.toMatch(/<button(?![^>]*disabled)/);
  });
  it("offers a new grant without dropping the previous folder or baseline after revoked access", () => {
    const html = render({ phase: "error", error: { code: "auth", message: "" } });
    expect(html).toContain("Reconnect Google Drive");
    expect(html).toContain("My Study Folder");
    expect(html).toContain(base.lastSync);
    expect(html).not.toContain("Change folder");
    expect(render()).not.toContain("Reconnect Google Drive");
  });
  it("distinguishes a linked folder, a background check, and a completed sync", () => {
    const linked = render({ phase: "idle", lastSync: null, initialUploadPending: true });
    expect(linked).toContain("No study data has been uploaded");
    expect(linked).toContain("Select Sync now to make the first copy");
    expect(linked).not.toContain("Last sync:");
    const checking = render({ phase: "syncing", lastSync: null, checkingFolder: true, busy: true });
    expect(checking).toContain("Checking the selected folder without uploading");
    expect(checking).not.toContain("Syncing…");
    expect(checking).not.toContain("Last sync:");
    const failed = render({ phase: "error", error: { code: "local", message: "" } });
    expect(failed).toContain("Last successful sync:");
    expect(render()).toContain("Last sync:");
  });
  it("allows another folder choice when Picker fails without treating it as an expired account", () => {
    const html = render({ phase: "error", folder: null, error: { code: "picker", message: "provider string" } });
    expect(html).toContain("Choose from Google Drive");
    expect(html).toContain("Create a new folder");
    expect(html).not.toContain("Reconnect Google Drive");
    expect(html).not.toContain("provider string");
  });
  it("does not infer a bad disk or permissions from the generic local error", () => {
    const html = render({ phase: "error", error: { code: "local", message: "provider string" } });
    expect(html).toContain("The local sync step did not finish");
    expect(html).toContain("local");
    expect(html).not.toContain("workspace permissions and free space");
    expect(html).not.toContain("provider string");
  });
  it.each([
    ["local-permission", "access to the workspace"],
    ["local-space", "space on this computer"],
    ["local-busy", "close the other program"],
    ["local-invalid", "workspace data format"],
    ["local-limit", "sync limit"],
    ["local-asset", "local attachment"],
    ["local-reference", "broken reference"],
    ["local-visual", "lesson visuals"],
    ["local-classroom", "keep the original workspace and its database"],
    ["local-path", "workspace path is unsupported"],
    ["internal", "app error"],
  ])("shows a specific safe hint and a support code for %s", (code, hint) => {
    const html = render({ phase: "error", error: { code, message: "provider string" } });
    expect(html.toLowerCase()).toContain(hint);
    expect(html).toContain("<code>" + code + "</code>");
    expect(html).not.toContain("provider string");
  });
  it.each([
    ["PATH_COLLISION","would be treated as the same name"],
    ["UNSAFE_PATH","redirected or linked folder"],
    ["UNSUPPORTED_FILESYSTEM","workspace filesystem"],
    ["INVALID_PATH","folder and names are valid"],
    ["WRONG_FOLDER","not a general folder"],
    ["OVERLAP","temporary location overlap"],
  ])("renders the safe local workspace hint for %s", (reason, text) => {
    const html = render({ phase:"error", error:{ code:"local-path", reason, message:"private/local/path" } });
    expect(html).toContain(text);
    expect(html).toContain("<code>local-path</code>");
    expect(html).toContain("<code>" + reason + "</code>");
    expect(html).not.toContain("private/local/path");
  });
  it("never renders unknown, unrelated or restore-pending workspace reasons", () => {
    const status = render({ phase:"error", error:{code:"local-path",reason:"private@example.invalid",message:"sensitive"} });
    expect(status).toContain("workspace path is unsupported");
    expect(status).not.toContain("private@example.invalid");
    expect(status).not.toContain("sensitive");
    expect(render({phase:"error",error:{code:"folder",reason:"WRONG_FOLDER",message:""}})).not.toContain("WRONG_FOLDER");
    expect(render({phase:"error",restorePending:true,error:{code:"local-path",reason:"WRONG_FOLDER",message:""}})).not.toContain("WRONG_FOLDER");
  });
  it("does not render unrecognized provider codes as support metadata", () => {
    const html = render({ phase: "error", error: { code: "sensitive-provider-id", message: "provider string" } });
    expect(html).toContain("<code>unavailable</code>");
    expect(html).not.toContain("sensitive-provider-id");
    expect(html).not.toContain("provider string");
  });
  it("keeps recovery and disconnect available but prevents switching destinations on an interrupted restore", () => {
    const interrupted = { restorePending: true, incoming: [incoming], recovery: "/backups/study" };
    const html = render({ ...interrupted, phase: "conflict" });
    for (const label of ["Restore interrupted", "Sync now", "Save separate copy", "Disconnect", "backup", "/backups/study"]) {
      expect(html).toContain(label);
    }
    for (const label of ["Use on this PC", "Change folder", "Choose a new folder", "Choose from Google Drive"]) {
      expect(html).not.toContain(label);
    }
    expect(render({ ...interrupted, phase: "error", error: { code: "auth", message: "" } })).toContain("Reconnect Google Drive");
    expect(render({ ...interrupted, phase: "review", canUse: true })).not.toContain("Use on this PC");
    expect(render({ ...interrupted, busy: true, phase: "syncing" })).not.toContain("Restore interrupted");
  });
  it("allows activation only from a single safe preview and never from a conflict", () => {
    const review = { phase: "review" as const, incoming: [incoming] };
    const ready = render({ ...review, canUse: true });
    for (const label of ["2 courses", "5 notes", "7 attempts", "3 attachments", "Save separate copy", "Use on this PC"]) {
      expect(ready).toContain(label);
    }
    expect(render(review)).not.toContain("Use on this PC");
    const failed = render({ ...review, canUse: true, phase: "error", error: { code: "local", message: "" } });
    expect(failed).toContain("Save separate copy");
    expect(failed).not.toContain("Use on this PC");
    const conflict = render({ ...review, canUse: true, phase: "conflict", recovery: "/recovered/local" });
    expect(conflict).not.toContain("Use on this PC");
    expect(conflict).toContain("Save separate copy");
    expect(conflict).toContain("Save local copy");
    expect(ready).not.toContain("Save local copy");
    expect(conflict).toContain("/recovered/local");
    expect(render({ ...review, canUse: true, incoming: [incoming, { ...incoming, id: "b" }] })).not.toContain("Use on this PC");
  });
  it.each([["offline", "offline"], ["auth", "connect"], ["quota", "space"], ["corrupt", "verify"], ["folder", "folder"]])(
    "gives actionable %s feedback instead of raw API errors",
    (code, hint) => {
      const html = render({ phase: "error", error: { code, message: "raw-error-do-not-display" } });
      expect(html).toContain('role="alert"');
      expect(html.toLowerCase()).toContain(hint);
      expect(html).not.toContain("raw-error-do-not-display");
    },
  );
});
describe("Drive browser boundary", () => {
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.search = new URLSearchParams({
    client_id: "client.apps.googleusercontent.com", response_type: "code",
    redirect_uri: "http://127.0.0.1:44991/callback", code_challenge_method: "S256", code_challenge: "x".repeat(43),
    state: "s".repeat(32), scope: "https://www.googleapis.com/auth/drive.file",
  }).toString();
  it("opens only the dedicated Google PKCE grant with a loopback callback", () => {
    expect(driveAuthUrl(url.href)).toBe(url.href);
    const invalid = [
      "javascript:void(0)", url.href.replace("accounts.", "example."), url.href.replace("accounts.", "user@accounts."),
      url.href.replace("127.0.0.1", "example.invalid"), url.href.replace("44991", "0"), url.href.replace("S256", "plain"),
      url.href.replace("drive.file", "drive"), url.href + "&scope=extra", url.href + "&redirect_uri=extra",
    ];
    for (const value of invalid) expect(driveAuthUrl(value)).toBeNull();
  });
  it("restricts the browser picker to a single Drive folder authorization", () => {
    const picker = new URL(url);
    picker.searchParams.set("trigger_onepick", "true");
    picker.searchParams.set("allow_folder_selection", "true");
    picker.searchParams.set("mimetypes", "application/vnd.google-apps.folder");
    picker.searchParams.set("prompt", "consent");
    picker.searchParams.set("login_hint", "test@example.invalid");
    expect(driveAuthUrl(picker.href, "pick")).toBe(picker.href);
    expect(driveAuthUrl(picker.href, "connect")).toBeNull();
    expect(driveAuthUrl(url.href, "pick")).toBeNull();
    for (const value of [picker.href + "&allow_multiple=true", picker.href + "&access_token=unsafe", picker.href.replace("apps.folder", "apps.document")]) {
      expect(driveAuthUrl(value, "pick")).toBeNull();
    }
  });
  it("only opens the exact one-time browser chooser URL in picker mode", () => {
    const capability = "Q".repeat(43);
    const chooser = "http://127.0.0.1:52143/drive-picker#" + capability;
    expect(driveAuthUrl(chooser, "pick")).toBe(chooser);
    expect(driveAuthUrl(chooser, "connect")).toBeNull();
    expect(driveAuthUrl(chooser, "pick", new URL(chooser).origin)).toBeNull();
    expect(driveAuthUrl(chooser, "pick", "http://127.0.0.1:4320")).toBe(chooser);
    for (const bad of [
      chooser.replace("127.0.0.1", "localhost"), chooser.replace("127.0.0.1", "[::1]"),
      chooser.replace("http:", "https:"), chooser.replace("52143", "0"),
      chooser.replace("52143", "80"), chooser.replace(":52143", ""),
      chooser.replace("52143", "1023"), chooser.replace("52143", "65536"),
      chooser.replace("127.0.0.1", "user@127.0.0.1"), chooser.replace(/\/drive-picker#/, "/drive-picker?#"),
      chooser.replace(/\/drive-picker#/, "/drive-picker?token=leak#"),
      chooser.replace("drive-picker", "drive-picker/"),
      chooser + "Q", chooser + "%20", chooser.slice(0, -1),
    ]) expect(driveAuthUrl(bad, "pick")).toBeNull();
  });
  it("sends only folder IDs, not arbitrary URL contents", () => {
    expect(driveFolderId("  abc-12_3  ")).toBe("abc-12_3");
    expect(driveFolderId("https://drive.google.com/drive/u/1/folders/study_22?usp=sharing")).toBe("study_22");
    for (const value of ["http://drive.google.com/drive/folders/id", "https://invalid.example/drive/folders/id", "a/b", "x y", "root", "id".repeat(101), "https://drive.google.com/drive/folders/root"]) {
      expect(driveFolderId(value)).toBeNull();
    }
  });
  it("invalidates workspace data after a pull without re-opening account/session calls", async () => {
    const client = new QueryClient();
    for (const key of ["overview", "notes", "classroom-resume", "classroom-progress", "drive", "drive-folders", "session"]) {
      client.setQueryData([key], true);
    }
    await refreshAfterSync(client);
    for (const key of ["overview", "notes", "classroom-resume", "classroom-progress"]) {
      expect(client.getQueryState([key])?.isInvalidated).toBe(true);
    }
    for (const key of ["drive", "drive-folders", "session"]) expect(client.getQueryState([key])?.isInvalidated).toBe(false);
  });
  it("maps controls to explicit JSON actions on the local host", async () => {
    const fetch = vi.fn(async (_path: string, _init: RequestInit) => Response.json(base));
    vi.stubGlobal("fetch", fetch);
    try {
      await api.drive();
      await api.driveFolders();
      await api.driveAction({ action: "folder", id: "study_22" });
      await api.driveAction({ action: "folder", name: "My studies" });
      await api.driveAction({ action: "sync" });
      await api.driveAction({ action: "recover", id: "ref" });
      await api.driveAction({ action: "use", id: "ref" });
      await api.driveAction({ action: "disconnect" });
      await api.driveConnect();
      await api.driveConnect("pick");
      await api.driveAction({ action: "cancel" });
      expect(fetch.mock.calls.map(([path, init]) => [path, init.method, init.body])).toEqual([
        ["/api/drive", "GET", undefined], ["/api/drive/folders", "GET", undefined],
        ["/api/drive/folder", "POST", '{"id":"study_22"}'], ["/api/drive/folder", "POST", '{"name":"My studies"}'],
        ["/api/drive/sync", "POST", "{}"], ["/api/drive/recover", "POST", '{"id":"ref"}'],
        ["/api/drive/use", "POST", '{"id":"ref"}'], ["/api/drive/disconnect", "POST", "{}"],
        ["/api/drive/connect", "POST", "{}"], ["/api/drive/pick", "POST", "{}"], ["/api/drive/cancel", "POST", "{}"],
      ]);
    } finally { vi.unstubAllGlobals(); }
  });
});
