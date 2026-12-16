# Tesseract Desktop 1.0.2-rc.1 verification

The RC branch starts from the exact published v1.0.1 commit. The app, Windows
installer, and Git tag use SemVer; the Debian package control version is
1.0.2~rc.1 so apt orders it after 1.0.1 and before the eventual 1.0.2.
The Windows installation and workspace identities, Ubuntu package name, and
native protocol version do not change.

- One exact push to release/tesseract-1.0.2-rc.1 runs the read-only workflow
  on the standard Windows Server 2025 x64 and Ubuntu 24.04 amd64 runners.
  No tag trigger, GitHub Release writes, npm publish, or updater artifacts.
- Treat the result as verified only when first-attempt CI finishes successfully
  at the intended commit, both native verify jobs and the Ubuntu runtime
  and Studio portability jobs pass, and "Exact 1.0.2-rc.1 native upgrades
  verified (artifacts only)" succeeds. Workspace and profile checks use
  exact public 1.0.1 installers and disposable data.
- The aggregate artifact Tesseract-1.0.2-rc.1-verified-installers expires
  after one day. It carries both separately installed and verified packages,
  SHA256SUMS.txt and two test-only upgrade receipts. Cross-check the repository,
  workflow/run, attempt, ref, SHA, archive digest and both receipts before
  accepting any bytes.
- Later publication is a separate operation, after review: create a draft
  prerelease at the exact CI commit, verify any pre-existing tag instead of
  replacing it, and add only the two installers and SHA256SUMS.txt. Copy the
  full Windows source-install block from RELEASE-WINDOWS.md into the notes.
  Check the draft and assets before publishing as prerelease and not Latest.
  Read back the tag, three assets, and unchanged v1.0.1 Latest afterward.
- Windows uses a binary-only uninstall and replacement after closing its
  app and local MCP clients. Back up the existing workspace first.
  Ubuntu upgrades the existing same-package installation without a purge.
  These are disposable runner checks rather than tests on a user's PC, live
  account, or network connector.
