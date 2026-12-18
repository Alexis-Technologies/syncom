'use strict';

// The engine in memory: the contract suite, a database over it, a reopen
// through the same engine, and what it keeps as objects.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createDatabase, memoryEngine } = require('../src/all/all.js');
const { runEngineTests, stored } = require('./suites/engine.js');
const { runBlobStreamTests, pattern } = require('./suites/blobs.js');
const { readOnlyDb, leasedDb } = require('../src/readonly.js');
const { atRest } = require('../src/encryption/encryption.js');

const atRestOf = () => atRest(memoryEngine(), { key: new Uint8Array(32).fill(5) });

let n = 0;
const vroot = async () => `/mem-${++n}`;

describe('memory engine', () => {
  runEngineTests({ create: memoryEngine, root: vroot });

  describe('the stream members of its blobs, in parts of a mebibyte', () => {
    runBlobStreamTests({ open: async () => (await memoryEngine().open(await vroot())).blobs, ages: 1024 * 1024 + 1 });
  });

  it('should count a blob’s parts in the estimate, and nothing of a session that was aborted or a blob removed', async () => {
    const db = await memoryEngine().open(await vroot());
    const empty = (await db.estimate()).usage;
    const a = 'a'.repeat(64);
    await db.blobs.put(a, pattern(2_500_000));
    assert.strictEqual((await db.estimate()).usage, empty + 2_500_000);
    assert.strictEqual(await db.blobs.size(a), 2_500_000);
    const session = await db.blobs.write();
    await session.write(pattern(1_500_000));
    assert.strictEqual(
      (await db.estimate()).usage,
      empty + 2_500_000 + 1024 * 1024,
      'a whole part of the session is laid',
    );
    await session.abort();
    assert.strictEqual((await db.estimate()).usage, empty + 2_500_000);
    await db.blobs.remove(a);
    assert.strictEqual((await db.estimate()).usage, empty);
  });

  it('should report the capabilities atomic write sets, exclusive create and the catalog’s rows, and list the databases in paths', async () => {
    const engine = memoryEngine();
    assert.strictEqual(engine.name, 'memory');
    assert.strictEqual(engine.capabilities.atomicBatch, true);
    assert.strictEqual(engine.capabilities.exclusiveCreate, true);
    assert.strictEqual(engine.capabilities.indexes, true, 'the catalog’s rows are the engine’s');
    assert.deepStrictEqual(engine.paths, []);
    await engine.open('b');
    await engine.open('a');
    assert.deepStrictEqual(engine.paths, ['a', 'b']);
    await engine.remove('b');
    assert.deepStrictEqual(engine.paths, ['a']);
  });

  it('should keep a record as the object it was handed, raw() stringifying it on demand', async () => {
    const db = await memoryEngine().open('objects');
    const record = stored({ title: 'x' });
    const { assigned } = await db.write({ records: [{ sid: 'r', stored: record }] });
    const got = await db.records.get('r');
    assert.strictEqual(got.data, record.data, 'the same data object, never a copy');
    assert.strictEqual(got.meta, record.meta, 'the same meta object');
    assert.strictEqual(got._id, assigned.get('r'));
    assert.strictEqual(record._id, undefined, 'the _id beside the object handed in, never on it');
    assert.strictEqual(await db.records.get('r'), got, 'the same object at every read');
    assert.strictEqual(await db.records.raw('r'), JSON.stringify(record));
    assert.strictEqual(db.size, 1);
  });

  it('should count the _ids of a database from 1 on its entries, the counter living with the database until remove(path)', async () => {
    const engine = memoryEngine();
    const db = await engine.open('counted');
    const first = await db.write({
      records: [
        { sid: 'a', stored: stored({}) },
        { sid: 'b', text: '{"data":' },
      ],
    });
    assert.deepStrictEqual(
      [...first.assigned],
      [
        ['a', 1],
        ['b', 2],
      ],
    );
    // A torn text keeps its _id: written over, it is the same record.
    const second = await db.write({ records: [{ sid: 'b', stored: stored({}) }] });
    assert.strictEqual(second.assigned.size, 0);
    assert.strictEqual((await db.records.get('b'))._id, 2);
    // The row's word is not needed where the engine holds the record, and not taken where it does not.
    await db.write({ remove: ['b'] });
    const third = await db.write({ records: [{ sid: 'b', stored: stored({}), _id: 2 }] });
    assert.deepStrictEqual([...third.assigned], [['b', 3]]);
    assert.strictEqual(await engine.open('counted'), db, 'the same database, counter and all');
    await engine.remove('counted');
    const fresh = await engine.open('counted');
    assert.deepStrictEqual(
      [...(await fresh.write({ records: [{ sid: 'a', stored: stored({}) }] })).assigned],
      [['a', 1]],
    );
  });

  it('should keep a database in memory through writes, pieces, tags and a reopen through the same engine', async () => {
    const engine = memoryEngine();
    const options = { path: 'app', engine, logger: false, defer: 0, lock: false };
    const db = await createDatabase(options);
    const id = await db.insert({ title: 'Draft' });
    await db.update(id, { title: 'Final' });
    await db.push(id, 'body', 'x'.repeat(2000));
    await db.tag('v1');
    await db.update(id, { title: 'After the tag' });
    assert.deepStrictEqual((await db.at('v1').get(id)).title, 'Final');
    assert.strictEqual((await db.get(id)).body.length, 2000);
    assert.deepStrictEqual(db.stats().log.journaled ?? false, false);
    await db.close();
    // The engine keeps the database: a reopen reads it, log and tags included.
    const again = await createDatabase(options);
    assert.deepStrictEqual((await again.get(id)).title, 'After the tag');
    assert.deepStrictEqual((await again.at('v1').get(id)).title, 'Final');
    assert.strictEqual(again.nodeId, db.nodeId, 'the identity survives the reopen');
    assert.deepStrictEqual(again.vector, db.vector);
    await again.close();
    await engine.remove('app');
    const fresh = await createDatabase(options);
    assert.deepStrictEqual(await fresh.list(), []);
    assert.notStrictEqual(fresh.nodeId, db.nodeId, 'a removed database is a new node');
    await fresh.close();
  });

  it('should roll and compact the log in memory: segments are ranges, the floor moves, a purge scrubs', async () => {
    const engine = memoryEngine();
    const db = await createDatabase({
      path: 'log',
      engine,
      logger: false,
      defer: 0,
      lock: false,
      sync: { log: { rollAfter: 2 }, retention: { ops: 6 } },
    });
    const ids = [];
    for (let i = 0; i < 12; i++) ids.push(await db.insert({ n: i }));
    await db.flush();
    assert.ok(db.stats().log.floor > 1, 'compacted');
    assert.ok(db.stats().log.segments >= 1);
    await db.purge(ids[11]);
    assert.strictEqual(await db.get(ids[11]), null);
    assert.deepStrictEqual(await db.get(ids[10]), { n: 10 }, 'a live record stays whatever the log compacted');
    await db.close();
  });
});

