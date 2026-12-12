'use strict';

// The blobs store over S3 against a real S3 API: the real AWS SDK v3 client and a real service — an S3-compatible
// server in CI and on a developer's machine, AWS itself where the variables name it. Skipped unless S3_BUCKET is
// set; S3_ENDPOINT (none: AWS), S3_REGION, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY say where and as whom.
// What tests/utils/fake-aws-sdk.js says of the SDK is an assumption until this file holds the store to the service
// itself: the same contract suite, the same absences, the same refusal — and what no fake proves, the pages of a
// real list and a body that arrives in the network's own chunks.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const syncom = require('../src/all/all.js');
const { s3Blobs } = require('../src/s3/s3.js');
const { blobsEngine } = require('../src/blobs/blobs.js');
const { attachments } = require('../src/attachments/attachments.js');
const { runBlobStoreTests } = require('./suites/blob-store.js');

const bucket = process.env.S3_BUCKET;
// Everything this run writes lies under a prefix of its own, removed at the end.
const prefix = `syncom-test-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
let n = 0;
const vroot = async () => `/service-${++n}`;
const A = 'a'.repeat(64);

describe('the blobs store over S3 (a real S3 API)', { skip: bucket ? false : 'S3_BUCKET unset' }, () => {
  let sdk = null;
  let client = null;
  const store = () => s3Blobs({ client, sdk, bucket, prefix });

  before(async () => {
    sdk = require('@aws-sdk/client-s3');
    const options = { region: process.env.S3_REGION ?? 'us-east-1' };
    if (process.env.S3_ENDPOINT) {
      options.endpoint = process.env.S3_ENDPOINT;
      options.forcePathStyle = true;
    }
    if (process.env.S3_ACCESS_KEY_ID) {
      options.credentials = {
        accessKeyId: process.env.S3_ACCESS_KEY_ID,
        secretAccessKey: process.env.S3_SECRET_ACCESS_KEY,
      };
    }
    client = new sdk.S3Client(options);
    // A fresh server holds no bucket: made here where it is not there.
    try {
      await client.send(new sdk.HeadBucketCommand({ Bucket: bucket }));
    } catch {
      await client.send(new sdk.CreateBucketCommand({ Bucket: bucket }));
    }
  });

  after(async () => {
    if (client === null) return;
    // Every object under this run's prefix, whatever a failed test left.
    let token;
    do {
      const page = await client.send(
        new sdk.ListObjectsV2Command({ Bucket: bucket, Prefix: `${prefix}/`, ContinuationToken: token }),
      );
      for (const object of page.Contents ?? []) {
        await client.send(new sdk.DeleteObjectCommand({ Bucket: bucket, Key: object.Key }));
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token !== undefined);
    client.destroy();
  });

  runBlobStoreTests({ create: store, root: vroot });

  it('should answer null and false for a blob that is not there, and tell a bucket that is not there from it on a read and a write', async () => {
    const blobs = await store().open(await vroot());
    assert.strictEqual(await blobs.get(A), null);
    assert.strictEqual(await blobs.has(A), false);
    const nowhere = s3Blobs({ client, sdk, bucket: `${bucket}-that-is-not-there`, prefix });
    const lost = await nowhere.open(await vroot());
    assert.strictEqual(await lost.has(A), false, 'a HEAD cannot tell an absent bucket from an absent key');
    for (const call of [() => lost.get(A), () => lost.put(A, new Uint8Array([1])), () => lost.list()]) {
      await assert.rejects(call, (error) => {
        assert.strictEqual(error.code, 'ALX_ERR_BLOB_STORE_FAILED');
        assert.strictEqual(error.reason, 'NoSuchBucket');
        assert.strictEqual(error.statusCode, 404);
        assert.strictEqual(error.retry, false);
        assert.ok(error.cause instanceof Error);
        return true;
      });
    }
  });

  it('should read a body that arrives in the network’s own chunks, and a list longer than one page of the service', async () => {
    const blobs = await store().open(await vroot());
    // Six megabytes, each byte its place: a body of many chunks, read back whole and in order.
    const large = new Uint8Array(6 * 1024 * 1024);
    for (let i = 0; i < large.length; i++) large[i] = i % 251;
    await blobs.put(A, large);
    const read = await blobs.get(A);
    assert.strictEqual(read.length, large.length);
    assert.strictEqual(Buffer.compare(Buffer.from(read), Buffer.from(large)), 0);
    await blobs.remove(A);
    // A page of the service holds a thousand keys: one more, and the list is two pages.
    const digests = [];
    for (let i = 0; i < 1001; i++) digests.push(i.toString(16).padStart(64, '0'));
    for (let from = 0; from < digests.length; from += 32) {
      await Promise.all(digests.slice(from, from + 32).map((digest) => blobs.put(digest, new Uint8Array([1]))));
    }
    const listed = await blobs.list();
    assert.strictEqual(listed.length, 1001);
    assert.deepStrictEqual([...listed].sort(), digests);
  });

  it('should keep a database’s attachments in the bucket: put, read after a reopen, sweep, and remove(path) taking the rest', async (t2) => {
    const path = await vroot();
    const inner = syncom.memoryEngine();
    const open = async () => {
      const db = await syncom.createDatabase({
        engine: blobsEngine(inner, store()),
        path,
        logger: false,
        defer: 0,
        plugins: [attachments({ compression: 'gzip' })],
      });
      t2.after(() => db.close().catch(() => {}));
      return db;
    };
    const db = await open();
    const id = await db.insert({ title: 'with a file' });
    const bytes = new TextEncoder().encode('kept in a real bucket '.repeat(2000));
    const entry = await db.attachments.put(id, 'notes.txt', bytes, { type: 'text/plain' });
    assert.strictEqual(entry.encoding, 'gzip');
    await db.close();
    const again = await open();
    const read = await again.attachments.get(id, 'notes.txt');
    assert.strictEqual(read.type, 'text/plain');
    assert.strictEqual(Buffer.compare(Buffer.from(read.bytes), Buffer.from(bytes)), 0);
    const kept = await again.insert({ title: 'keeps its file' });
    await again.attachments.put(kept, 'kept.bin', new Uint8Array([1, 2, 3]));
    await again.attachments.remove(id, 'notes.txt');
    assert.deepStrictEqual(await again.attachments.sweep(), { blobs: 2, marked: 1, removed: 1, pending: 0 });
    await again.close();
    await blobsEngine(inner, store()).remove(path);
    assert.deepStrictEqual(await (await store().open(path)).list(), []);
  });
});
