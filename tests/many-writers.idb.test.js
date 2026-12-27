'use strict';

// Several instances writing one database at once (`writers: 'many'`) over IndexedDB — fake-indexeddb here, a fresh
// factory and a BroadcastChannel stand-in per medium: a slot each (its own log over the shared object stores), a
// local write landed with its log group in one readwrite transaction at the rev it read, made again where another
// instance moved a record first, a unique value claimed in the set, the others heard over the channel. Then what is
// IndexedDB's own: two tabs — two engines over one IndexedDB database and one channel name — and an engine without
// a channel, which several instances cannot write.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { IDBFactory, IDBKeyRange } = require('fake-indexeddb');
const { createDatabase } = require('../src/all/all.js');
const { idbEngine } = require('../src/idb/idb.js');
const { runManyWriterTests } = require('./suites/many-writers.js');
const { createBroadcastChannels } = require('./utils/fake-port.js');
const { waitUntil } = require('./utils/mesh.js');

let n = 0;

// A medium of its own per test: an IndexedDB of its own and a channel bus of its own.
const medium = () => idbEngine({ indexedDB: new IDBFactory(), IDBKeyRange, channel: createBroadcastChannels() });

// Two tabs over one IndexedDB: an engine each — a connection each — over one factory and one channel name.
const tabs = () => {
  const factory = new IDBFactory();
  const Channel = createBroadcastChannels();
  return () => idbEngine({ indexedDB: factory, IDBKeyRange, channel: Channel, name: 'tabs' });
};

describe('Several writers (IndexedDB, fake-indexeddb)', () => {
  runManyWriterTests(medium);

  it('should let two tabs write one record at once and lose no update, each hearing the other over the channel', async (t) => {
    const tab = tabs();
    const path = `tabs-${++n}`;
    const open = async () => {
      const db = await createDatabase({ engine: tab(), path, logger: false, writers: { retries: 16 } });
      t.after(() => db.close().catch(() => {}));
      return db;
    };
    const a = await open();
    const b = await open();
    assert.notStrictEqual(a.stats().writers.slot, b.stats().writers.slot);
    const sid = await a.insert({ title: 'board' });
    await waitUntil(async () => (await b.get(sid)) !== null);
    const writes = [];
    for (let i = 0; i < 15; i++) {
      writes.push(a.inc(sid, 'votes', 1));
      writes.push(b.inc(sid, 'votes', 1));
    }
    await Promise.all(writes);
    await waitUntil(async () => (await a.get(sid))?.votes === 30 && (await b.get(sid))?.votes === 30);
    // Every instance's own log, every record the database's: a reopen of each slot reads its own ops alone.
    const total = a.stats().log.length + b.stats().log.length;
    assert.strictEqual(total, 31, 'the insert and thirty incs, each in the log of the slot that made it');
  });

  it('should refuse several writers over an engine without a channel: the others would never be heard', async () => {
    const engine = idbEngine({ indexedDB: new IDBFactory(), IDBKeyRange, channel: null });
    assert.strictEqual(engine.capabilities.concurrent, false);
    await assert.rejects(createDatabase({ engine, path: 'quiet', logger: false, writers: 'many' }), {
      name: 'ArgumentError',
      message: /capabilities\.concurrent/,
    });
  });
});
