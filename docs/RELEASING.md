# Releasing Tesseract

1. Keep `DESKTOP_VERSION` in `app/scripts/desktop-identity.ts` in sync with the tag. Verify the exact commit with tests, type-check and the desktop build. Record the platform and any skipped tests.
2. Add the version-specific changes and verification results to the GitHub Release description.
3. Include the full [Windows install and restart section](RELEASE-WINDOWS.md) in **every** GitHub Release description, including prereleases. Copy the section itself, not only a link: the commands and old-process warning must be visible in the Release page. Keep the markers so the section can be updated without replacing the rest of the notes.
4. Read back the GitHub Release after publishing. Check the tag, stable/prerelease state, and make sure the install and restart block is present.

The separately identified **Tesseract Preview** from the desktop prototype branch is not an update to the production Windows launcher. Use the full [Preview Windows block](RELEASE-WINDOWS-PREVIEW.md) for it instead of the production upgrade commands. Require tested installer bytes from the exact commit, a distinct preview tag, pre-release status, and no changes to Latest, production `DESKTOP_VERSION`, existing releases or the updater channel.

The separately identified **Tesseract Desktop Candidate** from the candidate branch also is not a production update. Use its [Candidate Windows block](RELEASE-WINDOWS-CANDIDATE.md) for any separately authorized release; the candidate workflow uploads test artifacts only and never publishes a release.

## Drive-enabled Stable gate

Qualification builds and public releases are separate. Keep the previous Stable download available. No release may be promoted from fake-provider results, an unsigned receipt, or a package different from the one tested.

1. Verify the source pin, both native installer hashes and complete CI, including upgrades from previous Stable and RC2 and a rollback preserving the actual workspace. Do not conflate a retained feature or profile with tested backwards support for a new draft.
2. Verify the packaged, provider-approved public OAuth identity: a dedicated Desktop OAuth client, Drive and Picker enabled in the same project, only `drive.file`, separate restricted Picker key, and production onboarding without personal configuration. No refresh/access tokens, private keys, test-account credentials or runner-auth data belong in build inputs or artifacts. A desktop client secret issued with an installed app registration is not a server credential.
3. On clean Windows x64 and Ubuntu 24.04 amd64 installs with a separately authorized QA account and only synthetic study content, verify actual Google sign-in and a selectable existing private My Drive folder, then create and reselect a private folder. Check manual sync, unchanged startup with zero payload, offline save/reconnect, account/folder isolation, and conflict preservation. Check Windows → Ubuntu automatic apply on an untouched receiver and no overwrite of a nonempty workspace. No manual file exchange.
4. Verify ordinary UI usage: all portable record types, referenced attachments, skills/progress, published and unfinished Classroom and quiz data, position, explicit submission, no repeat grade or resurrection of cleared/submitted drafts, citation opening and clickable Settings controls. Record each result without exposing Google account data.
5. Independently check the final evidence for the exact source and artifact hashes before making any change to the public tag, Latest designation or release assets.
