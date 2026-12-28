'use strict';

// The sync of ops as a block: without `@alexify/syncom/sync` the storage has
// no manager.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const core = require('../index.js');
const { memory } = require('../src/memory/memory.js');
const { sync } = require('../src/sync/sync.js');

describe('sync as a plugin', () => {
  it('should make storage.sync PLUGIN_MISSING without the plugin', async (t2) => {
    const storage = await core.createDatabase({ path: 'a', fsi: memory(), logger: false });
    t2.after(() => storage.close());
    assert.throws(() => storage.sync, {
      name: 'DataError',
      code: 'ALX_ERR_PLUGIN_MISSING',
      message: "storage.sync needs the sync plugin: createDatabase({ plugins: [sync] }) from '@alexify/syncom/sync'",
    });
    assert.deepStrictEqual(storage.plugins, []);
  });

  it('should give the storage its manager with the plugin, built once the log is open', async (t2) => {
    const fsi = memory();
    const storage = await core.createDatabase({
      path: 'managed',
      fsi,
      logger: false,
      plugins: [sync],
      sync: { autoStart: false },
    });
    t2.after(() => storage.close());
    assert.deepStrictEqual([storage.plugins, storage.kinds], [['sync'], []]);
    assert.strictEqual(storage.sync.storage, storage);
    assert.strictEqual(storage.sync.started, false);
    assert.strictEqual(storage.sync.pendingOps(), 0);
    assert.deepStrictEqual(storage.sync.listNodes(), []);
    assert.strictEqual(typeof storage.sync.addNode, 'function');
    assert.deepStrictEqual(storage.sync.peers(), []);
  });
});
