"""Private loopback fixture for concurrent writable native server launchers. No real workspace."""
import contextlib
import http.client
import os
import socket
import subprocess
import time


def check_workspace_lock(launcher, root, data, env):
    marker = ".tesseract-prototype-workspace"
    alias = root / "alias ห้องเดียวกัน"
    if os.name == "nt":  # Make an actual directory junction without symlink privileges.
        subprocess.run([env["ComSpec"], "/d", "/c", "mklink", "/j", str(alias), str(data)],
                       capture_output=True, check=True, timeout=5)
    else:
        alias.symlink_to(data, target_is_directory=True)
    assert alias.samefile(data)
    other = root / "different fixture"
    other.mkdir()
    (other / marker).touch()
    (root / "backend" / "server.mjs").write_text("""
import fs from 'node:fs'; import http from 'node:http'; import path from 'node:path';
const arg = (k) => process.argv[process.argv.indexOf(k)+1];
const data = arg('--data'), owner = process.env.LEASE_OWNER;
const file = k => path.join(data,k);
const httpServer = http.createServer((req,res)=>{
  if(req.url === '/write') fs.writeFileSync(file('written-by'), owner);
  res.end(owner);
});
httpServer.listen(Number(arg('--port')),'127.0.0.1');
process.stdin.on('data',v=>{
  if (!v.toString().includes('QUIT')) return;
  if (process.env.DELAY_QUIT) { fs.writeFileSync(file('draining'), owner); return; }
  httpServer.close(()=>process.exit(0));
});
setTimeout(()=>process.exit(2),18000).unref();""", encoding="utf-8")

    def argv(work, port):
        return [launcher, "server", "--resources", root, "--data", work, "--port", str(port)]

    def serve(work, port, owner, **extra):
        return subprocess.Popen(argv(work, port), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, env={**env, "LEASE_OWNER": owner, **extra})

    def response(port, action="/"):
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=.5)
        try:
            conn.request("GET", action)
            reply = conn.getresponse()
            assert reply.status == 200
            return reply.read().decode()
        finally:
            conn.close()

    def ready(proc, port, owner):
        stop = time.monotonic()+6
        while time.monotonic() < stop:
            assert proc.poll() is None, proc.stderr.read().decode(errors="replace")
            try:
                assert response(port) == owner
                return
            except (ConnectionError, TimeoutError):
                time.sleep(.025)
        raise AssertionError(f"fixture did not serve {owner}")

    def stop_normally(proc):
        _, stderr = proc.communicate(input=b"QUIT\n", timeout=8)
        assert proc.returncode == 0, stderr

    def rejected(work, port, *, occupied):
        result = subprocess.run(argv(work, port), input=b"QUIT\n", capture_output=True,
                                timeout=5, env={**env, "LEASE_OWNER": "intruder"})
        assert result.returncode != 0 and result.stdout == b"", result
        if occupied:
            assert b"another native server already owns this prototype workspace" in result.stderr, result
        return result

    # Hold both reservations simultaneously to guarantee two distinct test ports.
    with contextlib.ExitStack() as stack:
        slots = [stack.enter_context(socket.socket()) for _ in range(2)]
        for slot in slots:
            slot.bind(("127.0.0.1", 0))
        a, b = [slot.getsockname()[1] for slot in slots]
    assert a != b
    with serve(alias, a, "incumbent") as incumbent:
        ready(incumbent, a, "incumbent")
        rejected(data, b, occupied=True)
        assert response(a, "/write") == "incumbent"
        assert (data/"written-by").read_text() == "incumbent"
        # Rejection isn't a global port/application lock, and standalone MCP is independent.
        with serve(other, b, "independent") as independent:
            ready(independent, b, "independent")
            stop_normally(independent)
        rpc = b'{"jsonrpc":"2.0"}\n'
        stdio = subprocess.run([launcher, "mcp-stdio", "--resources", root, "--data", alias],
                               input=rpc, capture_output=True, env=env, timeout=5)
        assert stdio.returncode == 0 and stdio.stdout == rpc, stdio
        assert response(a) == "incumbent"
        stop_normally(incumbent)
    with serve(data, b, "reopened") as reopened:
        ready(reopened, b, "reopened")
        assert response(b, "/write") == "reopened"
        assert (alias/"written-by").read_text() == "reopened"
        stop_normally(reopened)
    print("workspace alias/junction + distinct ports reject; incumbent writes; independent workspace/stdio; reopen PASS")

    # A killed Linux launcher is *not* proof of teardown: its guardian drains
    # Node asynchronously. A second launcher must not acquire during that window.
    if os.name != "nt":
        with serve(data, a, "draining", DELAY_QUIT="yes") as parent:
            ready(parent, a, "draining")
            parent.kill()
            parent.wait(timeout=2)
            stop = time.monotonic()+2
            while not (data/"draining").exists() and time.monotonic() < stop:
                time.sleep(.025)
            assert (data/"draining").read_text() == "draining"
            # Simulate replacing the marker while guardian holds the directory inode.
            (data/marker).unlink()
            (data/marker).touch()
            rejected(alias, b, occupied=True)
            assert response(a) == "draining"
            parent.communicate(timeout=8)  # inherited pipe EOF: guardian reaped/exited
        with serve(alias, b, "after-crash") as again:
            ready(again, b, "after-crash")
            stop_normally(again)
        print("Linux outer SIGKILL: rejects during live guardian drain even with refreshed marker, then reopens PASS")

    bad = root / "not a fixture"
    bad.mkdir()
    rejected(bad, b, occupied=False)
    badmark = bad / marker
    assert not badmark.exists()  # do not adopt unmarked data
    badmark.write_text("not empty")
    rejected(bad, b, occupied=False)
    assert badmark.read_text() == "not empty"
    badmark.unlink()
    badmark.mkdir()
    rejected(bad, b, occupied=False)
    badmark.rmdir()
    if os.name != "nt":
        badmark.symlink_to(other / marker)
        rejected(bad, b, occupied=False)
        badmark.unlink()
    print("unmarked/nonempty/nonregular workspace markers fail closed PASS")
