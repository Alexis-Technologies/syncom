// The MongoDB syntax page (docs/guide/mongodb-syntax.md) shows the regions of this file: a collection of the task
// board written and read through the MongoDB driver's methods, over the memory engine.
// tests/package/docs-examples.test.js runs it from an empty temporary directory.
import assert from 'node:assert/strict';

const log = [];
const say = console.log;
console.log = (...args) => {
  log.push(args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '));
  say(...args);
};

// #region open
import { createDatabase, memoryEngine } from '@alexify/syncom/all'; // the mql plugin is in /all

const db = await createDatabase({ engine: memoryEngine(), path: 'board', schema: { entities: { Task: {} } } });
const tasks = db.Task; // a collection, with the driver's methods beside syncom's own
// #endregion open

// #region insert
const one = await tasks.insertOne({ sid: 'write-docs', title: 'Write the docs', done: false, points: 3 });
console.log(one); // { acknowledged: true, insertedId: 1, insertedSid: 'write-docs' }

const many = await tasks.insertMany([
  { title: 'Test the release', done: true, points: 5, tags: ['qa'] },
  { title: 'Ship it', done: false, points: 8, tags: ['ops', 'qa'] },
]);
console.log(many.insertedCount, many.insertedIds); // 2 { '0': 2, '1': 3 }
// #endregion insert
assert.deepEqual(one, { acknowledged: true, insertedId: 1, insertedSid: 'write-docs' });
assert.equal(log[1], '2 {"0":2,"1":3}');
log.length = 0;

// #region find
const open = await tasks
  .find({ done: false, points: { $gte: 3 } }, { projection: { title: 1, points: 1 } })
  .sort({ points: -1 })
  .toArray();
console.log(open);
// [ { _id: 3, title: 'Ship it', points: 8 }, { _id: 1, title: 'Write the docs', points: 3 } ]

const first = await tasks.findOne({ tags: 'qa' }, { sort: { points: 1 } });
console.log(first.sid === many.insertedSids[0], first.title); // true Test the release
console.log(await tasks.countDocuments({ tags: { $exists: true } })); // 2
// #endregion find
assert.deepEqual(open, [
  { _id: 3, title: 'Ship it', points: 8 },
  { _id: 1, title: 'Write the docs', points: 3 },
]);
assert.deepEqual(log.slice(1), ['true Test the release', '2']);
log.length = 0;

// #region ids
const doc = await tasks.findOne({ _id: 1 });
console.log(doc); // { _id: 1, sid: 'write-docs', title: 'Write the docs', done: false, points: 3 }
console.log(db.localIdOf('write-docs')); // 1 — the storage's own id of the record
// #endregion ids
assert.deepEqual(doc, { _id: 1, sid: 'write-docs', title: 'Write the docs', done: false, points: 3 });
log.length = 0;

// #region update
const done = await tasks.updateOne({ sid: 'write-docs' }, { $set: { done: true, 'review.by': 'ada' } });
console.log(done.matchedCount, done.modifiedCount); // 1 1

await tasks.updateMany({ tags: 'qa' }, { $push: { tags: 'release' }, $inc: { votes: 1 } });
console.log(await tasks.findOne({ title: 'Ship it' }, { projection: { _id: 0, tags: 1, votes: 1 } }));
// { tags: [ 'ops', 'qa', 'release' ], votes: 1 }
// #endregion update
assert.deepEqual(log, ['1 1', '{"tags":["ops","qa","release"],"votes":1}']);
log.length = 0;

// #region counter
await tasks.updateOne({ sid: 'page-views' }, { $inc: { views: 1 } }, { upsert: true }); // makes the record
await tasks.updateOne({ sid: 'page-views' }, { $inc: { views: 1 } }, { upsert: true }); // adds to it
console.log((await tasks.findOne({ sid: 'page-views' })).views); // 2

await tasks.updateOne({ sid: 'write-docs' }, { $inc: { points: 1 } }).catch((error) => console.log(error.code));
// ALX_ERR_FIELD_KIND — `points` was written as a value: a register, not a counter
// #endregion counter
assert.deepEqual(log, ['2', 'ALX_ERR_FIELD_KIND']);
log.length = 0;

// #region bulk
const result = await tasks.bulkWrite([
  { insertOne: { document: { sid: 'retro', title: 'Hold the retro', done: false, points: 1 } } },
  { updateOne: { filter: { sid: 'retro' }, update: { $set: { done: true } } } },
  { deleteOne: { filter: { sid: 'page-views' } } },
]);
console.log(result.insertedCount, result.modifiedCount, result.deletedCount); // 1 1 1

await tasks.insertMany([{ sid: 'retro' }, { sid: 'demo', title: 'Demo' }], { ordered: false }).catch((error) => {
  console.log(error.code, error.writeErrors[0].index, error.result.insertedCount); // ALX_ERR_BULK_WRITE 0 1
});
// #endregion bulk
assert.deepEqual(log, ['1 1 1', 'ALX_ERR_BULK_WRITE 0 1']);
log.length = 0;

// #region aggregate
const byState = await tasks
  .aggregate([
    { $match: { points: { $exists: true } } },
    { $group: { _id: '$done', tasks: { $sum: 1 }, points: { $sum: '$points' } } },
    { $sort: { points: -1 } },
  ])
  .toArray();
console.log(byState); // [ { _id: true, tasks: 3, points: 9 }, { _id: false, tasks: 1, points: 8 } ]

const tagged = await tasks
  .aggregate([{ $unwind: '$tags' }, { $group: { _id: '$tags', n: { $sum: 1 } } }, { $sort: { n: -1, _id: 1 } }])
  .toArray();
console.log(tagged); // [ { _id: 'qa', n: 2 }, { _id: 'release', n: 2 }, { _id: 'ops', n: 1 } ]
// #endregion aggregate
assert.deepEqual(byState, [
  { _id: true, tasks: 3, points: 9 },
  { _id: false, tasks: 1, points: 8 },
]);
assert.deepEqual(tagged, [
  { _id: 'qa', n: 2 },
  { _id: 'release', n: 2 },
  { _id: 'ops', n: 1 },
]);
log.length = 0;

// #region lean
import { createDatabase as createCore } from '@alexify/syncom';
import { schema } from '@alexify/syncom/schema';
import { query } from '@alexify/syncom/query';
import { mql } from '@alexify/syncom/mql';

const lean = await createCore({
  engine: memoryEngine(),
  path: 'lean',
  plugins: [schema, query, mql], // mql needs query registered before it
  schema: { entities: { Note: {} } },
});
await lean.Note.insertOne({ text: 'hello' });
console.log(await lean.Note.countDocuments({ text: /^h/ })); // 1
// #endregion lean
assert.deepEqual(log, ['1']);
log.length = 0;

// #region caller
// A database whose filters come from the callers of a request: no pattern, smaller bounds.
const exposed = await createDatabase({
  engine: memoryEngine(),
  path: 'public',
  schema: { entities: { Task: {} } },
  mql: { regex: false, limits: { stageRows: 1000, batch: 100 } },
});
await exposed.Task.insertOne({ title: 'Write the report' });
const fromRequest = { title: { $regex: '^(a+)+$' } }; // what a caller sent
try {
  await exposed.Task.findOne(fromRequest);
} catch (error) {
  console.log(error.name); // ArgumentError: nothing was read
}
console.log(await exposed.Task.countDocuments({ title: 'Write the report' })); // 1: a filter without a pattern runs
// #endregion caller
assert.deepEqual(log, ['ArgumentError', '1']);
await exposed.close();

await lean.close();
await db.close();
