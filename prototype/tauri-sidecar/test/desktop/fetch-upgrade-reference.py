"""Fetch only pinned shipped installers into a disposable hosted runner for upgrade testing."""
import hashlib, json, os, sys, urllib.request
from pathlib import Path

REFERENCE = {
    "windows": ("Tesseract-1.0.1-Windows-x64-Setup.exe", 27851474, "424767b2a2d920651855a378fd6eb9398721f2cfa330fcc7092c98805e4c8eee"),
    "ubuntu": ("Tesseract-1.0.1-Ubuntu-24.04-amd64.deb", 52030394, "7343b9b7e1ac9add1c8b0e67031c184b26a40a22c3cde8bb0581e247bf1d86b9"),
}
RC1_UBUNTU = ("Tesseract-1.0.2-rc.1-Ubuntu-24.04-amd64.deb", 52051176, "402efe9bca3e459dcea04d87a22a65fcb7ce02ad639158888b1bfadc391cb741")


def fetch(dest, platform, version, reference):
    filename, size, digest = reference
    ref=dest/filename
    url="https://github.com/Tanaboonnnnn/Tesseract/releases/download/v"+version+"/"+filename
    with urllib.request.urlopen(url,timeout=90) as response,ref.open("xb") as target:
        assert response.status == 200
        n=0; h=hashlib.sha256()
        while chunk:=response.read(1048576):
            n+=len(chunk)
            if n>size: raise RuntimeError("Pinned installer size exceeded")
            h.update(chunk);target.write(chunk)
    assert n==size and h.hexdigest()==digest, "Pinned installer bytes mismatch"
    print(json.dumps({"oldVersion":version,"bytes":n,"sha256":digest,"platform":platform}))
    return ref


if __name__ == "__main__":
    assert sys.argv[1:] in (["windows"], ["ubuntu"], ["ubuntu", "--with-rc1"])
    assert os.environ.get("GITHUB_ACTIONS") == "true" and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted"
    assert os.environ.get("GITHUB_REF_NAME") == "feature/drive-sync-rc2"
    platform=sys.argv[1]
    assert (platform == "windows" and os.name == "nt") or (platform == "ubuntu" and sys.platform == "linux")
    dest=Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)/"qa-release-reference"
    dest.mkdir(exist_ok=False)
    ref = fetch(dest, platform, "1.0.1", REFERENCE[platform])
    if len(sys.argv) == 3:
        fetch(dest, platform, "1.0.2-rc.1", RC1_UBUNTU)
    with Path(os.environ["GITHUB_ENV"]).open("a",encoding="utf-8") as env:
        env.write("TESSERACT_UPGRADE_FROM="+str(ref)+"\n")
        env.write("TESSERACT_UPGRADE_RECEIPT="+str(dest/(platform+"-upgrade.json"))+"\n")
