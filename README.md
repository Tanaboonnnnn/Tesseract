<p align="center"><img src="docs/assets/tesseract-icon-256.png" width="88" alt="Tesseract icon"></p>

# Tesseract

Tesseract is a **local-first workspace for learning and project work**. Keep courses, practice, projects, notes, and your schedule together on your computer. AI clients can help prepare materials through MCP; you review course drafts in the app and decide what goes into your Learning library.

This branch is for **Desktop 1.0.2 qualification**. A version in source is not a published or verified installer. [Releases](https://github.com/Tanaboonnnnn/Tesseract/releases) · [Stable](https://github.com/Tanaboonnnnn/Tesseract/releases/latest) · [Google Drive setup](docs/DRIVE.md) · [Installation](#install-and-update) · [Classroom](#classroom-learn--lab--check) · [MCP and phone access](#connect-ai-clients-and-phones) · [Backups](#workspace-data-and-backups)

## What you can do

| Area | What it covers |
| --- | --- |
| **Home and Schedule** | See your agenda, upcoming work, and review queue. Use Day or Week views, edit events, and optionally connect [Google Calendar](docs/GOOGLE_CALENDAR.md). |
| **Projects and Goals** | Organize work by phase with tasks, checklists, and project maps. Link tasks to lessons without changing learning progress. |
| **Learning** | Keep roadmaps and topic reviews alongside reviewed Classroom courses. Resume a published Classroom lesson in supported layouts. |
| **Skills** | Review skill areas and assessment history. Scores reflect recorded assessments, not how many pages you opened. |
| **Quizzes and Notes** | Take quizzes, resume saved unfinished answers, write Markdown with wiki links and backlinks, and delete standalone quiz/note records with undo from Activity. |
| **Google Drive (installed desktop)** | Choose a private folder, select **Sync now** or let the app check for changes at launch. A dedicated Google desktop OAuth client is required. See [setup and limits](docs/DRIVE.md). |
| **Activity and Guide** | Inspect recent workspace changes, undo supported actions, and see how MCP tools interact with workspace data. |
| **Appearance** | Choose Study Instrument, Fieldbook, or another [workspace layout](docs/DESIGN_LAYOUTS.md). Study Instrument groups navigation into Desk, Study, and System. Layout, colour, and Light/Dark/System settings are separate controls. |

## Tesseract in use

**Study Instrument · Learning library (light)**

![Tesseract v0.6.6 Learning library with Desk, Study, and System navigation](docs/assets/screenshots/tesseract-v066-instrument.webp)

**Classroom · Learn tab with an inline TCP scene (dark)**

![Tesseract v0.6.6 Classroom showing Learn, Lab, and Check tabs and an inline isometric TCP handshake](docs/assets/screenshots/tesseract-v066-classroom.webp)

These screenshots were captured from the v0.6.6 application using a demonstration course. A new workspace starts empty; personal courses and files do not ship with the repo.

## Classroom: Learn / Lab / Check

Open **Learning** to find published courses. In **Learn**, read the explanation, follow embedded visuals, and use predictions, recap, and source links when provided. **Lab** separates prerequisites, steps, expected results, cleanup, and optional step visuals. **Check** supports single-answer, multiple-answer, and written questions. Written answers use a rubric, not automatic grading. A local or cloud Lab is an instruction set; Tesseract does not execute its commands.

- **Visuals** are typed data rendered by the app, not arbitrary HTML or scripts. Lessons can use charts, process diagrams, timelines, plots, interactive scenes, and [isometric explainers](docs/ISO-VISUALS.md). See [scene authoring](docs/CLASSROOM-SCENES.md).
- **Playback** supports 0.5×, 1×, 1.5×, and 2× where available. ISO graphics support rotation, zoom, and pan. Authored motion depends on the visual and respects motion preferences. Smooth playback depends on the device; 60 FPS is a design target, not a guarantee.
- **Course review** is separate from authoring. On the host, open **Learning → Manage course versions**, review the draft, and use the owner publish action (**Update current course** in the draft preview). Publishing means visibility in your workspace, not posting to the internet.
- **Version history and Trash** let the host restore a previously published revision or restore a course/draft moved to Trash. Classroom Trash does not permanently delete records. Reusing stable lesson/question IDs and unchanged questions lets eligible prior results appear in a newer revision without regrading them.
- **Package import** accepts a compatible JSON manifest or a ZIP containing a root `course.json`. Review before publishing; the package does not contain workspace credentials or learner history. See [course packages](docs/COURSE_PACKAGES.md) for the format and limits.

A useful course should teach from the lesson itself: explain the concept, work through an example, and give the learner something they can check. Keep optional video links and timestamps as references rather than making playback a requirement. Label Labs that need cloud accounts, permissions, or billable resources.

### Ask an AI to prepare a course

1. **`classroom_format`** reads the current authoring rules and examples. New or revised MCP drafts require animated 3D illustrations in Learn and any illustrated Lab steps. Labeled charts and plots stay flat for data or functions. Existing courses remain readable.
2. **`submit_course_draft`** validates and stages a v2 draft. Each lesson needs an objective, a prediction and recap, explanatory text first, at least one typed Learn visual, and at least one Check question.
3. **`get_draft_status`** checks the receipt using the same request ID. **Staged** means ready for review, not published.

Use the existing course ID and the correct base revision when updating. Use a new request ID for changed content. After a timeout, check the original request ID first instead of creating a duplicate course. The owner reviews and publishes on the host; there is no MCP publish tool.

## Install and update

### Installed desktop (Windows x64 and Ubuntu 24.04 amd64)

Use the matching package from [GitHub Releases](https://github.com/Tanaboonnnnn/Tesseract/releases) and compare it to the release's `SHA256SUMS.txt`. The native app keeps the **Tesseract Desktop Candidate** identity and includes its own runtime. Before upgrading, close the app and its MCP clients and back up its full state offline. Windows requires a binary-only uninstall before replacement; keep the state directory. On Ubuntu, install the newer package with apt without a purge. Read the selected release's instructions and [first-run workspace import guide](docs/CANDIDATE-WORKSPACE-IMPORT.md) before moving old data.

For **Settings → Google Drive**, use the installed app on each computer. Select **Connect Google Drive** if available. Source-only qualification builds and RC2 may require **Advanced setup** with a dedicated desktop OAuth client. Keep the same client, account and private folder on both computers. Select **Sync now** and check the success time before switching. See [Drive setup, recovery and limits](docs/DRIVE.md). This is not a standalone phone app or a background sync service.

### Windows desktop from source

Use **Node.js 24**. Extract the matching source archive from [GitHub Releases](https://github.com/Tanaboonnnnn/Tesseract/releases), or clone the repository. This separate developer path uses Edge app mode and a local server; it does not enable the native Drive controls.

For a **fresh workspace**, open PowerShell in the directory containing `app`:

```powershell
cd app
npm.cmd ci
npm.cmd run setup
npm.cmd run build:desktop
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\desktop.ps1 install
```

Open **Tesseract** from Start. That shortcut installer also enables launch at sign-in. To turn only sign-in launch off, run `npm.cmd run autostart:off` from `app`.

For an **upgrade**, build in the new extracted folder, stop the old **server** and any separately running MCP processes, and copy the complete workspace before opening it with the new build. Closing the old window alone may leave its server running. Follow the [Windows install and restart guide](docs/RELEASE-WINDOWS.md) for identifying the old process, re-pointing Start shortcuts, and launching with `-Data` or `-Port` for a custom workspace. Don't end every Node process, and don't reopen an older shortcut by accident.

If a command fails, stop there. If you accidentally opened an empty library, verify the active workspace path before importing or creating anything. For a downgrade, use a pre-upgrade copy.

### Browser on the host

From `app`, install dependencies with `npm ci` and run `npm start`. Open [http://localhost:4320](http://localhost:4320). The source setup requires Node.js **22.18+**; use Node.js 24 for the Windows release instructions. Git is needed only for cloning, not for an extracted source archive.

## Connect AI clients and phones

These are separate connections to the workspace, not interchangeable URLs.

| What you want | Where to start |
| --- | --- |
| **AI client on the same PC (stdio)** | Use the client configuration in [MCP setup](docs/MCP_SETUP.md), with the actual `app` and workspace paths. |
| **Native client with a Streamable HTTP URL** | On the host: **Settings → Local MCP**. Use the bearer-header mode if your client supports it, or the private URL-only mode. The private URL itself is a credential. Windows can keep a saved URL for the same account and workspace path. See [Local MCP](docs/LOCAL-MCP.md). |
| **ChatGPT cloud connector, including ChatGPT mobile** | On the host: **Settings → OpenAI Tunnel**. Set up the official tunnel client and a restricted runtime key, then connect it in ChatGPT. This is an outbound, scoped connection and does not require forwarding a local port. Refresh the connector and open a new ChatGPT chat if it still lists tools from an older build. See [OpenAI Tunnel setup](docs/REMOTE_ACCESS.md). |
| **Gemini custom app** | On the host: **Settings → Gemini · Tailscale**. Pair the dedicated OAuth gateway over Tailscale Funnel. See [Gemini setup](docs/GEMINI_TAILSCALE.md). |
| **Tesseract's own web UI on a phone or tablet** | Enable **Phone & tablet** on the host and pair with its QR. The phone uses the same live workspace while the host is reachable. The QR can copy the current layout and colours at pairing; it does not continuously sync device appearance. See [Phone & tablet access](docs/MOBILE.md). |

Local MCP, OpenAI Tunnel, and Gemini can run at the same time with independent controls. Keep the local endpoint on loopback: never forward it or share its bearer token or private URL. A cloud connector sends the data its tools return through the cloud service. Publish, restore, and Classroom Trash management stay on the host.

## Workspace data and backups

- In a source checkout the default workspace is `data/` next to `app/`. The installed Candidate keeps its own workspace under its private state directory. Many records are Markdown/YAML; Classroom versions and attempts are in local SQLite under `data/.classroom/`. Personal workspace files are not tracked by Git.
- Before moving or upgrading, stop Tesseract and any standalone MCP process, then back up the **entire** workspace, including hidden folders. The portable workspace export does not include Classroom history and answers. See [Backups and restore preview](docs/BACKUP.md).
- Installed desktop credentials live under its private `sidecar-profile`. Source installations keep host settings and service credentials under `~/.tesseract/` (on Windows, `%USERPROFILE%\.tesseract\`). Do not commit them, copy upstream Panya credentials, or paste keys into chat. Review what you grant to each connector.

## Development

```text
app/packages/core    schemas, validation, workspace writes and Classroom storage
app/packages/gcal    Google Calendar integration
app/apps/mcp         tool profiles, stdio and local Streamable HTTP
app/apps/server      HTTP API, desktop runtime and optional device pairing
app/apps/web         React UI for workspace and Classroom
docs/                setup, design, recovery and release guides
```

From `app/`, run `npm test`, `npm run typecheck`, and `npm run build:desktop`. For development, use `npm run server` and `npm run web:dev` in separate terminals; test writes with a separate workspace copy. See [SPEC.md](SPEC.md), [AGENTS.md](AGENTS.md), [Device QA](docs/DEVICE_QA.md), and [Releasing](docs/RELEASING.md).

## Credits and license

Tesseract is based on [Panya by jiraphat-j](https://github.com/jiraphat-j/Panya). The original copyright notice and [MIT license](LICENSE) are preserved.
