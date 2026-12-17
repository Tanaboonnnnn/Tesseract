"""Verify the Windows same-installer handoff and two phase receipts, not release eligibility."""
import hashlib
import json
import os
import re
import runpy
import stat
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

ORIGINAL = runpy.run_path(str(Path(__file__).with_name("verify-stable-gate.py")))
REPO_ID = 1471748703
BRANCH = "fix/drive-stable"
APP = "Tesseract Desktop Candidate"
VERSION = "1.0.2"
PREFIX = "tesseract-candidate-windows-x64-migration-handoff-"
CANONICAL_INSTALLER = ORIGINAL["FILES"]["windows"][0]
LEGACY_BASELINES = ORIGINAL["FILES"]["windows"][3]
MAX_INSTALLER = ORIGINAL["LIMIT"]
MAX_HELPER = 20_000_000
MAX_META = 8_192
TRANSFER = "windows-transfer.json"
UPGRADE = "windows-upgrade.json"
CLEAN = "windows-clean.json"
SHARED_KEYS = {"type", "commit", "run", "attempt", "job"}
CLEAN_CHECKS = {"freshWorkspace", "installedNoArgs", "liveUninstallRefused",
                "independentStdioUninstallRefused", "uninstallPreservedData",
                "reinstallReopened", "finalUninstall", "profileRetained"}
OUTPUT_CONTEXT = {"artifactId": "WINDOWS_ARTIFACT_ID", "artifactSha256": "WINDOWS_ARTIFACT_SHA256",
                  "transferSha256": "WINDOWS_TRANSFER_SHA256"}

def require(ok, reason):
    if not ok:
        raise ValueError(reason)

def matches(value, pattern):
    return isinstance(value, str) and re.fullmatch(pattern, value) is not None

def sha(value):
    return matches(value, r"[0-9a-f]{64}")

def decimal(value):
    return matches(value, r"[1-9][0-9]{0,19}")

def bounded(value, maximum):
    return type(value) is int and 0 < value <= maximum

def shape(value, keys, reason):
    require(isinstance(value, dict) and value.keys() == keys, reason)

def object_pairs(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result, "Duplicate JSON property")
        result[key] = value
    return result

def decode(raw):
    try:
        return json.loads(raw.decode("utf-8"), object_pairs_hook=object_pairs)
    except (UnicodeError, json.JSONDecodeError) as err:
        raise ValueError("Malformed UTF-8 JSON") from err

def is_reparse(info):
    return getattr(info, "st_file_attributes", 0) & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400)

def plain_dir(directory):
    info = directory.lstat()
    require(stat.S_ISDIR(info.st_mode) and not is_reparse(info), "Windows handoff directory is redirected")

def plain_file(file, maximum):
    info = file.lstat()
    require(stat.S_ISREG(info.st_mode) and not is_reparse(info) and info.st_nlink == 1 and
            0 < info.st_size <= maximum, "Handoff file is missing, redirected, shared, or out of bounds")
    return info.st_size

def listing(directory, names):
    plain_dir(directory)
    require({entry.name for entry in directory.iterdir()} == names, "Windows handoff files do not match the allowlist")

def file_hash(file, maximum=None):
    if maximum is not None:
        plain_file(file, maximum)
    with file.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()

def meta(file):
    plain_file(file, MAX_META)
    return decode(file.read_bytes())

def check_context(context):
    require(matches(context.get("commit"), r"[0-9a-f]{40}") and decimal(context.get("run"))
            and type(context.get("attempt")) is int and context["attempt"] == 1,
            "Not the exact first qualification attempt")

def check_outputs(context):
    check_context(context)
    require(decimal(context.get("artifactId")) and sha(context.get("artifactSha256"))
            and sha(context.get("transferSha256")), "Missing verified official artifact outputs")

def same_scope(value, context, kind, job):
    require(value["type"] == kind and value["job"] == job
            and value["commit"] == context["commit"] and value["run"] == context["run"]
            and type(value["attempt"]) is int and value["attempt"] == 1,
            "Evidence belongs to another phase, commit, run, or attempt")

