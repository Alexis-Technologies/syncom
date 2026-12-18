// The Branches page (docs/guide/branches.md) shows the regions of this file.
// tests/package/docs-examples.test.js runs it from an empty temporary directory.
import assert from 'node:assert/strict';
import { createDatabase } from '@alexify/syncom/all';
import { attachments } from '@alexify/syncom/attachments';

const schema = { entities: { Task: {} } };
const board = await createDatabase({ path: 'board', schema, plugins: [attachments()] });
const task = await board.Task.insert({ title: 'Plan the release' });
const before = board.log.lastEventId;
await board.tag('v1');

// #region branch
import { branch, merge, branchInfo, drop } from '@alexify/syncom/branch';

const draft = await branch(board, { path: 'board-draft', schema }); // a new database, at board's present
await draft.Task.update(task.sid, { title: 'Plan the release, reworked' }); // a database like any other
await board.inc(task.sid, 'votes', 1); // the parent moves on meanwhile

console.log(await merge(draft, { into: board })); // { ops: 1, pages: 1, joined: false, blobs: 0, missing: [] }
console.log(await board.Task.get(task.sid));
// { title: 'Plan the release, reworked', '$type': 'Task', votes: 1 }: both sides kept
await merge(board, { into: draft }); // and the parent's news the other way
// #endregion branch
assert.deepEqual(await board.Task.get(task.sid), { title: 'Plan the release, reworked', $type: 'Task', votes: 1 });
assert.deepEqual(await draft.Task.get(task.sid), await board.Task.get(task.sid));
assert.deepEqual(
  await merge(draft, { into: board }),
  { ops: 0, pages: 0, joined: false, blobs: 0, missing: [] },
  'nothing left to hand over',
);

await board.attachments.put(task.sid, 'plan.txt', 'Ship on Friday', { type: 'text/plain' });
// #region attachments
const review = await branch(board, { path: 'board-review', schema }); // the files of board's records come along
await review.attachments.put(task.sid, 'notes.txt', 'Looks good', { type: 'text/plain' });
const handed = await merge(review, { into: board });
console.log(handed.blobs, handed.missing); // 1 []: the one file board did not have

const light = await branch(board, { path: 'board-light', schema, attachments: false }); // the records alone
console.log((await branchInfo(light)).missing.count); // 2: the files this branch is without
// #endregion attachments
assert.deepEqual([handed.blobs, handed.missing], [1, []]);
const textOf = async (db, name) => new TextDecoder().decode((await db.attachments.get(task.sid, name)).bytes);
assert.equal(await textOf(review, 'plan.txt'), 'Ship on Friday');
assert.equal(await textOf(board, 'notes.txt'), 'Looks good');
assert.equal((await branchInfo(light)).missing.count, 2);
await drop(review);
await drop(light);

// #region from
const atTag = await branch(board, { path: 'board-v1', from: { tag: 'v1' }, schema });
const atVersion = await branch(board, { path: 'board-before', from: { at: before }, schema });
console.log((await atTag.Task.get(task.sid)).title); // 'Plan the release'
// #endregion from
assert.equal((await atTag.Task.get(task.sid)).title, 'Plan the release');
assert.equal((await atVersion.Task.get(task.sid)).title, 'Plan the release');

// #region info
console.log(await branchInfo(draft));
// { parent: '<board's node id>', forkedAt: { eventId, vector, ts, tag: null, at: null }, createdAt,
//   missing: { count: 0, sample: [] } }
console.log(await branchInfo(board)); // null: board is no branch
await drop(draft); // closed, and its files removed
// #endregion info
assert.equal(await branchInfo(board), null);
assert.equal((await branchInfo(atTag)).forkedAt.tag, 'v1');
await assert.rejects(branch(board, { path: 'board-v1', schema }), { code: 'ALX_ERR_BRANCH_EXISTS' });
await assert.rejects(drop(board), TypeError);
await drop(atTag);
await drop(atVersion);
await board.close();
