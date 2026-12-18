// The Database page (docs/guide/database.md) shows the regions of this file.
// tests/package/docs-examples.test.js runs it from an empty temporary directory.
import assert from 'node:assert/strict';
// #region open
import { createDatabase } from '@alexify/syncom/all';

const db = await createDatabase({ path: 'board' });
const sid = await db.insert({ title: 'Write the docs', done: false });
console.log(await db.get(sid)); // { title: 'Write the docs', done: false }
await db.close();
// #endregion open
assert.equal(db.stats().closed, true);

// #region memory
import { memoryEngine } from '@alexify/syncom/memory';

const scratch = await createDatabase({ engine: memoryEngine(), path: 'scratch' });
// #endregion memory
await scratch.close();

// #region options
const board = await createDatabase({
  path: 'board', // where the data lives: a directory, or a path in OPFS
  schema: { entities: { Task: { index: ['done'] } } }, // the collections
  logger: false, // or a console- or pino-shaped logger
  actor: 'ada', // who is writing, e.g. the signed-in user: kept with every op
});
// #endregion options
assert.deepEqual(await board.get(sid), { title: 'Write the docs', done: false });

// #region by-id
const taskSid = await board.insert({ title: 'Ship it', done: false });
await board.has(taskSid); // true
await board.update(taskSid, { done: true }); // change some fields
await board.unset(taskSid, 'done'); // remove a field
await board.set(taskSid, { title: 'Ship it today' }); // replace the record whole
console.log(await board.get(taskSid)); // { title: 'Ship it today' }
console.log(await board.list()); // every live sid, sorted
await board.delete(taskSid);
console.log(await board.get(taskSid)); // null
// #endregion by-id
assert.equal(await board.get(taskSid), null);
assert.deepEqual(await board.list(), [sid]);

// #region transact
const [first, second] = await board.transact(async (tx) => {
  const a = await tx.insert({ title: 'Plan the release', done: false });
  const b = await tx.insert({ title: 'Announce it', done: false, after: a });
  await tx.update(sid, { done: true });
  return [a, b];
});
// all three writes landed together, or none of them did
// #endregion transact
assert.equal((await board.get(second)).after, first);
assert.equal((await board.get(sid)).done, true);

// #region rollback
await board
  .transact(async (tx) => {
    await tx.update(first, { done: true });
    throw new Error('changed my mind');
  })
  .catch(() => {});
console.log((await board.get(first)).done); // false: nothing of the transaction was written
// #endregion rollback
assert.equal((await board.get(first)).done, false);

// #region swap
const claimed = await board.swap(first, { owner: 'ada' }, { done: false });
console.log(claimed); // true: `done` was still false, so `owner` was written
console.log(await board.swap(first, { owner: 'bob' }, { owner: null })); // false: nothing written
// #endregion swap
assert.equal(claimed, true);
assert.equal((await board.get(first)).owner, 'ada');

// #region invalid-id
try {
  await board.set('task 1', { title: 'A space is not allowed in a sid' });
} catch (error) {
  console.log(error.code); // 'ALX_ERR_INVALID_SID'
}
// #endregion invalid-id
await assert.rejects(() => board.set('task 1', { title: 'x' }), { name: 'DataError', code: 'ALX_ERR_INVALID_SID' });

// #region lock
try {
  await createDatabase({ path: 'board' });
} catch (error) {
  console.log(error.code); // 'ALX_ERR_LOCKED': board is open in this process already
}
// #endregion lock
await assert.rejects(() => createDatabase({ path: 'board', logger: false }), { code: 'ALX_ERR_LOCKED' });

// #region lock-wait
const waiting = createDatabase({ path: 'board', lock: 'wait', logger: false });
await board.close(); // releases the lock
const reopened = await waiting; // opens once board is closed
// #endregion lock-wait
assert.equal((await reopened.get(first)).owner, 'ada');

// #region closed
await reopened.close();
try {
  await reopened.insert({ title: 'Too late' });
} catch (error) {
  console.log(error.code); // 'ALX_ERR_CLOSED'
}
// #endregion closed
await assert.rejects(() => reopened.insert({ title: 'x' }), { code: 'ALX_ERR_CLOSED' });

// #region get-id
let n = 0;
const counted = await createDatabase({
  path: 'counted',
  logger: false,
  getSid: () => `task-${Date.now().toString(36)}-${(++n).toString(36)}`,
});
console.log(await counted.insert({ title: 'Sids sort by creation time' })); // 'task-mwi2k3c4-1'
// #endregion get-id
assert.match(await counted.insert({ title: 'x' }), /^task-[0-9a-z]+-2$/);

// #region flush
await counted.insert({ title: 'Durable in the log already' });
await counted.flush(); // the record files are on disk too
// #endregion flush
await counted.close();

// #region drop
import { dropDatabase } from '@alexify/syncom';

await dropDatabase('counted'); // a closed database, removed with its identity
// #endregion drop
const fresh = await createDatabase({ path: 'counted', logger: false });
assert.deepEqual(await fresh.list(), []);
await fresh.close();
