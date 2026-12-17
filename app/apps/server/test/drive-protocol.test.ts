import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { describeSnapshot, indexDrive, inspectRevision, readSnapshot, writeSnapshot } from "../src/drive-protocol.ts";
import type { DriveProvider } from "../src/drive-provider.ts";
const hash = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const summary = { records: 1, notes: 1, attempts: 0, attachments: 0, courses: 0 };
const data = (value = "one") => ({ summary, parts: [
  {key:".tesseract-drive-v1",bytes:Buffer.from("1")},
  {key:"notes/a.md",bytes:Buffer.from(value)},
]});
function fake() {
  const files = new Map<string,{name:string;bytes:Buffer}>();
  const counts = {put:0,get:0};
  const provider = {
    async put(_folder:string,name:string,bytes:Buffer) {
      const id = String(++counts.put); files.set(id, { name, bytes:Buffer.from(bytes) }); return {id};
    },
    async get(id:string,limit:number) {
      counts.get++; const v=files.get(id)!.bytes; expect(v.length).toBeLessThanOrEqual(limit);return v;
    },
    async list() { return [...files].map(([id,{name,bytes}]) => ({id,name,size:bytes.length,sha256Checksum:hash(bytes)})); },
  };
  const client=provider as unknown as DriveProvider;
  const index=async()=>indexDrive(await provider.list());
  return {files,counts,client,index};
}
describe("immutable Drive snapshots", () => {
  it("publishes the manifest last, reuses blobs and downloads only changed content", async () => {
    const {client,index,files,counts}=fake();
    const a=describeSnapshot(data()), b=describeSnapshot(data("two"));
    const first=await writeSnapshot(client,"f",await index(),null,a);
    expect(counts.put).toBe(3);
    expect(files.get("3")!.name).toMatch(/^tesseract-v1-root-/);
    const next=await writeSnapshot(client,"f",await index(),first.id,b);
    expect(counts.put).toBe(5);
    const listed=await index();
    expect(listed.heads).toEqual([next.id]);
    const revision=await inspectRevision(client,listed,next.id);
    expect(revision.parent).toBe(first.id);
    expect(await readSnapshot(client,listed,revision,a)).toEqual(data("two"));
    expect(counts.get).toBe(2); // just the manifest and changed note
  });
  it("preserves divergent heads and tolerates identical duplicate uploads", async () => {
    const {client,index,files}=fake();
    const start=await writeSnapshot(client,"f",await index(),null,describeSnapshot(data()));
    const before=await index();
    const a=await writeSnapshot(client,"f",before,start.id,describeSnapshot(data("a")));
    const b=await writeSnapshot(client,"f",before,start.id,describeSnapshot(data("b")));
    files.set("dup",files.get("1")!);
    expect((await index()).heads.sort()).toEqual([a.id,b.id].sort());
    files.delete("3");
    await expect(index()).rejects.toThrow();
  });
  it("rejects corrupted, swapped and oversized data before touching the workspace", async () => {
    const {client,index,files}=fake();
    const r=await writeSnapshot(client,"f",await index(),null,describeSnapshot(data()));
    const listed=await index();
    const revision=await inspectRevision(client,listed,r.id);
    files.get("2")!.bytes=Buffer.from("two");
    await expect(readSnapshot(client,listed,revision)).rejects.toThrow();
    await expect(index()).rejects.toThrow();
    expect(()=>describeSnapshot({summary,parts:[...data().parts,...data().parts]})).toThrow();
  });
});
