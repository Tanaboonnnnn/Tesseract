/** Drive's own filesystem adapter. The installed Windows sidecar gives Store
 * a Rust-canonical verbatim DOS path. Keep that spelling as the account/storage
 * identity; use an independently validated DOS alias only for local Drive I/O. */
import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { checkedWorkspaceRoot } from "./desktop-import.ts";
import { ImportFailure } from "./desktop-import-db.ts";

const VERBATIM_DOS_PREFIX = "\\\\?\\";
const RESERVED = /^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;

/** Lexical alias ONLY for exact direct verbatim DOS input. It does not
 * authorize any filesystem activity without checkedDriveWorkspaceRoot.
 * Non-Windows/already ordinary paths keep their previous strict guards. */
export function driveLocalPathSpelling(input: string, platform = process.platform): string {
  if (platform !== "win32" || !input.startsWith(VERBATIM_DOS_PREFIX)) return input;
  return strictWindowsDosPath(input.slice(VERBATIM_DOS_PREFIX.length));
}

function strictWindowsDosPath(dos:string):string {
  const parts = dos.slice(3).split("\\");
  if (!/^[a-z]:\\/i.test(dos) || dos.length > 4096 || !parts.every(part =>
    part.length > 0 && part!=="." && part!==".." && part===part.trimEnd() && !part.endsWith(".") &&
    !/[\x00-\x1f\x7f<>:"/|?*]/.test(part) && !RESERVED.test(part)
  )) throw new ImportFailure("INVALID_PATH");
  return dos;
}

export function checkedDriveWorkspaceRoot(input: string): string {
  const dos = driveLocalPathSpelling(input);
  // Existing checkedWorkspaceRoot still rejects UNC/device, reparse or
  // redirected ancestors, and a top-level root/home. No global relaxation.
  const root=checkedWorkspaceRoot(dos);
  if (dos !== input) {
    const original=lstatSync(input,{bigint:true});
    const alias=lstatSync(root,{bigint:true});
    if (!original.isDirectory() || !alias.isDirectory() ||
        original.dev!==alias.dev || original.ino!==alias.ino ||
        !original.ino || !alias.ino) throw new ImportFailure("UNSAFE_PATH");
  }
  return root;
}


// The pending record is an immutable recovery reference, never permission to
// alter another directory. Check physical relationships before admitting an
// alias to the same exact existing recovery sibling.
export function checkedDriveRecoverySibling(dataDir:string,backup:string):string {
  const spelling=process.platform==="win32"
    ? strictWindowsDosPath(driveLocalPathSpelling(backup))
    : backup;
  const root=checkedDriveWorkspaceRoot(dataDir);
  const wantedParent=path.dirname(root);
  const relative=path.relative(wantedParent,spelling);
  if(!/^tesseract-drive-recovery-[A-Za-z0-9_-]+$/.test(relative))
    throw new ImportFailure("UNSAFE_PATH");
  const physical=realpathSync.native(spelling);
  if(path.relative(spelling,physical)!==""||path.relative(wantedParent,path.dirname(physical))!=="")
    throw new ImportFailure("UNSAFE_PATH");
  const expectedParent=lstatSync(wantedParent,{bigint:true});
  const actualParent=lstatSync(path.dirname(physical),{bigint:true});
  const original=lstatSync(backup,{bigint:true});
  const alias=lstatSync(physical,{bigint:true});
  if(!expectedParent.isDirectory()||!actualParent.isDirectory()||!expectedParent.ino||
      expectedParent.dev!==actualParent.dev||expectedParent.ino!==actualParent.ino||
      !original.isDirectory()||!alias.isDirectory()||!original.ino||
      original.dev!==alias.dev||original.ino!==alias.ino)
    throw new ImportFailure("UNSAFE_PATH");
  return physical;
}
