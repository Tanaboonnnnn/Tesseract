import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Folder, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { api, ApiError, type DriveAction, type DriveState } from "../lib/api.ts";
import { driveAuthUrl, driveFolderId, driveStatus } from "../lib/drive.ts";
import { isSavingStudyDrafts, useStudyDraftActivity } from "../lib/study-draft.ts";
import { Button, Card, Field, inputClass, SectionTitle } from "./ui.tsx";

// Never render a provider response, thrown exception, URL, file name, or
// unrecognized error code. These fixed codes are safe to share with support.
const driveIssues = {
  setup: "Google Drive setup could not be verified. Check Advanced setup if you use your own client, then check setup again.",
  auth: "Google access expired or the account changed. Reconnect using the original Google account.",
  "auth-cancelled": "Sign-in did not finish. Use Connect Google Drive again when ready.",
  picker: "Google did not confirm a folder. Try the chooser again, use an authorized folder, or create a private folder here.",
  offline: "Drive is offline. Keep working locally and try again when connected.",
  folder: "Tesseract could not use this folder. Choose an unshared folder you own in My Drive. A link does not grant access.",
  conflict: "Review the copies below or run Sync now to check for changes.",
  quota: "Google Drive reported a storage or request limit. Check your Drive storage, then try again later.",
  corrupt: "Could not verify the Drive copy. Keep your local workspace and check the source device.",
  "sync-pending": "Drive has not confirmed this copy yet. Keep your local workspace.",
  "sync-not-dispatched": "The request to finish this Drive copy was canceled before it was sent.",
  "local-permission": "Sync could not get access to the workspace on this computer. Check that your account can read and write it.",
  "local-space": "There is not enough writable space on this computer for this sync. Free up space without removing your study files or backup.",
  "local-busy": "Another program may be using a workspace file. Close the other program if safe, then retry.",
  "local-invalid": "Sync could not read the local workspace data format. Keep the original data and its backup.",
  "local-limit": "Some study data exceeds a sync limit. Keep your files and backup, and check the Drive sync size limits.",
  "local-asset": "Sync could not read or include a local attachment. Check that the original attachment is present. Keep your files.",
  "local-reference": "Sync found a broken reference in the workspace. Keep your notes and attachments while checking the referenced item.",
  "local-visual": "Some lesson visuals cannot sync safely. Keep the original workspace and its visual files.",
  "local-classroom": "Sync could not read the Classroom data. Keep the original workspace and its database. Do not delete the database.",
  "local-path": "A workspace path is unsupported or conflicts with another path. Keep the original workspace and do not move files in Drive.",
  local: "The local sync step did not finish. Keep your workspace and retry once. If it still fails, report the code below.",
  internal: "An unexpected app error stopped sync. Keep your workspace and report the code below if it happens again.",
  unavailable: "Could not reach Google Drive. Check the connection and try again.",
} as const;
const workspacePathHints = {
  PATH_COLLISION: "Some names in this computer’s workspace would be treated as the same name. Keep both files and a backup; review their names before trying again.",
  UNSAFE_PATH: "Sync could not verify a path in the local workspace. Check whether it is on a redirected or linked folder, or includes an unsupported name. Keep your data unchanged.",
  UNSUPPORTED_FILESYSTEM: "Sync could not verify this computer’s workspace filesystem. Keep the original workspace and its backup.",
  INVALID_PATH: "Open the intended local Tesseract workspace on this computer and check that its folder and names are valid. The Google Drive folder is not the cause reported here.",
  WRONG_FOLDER: "Open the intended local Tesseract workspace, not a general folder such as your home folder. Keep the existing files; changing the Google Drive folder won’t fix this.",
  OVERLAP: "The local workspace and sync’s temporary location overlap. Keep the existing workspace and backup; check that temporary locations are outside the workspace.",
} as const;
function issueDetails(code: string, detail?: string) {
  const safe = Object.hasOwn(driveIssues, code) ? code as keyof typeof driveIssues : "unavailable";
  const reason = safe === "local-path" && detail && Object.hasOwn(workspacePathHints, detail)
    ? detail as keyof typeof workspacePathHints : undefined;
  return { code: safe, text: reason ? workspacePathHints[reason] : driveIssues[safe], reason };
}
function DriveIssueNote({ code, reason }: { code: string; reason?: string }) {
  const issue = issueDetails(code, reason);
  return (
    <div role="alert" className="space-y-1 border-l-2 border-amber-500 pl-3">
      <p>{issue.text}</p>
      <p className="text-xs muted">Error code: <code>{issue.code}</code>{issue.reason && <> · <code>{issue.reason}</code></>}</p>
    </div>
  );
}

