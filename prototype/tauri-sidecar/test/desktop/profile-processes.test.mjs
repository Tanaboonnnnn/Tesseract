import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createWindowsCimReader } from './profile-processes.mjs';

const exe = 'verified-powershell-for-observer-fixture';
const script = 'owned roots only: fixture A and fixture B';
const deadline = (changes={}) => Object.assign(new Error('synthetic child timeout'), {
  killed:true, signal:'SIGTERM', code:null, stdout:'', stderr:'', ...changes,
});

function harness(responses) {
  const calls=[], reports=[], scanned=[];
  let time=0, liveChecks=0;
  const sample = createWindowsCimReader({
    execute: async (program,args,options) => {
      calls.push({program,args,options});
      const row=responses.shift();
      assert(row,'unexpected extra process-tree read');
      time+=row.ms;
      if (row.err) throw row.err;
      return {stdout:row.output ?? '[]'};
    },
    now: () => time,
    report: x => reports.push(x),
  });
  const observe={
    beforeRetry() { liveChecks++; },
    onAttemptStarted: (started, attempt) => scanned.push({started,attempt}),
  };
  return { sample, calls, reports, observe, scanned, liveChecks:()=>liveChecks };
}

test('one normal read, with the original timeout and no recovery reported',async()=>{
  const h=harness([{ms:2280, output:'[{"pid":1,"birth":"133000000000000000"}]'}]);
  assert.deepEqual(await h.sample(exe,script,h.observe),[{pid:1,birth:'133000000000000000'}]);
  assert.equal(h.calls.length,1);
  assert.equal(h.calls[0].options.timeout,12000);
  assert.deepEqual(h.reports,[]);
  assert.deepEqual(h.scanned,[{started:0,attempt:1}]);
});

test('an owned deadline reacquires once, unchanged script and fresh actual observation time',async()=>{
  const h=harness([{ms:12036,err:deadline()},{ms:2190,output:'[{"pid":1,"birth":"133000000000000001"}]'}]);
  assert.deepEqual(await h.sample(exe,script,h.observe),[{pid:1,birth:'133000000000000001'}]);
  assert.deepEqual(h.scanned,[{started:0,attempt:1},{started:12036,attempt:2}]);
  assert.equal(h.liveChecks(),1);
  assert.equal(h.calls.length,2);
  assert.deepEqual(h.calls[0],{program:exe,args:['-NoProfile','-NonInteractive','-Command',script],
    options:{windowsHide:true,timeout:12000,maxBuffer:256*1024}});
  assert.deepEqual(h.calls[1],{...h.calls[0],options:{...h.calls[0].options,timeout:18000}});
  assert.deepEqual(h.reports,[
    {phase:'owned-windows-cim',attempt:1,outcome:'deadline',elapsedMs:12036},
    {phase:'owned-windows-cim',attempt:2,outcome:'reply',elapsedMs:2190},
  ]);
});

test('no retry for an early SIGTERM, another kill/code, or partial diagnostic output',async()=>{
  const cases=[
    {ms:54,err:deadline()},
    {ms:11999,err:deadline()},
    {ms:12012,err:deadline({killed:false})},
    {ms:12012,err:deadline({signal:'SIGINT'})},
    {ms:12012,err:deadline({code:'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'})},
    {ms:12012,err:deadline({stdout:'partial'})},
    {ms:12012,err:deadline({stderr:'CIM error'})},
  ];
  for(const row of cases) {
    const h=harness([row]);
    await assert.rejects(h.sample(exe,script,h.observe), actual=>actual===row.err);
    assert.equal(h.calls.length,1);
    assert.equal(h.liveChecks(),0);
    assert.deepEqual(h.reports,[]);
  }
});

test('cannot retry unless exact owned roots and child handles still check live',async()=>{
  const h=harness([{ms:12036,err:deadline()}]);
  await assert.rejects(h.sample(exe,script,{...h.observe,beforeRetry(){ throw Error('owned handles changed'); }}), /owned handles changed/);
  assert.equal(h.calls.length,1);
  const absent=harness([{ms:12036,err:deadline()}]);
  await assert.rejects(absent.sample(exe,script),/no verified owned retry/);
  assert.equal(absent.calls.length,1);
});

test('finite recovery budget across the entire runtime profile, not each sample',async()=>{
  const h=harness([{ms:12036,err:deadline()},{ms:600},{ms:12050,err:deadline()}]);
  await h.sample(exe,script,h.observe);
  await assert.rejects(h.sample(exe,script,h.observe),/no verified owned retry/);
  assert.equal(h.calls.length,3);
  assert.equal(h.liveChecks(),1);
});

test('second separate deadline is reported and cannot start a third attempt',async()=>{
  const h=harness([{ms:12036,err:deadline()},{ms:18032,err:deadline()}]);
  await assert.rejects(h.sample(exe,script,h.observe),/retry exceeded its deadline/);
  assert.equal(h.calls.length,2);
  assert.deepEqual(h.reports.at(-1),{phase:'owned-windows-cim',attempt:2,outcome:'deadline',elapsedMs:18032});
});

test('missing or malformed samples are not retried, even after a deadline',async()=>{
  const h=harness([{ms:34,output:'{'}]);
  await assert.rejects(h.sample(exe,script,h.observe),SyntaxError);
  assert.equal(h.calls.length,1);
  assert.deepEqual(h.reports,[]);
  const empty=harness([{ms:34}]);
  assert.deepEqual(await empty.sample(exe,script,empty.observe),[]);
  assert.equal(empty.calls.length,1);
  const retryMalformed=harness([{ms:12036,err:deadline()},{ms:50,output:'invalid'}]);
  await assert.rejects(retryMalformed.sample(exe,script,retryMalformed.observe),SyntaxError);
  assert.equal(retryMalformed.calls.length,2);
  assert.deepEqual(retryMalformed.reports.map(x=>x.outcome),['deadline']);
});

test('invalid array, missing, nondecimal or duplicate identity is never accepted or retried',async()=>{
  const row={pid:1,birth:'133000000000000000'};
  const invalid=[{},[null],[{...row,pid:0}],[{...row,pid:'1'}],[{...row,birth:undefined}],
    [{...row,birth:133000000000000000}],[{...row,birth:'invalid'}],[row,row]];
  for (const value of invalid) {
    const h=harness([{ms:35,output:JSON.stringify(value)}]);
    await assert.rejects(h.sample(exe,script,h.observe),/process array|process identity/);
    assert.equal(h.calls.length,1);
    assert.deepEqual(h.reports,[]);
  }
  const h=harness([{ms:12036,err:deadline()},{ms:20,output:JSON.stringify([row,row])}]);
  await assert.rejects(h.sample(exe,script,h.observe),/process identity/);
  assert.equal(h.calls.length,2);
  assert.deepEqual(h.reports.map(x=>x.outcome),['deadline']);
});
