'use strict';

// Files land at once here (`defer: 0`): what these tests read of the disk is the engine's, not the window's — the window has tests of its own (storage.defer, storage.group).

// The convergence properties over the lean core with the blocks registered
// by hand — `createDatabase({ plugins: [text, tree, signing, sync, host, versions] })` from
// the root, no chain, no sealing — the way an application that picks its blocks opens a
// storage. The same suite as the `/all` wrappers run: the registry changes
// nothing of what converges.

const { describe, before } = require('node:test');
const assert = require('node:assert/strict');
const core = require('../index.js');
const { text } = require('../src/text/text.js');
const { tree } = require('../src/tree/tree.js');
const { signing } = require('../src/signing/signing.js');
const { sync } = require('../src/sync/sync.js');
const { host } = require('../src/host/host.js');
const { versions } = require('../src/versions/versions.js');
const { runSyncEngineTests } = require('./suites/sync-engine.js');
const { memory } = require('../src/memory/memory.js');

describe('Sync engine (lean core, plugins by hand)', () => {
  let fsi = null;
  before(() => {
    fsi = memory();
  });
  let n = 0;
  const paths = new Map();
  runSyncEngineTests(assert, async (t2, name, options = {}) => {
    const key = `${t2.name}:${name}`;
    if (!paths.has(key)) paths.set(key, `lean-${n++}-${name}`);
    const storage = await core.createDatabase({
      defer: 0,
      path: paths.get(key),
      fsi,
      logger: false,
      plugins: [text, tree, signing, sync, host, versions],
      ...options,
    });
    t2.after(() => storage.close().catch(() => {}));
    return storage;
  });
});
