# Google Drive sync for Tesseract Desktop

**Preview in 1.0.2-rc.2.** Use a Windows or Ubuntu desktop install on each computer. Start on the one that has your lessons. Keep an independent offline backup first. Sync is off until you connect Google and select a Drive folder.

The app always uses its own local workspace. **Sync now** transfers changes on request. Every time the desktop host starts, it checks the selected folder in the background. It does not sync continuously, at shutdown, or whenever you open a browser tab. **Before switching computers, choose Sync now on the first and wait for Last sync to update.** If the other app is already open, choose Sync now there too.

## One-time setup for this preview

The installer does **not** contain a shared Google OAuth client. For now you need a Google Cloud project and a **Desktop app** OAuth client. This is separate from Calendar. Do not send anyone your client file, authorization URL, codes or tokens.

1. In a project you control, enable the **Google Drive API**. For the **Choose from Google Drive** button, also enable the **Google Picker API** in that same project. Creating a private folder in Tesseract or selecting a previously authorized one does not require Picker.
2. Under **Google Auth Platform**, configure the app and audience. If using **External → Testing**, add your Google address as a test user. Request only [`drive.file`](https://developers.google.com/workspace/drive/api/guides/api-specific-auth), not full Drive access.
3. Go to **Clients → Create client → Desktop app**, then download its JSON. Use the **same client JSON** on each computer. Google's [Drive setup guide](https://developers.google.com/workspace/drive/api/quickstart/nodejs) describes project and client creation. Stop before the example code; use Tesseract's file location and scope instead.
4. Launch the installed app so it creates its own profile. In **Settings → Google Drive → Advanced setup**, copy the displayed location. Create the `.tesseract` subfolder there if needed. Save the JSON as `google-drive-client.json` (not `.json.txt`). Keep it private, outside your workspace and outside Drive. Use a regular file, not a link.
5. Select **Check setup → Connect Google Drive**. Sign in with your chosen account in the browser, then return to Tesseract. If a popup was blocked, use **Open Google sign-in**. If the request times out, connect again.

The installed app uses its own profile, not your ordinary home directory. The displayed location takes precedence over these defaults:

- Windows: `%LOCALAPPDATA%\Tesseract Desktop Candidate Data\sidecar-profile\.tesseract\google-drive-client.json`
- Ubuntu: `~/.local/share/tesseract-desktop-candidate/sidecar-profile/.tesseract/google-drive-client.json` (replace `~/.local/share` with `$XDG_DATA_HOME` if set). Use private permissions: directory `0700`, file `0600`.

## Choose the folder and sync

**First computer.** Check the account shown. Use **Create a new folder** in the Drive folder menu, give it a name and select **Create folder**. Or use **Choose from Google Drive** to authorize an existing private folder through [Google Picker](https://developers.google.com/workspace/drive/picker/guides/desktop-mobile-picker). You can also select an already authorized folder in the list or paste its Google Drive link or ID and select **Choose folder**. A pasted link on its own does not grant permission. Use a dedicated, unshared, writable folder that you own in **My Drive**, not a shared drive or the Drive root.

Selecting a folder saves the destination; it does **not** immediately transfer your study data. Select **Sync now** and wait for **Last sync**. Keep this folder private. Changing folders does not move or delete the old folder.

**Second computer.** Use the same client JSON, Google account and folder. Check the folder ID suffix in the list if two folders have the same name. Do **not** create a second folder with the same name. On a new installation, choose **Start fresh** during first-run setup if there is no local work to preserve. In Settings select **Sync now**. Review the counts and select **Use on this PC** to restore into an empty workspace. A separate copy is available instead. If the contents are already identical, no restore is needed.

**Next launches.** One sync runs at a time. The app checks metadata and transfers missing content by hash, with chunks up to 8 MiB. An unchanged launch still checks Google but does not re-download the study files. New or changed revisions may need metadata, manifests or missing chunks. Keep enough disk and Drive space for your material and temporary copies.

## What travels

- **Included:** supported managed records (including notes, projects, learning, skills, schedules, assessments and quizzes), referenced supported local attachments, valid resume state, and logical Classroom records: drafts, publications, revision history, attempts, answers and scores.
- **Local only:** the live SQLite database, connector settings, app credentials, pairing, tunnels, Google Calendar event IDs, browser preferences, local undo log, and unrelated or unreferenced files. Secrets typed **into** notes or saved in included attachments are still content and **will** travel.
- **Limits:** up to 20,000 parts and 512 MiB total; 2 MiB per managed record, 32 MiB per supported attachment and 256 MiB for Classroom. Unsupported records, invalid references or unverifiable content can stop synchronization. Do not copy the working database or profile into a synced filesystem folder instead.

The private Drive folder contains version manifests and content blocks, not a document editor. The app verifies checksums; this is **not end-to-end encryption**. Revisions are append-only. Removing study content locally may change the next synced view but does not erase old cloud copies. Storage can grow; do not edit, rename or delete individual blocks. Sync is not a substitute for a complete [offline backup](BACKUP.md).

## Problems and recovery

- **Offline or interrupted:** continue locally. When connected, use **Sync now**. Previously completed blocks can be reused; a partial upload is not a complete revision. If a recovery path is shown, keep it. For **Restore interrupted**, leave the folder unchanged and select **Sync now** to check the workspace before continuing. Do not upload a partial copy to a new folder.
- **Copies have diverged:** no silent last-writer-wins merge. Use **Save local copy** and/or **Save separate copy** and keep the displayed workspace path. Check both copies before choosing a new folder for the version you want to continue with. A conflicting attachment or a change affecting Calendar-linked data may also need a separate copy. Do not delete the original workspace to force a restore.
- **Missing, shared or unauthorized folder:** check the owner and account. Restore access to the original private folder or use **Change folder**. If Picker is unavailable, check its API is enabled, use the authorized folder list or create a new private folder.
- **Expired or revoked grant:** reconnect with the original account. With [External projects in Testing](https://developers.google.com/identity/protocols/oauth2#expiration), Google issues refresh tokens for Drive that expire after seven days. This is not a loss of local data.
- **Disconnect** removes this computer's Drive connection, not the local lessons, client file or cloud files. Revoking the Google grant in your account can also disconnect other computers. Windows uses current-user DPAPI for the refresh token. Ubuntu stores it in an owner-only file, not an encrypted keyring. If a restore was interrupted, the local safety checkpoint and original destination remain so reconnecting cannot publish incomplete data to another folder. Reconnect with the original account and select **Sync now** to recheck the workspace.

Only the local installed desktop controls this integration. A paired phone still needs the desktop host; opening a Drive folder on a phone does not run Tesseract.
