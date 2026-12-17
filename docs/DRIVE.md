# Google Drive sync for Tesseract Desktop

**Desktop 1.0.2 qualification guide.** Use a Windows or Ubuntu desktop install on each computer. Start on the one that has your lessons. Keep an independent offline backup first. Sync is off until you connect Google and select a Drive folder.

The app always uses its own local workspace. **Sync now** transfers changes on request. Every time the desktop host starts, it checks the selected folder in the background. It does not sync continuously, at shutdown, or whenever you open a browser tab. **Before switching computers, choose Sync now on the first and wait for Last sync to update.** If the other app is already open, choose Sync now there too.

## Connect Google Drive

Open **Settings → Google Drive**. When **Connect Google Drive** is available, choose it, sign in in your default browser and return to the installed app. Check the displayed account before choosing a folder. Tesseract requests only [access to files and folders it creates or that you authorize](https://developers.google.com/workspace/drive/api/guides/api-specific-auth), not permission to scan the whole Drive. Calendar is a separate integration.

**Already using RC2?** Keep the original desktop client file in place. Use that same client on each computer. A new Google Cloud project might not see files authorized to the previous app even for the same Google account. If a previously used folder looks empty, stop before uploading. Verify the account and original app identity, not just the folder name. Do not make it public or start a second copy.

### Advanced setup for unconfigured builds

RC2, development builds and source-only qualification installers do **not** provide a shared desktop client. If the app says Google Drive is not configured, you need a Google Cloud project and a dedicated **Desktop app** OAuth client. Do not send anyone your client file, authorization URL, codes or tokens.

1. In a project you control, enable the **Google Drive API**. For the **Choose from Google Drive** button, also enable the **Google Picker API** in that same project. Creating a private folder in Tesseract or selecting a previously authorized one does not require Picker.
2. Under **Google Auth Platform**, configure the app and audience. If using **External → Testing**, add your Google address as a test user. Request only [`drive.file`](https://developers.google.com/workspace/drive/api/guides/api-specific-auth), not full Drive access.
3. Go to **Clients → Create client → Desktop app**, then download its JSON. Use the **same client JSON** on each computer. Google's [Drive setup guide](https://developers.google.com/workspace/drive/api/quickstart/nodejs) describes project and client creation. Stop before the example code; use Tesseract's file location and scope instead.
4. Launch the installed app so it creates its own profile. In **Settings → Google Drive → Advanced setup**, copy the displayed location. Create the `.tesseract` subfolder there if needed. Save the JSON as `google-drive-client.json` (not `.json.txt`). Keep it private, outside your workspace and outside Drive. Use a regular file, not a link.
5. Select **Check setup → Connect Google Drive**. Sign in with your chosen account in the browser, then return to Tesseract. If a popup was blocked, use **Open Google sign-in**. If the request times out, connect again.

The installed app uses its own profile, not your ordinary home directory. The displayed location takes precedence over these defaults:

- Windows: `%LOCALAPPDATA%\Tesseract Desktop Candidate Data\sidecar-profile\.tesseract\google-drive-client.json`
- Ubuntu: `~/.local/share/tesseract-desktop-candidate/sidecar-profile/.tesseract/google-drive-client.json` (replace `~/.local/share` with `$XDG_DATA_HOME` if set). Use private permissions: directory `0700`, file `0600`.

## Choose the folder and sync

**First computer.** Check the account shown. Select **Create a new folder**, give it a name and select **Create folder**. Or use **Choose from Google Drive** to authorize an existing private folder through Google Picker. If a Tesseract chooser opens, select **Open Google Drive**. Highlight a folder rather than opening it and confirm **Select** or **Insert**. On a [native Google chooser](https://developers.google.com/workspace/drive/picker/guides/desktop-mobile-picker) that shows no confirmation button, cancel in the app and use the authorized list, or create a new private folder only if this is the first copy. Do not create a replacement for an existing backup.

For previously authorized folders, select one in the list and choose **Choose folder**, or expand **Use an authorized folder link**, paste the private folder link or ID and select **Use folder link**. A pasted link on its own does not grant permission. Use a dedicated, unshared, writable folder that you own in **My Drive**, not a shared drive or the Drive root. **General access: Restricted** is necessary but not enough if other people are listed. Public links are refused by design.

Selecting a folder never uploads immediately. A new or empty folder waits for the first **Sync now**. An existing folder is checked for an already-synced workspace; a verified new destination can receive it without any manual file transfer. Keep this folder private. Changing folders does not move or delete the old folder.

**Second computer.** Use the same Google app identity (the same client JSON for custom setups), Google account and folder. Check the folder ID suffix in the list if two folders have the same name. Do **not** create a second folder with the same name. On a new installation, choose **Start fresh** during first-run setup if there is no local work to preserve. Select that same folder in **Settings → Google Drive**. Tesseract checks it and automatically applies a single verified copy to an untouched workspace. No manual download, upload or import is required. If the device already has different work or the folder has conflicting copies, the app preserves it and offers safe review or separate-copy options. If the contents are identical, no restore is needed.

**Next launches.** One sync runs at a time. The app checks metadata and transfers missing content by hash, with chunks up to 8 MiB. An unchanged launch still checks Google but does not re-download the study files. New or changed revisions may need metadata, manifests or missing chunks. Keep enough disk and Drive space for your material and temporary copies.

## What travels

- **Included:** supported managed records (including notes, projects, learning, skills, schedules, assessments and quizzes), referenced supported local attachments, valid resume state, and logical Classroom records: drafts, publications, revision history, submitted attempts, answers and scores. On supported Quiz and Classroom pages, unfinished answers and the selected quiz question save locally as you work and travel on your next successful sync.
- **Local only:** the live SQLite database, connector settings, app credentials, pairing, tunnels, Google Calendar event IDs, browser preferences, local undo log, and unrelated or unreferenced files. Secrets typed **into** notes or saved in included attachments are still content and **will** travel.
- **Limits:** up to 20,000 parts and 512 MiB total; 2 MiB per managed record, 32 MiB per supported attachment and 256 MiB for Classroom. Unsupported records, invalid references or unverifiable content can stop synchronization. Do not copy the working database or profile into a synced filesystem folder instead.

**Before switching devices:** wait for the local draft to show it is saved, then select **Sync now** and wait for a successful result. Offline editing can save to the local workspace even if Google Drive is unavailable. Submitting or checking an answer remains explicit; synchronizing cannot grade it. Clearing a draft removes it from the current study view after sync, not from historical Drive revisions. Older versions, including RC2, cannot read the new draft state. Keep a current offline backup and retain the original profile if rolling back. Updated Drive settings prevent an old build from silently reusing the folder to upload a copy without those records. Do not reconnect a downgraded device to this folder; reinstall the new build to resume Drive sync.

The private Drive folder contains version manifests and content blocks, not a document editor. The app verifies checksums; this is **not end-to-end encryption**. Revisions are append-only. Removing study content locally may change the next synced view but does not erase old cloud copies. Storage can grow; do not edit, rename or delete individual blocks. Sync is not a substitute for a complete [offline backup](BACKUP.md).

## Problems and recovery

**Pending upload confirmation.** If Drive has not confirmed an earlier upload attempt, **Check pending sync** reads the original Drive folder again without sending another copy. The app keeps your previous verified revision and your local workspace. You can continue studying offline. Keep the same account, original Drive folder and local backup; do not remove files or switch folders to force it. If Drive never confirms the attempt after an interruption, sync can remain pending indefinitely. There is no automatic reset or discard. Keep your workspace and share only the displayed error code with support, not the OAuth JSON or study files. An older build cannot safely use the Drive connection while this check is pending; reopen it with the newer build using the same profile.

A **Last successful sync** time is historical if an error is shown. A selected folder alone does not mean a backup exists. RC2 sometimes showed a generic permissions/space message for data validation failures, including valid submitted quizzes and obsolete history links. That message alone cannot identify the cause. In a newer build, use the short error code below the message. Never post private logs, OAuth links, workspace files or tokens.

- **local-busy**: finish editing and retry once. Never delete locks or SQLite journal files manually.
- **local-reference / local-asset / local-visual**: keep the original. A referenced record may be missing, an attachment may be unsupported or a legacy visual may contain executable HTML. Supported local attachment types are TXT, MD, CSV, PDF, PNG, JPEG and WebP under the supported attachment or inbox paths.
- **local-invalid / local-classroom / local-path / local-limit**: keep the workspace and its full backup. A record, database, filename or size limit prevented safe copying; a public link will not help.
- **local-space / local-permission**: check writable storage or file access on this computer as indicated. Do not elevate the app or broadly grant folder access.
- **internal / local**: an unclassified failure occurred. Keep both copies and report the short code and app version.

- **Offline or interrupted:** continue locally. When connected, use **Sync now**. Previously completed blocks can be reused; a partial upload is not a complete revision. If a recovery path is shown, keep it. For **Restore interrupted**, leave the folder unchanged and select **Sync now** to check the workspace before continuing. Do not upload a partial copy to a new folder.
- **Copies have diverged:** no silent last-writer-wins merge. Use **Save local copy** and/or **Save separate copy** and keep the displayed workspace path. Check both copies before choosing a new folder for the version you want to continue with. A conflicting attachment or a change affecting Calendar-linked data may also need a separate copy. Do not delete the original workspace to force a restore.
- **Missing, shared or unauthorized folder:** check the owner and account. Restore access to the original private folder or use **Change folder**. If Picker is unavailable, check its API is enabled, use the authorized folder list or create a new private folder.
- **Expired or revoked grant:** reconnect with the original account. With [External projects in Testing](https://developers.google.com/identity/protocols/oauth2#expiration), Google issues refresh tokens for Drive that expire after seven days. This is not a loss of local data.
- **Disconnect** removes this computer's Drive connection, not the local lessons, client file or cloud files. Revoking the Google grant in your account can also disconnect other computers. Windows uses current-user DPAPI for the refresh token. Ubuntu stores it in an owner-only file, not an encrypted keyring. If a restore was interrupted, the local safety checkpoint and original destination remain so reconnecting cannot publish incomplete data to another folder. Reconnect with the original account and select **Sync now** to recheck the workspace.

Only the local installed desktop controls this integration. A paired phone still needs the desktop host; opening a Drive folder on a phone does not run Tesseract.
