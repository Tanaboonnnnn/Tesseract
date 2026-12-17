"""Fixture checks only. Passing this is not installed-package evidence."""
import json
import runpy
import tempfile
import unittest
from pathlib import Path

G = runpy.run_path(str(Path(__file__).with_name("verify-prerelease-gate.py")))
SHA = "a" * 40


class GateTest(unittest.TestCase):
    def test_drive_proof_and_rc2_are_required(self):
        self.assertEqual(G["BRANCH"], "feature/drive-sync-rc2")
        self.assertEqual(G["VERSION"], "1.0.2-rc.2")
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
            receipt = {"platform": platform, "from": "1.0.1", "to": "1.0.2-rc.2", "commit": SHA,
                       "oldSha256": old, "sha256": digest, "oldBuild": "1"*64, "newBuild": "2"*64,
                       **{key: True for key in G["PROOFS"]}}
            if platform == "windows":
                receipt.update(mode="binary-only uninstall then same-state install", directOverwrite="refused exit 4")
            else:
                receipt.update(mode="same-package apt upgrade no purge", debVersion="1.0.2~rc.2")
            (folder / (platform + "-upgrade.json")).write_text(json.dumps(receipt), encoding="utf8")
        return tested

    def test_artifact_jobs_cannot_drop_the_first_attempt_or_repository_guards(self):
        workflow_path = Path(__file__).resolve().parents[4] / ".github/workflows/tesseract-prototype-ci.yml"
        workflow = workflow_path.read_text(encoding="utf-8")
        repo = "github.repository_id == '1471748703'"
        attempt = "github.run_attempt == 1"
        ref = "github.ref_name == 'feature/drive-sync-rc2'"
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
            "verify": f"{repo} && {attempt}",
            "ubuntu-candidate-runtime": f"!cancelled() && {repo} && {ref} && {attempt} && (needs.verify.result == 'success' || needs.verify.result == 'failure')",
            "studio-portability": f"{repo} && {ref} && {attempt}",
            "prerelease-native-gate": f"always() && {repo} && {ref} && {attempt}",
        }

        def guarded(text):
            return extract(text) == {job: chr(36) + "{{ " + condition + " }}" for job, condition in guards.items()}

        self.assertTrue(guarded(workflow), "Every artifact job must deny forks and reruns")
        ubuntu = guards["ubuntu-candidate-runtime"]
        for drop in (repo, attempt, ref):
            bad = workflow.replace(ubuntu, ubuntu.replace(drop + " && ", "", 1), 1)
            self.assertFalse(guarded(bad), "The Ubuntu installer must not run outside the exact first attempt")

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
                 ("windows", "commit", "b"*40), ("windows", "to", "1.0.2"),
                 ("windows", "oldSha256", "0"*64), ("ubuntu", "debVersion", "1.0.2-rc.2"),
                 ("ubuntu", "sha256", "0"*64), ("ubuntu", "newBuild", "1"*64),
                 ("ubuntu", "retainedProfile", 1), ("ubuntu", "from", "1.0.0"),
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
