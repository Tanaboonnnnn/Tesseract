# Releasing Tesseract

1. Keep `DESKTOP_RELEASE` in `app/scripts/desktop-identity.ts` in sync with the public tag. `DESKTOP_VERSION` is the desktop protocol version, not the product version. Verify the exact commit with tests, type-check and the desktop build. Record the platform and any skipped tests.
2. Add the version-specific changes and verification results to the GitHub Release description.
3. Include the full [Windows install and restart section](RELEASE-WINDOWS.md) in **every** GitHub Release description, including prereleases. Copy the section itself, not only a link: the commands and old-process warning must be visible in the Release page. Keep the markers so the section can be updated without replacing the rest of the notes.
4. Read back the GitHub Release after publishing. Check the tag, stable/prerelease state, and make sure the install and restart block is present.

The separately identified **Tesseract Preview** from the desktop prototype branch is not an update to the production Windows launcher. Use the full [Preview Windows block](RELEASE-WINDOWS-PREVIEW.md) for it instead of the production upgrade commands. Require tested installer bytes from the exact commit, a distinct preview tag, pre-release status, and no changes to Latest, production `DESKTOP_VERSION`, existing releases or the updater channel.

The separately identified **Tesseract Desktop Candidate** from the candidate branch also is not a production update. Use its [Candidate Windows block](RELEASE-WINDOWS-CANDIDATE.md) for any separately authorized release; the candidate workflow uploads test artifacts only and never publishes a release.

## Owner-approved release policy

This document is the source for agents and CI assessing new release decisions. A policy change does not amend historical evidence, qualify existing installer bytes, authorize publication, or reverse a previous publish decision. Agents and workflows must not add acceptance criteria or release gates without the project owner's approval.

### Mandatory checks and blockers

The build, mandatory tests already applicable to the target (including type-check), and supported installer checks must pass. Block release on a **build failure, mandatory test failure, installer failure, known critical security vulnerability, or data loss**. Missing mandatory evidence is not a pass. Once mandatory checks pass, none of the listed blockers remains, and the owner has approved publication of that target, proceed without adding criteria.

### Optional external integration tests

Live Google Drive, Google OAuth, and other external integration tests are optional when the required test account, credentials, or provider resources are unavailable. Record the execution result as `NOT_RUN`, not `FAIL` or `PASS`. An owner-approved exception to the unavailable live test is a separate decision: record `WAIVED`, its scope and the reason, and disclose both the actual result and the exception in the release notes. A test that actually failed remains `FAIL`; report it, including whether it establishes a mandatory blocker. A waiver applies to a test, not a missing build input, an unsupported product claim, or a mandatory blocker.

Use mock, contract, and credential-free integration tests where feasible. Record what those tests actually exercised; they are not evidence of live interoperability. When the relevant integration has not changed and previous evidence still applies, cite its source and scope and state that the live test was not rerun. Never attribute another package's installer results to the current bytes.

### Applying and reporting the decision

For a new release run, the CI job and the reviewing agent must use this document at the same source revision, not copy criteria from earlier branches, prompts or release notes. Report platform, exact commit, product and installer checks, optional results (including unavailable or failed tests), any reused evidence, and owner-approved waivers separately. Never convert a missing, failing, simulated, or reused test into a fresh live pass. If work is blocked, report the limitation promptly and what would change it; do not silently stop or repeat an unchanged check.
