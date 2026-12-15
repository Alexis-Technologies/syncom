// The S3 page (docs/guide/attachments-s3.md) shows the regions of this file.
// tests/package/docs-examples.test.js runs it from an empty temporary directory: through the real AWS SDK against
// the S3 API the S3_* variables name when S3_BUCKET is set (tests/utils/real-s3.js), through the SDK in memory the
// repository's tests run on otherwise. MongoDB is the in-memory driver of the tests either way; the client itself
// is attachments-s3-connect.mjs.
import assert from 'node:assert/strict';
import { createFakeMongo } from '../../tests/utils/fake-mongo.js';
import { createFakeS3 } from '../../tests/utils/fake-aws-sdk.js';
import { openRealS3, removeUnder } from '../../tests/utils/real-s3.js';

const real = process.env.S3_BUCKET ? await openRealS3() : null;
const fake = real === null ? createFakeS3({ buckets: ['my-app-attachments'] }) : null;
const { sdk, client } = real ?? fake;
const bucket = real?.bucket ?? 'my-app-attachments';
// A run against a service writes under a prefix of its own, removed at the end.
const prefix = real === null ? 'prod/' : `docs-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}/`;
const absentBucket = `${bucket}-that-is-not-there`;
const mongo = createFakeMongo();

// #region store
import { s3Blobs } from '@alexify/syncom/s3';

const store = s3Blobs({ client, sdk, bucket, prefix }); // nothing is asked of the bucket yet
// #endregion store

// #region open
import { createDatabase } from '@alexify/syncom/all';
import { attachments } from '@alexify/syncom/attachments';
import { blobsEngine } from '@alexify/syncom/blobs';
import { mongoEngine } from '@alexify/syncom/mongodb';

const engine = blobsEngine(mongoEngine({ client: mongo, name: 'board' }), store);
const db = await createDatabase({ path: 'board', engine, plugins: [attachments()] });
// #endregion open

// #region put
const task = await db.insert({ title: 'Quarterly report' });
const entry = await db.attachments.put(task, 'report.csv', 'quarter,revenue\nQ1,120\n', { type: 'text/csv' });

const file = await db.attachments.get(task, 'report.csv'); // read from the bucket
console.log(new TextDecoder().decode(file.bytes)); // quarter,revenue…

const listed = await client.send(new sdk.ListObjectsV2Command({ Bucket: bucket, Prefix: prefix }));
console.log(listed.Contents.map((object) => object.Key)); // [ 'prod/blobs/board/<the digest>' ]
// #endregion put
assert.equal(new TextDecoder().decode(file.bytes), 'quarter,revenue\nQ1,120\n');
assert.deepEqual(
  listed.Contents.map((object) => object.Key),
  [`${prefix}blobs/board/${entry.digest}`],
);
// #region stream
import { Readable } from 'node:stream';

// A file of 12 MiB as it would arrive: the body of an upload, a file read from disk.
const megabyte = new Uint8Array(1024 * 1024).fill(7);
const upload = Readable.from(Array.from({ length: 12 }, () => megabyte));

const recording = await db.attachments.put(task, 'standup.webm', upload, { type: 'video/webm' });
console.log(recording.length); // 12582912: sent as a multipart upload, 8 MiB a part

const part = await db.attachments.stream(task, 'standup.webm', { start: 0, end: 16 });
for await (const chunk of part.bytes) console.log(chunk.length); // 16: one ranged request
// #endregion stream
assert.equal(recording.length, 12 * 1024 * 1024);
assert.equal((await db.attachments.list(task)).length, 2);
{
  let read = 0;
  for await (const chunk of (await db.attachments.stream(task, 'standup.webm')).bytes) read += chunk.length;
  assert.equal(read, 12 * 1024 * 1024);
}
await db.attachments.remove(task, 'standup.webm');
await db.attachments.sweep();

// The record and its `_attachments` entry are in MongoDB; of the bytes it holds nothing.
await db.flush();
assert.equal(await mongo.db('board').collection('blobs').countDocuments({}), 0);
assert.ok((await mongo.db('board').collection('records').countDocuments({})) > 0);
assert.deepEqual((await db.get(task))._attachments, { 'report.csv': entry });

// #region input
const archive = s3Blobs({
  client,
  sdk,
  bucket,
  prefix,
  // Laid on every object the store creates.
  input: { ServerSideEncryption: 'aws:kms', SSEKMSKeyId: 'alias/attachments', StorageClass: 'STANDARD_IA' },
});
// #endregion input
if (fake !== null) {
  await (await archive.open('archive')).put('a'.repeat(64), new Uint8Array(4));
  const object = fake.objects(bucket).get(`prod/blobs/archive/${'a'.repeat(64)}`);
  assert.equal(object.input.ServerSideEncryption, 'aws:kms');
  assert.equal(object.input.SSEKMSKeyId, 'alias/attachments');
  assert.equal(object.input.StorageClass, 'STANDARD_IA');
  assert.equal(object.input.ContentType, 'application/octet-stream');
  await archive.remove('archive');
}

// #region failure
import { memoryEngine } from '@alexify/syncom/all';

// A store over a bucket that is not there: the service refuses the write.
const lost = s3Blobs({ client, sdk, bucket: absentBucket });
const other = await createDatabase({
  path: 'other',
  engine: blobsEngine(memoryEngine(), lost),
  plugins: [attachments()],
});
const note = await other.insert({ title: 'Note' });
try {
  await other.attachments.put(note, 'a.txt', 'hello');
} catch (error) {
  console.log(error.code, error.reason, error.statusCode, error.operation, error.retry);
  // ALX_ERR_BLOB_STORE_FAILED NoSuchBucket 404 put false
}
console.log(await other.attachments.list(note)); // []: the record names no bytes that were not stored
// #endregion failure
const refusal = await other.attachments.put(note, 'a.txt', 'hello').catch((error) => error);
assert.equal(refusal.code, 'ALX_ERR_BLOB_STORE_FAILED');
assert.equal(refusal.reason, 'NoSuchBucket');
assert.equal(refusal.statusCode, 404);
assert.equal(refusal.operation, 'put');
assert.equal(refusal.retry, false);
assert.deepEqual(await other.attachments.list(note), []);
await other.close();

// #region limits
// What the server hands its transport: sixteen transfers of an attachment at once, four for one device.
const unit = db.sync.unit({ limits: { blobsAtOnce: 16, blobsPerPeer: 4 } });
// #endregion limits
assert.equal(typeof unit.blobPut.handler, 'function');
assert.throws(() => db.sync.unit({ limits: { blobsAtOnce: 1.5 } }), { code: 'ALX_ERR_INVALID_ARGUMENT' });

// #region drop
import { dropDatabase } from '@alexify/syncom';

await db.close();
// Through the engine the database was opened with: its objects in the bucket go, then the database in MongoDB.
await dropDatabase('board', { engine });
// #endregion drop
const after = await client.send(new sdk.ListObjectsV2Command({ Bucket: bucket, Prefix: prefix }));
assert.equal(after.KeyCount, 0);
if (real !== null) {
  await removeUnder(real, prefix);
  client.destroy();
}
