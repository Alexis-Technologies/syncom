'use strict';

// The browser barrel is what `browser.js` (and therefore every bundler that
// honours the `browser` condition) resolves to. Loading it under the OPFS +
// WebCrypto mocks proves the browser halves are wired together at all — the
// node barrel passing says nothing about this one.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { webcrypto } = require('node:crypto');
const { installMockOpfs } = require('./utils/mock-opfs.js');

describe('browser barrel', () => {
  let opfs = null;
  let prevCrypto = null;
  let browser = null;
  let node = null;
  before(() => {
    opfs = installMockOpfs();

    prevCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    Object.defineProperty(globalThis, 'crypto', {
      value: webcrypto,
      configurable: true,
      writable: true,
      enumerable: true,
    });

    if (typeof globalThis.btoa !== 'function') {
      globalThis.btoa = (s) => Buffer.from(s, 'latin1').toString('base64');
    }
    if (typeof globalThis.atob !== 'function') {
      globalThis.atob = (s) => Buffer.from(s, 'base64').toString('latin1');
    }

    browser = require('../src/index.browser.js');
    node = require('../src/index.js');
  });
  after(() => opfs.uninstall());
  after(() => {
    if (prevCrypto) Object.defineProperty(globalThis, 'crypto', prevCrypto);
    else delete globalThis.crypto;
  });

  // The files engine and the platform's backend, which @alexify/syncom/fs exports on both.
  const FILES = ['read', 'write', 'exists', 'remove', 'list', 'defaultFsi', 'filesEngine'];

  it('should export the names of the node barrel but the files engine and its backend, which /fs has', () => {
    const shared = Object.keys(node).filter((name) => !FILES.includes(name));
    assert.deepStrictEqual(Object.keys(browser).sort(), shared.sort());
    for (const name of FILES) assert.notStrictEqual(node[name], undefined, name);
  });

  it('should have the files engine over the platform’s backend in /fs: node:fs with its optional functions here', () => {
    const fs = require('../src/fs/fs.js');
    for (const name of FILES) assert.strictEqual(node[name], fs[name], name);
    assert.deepStrictEqual(Object.keys(fs.defaultFsi), Object.keys(require('../src/fsi.js')));
    assert.strictEqual(fs.defaultFsi.read, fs.read);
    assert.strictEqual(typeof fs.defaultFsi.sync, 'function');
    assert.strictEqual(fs.filesEngine().fsi, fs.defaultFsi);
  });

  it('should share the crdt half, not duplicate it; contracts are a subpath, not here', () => {
    assert.strictEqual(browser.diff, node.diff);
    assert.strictEqual(browser.merge, node.merge);
    assert.strictEqual(browser.apply, node.apply);
    assert.strictEqual('SmartContract' in browser, false);
    assert.strictEqual('DataReader' in node, false);
  });

  it('should share the log and the fold of an op: one engine in both halves', () => {
    assert.strictEqual(browser.OpLog, node.OpLog);
    assert.strictEqual(browser.applyOp, node.applyOp);
  });
});
