import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

const source = fs.readFileSync(new URL("../src-tauri/src/reference-handoff.js", import.meta.url), "utf8");
const origin = "http://127.0.0.1:24320";
const bridge = "/.tesseract/open-reference/synthetic-session";

class MouseEvent {
  constructor({isTrusted = true, type = "click", button = 0, defaultPrevented = false, nodes = []} = {}) {
    Object.assign(this, {isTrusted, type, button, defaultPrevented, nodes});
  }
  composedPath() { return this.nodes; }
}

class HTMLAnchorElement {
  constructor(href, marked = true) { Object.assign(this, {href, marked}); }
  hasAttribute(key) { return key === "data-tesseract-reference" && this.marked; }
}

function setup({documentOrigin = origin, child = false} = {}) {
  const requests = [];
  const window = {location: {origin: documentOrigin, assign: request => requests.push(request)}};
  window.top = child ? {} : window;
  vm.runInNewContext("(" + source + ")(origin, bridge)", {window, origin, bridge, URL, MouseEvent, HTMLAnchorElement});
  return {open: window.__tesseractOpenReference, requests};
}

test("native app sends exactly one encoded citation path for a trusted activation", () => {
  const {open, requests} = setup();
  const href = "https://example.invalid/reference?q=a%20b&page=2#section";
  assert.equal(open(new MouseEvent({nodes: [{}, new HTMLAnchorElement(href)]})), true);
  assert.deepEqual(requests, [bridge + "#url=" + encodeURIComponent(href)]);
});

test("middle-button activation works; right-button and non-click events do not", () => {
  const {open, requests} = setup();
  const href = "http://example.invalid:8080/reference";
  const nodes = [new HTMLAnchorElement(href)];
  assert.equal(open(new MouseEvent({type: "auxclick", button: 1, nodes})), true);
  assert.equal(open(new MouseEvent({type: "auxclick", button: 2, nodes})), false);
  assert.equal(open(new MouseEvent({type: "keydown", nodes})), false);
  assert.deepEqual(requests, [bridge + "#url=" + encodeURIComponent(href)]);
});

test("script events, unmarked anchors, non-web destinations, credentials and workspace loopback are denied", () => {
  const {open, requests} = setup();
  const valid = new HTMLAnchorElement("https://example.invalid/reference");
  assert.equal(open({isTrusted: true}), false);
  assert.equal(open(new MouseEvent({isTrusted: false, nodes: [valid]})), false);
  assert.equal(open(new MouseEvent({defaultPrevented: true, nodes: [valid]})), false);
  assert.equal(open(new MouseEvent({nodes: [new HTMLAnchorElement(valid.href, false)]})), false);
  for (const href of ["javascript:void(0)", "data:text/plain,synthetic", "file:///tmp/synthetic",
                      "https://user:secret@example.invalid/reference", origin + "/api/session"]) {
    assert.equal(open(new MouseEvent({nodes: [new HTMLAnchorElement(href)]})), false);
  }
  assert.deepEqual(requests, []);
});

test("bridge is not exposed to child documents or another origin", () => {
  assert.equal(setup({child: true}).open, undefined);
  assert.equal(setup({documentOrigin: "https://example.invalid"}).open, undefined);
});
