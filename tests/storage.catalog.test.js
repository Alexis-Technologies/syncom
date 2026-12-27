'use strict';

// Files land at once here (`defer: 0`): what these tests read of the disk is the engine's, not the window's — the window has tests of its own (storage.defer, storage.group).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const syncom = require('../src/all/all.js');
const { waitUntil } = require('./utils/mesh.js');
const { turn } = require('./utils/clock.js');
const { createTemp, cleanupTemp } = require('./utils/temp.js');
const { runCatalogTests } = require('./suites/catalog.js');

describe('Catalog (node)', () => {
  // The same name within one test reopens the same directory.
  const dirs = new Map();
  runCatalogTests(assert, async (t2, name, options = {}) => {
    const key = `${t2.name}:${name}`;
    let dir = dirs.get(key);
    if (!dir) {
      dir = await createTemp();
      dirs.set(key, dir);
      t2.after(() => cleanupTemp(dir));
    }
    const storage = await syncom.createDatabase({ defer: 0, path: dir, logger: false, ...options });
    t2.after(() => storage.close().catch(() => {}));
    return storage;
  });

  it('should save a record’s row once through a rows store, however its landing goes, and count none on a follower', async (t) => {
    // The rows the engine's catalog store is handed to write, counted — under the deferred window, which holds a
    // record before it lands: its row was counted at the hold and again at the landing, and written twice where a
    // save came between, once without its `_id` (1.65 writes an insert).
    const inner = syncom.memoryEngine();
    let written = 0;
    const engine = {
      ...inner,
      open: async (path, options) => {
        const db = await inner.open(path, options);
        const save = (indexes, stamp, rows) => {
          written += rows.whole ? rows.all().length : rows.changed.size;
          return db.catalog.save(indexes, stamp, rows);
        };
        return { ...db, catalog: { ...db.catalog, save } };
      },
    };
    const count = 2000;
    const db = await syncom.createDatabase({ engine, path: 'rows-once', logger: false, catalog: { flushEvery: 50 } });
    t.after(() => db.close().catch(() => {}));
    for (let i = 0; i < count; i++) {
      await db.insert({ n: i });
      // The window lands as it goes, and a save comes between a hold and its landing.
      if (i % 25 === 0) await turn(1);
    }
    const follower = await syncom.createDatabase({ engine, path: 'rows-once', logger: false, readOnly: true });
    t.after(() => follower.close().catch(() => {}));
    const late = await db.insert({ n: -1 });
    await waitUntil(() => follower.hasRecord(late));
    assert.strictEqual(follower.stats().catalog.dirty, 0, 'a follower’s reading is never saved, nor counted');
    await db.close();
    assert.strictEqual(written, count + 1, 'each row written once');
  });
});
