import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect, useSyncExternalStore } from "react";
import { ApiError } from "./api.ts";

export interface StudyDraftRecord { revision: string; token: string | null }
type Problem = "save" | "conflict";
type Save<D> = (draft: D) => Promise<D>;
interface Pending<D> { draft: D | undefined; saving: boolean; problem: Problem | null }

/** One local CAS writer per quiz or lesson. Keep newer edits while a write is
 * in flight, but never adopt a refetch's CAS token for uncommitted answers. */
export class StudyDraftQueue<D extends StudyDraftRecord> {
  #draft?: D;
  #flight?: Promise<boolean>;
  #problem: Problem | null = null;
  #view: Pending<D> = { draft: undefined, saving: false, problem: null };
  #listeners = new Set<() => void>();
  readonly #onSaved: (saved: D) => void | Promise<void>;
  readonly #onChanged: () => void;
  readonly getSnapshot = () => this.#view;
  readonly subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  };
  constructor(onSaved: (saved: D) => void | Promise<void>, onChanged = () => {}) {
    this.#onSaved = onSaved;
    this.#onChanged = onChanged;
  }

  #notify() {
    this.#view = { draft: this.#draft, saving: !!this.#flight, problem: this.#problem };
    this.#onChanged();
    this.#listeners.forEach(listener => listener());
  }
  edit(current: D | undefined, change: (previous: D) => D, save: Save<D>) {
    const prior = this.#draft ?? current;
    if (!prior) return;
    const next = change(prior);
    if (next === prior) return;
    this.#draft = { ...next, revision: prior.revision, token: prior.token };
    if (this.#flight || this.#problem) this.#notify();
    else void this.retry(save);
  }
  retry(save: Save<D>): Promise<boolean> {
    if (this.#flight) return this.#flight;
    if (!this.#draft) return Promise.resolve(true);
    if (this.#problem === "conflict") return Promise.resolve(false);
    this.#problem = null;
    this.#flight = Promise.resolve().then(async () => {
      try {
        while (this.#draft) {
          const sent = this.#draft;
          try {
            const saved = await save(sent);
            if (saved?.revision !== sent.revision || (saved.token !== null && typeof saved.token !== "string")) {
              throw new Error("Unexpected draft response");
            }
            await this.#onSaved(saved);
            if (this.#draft === sent) this.#draft = undefined;
            else if (this.#draft) this.#draft = { ...this.#draft, token: saved.token };
          } catch (error) {
            this.#problem = error instanceof ApiError && error.status === 409 ? "conflict" : "save";
            return false;
          }
        }
        return true;
      } finally {
        this.#flight = undefined;
        this.#notify();
      }
    });
    this.#notify();
    return this.#flight;
  }
  flush(): Promise<boolean> {
    // Submit can await the already-started edit; never retry a failed edit
    // or silently discard one merely because the person requested sync/grading.
    return this.#flight ?? Promise.resolve(!this.#draft);
  }
  discardIfUnchanged(draft: D | undefined): boolean {
    if (this.#flight || this.#draft !== draft) return false;
    this.#draft = undefined;
    this.#problem = null;
    this.#notify();
    return true;
  }
}

const emptyActivity = { saving: 0, unsaved: 0 };
class StudyDraftWorkspace {
  #queues = new Map<string, StudyDraftQueue<StudyDraftRecord>>();
  #snapshot = emptyActivity;
  #listeners = new Set<() => void>();
  readonly getSnapshot = () => this.#snapshot;
  readonly subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  };
  #refresh = () => {
    let saving = 0, unsaved = 0;
    for (const queue of this.#queues.values()) {
      const pending = queue.getSnapshot();
      if (pending.saving) saving++;
      else if (pending.draft) unsaved++;
    }
    if (saving === this.#snapshot.saving && unsaved === this.#snapshot.unsaved) return;
    this.#snapshot = {saving, unsaved};
    this.#listeners.forEach(listener => listener());
  };
  queue<D extends StudyDraftRecord>(id: string, onSaved: (saved: D) => Promise<void>) {
    // All consumers of a given key share the same resource's draft type.
    const existing = this.#queues.get(id);
    if (existing) return existing as unknown as StudyDraftQueue<D>;
    const created = new StudyDraftQueue<D>(onSaved, this.#refresh);
    this.#queues.set(id, created as unknown as StudyDraftQueue<StudyDraftRecord>);
    return created;
  }
}
const workspaces = new WeakMap<QueryClient, StudyDraftWorkspace>();
function draftWorkspace(client: QueryClient) {
  let workspace = workspaces.get(client);
  if (!workspace) workspaces.set(client, workspace = new StudyDraftWorkspace());
  return workspace;
}
export function isSavingStudyDrafts(client: QueryClient) {
  return draftWorkspace(client).getSnapshot().saving > 0;
}
export function useStudyDraftActivity() {
  const workspace = draftWorkspace(useQueryClient());
  return useSyncExternalStore(workspace.subscribe, workspace.getSnapshot, () => emptyActivity);
}
export function useWarnUnsavedStudyDrafts() {
  const {saving, unsaved} = useStudyDraftActivity();
  useEffect(() => {
    if (!saving && !unsaved) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    // Native shutdown behavior varies by shell. Report a save as complete
    // only after the local host acknowledges it, regardless of this guard.
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [saving, unsaved]);
}

export function useStudyDraft<D extends StudyDraftRecord>({key, load, save, enabled = true}: {
  key: readonly string[];
  load: (signal?: AbortSignal) => Promise<D>;
  save: Save<D>;
  enabled?: boolean;
}) {
  const client = useQueryClient();
  const queue = draftWorkspace(client).queue<D>(JSON.stringify(key), async saved => {
    await client.cancelQueries({queryKey: key, exact: true});
    client.setQueryData(key, saved);
  });
  const query = useQuery({queryKey: key, queryFn: ({signal}) => load(signal), enabled, networkMode: "always", retry: false});
  const pending = useSyncExternalStore(queue.subscribe, queue.getSnapshot, queue.getSnapshot);
  return {
    draft: pending.draft ?? query.data,
    ready: !!(pending.draft ?? query.data),
    saving: pending.saving,
    problem: pending.problem,
    loadFailed: query.isError && !query.data,
    update: (change: (current: D) => D) => queue.edit(query.data, change, save),
    retry: () => { void queue.retry(save); },
    checkAgain: () => { void query.refetch(); },
    flush: () => queue.flush(),
    readLatest: () => queue.getSnapshot().draft ?? client.getQueryData<D>(key),
    useSaved: async () => {
      const initial = queue.getSnapshot();
      if (initial.saving) return false;
      const actual = await query.refetch();
      return actual.isSuccess && queue.discardIfUnchanged(initial.draft);
    },
  };
}
