"""Validate non-skipped result proof; create downloadable CI output only. No GitHub mutation."""
import hashlib,json,os,re,shutil,sys
from pathlib import Path
LOCKS=[("windows","Tesseract-Desktop-Candidate-windows-x64-setup.exe","Tesseract-1.0.1-Windows-x64-Setup.exe","f56eb439f8969dd3fd8d5a1e85498d6ccdc4ea7f91f32466c14c74415ab5ddcb"),
       ("ubuntu","Tesseract-Desktop-Candidate-ubuntu-24.04-amd64.deb","Tesseract-1.0.1-Ubuntu-24.04-amd64.deb","5fb0af1bfb8f805953c3cddf5113dd906bc6ca64d3655a82dde26d6977a2b6d0")]
def verify(j,platform,old,sha,actual):
    assert j["platform"]==platform and j["from"]=="0.6.8-desktop-candidate.1" and j["to"]=="1.0.1"
    assert j["commit"]==sha and j["oldSha256"]==old
    assert all(j[k] is True for k in ("retainedWorkspace","retainedProfile","installedNewModelPreview","installedStdioReopen"))
    assert all(re.fullmatch("[0-9a-f]{64}",j[n]) for n in ("oldBuild","newBuild","sha256")) and j["oldBuild"]!=j["newBuild"]
    assert j["mode"]==("binary-only uninstall then same-state install" if platform=="windows" else "same-package apt upgrade no purge")
    if platform=="windows": assert j["directOverwrite"]=="refused exit 4"
    assert actual==j["sha256"] and actual!=old
if __name__=="__main__":
    assert len(sys.argv)==3 and os.environ.get("GITHUB_ACTIONS")=="true" and os.environ.get("GITHUB_REF_NAME")=="release/tesseract-1.0.1-studio"
    src=Path(sys.argv[1]).resolve(strict=True); out=Path(sys.argv[2])
    assert src.parent==Path(os.environ["RUNNER_TEMP"]).resolve(strict=True) and out.parent.resolve(strict=True)==src.parent
    out.mkdir(exist_ok=False);lines=[]
    for platform,source,dest,old in LOCKS:
        p=src/platform/source; receipt=src/platform/(platform+"-upgrade.json")
        assert p.is_file() and not p.is_symlink() and receipt.is_file() and not receipt.is_symlink()
        with p.open("rb") as f: actual=hashlib.file_digest(f,"sha256").hexdigest()
        verify(json.loads(receipt.read_text(encoding="utf8")),platform,old,os.environ["GITHUB_SHA"],actual)
        shutil.copyfile(p,out/dest);shutil.copyfile(receipt,out/receipt.name);lines.append(actual+"  "+dest)
    (out/"SHA256SUMS.txt").write_text("\n".join(lines)+"\n",encoding="ascii")