function timestamp(iso: string) {
  return <time dateTime={iso}>{new Date(iso).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" })}</time>;
}

export function DriveAccess() {
  const session = useQuery({ queryKey: ["session"], queryFn: api.session, networkMode: "always" });
  const desktop = session.data?.local === true && !!session.data.desktop;
  const status = useQuery({ ...driveStatus, enabled: desktop });
  if (!desktop || status.data?.available === false) return null;
  return (
    <Card className="mb-6 min-w-0 text-sm [overflow-wrap:anywhere] [&_button]:min-h-11 [&_button]:enabled:active:opacity-75 [&_button]:focus-visible:outline-2 [&_button]:focus-visible:outline-offset-2">
      <SectionTitle>Google Drive</SectionTitle>
      {status.isError ? (
        <div className="flex flex-wrap items-center gap-2">
          <p role="alert">Could not check Drive on this computer.</p>
          <Button variant="ghost" disabled={status.isFetching} onClick={() => void status.refetch()}>Check again</Button>
        </div>
      ) : status.data ? (
        <DriveControls state={status.data} checking={status.isFetching} check={() => void status.refetch()} />
      ) : <p role="status">Checking Drive…</p>}
    </Card>
  );
}

type Action = DriveAction | { action: "connect" } | { action: "pick" };
function DriveControls({ state, checking, check }: { state: DriveState; checking: boolean; check: () => void }) {
  const client = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [login, setLogin] = useState<{ url: string; picking: boolean } | null>(null);
  const { account, folder, busy, pendingAuth, configured, lastSync } = state;
  const drafts = useStudyDraftActivity();
  const unsavedDrafts = !!(drafts.saving || drafts.unsaved);

  const change = useMutation({
    mutationKey: ["drive-action"], networkMode: "always", retry: false, gcTime: 0,
    mutationFn: async (input: Action) => {
      if (input.action !== "connect" && input.action !== "pick") return api.driveAction(input);
      const url = driveAuthUrl((await api.driveConnect(input.action)).url, input.action, window.location.origin);
      if (!url) throw new ApiError("internal", "Invalid browser handoff", 400);
      // A popup may be denied by the browser, or handed off to the OS by the desktop shell.
      setLogin({ url, picking: input.action === "pick" });
      window.open(url, "_blank", "noopener,noreferrer");
      return api.drive();
    },
    onSuccess: async (result, input) => {
      await client.cancelQueries({ queryKey: driveStatus.queryKey });
      client.setQueryData(driveStatus.queryKey, result);
      if (input.action === "disconnect" || (input.action === "folder" && result.available && !result.error)) {
        setEditing(false);
        client.removeQueries({ queryKey: ["drive-folders"] });
      }
    },
    onError: () => void client.invalidateQueries({ queryKey: driveStatus.queryKey }),
  });
  useEffect(() => {
    if (pendingAuth || change.isPending) return;
    // Reselecting the same folder through Google completes the edit without changing its ID.
    if (login?.picking && change.isSuccess && change.variables.action === "pick" && !state.error && folder) setEditing(false);
    setLogin(null);
  }, [pendingAuth, change.isPending, change.isSuccess, change.variables, login, state.error, folder]);
  useEffect(() => setEditing(false), [folder?.id]);
  const locked = change.isPending || busy;
  const run = (input: Action) => {
    if (input.action === "sync" && isSavingStudyDrafts(client)) return;
    if ((locked && input.action !== "cancel") || client.isMutating({ mutationKey: ["drive-action"] })) return;
    change.mutate(input);
  };
  const failed = change.error instanceof ApiError ? change.error.code : change.error ? "unavailable" : state.error?.code;
  const reconnect = configured && (failed === "auth" || state.error?.code === "auth");
  const choosing = account && !state.restorePending && !state.publicationPending && (!folder || editing);
  const checkingFolder = !!state.checkingFolder;
  const syncing = !checkingFolder && (state.phase === "syncing" || (change.isPending && change.variables.action === "sync"));

  return (
    <div className="space-y-3">
      <p>When connected, Tesseract checks for changes each time it opens. Sync manually before switching computers. You can keep working offline.</p>
      {failed && <DriveIssueNote code={failed} reason={change.error || state.restorePending ? undefined : state.error?.reason} />}
      {state.publicationPending && !busy && (
        <p role="status" className="text-xs muted">
          Drive has not confirmed the earlier attempt. Checking again only verifies that attempt. You can keep studying offline in this workspace.
        </p>
      )}
      {folder && unsavedDrafts && (
        <p role="status" className="text-xs muted">
          {drafts.unsaved ? "An unfinished quiz has unsaved changes. Only saved work will sync. Return to the quiz to retry saving.": "Saving an unfinished quiz on this computer. Sync now will be available when it’s saved."}
        </p>
      )}
      {!configured && (
        <div className="space-y-2">
          <p>Google Drive is not configured on this computer. You can still work locally.</p>
          <details>
            <summary className="cursor-pointer py-2 font-medium">Advanced setup</summary>
            <p>To use your own client, enable Google Drive API and save your Desktop app OAuth JSON at the location below. Use the same client on both computers. Keep the file private.</p>
            {state.clientFile && <code className="mt-2 block select-all">{state.clientFile}</code>}
          </details>
          <Button variant="ghost" disabled={locked || checking} onClick={check}>{checking ? "Checking…" : "Check setup"}</Button>
        </div>
      )}
      {pendingAuth ? (
        <div>
          <p role="status">
            {login?.picking ? "Select one private folder in your browser, confirm the selection, then return here." : "Finish the Google request in your browser."} This request expires in five minutes.
          </p>
          {login?.picking && state.pickerMode !== "browser" && (
            <p className="mt-1 text-xs muted">If Google shows no Select or Insert button after highlighting the folder, cancel here. You can use an authorized folder or create a new private folder instead.</p>
          )}
          <div className="mt-2 flex flex-wrap gap-2">
            {login && <Button variant="ghost" onClick={() => window.open(login.url, "_blank", "noopener,noreferrer")}>
              {login.picking ? "Open folder chooser" : "Open Google sign-in"}
            </Button>}
            <Button variant="ghost" disabled={change.isPending} onClick={() => run({ action: "cancel" })}>
              {login?.picking ? "Cancel folder selection" : "Cancel sign-in"}
            </Button>
          </div>
        </div>
      ) : !account ? configured && (
        <Button disabled={locked} onClick={() => run({ action: "connect" })}>{locked ? "Connecting…" : "Connect Google Drive"}</Button>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <p><bdi>{account.email}</bdi></p>
              {folder && <p className="mt-1 flex items-center gap-1.5"><Folder size={16} className="shrink-0" aria-hidden /><bdi>{folder.name}</bdi></p>}
            </div>
            <div className="flex flex-wrap gap-1">
              {reconnect && <Button disabled={locked} onClick={() => run({ action: "connect" })}>Reconnect Google Drive</Button>}
              {folder && !choosing && (!reconnect || state.restorePending) && (
                <>
                  <Button disabled={locked || !configured || !!drafts.saving} onClick={() => run({ action: "sync" })}>
                    <RefreshCw size={15} aria-hidden className={syncing ? "motion-safe:animate-spin" : ""} />
                    {syncing ? "Syncing…" : checkingFolder ? "Checking folder…" : state.publicationPending ? "Check pending sync" : "Sync now"}
                  </Button>
                  {!state.restorePending && !state.publicationPending && <Button variant="ghost" disabled={locked || !configured} onClick={() => setEditing(true)}>Change folder</Button>}
                </>
              )}
              <Button variant="ghost" disabled={locked} onClick={() => run({ action: "disconnect" })}>Disconnect</Button>
            </div>
          </div>
          <p role="status" aria-atomic="true" className="text-xs muted">
            {locked && (checkingFolder ? "Checking the selected folder without uploading…" : syncing ? "Syncing… " : "Working… ")}
            {lastSync ? <>{failed || locked ? "Last successful sync:" : "Last sync:"} {timestamp(lastSync)}</> :
              folder && !locked && !failed && state.phase === "idle" && (state.initialUploadPending
                ? "Folder linked. No study data has been uploaded. Select Sync now to make the first copy."
                : "Not synced yet.")}
          </p>
          {state.restorePending && !busy && (
            <div role="alert" className="space-y-1 border-l-2 border-amber-500 pl-3">
              <p>Restore interrupted. Select Sync now to check the workspace again. Don’t upload files to another folder until you recover a complete copy.</p>
              <p className="text-xs">Disconnect only removes the link on this PC. Your local data, backup and Drive copies stay intact.</p>
            </div>
          )}
          {choosing && configured && !reconnect && (
            <FolderChoice
              key={account.email} locked={locked} browserPicker={state.pickerMode === "browser"}
              cancel={folder ? () => { setEditing(false); change.reset(); } : undefined} run={run}
            />
          )}
          {!choosing && (state.incoming.length > 0 || state.phase === "conflict") && (
            <DrivePreview state={state} locked={locked || !configured} run={run} />
          )}
          {state.recovery && <p role="status">Separate copy saved on this computer: <code className="select-all">{state.recovery}</code></p>}
        </>
      )}
      {!account && !pendingAuth && !state.publicationPending && state.error?.code === "setup" && (
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="ghost" disabled={locked} onClick={() => run({ action: "disconnect" })}>Reset device link</Button>
          <span className="text-xs muted">Removes the connection on this PC, not your study data.</span>
        </div>
      )}
    </div>
  );
}

function FolderChoice({ locked, cancel, run, browserPicker }: { locked: boolean; cancel?: () => void; run: (input: Action) => void; browserPicker: boolean }) {
  const list = useQuery({
    queryKey: ["drive-folders"], queryFn: ({ signal }) => api.driveFolders(signal),
    networkMode: "always", enabled: !locked, retry: false, gcTime: 0, refetchOnWindowFocus: false,
  });
  const [choice, setChoice] = useState("");
  const [create, setCreate] = useState(false);
  const [folderName, setFolderName] = useState("Tesseract");
  const [link, setLink] = useState("");
  const id = list.data?.folders.find(f => choice === "id:" + f.id)?.id;
  const linkId = driveFolderId(link);
  const name = folderName.trim();
  const validName = !!name && !/^(?:\.|\.\.)$|[\\/\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(name);
  return (
    <section aria-label="Choose a private Drive folder" className="space-y-3 border-t border-[var(--line)] pt-3">
      <div>
        <h3 className="font-medium">Choose a private folder</h3>
        <p className="mt-1">Use a folder you own in <strong>My Drive</strong> with <strong>General access: Restricted</strong> and no other people with access.</p>
        <p className="mt-1 text-xs muted">Choose the same folder on each computer. Tesseract checks an existing folder without uploading. On a fresh workspace it can load one verified copy automatically.</p>
      </div>
      {!!list.data?.folders.length && (
        <form className="flex flex-wrap items-end gap-2" onSubmit={event => {
          event.preventDefault();
          if (!locked && id) run({ action: "folder", id });
        }}>
          <div className="min-w-0 flex-[1_1_16rem]">
            <Field label="Drive folder">
              <select className={inputClass + " min-h-11 min-w-0"} disabled={locked} value={choice} onChange={e => setChoice(e.target.value)}>
                <option value="">Select an authorized folder</option>
                {list.data.folders.map(f => <option key={f.id} value={"id:" + f.id}>{f.name} · {f.id.slice(-8)}</option>)}
              </select>
            </Field>
          </div>
          <Button type="submit" disabled={locked || !id}>Choose folder</Button>
        </form>
      )}
      {list.isFetching && !list.data && <p role="status" className="text-xs muted">Looking for authorized folders…</p>}
      {list.data?.folders.length === 0 && <p className="text-xs muted">No authorized folders found yet.</p>}
      {list.error && <div role="alert">
        {issueDetails(list.error instanceof ApiError ? list.error.code : "unavailable").text}
        {list.error instanceof ApiError && list.error.code === "auth"
          ? <Button type="button" variant="ghost" disabled={locked} onClick={() => run({ action: "connect" })}>Reconnect Google Drive</Button>
          : <Button type="button" variant="ghost" disabled={locked || list.isFetching} onClick={() => void list.refetch()}>Retry list</Button>}
      </div>}
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant={list.data?.folders.length ? "ghost" : "primary"} disabled={locked} onClick={() => run({ action: "pick" })}>Choose from Google Drive</Button>
        <Button type="button" variant="ghost" disabled={locked} aria-expanded={create} onClick={() => setCreate(!create)}>Create a new folder</Button>
        {cancel && <Button type="button" variant="ghost" disabled={locked} onClick={cancel}>Cancel</Button>}
      </div>
      {create && (
        <form className="space-y-2" onSubmit={event => {
          event.preventDefault();
          if (!locked && validName) run({ action: "folder", name });
        }}>
          <Field label="New folder name in My Drive">
            <input className={inputClass + " min-h-11"} disabled={locked} value={folderName} autoComplete="off" spellCheck={false}
              required maxLength={128} aria-invalid={!!folderName && !validName} onChange={e => setFolderName(e.target.value)} />
          </Field>
          {folderName && !validName && <p role="alert">Use a folder name without slashes or control characters.</p>}
          <p className="text-xs muted">Already synced on another computer? Choose that folder instead of creating a second one.</p>
          <p className="text-xs muted">A new folder stays empty until you select Sync now.</p>
          <Button type="submit" disabled={locked || !validName}>Create folder</Button>
        </form>
      )}
      <details>
        <summary className="min-h-11 cursor-pointer py-2 text-xs font-medium">Use an authorized folder link</summary>
        <form className="space-y-2" onSubmit={event => {
          event.preventDefault();
          if (!locked && linkId) run({ action: "folder", id: linkId });
        }}>
          <p className="text-xs muted">
            A link does not give Tesseract access. Use it only for a private folder Tesseract already has permission to use. Do not change access to “Anyone with the link.”
            {!browserPicker && " If you use your own OAuth client, the browser chooser requires Google Picker API in that project."}
          </p>
          <Field label="Google Drive folder link or ID">
            <input className={inputClass + " min-h-11"} disabled={locked} value={link} autoComplete="off" spellCheck={false}
              required maxLength={2048} aria-invalid={!!link && !linkId} placeholder="https://drive.google.com/drive/folders/…" onChange={e => setLink(e.target.value)} />
          </Field>
          {link && !linkId && <p role="alert">Enter a valid Google Drive folder link or ID.</p>}
          <Button type="submit" disabled={locked || !linkId}>Use folder link</Button>
        </form>
      </details>
    </section>
  );
}

function count(n: number, label: string) {
  return n + " " + label + (n === 1 ? "" : "s");
}

function DrivePreview({ state, locked, run }: { state: DriveState; locked: boolean; run: (input: DriveAction) => void }) {
  const canUse = state.phase === "review" && !state.restorePending && state.canUse && state.incoming.length === 1;
  return (
    <section className="space-y-2 border-t border-[var(--line)] pt-3">
      <h3 className="font-medium">{state.phase === "conflict" ? "Copies have diverged" : "Review before restoring"}</h3>
      <p>{canUse
        ? "This workspace is empty. Use the Drive copy here or save it separately."
        : <>Save a separate workspace without replacing your data.{!state.restorePending && !state.publicationPending && " Choose a new folder to sync independently."}</>}</p>
      {state.phase === "conflict" && <Button disabled={locked} variant="ghost" onClick={() => run({ action: "recover", id: "local" })}>Save local copy</Button>}
      <ul className="divide-y divide-[var(--line)]">
        {state.incoming.map(({ id, createdAt, summary: s }) => (
          <li key={id} className="flex flex-wrap items-center justify-between gap-2 py-2">
            <div>
              <p>Drive copy · {timestamp(createdAt)} · {id.slice(0, 8)}</p>
              <p className="mt-1 text-xs muted">{count(s.courses, "course")} · {count(s.notes, "note")} · {count(s.attempts, "attempt")} · {count(s.attachments, "attachment")} · {count(s.records, "record")}</p>
            </div>
            <div className="flex flex-wrap gap-1">
              {canUse && <Button disabled={locked} onClick={() => run({ action: "use", id })}>Use on this PC</Button>}
              <Button variant="ghost" disabled={locked} onClick={() => run({ action: "recover", id })}>Save separate copy</Button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