def verify_transfer_metadata(directory, context):
    file = directory / TRANSFER
    require(file_hash(file, MAX_META) == context["transferSha256"],
            "Handoff manifest differs from the official artifact name")
    data = meta(file)
    shape(data, SHARED_KEYS | {"installer", "helper", "candidateBuildSha256", "upgradeSha256", "rc3Sha256",
                              "installedLauncherSha256", "nativeImportPassed", "importedStatePreserved"},
          "Malformed Windows transfer manifest")
    same_scope(data, context, "tesseract-windows-candidate-transfer-v1", "verify")
    shape(data["installer"], {"filename", "bytes", "sha256"}, "Malformed installer identity")
    shape(data["helper"], {"bytes", "sha256"}, "Malformed staged launcher identity")
    require(matches(data["installer"]["filename"], r"[A-Za-z0-9][A-Za-z0-9 _.()-]{0,130}x64-setup\.exe")
            and VERSION in data["installer"]["filename"] and bounded(data["installer"]["bytes"], MAX_INSTALLER)
            and sha(data["installer"]["sha256"]), "Invalid pinned Windows installer information")
    require(bounded(data["helper"]["bytes"], MAX_HELPER) and sha(data["helper"]["sha256"])
            and data["installedLauncherSha256"] == data["helper"]["sha256"],
            "Installed migration launcher did not match the staged launcher")
    require(all(sha(data[k]) for k in ("candidateBuildSha256", "upgradeSha256", "rc3Sha256"))
            and data["nativeImportPassed"] is True and data["importedStatePreserved"] is True,
            "Native import and preserved imported state are required")
    old = directory / UPGRADE
    require(file_hash(old, MAX_META) == data["upgradeSha256"], "Original migration/rollback receipt changed")
    upgrade = meta(old)
    require(not sys.flags.optimize, "Legacy receipt checks require normal Python assertions")
    try:
        ORIGINAL["verify_receipt"](upgrade, "windows", LEGACY_BASELINES, context["commit"], data["installer"]["sha256"])
    except (AssertionError, TypeError, KeyError, AttributeError, ValueError) as err:
        raise ValueError("Both pinned migration/rollback baselines and synthetic Drive proof are required") from err
    return data, upgrade

def verify_transfer(directory, context):
    """Before the independent hosted Windows job can launch the held installer."""
    check_outputs(context)
    listing(directory, {"installer.exe", "candidate-build.json", UPGRADE, TRANSFER})
    data, _ = verify_transfer_metadata(directory, context)
    installer = directory / "installer.exe"
    require(plain_file(installer, MAX_INSTALLER) == data["installer"]["bytes"]
            and file_hash(installer) == data["installer"]["sha256"], "Transferred installer bytes do not match the producer")
    # Only the NSIS contains the helper. The producer installs and checks it
    # against staging; the fresh job independently compares the installed bytes.
    build_file = directory / "candidate-build.json"
    require(file_hash(build_file, MAX_META) == data["candidateBuildSha256"], "Candidate builder identity changed")
    build = meta(build_file)
    shape(build, {"type", "product", "version", "filename", "target", "defaultCandidatePort",
                  "setupBytes", "setupSha256", "node", "tauriCli"}, "Unexpected Candidate builder receipt")
    require((build["type"], build["product"], build["version"], build["target"]) ==
            ("unsigned-nsis-desktop-candidate", APP, VERSION, "x86_64-pc-windows-msvc")
            and type(build["defaultCandidatePort"]) is int and build["defaultCandidatePort"] == 24320
            and bounded(build["setupBytes"], MAX_INSTALLER) and build["setupBytes"] == data["installer"]["bytes"]
            and build["setupSha256"] == data["installer"]["sha256"] and build["filename"] == data["installer"]["filename"]
            and build["node"] == "24.22.3" and build["tauriCli"] == "@tauri-apps/cli@2.13.0",
            "Building and testing must identify the same Candidate package")

def verify_tested(directory, context):
    """Confirm the clean job really exercised the migration job's exact bytes."""
    check_outputs(context)
    listing(directory, {CANONICAL_INSTALLER, "SHA256SUMS.txt", UPGRADE, TRANSFER, CLEAN})
    data, upgrade = verify_transfer_metadata(directory, context)
    installer = directory / CANONICAL_INSTALLER
    require(plain_file(installer, MAX_INSTALLER) == data["installer"]["bytes"]
            and file_hash(installer) == data["installer"]["sha256"], "Tested installer was replaced or rebuilt")
    sums = directory / "SHA256SUMS.txt"
    plain_file(sums, 256)
    checksum_line = f"{data['installer']['sha256']}  {CANONICAL_INSTALLER}".encode("ascii")
    require(sums.read_bytes() == checksum_line + b"\n",
            "Canonical Windows installer digest manifest differs")
    clean = meta(directory / CLEAN)
    shape(clean, SHARED_KEYS | CLEAN_CHECKS | {"artifactId", "artifactSha256", "transferSha256", "upgradeSha256",
                                              "installerBytes", "installerSha256", "launcherSha256", "newBuild"},
          "Incomplete fresh Windows lifecycle receipt")
    same_scope(clean, context, "tesseract-windows-clean-v1", "windows-candidate-runtime")
    require(all(clean[k] == context[k] for k in ("artifactId", "artifactSha256", "transferSha256"))
            and clean["upgradeSha256"] == data["upgradeSha256"], "Fresh runner used a different producer handoff")
    require(bounded(clean["installerBytes"], MAX_INSTALLER) and clean["installerBytes"] == data["installer"]["bytes"]
            and clean["installerSha256"] == data["installer"]["sha256"]
            and clean["launcherSha256"] == data["installedLauncherSha256"] and clean["newBuild"] == upgrade["newBuild"],
            "Fresh and imported phases did not install the same binaries")
    require(all(clean[k] is True for k in CLEAN_CHECKS), "Required clean Windows lifecycle did not pass")

