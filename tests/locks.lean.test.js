'use strict';

// The named locks over the lean core with the plugin given by hand — `locks` alone, none of what /all brings beside
// it: the whole suite over the memory engine (tests/suites/locks.js). The runs over /all and over every other
// medium are tests/locks.test.js.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const core = require('../index.js');
const { memoryEngine } = require('../src/memory/engine.js');
const { locks } = require('../src/locks/locks.js');
const { runLockTests } = require('./suites/locks.js');

let n = 0;
const stealKv = async (raw, name) => raw.kv.remove('locks', name);

describe('Named locks (lean core, the plugin by hand)', () => {
  runLockTests(() => ({ engine: memoryEngine(), path: `lean-${++n}`, steal: stealKv }), {
    createDatabase: core.createDatabase,
    locks,
  });

  it('should say the plugin is missing where a database has none, and need no other plugin where it has it', async (t) => {
    const bare = await core.createDatabase({ engine: memoryEngine(), path: 'bare', logger: false });
    t.after(() => bare.close());
    assert.throws(() => bare.locks, { code: 'ALX_ERR_PLUGIN_MISSING' });
    const db = await core.createDatabase({ engine: memoryEngine(), path: 'lean', logger: false, plugins: [locks] });
    t.after(() => db.close());
    assert.deepStrictEqual(db.stats().plugins, ['locks']);
    assert.ok((await db.locks.request('job', (lock) => lock.token)) > 0);
  });
});
