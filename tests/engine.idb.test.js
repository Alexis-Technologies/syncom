'use strict';

// The engine over IndexedDB (fake-indexeddb under Node): the contract suite,
// what a write costs the medium, a reopen, another instance's writes heard
// through the channel, and a database over it.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { IDBFactory, IDBKeyRange, IDBDatabase } = require('fake-indexeddb');
const { createDatabase } = require('../src/all/all.js');
const { idbEngine } = require('../src/idb/idb.js');
const { runEngineTests, stored } = require('./suites/engine.js');
const { runBlobStreamTests, bytesOf, pattern } = require('./suites/blobs.js');

let n = 0;
const vroot = async () => `/idb-${++n}`;
// One factory per engine, so the suite's databases never meet another test's.
const fresh = (options = {}) => idbEngine({ indexedDB: new IDBFactory(), IDBKeyRange, channel: null, ...options });

// How many readwrite transactions the engine opens while `fn` runs (a read is a transaction too, not a write).
const transactions = async (fn) => {
  const original = IDBDatabase.prototype.transaction;
  let count = 0;
  IDBDatabase.prototype.transaction = function (...args) {
    if (args[1] === 'readwrite') count++;
    return original.apply(this, args);
  };
  try {
    await fn();
  } finally {
    IDBDatabase.prototype.transaction = original;
  }
  return count;
};

// Every row of a store of the IndexedDB database `name`, read past the engine.
const rowsOf = (factory, name, store) =>
  new Promise((resolve, reject) => {
    const opening = factory.open(name);
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => {
      const db = opening.result;
      const reading = db.transaction([store], 'readonly').objectStore(store).getAll();
      reading.onerror = () => reject(reading.error);
      reading.onsuccess = () => {
        db.close();
        resolve(reading.result);
      };
    };
  });

