// The "Attach a large file" section of the Attachments page (docs/guide/attachments.md) shows the regions of this file.
// tests/package/docs-examples.test.js runs it from an empty temporary directory.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';

// A recording of a few mebibytes on disk, for the example to attach.
const recorded = randomBytes(3 * 1024 * 1024 + 500);
await writeFile('standup.webm', recorded);

// #region open
import { createReadStream } from 'node:fs';
import { createDatabase } from '@alexify/syncom/all';
import { sqliteEngine } from '@alexify/syncom/sqlite';
import { attachments } from '@alexify/syncom/attachments';

const engine = sqliteEngine({ file: 'board.sqlite' });
const board = await createDatabase({
  path: 'board',
  engine,
  plugins: [attachments()],
  schema: { entities: { Task: {} } },
});
// #endregion open

// #region put
const task = await board.Task.insert({ title: 'Watch the standup recording', done: false });

const entry = await board.attachments.put(task.sid, 'standup.webm', createReadStream('standup.webm'), {
  type: 'video/webm',
  onProgress: ({ bytes }) => console.log(`${bytes} bytes stored`),
});
console.log(entry.length); // 3146228
// #endregion put
assert.equal(entry.length, recorded.length);
assert.equal(entry.type, 'video/webm');

// #region read
const recording = await board.attachments.stream(task.sid, 'standup.webm');
console.log(recording.type, recording.length); // video/webm 3146228

let read = 0;
for await (const chunk of recording.bytes) read += chunk.length; // write each chunk to a response, a file…
console.log(read); // 3146228
// #endregion read
assert.equal(read, recorded.length);

// #region range
const part = await board.attachments.stream(task.sid, 'standup.webm', { start: 1_000_000, end: 1_000_016 });
const pieces = [];
for await (const chunk of part.bytes) pieces.push(chunk);
console.log(Buffer.concat(pieces).length); // 16
console.log(part.length); // 3146228: the whole attachment's, for a Content-Range header
// #endregion range
assert.deepEqual(Buffer.concat(pieces), recorded.subarray(1_000_000, 1_000_016));
assert.equal(part.length, recorded.length);

// #region cancel
const upload = new AbortController();
const slow = (async function* slow() {
  yield new Uint8Array(1024);
  upload.abort(new Error('the user cancelled the upload'));
  yield new Uint8Array(1024);
})();

const outcome = await board.attachments
  .put(task.sid, 'cancelled.bin', slow, { signal: upload.signal })
  .catch((error) => error.message);
console.log(outcome); // the user cancelled the upload
console.log(await board.attachments.has(task.sid, 'cancelled.bin')); // false: nothing was kept
// #endregion cancel
assert.equal(outcome, 'the user cancelled the upload');
assert.equal(await board.attachments.has(task.sid, 'cancelled.bin'), false);
assert.equal((await board.attachments.list(task.sid)).length, 1);

// A whole read past 64 MiB is refused by the entry's length; here the attachment is small, so both reads agree.
const whole = await board.attachments.get(task.sid, 'standup.webm');
assert.deepEqual(Buffer.from(whole.bytes), recorded);

await board.close();
await engine.close();
