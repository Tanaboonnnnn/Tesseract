"""Linux/Windows lifecycle test: python3 smoke.py <absolute-launcher> <absolute-node-24>.
Private fixtures only; no network, install or credentials. No reliance on node in PATH.
"""
import json, os, pathlib, signal, shutil, subprocess, sys, tempfile, time
from workspace_smoke import check_workspace_lock
launcher,node = map(lambda s: pathlib.Path(s).resolve(strict=True), sys.argv[1:])
def until(f, timeout=8):
    stop=time.monotonic()+timeout
    while time.monotonic()<stop:
        if f(): return
        time.sleep(.025)
    raise AssertionError("timed out: "+str(f))
def alive(pid):
    if os.name=="nt":
        # os.kill(pid, 0) on Windows is NOT a safe probe.
        import ctypes
        from ctypes import wintypes
        k=ctypes.WinDLL("kernel32",use_last_error=True)
        k.OpenProcess.argtypes=[wintypes.DWORD,wintypes.BOOL,wintypes.DWORD]
        k.OpenProcess.restype=wintypes.HANDLE
        k.CloseHandle.argtypes=[wintypes.HANDLE]
        k.WaitForSingleObject.argtypes=[wintypes.HANDLE,wintypes.DWORD]
        handle=k.OpenProcess(0x00100000,False,pid)
        if not handle:
            if ctypes.get_last_error()==87:return False
            raise ctypes.WinError(ctypes.get_last_error())
        try:return k.WaitForSingleObject(handle,0)==258
        finally:k.CloseHandle(handle)
    try: os.kill(pid,0); return True
    except ProcessLookupError: return False
def drive_helper_frame(env, verb, length, data=b""):
    # Only the same vetted launcher is run. Wait without closing stdin:
    # a framed helper cannot use a read-to-EOF protocol to collect secrets.
    with subprocess.Popen(
        [launcher,"drive-dpapi",verb],stdin=subprocess.PIPE,stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,env=env,creationflags=subprocess.CREATE_NO_WINDOW,
    ) as process:
        try:
            process.stdin.write(length.to_bytes(4,"little")+data)
            process.stdin.flush()
            try: status=process.wait(timeout=6)
            except subprocess.TimeoutExpired:
                raise AssertionError("Windows DPAPI helper did not finish its bounded frame with stdin still open") from None
            output=process.stdout.read(8193)
            diagnostic=process.stderr.read(4097)
            assert len(output)<=8192 and len(diagnostic)<=4096,"Windows DPAPI helper exceeded bounded output"
            return status,output,diagnostic
        finally:
            if process.poll() is None:
                process.kill()
                process.wait(timeout=5)

