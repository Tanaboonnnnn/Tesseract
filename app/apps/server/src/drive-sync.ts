/** One coordinator per supervised desktop. Drive is opt-in and never the live
 * database. Preferences, OAuth, and recovery intent live outside the workspace. */
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  applyDriveSnapshot, captureDriveSnapshot, checkedDriveRecoverySibling, DriveChangeConflict, DriveWorkspaceError, driveLocalPathSpelling, freshForDrive, resumeDriveApply, stageDriveSnapshot,
  type DriveSnapshot, type DriveSummary,
} from "@tesseract/core";
import { createDriveProvider, DriveNotDispatched, DriveProviderError, type DriveProvider } from "./drive-provider.ts";
import {
  assertAvailable, describeSnapshot, indexDrive, inspectRevision, InvalidDriveData, readRevisionManifest, readSnapshot,
  sha256, writeSnapshot, type Revision,
} from "./drive-protocol.ts";

type Folder = {id:string;name:string};
type Anchor = Pick<Revision, "id"|"parent"|"digest">;
type Saved = {
  version:1|2|3; owner:string; folder:Folder; baseline:Anchor|null; initialUploadPending?:boolean;
  publishing?:Anchor;
  lastSync:string|null; applying:null|{before:string;target:Anchor;backup:string};
};
type Index = ReturnType<typeof indexDrive>;
type WorkspacePathReason = "PATH_COLLISION"|"UNSAFE_PATH"|"UNSUPPORTED_FILESYSTEM"|"INVALID_PATH"|"WRONG_FOLDER"|"OVERLAP";
type Issue = {code:string;message:string;reason?:WorkspacePathReason};
type Incoming = {id:string;createdAt:string;summary:DriveSummary};
type Phase = "disconnected"|"choose-folder"|"idle"|"syncing"|"current"|"review"|"conflict"|"error";
type Options = {dir?:string; provider?:DriveProvider; calendarLinked?:()=>boolean};
const HEX = /^[a-f0-9]{64}$/;
const idOK=(id:unknown)=>typeof id==="string" && /^[A-Za-z0-9_-]{1,200}$/.test(id);
const hashOK=(s:unknown)=>typeof s==="string" && HEX.test(s);
const anchorOK=(a:Anchor)=>a && hashOK(a.id) && hashOK(a.digest) && (a.parent===null || hashOK(a.parent));
/** Missing means the old app had not recorded an explicit first upload. */
const firstUploadPending=(saved:Saved)=>!saved.baseline&&!saved.applying&&saved.initialUploadPending!==false;
const anchor=({id,parent,digest}:Revision)=>({id,parent,digest});
const summary=({id,createdAt,summary}:Revision)=>({id,createdAt,summary});
function check(ok:unknown):asserts ok {if(!ok) throw new InvalidDriveData();}
function conflictUnless(ok:unknown):asserts ok {if(!ok) throw new DriveChangeConflict();}
export function driveIssue(e:unknown):Issue {
  if (e instanceof DriveProviderError) {
    // Emit only static messages, never arbitrary provider text, paths or response bodies.
    return {code:e.code,message:new DriveProviderError(e.code).message};
  }
  if (e instanceof InvalidDriveData) return driveIssue(new DriveProviderError("corrupt"));
  if (e instanceof DriveChangeConflict) return {code:"conflict",message:"Review local and Drive copies before continuing."};
  // The previous blanket 'local' guidance turned schema and program defects into
  // false reports of insufficient space. Never use error.message as a code or
  // forward paths, arbitrary keys, or raw application/provider exceptions.
  const workspace = e instanceof DriveWorkspaceError;
  const code = workspace ? e.code : e instanceof Error ? (e as NodeJS.ErrnoException).code : null;
  switch (code) {
    case "ENOSPC": case "EDQUOT": case "NOT_ENOUGH_SPACE":
      return {code:"local-space",message:"Free up storage on this computer for the workspace and its temporary copy."};
    case "EPERM": case "EACCES": case "EROFS": case "ACCESS_DENIED":
      return {code:"local-permission",message:"Check local workspace and temporary folder access for this user."};
    case "EBUSY": case "ETXTBSY": case "SOURCE_BUSY": case "SOURCE_CHANGED": case "SOURCE_MISSING_OR_CHANGED":
      return {code:"local-busy",message:"The workspace was busy or changed during sync. Finish active edits and try again."};
    case "LIMIT_EXCEEDED":
      return {code:"local-limit",message:"The workspace exceeds a supported sync size or item limit."};
    case "ACTIVE_VISUALS_UNSUPPORTED":
      return {code:"local-visual",message:"Active HTML visuals cannot be safely synced. Keep the original workspace."};
    case "UNSUPPORTED_ASSET":
      return {code:"local-asset",message:"A referenced attachment is not a supported file type or location."};
    case "MISSING_REFERENCE":
      return {code:"local-reference",message:"The workspace references a missing record or attachment."};
    case "UNSUPPORTED_CLASSROOM_JOURNAL": case "UNSUPPORTED_CLASSROOM_SCHEMA":
    case "UNSUPPORTED_CLASSROOM_CONTENT": case "INVALID_CLASSROOM": case "MISSING_CLASSROOM":
      return {code:"local-classroom",message:"Could not verify Classroom data. Do not remove database files or journals."};
    case "PATH_COLLISION": case "UNSAFE_PATH": case "UNSUPPORTED_FILESYSTEM": case "INVALID_PATH":
    case "WRONG_FOLDER": case "OVERLAP":
      return {code:"local-path",message:"A workspace path, filename or filesystem is not safe to sync.",
        ...(workspace ? {reason:code} : {})};
    case "INVALID_DRIVE_SNAPSHOT": case "INVALID_RECORD": case "INVALID_RECORD_ID": case "UNSUPPORTED_RECORD":
    case "INVALID_RESUME": case "OUTPUT_MISMATCH":
      return {code:"local-invalid",message:"Could not safely validate workspace data. Keep the original files."};
    default:
      return workspace ? {code:"local",message:"Could not prepare the workspace. Keep the original files."}
        : {code:"internal",message:"Unexpected sync error. Keep both copies and try again."};
  }
}
function readSettings(dir:string,root:string):Saved|null {
  const file=join(dir,"drive-sync.json");
  try {
    const stat=lstatSync(file,{throwIfNoEntry:false});
    if(!stat) return null;
    const folder=lstatSync(dir);
    check(folder.isDirectory() && stat.isFile() && stat.nlink===1 && stat.size<=8192);
    if(process.platform!=="win32") check(stat.uid===process.getuid?.() && !(stat.mode&0o077));
    const v:Saved=JSON.parse(readFileSync(file,"utf8"));
    check((v?.version===1 || v?.version===2 || v?.version===3) && idOK(v.owner) && idOK(v.folder?.id) && typeof v.folder.name==="string" && v.folder.name.length<=128);
    check(v.baseline===null || anchorOK(v.baseline));
    check(v.initialUploadPending===undefined || typeof v.initialUploadPending==="boolean");
    // v3 fences older builds while an attempted publication remains unverified.
    check(v.version===3 ? !!v.publishing && anchorOK(v.publishing) && v.publishing.parent===(v.baseline?.id??null) &&
      v.publishing.id!==v.publishing.parent && v.initialUploadPending===false && v.applying===null : v.publishing===undefined);
    check(v.lastSync===null || (typeof v.lastSync==="string" && new Date(v.lastSync).toISOString()===v.lastSync));
    if(v.applying!==null) {
      check(hashOK(v.applying.before) && anchorOK(v.applying.target) && typeof v.applying.backup==="string");
      // Parse and retain the durable intent with no dependency on whether
      // its backup can be opened. The original byte spelling is not updated.
      check(/^tesseract-drive-recovery-[A-Za-z0-9_-]+$/.test(relative(
        dirname(driveLocalPathSpelling(root)),driveLocalPathSpelling(v.applying.backup))));
    }
    // Re-build the folder DTO so even an altered local settings file cannot leak credentials.
    v.folder={id:v.folder.id,name:v.folder.name};
    return v;
  } catch {throw new DriveProviderError("setup");}
}
function saveSettings(dir:string,v:Saved|null) {
  if(!v && !existsSync(dir)) return;
  mkdirSync(dir,{recursive:true,mode:0o700});
  const stat=lstatSync(dir);
  if(!stat.isDirectory() || process.platform!=="win32" && stat.uid!==process.getuid?.()) throw new DriveProviderError("setup");
  const path=join(dir,"drive-sync.json");
  if(!v) {rmSync(path,{force:true});return;}
  if(process.platform!=="win32") chmodSync(dir,0o700);
  const temp=join(dir,"drive-sync."+randomUUID());
  try {
    writeFileSync(temp,JSON.stringify(v),{flag:"wx",mode:0o600,flush:true});
    renameSync(temp,path);
  } finally {rmSync(temp,{force:true});}
}

