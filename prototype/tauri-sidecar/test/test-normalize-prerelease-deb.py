"""No installs: synthesize the versioned Tauri archive layout and compare bytes."""
import gzip
import io
import runpy
import subprocess
import tarfile
import tempfile
import unittest
from pathlib import Path

N = runpy.run_path(str(Path(__file__).resolve().parents[1] / "normalize-prerelease-deb.py"))
CONTROL = (b"Package: tesseract-desktop-candidate\nVersion: 1.0.2-rc.2\n"
           b"Architecture: amd64\nMaintainer: CI <ci@example.invalid>\nDescription: Synthetic package\n")


def tar(entries):
    packed = io.BytesIO()
    with tarfile.open(fileobj=packed, mode="w", format=tarfile.GNU_FORMAT) as out:
        for name, content in entries:
            member = tarfile.TarInfo(name)
            member.size = len(content)
            out.addfile(member, io.BytesIO(content))
    return gzip.compress(packed.getvalue(), mtime=0)


class DebianControlTest(unittest.TestCase):
    def test_only_control_version_changes(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            files = {"debian-binary": b"2.0\n", "control.tar.gz": tar([("control", CONTROL), ("md5sums", b"fixture\n")]),
                     "data.tar.gz": tar([("usr/lib/tesseract/sentinel", b"packaged application bytes\n")])}
            for name, data in files.items():
                (root / name).write_bytes(data)
            raw = root / "raw.deb"
            output = root / "normalized.deb"
            subprocess.run(["ar", "rcD", raw, *files], cwd=root, check=True)
            snapshot = raw.read_bytes()
            N["normalize"](raw, output)
            self.assertEqual(raw.read_bytes(), snapshot)
            self.assertEqual(N["command"]("dpkg-deb", "-f", output, "Version").strip(), b"1.0.2~rc.2")
            self.assertEqual(N["command"]("ar", "p", output, "data.tar.gz"), files["data.tar.gz"])
            updated = N["command"]("ar", "p", output, "control.tar.gz")
            with tarfile.open(fileobj=io.BytesIO(updated), mode="r:gz") as read:
                self.assertEqual(read.extractfile("md5sums").read(), b"fixture\n")
                self.assertEqual(read.extractfile("control").read(), CONTROL.replace(b"1.0.2-rc.2", b"1.0.2~rc.2"))
            with self.assertRaises(ValueError):
                N["normalize"](raw, output)

    def test_reject_extra_members_duplicate_or_wrong_version(self):
        for members in (
            [("control", CONTROL), ("md5sums", b""), ("postinst", b"should not run\n")],
            [("control", CONTROL.replace(b"1.0.2-rc.2", b"1.0.3-rc.1")), ("md5sums", b"")],
            [("control", CONTROL + b"Version: 1.0.2-rc.2\n"), ("md5sums", b"")],
        ):
            with self.subTest(names=[m[0] for m in members]), self.assertRaises(ValueError):
                N["rewritten_control"](tar(members))


if __name__ == "__main__":
    unittest.main()
