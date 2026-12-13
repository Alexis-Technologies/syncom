// The attachment store page (docs/guide/attachments-store.md) shows the regions of this file.
// tests/package/docs-examples.test.js runs it from an empty temporary directory.
import assert from 'node:assert/strict';

// #region wrap
import { createDatabase, memoryEngine } from '@alexify/syncom/all';
import { attachments } from '@alexify/syncom/attachments';
import { blobsEngine, memoryBlobs } from '@alexify/syncom/blobs';

const store = memoryBlobs(); // a stand-in for this page: a store that keeps the bytes in memory
const engine = blobsEngine(memoryEngine(), store);

const board = await createDatabase({ path: 'board', engine, plugins: [attachments()] });
// #endregion wrap

// #region put
const task = await board.insert({ title: 'Ship the release' });
await board.attachments.put(task, 'notes.txt', 'Tag, build, publish.', { type: 'text/plain' });

const notes = await board.attachments.get(task, 'notes.txt');
console.log(new TextDecoder().decode(notes.bytes)); // Tag, build, publish.
console.log(store.size('board')); // 1 — the bytes are in the store, the record is in the engine
// #endregion put
assert.equal(new TextDecoder().decode(notes.bytes), 'Tag, build, publish.');
assert.equal(store.size('board'), 1);
assert.equal(board.engine.name, 'memory');
await board.close();

// #region own
import { access, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// A store over a directory: one folder for a database, one file for a blob.
const directoryBlobs = (root) => {
  const folderOf = (path) => join(root, `db-${encodeURIComponent(path)}`);
  // A file that is not there is an answer; any other failure of the disk is the caller's to hear.
  const absent = (error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  };
  return {
    name: 'directory',
    async open(path) {
      const folder = folderOf(path);
      return {
        get: (digest) => readFile(join(folder, digest)).catch(absent),
        has: async (digest) => (await access(join(folder, digest)).catch(absent)) !== null,
        list: () => readdir(folder).catch(() => []),
        async put(digest, bytes) {
          await mkdir(folder, { recursive: true });
          // Written beside its name and moved onto it: a blob is there whole, or not there.
          await writeFile(join(folder, `${digest}.part`), bytes);
          await rename(join(folder, `${digest}.part`), join(folder, digest));
        },
        remove: (digest) => rm(join(folder, digest), { force: true }),
      };
    },
    remove: (path) => rm(folderOf(path), { recursive: true, force: true }),
  };
};
// #endregion own

// #region use
const files = blobsEngine(memoryEngine(), directoryBlobs('./attachments'));
const onDisk = await createDatabase({ path: 'board', engine: files, plugins: [attachments()] });
const report = await onDisk.insert({ title: 'Monthly report' });
await onDisk.attachments.put(report, 'report.csv', 'day,tasks\n1,4\n', { type: 'text/csv' });
console.log(await readdir('./attachments/db-board')); // [ '9f2c…' ]: one file, named by the digest
// #endregion use
const held = await readdir('./attachments/db-board');
assert.equal(held.length, 1);
assert.match(held[0], /^[0-9a-f]{64}$/);
assert.equal(new TextDecoder().decode((await onDisk.attachments.get(report, 'report.csv')).bytes), 'day,tasks\n1,4\n');
// What is under the folder and is no blob is neither listed nor swept: the wrapper answers the digests alone.
await writeFile('./attachments/db-board/README.txt', 'not a blob');
assert.deepEqual(await onDisk.attachments.sweep(), { blobs: 1, marked: 1, removed: 0, pending: 0, sessions: 0 });
await onDisk.close();

// #region sealed
import { atRest } from '@alexify/syncom/encryption';

const key = crypto.getRandomValues(new Uint8Array(32)); // keep it: the same key opens the database again
const sealed = await createDatabase({
  path: 'vault',
  engine: blobsEngine(atRest(memoryEngine(), { key }), atRest(directoryBlobs('./sealed'), { key })),
  plugins: [attachments()],
});
// #endregion sealed
const secret = await sealed.insert({ title: 'Sealed' });
const entry = await sealed.attachments.put(secret, 'plan.txt', 'not in the clear', { type: 'text/plain' });
const onDiskBytes = await readFile(`./sealed/db-vault/${entry.digest}`);
// Sealed: a segment's tag and the blob's own key more than the text.
assert.equal(onDiskBytes.length, 'not in the clear'.length + 16 + 60);
assert.equal(onDiskBytes.includes('not in the clear'), false);
assert.equal(new TextDecoder().decode((await sealed.attachments.get(secret, 'plan.txt')).bytes), 'not in the clear');
await sealed.close();

// #region drop
import { dropDatabase } from '@alexify/syncom';

// Through the engine the database was opened with: the wrapper removes the store's blobs, then the database.
await dropDatabase('board', { engine: files });
// #endregion drop
assert.deepEqual(await readdir('./attachments'), [], 'the folder of the database went with it');
