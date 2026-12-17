#!/usr/bin/env python3
"""Test the exact release .deb on a disposable Ubuntu 24.04 hosted runner."""
import contextlib
import errno
import hashlib
import json
import os
from pathlib import Path
import re
import signal
import socket
import subprocess
import sys
import tempfile
import time
from urllib import request

PRODUCT = "Tesseract Desktop Candidate"
PKG = "tesseract-desktop-candidate"
BIN = Path("/usr/bin") / PKG
DESKTOP = Path("/usr/share/applications") / (PRODUCT + ".desktop")
PAYLOAD = Path("/usr/lib") / PRODUCT / "p5"
SIDECAR = PAYLOAD / "tesseract-candidate-sidecar"
NODE = PAYLOAD / "node/node"
ORIGIN = "http://127.0.0.1:24320"
TITLE = "Synthetic Ubuntu install persistence"
BODY = "Exact package note: restart and reinstall. ทดสอบ"
NOTE = {"id": "candidate-ubuntu-install", "title": TITLE, "body": BODY}


def command(*args, **kwargs):
    return subprocess.run(args, check=True, capture_output=True, text=True,
                          timeout=kwargs.pop("timeout", 10), **kwargs).stdout.strip()


def until(label, read, seconds):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        result = read()
        if result:
            return result
        time.sleep(0.15)
    raise AssertionError(label)


def process_stamp(pid):
    try:
        # stat field 22; locate the rightmost ')' before splitting comm away.
        parts = (Path("/proc") / str(pid) / "stat").read_text().rsplit(")", 1)[1].split()
        return (pid, parts[19]) if parts[0] not in {"Z", "X"} else None
    except FileNotFoundError:
        return None


def process_exe(pid):
    try:
        return Path(os.readlink(Path("/proc") / str(pid) / "exe"))
    except (FileNotFoundError, PermissionError):
        return None


def kill_owned_shell(pid, stamp):
    assert stamp and process_stamp(pid) == stamp and process_exe(pid) == BIN
    pidfd = os.pidfd_open(pid)
    try:
        assert process_stamp(pid) == stamp
        signal.pidfd_send_signal(pidfd, signal.SIGKILL)
    finally:
        os.close(pidfd)


def descendants(pid):
    owned = {}
    pending = [pid]
    while pending:
        parent = pending.pop()
        for task in (Path("/proc") / str(parent) / "task").glob("*/children"):
            try:
                child_pids = task.read_text()
            except FileNotFoundError:
                continue
            for child in map(int, child_pids.split()):
                if (stamp := process_stamp(child)) and child not in owned:
                    owned[child] = stamp
                    pending.append(child)
    return owned


def port_closed(port=24320):
    with socket.socket() as sock:
        sock.settimeout(0.4)
        return sock.connect_ex(("127.0.0.1", port)) == errno.ECONNREFUSED


def loopback_time_wait_only(port):
    # Hosted x86_64 Linux /proc encodes IPv4 127.0.0.1 as 0100007F.
    # Only the old, owned RC3 comparator used the fixed 4320 before this
    # test's canaries. Refuse any other kernel state or endpoint on that port.
    suffix = f":{port:04X}"
    count = 0
    for table in ("/proc/net/tcp", "/proc/net/tcp6"):
        try:
            with open(table, encoding="ascii") as sockets:
                peer_col = "rem_address" if table == "/proc/net/tcp" else "remote_address"
                if next(sockets, "").split()[:4] != ["sl", "local_address", peer_col, "st"]:
                    return False
                for line in sockets:
                    fields = line.split()
                    if len(fields) < 4:
                        return False
                    local, remote, state = fields[1:4]
                    if local.endswith(suffix):
                        if (table != "/proc/net/tcp" or local != "0100007F" + suffix
                                or not re.fullmatch(r"0100007F:[0-9A-F]{4}", remote)
                                or remote.endswith(":0000") or state != "06"):
                            return False
                        count += 1
        except (OSError, UnicodeError):
            return False
    return count > 0


