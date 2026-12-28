'use strict';

// Files land at once here (`defer: 0`): what these tests read of the disk is the engine's, not the window's — the window has tests of its own (storage.defer, storage.group).

// The collections suite over the lean core with the plugins given by hand —
// `schema` and `query` first, then what the suite's records and peers need
// (text, tree, sync, encryption; no signing: the node ids are UUIDs).

const { describe } = require('node:test');
const assert = require('node:assert/strict');
const core = require('../index.js');
const { memory } = require('../src/memory/memory.js');
const { query } = require('../src/query/query.js');
const { schema } = require('../src/schema/schema.js');
const { text } = require('../src/text/text.js');
const { tree } = require('../src/tree/tree.js');
const { sync } = require('../src/sync/sync.js');
const { host } = require('../src/host/host.js');
const { encryption } = require('../src/encryption/encryption.js');
const { runCollectionTests } = require('./suites/collections.js');

describe('Collections (lean core, plugins by hand)', () => {
  const fsi = memory();
  let n = 0;
  const paths = new Map();
  runCollectionTests(assert, async (t, name, options = {}) => {
    const key = `${t.name}:${name}`;
    if (!paths.has(key)) paths.set(key, `collections-${n++}-${name}`);
    const plugins = [schema, query, text, tree, sync, host, encryption];
    const storage = await core.createDatabase({
      defer: 0,
      path: paths.get(key),
      fsi,
      logger: false,
      plugins,
      ...options,
    });
    t.after(() => storage.close().catch(() => {}));
    return storage;
  });
});