// The log in memory under a wrapper that keeps copies of its entries (atRest
// seals them, a port clones them): a scrub must reach the copies.
describe('memory engine: the log under a wrapper', () => {
  it('should replace the entry at each seq with what the log hands back on a scrub', async () => {
    const engine = memoryEngine();
    const db = await engine.open('scrub', { logger: null });
    const entry = (seq, secret) => ({
      seq,
      fp: null,
      op: { type: 'write', sid: 'r', origin: 'n', seq, ts: seq, value: { secret } },
    });
    const held = [entry(1, 'a'), entry(2, 'b'), entry(3, 'c')];
    const fail = (error) => {
      throw error;
    };
    await db.log.append(held, null, { first: 1, last: 3, sealedTo: 0, onFail: fail, entriesBetween: () => [] });
    const stripped = { ...entry(2, null), scrubbed: true };
    const entriesBetween = (from, to) => (from <= 2 && to >= 2 ? [stripped] : []);
    await db.log.scrub([2], { sid: 'r', sealedTo: 0, entriesBetween });
    const { entries } = await db.log.load();
    assert.strictEqual(entries[1], stripped, 'the copy a wrapper kept is swapped for what the log holds now');
    assert.strictEqual(entries[0], held[0]);
    assert.strictEqual(entries[2], held[2]);
    await db.close();
  });
});

// The views the core lays over an engine's database: what a write set answers goes through them as it came.
describe('memory engine: the gated views hand write()’s answer on', () => {
  it('should answer a leased write’s { assigned } — at once, or after a check that waits — and refuse a read-only one', async () => {
    const db = await memoryEngine().open('gated');
    let wait = null;
    const leased = leasedDb(db, () => wait ?? undefined);
    const now = await leased.write({ records: [{ sid: 'a', stored: stored({}) }] });
    assert.deepStrictEqual([...now.assigned], [['a', 1]]);
    wait = Promise.resolve();
    const later = await leased.write({ records: [{ sid: 'b', stored: stored({}) }] });
    assert.deepStrictEqual([...later.assigned], [['b', 2]]);
    assert.strictEqual((await leased.records.get('b'))._id, 2, 'a read through the view answers the _id');
    const refusal = new Error('read-only');
    const follower = readOnlyDb(db, () => refusal);
    await assert.rejects(() => follower.write({ records: [{ sid: 'c', stored: stored({}) }] }), refusal);
    assert.strictEqual((await follower.records.get('a'))._id, 1);
  });

  it('should read a unique key’s reservations through either view, a set that writes them gated as any set', async () => {
    const db = await memoryEngine().open('reserved');
    let isLost = false;
    const leased = leasedDb(db, () => {
      if (isLost) throw new Error('lease lost');
    });
    await leased.write({ uniques: { put: [['Task', 'email', '"a@x"', 'a']] } });
    assert.strictEqual(await leased.uniques.get('Task', 'email', '"a@x"'), 'a');
    isLost = true;
    await assert.rejects(() => leased.write({ uniques: { drop: [['Task', 'email']] } }), { message: 'lease lost' });
    assert.deepStrictEqual(await leased.uniques.list('Task', 'email'), [['"a@x"', 'a']], 'a read asks no lease');
    const refusal = new Error('read-only');
    const follower = readOnlyDb(db, () => refusal);
    assert.deepStrictEqual(await follower.uniques.list('Task', 'email', { limit: 1 }), [['"a@x"', 'a']]);
    await assert.rejects(() => follower.write({ uniques: { remove: [['Task', 'email', '"a@x"']] } }), refusal);
    assert.strictEqual(await db.uniques.get('Task', 'email', '"a@x"'), 'a');
    assert.strictEqual(readOnlyDb(await atRestOf().open('sealed'), () => refusal).uniques, undefined);
  });
});