describe('IndexedDB engine', () => {
  runEngineTests({ create: fresh, root: vroot });

  describe('the stream members of its blobs, in parts of a mebibyte', () => {
    runBlobStreamTests({ open: async () => (await fresh().open(await vroot())).blobs, ages: 1024 * 1024 + 1 });
  });

  it('should keep a blob as a head row and its bytes as rows of blobParts under the head’s id, a path its own, all of a path gone with remove(path)', async () => {
    const factory = new IDBFactory();
    const engine = idbEngine({ indexedDB: factory, IDBKeyRange, channel: null, name: 'parts' });
    const one = await engine.open('/one');
    const two = await engine.open('/two');
    const a = 'a'.repeat(64);
    const whole = pattern(2_500_000);
    await one.blobs.put(a, whole);
    await two.blobs.put(a, pattern(10, 5));
    const heads = await rowsOf(factory, 'parts', 'blobs');
    assert.deepStrictEqual(
      heads.map((row) => [row.p, row.digest, row.size, row.count]),
      [
        ['/one', a, 2_500_000, 3],
        ['/two', a, 10, 1],
      ],
    );
    const parts = await rowsOf(factory, 'parts', 'blobParts');
    assert.deepStrictEqual(
      parts.map((row) => [row.p, row.id, row.n, row.bytes.length]).sort(),
      [
        ['/one', heads[0].id, 0, 1024 * 1024],
        ['/one', heads[0].id, 1, 1024 * 1024],
        ['/one', heads[0].id, 2, 2_500_000 - 2 * 1024 * 1024],
        ['/two', heads[1].id, 0, 10],
      ].sort(),
    );
    assert.notStrictEqual(heads[0].id, a, 'never under the digest');
    // A session lays rows no head names; its abort takes them, and so does the engine's remove of the path.
    const session = await one.blobs.write();
    await session.write(pattern(1024 * 1024 + 5));
    assert.strictEqual((await rowsOf(factory, 'parts', 'blobParts')).length, 5);
    assert.deepStrictEqual(await one.blobs.list(), [a]);
    await session.abort();
    assert.strictEqual((await rowsOf(factory, 'parts', 'blobParts')).length, 4);
    assert.deepStrictEqual(await bytesOf(await one.blobs.read(a, { start: 1024 * 1024 - 2, end: 1024 * 1024 + 2 })), [
      ...whole.subarray(1024 * 1024 - 2, 1024 * 1024 + 2),
    ]);
    await engine.remove('/one');
    assert.deepStrictEqual(
      (await rowsOf(factory, 'parts', 'blobs')).map((row) => row.p),
      ['/two'],
    );
    assert.deepStrictEqual(
      (await rowsOf(factory, 'parts', 'blobParts')).map((row) => row.p),
      ['/two'],
    );
    assert.deepStrictEqual([...(await two.blobs.get(a))], [...pattern(10, 5)]);
    await engine.close();
  });

  it('should report its capabilities and names: atomic write sets, exclusive create, a channel where the platform has one', () => {
    const engine = fresh();
    assert.strictEqual(engine.name, 'idb');
    assert.strictEqual(engine.capabilities.atomicBatch, true);
    assert.strictEqual(engine.capabilities.exclusiveCreate, true);
    assert.strictEqual(engine.capabilities.changeStream, false, 'channel: null');
    assert.strictEqual(fresh({ channel: BroadcastChannel }).capabilities.changeStream, true);
    assert.throws(() => idbEngine({ indexedDB: null, IDBKeyRange }), {
      name: 'ArgumentError',
      message: /no indexedDB/,
    });
    assert.throws(() => idbEngine({ indexedDB: new IDBFactory(), IDBKeyRange: null }), {
      name: 'ArgumentError',
      message: /no IDBKeyRange/,
    });
  });

  it('should make a write set ONE transaction and a database’s write cost two (the log group, the landing)', async () => {
    const engine = fresh();
    const db = await engine.open('/one');
    // The connection and its upgrade first: what is counted is the write's own.
    await db.kv.has('', 'warm');
    const count = await transactions(() =>
      db.write({
        records: [
          { sid: 'a', stored: stored({ n: 1 }), pieces: { put: [['a~1.json', '{}']] } },
          { sid: 'b', stored: stored({ n: 2 }) },
        ],
        kv: { put: [['blockchain', 'h.json', '{}', undefined]] },
        copies: { put: [['v1', 'a', '{}']] },
      }),
    );
    assert.strictEqual(count, 1);
    const database = await createDatabase({
      path: '/app',
      engine,
      logger: false,
      defer: 0,
      lock: false,
      chain: false,
    });
    const perWrite = await transactions(() => database.insert({ title: 'x' }));
    assert.strictEqual(perWrite, 2, 'the log group and the landing (an insert reads once besides: is the sid free)');
    const perTransaction = await transactions(() =>
      database.transact(async (tx) => {
        for (let i = 0; i < 50; i++) await tx.insert({ n: i });
      }),
    );
    assert.strictEqual(perTransaction, 2, 'fifty records: the same two');
    await database.close();
    // With the chain on, the block and its tail ride in the landing's write set: still two.
    const chained = await createDatabase({ path: '/chained', engine, logger: false, defer: 0, lock: false });
    await chained.insert({ title: 'warm' });
    const withChain = await transactions(() => chained.insert({ title: 'x' }));
    assert.strictEqual(withChain, 2, 'the chain block and its tail ride in the landing');
    assert.strictEqual(await chained.validate(), true);
    await chained.close();
    await engine.close();
  });

  it('should keep a database over the engine through a reopen and the engine’s close, take it with remove(path) and the IndexedDB database with destroy()', async () => {
    const factory = new IDBFactory();
    const engine = idbEngine({ indexedDB: factory, IDBKeyRange, channel: null, name: 'app' });
    const options = { path: 'store', engine, logger: false, defer: 0, lock: false };
    const db = await createDatabase(options);
    const id = await db.insert({ title: 'Draft' });
    await db.push(id, 'body', 'y'.repeat(3000));
    await db.tag('v1');
    await db.update(id, { title: 'Final' });
    await db.close();
    await engine.close();
    const again = await createDatabase(options);
    assert.strictEqual(again.nodeId, db.nodeId);
    assert.deepStrictEqual((await again.get(id)).title, 'Final');
    assert.strictEqual((await again.get(id)).body.length, 3000);
    assert.deepStrictEqual((await again.at('v1').get(id)).title, 'Draft');
    assert.strictEqual(await again.validate(), true, 'the chain reads back');
    await again.close();
    await engine.remove('store');
    const empty = await createDatabase(options);
    assert.deepStrictEqual(await empty.list(), []);
    await empty.close();
    await engine.destroy();
    const names = await factory.databases();
    assert.strictEqual(
      names.some((entry) => entry.name === 'app'),
      false,
    );
  });

  it('should let another instance over the same database hear a write set and a log group, never its own', async () => {
    const factory = new IDBFactory();
    const a = idbEngine({ indexedDB: factory, IDBKeyRange, name: 'shared' });
    const b = idbEngine({ indexedDB: factory, IDBKeyRange, name: 'shared' });
    const other = idbEngine({ indexedDB: factory, IDBKeyRange, name: 'other' });
    const heard = [];
    const own = [];
    const dbA = await a.open('/p');
    const dbB = await b.open('/p');
    const dbOther = await other.open('/p');
    const stop = dbB.changes.subscribe((message) => heard.push(message));
    const stopOwn = dbA.changes.subscribe((message) => own.push(message));
    await dbA.write({ records: [{ sid: 'r', stored: stored({}) }] });
    await dbA.log.append([{ seq: 1, op: { type: 'write', sid: 'r' } }], null, { first: 1, last: 1, onFail() {} });
    await dbOther.write({ records: [{ sid: 'elsewhere', stored: stored({}) }] });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepStrictEqual(
      heard.map((m) => ({ p: m.p, records: m.records, log: m.log })),
      [
        { p: '/p', records: ['r'], log: undefined },
        { p: '/p', records: undefined, log: [1, 1] },
      ],
    );
    assert.deepStrictEqual(own, [], 'an instance never hears itself');
    stop();
    stopOwn();
    await a.close();
    await b.close();
    await other.close();
  });

  it('should keep the log over rows: a reopen replays the unsealed groups, a roll seals a range, compaction drops rows', async () => {
    const engine = fresh();
    const options = {
      path: '/log',
      engine,
      logger: false,
      defer: 0,
      lock: false,
      sync: { log: { rollAfter: 2 }, retention: { ops: 6 } },
    };
    const db = await createDatabase(options);
    const ids = [];
    for (let i = 0; i < 12; i++) ids.push(await db.insert({ n: i }));
    await db.flush();
    assert.ok(db.stats().log.floor > 1, 'compacted');
    await db.purge(ids[11]);
    // The purge is one more op; its roll may move the floor again. A reopen reads the same counters.
    const { floor, next, length } = db.stats().log;
    await db.close();
    const again = await createDatabase(options);
    const reopened = again.stats().log;
    assert.deepStrictEqual([reopened.floor, reopened.next, reopened.length], [floor, next, length]);
    assert.deepStrictEqual(await again.get(ids[10]), { n: 10 });
    assert.strictEqual(await again.get(ids[11]), null);
    await again.close();
  });
});

