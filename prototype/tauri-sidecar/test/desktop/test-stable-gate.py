"""Fixture checks only. Passing this is not installed-package evidence."""
import json
import runpy
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

G = runpy.run_path(str(Path(__file__).with_name("verify-stable-gate.py")))
SHA = "a" * 40


class GateTest(unittest.TestCase):
    def test_both_baselines_and_the_installed_drive_smoke_are_required(self):
        self.assertEqual(G["BRANCH"], "fix/drive-stable")
        self.assertEqual(G["VERSION"], "1.0.2")
        self.assertEqual(G["OLD_VERSIONS"], ("1.0.1", "1.0.2-rc.2"))
        self.assertIn("installedDrivePayloadSynthetic", G["PROOFS"])
        self.assertIn("installedDriveDisconnected", G["PROOFS"])

    def fixture(self, root):
        tested = root / "tested"
        for platform, (source, _release, sums, old) in G["FILES"].items():
            folder = tested / platform
            folder.mkdir(parents=True)
            binary = folder / source
            binary.write_bytes((platform + " installer test bytes\n").encode())
            digest = G["sha256"](binary)
            (folder / sums).write_text(digest + "  " + source + "\n", encoding="ascii")
            receipt = {"platform": platform, "to": "1.0.2", "commit": SHA,
                       "baselines": {version: {"sha256": sha, "build": str(i + 1)*64, "rollback": True}
                                     for i, (version, sha) in enumerate(zip(G["OLD_VERSIONS"], old, strict=True))},
                       "sha256": digest, "newBuild": "3"*64,
                       **{key: True for key in G["PROOFS"]}}
            if platform == "windows":
                receipt.update(mode="binary-only uninstall then same-state install", directOverwrite="refused exit 4")
            else:
                receipt.update(mode="same-package apt upgrade no purge", debVersion="1.0.2")
            (folder / (platform + "-upgrade.json")).write_text(json.dumps(receipt), encoding="utf8")
        return tested

    def test_artifact_jobs_cannot_drop_the_first_attempt_or_repository_guards(self):
        workflow_path = Path(__file__).resolve().parents[4] / ".github/workflows/tesseract-prototype-ci.yml"
        workflow = workflow_path.read_text(encoding="utf-8")
        repo = "github.repository_id == '1471748703'"
        attempt = "github.run_attempt == 1"
        ref = "github.ref_name == 'fix/drive-stable'"
        def extract(text):
            lines = text.splitlines()
            found = {}
            job = None
            for line in lines[lines.index("jobs:") + 1:]:
                if len(line) > 2 and line.startswith("  ") and line[2] != " " and line.endswith(":"):
                    job = line[2:-1]
                if job and line.startswith("    if: "):
                    found[job] = line.removeprefix("    if: ")
            return found

        guards = {
            "verify": f"{repo} && {ref} && {attempt}",
            "ubuntu-candidate-runtime": f"!cancelled() && {repo} && {ref} && {attempt} && (needs.verify.result == 'success' || needs.verify.result == 'failure')",
            "windows-candidate-runtime": f"success() && {repo} && {ref} && {attempt}",
            "studio-portability": f"{repo} && {ref} && {attempt}",
            "stable-native-gate": f"always() && {repo} && {ref} && {attempt}",
        }

        def guarded(text):
            return extract(text) == {job: chr(36) + "{{ " + condition + " }}" for job, condition in guards.items()}

        self.assertTrue(guarded(workflow), "Every artifact job must deny forks and reruns")
        self.assertIn("permissions:\n  contents: read\n", workflow)
        self.assertNotRegex(workflow, r"\bsecrets\.|contents: write|pull_request_target|gh release")
        self.assertIn("TESSERACT_PUBLIC_DRIVE_CONFIG: ''", workflow)
        for job in ("ubuntu-candidate-runtime", "windows-candidate-runtime"):
            guarded_if = job + ":\n"
            block_start = workflow.index(guarded_if)
            for drop in (repo, attempt, ref):
                condition = guards[job]
                weaker = condition.replace(drop + " && ", "", 1).replace(" && " + drop, "", 1)
                bad = workflow[:block_start] + workflow[block_start:].replace(condition, weaker, 1)
                self.assertFalse(guarded(bad), f"{job} must not run outside the exact first attempt")

    def test_aggregate_requires_the_distinct_fresh_windows_job_and_split_verifier(self):
        workflow_path = Path(__file__).resolve().parents[4] / ".github/workflows/tesseract-prototype-ci.yml"
        workflow = workflow_path.read_text(encoding="utf-8")
        gate = workflow.split("  stable-native-gate:\n", 1)[1]
        self.assertIn("    needs: [verify, windows-candidate-runtime, ubuntu-candidate-runtime, studio-portability]", gate)
        self.assertIn("WINDOWS_FRESH: ${{ needs.windows-candidate-runtime.result }}", gate)
        condition = """test "$NATIVE;$WINDOWS_FRESH;$UBUNTU;$STUDIO" = 'success;success;success;success'"""
        self.assertIn("run: " + condition, gate)
        self.assertLess(gate.index('verify-windows-split.py tested "$source"'),
                        gate.index('cp -- "$source/$file" "$dest/$file"'))
        self.assertLess(gate.index('cp -- "$source/$file" "$dest/$file"'), gate.index("verify-stable-gate.py"))
        for status in (None, "failure", "cancelled", "skipped", "success"):
            with self.subTest(windows=status):
                env = dict.fromkeys(("NATIVE", "UBUNTU", "STUDIO"), "success")
                if status is not None:
                    env["WINDOWS_FRESH"] = status
                result = subprocess.run(["/bin/sh", "-c", condition], env=env, check=False)
                self.assertEqual(result.returncode == 0, status == "success")

    def test_split_windows_proof_is_a_precondition_for_unchanged_assembly(self):
        proof = runpy.run_path(str(Path(__file__).with_name("verify-windows-split.py")))
        cases = runpy.run_path(str(Path(__file__).with_name("test-windows-split.py")))
        for mutation in (None, "missing", "failed", "wrong-artifact"):
            with self.subTest(mutation=mutation), tempfile.TemporaryDirectory() as work:
                root = Path(work)
                fixtures = root / "phases"
                fixtures.mkdir()
                _, windows, context = cases["fixture"](fixtures)
                legacy = self.fixture(root)
                proof_file = windows / "windows-clean.json"
                out = root / "aggregate"
                if mutation == "missing":
                    proof_file.unlink()
                if mutation in ("failed", "wrong-artifact"):
                    received = json.loads(proof_file.read_text(encoding="utf-8"))
                    if mutation == "failed":
                        received["finalUninstall"] = False
                    else:
                        received["artifactId"] = "99999999999"
                    proof_file.write_text(json.dumps(received), encoding="utf-8")
                def qualify():
                    proof["verify_tested"](windows, context)
                    filenames = (G["FILES"]["windows"][0], "SHA256SUMS.txt", "windows-upgrade.json")
                    for basename in filenames:
                        shutil.copyfile(windows / basename, legacy / "windows" / basename)
                    G["assemble"](legacy, out, SHA)
                if mutation:
                    with self.assertRaises(ValueError):
                        qualify()
                    self.assertFalse(out.exists())
                else:
                    qualify()
                    self.assertEqual(set(m.name for m in out.iterdir()),
                        {G["FILES"]["windows"][1], G["FILES"]["ubuntu"][1], "SHA256SUMS.txt",
                         "windows-upgrade.json", "ubuntu-upgrade.json"})

    def test_exact_asset_triplet_and_two_non_release_receipts(self):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            tested = self.fixture(root)
            out = root / "out"
            G["assemble"](tested, out, SHA)
            deploy = [parts[1] for parts in G["FILES"].values()]
            self.assertEqual(set(p.name for p in out.iterdir()),
                             set(deploy + ["SHA256SUMS.txt", "windows-upgrade.json", "ubuntu-upgrade.json"]))
            sums = (out / "SHA256SUMS.txt").read_text(encoding="ascii")
            self.assertEqual(sums, "".join(G["sha256"](out/name) + "  " + name + "\n" for name in deploy))

    def test_wrong_or_missing_receipts_cannot_produce_output(self):
        cases = [("windows", "directOverwrite", "allowed"),
                 ("windows", "commit", "b"*40), ("windows", "to", "1.0.2-rc.2"),
                 ("windows", "baselines", {}), ("ubuntu", "debVersion", "1.0.2~rc.2"),
                 ("ubuntu", "sha256", "0"*64), ("ubuntu", "newBuild", "1"*64),
                 ("ubuntu", "retainedProfile", 1), ("ubuntu", "liveProvider", True),
                 ("windows", "installedDrivePayloadSynthetic", False),
                 ("ubuntu", "installedStdioReopen", None),
                 ("windows", "installedDriveDisconnected", False),
                 ("ubuntu", "installedDriveDisconnected", None)]
        for platform, key, modified in cases:
            with self.subTest(key=key), tempfile.TemporaryDirectory() as work:
                root = Path(work)
                tested = self.fixture(root)
                receipt = tested / platform / (platform + "-upgrade.json")
                parsed = json.loads(receipt.read_text(encoding="utf8"))
                if modified is None: del parsed[key]
                else: parsed[key] = modified
                receipt.write_text(json.dumps(parsed), encoding="utf8")
                out = root / "out"
                with self.assertRaises((AssertionError, KeyError)):
                    G["assemble"](tested, out, SHA)
                self.assertFalse(out.exists())

    def test_missing_rollback_or_duplicate_payload_cannot_pass(self):
        for update in ({"rollback": False}, {"rollback": 1}, {"build": "1"*64}, {"sha256": "0"*64}):
            with self.subTest(update=update), tempfile.TemporaryDirectory() as work:
                root = Path(work)
                tested = self.fixture(root)
                receipt = tested / "windows/windows-upgrade.json"
                parsed = json.loads(receipt.read_text(encoding="utf8"))
                parsed["baselines"]["1.0.2-rc.2"].update(update)
                receipt.write_text(json.dumps(parsed), encoding="utf8")
                with self.assertRaises(AssertionError):
                    G["assemble"](tested, root / "out", SHA)
                self.assertFalse((root / "out").exists())

    def test_tampered_package_and_untracked_files_are_not_accepted(self):
        for tamper in ("binary", "extra", "symlink", "manifest"):
            with self.subTest(tamper=tamper), tempfile.TemporaryDirectory() as work:
                root = Path(work)
                tested = self.fixture(root)
                ubuntu = tested / "ubuntu"
                name, _, sums, _ = G["FILES"]["ubuntu"]
                if tamper == "binary":
                    (ubuntu / name).write_bytes(b"wrong installer")
                elif tamper == "extra":
                    (ubuntu / "untracked.deb").touch()
                elif tamper == "manifest":
                    (ubuntu / sums).write_text("0"*64 + "  " + name + "\n")
                else:
                    original = ubuntu / name
                    original.rename(root / name)
                    original.symlink_to(root / name)
                with self.assertRaises(AssertionError):
                    G["assemble"](tested, root / "out", SHA)


if __name__ == "__main__":
    unittest.main()
