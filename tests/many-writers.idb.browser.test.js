'use strict';

// Several writers over IndexedDB in the browser halves: a slot and the maintenance lock are Web Locks
// (`syncom:lock:` and `[path, '@slot.<n>']` as JSON — held by the tab, let go of with it, never lapsing), the grants
// counted in the `locks` kv namespace, and the many-writers suite over the engine with fake-indexeddb.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { installBrowserGlobals, requireBrowserAll, prime } = require('./utils/browser-env.js');
// Before the suite and everything it loads: the shared modules resolve to the browser halves.
prime();
const { createDatabase } = requireBrowserAll();
const { IDBFactory, IDBKeyRange } = require('fake-indexeddb');
const { idbEngine } = require('../src/idb/idb.js');
const { runManyWriterTests } = require('./suites/many-writers.js');
const { createBroadcastChannels } = require('./utils/fake-port.js');

const medium = () => idbEngine({ indexedDB: new IDBFactory(), IDBKeyRange, channel: createBroadcastChannels() });

describe('Several writers (IndexedDB, browser halves)', () => {
  let env = null;
  before(() => {
    env = installBrowserGlobals();
  });
  after(() => env.uninstall());

  it('should run over the browser halves', () => {
    assert.strictEqual(require('../src/runtime.js'), require('../src/runtime.browser.js'));
  });

  it('should hold a slot as a Web Lock of the tab, its grants counted in the kv and no lock key beside them', async (t) => {
    const engine = medium();
    const a = await createDatabase({ engine, path: 'tabs', logger: false, writers: 'many' });
    t.after(() => a.close().catch(() => {}));
    const b = await createDatabase({ engine, path: 'tabs', logger: false, writers: 'many' });
    t.after(() => b.close().catch(() => {}));
    const held = globalThis.navigator.locks.held();
    for (const slot of [a.stats().writers.slot, b.stats().writers.slot]) {
      assert.ok(held.includes(`syncom:lock:${JSON.stringify(['tabs', `@slot.${slot}`])}`), `slot ${slot}`);
    }
    const raw = await engine.open('tabs');
    const keys = await raw.kv.list('locks');
    assert.deepStrictEqual(
      keys.filter((key) => key.startsWith('@slot.')),
      ['@slot.0~gen', '@slot.1~gen'],
      'the Web Lock is the lock: the count alone in the kv',
    );
    await a.close();
    assert.ok(!globalThis.navigator.locks.held().includes(`syncom:lock:${JSON.stringify(['tabs', '@slot.0'])}`));
    const again = await createDatabase({ engine, path: 'tabs', logger: false, writers: 'many' });
    t.after(() => again.close().catch(() => {}));
    assert.strictEqual(again.stats().writers.slot, '0', 'the slot let go of with the instance, taken again');
  });

  describe('the suite', () => {
    runManyWriterTests(medium);
  });
});
