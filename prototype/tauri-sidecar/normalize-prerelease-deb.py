"""Normalize only the control Version of the pinned Tauri RC Debian package."""
import copy
import gzip
import hashlib
import io
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

SEMVER = "1.0.2-rc.1"
DEB_VERSION = "1.0.2~rc.1"
AR_MEMBERS = ["debian-binary", "control.tar.gz", "data.tar.gz"]
MAX_CONTROL = 1024 * 1024


def command(*args):
    return subprocess.check_output(args, timeout=90)


def ar_hash(archive, member):
    with subprocess.Popen(["ar", "p", archive, member], stdout=subprocess.PIPE) as proc:
        digest = hashlib.file_digest(proc.stdout, "sha256").hexdigest()
        if proc.wait(timeout=90) != 0:
            raise ValueError(f"Cannot read {member}")
    return digest


def members(archive):
    return command("ar", "t", archive).decode("ascii").splitlines()


def rewritten_control(compressed):
    if len(compressed) > MAX_CONTROL:
        raise ValueError("Unexpected control.tar.gz size")
    with gzip.GzipFile(fileobj=io.BytesIO(compressed)) as zipped:
        original = zipped.read(MAX_CONTROL + 1)
    if len(original) > MAX_CONTROL:
        raise ValueError("Unexpected decompressed control archive size")
    target = io.BytesIO()
    with tarfile.open(fileobj=io.BytesIO(original), mode="r:") as source, \
            tarfile.open(fileobj=target, mode="w", format=tarfile.GNU_FORMAT) as out:
        entries = source.getmembers()
        if len(entries) != 2 or {m.name for m in entries} != {"control", "md5sums"} or not all(m.isfile() for m in entries):
            raise ValueError("Unexpected Debian control members or maintainer scripts")
        for member in entries:
            info = copy.copy(member)
            with source.extractfile(member) as stream:
                content = stream.read(MAX_CONTROL)
            if member.name == "control":
                match = re.findall(rb"(?m)^Version:[^\n]*$", content)
                old = ("Version: " + SEMVER).encode("ascii")
                new = ("Version: " + DEB_VERSION).encode("ascii")
                if match != [old]:
                    raise ValueError("Expected exactly one pinned Tauri Version")
                content = re.sub(rb"(?m)^Version:[^\n]*$", new, content)
                info.size = len(content)
            out.addfile(info, io.BytesIO(content))
    return gzip.compress(target.getvalue(), mtime=0)


def normalize(raw, output):
    if raw.is_symlink() or output.is_symlink():
        raise ValueError("Package paths must not be symlinks")
    raw = raw.resolve(strict=True)
    output = output.resolve(strict=False)
    if raw.parent != output.parent or raw.suffix != ".deb" or output.suffix != ".deb" or output.exists():
        raise ValueError("Use a fresh .deb output in the source package directory")
    if not raw.is_file() or not 0 < raw.stat().st_size < 100_000_000:
        raise ValueError("Unexpected raw package size")
    if members(raw) != AR_MEMBERS or command("ar", "p", raw, "debian-binary") != b"2.0\n":
        raise ValueError("Expected the exact Tauri gzip package layout")
    if command("dpkg-deb", "-f", raw, "Version").decode().strip() != SEMVER:
        raise ValueError("Unexpected input package version")
    data_hash = ar_hash(raw, "data.tar.gz")
    control = rewritten_control(command("ar", "p", raw, "control.tar.gz"))
    with tempfile.TemporaryDirectory(prefix="normalized-deb-", dir=raw.parent) as folder:
        work = Path(folder)
        rebuilt = work / output.name
        shutil.copyfile(raw, rebuilt)
        (work / "control.tar.gz").write_bytes(control)
        subprocess.run(["ar", "rD", rebuilt, "control.tar.gz"], cwd=work, check=True, timeout=90)
        if members(rebuilt) != AR_MEMBERS or ar_hash(rebuilt, "data.tar.gz") != data_hash:
            raise ValueError("Refusing a change to the deb payload or member order")
        if command("dpkg-deb", "-f", rebuilt, "Version").decode().strip() != DEB_VERSION:
            raise ValueError("Incorrect normalized Debian Version")
        command("dpkg", "--compare-versions", "1.0.1", "lt", DEB_VERSION)
        command("dpkg", "--compare-versions", DEB_VERSION, "lt", "1.0.2")
        os.link(rebuilt, output)  # Create exclusively, without overwriting any existing package.
    return data_hash


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit("usage: normalize-prerelease-deb.py RAW.deb TESTED_OUTPUT.deb")
    print("Unchanged compressed release payload SHA-256:", normalize(*map(Path, sys.argv[1:])))