export class DriveSync {
  readonly #root:string;
  readonly #dir:string;
  readonly #provider:DriveProvider;
  // Local diagnostics count logical object requests, not HTTP retries. These
  // numbers never leave the desktop, persist to disk, or contain identifiers.
  #transfers={lists:0,downloads:0,uploads:0};
  readonly #transport:Pick<DriveProvider,"get"|"put">={
    get:(id,maxBytes)=>{this.#transfers.downloads++;return this.#provider.get(id,maxBytes);},
    put:(folder,name,bytes,beforeCommit)=>{this.#transfers.uploads++;return this.#provider.put(folder,name,bytes,beforeCommit);},
  };
  readonly #calendarLinked:()=>boolean;
  #settings:Saved|null=null;
  #storageError=false;
  #blockedRecovery=false;
  #started=false;
  #checkingFolder=false;
  #job:Promise<void>|null=null;
  #cancelAuth:(()=>void)|null=null;
  #pickerHandoff:{url:string;owner:string}|null=null;
  #phase:Phase="idle";
  #error:Issue|null=null;
  #incoming:Incoming[]=[];
  #recovery:string|null=null;
  #previewDigest:string|null=null;

  constructor(dataDir:string, options:Options={}) {
    this.#root=resolve(dataDir);
    this.#dir=options.dir??join(homedir(),".tesseract","drive",sha256(this.#root));
    this.#provider=options.provider??createDriveProvider(this.#dir);
    this.#calendarLinked=options.calendarLinked??(()=>false);
    try {
      const rel=relative(driveLocalPathSpelling(this.#root),driveLocalPathSpelling(this.#dir));
      if(!(rel===".." || rel.startsWith(".."+sep) || isAbsolute(rel))) throw new DriveProviderError("setup");
      this.#settings=readSettings(this.#dir,this.#root);
      this.#resolveDurableRecovery();
    } catch(e) {this.#storageError=true; this.#fail(e);}
  }

  #resolveDurableRecovery() {
    const backup=this.#settings?.applying?.backup;
    this.#recovery=null;
    this.#blockedRecovery=false;
    if(!backup)return;
    try {
      this.#recovery=process.platform==="win32"?checkedDriveRecoverySibling(this.#root,backup):backup;
    } catch {
      // Preserve the parsed intent. Do not access, expose, or silently
      // administratively clear an absent/redirected local backup.
      this.#blockedRecovery=true;
    }
  }
  status() {
    let info:ReturnType<DriveProvider["state"]>={configured:false,account:null};
    try {info=this.#provider.state();} catch(e){this.#fail(e);}
    const {account,configured}=info;
    const settings=this.#settings;
    const mismatch=settings && settings.owner!==account?.id;
    const error=mismatch && account ? driveIssue(new DriveProviderError("auth")) : this.#blockedRecovery
      ? {code:"local-path",message:"The interrupted restore is protected, but its recovery folder could not be verified. No sync was attempted."}
      : this.#error;
    const folder=mismatch ? null : settings?.folder??null;
    const busy=!!this.#job;
    const phase:Phase=busy ? "syncing" : error ? "error" : !account ? "disconnected" : !folder ? "choose-folder" : this.#phase;
    return {available:true as const,configured,pickerMode:info.pickerMode,...(!configured?{clientFile:join(homedir(),".tesseract","google-drive-client.json")}:{ }),
      account:account?{email:account.email}:null,folder,busy,pendingAuth:!!this.#cancelAuth,phase,
      transfers:folder && account ? {...this.#transfers} : null,
      ...(folder && this.#checkingFolder ? {checkingFolder:true} : {}),
      ...(folder && settings && firstUploadPending(settings) && phase==="idle"
        ? {initialUploadPending:true} : {}),
      restorePending:(!account || !mismatch) && !!settings?.applying,
      publicationPending:(!account || !mismatch) && !!settings?.publishing, lastSync:mismatch ? null : settings?.lastSync??null,error,
      incoming:mismatch ? [] : this.#incoming,recovery:mismatch ? null : this.#recovery,canUse:phase==="review" && !!this.#previewDigest};
  }
  #save(v:Saved|null) {
    if(this.#storageError || this.#blockedRecovery)throw new DriveProviderError("setup");
    // Previous builds cannot serialize new study records. Make old builds
    // refuse a reused Drive profile instead of publishing a lossy rollback.
    const current:Saved|null=v?{...v,version:v.publishing?3:2}:null;
    saveSettings(this.#dir,current); this.#settings=current;this.#storageError=false;
  }
  #fail(e:unknown) {
    this.#previewDigest=null;
    if(e instanceof DriveChangeConflict){this.#phase="conflict";this.#error=null;}
    else {this.#phase="error";this.#error=driveIssue(e);}
  }
  #clearReview() { this.#incoming=[];this.#previewDigest=null;this.#phase="idle";this.#error=null; }
  #owner() {
    if(this.#storageError || this.#blockedRecovery) throw new DriveProviderError("setup");
    const {account,configured}=this.#provider.state();
    if(!configured) throw new DriveProviderError("setup");
    if(!account || this.#settings && account.id!==this.#settings.owner) throw new DriveProviderError("auth");
    return account.id;
  }
  #selected() {
    this.#owner();
    if(!this.#settings) throw new DriveProviderError("folder");
    return this.#settings;
  }
  #run(task:()=>Promise<void>) {
    if(this.#job) throw new DriveChangeConflict();
    this.#error=null;
    // Claim the slot synchronously before any user action, callback or network request.
    this.#job=Promise.resolve().then(task).catch(e=>this.#fail(e)).finally(()=>{this.#job=null;});
    return this.#job;
  }
  async settled(){await this.#job;}
  start() {
    if(this.#started) return;
    this.#started=true;
    if(!this.#settings || this.#blockedRecovery) return;
    try {
      // A disconnected interrupted restore retains only its local safety
      // barrier. Do not start any synchronization until the owner reconnects.
      if(this.#settings.applying && !this.#provider.state().account) return;
      if(firstUploadPending(this.#settings))
        this.checkLinkedFolder();
      else this.sync();
    } catch(e) {this.#fail(e);}
  }
  /** First link is read-only towards Drive. Selecting a folder must never
   * upload local data, even after a restart. A new device may receive a
   * verified single head only into an exact empty or bundled-seed workspace. */
  checkLinkedFolder() {
    const saved=this.#settings;
    if(!saved || this.#job || this.#error || saved.baseline || saved.applying || saved.publishing) return;
    void this.#run(()=>this.#inspectLinked());
  }
  async #inspectLinked() {
    this.#checkingFolder=true;
    try {await this.#sync(true);} finally {this.#checkingFolder=false;}
  }
  sync() {
    if(this.#job)return;
    void this.#run(()=>this.#sync());
  }
  /** The launcher only opens the exact isolated browser Picker URL minted by
   * this running authorization. No capability is returned by status(). */
  allowsPickerHandoff(url:string):boolean {
    const pending=this.#pickerHandoff;
    if(!pending || !this.#job || !this.#cancelAuth || url!==pending.url) return false;
    const port=/^http:\/\/127\.0\.0\.1:([1-9][0-9]{3,4})\/drive-picker#[A-Za-z0-9_-]{43}$/.exec(url)?.[1];
    if(!port || Number(port)<1024 || Number(port)>65535) return false;
    try {return this.#owner()===pending.owner;} catch {return false;}
  }
  async connect(pick=false):Promise<{url:string}> {
    if(this.#job) throw new DriveChangeConflict();
    if(this.#storageError || this.#blockedRecovery) throw new DriveProviderError("setup");
    return new Promise((resolve,reject)=>{
      void this.#run(async()=>{
        try {
          const owner=pick?this.#owner():null;
          const auth=pick?await this.#provider.pickFolder():await this.#provider.connect();
          this.#cancelAuth=auth.cancel;
          if(owner) this.#pickerHandoff={url:auth.url,owner};
          resolve({url:auth.url});
          const selected=await auth.done;
          if(owner && selected) {
            this.#pickerHandoff=null;this.#cancelAuth=null;
            this.#saveFolder(owner,selected);
            if(!this.#settings?.baseline && !this.#settings?.applying) await this.#inspectLinked();
          }
          else this.#clearReview();
        } catch(e){reject(e);throw e;}
        finally {this.#cancelAuth=null;this.#pickerHandoff=null;}
      });
    });
  }
  async cancel() {if(this.#cancelAuth) {this.#pickerHandoff=null;this.#cancelAuth(); await this.#job;this.#error=null;this.#phase="idle";}}
  disconnect() {
    return this.#run(async()=>{
      await this.#provider.disconnect();
      this.#transfers={lists:0,downloads:0,uploads:0};
      // Do not discard an interrupted transaction on sign-out. Otherwise a
      // fresh link could accidentally publish a mixed workspace as a new root.
      if(!this.#settings?.applying && !this.#settings?.publishing && !this.#storageError) {this.#save(null);this.#recovery=null;}
      this.#clearReview();
    });
  }
  async folders() {
    this.#owner();return this.#provider.folders();
  }
  choose(input:{id:string}|{name:string}) {
    return this.#run(async()=>{
      const owner=this.#owner();
      conflictUnless(!(this.#settings?.applying || this.#settings?.publishing) || "id" in input);
      const folder="id" in input ? await this.#provider.folder(input.id) : await this.#provider.createFolder(input.name);
      this.#saveFolder(owner,folder);
    });
  }
  #saveFolder(owner:string,folder:Folder) {
    if(this.#owner()!==owner) throw new DriveProviderError("auth");
    const prior=this.#settings;
    // Mixed restores have no safe baseline. Reconnect and retry is safe, but
    // changing the destination must never promote an interrupted restore.
    conflictUnless(!(prior?.applying || prior?.publishing) || prior.folder.id===folder.id);
    this.#save(prior?.folder.id===folder.id?{...prior,folder}:{version:1,owner,folder,baseline:null,lastSync:null,applying:null,initialUploadPending:true});
    if(prior?.folder.id!==folder.id) this.#transfers={lists:0,downloads:0,uploads:0};
    this.#clearReview();this.#resolveDurableRecovery();
  }
  async #list(saved:Saved) {
    if(this.#selected().owner!==saved.owner) throw new DriveProviderError("auth");
    this.#transfers.lists++;
    const index=indexDrive(await this.#provider.list(saved.folder.id));
    if(this.#owner()!==saved.owner) throw new DriveProviderError("auth");
    if(saved.baseline) check(index.manifests.get(saved.baseline.id)?.parent===saved.baseline.parent);
    return index;
  }
  // Google may acknowledge an immutable write before its next listing includes it.
  // Only absence of the expected object in an otherwise valid list is retryable.
  async #awaitWritten(saved:Saved,visible:(index:Index)=>boolean|Promise<boolean>,first?:Index) {
    let listed=first??await this.#list(saved);
    for(const wait of [250,750,1500]) {
      if(await visible(listed)) return listed;
      await delay(wait);
      listed=await this.#list(saved);
    }
    if(await visible(listed)) return listed;
    throw new DriveProviderError("sync-pending");
  }
  async #confirmPublication(saved:Saved&{publishing:Anchor},first?:Index,next?:Revision) {
    const receipt=saved.publishing,previous=receipt.parent?[receipt.parent]:[];
    let revision=next,expected=revision && new Set(revision.parts.flatMap(part=>part.chunks));
    const listed=await this.#awaitWritten(saved,async checked=>{
      const entry=checked.manifests.get(receipt.id);
      if(entry) {
        check(entry.parent===receipt.parent);
        if(!revision) {
          revision=await readRevisionManifest(this.#transport,checked,receipt.id);
          check(revision.digest===receipt.digest);
          expected=new Set(revision.parts.flatMap(part=>part.chunks));
        }
      }
      const complete=revision && assertAvailable(checked,revision.parts,expected);
      return entry?complete===true:!isDeepStrictEqual(checked.heads,previous);
    },first);
    if(listed.heads.length!==1 || listed.heads[0]!==receipt.id) return this.#review(listed);
    const local=describeSnapshot(await captureDriveSnapshot(this.#root));
    if(this.#owner()!==saved.owner) throw new DriveProviderError("auth");
    this.#current(saved,receipt);
    if(local.digest!==receipt.digest) this.#phase="idle";
  }
  #current(saved:Saved,baseline:Anchor) {
    this.#save({...saved,baseline,publishing:undefined,initialUploadPending:false,applying:null,lastSync:new Date().toISOString()});
    this.#clearReview();this.#phase="current";
  }
  async #review(index:Index,local?:DriveSnapshot) {
    const incoming:Incoming[]=[];
    for(const id of index.heads) incoming.push(summary(await inspectRevision(this.#transport,index,id)));
    this.#incoming=incoming;this.#previewDigest=null;
    if(!this.#settings?.baseline && !this.#settings?.applying && local && freshForDrive(local) && incoming.length===1) {
      this.#phase="review";this.#previewDigest=describeSnapshot(local).digest;
    } else this.#phase="conflict";
  }

  async #sync(receiveOnly=false) {
    this.#clearReview();
    let saved=this.#selected();
    // Check the account, folder permissions and listing before opening local files.
    const selected=await this.#provider.folder(saved.folder.id);
    if(selected.id!==saved.folder.id) throw new DriveProviderError("folder");
    if(selected.name!==saved.folder.name){saved={...saved,folder:selected};this.#save(saved);}
    const index=await this.#list(saved);
    if(saved.publishing) return this.#confirmPublication({...saved,publishing:saved.publishing},index);
    if(receiveOnly && !index.heads.length) return;
    let local:DriveSnapshot;
    try {
      if(saved.applying) resumeDriveApply(this.#root);
      local=await captureDriveSnapshot(this.#root);
    }
    catch(e) {
      // A damaged local record must not make a separate, verified copy of
      // Drive inaccessible. No local writes or uploads follow this failure.
      await this.#review(index);
      throw e;
    }
    const description=describeSnapshot(local);
    if(saved.applying) {
      const {target,before}=saved.applying;
      check(index.manifests.get(target.id)?.parent===target.parent);
      // A crash after COMMIT but before the preference rename is recognized by
      // exact content, not timestamps. A mixed result is never uploaded.
      if(description.digest===target.digest) saved={...saved,baseline:target,applying:null};
      else if(description.digest===before) saved={...saved,applying:null};
      else return this.#review(index);
      this.#save(saved);
    }
    const base=saved.baseline;
    if(index.heads.length>1) return this.#review(index);
    const head=index.heads[0]??null;
    if(head===base?.id && description.digest===base.digest) {
      assertAvailable(index,description.parts);
      return this.#current(saved,base);
    }
    if(head===null || head===base?.id) {
      if(receiveOnly) return;
      // Record the user's first explicit upload before network writes. An
      // interrupted publication can safely reuse its blocks on relaunch.
      if(firstUploadPending(saved) || saved.version!==2) {
        saved={...saved,version:2,initialUploadPending:false};this.#save(saved);
      }
      if(!head && base) throw new InvalidDriveData();
      const newBlocks=new Set([...description.blocks.keys()].filter(id=>!index.blobs.has(id)));
      const attempt:{previous?:Saved;fenced?:Saved}={};
      let next:Revision;
      try {
        next=await writeSnapshot(this.#transport,saved.folder.id,index,head,description,async()=>{
          await this.#awaitWritten(saved,checked=>{
            conflictUnless(isDeepStrictEqual(checked.heads,index.heads));
            return assertAvailable(checked,description.parts,newBlocks);
          });
          conflictUnless(describeSnapshot(await captureDriveSnapshot(this.#root)).digest===description.digest);
        },proposal=>{
          const previous=this.#selected();
          conflictUnless(previous.owner===saved.owner && previous.folder.id===saved.folder.id &&
            isDeepStrictEqual(previous.baseline,saved.baseline) && !previous.publishing);
          this.#save({...previous,publishing:anchor(proposal)});
          attempt.previous=previous;attempt.fenced=this.#settings??undefined;
        });
      } catch(error) {
        const {previous,fenced}=attempt;
        if(error instanceof DriveNotDispatched && previous && fenced && this.#settings===fenced) {
          try {
            if(isDeepStrictEqual(readSettings(this.#dir,this.#root),fenced) && this.#owner()===previous.owner) this.#save(previous);
          } catch { /* Do not replace an uncertain, changed or inaccessible profile. */ }
        }
        throw error;
      }
      const pending=this.#selected();
      check(pending.publishing && pending.publishing.id===next.id);
      return this.#confirmPublication({...pending,publishing:pending.publishing},undefined,next);
    }

    const remote=await inspectRevision(this.#transport,index,head);
    if(description.digest===remote.digest) {
      check(isDeepStrictEqual(remote.summary,description.summary));
      return this.#current(saved,anchor(remote));
    }
    this.#incoming=[summary(remote)];
    if(receiveOnly && !base && !saved.applying && freshForDrive(local)) {
      return this.#apply(saved,index,local,remote);
    }
    if(!base || base.digest!==description.digest) {
      this.#phase=(!base && freshForDrive(local))?"review":"conflict";
      if(this.#phase==="review") this.#previewDigest=description.digest;
      return;
    }
    // Validate parent references from the actual immutable bytes, not filenames.
    // Bound the depth of a single automatic fast-forward on an untrusted folder.
    let node=remote;
    for(let n=0;node.parent!==base.id;n++) {
      conflictUnless(n<128 && node.parent);
      node=await inspectRevision(this.#transport,index,node.parent);
    }
    return this.#apply(saved,index,local,remote);
  }
  async #apply(saved:Saved,index:Index,local:DriveSnapshot,remote:Revision) {
    const own=describeSnapshot(local);
    const snapshot=await readSnapshot(this.#transport,index,remote,own);
    const fresh=await this.#list(saved);
    conflictUnless(fresh.heads.length===1 && fresh.heads[0]===remote.id);
    assertAvailable(fresh,remote.parts);
    const previous=this.#recovery;
    await applyDriveSnapshot(this.#root,local,snapshot,{
      calendarLinked:this.#calendarLinked(),
      checkpoint:backup=>{
        this.#save({...saved,applying:{before:own.digest,target:anchor(remote),backup}});
        this.#recovery=backup;
      },
      commit:()=>{
        this.#current(saved,anchor(remote));
        this.#recovery=previous;
      },
    });
  }
  use(id:string) {
    const preview=this.#previewDigest;
    return this.#run(async()=>{
      const saved=this.#selected();
      conflictUnless(preview && !saved.baseline && !saved.applying && this.#incoming.length===1 && this.#incoming[0]?.id===id);
      const index=await this.#list(saved);
      conflictUnless(index.heads.length===1 && index.heads[0]===id);
      const local=await captureDriveSnapshot(this.#root);
      conflictUnless(freshForDrive(local) && describeSnapshot(local).digest===preview);
      await this.#apply(saved,index,local,await inspectRevision(this.#transport,index,id));
    });
  }
  recover(id:string) {
    return this.#run(async()=>{
      if(this.#storageError || this.#blockedRecovery) throw new DriveProviderError("setup");
      let copy:DriveSnapshot;
      if(id==="local") copy=await captureDriveSnapshot(this.#root);
      else {
        conflictUnless(this.#incoming.some(i=>i.id===id));
        const listed=await this.#list(this.#selected());
        conflictUnless(listed.heads.includes(id));
        const remote=await inspectRevision(this.#transport,listed,id);
        const local=await captureDriveSnapshot(this.#root).catch(()=>undefined);
        copy=await readSnapshot(this.#transport,listed,remote,local && describeSnapshot(local));
      }
      this.#recovery=(await stageDriveSnapshot(this.#root,copy)).path;
    });
  }
}
