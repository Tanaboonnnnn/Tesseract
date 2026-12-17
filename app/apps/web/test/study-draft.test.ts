import { describe, expect, it, vi } from "vitest";
import { ApiError } from "../src/lib/api.ts";
import { StudyDraftQueue } from "../src/lib/study-draft.ts";

type Draft = {revision: string; token: string | null; answers: (string | number | null)[]; position: number | null};
const empty: Draft = {revision: "immutable-quiz-revision", token: null, answers: [null, null], position: null};
const editAt = (position: number, answer: string | number) => (prior: Draft): Draft => ({
  ...prior, position, answers: prior.answers.map((value, index) => index === position ? answer : value),
});

describe("local study draft writes", () => {
  it("serializes a fast pair of edits and carries only the successful CAS token", async () => {
    const committed: Draft[] = [];
    let finish!: (value: Draft) => void;
    const first = new Promise<Draft>(r => { finish = r; });
    const save = vi.fn(async (value: Draft) => value.token === null ? first : {...value, token:"second"});
    const queue = new StudyDraftQueue<Draft>(saved => { committed.push(saved); });
    queue.edit(empty, editAt(0, 1), save);
    await Promise.resolve();
    const latestQuery: Draft = {...empty, token:"already changed elsewhere"};
    queue.edit(latestQuery, editAt(1, "partial text"), save);
    expect(save).toHaveBeenCalledTimes(1);
    expect(queue.getSnapshot()).toMatchObject({saving:true, draft:{answers:[1,"partial text"],position:1}});
    finish({...save.mock.calls[0]![0], token:"first"});
    expect(await queue.flush()).toBe(true);
    expect(save.mock.calls[1]?.[0]).toMatchObject({token:"first", answers:[1,"partial text"], position:1});
    expect(committed.at(-1)?.token).toBe("second");
    expect(queue.getSnapshot()).toEqual({draft:undefined,saving:false,problem:null});
  });

  it("leaves the draft intact and refuses implicit retry after a failure", async () => {
    const saved = vi.fn();
    const queue = new StudyDraftQueue<Draft>(saved);
    const fail = vi.fn(async () => { throw new TypeError("synthetic network failure"); });
    queue.edit(empty, editAt(0, "keep this"), fail);
    expect(await queue.flush()).toBe(false);
    expect(queue.getSnapshot()).toMatchObject({saving:false,problem:"save",draft:{answers:["keep this",null]}});
    queue.edit(empty, editAt(1, 2), fail);
    expect(await queue.flush()).toBe(false);
    expect(fail).toHaveBeenCalledTimes(1);
    expect(await queue.retry(async value => ({...value, token:"saved"}))).toBe(true);
    expect(saved).toHaveBeenCalledWith({...empty, token:"saved", answers:["keep this",2], position:1});
  });

  it("never overwrites a conflicting CAS token or discards more recent unsaved edits", async () => {
    const queue = new StudyDraftQueue<Draft>(() => {});
    const conflict = vi.fn(async () => { throw new ApiError("CONFLICT", "synthetic conflict", 409); });
    queue.edit(empty, editAt(0, "mine"), conflict);
    expect(await queue.flush()).toBe(false);
    const conflicted = queue.getSnapshot();
    expect(conflicted).toMatchObject({problem:"conflict", draft:{token:null,answers:["mine",null]}});
    queue.edit({...empty, token:"theirs"}, editAt(1, "also mine"), conflict);
    expect(queue.discardIfUnchanged(conflicted.draft)).toBe(false);
    expect(await queue.retry(conflict)).toBe(false);
    expect(conflict).toHaveBeenCalledTimes(1);
    expect(queue.discardIfUnchanged(queue.getSnapshot().draft)).toBe(true);
    expect(await queue.flush()).toBe(true);
  });
});
