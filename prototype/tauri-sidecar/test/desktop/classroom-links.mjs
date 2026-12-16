// Synthetic-only native Classroom link proof. Never invokes the real default browser.
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {promisify} from 'node:util';

const host = 'https://example.invalid/tesseract-fixture/';
export const fixtureLinks = {
  source: host+'reference?keep=a%2Bb&lang=th#section-2',
  markdown: host+'inline?kind=chapter#reading',
  practice: host+'trace.pcapng?download=1#capture',
};

async function until(label, fn, ms=8000) {
  const end = Date.now()+ms;
  do { const value=await fn(); if(value) return value; await sleep(50); }while(Date.now()<end);
  throw Error('Native Classroom link timed out: '+label);
}

// `click` must dispatch native input (W3C Element Click or CDP mouse input).
export async function probeClassroomLinks({execute, click, journal, pages}) {
  const source = '.classroom-reading__sources a[href="'+fixtureLinks.source+'"]';
  const inline = '.classroom-reading__article a[href="'+fixtureLinks.markdown+'"]';
  const labTab = '.classroom-reading__tabs a[href*="?tab=lab"]';
  const practice = '.classroom-lab__files a[href="'+fixtureLinks.practice+'"]';
  const expected = [];
  assert.deepEqual(await journal(), expected, 'Unexpected opener record before test click');
  const windows = await pages();
  assert.equal(windows.length, 1, 'Expected one owned WebView before clicking');
  const before = await execute(()=>location.href);
  await execute(()=>{
    document.querySelector('.classroom-reading__sources').open = true;
    window.__qaClassroomLinkEvent = null;
    document.addEventListener('click', e=>{
      const a=e.target instanceof Element ? e.target.closest('a') : null;
      if (a) window.__qaClassroomLinkEvent={href:a.getAttribute('href'), trusted:e.isTrusted};
    }, true);
  });

  // Scripted renderer clicks do not count as a learner's explicit activation.
  const synthetic = await execute(selector=>{
    const a=document.querySelector(selector);
    if(!a) throw Error('Missing Classroom reference anchor');
    a.click();
    return window.__qaClassroomLinkEvent;
  }, source);
  assert.deepEqual(synthetic, {href:fixtureLinks.source,trusted:false});
  await sleep(300);
  assert.deepEqual(await journal(), expected, 'Synthetic click reached OS opener');
  assert.equal(await execute(()=>location.href), before);

  async function check(selector, destination, current) {
    const anchor = await execute(s=>{
      const a=document.querySelector(s);
      return a ? {href:a.getAttribute('href'), visible:a.getClientRects().length>0} : null;
    }, selector);
    assert.deepEqual(anchor, {href:destination,visible:true});
    await click(selector);
    assert.deepEqual(await execute(()=>window.__qaClassroomLinkEvent), {href:destination,trusted:true});
    expected.push(destination);
    const observed=await until('trusted click reaches native opener',async()=>{
      const current=await journal();
      return current.length>=expected.length ? current : null;
    });
    assert.deepEqual(observed, expected, 'Opener must receive the exact URL once per click');
    assert.equal(await execute(()=>location.href), current, 'Native handoff changed the lesson URL');
    assert.deepEqual(await pages(), windows, 'A new embedded WebView opened instead of OS handoff');
  }
  await check(source, fixtureLinks.source, before);
  await check(inline, fixtureLinks.markdown, before);
  await click(labTab);
  const labUrl = new URL(before); labUrl.searchParams.set('tab','lab');
  await until('the learner can still open Lab internally',()=>execute((url,s)=>
    location.href===url && !!document.querySelector(s),labUrl.href,practice));
  await check(practice, fixtureLinks.practice, labUrl.href);
  await sleep(300);
  assert.deepEqual(await journal(), expected, 'Late duplicate native opener invocation');
  assert.deepEqual(await pages(), windows, 'Unexpected late embedded popup');
  return {references:true, inlineMarkdown:true, pcap:true, syntheticIgnored:true};
}

// Only call under the existing disposable HOME, XDG dirs and dbus-run-session.
// GIO resolves its normal HTTPS handler; that scratch handler records one argv
// and does not open a webpage, use network, or alter the host associations.
export async function prepareGioRecorder(scratch, env) {
  assert.equal(env.HOME, scratch);
  assert.equal(env.XDG_DATA_HOME,path.join(scratch,'xdg-data'));
  assert.equal(env.XDG_CONFIG_HOME,path.join(scratch,'config'));
  assert.ok(env.DBUS_SESSION_BUS_ADDRESS && !scratch.includes(':'), 'Isolated D-Bus/PATH required');
  const bin=path.join(scratch,'link-bin');
  const apps=path.join(env.XDG_DATA_HOME,'applications');
  const record=path.join(scratch,'gio-link-events.txt');
  await Promise.all([bin,apps,env.XDG_CONFIG_HOME].map(d=>fs.mkdir(d,{recursive:true})));
  const app='dev.tesseract.qa-links.desktop';
  await fs.writeFile(path.join(bin,'tesseract-qa-link-recorder'),
    '#!/bin/sh\n[ "$#" -eq 1 ] || exit 2\ncase "$1" in https://example.invalid/tesseract-fixture/*) ;; *) exit 2 ;; esac\nprintf "%s\\n" "$1" >> "$TESSERACT_QA_LINK_LOG"\n',
    {flag:'wx',mode:0o700});
  await fs.writeFile(path.join(apps,app),
    '[Desktop Entry]\nType=Application\nName=Tesseract ephemeral link recorder\nExec=/usr/bin/env tesseract-qa-link-recorder %u\nNoDisplay=true\nTerminal=false\nMimeType=x-scheme-handler/https;\n',
    {flag:'wx'});
  await fs.writeFile(path.join(env.XDG_CONFIG_HOME,'mimeapps.list'),
    '[Default Applications]\nx-scheme-handler/https='+app+';\n\n[Added Associations]\nx-scheme-handler/https='+app+';\n',
    {flag:'wx'});
  env.PATH=bin+path.delimiter+env.PATH;
  env.TESSERACT_QA_LINK_LOG=record;
  const gio = (...args)=>promisify(execFile)('/usr/bin/gio',args,{cwd:scratch,env,timeout:4000});
  const initial = await gio('mime','x-scheme-handler/https');
  assert.equal(initial.stdout.split(/\r?\n/)[0]?.trim().split(/\s+/).at(-1),app,
    'Refusing a test that would use the real default HTTPS browser');
  const control=host+'preflight?arg=one#exact';
  await gio('open',control);
  const read=async()=>{
    try { return (await fs.readFile(record,'utf8')).split('\n').filter(Boolean); }
    catch(e) { if(e.code==='ENOENT') return []; throw e; }
  };
  assert.deepEqual(await until('GIO resolves its isolated recorder',async()=>{
    const rows=await read(); return rows.length ? rows : null;
  }),[control]);
  return async()=>{
    const rows=await read();
    assert.equal(rows[0],control,'Lost isolated GIO preflight marker');
    return rows.slice(1);
  };
}
