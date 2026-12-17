import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Folder, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { api, ApiError, type DriveAction, type DriveState } from "../lib/api.ts";
import { driveAuthUrl, driveFolderId, driveStatus } from "../lib/drive.ts";
import { Button, Card, Field, inputClass, SectionTitle } from "./ui.tsx";

// Don't render provider messages, URLs or exception details from an unsuccessful request.
function explanation(code: string) {
  switch (code) {
    case "setup": return "Check the desktop OAuth client file and enable Google Drive API for that project.";
    case "auth": return "Google access expired or the account changed. Reconnect with the same Google account.";
    case "offline": return "Drive is offline. Keep working locally and try again when connected.";
    case "folder": return "Check that the folder is private, still exists and is authorized for Tesseract, or choose another folder.";
    case "conflict": return "Review the copies below or run Sync now to check for changes.";
    case "quota": return "Check your free space and Google Drive limits, then try again.";
    case "corrupt": return "Could not verify the Drive copy. Keep your local workspace and check the source device.";
    case "local": return "Check this computer’s workspace permissions and free space, then try again.";
    default: return "Could not reach Google Drive. Check the connection and try again.";
  }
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

  const change = useMutation({
    mutationKey: ["drive-action"], networkMode: "always", retry: false, gcTime: 0,
    mutationFn: async (input: Action) => {
      if (input.action !== "connect" && input.action !== "pick") return api.driveAction(input);
      const url = driveAuthUrl((await api.driveConnect(input.action)).url, input.action);
      if (!url) throw new ApiError("auth", "Invalid sign-in address", 400);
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
    if ((locked && input.action !== "cancel") || client.isMutating({ mutationKey: ["drive-action"] })) return;
    change.mutate(input);
  };
  const failed = change.error instanceof ApiError ? change.error.code : change.error ? "unavailable" : state.error?.code;
  const reconnect = configured && (failed === "auth" || state.error?.code === "auth");
  const choosing = account && !state.restorePending && (!folder || editing);
  const syncing = state.phase === "syncing" || (change.isPending && change.variables.action === "sync");

  return (
    <div className="space-y-3">
      <p>Sync your study data each time Tesseract opens. You can work offline and sync manually before switching computers.</p>
      {!configured && (
        <div className="space-y-2">
          <p>This preview needs a Google OAuth desktop client file on this computer.</p>
          <details>
            <summary className="cursor-pointer py-2 font-medium">Advanced setup</summary>
            <p>Enable the Google Drive API and save the same desktop OAuth client file on both computers. See docs/DRIVE.md.</p>
            {state.clientFile && <code className="mt-2 block select-all">{state.clientFile}</code>}
          </details>
          <Button variant="ghost" disabled={locked || checking} onClick={check}>{checking ? "Checking…" : "Check setup"}</Button>
        </div>
      )}
      {pendingAuth ? (
        <div>
          <p role="status">
            {login?.picking ? "Choose one private folder in your browser." : "Finish signing in to Google in your browser."} This request expires in five minutes.
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            {login && <Button variant="ghost" onClick={() => window.open(login.url, "_blank", "noopener,noreferrer")}>
              {login.picking ? "Open folder chooser" : "Open Google sign-in"}
            </Button>}
            <Button variant="ghost" disabled={change.isPending} onClick={() => run({ action: "cancel" })}>Cancel sign-in</Button>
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
                  <Button disabled={locked || !configured} onClick={() => run({ action: "sync" })}>
                    <RefreshCw size={15} aria-hidden className={syncing ? "motion-safe:animate-spin" : ""} />
                    {syncing ? "Syncing…" : "Sync now"}
                  </Button>
                  {!state.restorePending && <Button variant="ghost" disabled={locked || !configured} onClick={() => setEditing(true)}>Change folder</Button>}
                </>
              )}
              <Button variant="ghost" disabled={locked} onClick={() => run({ action: "disconnect" })}>Disconnect</Button>
            </div>
          </div>
          <p role="status" aria-atomic="true" className="text-xs muted">
            {locked && (syncing ? "Syncing… " : "Working… ")}
            {lastSync ? <>Last sync: {timestamp(lastSync)}</> : folder && !locked && !failed && state.phase === "idle" &&
              "Not synced yet. Select Sync now or wait for the next launch."}
          </p>
          {state.restorePending && !busy && (
            <div role="alert" className="space-y-1 border-l-2 border-amber-500 pl-3">
              <p>Restore interrupted. Select Sync now to check the workspace again. Don’t upload files to another folder until you recover a complete copy.</p>
              <p className="text-xs">Disconnect only removes the link on this PC. Your local data, backup and Drive copies stay intact.</p>
            </div>
          )}
          {choosing && configured && !reconnect && (
            <FolderChoice
              key={account.email} locked={locked}
              cancel={folder ? () => { setEditing(false); change.reset(); } : undefined} run={run}
            />
          )}
          {!choosing && (state.incoming.length > 0 || state.phase === "conflict") && (
            <DrivePreview state={state} locked={locked || !configured} run={run} />
          )}
          {state.recovery && <p role="status">Separate copy saved on this computer: <code className="select-all">{state.recovery}</code></p>}
        </>
      )}
      {failed && <p role="alert" className="border-l-2 border-amber-500 pl-3">{explanation(failed)}</p>}
      {!account && !pendingAuth && state.error?.code === "setup" && (
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="ghost" disabled={locked} onClick={() => run({ action: "disconnect" })}>Reset device link</Button>
          <span className="text-xs muted">Removes the connection on this PC, not your study data.</span>
        </div>
      )}
    </div>
  );
}

