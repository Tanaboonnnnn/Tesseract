"""Fetch only the exact shipped Candidate installer into a disposable hosted runner for upgrade testing."""
import hashlib, json, os, sys, urllib.request
from pathlib import Path

REFERENCE = {
    "windows": ("Tesseract-Desktop-Candidate-windows-x64-setup.exe", 27831724, "f56eb439f8969dd3fd8d5a1e85498d6ccdc4ea7f91f32466c14c74415ab5ddcb"),
    "ubuntu": ("Tesseract-Desktop-Candidate-ubuntu-24.04-amd64.deb", 52014104, "5fb0af1bfb8f805953c3cddf5113dd906bc6ca64d3655a82dde26d6977a2b6d0"),
}
if __name__ == "__main__":
    assert len(sys.argv) == 2 and sys.argv[1] in REFERENCE
    assert os.environ.get("GITHUB_ACTIONS") == "true" and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted"
    assert os.environ.get("GITHUB_REF_NAME") == "release/tesseract-1.0.1-studio"
    platform=sys.argv[1]
    assert (platform == "windows" and os.name == "nt") or (platform == "ubuntu" and sys.platform == "linux")
    filename, size, digest=REFERENCE[platform]
    dest=Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)/"qa-release-reference"
    dest.mkdir(exist_ok=False)
    ref=dest/filename
    url="https://github.com/Tanaboonnnnn/Tesseract/releases/download/v0.6.8-desktop-candidate.1/"+filename
    with urllib.request.urlopen(url,timeout=90) as response,ref.open("xb") as target:
        assert response.status == 200
        n=0; h=hashlib.sha256()
        while chunk:=response.read(1048576):
            n+=len(chunk)
            if n>size: raise RuntimeError("Pinned Candidate size exceeded")
            h.update(chunk);target.write(chunk)
    assert n==size and h.hexdigest()==digest, "Pinned Candidate bytes mismatch"
    with Path(os.environ["GITHUB_ENV"]).open("a",encoding="utf-8") as env:
        env.write("TESSERACT_UPGRADE_FROM="+str(ref)+"\n")
        env.write("TESSERACT_UPGRADE_RECEIPT="+str(dest/(platform+"-upgrade.json"))+"\n")
    print(json.dumps({"oldVersion":"0.6.8-desktop-candidate.1","bytes":n,"sha256":digest,"platform":platform}))
