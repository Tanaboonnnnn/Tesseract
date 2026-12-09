# Copy an existing workspace into the Desktop Candidate

This first-run importer is for the separate **Windows and Ubuntu Desktop Candidate**. It does not update the old installation or the Preview, merge two workspaces, restore a ZIP, or upload anything. Keep the old installation and the entire original folder until you have opened and checked the new one.

1. **Find the actual data folder.** For a portable install this is usually `data` beside `app` inside the extracted old installation, not the enclosing folder and not the profile or installation directory. If you supplied `-Data`, `--data` or `BRAIN_DATA_DIR`, use the folder that your old app actually used. An export is not required. Keep hidden entries, including `.classroom`; a hand-picked collection of visible files is not a complete backup.
2. **Stop the old writers.** Quit the old app **and its background server**, all separate MCP processes, and any sync jobs or other programs writing that workspace. Alternatively use a full offline backup which you know was captured while all those writers were stopped. Keep it unchanged throughout. Setup can detect some active servers, journal companions and changes; it cannot prove the absence of every writer or that someone included all the files in an old copy. A partial or unknown copy is preview-only.
3. **On your first Candidate launch**, drop **one** local data folder onto setup, use **Choose folder**, or enter its absolute path and click **Preview folder**. Spaces and Thai names are accepted; on Windows an Explorer “Copy as path” value can include surrounding double quotes. There is no automatic drive scan, upload, shell expansion, or combining multiple paths. **Decide later** closes the Candidate without initializing its workspace.
4. **Review the counts before confirming.** A preview only reads the source. It can use temporary private scratch to validate a copy of the database. Check records, referenced assets, courses, revisions, attempts and excluded items. An excluded folder is counted as one skipped entry, not all its descendants. If no Classroom database is found, don’t approve a records-only import if you expected courses; choose the original complete data folder. If you really never had Classroom data, acknowledge that explicitly.
5. **Choose the source type, confirm writers were stopped and click Import workspace.** Nothing is selected under **What is this folder?** until you choose. If you change that choice, confirm again. Setup re-reads the source, checks that it still matches what you previewed, builds a separate workspace in private staging and activates it only when validation succeeds and the destination is still absent. It never writes to the source, deletes the old database or overwrites even an empty destination. **Start fresh** is different: it creates a new Candidate workspace instead of importing.
6. **After it opens**, check a published course, a draft, your attempts and scores, and a referenced attachment. Quit and reopen to check again. The original folder remains your independent fallback. Keep any new Candidate edits separately; this importer does not synchronize the two copies.

## What is carried over

Supported schema-validated goals, projects and their tasks/maps, learning topics/visuals, skills, assessments, quizzes, notes and schedule data are imported. Only referenced supported local attachments are copied from `inbox/` or `attachments/` (plain UTF-8 text/Markdown/CSV, PDF, PNG, JPEG, WebP). Supported Classroom data is rebuilt into a **fresh** database: course and revision identities, drafts, publication/restore/trash history, quiz answers and scores; a valid workspace Fieldbook resume pointer is preserved. Database source bytes, unused pages, arbitrary database objects and executable visuals are not carried over wholesale.

Saved connector sign-ins and tokens, paired devices, tunnel settings, browser profiles and browser-local preferences, the workspace’s separate undo/activity log, unreferenced inbox items, and unrecognized top-level folders are not imported. Only local schedule content is kept; existing Google Calendar event IDs are detached and counted. This is not a general-purpose secret scrubber: text or files you deliberately included can contain personal content.

## If setup refuses

- A known running Tesseract session bound to this source, journal companions (even empty), a source that changes, stale preview, missing files or broken references: keep the original unchanged. Stop writers normally; do **not** delete journal files or “fix” a database to pass. If needed select a complete backup known to have been made while stopped. Absence of a running known-port session does not prove offline status.
- Unsupported Classroom schema/journal mode (including WAL-mode main files with no visible WAL), a damaged database, missing/invalid IDs, attempts, history or a resume pointer: there is **no partial import**. Use a complete supported source. A stale manually copied SQLite main file alone can look healthy but omit committed answers.
- Active HTML lesson/visual content, unsupported attached content, invalid records, incompatible names, inaccessible items, links or aliases: setup refuses rather than activating an unsafe or incomplete result. No scripts or lessons are run by import.
- Use an ordinary directly accessible local folder on a supported filesystem, not UNC/device URLs, a mapped network drive, cloud placeholders, a mounted remote filesystem, a root/profile directory, the Candidate’s own storage, or a directory that contains that storage. Do not manually copy a link target or subset of data and assume it is a full backup.
- When a **Candidate** workspace already exists it opens as usual. **Workspace → Import a data folder…** explains the first-run limit. Setup does not overwrite, merge, or create another slot. A prior *old-app/Preview* workspace is separate. Do not delete or rename either workspace as a workaround.

### v1 size and format limits

| Check | Limit |
| --- | ---: |
| Entries enumerated per source scan | 20,000 |
| Total included source bytes per scan | 512 MiB |
| One workspace record / referenced asset / Classroom database | 2 MiB / 32 MiB / 256 MiB |
| Workspace resume pointer | 1,024 bytes |
| Rows across the five supported Classroom tables / revision rows | 250,000 / 25,000 |
| Serialized Classroom revision body | 512 KiB |
| Source path / portable leaf name / full attachment reference | 4,096 UTF-8 bytes at the native boundary / 180 UTF-8 bytes / 240 JS string units |
| Schema key-walk object nesting / explain-question answer | rejects beyond depth 48 / 4,000 JS string units |
| Revision ID / request ID / attempt ID | 1–128 / 1–96 / 6–96 ASCII characters in the supported formats |
| Private helper request and reply / operation timeout | 64 KiB each / 5 minutes each |

Existing record/bundle schemas also apply. File names must be portable NFC names without control characters, ambiguous aliases or conflicting case/normalization. Referenced assets are direct, non-hidden names under the two allowed asset folders. On Windows a separate bounded metadata scan checks up to 20,000 entries and at most five directory levels in recognized categories; it rejects reparse/offline placeholders rather than hydrating them. **Do not split data or remove history to get around a limit.**

Validation compares multiple byte/identity scans and checks the copied schema, integrity, references, and logical database rows. The final same-volume switch refuses an existing destination at OS level. This is not a guarantee about hardware failure, hostile local software, or other processes respecting shutdown. Check Windows and Ubuntu installed behavior independently before publishing.