def utc_ts(value):
    require(isinstance(value, str) and value.endswith("Z"), "Missing official UTC artifact time")
    try:
        return datetime.fromisoformat(value[:-1] + "+00:00")
    except ValueError as err:
        raise ValueError("Invalid official UTC artifact time") from err

def select_artifact(payload, context, now):
    """Consume only the complete, same-run GitHub list from the trusted job."""
    require(isinstance(payload, dict) and isinstance(payload.get("artifacts"), list) and
            type(payload.get("total_count")) is int and payload["total_count"] == len(payload["artifacts"]) <= 100,
            "Incomplete or malformed GitHub artifact list")
    require(all(isinstance(a, dict) and isinstance(a.get("name"), str) for a in payload["artifacts"]),
            "Malformed GitHub artifact entry")
    matches_prefix = [a for a in payload["artifacts"] if a["name"].startswith(PREFIX)]
    require(len(matches_prefix) == 1, "Expected exactly one Windows producer artifact")
    item = matches_prefix[0]
    suffix = item["name"][len(PREFIX):]
    archive = item.get("digest")
    require(sha(suffix) and matches(archive, r"sha256:[0-9a-f]{64}")
            and bounded(item.get("id"), 10**20 - 1) and item.get("expired") is False,
            "Missing official artifact ID or SHA, malformed name, or expired artifact")
    created, expires = utc_ts(item.get("created_at")), utc_ts(item.get("expires_at"))
    require(expires > now and created < expires <= created + timedelta(days=1),
            "Expected an unexpired 24-hour Windows handoff")
    run = item.get("workflow_run")
    require(isinstance(run, dict) and bounded(run.get("id"), 10**20 - 1) and str(run["id"]) == context["run"]
            and type(run.get("repository_id")) is int and run["repository_id"] == REPO_ID
            and type(run.get("head_repository_id")) is int and run["head_repository_id"] == REPO_ID
            and run.get("head_branch") == BRANCH and run.get("head_sha") == context["commit"],
            "Official handoff belongs to a different workflow source")
    return {"artifactId": str(item["id"]), "artifactSha256": archive[7:], "transferSha256": suffix}

def main(argv, env):
    require((len(argv) == 1 and argv[0] == "artifact") or
            (len(argv) == 2 and argv[0] in ("transfer", "tested")),
            "Expected artifact, transfer PATH, or tested PATH")
    require(env.get("GITHUB_ACTIONS") == "true" and env.get("RUNNER_ENVIRONMENT") == "github-hosted"
            and env.get("GITHUB_REPOSITORY") == "Tanaboonnnnn/Tesseract"
            and env.get("GITHUB_REPOSITORY_ID") == str(REPO_ID) and env.get("GITHUB_EVENT_NAME") == "push"
            and env.get("GITHUB_REF") == "refs/heads/" + BRANCH and env.get("GITHUB_RUN_ATTEMPT") == "1",
            "Requires the exact first hosted qualification run")
    context = {"commit": env.get("GITHUB_SHA"), "run": env.get("GITHUB_RUN_ID"), "attempt": 1}
    check_context(context)
    mode = argv[0]
    consumer = env.get("GITHUB_JOB")
    require(consumer in {"windows-candidate-runtime", "stable-native-gate"} and
            (mode != "transfer" or consumer == "windows-candidate-runtime"), "Unexpected Windows evidence consumer")
    if mode == "artifact":
        raw = sys.stdin.buffer.read(1_000_001)
        require(0 < len(raw) <= 1_000_000, "Official artifact list is empty or too large")
        selected = select_artifact(decode(raw), context, datetime.now(timezone.utc))
        for name, key in (("artifact-id", "artifactId"), ("artifact-sha256", "artifactSha256"),
                          ("transfer-sha256", "transferSha256")):
            print(f"{name}={selected[key]}")
        return
    directory = Path(argv[1])
    temp = Path(env.get("RUNNER_TEMP", ""))
    require(temp.is_absolute() and directory.is_absolute(), "Windows evidence paths must be absolute")
    temp = temp.resolve(strict=True)
    require(directory != temp and directory.is_relative_to(temp)
            and directory.resolve(strict=True) == directory, "Windows evidence must stay in its runner temp directory")
    for parent in directory.parents:
        if parent == temp:
            break
        plain_dir(parent)
    context.update({key: env.get(var) for key, var in OUTPUT_CONTEXT.items()})
    (verify_transfer if mode == "transfer" else verify_tested)(directory, context)
    print(f"Verified exact Windows {mode} evidence (synthetic Google only).")

if __name__ == "__main__":
    try:
        main(sys.argv[1:], os.environ)
    except ValueError as err:
        raise SystemExit("Windows split proof rejected: " + str(err)) from None
    except OSError:
        raise SystemExit("Windows split proof could not read its exact artifact files") from None
