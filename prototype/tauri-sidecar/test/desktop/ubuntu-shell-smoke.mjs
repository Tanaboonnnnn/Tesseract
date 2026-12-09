// Run under Xvfb and an isolated session bus. No customer profile or remote integrations.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn, execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createServer, connect} from 'node:net';
import {setTimeout as sleep} from 'node:timers/promises';
const exec = promisify(execFile);
assert.equal(process.platform, 'linux');
assert(process.env.DISPLAY, 'Must run under Xvfb');
const native = fileURLToPath(new URL('../../src-tauri/target/debug/tesseract-prototype', import.meta.url));
const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'tesseract desktop ไทย '));
const data = path.join(scratch, 'workspace ทดสอบ');
const profile = path.join(scratch, 'profile ทดสอบ');
const empty = path.join(scratch, 'empty-path');
let child, exited;
let logs='';
const deadline = async (fn, ms) => {
  const start = Date.now();
  for (;;) {
    const result = await fn();
    if (result) return result;
    assert(Date.now() - start < ms, 'Timed out: '+logs);
    await sleep(100);
  }
};
try {
  const runDir = path.join(scratch, 'run');
  await fs.mkdir(empty);
  await fs.mkdir(runDir,{mode:0o700});
  const reserve = createServer();
  await new Promise((ok, fail) => reserve.once('error', fail).listen(0, '127.0.0.1', ok));
  const port = reserve.address().port;
  await new Promise(resolve => reserve.close(resolve));
  const url = 'http://127.0.0.1:'+port;
  const env = {PATH:empty, HOME:scratch, XDG_CONFIG_HOME:scratch, XDG_DATA_HOME:scratch, XDG_CACHE_HOME:scratch,
    DISPLAY:process.env.DISPLAY, XAUTHORITY:process.env.XAUTHORITY,
    DBUS_SESSION_BUS_ADDRESS:process.env.DBUS_SESSION_BUS_ADDRESS, XDG_RUNTIME_DIR:runDir, LANG:'C.UTF-8',
    LIBGL_ALWAYS_SOFTWARE:'1', WEBKIT_DISABLE_DMABUF_RENDERER:'1'};
  for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
  child = spawn(native, ['--data', data, '--profile-dir',profile,'--port',String(port)], {
    cwd:scratch, env, stdio:['ignore','ignore','pipe'],
  });
  child.stderr.on('data', data => {logs = (logs + data).slice(-6000);});
  exited = new Promise((ok, fail) => {child.once('error', fail); child.once('exit', (code,signal) => ok({code,signal}));});
  exited.catch(()=>{});
  await deadline(async () => {
    assert.equal(child.exitCode,null, 'Shell exited before window: '+logs);
    assert.equal(child.signalCode,null, 'Shell terminated before window: '+logs);
    if (!/verified_session_ms=\d+/.test(logs)) return false;
    const result = await exec('/usr/bin/xwininfo', ['-root','-tree'], {timeout:2500});
    return /"Tesseract(?: Prototype)?"/.test(result.stdout);
  }, 30000);
  const ctl = await fetch(url+'/api/session',{signal:AbortSignal.timeout(3000),redirect:'error'});
  assert.equal(ctl.status,200);
  const session = await ctl.json();
  assert.match(session.desktop.launchId,/^[0-9a-f-]{36}$/i);
  const page = await fetch(url+'/',{signal:AbortSignal.timeout(3000)});
  assert.equal(page.status,200);
  assert.match(await page.text(), /<script[^>]+type="module"/);
  assert(child.kill('SIGKILL'), 'Failed to signal owned shell');
  assert.equal((await exited).signal,'SIGKILL');
  await deadline(() => new Promise(resolve => {
    const probe = connect(port, '127.0.0.1');
    probe.once('connect', () => {probe.destroy(); resolve(false);});
    probe.once('error', err => resolve(err.code === 'ECONNREFUSED'));
    probe.setTimeout(600, () => {probe.destroy(); resolve(false);});
  }), 8000);
  console.log('PASS Ubuntu native WebKitGTK window, verified backend, and owned shell crash release', logs.match(/verified_session_ms=\d+/)?.[0]);
} finally {
  if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  await exited?.catch(()=>{});
  await fs.rm(scratch,{recursive:true,force:true,maxRetries:4});
}
