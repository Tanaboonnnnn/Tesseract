// Test preload for the bundled SERVER CHILD ONLY. Never execute a real Tailscale
// binary (including an absolute Program Files path on Windows). No write verbs.
import childProcess from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename } from 'node:path';
import net from 'node:net';
import { promisify } from 'node:util';

const ledger = process.env.TEST_FUNNEL_LEDGER;
if (!ledger) throw Error('Missing test ledger');
const host = 'candidate.synthetic.ts.net';
const mount = '/tesseract-gemini', target = 'http://127.0.0.1:43821';
const prm = '/.well-known/oauth-protected-resource', as = '/.well-known/oauth-authorization-server';
const metadata = {
  TCP: {443: {HTTPS: true}}, AllowFunnel: {[host+':443']: true},
  Web: {[host+':443']: {Handlers: {
    [mount]: {Proxy: target}, [prm+mount+'/mcp']: {Proxy: target+prm+'/mcp'},
    [as+mount]: {Proxy: target+as},
  }}},
};
function blocked() {
  appendFileSync(ledger, 'unexpected-process\n');
  throw Error('Unexpected external subprocess in isolated test');
}
childProcess.execFile = blocked;
childProcess.execFile[promisify.custom] = async (file,args) => {
  if (!['tailscale','tailscale.exe'].includes(basename(file).toLowerCase())) return blocked();
  const command = JSON.stringify(args);
  let kind, response;
  if (command === '["status","--json"]') {
    kind = 'status'; response = {BackendState:'Running', Self:{DNSName:host+'.'}};
  } else if (command === '["funnel","status","--json"]') {
    kind = 'funnel-status'; response = metadata;
  } else return blocked();
  appendFileSync(ledger,kind+'\n');
  return {stdout:JSON.stringify(response),stderr:''};
};
// A change in subprocess mechanism must not turn a mock into a live command.
for (const name of ['spawn','exec','fork','execSync','spawnSync','execFileSync']) childProcess[name] = blocked;
// The tested server only needs to accept inbound requests. Neither a new
// provider integration nor a changed startup path should dial an external host.
function blockedEgress() {
  appendFileSync(ledger,'unexpected-network-request\n');
  throw Error('Outbound network call refused by isolated fixture');
}
globalThis.fetch = blockedEgress;
net.Socket.prototype.connect = blockedEgress;
syncBuiltinESMExports();
