// The Query page (docs/guide/query.md, "Find a record by its storage id") shows the regions of this file.
// tests/package/docs-examples.test.js runs it from an empty temporary directory.
import assert from 'node:assert/strict';
import { memoryEngine } from '@alexify/syncom/memory';
// #region local-id
import { createDatabase } from '@alexify/syncom/all';

const db = await createDatabase({
  engine: memoryEngine(),
  path: 'board',
  schema: { entities: { Task: { index: ['_id'] } } },
  logger: false,
});
const task = await db.Task.insert({ title: 'Write the docs' });
await db.flush(); // the storage gives the id when the write lands: at once with `defer: 0`, within 16 ms otherwise
console.log(task.sid, task._id); // '0b9f…', 1: the record's sid, and its id in this storage
const row = await db.Task.select({ _id: task._id }).one(); // { title, $type, sid, _id }
const newest = await db.Task.select({}).desc('_id').limit(10).fetch(); // the last ten this storage made
// #endregion local-id
assert.equal(row.sid, task.sid);
assert.equal(newest[0]._id, task._id);
assert.equal(db.localIdOf(task.sid), task._id);
assert.equal(Object.hasOwn(await db.get(task.sid), '_id'), false);
await db.close();