def windows(env, title=PRODUCT):
    result = command("/usr/bin/wmctrl", "-lp", env=env)
    rows = [line.split(maxsplit=4) for line in result.splitlines()]
    return [(row[0], int(row[2])) for row in rows if len(row) == 5 and row[-1] == title]


def api(path, payload=None, code=200):
    req = request.Request(ORIGIN + path, headers={"Accept": "application/json"})
    if payload is not None:
        req = request.Request(ORIGIN + path, method="POST",
                              data=json.dumps(payload).encode("utf-8"),
                              headers={"Origin": ORIGIN, "Content-Type": "application/json"})
    opener = request.build_opener(request.ProxyHandler({}))
    with opener.open(req, timeout=3) as response:
        assert response.status == code, (path, response.status)
        assert response.geturl() == ORIGIN + path
        return json.load(response)


def probe_home(pid):
    # No debug build, inspector or fabricated title: this walks the installed
    # native WebKit accessibility document after the React Home query loads.
    import gi
    gi.require_version("Atspi", "2.0")
    from gi.repository import Atspi, GLib

    Atspi.init()
    root = Atspi.get_desktop(0)
    for i in range(root.get_child_count()):
        try:
            app = root.get_child_at_index(i)
            if not app or app.get_process_id() != pid:
                continue
            pending = [(app, False)]
            visited = 0
            while pending and visited < 4000:
                visited += 1
                obj, document = pending.pop()
                role = obj.get_role()
                name = obj.get_name()
                document |= role in {Atspi.Role.DOCUMENT_WEB, Atspi.Role.DOCUMENT_FRAME}
                if document and role == Atspi.Role.LINK and name in {"View all", "All projects"}:
                    print(name)
                    return True
                for j in reversed(range(obj.get_child_count())):
                    child = obj.get_child_at_index(j)
                    if child:
                        pending.append((child, document))
        except GLib.Error:
            continue  # Windows can briefly disappear during WebKit tree updates.
    return False


def build_fingerprint():
    digest = hashlib.sha256()
    for rel in ("backend/server.mjs", "web/index.html"):
        data = (PAYLOAD / rel).read_bytes()
        digest.update(str(len(data)).encode() + b":" + data)
    return digest.hexdigest()


