# Legacy workspace copy rehearsal (prototype only)

After staging, from the repository root:

    node prototype/tauri-sidecar/test/migration/workspace-copy-smoke.mjs

No arguments, credentials, or user workspace are accepted. The rehearsal creates two synthetic workspaces with Thai/space paths under a temporary directory. The packaged process uses the staged Node executable, a throwaway profile, an empty PATH, and a loopback port; the harness checks the unique launch ID before sending any requests. Both synthetic snapshots are removed at the end.

**Fixture provenance.** `rc3-classroom.sql` is a frozen logical dump of a synthetic database written through the actual `ClassroomStore.submit/publish/recordAttempt` APIs. The source tree used to generate it is `82bac568e608d06ef77510f80499eb55abf6d7ad`, matching `v0.6.8-rc.3:app/packages/core/src`; the fixture was **not** derived from a user's files. It deliberately contains two published courses, prior published revisions and a carried quiz answer, a v2 lesson with an ISO visual and an offline lab, a draft succeeding a published revision, and a draft-only course. Retain this golden input independently of future schemas.

To include the actual previous server, add `--legacy-rc3`. It checks the exact RC3 commit, archives its app into a new temp directory, and uses the pinned archive’s own workspace packages and reuses third-party installations only after checking that the lockfile matches RC3. Run `npm ci` in the current app first; the rehearsal does not install dependencies a second time. The old server runs in loopback preview mode against disposable clones of both the untouched original and the separately saved newer snapshot. Legacy preview does not itself block writes, so the probe deliberately sends GET only and never points that server at the retained snapshots. This is not a legacy installer or GUI test.

**Proof boundary.** All handles are closed before the offline copy. SQLite integrity, foreign keys and ordered table contents are checked alongside full-tree file digests. The staged server actually reads public and private revisions, historical progress and a Thai Markdown note, then saves an incorrect answer; a second process reopens that answer with its computed score. Negative controls detect a missing DB, altered same-count revision and damaged asset. The private fixture stages a copy before promotion and refuses a visible source change during copy (including same-size edits), target corruption, an existing destination, and overlapping paths. This is not a lock: a source can change and change back or be written after verification, so production backup still requires deliberately quiescing every writer. Source data is verified unchanged; a stale pre-upgrade snapshot is rejected as a lossless fallback after new writes, and a separate recovery copy retains them. A fork with independent edits in both snapshots requires preserving both and explicit reconciliation; this fixture detects that case without merging or overwriting either.

This does **not** implement an installer migration button or a rollback manager. It does not prove arbitrary legacy workspace compatibility, browser localStorage/credential transfer, actual rendering of the stored v2 ISO visual, or a live DB copy with SQLite WAL/writers active. Real cutover needs to quiesce every writer (including independent MCP clients), validate on a copy, and explicitly retain or transfer work made after switching. Never point this fixture harness at real data.

**WAL data-loss control.** A separate synthetic writer commits a scored quiz answer and equal-timestamp draft trash/recovery events to its WAL. The main file alone still reports `integrity_check=ok` but loses these records. The private verifier refuses a live WAL or rollback journal, an isolated or zero-byte `-wal`, `-shm`, or `-journal`, and even a helper file introduced only in staging. It never deletes or replays them. A successful run checks a closed snapshot after the **fixture writer** checkpoints, rolls back an uncommitted edit and closes. The staged desktop reads the exact latest score, which draft was trashed/recovered, and a valid course/lesson resume pointer. The database audit also checks that both revisions’ answers still exist. With `--legacy-rc3`, the old server independently reads the same Classroom state on a third disposable clone; RC3 is not claimed to understand the newer resume feature, only to leave the pointer unchanged.

Treat an unexpected SQLite helper as a **stop**, not an invitation to remove files. Absence of such files is not evidence that all applications have stopped. This QA proves neither a live backup nor a production import, automatic discovery, overwrite, or merge of an existing workspace. A newly created Candidate workspace is not a migration of a previous install.


## Installed Candidate: separate first-run acceptance gate

The Candidate CI jobs install the exact NSIS or .deb under test and open the normal
registered entry point from a private hosted account. They do **not** pass a debug
port, call a hidden import endpoint, or use a test-only import switch. The Ubuntu
runtime runner has no build SDK; it downloads the QA comparator separately. Only
the two verified installer files and their checksums are release inputs. The
archived-and-bundled RC3 test comparator, its tiny synthetic web marker and
fixture trees never ship in an installer.

- **Input and source identity.** A pinned RC3 server writes a new real note and
  course draft over its normal loopback API. These join the older independent
  golden Classroom SQL, linked assessment and raw attachment, notes, learning,
  projects, historical answer and resume pointer. The public proof records sizes,
  digests and synthetic counts, not anyone’s paths, tokens or accounts.
- **Real UI actions.** Native accessibility controls + OS clipboard paste an
  absolute Thai/space path. The Windows system folder picker and a real OLE
  FileDrop, and the GTK system folder picker and a real X11 URI-list drag, must
  each produce a verified preview. No JavaScript is injected and no synthetic HTML
  drop is used. Unknown/partial provenance plus a checkbox does not enable import.
  A known original plus a separate stop-all-writers attestation is required.
- **Failure gates.** No Candidate backend/listener opens in setup. A missing path,
  a zero-byte SQLite companion, and a lone WAL-mode mainfile from which a
  known committed answer is missing must not activate a workspace. A genuine,
  independently running RC3 desktop on port 4320 advertises the selected workspace
  even with no WAL helper; selecting it is refused without killing or replacing it.
  A same-length source change after preview and a nonempty target created after
  preview are also refused without activating or replacing the target.
- **Outputs.** After a GUI-confirmed import and again after restart: re-read all
  seven revisions (including drafts), carried score, Thai note and published
  pointers via the installed app. Offline, independently compare ordered rows
  from all five RC3 tables, files and linked asset bytes, absence of browser/account
  canaries, and original contents/identity/modification metadata. RC3 finally reopens
  a byte-identical throwaway clone of the retained original. The original is never
  opened in write-capable legacy mode after the import. Existing separate first-run
  **Start fresh**, lifecycle, uninstall, isolation and reinstall gates remain.

**Reproduction.** In a checkout with the pinned RC3 tag fetched and `npm ci` in
`app`, build the QA-only comparator:

    node prototype/tauri-sidecar/test/migration/build-legacy-import-probe.mjs /new/private/qa/rc3.mjs

The installed lifecycle tests are destructive to their **disposable CI accounts**
and refuse to run on a normal user's computer. See the Candidate workflow for the
exact setup, artifact identity, flags and cleanup. Runtime evidence is the required
green Windows and Ubuntu jobs on the exact candidate SHA. Windows hosted Server
is not Windows 11 hardware; Ubuntu X11/Xvfb does not establish Wayland support.
A positive matching listener can block import, but absence of an observed writer
never proves quiescence or provenance. The import is an offline, attested copy,
not discovery or a live migration. No real legacy account, OAuth session, sync,
external service, or arbitrary copy is tested.
