# Legacy workspace copy rehearsal (prototype only)

After staging, from the repository root:

    node prototype/tauri-sidecar/test/migration/workspace-copy-smoke.mjs

No arguments, credentials, or user workspace are accepted. The rehearsal creates two synthetic workspaces with Thai/space paths under a temporary directory. The packaged process uses the staged Node executable, a throwaway profile, an empty PATH, and a loopback port; the harness checks the unique launch ID before sending any requests. Both synthetic snapshots are removed at the end.

**Fixture provenance.** `rc3-classroom.sql` is a frozen logical dump of a synthetic database written through the actual `ClassroomStore.submit/publish/recordAttempt` APIs. The source tree used to generate it is `82bac568e608d06ef77510f80499eb55abf6d7ad`, matching `v0.6.8-rc.3:app/packages/core/src`; the fixture was **not** derived from a user's files. It deliberately contains two published courses, prior published revisions and a carried quiz answer, a v2 lesson with an ISO visual and an offline lab, a draft succeeding a published revision, and a draft-only course. Retain this golden input independently of future schemas.

To include the actual previous server, add `--legacy-rc3`. It checks the exact RC3 commit, archives its app into a new temp directory, and uses the existing npm cache without downloads or lifecycle scripts. Run `npm ci` in the current app to prime the pinned lockfile cache. The old server runs in loopback preview mode against both the untouched original and the separately saved newer snapshot. This is not a legacy installer or GUI test.

**Proof boundary.** All handles are closed before the offline copy. SQLite integrity, foreign keys and ordered table contents are checked alongside full-tree file digests. The staged server actually reads public and private revisions, historical progress and a Thai Markdown note, then saves an incorrect answer; a second process reopens that answer with its computed score. Negative controls detect a missing DB, altered same-count revision and damaged asset. Source data is verified unchanged; a stale pre-upgrade snapshot is rejected as a lossless fallback after new writes, and a separate recovery copy retains them.

This does **not** implement an installer migration button or a rollback manager. It does not prove arbitrary legacy workspace compatibility, browser localStorage/credential transfer, actual rendering of the stored v2 ISO visual, or a live DB copy with SQLite WAL/writers active. Real cutover needs to quiesce every writer (including independent MCP clients), validate on a copy, and explicitly retain or transfer work made after switching. Never point this fixture harness at real data.