def file_hash(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def verify_package(deb, version):
    assert command("dpkg-deb", "-f", deb, "Package") == PKG
    assert command("dpkg-deb", "-f", deb, "Architecture") == "amd64"
    assert command("dpkg-deb", "-f", deb, "Version") == version
    dependencies = command("dpkg-deb", "-f", deb, "Depends")
    for dep in ("libwebkit2gtk-4.1-0", "libgtk-3-0", "libc6", "libstdc++6", "libgcc-s1"):
        assert re.search(rf"(?<![\w.-]){re.escape(dep)}(?:t64)?(?![\w.-])", dependencies), dependencies
    import tarfile
    with subprocess.Popen(["dpkg-deb", "--fsys-tarfile", deb], stdout=subprocess.PIPE) as tree:
        with tarfile.open(fileobj=tree.stdout, mode="r|") as files:
            paths = {"/" + x.name.removeprefix("./"): x for x in files}
        while tree.stdout.read(65536):
            pass
        assert tree.wait(timeout=15) == 0, "Cannot read .deb payload"
    for entry in (BIN, DESKTOP, NODE, SIDECAR):
        assert str(entry) in paths and paths[str(entry)].isfile(), entry
    for entry in paths:
        assert not entry.startswith(("/etc/", "/usr/lib/systemd/", "/usr/share/autostart/")), entry
    assert "/usr/bin/tesseract-sidecar" not in paths
    print(f"Declared runtime Depends: {dependencies}", flush=True)


def verify_install():
    command("desktop-file-validate", DESKTOP)
    contents = DESKTOP.read_text().splitlines()
    assert "Exec=" + str(BIN) in contents, contents
    assert "Type=Application" in contents, contents
    assert "Terminal=false" in contents, contents
    for exe in (BIN, SIDECAR, NODE):
        assert exe.resolve(strict=True) == exe and os.access(exe, os.X_OK), exe
        links = command("/usr/bin/ldd", exe)
        assert "not found" not in links, (exe, links)
    assert command(NODE, "--version").startswith("v24.")


def installed():
    done = subprocess.run(["dpkg-query", "-W", "-f=${db:Status-Status}", PKG],
                          capture_output=True, text=True, timeout=10)
    return done.returncode == 0 and done.stdout.strip() == "installed"


def run_lifecycle(deb, want):
    assert os.geteuid() != 0, "Native launch must be non-root"
    assert not any(p.exists() for p in (BIN, DESKTOP, PAYLOAD)) and not installed(), "Not a clean runtime runner"
    verify_package(deb, "1.0.4")
    assert os.environ.get("GITHUB_REF_NAME") in {"qa/tesseract-drive-1.0.4-native", "qa/tesseract-drive-1.0.4-ubuntu-contract-native"}
    baseline_dir=Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)/"qa-release-reference"
    old=(baseline_dir/"Tesseract-1.0.1-Ubuntu-24.04-amd64.deb").resolve(strict=True)
    old_digest="7343b9b7e1ac9add1c8b0e67031c184b26a40a22c3cde8bb0581e247bf1d86b9"
    assert old.parent==baseline_dir and Path(os.environ["TESSERACT_UPGRADE_FROM"]).resolve(strict=True)==old
    assert old.stat().st_size==52030394 and file_hash(old)==old_digest
    verify_package(old, "1.0.1")
    rc2=(baseline_dir/"Tesseract-1.0.2-rc.2-Ubuntu-24.04-amd64.deb").resolve(strict=True)
    rc2_digest="eed6d50e6dad585dba18e7288d2cf7030a267c1aaefb7a962561ac445de5a092"
    assert rc2.parent==baseline_dir and Path(os.environ["TESSERACT_UPGRADE_FROM_RC2"]).resolve(strict=True)==rc2
    assert rc2.stat().st_size==52083558 and file_hash(rc2)==rc2_digest
    verify_package(rc2, "1.0.2~rc.2")
    prior=(baseline_dir/"Tesseract-1.0.3-Ubuntu-24.04-amd64.deb").resolve(strict=True)
    prior_digest="3910771cbcad71a3558a704fb3c35edb4b799f98466b90c6dd5484dc01fac56c"
    assert prior.parent==baseline_dir and prior.stat().st_size==52108530 and file_hash(prior)==prior_digest
    verify_package(prior, "1.0.3")
    command("dpkg","--compare-versions","1.0.3","lt","1.0.4")
    command("dpkg","--compare-versions","1.0.1","lt","1.0.4")
    command("dpkg","--compare-versions","1.0.2~rc.2","lt","1.0.4")
    active_release = None
    upgrade_receipt = None
    uid = os.geteuid()
    with tempfile.TemporaryDirectory(prefix="tc-ci-") as temporary, contextlib.ExitStack() as stack:
        base = Path(temporary)
        home = base / "home"
        profile = base / "xdg-share"
        config = base / "xdg-config"
        cache = base / "xdg-cache"
        state = base / "xdg-state"
        runtime = base / "run"
        run_from = base / "unrelated cwd ไทย"
        empty_path = base / "empty-path"
        for p in (home, profile, config, cache, state, runtime, run_from, empty_path):
            p.mkdir(mode=0o700)
        candidate = profile / PKG
        legacy = (home / ".tesseract", profile / "tesseract")
        for root in legacy:
            root.mkdir(mode=0o700)
            (root / "old-synthetic-workspace").write_bytes(b"unchanged legacy fixture")
        legacy_before = {f: f.read_bytes() for p in legacy for f in p.iterdir()}

        env = {
            "HOME": str(home), "XDG_DATA_HOME": str(profile), "XDG_CONFIG_HOME": str(config),
            "XDG_CACHE_HOME": str(cache), "XDG_STATE_HOME": str(state), "XDG_RUNTIME_DIR": str(runtime),
            "XDG_DATA_DIRS": "/usr/share", "PATH": "/usr/bin:/bin", "LANG": "C.UTF-8",
            "DISPLAY": os.environ["DISPLAY"], "DBUS_SESSION_BUS_ADDRESS": os.environ["DBUS_SESSION_BUS_ADDRESS"],
            "GDK_BACKEND": "x11", "GSETTINGS_BACKEND": "memory", "NO_AT_BRIDGE": "0",
            "LIBGL_ALWAYS_SOFTWARE": "1", "WEBKIT_DISABLE_DMABUF_RENDERER": "1",
        }
        if "XAUTHORITY" in os.environ:
            env["XAUTHORITY"] = os.environ["XAUTHORITY"]
        launch_env = {**env, "PATH": str(empty_path)}

        # Hold synthetic legacy/preview listeners; no real competitors touched.
        others = []
        def hold_unrelated_listeners():
            # Ask before binding either canary; never enqueue our own
            # probes on a listener whose pending accepts are test evidence.
            assert port_closed(4320) and port_closed(14320), "Refusing a live legacy listener before canaries"
            for port in (4320, 14320):
                rebound = False
                s = stack.enter_context(socket.socket())
                try:
                    s.bind(("127.0.0.1", port))
                except OSError as exc:
                    s.close()
                    if port != 4320 or exc.errno != errno.EADDRINUSE:
                        raise AssertionError(f"Cannot bind synthetic legacy listener on {port}") from exc
                    if not port_closed(port) or not loopback_time_wait_only(port):
                        raise AssertionError("Refusing to reuse port 4320 without sole loopback TIME_WAIT") from exc
                    s = stack.enter_context(socket.socket())
                    # Linux SO_REUSEADDR permits rebinding the closed TCP
                    # endpoint, not sharing a live listener. A new successful
                    # bind AND listen are both still mandatory (no REUSEPORT).
                    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                    s.bind(("127.0.0.1", port))
                    rebound = True
                s.listen()
                s.setblocking(False)
                others.append(s)
                if rebound:
                    print("Synthetic RC3 listener reserved after verified loopback TIME_WAIT (4320).", flush=True)
        assert port_closed(4320) and port_closed(14320), "Refusing existing listeners on the hosted runner"

        # Save app diagnostics on the disposable fixture only.
        with (base / "openbox.log").open("w+") as window_log:
            wm = subprocess.Popen(["/usr/bin/openbox", "--sm-disable"], env=env, cwd=run_from,
                                  stdin=subprocess.DEVNULL, stdout=window_log, stderr=window_log)
            app_log = stack.enter_context((base / "application.log").open("w+"))
            current = None
            install_attempted = False
            launch_ids = set()
            def fixture_shells():
                # Gio does not report the launched PID. Only the exact
                # installed binary with this UID and synthetic HOME can be ours.
                result = []
                for entry in Path("/proc").iterdir():
                    if not entry.name.isdecimal() or process_exe(int(entry.name)) != BIN:
                        continue
                    pid = int(entry.name)
                    try:
                        if entry.stat().st_uid != uid:
                            continue
                        expected = b"HOME=" + os.fsencode(home)
                        if expected not in (entry / "environ").read_bytes().split(b"\0"):
                            continue
                    except (FileNotFoundError, PermissionError):
                        continue
                    if stamp := process_stamp(pid):
                        result.append((pid, stamp))
                return result

            try:
                def manager_ready():
                    result = command("/usr/bin/xprop", "-root", "_NET_SUPPORTING_WM_CHECK", env=env)
                    return "window id # 0x" in result and not result.endswith("# 0x0")

                until("Openbox did not become ready", manager_ready, 10)
                # Activate the private accessibility bus before launching GTK/WebKit.
                command("/usr/bin/gdbus", "call", "--session", "--dest", "org.a11y.Bus",
                        "--object-path", "/org/a11y/bus", "--method", "org.a11y.Bus.GetAddress", env=env)

                def install(package=deb, *, downgrade=False):
                    nonlocal install_attempted, active_release
                    active_release, deb_version, digest = {
                        old: ("1.0.1", "1.0.1", old_digest),
                        rc2: ("1.0.2-rc.2", "1.0.2~rc.2", rc2_digest),
                        prior: ("1.0.3", "1.0.3", prior_digest),
                        deb: ("1.0.4", "1.0.4", want),
                    }[package]
                    if downgrade:
                        assert package != deb and installed()
                        assert command("dpkg-query","-W","-f=${Version}",PKG) == "1.0.4"
                    assert file_hash(package) == digest, "Package bytes changed before apt install"
                    install_attempted = True
                    command("sudo", "-n", "apt-get", "-y", "--no-install-recommends",
                            *(("--allow-downgrades",) if downgrade else ()), "install",
                            package, timeout=150)
                    assert command("dpkg-query","-W","-f=${Version}",PKG) == deb_version
                    assert installed(), "apt did not install the Candidate"
                    verify_install()

                def uninstall():
                    command("sudo", "-n", "apt-get", "-y", "purge", PKG, timeout=150)
                    assert not installed() and not BIN.exists() and not DESKTOP.exists()
                    assert not NODE.exists() and not SIDECAR.exists()

                def launch():
                    nonlocal current
                    assert port_closed(), "Candidate port already occupied; refusing to adopt it"
                    assert not windows(env) and not fixture_shells(), "Unexpected Candidate process or window"
                    start_time = time.monotonic()
                    # This runs the packaged desktop file rather than the build tree
                    # shell; no workspace/profile flags or global Node on PATH.
                    subprocess.run(["/usr/bin/gio", "launch", DESKTOP], check=True, timeout=10,
                                   stdin=subprocess.DEVNULL, stdout=app_log, stderr=app_log,
                                   cwd=run_from, env=launch_env)
                    owned_shells = until("No owned Candidate process launched from the desktop entry", fixture_shells, 10)
                    assert len(owned_shells) == 1, owned_shells
                    pid, stamp = owned_shells[0]
                    current = (None, pid, stamp)
                    return pid, stamp, start_time

                oracle = Path(__file__).resolve().parents[1] / "migration/installed-import-oracle.mjs"
                fx = base / "tess-installed-import-acceptance"
                reference = Path(os.environ["TESSERACT_RC3_COMPARATOR"]).resolve(strict=True)
                fixture = (fx / "RC3 test installation/data ไทย", fx / "unfinished WAL ไทย")
                workspace = candidate / "workspace"
                def oracle_step(op, *args):
                    print(command(NODE, oracle, op, fx, *args, timeout=40), flush=True)
                def wizard(pid, mode, paths=fixture):
                    tool = Path(__file__).with_name("ubuntu-import-wizard.py").resolve()
                    print(command("/usr/bin/python3", tool, str(pid), mode, *paths, timeout=150,
                                  env={**env, "GITHUB_ACTIONS": os.environ["GITHUB_ACTIONS"],
                                       "TESSERACT_INSTALLER_SMOKE": os.environ["TESSERACT_INSTALLER_SMOKE"]}), flush=True)

                def start(importing=False):
                    nonlocal current
                    needs_choice = not os.path.lexists(workspace)
                    pid, stamp, start_time = launch()
                    if needs_choice:
                        if importing:
                            wizard(pid, "prepare")
                            assert port_closed() and not os.path.lexists(workspace)
                            oracle_step("source")
                            wizard(pid, "commit")
                        else:
                            wizard(pid, "fresh")
                    visible = until("Installed entry did not open a Candidate window", lambda: windows(env), 30)
                    assert len(visible) == 1 and visible[0][1] == pid, visible
                    handle = visible[0][0]
                    assert process_stamp(pid) == stamp
                    current = (handle, pid, stamp)
                    session = api("/api/session")
                    assert [session.get(k) for k in ("app", "ok", "local")] == ["tesseract", True, True]
                    details = session["desktop"]
                    assert details["version"]=="0.6.8-rc.3"
                    assert details.get("release") == active_release
                    assert details["workspace"] == hashlib.sha256(
                        str((candidate / "workspace").resolve(strict=True)).encode()).hexdigest()
                    assert details["build"] == build_fingerprint()
                    launch_id = details["launchId"]
                    assert re.fullmatch(r"[a-f0-9-]{36}", launch_id) and launch_id not in launch_ids
                    launch_ids.add(launch_id)

                    def home_ready():
                        try:
                            probe = subprocess.run(
                                ["/usr/bin/python3", str(Path(__file__).resolve()), "--probe-home", str(pid)],
                                env=env, cwd=run_from, capture_output=True, text=True, timeout=5)
                            if probe.returncode not in (0, 1):
                                raise AssertionError(probe.stderr)
                            if probe.returncode == 1 and probe.stderr:
                                raise AssertionError(probe.stderr)
                            return probe.stdout.strip() if probe.returncode == 0 else None
                        except subprocess.TimeoutExpired:
                            return None

                    evidence = until("Installed native WebKit Home did not expose its loaded link", home_ready, 30)
                    children = descendants(pid)
                    for exe in (SIDECAR, NODE):
                        assert any(process_exe(i) == exe for i in children), (exe, children)
                    print(f"Installed native Home ready in {round((time.monotonic()-start_time)*1000)} ms "
                          f"including desktop/accessibility polling ({evidence})", flush=True)

                def stop(*, crash=False):
                    nonlocal current
                    handle, pid, stamp = current
                    owned = descendants(pid)
                    assert process_stamp(pid) == stamp
                    if crash:
                        kill_owned_shell(pid, stamp)
                    else:
                        command("/usr/bin/wmctrl", "-ic", handle, env=env)  # EWMH CloseWindow.
                    until(f"Candidate and sampled descendants did not exit (crash={crash})",
                          lambda: all(process_stamp(p) != key for p, key in {pid: stamp, **owned}.items()), 12)
                    until("Loopback port still accepting connections", port_closed, 10)
                    current = None

                def assert_persistent():
                    note = api("/api/notes/" + NOTE["id"])
                    markdown = candidate / "workspace" / "notes" / (NOTE["id"] + ".md")
                    assert note["title"] == TITLE and BODY in markdown.read_text()
                    for subdir in ("workspace", "sidecar-profile", "webview-profile"):
                        assert (candidate / subdir).is_dir() and not (candidate / subdir).is_symlink()

                install(old)
                fx.mkdir(mode=0o700)
                oracle_step("seed", NODE, reference)
                # A normal GTK Places bookmark, only in the disposable test
                # profile. The actual chooser must still select the file-list row.
                gtk_config = config / "gtk-3.0"
                gtk_config.mkdir(mode=0o700)
                with (gtk_config / "bookmarks").open("x", encoding="utf-8") as bookmarks:
                    bookmarks.write(f"{fixture[0].parent.as_uri()} Synthetic QA source parent\n")
                pid, stamp, _ = launch()
                # Genuine independent RC3 desktop (not a busy file or a fabricated session)
                # on the old loopback port; its workspace has NO SQLite helper.
                import select
                with subprocess.Popen([NODE, oracle, "active", fx, NODE, reference],
                                      stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                      stderr=app_log, cwd=run_from) as independent:
                    try:
                        assert select.select([independent.stdout], [], [], 14)[0], "RC3 identity timed out"
                        assert independent.stdout.readline().strip() == b"READY owned RC3"
                        wizard(pid, "active", (fx / "active sidecar fixture/data", fixture[1]))
                        assert port_closed() and not os.path.lexists(workspace)
                    finally:
                        independent.stdin.close()
                        try: assert independent.wait(timeout=12) == 0, "RC3 failed to stop after EOF"
                        except subprocess.TimeoutExpired:
                            independent.kill();independent.wait();raise
                wizard(pid, "prepare", (fx / "later changed", fixture[1]))
                oracle_step("change")
                wizard(pid, "stale")
                assert port_closed() and not os.path.lexists(workspace)
                wizard(pid, "precheck")
                assert not any(process_exe(p) in (NODE, SIDECAR) for p in descendants(pid)), "Premature backend process"
                assert port_closed() and not os.path.lexists(workspace), "Preview created a target or opened the listener"
                oracle_step("source")
                # Occupy the fixed target after successful preview; even the late race must not clobber it.
                workspace.mkdir(mode=0o700)
                occupant = workspace / "fixture-already-here.txt"
                occupant.write_text("unrelated synthetic target")
                wizard(pid, "conflict")
                assert list(workspace.iterdir()) == [occupant] and occupant.read_text() == "unrelated synthetic target"
                assert port_closed()
                oracle_step("source")
                wizard(pid, "later")
                until("Cancel did not quit the owned setup without opening a listener",
                      lambda: process_stamp(pid) != stamp and port_closed(), 10)
                current = None
                workspace.rename(candidate / "qa-refused-target")
                start(importing=True)
                oracle_step("online", workspace, build_fingerprint())
                stop()
                oracle_step("offline", workspace)
                start()
                oracle_step("online", workspace, build_fingerprint())
                stop()
                oracle_step("offline", workspace)
                oracle_step("reopen", NODE, reference)
                assert port_closed() and not windows(env) and not fixture_shells()
                cold=workspace/".classroom"/"classroom.sqlite"
                marker=candidate/"sidecar-profile"/"test-only-retained-session-marker.txt"
                marker.write_bytes(b"only a disposable test marker; not an account/session token")
                remembered=marker.read_bytes()
                def switch_build(package, *, downgrade=False):
                    assert port_closed() and not windows(env) and not fixture_shells()
                    disk_before = file_hash(cold)
                    install(package, downgrade=downgrade)  # never purge in a transition
                    assert file_hash(cold)==disk_before and marker.read_bytes()==remembered
                    assert workspace.is_dir(), "Retained data disappeared; skipping setup is required"
                    start()
                    current_build = build_fingerprint()
                    oracle_step("online",workspace,current_build)
                    return current_build

                def stop_and_verify():
                    stop();oracle_step("offline",workspace);oracle_step("source")
                    assert marker.read_bytes()==remembered

                baselines = {}
                new_build = None
                for package, version, digest in ((old, "1.0.1", old_digest), (rc2, "1.0.2-rc.2", rc2_digest), (prior, "1.0.3", prior_digest)):
                    if package != old:
                        switch_build(package)
                        stop_and_verify()
                    old_build = build_fingerprint()
                    current_build = switch_build(deb)
                    if new_build is None:
                        new_build = current_build
                        command(NODE,Path(__file__).with_name("installed-studio-contract.mjs"), new_build, timeout=20)
                        command(NODE,Path(__file__).with_name("installed-stdio-studio.mjs"), SIDECAR, PAYLOAD, base, timeout=100)
                        stop_and_verify()
                        print(command(NODE,Path(__file__).with_name("installed-drive-smoke.mjs"),
                                      PAYLOAD, new_build, timeout=360), flush=True)
                    else:
                        stop_and_verify()
                    assert current_build == new_build != old_build
                    assert switch_build(package, downgrade=True) == old_build
                    stop_and_verify()
                    baselines[version] = {"sha256": digest, "build": old_build, "rollback": True}
                assert len({entry["build"] for entry in baselines.values()}) == 3
                assert switch_build(deb) == new_build
                stop_and_verify()
                upgrade_receipt={"platform":"ubuntu","to":"1.0.4","mode":"same-package apt upgrade no purge","debVersion":"1.0.4","baselines":baselines,"installedNewModelPreview":True,"installedStdioReopen":True,"installedDriveDisconnected":True,"installedDrivePayloadSynthetic":True,"installedDriveVisibilityMatrix":True,"retainedWorkspace":True,"retainedProfile":True,"newBuild":new_build,"sha256":want,"commit":os.environ["GITHUB_SHA"]}
                # Retain the imported account in this private temporary tree while
                # independently exercising first-run "Start fresh" and original lifecycle gates.
                candidate.rename(profile / "qa-imported-candidate")
                hold_unrelated_listeners()  # original fresh/restart/reinstall must not contact these
                print("PASS exact installed Ubuntu Candidate import, native selection/drop/paste, occupied target and "
                      "WAL refusal, restart, retained original reopens in RC3.", flush=True)
                start()
                assert api("/api/notes") == [], "Candidate workspace was not freshly initialized"
                assert api("/api/notes", NOTE, 201)["title"] == TITLE
                assert_persistent()
                stop()
                start()
                assert_persistent()
                stop(crash=True)
                start()
                assert_persistent()
                stop()
                uninstall()
                assert (candidate / "workspace" / "notes" / (NOTE["id"] + ".md")).is_file()
                install()
                start()
                assert_persistent()
                stop()
                uninstall()
                assert file_hash(deb) == want, "Package changed after lifecycle check"
                assert upgrade_receipt and Path(os.environ["TESSERACT_UPGRADE_RECEIPT"])==baseline_dir/"ubuntu-upgrade.json"
                with (baseline_dir/"ubuntu-upgrade.json").open("x",encoding="utf-8") as wf:
                    json.dump(upgrade_receipt,wf)
                assert {f: f.read_bytes() for p in legacy for f in p.iterdir()} == legacy_before
                for s in others:
                    try:
                        unexpected, _ = s.accept()
                    except BlockingIOError:
                        continue
                    unexpected.close()
                    raise AssertionError(f"Candidate contacted synthetic legacy listener {s.getsockname()}")
                print("PASS exact .deb: apt install, native Home, clean quit and listener release, "
                      "owned crash cleanup; synthetic state preserved across restart/purge/reinstall; legacy fixtures untouched.")
            finally:
                for pid, stamp in fixture_shells():
                    with contextlib.suppress(ProcessLookupError):
                        kill_owned_shell(pid, stamp)
                if install_attempted and installed() and not fixture_shells() and port_closed():
                    with contextlib.suppress(subprocess.SubprocessError):
                        command("sudo", "-n", "apt-get", "-y", "purge", PKG, timeout=150)
                if wm.poll() is None:
                    wm.terminate()
                    try:
                        wm.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        wm.kill()
                        wm.wait()
                if sys.exc_info()[0]:
                    window_log.seek(0)
                    print(window_log.read()[-3000:], file=sys.stderr)
                    app_log.seek(0)
                    print(app_log.read()[-6000:], file=sys.stderr)


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--probe-home":
        sys.exit(0 if probe_home(int(sys.argv[2])) else 1)

    assert len(sys.argv) == 3, "usage: ubuntu-installer-smoke.py <exact .deb> <sha256>"
    # apt install/purge is allowed only in the pre-authorized disposable CI job.
    assert os.environ.get("TESSERACT_INSTALLER_SMOKE") == "1"
    assert os.environ.get("GITHUB_ACTIONS") == "true" and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted"
    assert os.uname().machine == "x86_64" and re.search(r'^VERSION_ID="24\.04"$',
           Path("/etc/os-release").read_text(), re.M)
    assert os.environ.get("DISPLAY") and os.environ.get("DBUS_SESSION_BUS_ADDRESS")
    package = Path(sys.argv[1]).resolve(strict=True)
    assert package.name == "Tesseract-Desktop-Candidate-ubuntu-24.04-amd64.deb"
    assert re.fullmatch(r"[a-f0-9]{64}", sys.argv[2])
    try:
        run_lifecycle(package, sys.argv[2])
    except subprocess.CalledProcessError as error:
        print(error.stdout, error.stderr, file=sys.stderr)
        raise
