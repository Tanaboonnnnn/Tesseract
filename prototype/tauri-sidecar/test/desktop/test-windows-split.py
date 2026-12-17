"""Synthetic verifier controls; never an installed Windows or Google receipt."""
import copy
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import unittest

V = runpy.run_path(str(Path(__file__).with_name("verify-windows-split.py")))
NOW = datetime(2026, 12, 17, 12, tzinfo=timezone.utc)
HEAD = "a" * 40
RUN = "50042075177"
ART = "17050040304"
ARCHIVE = "b" * 64
STAGED = "installer.exe"
BINARY = "Tesseract-Desktop-Candidate-windows-x64-setup.exe"
NAME = "Tesseract Desktop Candidate_1.0.2_x64-setup.exe"
OLD = (
    "424767b2a2d920651855a378fd6eb9398721f2cfa330fcc7092c98805e4c8eee",
    "461a81569d1b1033016172d2c83f2d15a0c23051da0a656b7f22d73dd99f2a09",
)
REPO_ID = 1471748703
PREFIX = "tesseract-candidate-windows-x64-migration-handoff-"
CHECKS = ("freshWorkspace", "installedNoArgs", "liveUninstallRefused", "independentStdioUninstallRefused",
          "uninstallPreservedData", "reinstallReopened", "finalUninstall", "profileRetained")
SHARED = {"commit": HEAD, "run": RUN, "attempt": 1}

def write(path, data):
    path.write_text(json.dumps(data), encoding="utf-8")
    return digest(path)

def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()

def fixture(root):
    held, tested = root / "held", root / "tested"
    held.mkdir()
    tested.mkdir()
    installer = held / STAGED
    installer.write_bytes(b"synthetic package bytes")
    sha = digest(installer)
    size = installer.stat().st_size
    helper = b"synthetic staged helper (not transferred)"
    helper_sha = hashlib.sha256(helper).hexdigest()
    build = {"type": "unsigned-nsis-desktop-candidate", "product": "Tesseract Desktop Candidate",
             "version": "1.0.2", "filename": NAME, "target": "x86_64-pc-windows-msvc",
             "defaultCandidatePort": 24320, "setupBytes": size, "setupSha256": sha, "node": "24.22.3",
             "tauriCli": "@tauri-apps/cli@2.13.0"}
    build_sha = write(held / "candidate-build.json", build)
    upgrade = {"platform": "windows", "to": "1.0.2", "commit": HEAD, "sha256": sha,
               "newBuild": "d" * 64, "mode": "binary-only uninstall then same-state install",
               "directOverwrite": "refused exit 4", "baselines": {
                   v: {"sha256": entry, "build": str(i + 5) * 64, "rollback": True}
                   for i, (v, entry) in enumerate(zip(("1.0.1", "1.0.2-rc.2"), OLD, strict=True))
               },
               **{k: True for k in ("retainedWorkspace", "retainedProfile", "installedNewModelPreview",
                                    "installedStdioReopen", "installedDriveDisconnected", "installedDrivePayloadSynthetic")}}
    upgrade_sha = write(held / "windows-upgrade.json", upgrade)
    transfer = {"type": "tesseract-windows-candidate-transfer-v1", **SHARED, "job": "verify",
                "installer": {"filename": NAME, "bytes": size, "sha256": sha},
                "helper": {"bytes": len(helper), "sha256": helper_sha},
                "candidateBuildSha256": build_sha, "upgradeSha256": upgrade_sha, "rc3Sha256": "c" * 64,
                "installedLauncherSha256": helper_sha, "nativeImportPassed": True, "importedStatePreserved": True}
    transfer_sha = write(held / "windows-transfer.json", transfer)
    clean = {"type": "tesseract-windows-clean-v1", **SHARED, "job": "windows-candidate-runtime",
             "artifactId": ART, "artifactSha256": ARCHIVE, "transferSha256": transfer_sha, "upgradeSha256": upgrade_sha,
             "installerBytes": size, "installerSha256": sha, "launcherSha256": helper_sha, "newBuild": "d" * 64,
             **dict.fromkeys(CHECKS, True)}
    write(tested / "windows-clean.json", clean)
    for a, b in ((STAGED, BINARY), ("windows-transfer.json", "windows-transfer.json"),
                 ("windows-upgrade.json", "windows-upgrade.json")):
        (tested / b).write_bytes((held / a).read_bytes())
    (tested / "SHA256SUMS.txt").write_bytes(f"{sha}  {BINARY}\n".encode())
    context = {"commit": HEAD, "run": RUN, "attempt": 1, "artifactId": ART,
               "artifactSha256": ARCHIVE, "transferSha256": transfer_sha}
    return held, tested, context

