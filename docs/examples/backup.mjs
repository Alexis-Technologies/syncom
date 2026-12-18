// The Backup page (docs/guide/backup.md) shows the regions of this file.
// tests/package/docs-examples.test.js runs it from an empty temporary directory.
import assert from 'node:assert/strict';
import { createDatabase } from '@alexify/syncom/all';
import { attachments } from '@alexify/syncom/attachments';

const schema = { entities: { Task: {} } };
const board = await createDatabase({ path: 'board', schema, plugins: [attachments()] });
const task = await board.Task.insert({ title: 'Back me up', done: false });

// #region write
import { writeFile, rename } from 'node:fs/promises';
import { exportJSON } from '@alexify/syncom/dump';

const backup = async (db, file) => {
  await writeFile(`${file}.tmp`, JSON.stringify(await exportJSON(db)));
  await rename(`${file}.tmp`, file); // a crash mid-write never leaves half a backup under the real name
};
await backup(board, 'board.backup.json');
// #endregion write

// #region restore
import { readFile } from 'node:fs/promises';
import { importJSON } from '@alexify/syncom/dump';

const restored = await createDatabase({ path: 'restored', schema });
const dump = JSON.parse(await readFile('board.backup.json', 'utf8'));
console.log(await importJSON(restored, dump)); // { mode: 'merge', records: 1, blobs: 0, missing: [] }
console.log(await restored.Task.get(task.sid)); // { title: 'Back me up', done: false, $type: 'Task' }
console.log(restored.nodeId === board.nodeId); // false: the records came back, as a new node
// #endregion restore
assert.deepEqual(await restored.Task.get(task.sid), { title: 'Back me up', done: false, $type: 'Task' });
assert.notEqual(restored.nodeId, board.nodeId);
await restored.close();

const bytes = new Uint8Array([137, 80, 78, 71]);
await board.attachments.put(task.sid, 'screenshot.png', bytes, { type: 'image/png' });
// #region attachments
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { exportBlobs } from '@alexify/syncom/dump';

// The dump, and a directory beside it with one file per attachment, named by its SHA-256.
const backupWithFiles = async (db, dir) => {
  await mkdir(`${dir}/blobs`, { recursive: true });
  const records = await exportJSON(db);
  const skip = (digest) => existsSync(`${dir}/blobs/${digest}`); // an earlier backup saved it
  for await (const { digest, chunks } of exportBlobs(db, records, { skip })) {
    if (chunks === null) continue; // this node has the entry but never had the bytes
    await writeFile(`${dir}/blobs/${digest}.tmp`, chunks);
    await rename(`${dir}/blobs/${digest}.tmp`, `${dir}/blobs/${digest}`);
  }
  await writeFile(`${dir}/dump.json.tmp`, JSON.stringify(records));
  await rename(`${dir}/dump.json.tmp`, `${dir}/dump.json`); // last: a dump is there once its files are
};
await backupWithFiles(board, 'board-backup');
// #endregion attachments

// #region restore-attachments
import { createReadStream } from 'node:fs';

const whole = await createDatabase({ path: 'whole', schema, plugins: [attachments()] });
const saved = JSON.parse(await readFile('board-backup/dump.json', 'utf8'));
const blobs = (digest) => {
  const file = `board-backup/blobs/${digest}`;
  return existsSync(file) ? createReadStream(file) : null;
};
console.log(await importJSON(whole, saved, { blobs })); // { mode: 'merge', records: 1, blobs: 1, missing: [] }
// #endregion restore-attachments
assert.deepEqual([...(await whole.attachments.get(task.sid, 'screenshot.png')).bytes], [...bytes]);
await whole.close();
// The next backup of the same directory writes the new files alone.
const { readdir, stat } = await import('node:fs/promises');
const [file] = await readdir('board-backup/blobs');
const before = await stat(`board-backup/blobs/${file}`);
await board.attachments.put(task.sid, 'notes.txt', 'Seen on Safari', { type: 'text/plain' });
await backupWithFiles(board, 'board-backup');
assert.equal((await readdir('board-backup/blobs')).length, 2);
assert.equal((await stat(`board-backup/blobs/${file}`)).mtimeMs, before.mtimeMs);

// #region schedule
let changed = false;
board.on('transaction', () => {
  changed = true; // every turn that changed something: a local write, a peer's page
});
const backupIfChanged = async () => {
  if (!changed) return;
  changed = false;
  await backup(board, 'board.backup.json');
};
const timer = setInterval(backupIfChanged, 10 * 60 * 1000); // every ten minutes, when something changed
// #endregion schedule
await board.Task.insert({ title: 'Written after the first backup', done: false });
await backupIfChanged();
clearInterval(timer);
assert.equal(JSON.parse(await readFile('board.backup.json', 'utf8')).records.length, 2);
await board.close();

// #region cold
import { filesEngine, defaultFsi } from '@alexify/syncom';
import { copyEngine } from '@alexify/syncom/engines';

const files = filesEngine(defaultFsi); // the files under the working directory
await copyEngine(files, files, { path: 'board', targetPath: 'backups/board-2026-11-15' }); // board is closed
// #endregion cold
const copy = await createDatabase({ path: 'backups/board-2026-11-15', schema });
assert.equal(copy.nodeId, board.nodeId);
assert.equal(await copy.Task.select({}).count(), 2);
await copy.close();