// A write set is one transaction: a request that throws inside it takes the requests before it with it.
describe('IndexedDB engine: a write set that throws', () => {
  it('should abort a write set when a request throws inside it, so nothing of the set lands', async () => {
    const engine = fresh();
    const db = await engine.open('/abort', { logger: null });
    const odd = {
      data: { fn: () => 1 },
      meta: { clock: {}, base: 0, deleted: 0 },
      encrypted: false,
      timestamp: 1,
      block: null,
    };
    await assert.rejects(
      db.write({
        kv: { put: [['', 'k', 'v', undefined]] },
        records: [
          { sid: 'a', stored: stored({ a: 1 }) },
          { sid: 'b', stored: odd },
        ],
      }),
      /clone/i,
    );
    assert.strictEqual(await db.records.has('a'), false, 'the record before the throw went with the transaction');
    assert.strictEqual(await db.kv.get('', 'k'), null, 'the kv put too');
    await db.write({ records: [{ sid: 'c', stored: stored({ c: 1 }) }] });
    assert.strictEqual(await db.records.has('c'), true, 'the next set lands');
    await db.close();
    await engine.close();
  });
});

// A record's `_id`: a counter of the database in `meta`, read and moved inside the write set's transaction.
describe('IndexedDB engine: a record’s _id', () => {
  it('should count the _ids in the set’s own transaction: another instance over the database counts on, a failed set takes none', async () => {
    const factory = new IDBFactory();
    const tab = () => idbEngine({ indexedDB: factory, IDBKeyRange, channel: null });
    const one = await tab().open('/tabs');
    const two = await tab().open('/tabs');
    const first = await one.write({ records: [{ sid: 'a', stored: stored({}) }] });
    assert.deepStrictEqual([...first.assigned], [['a', 1]]);
    const second = await two.write({ records: [{ sid: 'b', stored: stored({}) }] });
    assert.deepStrictEqual([...second.assigned], [['b', 2]], 'another tab reads the counter where it moved');
    // A set whose transaction aborts takes nothing of the counter with it.
    const odd = { ...stored({}), data: { fn: () => 1 } };
    await assert.rejects(
      one.write({
        records: [
          { sid: 'c', stored: stored({}) },
          { sid: 'd', stored: odd },
        ],
      }),
      /clone/i,
    );
    const third = await two.write({ records: [{ sid: 'c', stored: stored({}) }] });
    assert.deepStrictEqual([...third.assigned], [['c', 3]]);
    // The row's own `_id` costs no read: every request is queued at once, the set one transaction still.
    const kept = await transactions(() => one.write({ records: [{ sid: 'a', stored: stored({ n: 2 }), _id: 1 }] }));
    assert.strictEqual(kept, 1);
    assert.strictEqual((await two.records.get('a'))._id, 1);
    const rows = await rowsOf(factory, 'syncom', 'records');
    assert.deepStrictEqual(
      rows.map((row) => [row.sid, row.id, row.stored._id]),
      [
        ['a', 1, undefined],
        ['b', 2, undefined],
        ['c', 3, undefined],
      ],
      'the _id on the row, beside the record as it was handed',
    );
    const meta = await rowsOf(factory, 'syncom', 'meta');
    assert.deepStrictEqual(
      meta.filter((row) => row.key === 'ids').map((row) => row.value),
      [3],
    );
  });
});