def artifact(name=PREFIX + "e" * 64):
    return {"id": int(ART), "name": name, "digest": "sha256:" + ARCHIVE, "expired": False,
            "created_at": "2026-12-17T11:30:00Z", "expires_at": "2026-12-18T11:30:00Z",
            "workflow_run": {"id": int(RUN), "repository_id": REPO_ID, "head_repository_id": REPO_ID,
                             "head_branch": "fix/drive-stable", "head_sha": HEAD}}

class ProofTests(unittest.TestCase):
    def test_both_modes_accept_the_complete_same_byte_chain(self):
        with tempfile.TemporaryDirectory() as tmp:
            held, tested, ctx = fixture(Path(tmp))
            V["verify_transfer"](held, ctx)
            V["verify_tested"](tested, ctx)
            sums = tested / "SHA256SUMS.txt"
            sums.write_bytes(sums.read_bytes().replace(b"\n", b"\r\n"))
            with self.assertRaises(ValueError):
                V["verify_tested"](tested, ctx)

    def test_headless_cli_fails_closed_and_matches_the_job_context(self):
        with tempfile.TemporaryDirectory() as tmp:
            held, tested, ctx = fixture(Path(tmp))
            env = {"GITHUB_ACTIONS": "true", "RUNNER_ENVIRONMENT": "github-hosted", "GITHUB_SHA": HEAD,
                   "GITHUB_RUN_ID": RUN, "GITHUB_RUN_ATTEMPT": "1", "RUNNER_TEMP": tmp, "GITHUB_EVENT_NAME": "push",
                   "GITHUB_REF": "refs/heads/fix/drive-stable", "GITHUB_REPOSITORY": "Tanaboonnnnn/Tesseract",
                   "GITHUB_REPOSITORY_ID": str(REPO_ID), "WINDOWS_ARTIFACT_ID": ART,
                   "WINDOWS_ARTIFACT_SHA256": ARCHIVE, "WINDOWS_TRANSFER_SHA256": ctx["transferSha256"]}
            script = Path(__file__).with_name("verify-windows-split.py")
            def cli(mode, directory, job, extra=None):
                return subprocess.run([sys.executable, "-I", str(script), mode, str(directory)],
                                      env={**env, "GITHUB_JOB": job, **(extra or {})}, capture_output=True)
            self.assertEqual(cli("transfer", held, "windows-candidate-runtime").returncode, 0)
            self.assertEqual(cli("tested", tested, "stable-native-gate").returncode, 0)
            self.assertNotEqual(cli("tested", tested, "verify").returncode, 0)
            self.assertNotEqual(cli("tested", tested, "stable-native-gate", {"GITHUB_RUN_ATTEMPT": "2"}).returncode, 0)
            self.assertNotEqual(cli("transfer", held, "windows-candidate-runtime", {"GITHUB_SHA": "9"*40}).returncode, 0)

    def test_any_tampered_held_file_fails(self):
        for victim in (STAGED, "candidate-build.json", "windows-upgrade.json", "windows-transfer.json"):
            with self.subTest(victim=victim), tempfile.TemporaryDirectory() as tmp:
                held, _, ctx = fixture(Path(tmp))
                with (held / victim).open("ab") as output:
                    output.write(b"tamper byte")
                with self.assertRaises(ValueError):
                    V["verify_transfer"](held, ctx)

    def test_producer_must_prove_real_migration_and_preservation(self):
        for key, value in (("nativeImportPassed", False), ("importedStatePreserved", 1),
                           ("installedLauncherSha256", "a" * 64), ("commit", "9" * 40),
                           ("run", "60039245601"), ("attempt", True), ("job", "studio-portability")):
            with self.subTest(key=key), tempfile.TemporaryDirectory() as tmp:
                held, _, ctx = fixture(Path(tmp))
                path = held / "windows-transfer.json"
                marker = json.loads(path.read_bytes())
                marker[key] = value
                ctx["transferSha256"] = write(path, marker)
                with self.assertRaises(ValueError):
                    V["verify_transfer"](held, ctx)

    def test_fresh_job_must_prove_every_exact_fact(self):
        for key, value in (("artifactId", "17050040305"), ("artifactSha256", "6" * 64), ("transferSha256", "6" * 64),
                           ("installerBytes", 4), ("installerSha256", "6" * 64), ("launcherSha256", "6" * 64),
                           ("newBuild", "7" * 64), ("upgradeSha256", "6" * 64), ("attempt", 2),
                           ("run", "60039245601"), ("job", "verify"), ("commit", "8" * 40),
                           ("freshWorkspace", False), ("finalUninstall", 1), ("profileRetained", None)):
            with self.subTest(key=key), tempfile.TemporaryDirectory() as tmp:
                _, tested, ctx = fixture(Path(tmp))
                path = tested / "windows-clean.json"
                marker = json.loads(path.read_bytes())
                if value is None:
                    del marker[key]
                else:
                    marker[key] = value
                write(path, marker)
                with self.assertRaises(ValueError):
                    V["verify_tested"](tested, ctx)

    def test_no_old_fresh_proof_can_cover_mutated_installer_or_one_missing_receipt(self):
        for victim in (BINARY, "SHA256SUMS.txt", "windows-transfer.json", "windows-upgrade.json", "windows-clean.json"):
            with self.subTest(victim=victim), tempfile.TemporaryDirectory() as tmp:
                _, tested, ctx = fixture(Path(tmp))
                if victim == BINARY:
                    (tested / victim).write_bytes(b"rebuilt different installer")
                else:
                    (tested / victim).unlink()
                with self.assertRaises(ValueError):
                    V["verify_tested"](tested, ctx)

    def test_duplicate_json_keys_and_extraneous_package_contents_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            held, tested, ctx = fixture(Path(tmp))
            clean = tested / "windows-clean.json"
            clean.write_bytes(clean.read_bytes()[:-1] + b', "freshWorkspace": true}')
            with self.assertRaises(ValueError):
                V["verify_tested"](tested, ctx)
            for unexpected in ("tesseract-sidecar.exe", "unexpected-profile.json"):
                extra = held / unexpected
                extra.touch()
                with self.assertRaises(ValueError):
                    V["verify_transfer"](held, ctx)
                extra.unlink()

    def test_official_hint_binds_id_manifest_digest_and_archive_digest(self):
        value = {"total_count": 2, "artifacts": [{"name": "studio-browser-evidence"}, artifact()]}
        result = V["select_artifact"](value, {"commit": HEAD, "run": RUN}, NOW)
        self.assertEqual(result, {"artifactId": ART, "artifactSha256": ARCHIVE, "transferSha256": "e" * 64})

    def test_official_hint_checks_complete_paging_uniqueness_digest_expiry_and_workflow_identity(self):
        baseline = artifact()
        cases = [
            {"total_count": 2, "artifacts": [baseline]},
            {"total_count": 2, "artifacts": [baseline, artifact(PREFIX + "9" * 64)]},
            {"total_count": 1, "artifacts": [artifact(PREFIX + "untrusted suffix")]},
        ]
        for key, value in (("id", True), ("digest", "sha256:garbage"), ("expired", True),
                           ("expires_at", "2026-12-17T11:59:00Z"), ("expires_at", "2026-12-19T11:30:00Z")):
            cases.append({"total_count": 1, "artifacts": [{**baseline, key: value}]})
        for key, value in (("id", 3), ("repository_id", REPO_ID + 1), ("head_repository_id", REPO_ID + 1),
                           ("head_sha", "b" * 40), ("head_branch", "main")):
            changed = copy.deepcopy(baseline)
            changed["workflow_run"][key] = value
            cases.append({"total_count": 1, "artifacts": [changed]})
        for value in cases:
            with self.subTest(case=value), self.assertRaises(ValueError):
                V["select_artifact"](value, {"commit": HEAD, "run": RUN}, NOW)

if __name__ == "__main__":
    unittest.main()
