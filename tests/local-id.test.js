'use strict';

// A record's storage-local `_id`: the medium's own id of its document, on a query's rows, a Document and
// `localIdOf()`, queryable and sortable, never in `get()`, never written, never replicated.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const syncom = require('../src/all/all.js');
const { memory } = require('../src/memory/memory.js');
const { memoryEngine } = require('../src/memory/engine.js');
const { createFakeMongo } = require('./utils/fake-mongo.js');
const { mongoEngine } = require('../src/mongodb/mongodb.js');
const { createMesh, settle } = require('./utils/mesh.js');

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
    await b.Task.insert({ n: 0 });
    await b.Task.insert({ n: 1 });
    const doc = await a.Task.insert({ n: 2 });
    await settle(mesh.storages);
    assert.ok(b.localIdOf(doc.sid) !== undefined);
    assert.notStrictEqual(b.localIdOf(doc.sid), a.localIdOf(doc.sid), 'counted by each medium');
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
    const other = await db.insert({ $type: 'Task', '_id/x': 1, n: 3 });
    assert.deepStrictEqual(await db.get(other), { $type: 'Task', n: 3 });
    await db.close();
  });
});