function FolderChoice({ locked, cancel, run }: { locked: boolean; cancel?: () => void; run: (input: Action) => void }) {
  const list = useQuery({
    queryKey: ["drive-folders"], queryFn: ({ signal }) => api.driveFolders(signal),
    networkMode: "always", enabled: !locked, retry: false, gcTime: 0, refetchOnWindowFocus: false,
  });
  const [choice, setChoice] = useState("");
  const [value, setValue] = useState("");
  const create = choice === "new";
  const id = choice === "link" ? driveFolderId(value) : list.data?.folders.find(f => choice === "id:" + f.id)?.id;
  const name = value.trim();
  const valid = create ? !!name && !/^(?:\.|\.\.)$|[\\/\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(name) : !!id;
  return (
    <form className="space-y-3 border-t border-[var(--line)] pt-3" onSubmit={event => {
      event.preventDefault();
      if (!locked && valid) run(create ? { action: "folder", name } : { action: "folder", id: id! });
    }}>
      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-0 flex-[1_1_16rem]">
          <Field label="Drive folder">
            <select className={inputClass + " min-h-11 min-w-0"} disabled={locked} value={choice}
              onChange={e => { setChoice(e.target.value); setValue(""); }}>
              <option value="">{list.isFetching ? "Looking for folders…" : "Select a folder or create one"}</option>
              {list.data?.folders.map(f => <option key={f.id} value={"id:" + f.id}>{f.name} · {f.id.slice(-8)}</option>)}
              <option value="link">Paste a folder link or ID</option>
              <option value="new">Create a new folder</option>
            </select>
          </Field>
        </div>
        <Button type="button" variant="ghost" disabled={locked} onClick={() => run({ action: "pick" })}>Choose from Google Drive</Button>
      </div>
      {list.error && <div role="alert">
        {explanation(list.error instanceof ApiError ? list.error.code : "unavailable")}
        {list.error instanceof ApiError && list.error.code === "auth"
          ? <Button type="button" disabled={locked} onClick={() => run({ action: "connect" })}>Reconnect Google Drive</Button>
          : <Button type="button" variant="ghost" disabled={locked || list.isFetching} onClick={() => void list.refetch()}>Retry list</Button>}
      </div>}
      {(create || choice === "link") && (
        <Field label={create ? "New folder name in My Drive" : "Google Drive folder link or ID"}>
          <input className={inputClass + " min-h-11"} disabled={locked} value={value} autoComplete="off" spellCheck={false}
            required maxLength={create ? 128 : 2048} aria-invalid={!!value && !valid}
            placeholder={create ? "Tesseract" : "https://drive.google.com/drive/folders/…"} onChange={e => setValue(e.target.value)} />
        </Field>
      )}
      {value && !valid && <p role="alert">{create ? "Use a folder name without slashes or control characters." : "Enter a valid Google Drive folder link or ID."}</p>}
      <p className="text-xs muted">
        {list.data?.folders.length === 0 && "No authorized folders found. "}
        Choose the same private folder on each computer. Select Sync now to transfer study data, including notes and attachments, or wait for the next launch.
        A link only works if Tesseract already has access. The browser chooser needs Google Picker API in the same project.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={locked || !valid}>{create ? "Create folder" : "Choose folder"}</Button>
        {cancel && <Button type="button" variant="ghost" disabled={locked} onClick={cancel}>Cancel</Button>}
      </div>
    </form>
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
        : <>Save a separate workspace without replacing your data.{!state.restorePending && " Choose a new folder to sync independently."}</>}</p>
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
