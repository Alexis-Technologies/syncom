'use strict';

// The engine over IndexedDB (fake-indexeddb under Node): the contract suite,
// what a write costs the medium, a reopen, another instance's writes heard
// through the channel, a database over it, and several writers: a slot's log,
// a record's rev, a set checked in its transaction.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { IDBFactory, IDBKeyRange, IDBDatabase } = require('fake-indexeddb');
const { createDatabase } = require('../src/all/all.js');
const { idbEngine } = require('../src/idb/idb.js');
const { runEngineTests, stored } = require('./suites/engine.js');
const { runBlobStreamTests, bytesOf, pattern } = require('./suites/blobs.js');
const { createBroadcastChannels } = require('./utils/fake-port.js');
const { waitUntil } = require('./utils/mesh.js');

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

// Several writers (`capabilities.concurrent`, where there is a channel): a slot's own log, a record's count of
// writes, a set checked inside its readwrite transaction before any write, a log group carrying the rest of its
// landing, every other handle heard — two of one engine included.
describe('IndexedDB engine: several writers', () => {
  const noFailure = (error) => assert.fail(error);
  // Every row of every store of the IndexedDB database `name`, read past the engine: what a refused set must leave.
  const dumpOf = async (factory, name) => {
    const all = {};
    for (const store of ['kv', 'records', 'pieces', 'copies', 'log', 'meta', 'uniques', 'catalog']) {
      all[store] = await rowsOf(factory, name, store);
    }
    return all;
  };
  const conflict =
    (sids, uniques = []) =>
    (error) => {
      assert.strictEqual(error.code, 'ALX_ERR_WRITE_CONFLICT');
      assert.strictEqual(error.name, 'SyncomError');
      assert.deepStrictEqual([error.sids, error.uniques], [sids, uniques]);
      return true;
    };
  const twoSlots = async (name = 'many') => {
    const factory = new IDBFactory();
    const Channel = createBroadcastChannels();
    const engine = () => idbEngine({ indexedDB: factory, IDBKeyRange, channel: Channel, name });
    const mine = await engine().open('/p', { logger: null, slot: '0' });
    const theirs = await engine().open('/p', { logger: null, slot: '1' });
    return { factory, engine, mine, theirs };
  };

  it('should say concurrent where there is a channel alone, and take a slot of a record sid’s class alone', async () => {
    assert.strictEqual(fresh({ channel: createBroadcastChannels() }).capabilities.concurrent, true);
    assert.strictEqual(fresh().capabilities.concurrent, false, 'channel: null — nobody would hear the others');
    const engine = fresh({ channel: createBroadcastChannels() });
    for (const slot of ['', '.x', 'a/b', 7]) {
      await assert.rejects(engine.open('/p', { slot }), { name: 'ArgumentError', message: /slot/ });
    }
    assert.strictEqual((await engine.open('/p', { slot: 'web-1' })).path, '/p');
  });

  it('should keep a slot’s log its own — its rows, its index, its segments — every other store the path’s, all gone with remove(path)', async () => {
    const { factory, engine, mine, theirs } = await twoSlots('logs');
    const plain = await engine().open('/p', { logger: null });
    await mine.log.append([{ seq: 1, op: { by: 'mine' } }], null, { first: 1, last: 1, onFail: noFailure });
    await theirs.log.append([{ seq: 1, op: { by: 'theirs' } }], null, { first: 1, last: 1, onFail: noFailure });
    await theirs.log.append([{ seq: 2, op: { by: 'theirs' } }], null, { first: 2, last: 2, onFail: noFailure });
    await mine.log.saveIndex({ floor: 1, mine: true });
    await theirs.log.seal([{ seq: 1 }], 1, 1);
    const ops = async (db) => (await db.log.load()).entries.map((entry) => entry.op.by);
    assert.deepStrictEqual(await ops(mine), ['mine']);
    assert.deepStrictEqual(await ops(theirs), ['theirs', 'theirs']);
    assert.deepStrictEqual(await ops(plain), [], 'a handle without a slot reads the log of none');
    assert.deepStrictEqual((await mine.log.load()).index, { floor: 1, mine: true });
    assert.strictEqual((await theirs.log.load()).index, null);
    const meta = await rowsOf(factory, 'logs', 'meta');
    assert.deepStrictEqual(meta.map((row) => row.key).sort(), ['index:0', 'segments:1']);
    // A drop takes the slot's own range alone.
    const reopened = await engine().open('/p', { logger: null, slot: '1' });
    await reopened.log.load();
    await reopened.log.drop(reopened.log.segments[0]);
    assert.deepStrictEqual(await ops(reopened), ['theirs']);
    assert.deepStrictEqual(await ops(mine), ['mine']);
    // The records are the path's: one slot writes, the other reads.
    await mine.write({ records: [{ sid: 'r', stored: stored({ n: 1 }), rev: 0 }] });
    assert.deepStrictEqual((await theirs.records.get('r')).data, { n: 1 });
    await engine().remove('/p');
    assert.deepStrictEqual(await rowsOf(factory, 'logs', 'log'), []);
    assert.deepStrictEqual(await rowsOf(factory, 'logs', 'records'), []);
  });

  it('should count a record’s writes as its rev in a slot’s handle, answer it on get and getMany and never in its text', async () => {
    const { factory, mine } = await twoSlots('revs');
    const first = await mine.write({ records: [{ sid: 'a', stored: stored({ n: 1 }) }] });
    assert.deepStrictEqual(first.revs, new Map(), 'no row based on a rev: no revs answered');
    assert.strictEqual((await mine.records.get('a')).rev, 1);
    await mine.write({
      records: [
        { sid: 'a', stored: stored({ n: 2 }), _id: first.assigned.get('a') },
        { sid: 'b', text: JSON.stringify(stored({})) },
      ],
    });
    const both = await mine.records.getMany(['b', 'a']);
    assert.deepStrictEqual([both.get('a').rev, both.get('b').rev], [2, 1], 'counted where the row names its _id too');
    // A record read back and written again: neither its `_id` nor its `rev` is kept in the stored clone.
    await mine.write({ records: [{ sid: 'a', stored: await mine.records.get('a') }] });
    const row = (await rowsOf(factory, 'revs', 'records')).find((one) => one.sid === 'a');
    assert.deepStrictEqual([row.rev, row.stored], [3, stored({ n: 2 })]);
    assert.strictEqual(JSON.parse(await mine.records.raw('a')).rev, undefined);
    // Removed and made again: counted from 1.
    await mine.write({ remove: ['b'] });
    await mine.write({ records: [{ sid: 'b', stored: stored({}) }] });
    assert.strictEqual((await mine.records.get('b')).rev, 1);
    const answer = await mine.write({
      records: [
        { sid: 'a', stored: stored({ n: 4 }), rev: 3 },
        { sid: 'c', stored: stored({}), rev: 0 },
        { sid: 'b', stored: stored({ n: 5 }) },
        { sid: 'd', stored: stored({}), rev: 0 },
      ],
      remove: ['d'],
    });
    assert.deepStrictEqual(
      [...answer.revs].sort(),
      [
        ['a', 4],
        ['b', 2],
        ['c', 1],
      ],
      'every record written, the one removed none',
    );
    assert.deepStrictEqual([...answer.assigned.keys()], ['c']);
  });

  it('should keep a handle without a slot reading what it read before: its rewrite by _id counts as 1, a row based on a rev checked', async () => {
    const engine = fresh({ channel: createBroadcastChannels() });
    const db = await engine.open('/one', { logger: null });
    const made = await db.write({ records: [{ sid: 'a', stored: stored({ n: 1 }) }] });
    const id = made.assigned.get('a');
    assert.strictEqual((await db.records.get('a')).rev, 1);
    for (let i = 2; i < 5; i++) {
      const count = await transactions(() => db.write({ records: [{ sid: 'a', stored: stored({ n: i }), _id: id }] }));
      assert.strictEqual(count, 1);
    }
    assert.strictEqual((await db.records.get('a')).rev, 1, 'one writer, whom nobody compares against: not counted');
    await assert.rejects(db.write({ records: [{ sid: 'a', stored: stored({}), _id: id, rev: 0 }] }), conflict(['a']));
    const based = await db.write({ records: [{ sid: 'a', stored: stored({ n: 9 }), _id: id, rev: 1 }] });
    assert.deepStrictEqual([...based.revs], [['a', 2]]);
    await assert.rejects(db.write({ records: [{ sid: 'a', stored: stored({}), rev: -1 }] }), {
      name: 'ArgumentError',
      message: /rev/,
    });
  });

  it('should write nothing of a set whose rev moved — through write() or with a log group — and fail it ALX_ERR_WRITE_CONFLICT with every sid that moved', async () => {
    const { factory, mine, theirs } = await twoSlots('conflict');
    await mine.write({
      records: [
        { sid: 'a', stored: stored({ n: 1 }), rev: 0 },
        { sid: 'b', stored: stored({ n: 1 }), rev: 0 },
      ],
    });
    // Another writer moves b.
    await theirs.write({ records: [{ sid: 'b', stored: stored({ n: 2 }), rev: 1 }] });
    const set = {
      records: [
        { sid: 'a', stored: stored({ n: 9 }), rev: 1, pieces: { put: [['a~1.json', '{}']] } },
        { sid: 'b', stored: stored({ n: 9 }), rev: 1 },
        { sid: 'c', stored: stored({}), rev: 0 },
      ],
      kv: { put: [['index', 'x.json', '1']], remove: [['index', 'kept.json']] },
      copies: { put: [['v1', 'a', '{}']] },
      uniques: { put: [['Task', 'k', '"v"', 'a']], claim: [['Task', 'k', '"w"', 'c']] },
    };
    await mine.kv.put('index', 'kept.json', '1');
    const snapshot = await dumpOf(factory, 'conflict');
    await assert.rejects(mine.write(set), conflict(['b']));
    assert.deepStrictEqual(await dumpOf(factory, 'conflict'), snapshot, 'nothing of the set');
    // Rev 0 is "the record must not exist": every one that does is named.
    const made = [
      { sid: 'a', stored: stored({}), rev: 0 },
      { sid: 'new', stored: stored({}), rev: 0 },
      { sid: 'b', stored: stored({}), rev: 0 },
    ];
    await assert.rejects(mine.write({ records: made }), conflict(['a', 'b']));
    // With a log group: `onFail` hears the conflict, and neither the group nor the set landed.
    const failures = [];
    const options = { first: 1, last: 1, onFail: (error) => failures.push(error), with: set };
    assert.strictEqual(await mine.log.append([{ seq: 1, op: { n: 1 } }], null, options), false);
    assert.deepStrictEqual(
      [failures.length, failures[0].code, failures[0].sids, failures[0].uniques],
      [1, 'ALX_ERR_WRITE_CONFLICT', ['b'], []],
    );
    assert.deepStrictEqual(await dumpOf(factory, 'conflict'), snapshot, 'nothing of the group nor of the set');
    // Based on what b holds now, the set lands with its group, in ONE transaction.
    set.records[1].rev = 2;
    let answer = null;
    const count = await transactions(async () => {
      answer = await mine.log.append([{ seq: 1, op: { n: 1 } }], null, { ...options, onFail: noFailure });
    });
    assert.strictEqual(count, 1, 'the group and its landing: one readwrite transaction');
    assert.deepStrictEqual([...answer.revs].sort(), [
      ['a', 2],
      ['b', 3],
      ['c', 1],
    ]);
    assert.deepStrictEqual([...answer.assigned.keys()], ['c']);
    assert.deepStrictEqual((await theirs.records.get('b')).data, { n: 9 });
    assert.strictEqual(await theirs.pieces.get('a', 'a~1.json'), '{}');
    assert.strictEqual(await theirs.kv.get('index', 'kept.json'), null);
    assert.strictEqual(await theirs.uniques.get('Task', 'k', '"w"'), 'c');
    assert.deepStrictEqual((await mine.log.load()).entries, [{ seq: 1, op: { n: 1 } }]);
    assert.deepStrictEqual((await theirs.log.load()).entries, [], 'the other slot’s log holds none of it');
  });

  it('should grant a claim where nobody or the same sid holds the value, and refuse the set whole where another does', async () => {
    const { factory, mine } = await twoSlots('claims');
    await mine.write({
      records: [{ sid: 'r1', stored: stored({}), rev: 0 }],
      uniques: { claim: [['Task', 'email', '"a"', 'r1']] },
    });
    assert.strictEqual(await mine.uniques.get('Task', 'email', '"a"'), 'r1');
    await mine.write({
      records: [{ sid: 'r1', stored: stored({ n: 2 }), rev: 1 }],
      uniques: {
        claim: [
          ['Task', 'email', '"a"', 'r1'],
          ['Task', 'email', '"b"', 'r1'],
        ],
      },
    });
    assert.deepStrictEqual(await mine.uniques.list('Task', 'email'), [
      ['"a"', 'r1'],
      ['"b"', 'r1'],
    ]);
    const snapshot = await dumpOf(factory, 'claims');
    const claimed = {
      records: [{ sid: 'r2', stored: stored({}), rev: 0 }],
      uniques: {
        claim: [
          ['Task', 'email', '"a"', 'r2'],
          ['Task', 'email', '"c"', 'r2'],
          ['Task', 'name', '"a"', 'r2'],
        ],
      },
    };
    await assert.rejects(mine.write(claimed), conflict([], [['Task', 'email', '"a"', 'r1']]));
    assert.deepStrictEqual(await dumpOf(factory, 'claims'), snapshot, 'nothing of the set');
    // A rev that moved and a value held: both named.
    await assert.rejects(
      mine.write({
        records: [{ sid: 'r1', stored: stored({}), rev: 1 }],
        uniques: { claim: [['Task', 'email', '"b"', 'r2']] },
      }),
      conflict(['r1'], [['Task', 'email', '"b"', 'r1']]),
    );
    // A claim alone, with no record: a set of the uniques store alone.
    await mine.write({ uniques: { claim: [['Task', 'email', '"z"', 'r9']] } });
    assert.strictEqual(await mine.uniques.get('Task', 'email', '"z"'), 'r9');
  });

  it('should take neither the group nor its landing where the group’s own rows fail, and answer true without a landing', async () => {
    const { factory, mine } = await twoSlots('whole');
    const set = { records: [{ sid: 'r', stored: stored({ n: 1 }), rev: 0 }], kv: { put: [['blockchain', 'h', '{}']] } };
    const failures = [];
    // An entry no structured clone takes: the transaction aborts, the set with it.
    const odd = { seq: 1, op: { fn: () => 1 } };
    const options = { first: 1, last: 1, onFail: (error) => failures.push(error), with: set };
    assert.strictEqual(await mine.log.append([odd], null, options), false);
    assert.match(failures[0].name, /DataCloneError/);
    assert.deepStrictEqual(await rowsOf(factory, 'whole', 'records'), []);
    assert.deepStrictEqual(await rowsOf(factory, 'whole', 'kv'), []);
    const landed = await mine.log.append([{ seq: 1, op: {} }], null, { ...options, onFail: noFailure });
    assert.deepStrictEqual([...landed.revs], [['r', 1]]);
    assert.strictEqual(
      await mine.log.append([{ seq: 2, op: {} }], null, { first: 2, last: 2, onFail: noFailure }),
      true,
    );
    const empty = await mine.log.append([{ seq: 3, op: {} }], null, { first: 3, last: 3, onFail: noFailure, with: {} });
    assert.deepStrictEqual(empty, { assigned: new Map(), revs: new Map() });
  });

  it('should let every other handle hear a set and a group — two of one engine included — never its own', async () => {
    const engine = fresh({ channel: createBroadcastChannels() });
    const a = await engine.open('/p', { logger: null, slot: '0' });
    const b = await engine.open('/p', { logger: null, slot: '1' });
    const heardByA = [];
    const heardByB = [];
    const stopA = a.changes.subscribe((message) => heardByA.push(message));
    const stopB = b.changes.subscribe((message) => heardByB.push(message));
    await a.write({ records: [{ sid: 'r', stored: stored({}), rev: 0 }] });
    const set = { records: [{ sid: 's', stored: stored({}), rev: 0 }], remove: ['r'] };
    await a.log.append([{ seq: 1, op: {} }], null, { first: 1, last: 1, onFail: noFailure, with: set });
    await b.write({ records: [{ sid: 't', stored: stored({}), rev: 0 }] });
    await waitUntil(() => heardByB.length === 3 && heardByA.length === 1);
    assert.deepStrictEqual(
      heardByB.map((message) => message.records ?? message.log),
      [['r'], ['s', 'r'], [1, 1]],
    );
    assert.deepStrictEqual(heardByA[0].records, ['t'], 'a hears b, never itself');
    stopA();
    stopB();
  });

  it('should lose no write of two engines over one IndexedDB writing one record through compare-and-set', async () => {
    const { mine, theirs } = await twoSlots('race');
    let conflicts = 0;
    const bump = async (db, times) => {
      for (let i = 0; i < times; i++) {
        for (;;) {
          const held = await db.records.get('counter');
          const count = held === null ? 0 : held.data.n;
          try {
            await db.write({ records: [{ sid: 'counter', stored: stored({ n: count + 1 }), rev: held?.rev ?? 0 }] });
            break;
          } catch (error) {
            if (error.code !== 'ALX_ERR_WRITE_CONFLICT') throw error;
            conflicts++;
          }
        }
      }
    };
    await Promise.all([bump(mine, 15), bump(theirs, 15)]);
    const final = await theirs.records.get('counter');
    assert.deepStrictEqual([final.data.n, final.rev], [30, 30], 'thirty writes, none lost');
    assert.ok(conflicts > 0, 'they did meet');
  });
});
