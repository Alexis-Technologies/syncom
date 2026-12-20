'use strict';

// The reservations of the unique keys the storage checks, in the browser halves: the suite over the memory engine,
// over IndexedDB (fake-indexeddb) and over the files engine on OPFS (the mock) — where a reservation's file is named
// by a digest Web Crypto makes (src/crypto/digest.browser.js), not node:crypto.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { installBrowserGlobals, requireBrowserAll, prime } = require('./utils/browser-env.js');
// Before the suite and everything it loads: the shared modules resolve to the browser halves.
prime();
const { IDBFactory, IDBKeyRange } = require('fake-indexeddb');
const { idbEngine } = require('../src/idb/idb.js');
const { filesEngine } = require('../src/files/files.js');
const { runUniqueStorageTests } = require('./suites/unique-storage.js');

let n = 0;

describe('Unique reservations in the storage (browser halves)', () => {
  let env = null;
  const deps = { createDatabase: null, memoryEngine: null };
  before(() => {
    env = installBrowserGlobals();
    const browser = requireBrowserAll();
    deps.createDatabase = browser.createDatabase;
    deps.memoryEngine = browser.memoryEngine;
  });
  after(() => env.uninstall());

  it('should run over the browser halves', () => {
    assert.strictEqual(require('../src/fsi.js'), require('../src/fsi.browser.js'));
    assert.strictEqual(require('../src/crypto/digest.js'), require('../src/crypto/digest.browser.js'));
  });

  describe('over the memory engine', () => {
    runUniqueStorageTests(() => ({ engine: deps.memoryEngine(), path: `bm-${++n}` }), deps);
  });
  describe('over IndexedDB', () => {
    runUniqueStorageTests(
      () => ({ engine: idbEngine({ indexedDB: new IDBFactory(), IDBKeyRange, channel: null }), path: `bi-${++n}` }),
      deps,
    );
  });
  describe('over the files engine on OPFS', () => {
    runUniqueStorageTests(() => ({ engine: filesEngine(require('../src/fsi.js')), path: `bf-${++n}` }), deps);
  });
});
