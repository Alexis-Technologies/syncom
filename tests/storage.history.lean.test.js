'use strict';

// Files land at once here (`defer: 0`): what these tests read of the disk is the engine's, not the window's — the window has tests of its own (storage.defer, storage.group).

// The History suite over the lean core with the plugins given by hand —
// `versions` first, then what the suite's records and peers need (text,
// tree, sync, encryption, chain, schema, query; no signing: the node ids are
// UUIDs).

const { describe } = require('node:test');
const assert = require('node:assert/strict');
const core = require('../index.js');
const { memory } = require('../src/memory/memory.js');
const { versions } = require('../src/versions/versions.js');
const { text } = require('../src/text/text.js');
const { tree } = require('../src/tree/tree.js');
const { sync } = require('../src/sync/sync.js');
const { host } = require('../src/host/host.js');
const { encryption } = require('../src/encryption/encryption.js');
const { chain } = require('../src/chain/chain.js');
const { schema } = require('../src/schema/schema.js');
const { query } = require('../src/query/query.js');
const { runHistoryTests } = require('./suites/history.js');

describe('History (lean core, plugins by hand)', () => {
  const fsi = memory();
  let n = 0;
  const paths = new Map();
  runHistoryTests(assert, async (t2, name, options = {}) => {
    const key = `${t2.name}:${name}`;
    if (!paths.has(key)) paths.set(key, `history-${n++}-${name}`);
    const plugins = [versions, text, tree, sync, host, encryption, chain, schema, query];
    const storage = await core.createDatabase({
      defer: 0,
      path: paths.get(key),
      fsi,
      logger: false,
      plugins,
      ...options,
    });
    t2.after(() => storage.close().catch(() => {}));
    return storage;
  });
});
