'use strict';

// MongoDB driver syntax over the lean core with the plugins given by hand — `schema`, `query` and `mql`: the readers,
// the writers and a pipeline, the plugin's need of `query`; the run over /all (the filters, the updates, the cursors,
// /shared) is tests/mql.test.js.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const core = require('../index.js');
const { memoryEngine } = require('../src/memory/memory.js');
const { query } = require('../src/query/query.js');
const { schema } = require('../src/schema/schema.js');
const { mql } = require('../src/mql/mql.js');
const { INVALID_ARGUMENT } = require('./utils/errors.js');

describe('mql (lean core, plugins by hand)', () => {
  it('should put the driver’s methods on the collections of a core opened with query and mql, and read and write through them', async (t) => {
    const db = await core.createDatabase({
      engine: memoryEngine(),
      path: 'mql-lean',
      logger: false,
      plugins: [schema, query, mql],
      schema: { entities: { Task: {} } },
    });
    t.after(() => db.close().catch(() => {}));
    const one = await db.Task.insertOne({ sid: 't1', title: 'Write', done: false, points: 3 });
    assert.strictEqual(one.insertedSid, 't1');
    assert.strictEqual(one.insertedId, db.localIdOf('t1'));
    await db.Task.insertMany([
      { sid: 't2', title: 'Test', done: true, points: 5 },
      { sid: 't3', title: 'Ship', done: false, points: 8 },
    ]);
    const open = await db.Task.find(
      { done: false },
      { sort: { points: -1 }, projection: { sid: 1, title: 1, _id: 0 } },
    ).toArray();
    assert.deepStrictEqual(open, [
      { sid: 't3', title: 'Ship' },
      { sid: 't1', title: 'Write' },
    ]);
    assert.strictEqual((await db.Task.updateMany({ done: false }, { $set: { done: true } })).modifiedCount, 2);
    assert.deepStrictEqual(
      await db.Task.aggregate([{ $group: { _id: '$done', sum: { $sum: '$points' } } }]).toArray(),
      [{ _id: true, sum: 16 }],
    );
    assert.strictEqual((await db.Task.deleteOne({ sid: 't2' })).deletedCount, 1);
    assert.strictEqual(await db.Task.countDocuments(), 2);
    assert.strictEqual(await db.Task.estimatedDocumentCount(), 2);
  });

  it('should need the query plugin registered before it', async () => {
    await assert.rejects(async () => core.createDatabase({ engine: memoryEngine(), path: 'alone', plugins: [mql] }), {
      ...INVALID_ARGUMENT,
      message: /plugin 'mql' needs 'query'/,
    });
  });
});
