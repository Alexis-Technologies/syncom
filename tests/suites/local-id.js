'use strict';

// A record's storage-local `_id` (the rules are the header of tests/local-id.test.js), as one function a file calls:
// over the Node halves there, over the browser halves in tests/local-id.browser.test.js — every module here is
// required after the caller primed its halves.

const { describe, it } = require('node:test');

const assert = require('node:assert/strict');
const { SOURCE } = require('../../src/symbols.js');
const syncom = require('../../src/all/all.js');
const { memory } = require('../../src/memory/memory.js');
const { memoryEngine } = require('../../src/memory/engine.js');
const { createFakeMongo } = require('../utils/fake-mongo.js');
const { mongoEngine } = require('../../src/mongodb/mongodb.js');
const { createMesh, settle } = require('../utils/mesh.js');
const { IDBFactory, IDBKeyRange } = require('fake-indexeddb');
const { idbEngine } = require('../../src/idb/idb.js');
const { filesEngine } = require('../../src/files/files.js');
const { checkWriteSet } = require('../../src/write-set.js');
const { isRecordSid } = require('../../src/shape.js');

const runLocalIdTests = () => {
  const schema = { entities: { Task: { index: ['n', '_id'] } } };
  const engines = {
    memory: () => ({ engine: memoryEngine() }),
    files: () => ({ fsi: memory() }),
    mongodb: () => ({ engine: mongoEngine({ client: createFakeMongo(), name: 'local-id' }) }),
  };
  const open = (medium, more = {}) =>
    syncom.createDatabase({ path: 'p', logger: false, defer: 0, schema, ...medium, ...more });

  describe('the storage-local _id of a record', () => {
    for (const [name, make] of Object.entries(engines)) {
      it(`should give every row, Document and localIdOf() the medium's id, kept across writes and a reopen (${name})`, async () => {
        const medium = make();
        const db = await open(medium);
        const first = await db.Task.insert({ n: 2 });
        const second = await db.Task.insert({ n: 1 });
        const rows = await db.Task.select({}).order('n').fetch();
        const isHex = name === 'mongodb';
        const isLocal = (value) => (isHex ? /^[0-9a-f]{24}$/.test(value) : Number.isInteger(value) && value > 0);
        assert.ok(
          rows.every((row) => isLocal(row._id)),
          JSON.stringify(rows),
        );
        assert.notStrictEqual(rows[0]._id, rows[1]._id);
        assert.strictEqual(second._id, rows[0]._id);
        assert.strictEqual(db.localIdOf(first.sid), rows[1]._id);
        assert.strictEqual(db.localIdOf('nobody'), undefined);
        await db.update(first.sid, { n: 3 });
        assert.strictEqual(db.localIdOf(first.sid), rows[1]._id, 'an update keeps it');
        await db.close();
        const again = await open(medium);
        assert.strictEqual(again.localIdOf(first.sid), rows[1]._id, 'a reopen reads it');
        assert.strictEqual((await again.Task.document(first.sid))._id, rows[1]._id);
        await again.close();
      });
    }

    it('should find and sort by _id: an equality, $in, a range, order(), a projection', async () => {
      const db = await open({ engine: memoryEngine() });
      const made = [];
      for (let n = 0; n < 4; n++) made.push(await db.Task.insert({ n }));
      const ids = made.map((doc) => doc._id);
      assert.strictEqual((await db.Task.select({ _id: ids[2] }).one()).sid, made[2].sid);
      assert.deepStrictEqual(
        (
          await db.Task.select({ _id: { $in: [ids[0], ids[3]] } })
            .order('n')
            .fetch()
        ).map((row) => row.n),
        [0, 3],
      );
      assert.deepStrictEqual(
        (
          await db.Task.select({ _id: { $gt: ids[1] } })
            .order('_id')
            .fetch()
        ).map((row) => row.n),
        [2, 3],
      );
      assert.deepStrictEqual(
        (await db.Task.select({}).desc('_id').limit(2).fetch()).map((row) => row._id),
        [ids[3], ids[2]],
      );
      const projected = await db.Task.select({ n: 1 }).projection(['n']).one();
      assert.deepStrictEqual(projected, { sid: made[1].sid, _id: ids[1], n: 1 });
      await db.close();
    });

    it('should hand a projected row out as a copy built field by field, and answer _id from a map kept in step', async () => {
      const db = await open({ engine: memoryEngine() });
      const first = await db.Task.insert({ n: 1, meta: { tags: ['a'] } });
      // A projection's row is an object of its own: what it holds of a record is a copy, an absent field left out.
      const query = () => db.Task.select({ n: 1 }).projection(['n', 'meta', 'never']);
      const [row] = await query().fetch();
      assert.deepStrictEqual(row, { sid: first.sid, _id: first._id, n: 1, meta: { tags: ['a'] } });
      row.meta.tags.push('edited');
      row.n = 9;
      assert.deepStrictEqual(await query().fetch(), [{ sid: first.sid, _id: first._id, n: 1, meta: { tags: ['a'] } }]);
      assert.deepStrictEqual((await query().one()).meta, { tags: ['a'] }, 'the cache was not the caller’s to edit');
      // The map of the ids is made at the first query by one — after records were written — and kept in step.
      assert.strictEqual((await db.Task.select({ _id: first._id }).one()).sid, first.sid);
      const second = await db.Task.insert({ n: 2 });
      assert.strictEqual((await db.Task.select({ _id: second._id }).one()).sid, second.sid, 'one made after it');
      await db.Task.delete(first.sid);
      assert.strictEqual(await db.Task.select({ _id: first._id }).one(), null, 'one deleted after it');
      assert.strictEqual((await db.Task.select({ _id: { $in: [first._id, second._id] } }).fetch()).length, 1);
      await db.close();
    });

    it('should never put _id in get(), and never write it: a whole record leaves it out, a field write refuses it', async () => {
      const db = await open({ engine: memoryEngine() });
      const doc = await db.Task.insert({ n: 1 });
      assert.deepStrictEqual(await db.get(doc.sid), { n: 1, $type: 'Task' });
      const row = await db.Task.select({ sid: doc.sid }).one();
      await db.set(doc.sid, { ...row, n: 2 });
      assert.strictEqual(Object.hasOwn(await db.get(doc.sid), '_id'), false, 'a row written back whole');
      assert.strictEqual(db.localIdOf(doc.sid), row._id);
      for (const write of [
        () => db.update(doc.sid, { _id: 9 }),
        () => db.update(doc.sid, { $set: { _id: 9 } }),
        () => db.update(doc.sid, { '_id/x': 1 }),
        () => db.unset(doc.sid, '_id'),
      ]) {
        await assert.rejects(write, { name: 'ArgumentError', message: /_id is the storage's own id/ });
      }
      const inserted = await db.Task.insert({ _id: 'mine', n: 5 });
      assert.notStrictEqual(inserted._id, 'mine', 'an insert cannot choose it');
      await db.close();
    });

    it('should keep _id local: a peer holds the same sid under its own, no op or snapshot carries it', async (t) => {
      const mesh = await createMesh(t, ['a', 'b'], [['a', 'b']], (_t, name, options) =>
        syncom.createDatabase({ engine: memoryEngine(), path: name, logger: false, defer: 0, schema, ...options }),
      );
      t.after(() => mesh.close());
      const a = mesh.get('a');
      const b = mesh.get('b');
      const ops = [];
      a.on('change', (op) => ops.push(op));
      // Written apart, then joined: each medium counted its own records first, whatever order the pages cross in
      // (with the link up, a's insert landed before or after b's two came, by how long a hash takes).
      await settle(mesh.storages);
      const link = mesh.links.get('mem://b');
      link.disconnect();
      await b.Task.insert({ n: 0 });
      await b.Task.insert({ n: 1 });
      const doc = await a.Task.insert({ n: 2 });
      await link.reconnect();
      await settle(mesh.storages);
      assert.deepStrictEqual([a.localIdOf(doc.sid), b.localIdOf(doc.sid)], [1, 3], 'counted by each medium');
      assert.ok(ops.every((op) => !JSON.stringify(op).includes('"_id"')));
      const page = await a.snapshot({ limit: 10 });
      assert.ok(!JSON.stringify(page).includes('"_id"'));
    });

    it('should refuse _id as a field in every method that writes one, whatever the kind of the op', async () => {
      const db = await open({ engine: memoryEngine() });
      const doc = await db.Task.insert({ n: 1, tags: ['a'] });
      const { sid } = doc;
      const before = await db.get(sid);
      const calls = {
        inc: () => db.inc(sid, '_id', 5),
        'inc under it': () => db.inc(sid, '_id/x', 5),
        add: () => db.add(sid, '_id', ['x']),
        remove: () => db.remove(sid, '_id', ['x']),
        unset: () => db.unset(sid, ['n', '_id']),
        splice: () => db.splice(sid, '_id', 0, 0, 'text'),
        push: () => db.push(sid, '_id', [1]),
        setAt: () => db.setAt(sid, '_id', 0, 1),
        move: () => db.move(sid, '_id', 0, 1),
        updateText: () => db.updateText(sid, '_id', 'text'),
        mark: () => db.mark(sid, '_id', 0, 1, 'bold', true),
        treeMove: () => db.treeMove(sid, '_id', 'n1'),
        treeRemove: () => db.treeRemove(sid, '_id', 'n1'),
        $inc: () => db.update(sid, { $inc: { _id: 1 } }),
        $push: () => db.update(sid, { $push: { _id: 1 } }),
        $addToSet: () => db.update(sid, { $addToSet: { _id: 1 } }),
        $unset: () => db.update(sid, { $unset: { _id: '' } }),
        $rename: () => db.update(sid, { $rename: { n: '_id' } }),
        swap: () => db.swap(sid, { _id: 2 }, { n: 1 }),
        modify: () => db.modify(sid, (data) => ({ ...data, _id: 3 })),
        transact: () => db.transact((tx) => tx.inc(sid, '_id', 1)),
        'a patch': () => db.applyPatches(sid, [{ action: 'put', field: '_id', value: 1 }]),
        'a patch of a counter': () => db.applyPatches(sid, [{ action: 'inc', field: '_id', value: 1 }]),
        'a document': async () => {
          const held = await db.Task.document(sid);
          return held.inc('_id', 1);
        },
      };
      for (const name of Object.keys(calls)) {
        await assert.rejects(async () => calls[name](), { name: 'ArgumentError' }, name);
        assert.deepStrictEqual(await db.get(sid), before, `${name} wrote nothing`);
      }
      assert.strictEqual(typeof db.localIdOf(sid), 'number', 'the storage’s id is as it was');
      // What a whole record and a tombstone carry of it is left out, as a row read back and written whole is.
      await db.delete(sid, { data: { _id: 7, reason: 'gone' } });
      // The tombstone keeps what it was given but the medium's id: no `_id` field rides on a delete either.
      const tombstone = (await db[SOURCE].entry(sid)).data;
      assert.deepStrictEqual([tombstone.reason, Object.hasOwn(tombstone, '_id')], ['gone', false]);
      const other = await db.insert({ $type: 'Task', '_id/x': 1, n: 3 });
      assert.deepStrictEqual(await db.get(other), { $type: 'Task', n: 3 });
      await db.close();
    });
    it('should read an absent record once to make it: the core says the row is fresh, and the engine looks for no _id to keep', async () => {
      const fsi = memory();
      const reads = [];
      const counting = {
        ...fsi,
        read: (dir, name) => {
          if (dir.endsWith('data')) reads.push(name);
          return fsi.read(dir, name);
        },
      };
      const db = await syncom.createDatabase({ path: 'p', fsi: counting, logger: false, defer: 0, schema });
      const sid = await db.insert({ $type: 'Task', n: 1 });
      // The core's own look for the record; the engine's second read of the same absent file is gone.
      assert.deepStrictEqual(reads, [`${sid}.json`], 'one read of the record that is not there');
      const first = db.localIdOf(sid);
      assert.strictEqual(typeof first, 'number');
      // A record that is there keeps its _id: the row names it, and nothing is read for it.
      reads.length = 0;
      await db.update(sid, { n: 2 });
      assert.deepStrictEqual(reads, []);
      assert.strictEqual(db.localIdOf(sid), first);
      // A sid given by name, absent: read once too; made again after a purge, a new _id — never one handed out before.
      await db.set('named', { $type: 'Task', n: 3 });
      assert.deepStrictEqual(reads, ['named.json']);
      const named = db.localIdOf('named');
      assert.ok(named > first);
      await db.close();
      // A reopen with a cold cache: the record is read where it is written, and its file's _id is the one kept.
      const again = await syncom.createDatabase({ path: 'p', fsi: counting, logger: false, defer: 0, schema });
      reads.length = 0;
      await again.update('named', { n: 4 });
      assert.strictEqual(again.localIdOf('named'), named);
      const made = await again.insert({ $type: 'Task', n: 5 });
      assert.ok(again.localIdOf(made) > named, 'counted on past the ids handed out before');
      await again.close();
    });

    it('should take a fresh row at its word in the engines that would read for it, and hold the member to the contract', async () => {
      // The files engine: no read of the record's file for a fresh row; a row that says nothing is read, and keeps its _id.
      const fsi = memory();
      let reads = 0;
      const files = filesEngine({
        ...fsi,
        read: (dir, name) => {
          if (dir.endsWith('data')) reads++;
          return fsi.read(dir, name);
        },
      });
      const stored = (n) => ({ data: { n }, meta: { clock: {} }, encrypted: false, timestamp: 1, block: null });
      const db = await files.open('p');
      const made = await db.write({
        records: [
          { sid: 'a', stored: stored(1), fresh: true },
          { sid: 'b', stored: stored(2) },
        ],
      });
      assert.strictEqual(reads, 1, 'the row that said nothing was read for');
      assert.deepStrictEqual(
        [...made.assigned],
        [
          ['a', 1],
          ['b', 2],
        ],
        'counted in the rows’ own order',
      );
      const again = await db.write({ records: [{ sid: 'b', stored: stored(3) }] });
      assert.deepStrictEqual([[...again.assigned], (await db.records.get('b'))._id], [[], 2], 'kept from its file');
      await db.close();
      // The contract: `fresh` is true or absent, and of a row that names no _id.
      const row = (more) => ({ records: [{ sid: 'a', stored: stored(1), ...more }] });
      assert.doesNotThrow(() => checkWriteSet(row({ fresh: true }), isRecordSid, 'write()'));
      // The rev a row is based on, and the rev a removal was judged at: a count, 0 or more.
      assert.doesNotThrow(() => checkWriteSet(row({ rev: 0 }), isRecordSid, 'write()'));
      for (const rev of [-1, 1.5, '1', Number.MAX_SAFE_INTEGER + 1, null]) {
        assert.throws(
          () => checkWriteSet(row({ rev }), isRecordSid, 'write()'),
          { name: 'ArgumentError' },
          String(rev),
        );
      }
      for (const more of [{ fresh: false }, { fresh: 'yes' }, { fresh: 1 }, { fresh: true, _id: 7 }]) {
        assert.throws(
          () => checkWriteSet(row(more), isRecordSid, 'write()'),
          { name: 'ArgumentError', message: /fresh is true/ },
          JSON.stringify(more),
        );
      }
    });

    it('should count IndexedDB’s new records from a block each handle reserves: no two handles one _id, an aborted set reserves nothing', async (t) => {
      const indexedDB = new IDBFactory();
      const engine = idbEngine({ name: 'blocks', indexedDB, IDBKeyRange });
      // The engine's own channel is open from its first write on, and keeps the process.
      t.after(() => engine.close());
      const stored = (n) => ({ data: { n }, meta: { clock: {} }, encrypted: false, timestamp: 1, block: null });
      const fresh = (sid) => ({ sid, stored: stored(1), fresh: true });
      const a = await engine.open('p');
      const b = await engine.open('p');
      const ids = new Set();
      const take = async (handle, sids) => {
        const { assigned } = await handle.write({ records: sids.map(fresh) });
        assert.strictEqual(assigned.size, sids.length);
        for (const id of assigned.values()) {
          assert.ok(!ids.has(id), `_id ${id} handed out twice`);
          ids.add(id);
        }
        return [...assigned.values()];
      };
      // Two tabs writing by turns: each counts in a block of its own.
      const first = await take(a, ['a1', 'a2']);
      const other = await take(b, ['b1']);
      assert.deepStrictEqual(first, [1, 2]);
      assert.ok(other[0] > 2 + 256 - 1, `the second handle counts past the first one's block: ${other[0]}`);
      assert.deepStrictEqual(await take(a, ['a3']), [3], 'from its block, without asking the counter');
      // 300 at once outgrow what is left of a block: counted from the counter, a block reserved past them.
      const many = [];
      for (let i = 0; i < 300; i++) many.push(`m${i}`);
      const bulk = await take(a, many);
      assert.strictEqual(bulk[299] - bulk[0], 299, 'consecutive');
      // A set that is aborted (a value no structured clone takes) takes no _id for good and reserves no block.
      const c = await engine.open('p');
      const odd = { sid: 'odd', stored: { ...stored(1), data: { fn: () => {} } }, fresh: true };
      await assert.rejects(() => c.write({ records: [odd] }));
      const after = await take(c, ['c1']);
      assert.strictEqual(await c.records.get('odd'), null);
      assert.ok(after[0] > bulk[299]);
      // A row that says nothing is read for, and keeps the _id its record has.
      const kept = await a.write({ records: [{ sid: 'a1', stored: stored(9) }] });
      assert.deepStrictEqual([[...kept.assigned], (await a.records.get('a1'))._id], [[], 1]);
      // A new handle counts on past every block reserved before it.
      const later = await engine.open('p');
      const last = await take(later, ['z']);
      assert.ok(last[0] > Math.max(...[...ids].filter((id) => id !== last[0])));
      for (const handle of [a, b, c, later]) await handle.close();
    });
  });
};

module.exports = { runLocalIdTests };
