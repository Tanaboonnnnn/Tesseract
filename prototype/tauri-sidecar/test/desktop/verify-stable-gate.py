"""Validate same-run native-only qualification, not release authorization or live Google evidence."""
import hashlib
import json
import os
import re
import shutil
import sys
from pathlib import Path

VERSION = "1.0.2"
BRANCH = "fix/drive-stable"
REPO = "Tanaboonnnnn/Tesseract"
OLD_VERSIONS = ("1.0.1", "1.0.2-rc.2")
FILES = {
    "windows": ("Tesseract-Desktop-Candidate-windows-x64-setup.exe", "Tesseract-1.0.2-Windows-x64-Setup.exe", "SHA256SUMS.txt",
                ("424767b2a2d920651855a378fd6eb9398721f2cfa330fcc7092c98805e4c8eee",
                 "461a81569d1b1033016172d2c83f2d15a0c23051da0a656b7f22d73dd99f2a09")),
    "ubuntu": ("Tesseract-Desktop-Candidate-ubuntu-24.04-amd64.deb", "Tesseract-1.0.2-Ubuntu-24.04-amd64.deb", "SHA256SUMS-ubuntu-24.04-amd64.txt",
               ("7343b9b7e1ac9add1c8b0e67031c184b26a40a22c3cde8bb0581e247bf1d86b9",
                "eed6d50e6dad585dba18e7288d2cf7030a267c1aaefb7a962561ac445de5a092")),
}
PROOFS = ("retainedWorkspace", "retainedProfile", "installedNewModelPreview", "installedStdioReopen", "installedDriveDisconnected", "installedDrivePayloadSynthetic")
LIMIT = 100_000_000


def sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def verify_receipt(j, platform, old, commit, actual):
    assert set(j) == {*PROOFS, "platform", "to", "commit", "mode", "baselines", "newBuild", "sha256",
                      "directOverwrite" if platform == "windows" else "debVersion"}
    assert j["platform"] == platform and j["to"] == VERSION
    assert j["commit"] == commit and actual == j["sha256"] and actual not in old
    assert all(j[k] is True for k in PROOFS)
    assert all(re.fullmatch(r"[0-9a-f]{64}", j[k]) for k in ("newBuild", "sha256"))
    assert set(j["baselines"]) == set(OLD_VERSIONS)
    builds = {j["newBuild"]}
    for version, digest in zip(OLD_VERSIONS, old, strict=True):
        baseline = j["baselines"][version]
        assert set(baseline) == {"sha256", "build", "rollback"}
        assert baseline["sha256"] == digest and baseline["rollback"] is True
        assert re.fullmatch(r"[0-9a-f]{64}", baseline["build"]) and baseline["build"] not in builds
        builds.add(baseline["build"])
    if platform == "windows":
        assert j["mode"] == "binary-only uninstall then same-state install"
        assert j["directOverwrite"] == "refused exit 4"
    else:
        assert j["mode"] == "same-package apt upgrade no purge"
        assert j["debVersion"] == VERSION


def checked_folder(root, platform, commit):
    expected, public, sum_name, old = FILES[platform]
    directory = root / platform
    assert directory.is_dir() and not directory.is_symlink()
    receipt_name = platform + "-upgrade.json"
    expected_names = {expected, receipt_name, sum_name}
    assert {p.name for p in directory.iterdir()} == expected_names
    assert all((directory / name).is_file() and not (directory / name).is_symlink() for name in expected_names)
    binary, meta, sums = (directory / name for name in (expected, receipt_name, sum_name))
    assert 0 < binary.stat().st_size <= LIMIT and 0 < meta.stat().st_size <= 8192 and 0 < sums.stat().st_size <= 256
    actual = sha256(binary)
    assert sums.read_text(encoding="ascii") == actual + "  " + expected + "\n"
    verify_receipt(json.loads(meta.read_text(encoding="utf8")), platform, old, commit, actual)
    return binary, meta, public, actual


def assemble(source, target, commit):
    assert re.fullmatch(r"[0-9a-f]{40}", commit)
    assert source.is_dir() and not source.is_symlink() and not target.exists() and not target.is_symlink()
    assert {p.name for p in source.iterdir()} == set(FILES)
    verified = [checked_folder(source, p, commit) for p in FILES]
    target.mkdir(exist_ok=False)
    manifest = []
    for binary, meta, public, digest in verified:
        shutil.copyfile(binary, target / public)
        assert sha256(target / public) == digest
        shutil.copyfile(meta, target / meta.name)
        assert sha256(meta) == sha256(target / meta.name)
        manifest.append(digest + "  " + public + "\n")
    with (target / "SHA256SUMS.txt").open("x", encoding="ascii", newline="\n") as output:
        output.writelines(manifest)


if __name__ == "__main__":
    assert len(sys.argv) == 3 and os.environ.get("GITHUB_ACTIONS") == "true"
    assert os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted"
    assert os.environ.get("GITHUB_REPOSITORY") == REPO and os.environ.get("GITHUB_REPOSITORY_ID") == "1471748703"
    assert os.environ.get("GITHUB_REF") == "refs/heads/" + BRANCH and os.environ.get("GITHUB_EVENT_NAME") == "push"
    assert os.environ.get("GITHUB_RUN_ATTEMPT") == "1"
    src, dst = map(Path, sys.argv[1:])
    temp = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)
    assert src.parent.resolve(strict=True) == dst.parent.resolve(strict=True) == temp
    assert src.name == "tested" and dst.name == "verified-native-qualification"
    assemble(src, dst, os.environ["GITHUB_SHA"])
