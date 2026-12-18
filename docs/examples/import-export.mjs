// The JSON import and export page (docs/guide/import-export.md) shows the regions of this file.
// tests/package/docs-examples.test.js runs it from an empty temporary directory.
import assert from 'node:assert/strict';
import { createDatabase } from '@alexify/syncom/all';
import { memoryEngine } from '@alexify/syncom/memory';
import { attachments } from '@alexify/syncom/attachments';

const schema = { entities: { Task: {}, Note: {} } };
const board = await createDatabase({ path: 'board', schema });
const task = await board.Task.insert({ title: 'Write the docs', done: false });
await board.inc(task.sid, 'votes', 2);
const gone = await board.Task.insert({ title: 'Deleted', done: true });
await board.Task.delete(gone.sid);
await board.Note.insert({ text: 'not a task' });

// #region export
import { exportJSON } from '@alexify/syncom/dump';

const dump = await exportJSON(board);
console.log(Object.keys(dump)); // [ 'format', 'node', 'schema', 'kinds', 'eventId', 'vector', 'meta', 'records' ]
console.log(dump.records.length); // 3: the live records and the tombstone, each with its meta
// #endregion export
assert.deepEqual(Object.keys(dump), ['format', 'node', 'schema', 'kinds', 'eventId', 'vector', 'meta', 'records']);
assert.equal(dump.records.length, 3);
assert.equal(dump.records.filter((record) => record.deleted).length, 1);

// #region plain
const tasks = await exportJSON(board, { collections: ['Task'], meta: false });
console.log(tasks.records); // [ { sid: '…', data: { title: 'Write the docs', done: false, $type: 'Task', votes: 2 } } ]
// #endregion plain
assert.deepEqual(tasks.records, [
  { sid: task.sid, data: { title: 'Write the docs', done: false, $type: 'Task', votes: 2 } },
]);

// #region pages
import { exportPages } from '@alexify/syncom/dump';

let count = 0;
for await (const page of exportPages(board, { limit: 2 })) count += page.length; // 2 records, then 1
console.log(count); // 3
// #endregion pages
assert.equal(count, 3);

// #region merge
import { importJSON } from '@alexify/syncom/dump';

const copy = await createDatabase({ engine: memoryEngine(), path: 'copy', schema });
console.log(await importJSON(copy, dump)); // { mode: 'merge', records: 3, blobs: 0, missing: [] }
console.log(await copy.Task.get(task.sid)); // { title: 'Write the docs', done: false, $type: 'Task', votes: 2 }
// #endregion merge
assert.deepEqual(await copy.Task.get(task.sid), { title: 'Write the docs', done: false, $type: 'Task', votes: 2 });
assert.equal(await copy.get(gone.sid), null);
await copy.inc(task.sid, 'votes', 1);
assert.equal((await copy.get(task.sid)).votes, 3, 'the counter merged as a counter');

// #region insert
const fresh = await createDatabase({ engine: memoryEngine(), path: 'fresh', schema });
console.log(await importJSON(fresh, dump, { mode: 'insert' })); // { mode: 'insert', records: 3, blobs: 0, missing: [] }
// #endregion insert
assert.equal((await fresh.get(task.sid)).title, 'Write the docs');
assert.equal(await fresh.get(gone.sid), null);

// #region foreign
const fromElsewhere = {
  records: [
    { sid: 'legacy-1', data: { $type: 'Task', title: 'From the old app', done: false } },
    { sid: 'legacy-2', data: { $type: 'Task', title: 'Removed there' }, deleted: true },
  ],
};
await importJSON(fresh, fromElsewhere, { mode: 'insert' });
console.log(await fresh.Task.get('legacy-1')); // { $type: 'Task', title: 'From the old app', done: false }
// #endregion foreign
assert.equal((await fresh.Task.get('legacy-1')).title, 'From the old app');
assert.equal(await fresh.get('legacy-2'), null);

// #region older
// Version 2 renames `title` to `name`; `dump` was made under version 1.
const v2 = await createDatabase({
  engine: memoryEngine(),
  path: 'v2',
  schema: {
    ...schema,
    version: 2,
    migrations: { 2: { Task: { up: ({ title, ...rest }) => ({ ...rest, name: title }) } } },
  },
});
await importJSON(v2, dump); // or { mode: 'insert' }: either way the records read as version 2
console.log((await v2.Task.get(task.sid)).name); // 'Write the docs'
// #endregion older
assert.equal((await v2.Task.get(task.sid)).name, 'Write the docs');
assert.equal((await v2.Task.get(task.sid)).title, undefined);

// #region newer
await v2.Task.insert({ name: 'Written under version 2' });
const refused = await importJSON(fresh, await exportJSON(v2), { mode: 'insert' }).catch((error) => error);
console.log(refused.code, refused.reason); // ALX_ERR_SCHEMA_MISMATCH version: `fresh` still runs version 1
// #endregion newer
assert.equal(refused.code, 'ALX_ERR_SCHEMA_MISMATCH');
assert.equal(refused.reason, 'version');

// A pair of databases with the attachments plugin: `laptop` holds a task with a screenshot, `server` is empty.
const openWithFiles = (path) => createDatabase({ engine: memoryEngine(), path, schema, plugins: [attachments()] });
const laptop = await openWithFiles('laptop');
const server = await openWithFiles('server');
const bug = await laptop.Task.insert({ title: 'Fix the login page', done: false });
await laptop.attachments.put(bug.sid, 'screenshot.png', new Uint8Array([137, 80, 78, 71]), { type: 'image/png' });

// #region blobs
import { exportBlobs } from '@alexify/syncom/dump';

const tasksDump = await exportJSON(laptop);
const imported = await importJSON(server, tasksDump, { blobs: exportBlobs(laptop, tasksDump) });
console.log(imported); // { mode: 'merge', records: 1, blobs: 1, missing: [] }
console.log((await server.attachments.get(bug.sid, 'screenshot.png')).bytes); // Uint8Array(4) [ 137, 80, 78, 71 ]
// #endregion blobs
assert.deepEqual(imported, { mode: 'merge', records: 1, blobs: 1, missing: [] });
assert.deepEqual([...(await server.attachments.get(bug.sid, 'screenshot.png')).bytes], [137, 80, 78, 71]);

const phone = await openWithFiles('phone');
// #region missing
const { missing } = await importJSON(phone, tasksDump); // no `blobs`: the records alone
console.log(missing); // [ '0f4636…' ]: the digests of the attachments whose bytes this database lacks
// #endregion missing
assert.equal(missing.length, 1);
assert.match(missing[0], /^0f4636/);

await Promise.all([board.close(), copy.close(), fresh.close(), v2.close()]);
await Promise.all([laptop.close(), server.close(), phone.close()]);