with tempfile.TemporaryDirectory(prefix="sidecar fixture ภาษาไทย ") as td:
    root=pathlib.Path(td); backend=root/"backend"; data=root/"data ทดสอบ"; data.mkdir();backend.mkdir()
    (root/"node").mkdir();(root/"web").mkdir()
    if os.name=="nt":shutil.copyfile(node,root/"node"/"node.exe")
    else:(root/"node"/"node").symlink_to(node)
    (backend/"server.mjs").write_text("""import fs from 'node:fs';import{spawn}from'node:child_process';import path from'node:path';
const data=process.argv[process.argv.indexOf('--data')+1];
if(process.platform==='win32'){
    const localDos=input=>{
        if(typeof input!=='string')return null;
        const bs=String.fromCharCode(92),prefix=bs+bs+'?'+bs;
        const raw=input.replaceAll('/',bs);
        const value=raw.startsWith(prefix)?raw.slice(prefix.length):raw;
        if(!/^[a-z]:/i.test(value)||value[2]!==bs||value.slice(2).includes(':'))return null;
        return path.win32.normalize(value).toLowerCase();
    };
    const given=localDos(process.env.TESSERACT_DRIVE_DPAPI_EXE);
    const expected=localDos(process.env.TESSERACT_TEST_EXPECTED_DRIVE_DPAPI_EXE);
    fs.writeFileSync(path.join(data,'drive-dpapi-binding'),expected&&given===expected?'launcher-owned':'missing-or-overridden',{flag:'wx'});
}
const c=spawn(process.execPath,['-e','setTimeout(()=>process.exit(0),13000)'],{stdio:'ignore'});
fs.writeFileSync(path.join(data,'pids'),JSON.stringify([process.pid,c.pid]));
process.stdin.setEncoding('utf8');process.stdin.on('data',v=>{if(v==='QUIT\\n'&&!process.env.IGNORE_QUIT){fs.writeFileSync(path.join(data,'quit'),'ok');process.exit(0)}});
setTimeout(()=>process.exit(0),13000);""")
    (backend/"mcp-stdio.mjs").write_text("process.stdin.pipe(process.stdout);")
    env={"HOME":str(root),"USERPROFILE":str(root),"APPDATA":str(root),"LOCALAPPDATA":str(root),
         "TMPDIR":str(root),"TEMP":str(root),"TMP":str(root),"PATH":"",
         **{k:os.environ[k] for k in ("SystemRoot","WINDIR","ComSpec") if k in os.environ}}; common=["--resources",root,"--data",data]
    if os.name=="nt":
        # Same basename, different absolute disposable path. Never execute it.
        env["TESSERACT_DRIVE_DPAPI_EXE"]=str(root/"ignore-this-path"/"tesseract-sidecar.exe")
        env["TESSERACT_TEST_EXPECTED_DRIVE_DPAPI_EXE"]=str(launcher)
        probe=b"drive-dpapi-isolated-frame-proof"
        status,ciphertext,diag=drive_helper_frame(env,"protect",len(probe),probe)
        assert status==0 and 32<len(ciphertext)<=8192 and ciphertext!=probe and not diag,"Protected frame did not return bounded ciphertext"
        status,clear,diag=drive_helper_frame(env,"unprotect",len(ciphertext),ciphertext)
        assert status==0 and clear==probe and not diag,"Protected frame did not reopen under CurrentUser"
        for invalid_length in (0,8193):
            status,output,_=drive_helper_frame(env,"protect",invalid_length)
            assert status!=0 and not output,"Malformed frame length was accepted"
        print("Windows CurrentUser DPAPI bounded frame, restart and no EOF dependency PASS")
    marker = data/".tesseract-prototype-workspace"
    marker.touch()
    modes=["quit","eof","kill-launcher","force"]
    if os.name!="nt":modes.append("kill-launcher-group")
    for mode in modes:
        for f in data.iterdir():
            if f != marker: f.unlink()
        with subprocess.Popen([launcher,"server",*common],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE,start_new_session=(mode=="kill-launcher-group"),env={**env,**({"IGNORE_QUIT":"1"} if mode=="force" else {})}) as p:
            until(lambda:(data/"pids").exists()); pids=json.loads((data/"pids").read_text())
            try:
                if os.name=="nt":
                    assert (data/"drive-dpapi-binding").read_text()=="launcher-owned","Windows supervisor did not override the wrong helper binding with its own path"
                if mode=="kill-launcher":p.kill() # leave stdin writer open to test independent watchdog
                elif mode=="kill-launcher-group":
                    # Popen created a fresh session and we have not waited/reaped this launcher.
                    assert p.poll() is None and os.getpgid(p.pid)==p.pid
                    os.killpg(p.pid,signal.SIGKILL)
                elif mode=="eof":p.stdin.close()
                else:p.stdin.write(b"QUIT\n");p.stdin.flush()
                status=p.wait(timeout=9);until(lambda:not any(map(alive,pids)))
                if mode not in ("force","kill-launcher","kill-launcher-group"):assert status==0
                if mode!="force" and not (os.name=="nt" and mode=="kill-launcher"):assert (data/"quit").is_file()
                print(mode, "PASS", status)
            finally:
                # Never signal a child using a PID read from a file. Fixtures have a
                # 13 s self-expiry if lifecycle containment itself is broken.
                if p.poll() is None:p.kill()
    result=subprocess.run([launcher,"mcp-stdio",*common],input=b'{"jsonrpc":"2.0"}\n',capture_output=True,env=env,timeout=5)
    assert result.returncode==0 and result.stdout==b'{"jsonrpc":"2.0"}\n',result
    if os.name=="nt":
        print("Windows supervisor bound its own Drive DPAPI helper in each fresh native process PASS")
    print("stdio bytes PASS")
    check_workspace_lock(launcher, root, data, env)
