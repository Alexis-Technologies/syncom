'use strict';

// The blobs store over S3 against a real S3 API: the real AWS SDK v3 client and a real service — an S3-compatible
// server in CI and on a developer's machine, AWS itself where the variables name it. Skipped unless S3_BUCKET is
// set; S3_ENDPOINT (none: AWS), S3_REGION, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY say where and as whom.
// What tests/utils/fake-aws-sdk.js says of the SDK is an assumption until this file holds the store to the service
// itself: the same contract suite, the same absences, the same refusal — and what no fake proves, the pages of a
// real list and a body that arrives in the network's own chunks; a stream as a multipart upload that shows nothing
// until it is completed, a ranged read, the uploads a service lists and lets go of.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const syncom = require('../src/all/all.js');
const { s3Blobs } = require('../src/s3/s3.js');
const { keyspaceOf, uploadsOf } = require('../src/s3/store.js');
const { blobsEngine } = require('../src/blobs/blobs.js');
const { attachments } = require('../src/attachments/attachments.js');
const { runBlobStoreTests } = require('./suites/blob-store.js');
const { runBlobStreamTests, bytesOf: readOf, pattern } = require('./suites/blobs.js');
const { openRealS3, removeUnder } = require('./utils/real-s3.js');
const { waitUntil } = require('./utils/mesh.js');

const bucket = process.env.S3_BUCKET;
// Everything this run writes lies under a prefix of its own, removed at the end.
const prefix = `syncom-test-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
let n = 0;
const vroot = async () => `/service-${++n}`;
const A = 'a'.repeat(64);
const MIB = 1024 * 1024;
// The smallest part S3 takes.
const PART = 5 * MIB;
const HOUR = 3600 * 1000;
const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

describe('the blobs store over S3 (a real S3 API)', { skip: bucket ? false : 'S3_BUCKET unset' }, () => {
  let sdk = null;
  let client = null;
  const store = (options = {}) => s3Blobs({ client, sdk, bucket, prefix, ...options });
  // The keyspace of a path behind the wrapper's door, as a database reaches it, and where its keys lie.
  const through = async (options = {}) => {
    const path = await vroot();
    const kept = store({ partSize: PART, ...options });
    const { blobs } = await blobsEngine(syncom.memoryEngine(), kept).open(path);
    return { kept, blobs, path, under: keyspaceOf(`${prefix}/`, path), uploads: uploadsOf(`${prefix}/`, path) };
  };
  const send = (name, input) => client.send(new sdk[name]({ Bucket: bucket, ...input }));
  const uploadsAt = async (under) => (await send('ListMultipartUploadsCommand', { Prefix: under })).Uploads ?? [];
  // A session's write resolves while its part is still on its way: the upload is there a moment later.
  const begun = (under, count = 1) => waitUntil(async () => (await uploadsAt(under)).length === count);
  const keysAt = async (under) =>
    ((await send('ListObjectsV2Command', { Prefix: under })).Contents ?? []).map((o) => o.Key);

  before(async () => {
    ({ sdk, client } = await openRealS3());
  });

  after(async () => {
    if (client === null) return;
    // Every object under this run's prefix, whatever a failed test left.
    await removeUnder({ sdk, client, bucket }, `${prefix}/`);
    client.destroy();
  });

  runBlobStoreTests({ create: store, root: vroot });

  // The stream members, as every keyspace has them. A session's age cannot be made here — the service says when an
  // upload began, and a request signed a day ahead is refused — so `collect` is held to its age below, on a client
  // whose clock is set back as this process's is moved on.
  describe('the stream contract through the door', () => {
    runBlobStreamTests({ open: async () => (await through()).blobs, ages: 0 });
  });

  it('should send a stream as a multipart upload that shows nothing until it is completed — at the blob’s key where the digest is known, under uploads/ and copied where it is not — and read it by a range', async () => {
    const { blobs, under, uploads } = await through();
    const bytes = pattern(2 * PART + 4321, 3);
    const digest = sha(bytes);
    // The digest known: the parts go to the blob's own key.
    const known = await blobs.write({ digest, length: bytes.length });
    for (let at = 0; at < bytes.length; at += MIB) await known.write(bytes.subarray(at, at + MIB));
    await begun(under);
    const flying = await uploadsAt(under);
    assert.deepStrictEqual(
      flying.map((upload) => upload.Key),
      [under + digest],
    );
    assert.ok(flying[0].Initiated instanceof Date, 'the service says when an upload began');
    assert.strictEqual(await blobs.has(digest), false);
    assert.strictEqual(await blobs.read(digest), null);
    assert.deepStrictEqual(await blobs.list(), []);
    await known.commit(digest);
    assert.deepStrictEqual(await uploadsAt(under), []);
    assert.strictEqual(await blobs.size(digest), bytes.length);
    const head = await send('HeadObjectCommand', { Key: under + digest });
    assert.strictEqual(head.ContentType, 'application/octet-stream');
    // Whole, in the network's own chunks, and by ranges across the parts' seams.
    const reading = await blobs.read(digest);
    assert.strictEqual(reading.size, bytes.length);
    const hash = crypto.createHash('sha256');
    let count = 0;
    for await (const chunk of reading.chunks) {
      hash.update(chunk);
      count++;
    }
    assert.strictEqual(hash.digest('hex'), digest);
    assert.ok(count > 1, `${count} chunks`);
    for (const [start, end] of [
      [PART - 2, PART + 2],
      [2 * PART - 1, undefined],
      [0, 5],
    ]) {
      const part = await blobs.read(digest, { start, end });
      assert.strictEqual(part.size, bytes.length);
      assert.deepStrictEqual(await readOf(part), [...bytes.subarray(start, end ?? bytes.length)].slice(0, 5000));
    }
    // A range that begins at the blob's end, and a reader that leaves early.
    assert.deepStrictEqual(await readOf(await blobs.read(digest, { start: bytes.length })), []);
    for await (const chunk of (await blobs.read(digest)).chunks) {
      assert.ok(chunk.length > 0);
      break;
    }
    // The digest not known until the end: uploaded under uploads/, copied under it, the upload's object gone.
    const other = pattern(PART + 99, 4);
    const unknown = await blobs.write();
    await unknown.write(other);
    await begun(uploads);
    await unknown.commit(sha(other));
    assert.deepStrictEqual(await uploadsAt(uploads), []);
    assert.deepStrictEqual(await keysAt(uploads), [], 'nothing left of the upload');
    assert.strictEqual(await blobs.size(sha(other)), other.length);
    const copied = await blobs.read(sha(other), { start: PART - 1, end: PART + 2 });
    assert.deepStrictEqual(await readOf(copied), [...other.subarray(PART - 1, PART + 2)]);
    assert.deepStrictEqual((await blobs.list()).sort(), [digest, sha(other)].sort());
  });

  it('should abort an upload a session let go of, and take a path’s uploads on their way away with remove(path)', async () => {
    const { kept, blobs, path, under, uploads } = await through();
    const bytes = pattern(PART + 1, 5);
    const aborted = await blobs.write({ digest: A });
    await aborted.write(bytes);
    await begun(under);
    await aborted.abort();
    assert.deepStrictEqual(await uploadsAt(under), []);
    assert.strictEqual(await blobs.has(A), false);
    // Two sessions left where they were — one a digest's, one a stream's — and a blob.
    const one = await blobs.write({ digest: A });
    await one.write(bytes);
    const two = await blobs.write();
    await two.write(bytes);
    await blobs.put(sha(bytes), bytes);
    await begun(under);
    await begun(uploads);
    // Too young to be collected, whatever is asked.
    assert.strictEqual(await blobs.collect({ olderThan: 0 }), 0);
    await blobsEngine(syncom.memoryEngine(), kept).remove(path);
    assert.deepStrictEqual([await uploadsAt(under), await uploadsAt(uploads), await keysAt(under)], [[], [], []]);
  });

  it('should collect the uploads nobody finished once the service says they began a day ago', async (t) => {
    const { blobs, under, uploads } = await through();
    const bytes = pattern(PART + 1, 6);
    const left = await blobs.write({ digest: A });
    await left.write(bytes);
    const stream = await blobs.write();
    await stream.write(bytes);
    await begun(under);
    await begun(uploads);
    assert.strictEqual(await blobs.collect(), 0);
    // This process a day and an hour on, the client's clock set back by as much: its requests are signed for now.
    const offset = client.config.systemClockOffset;
    t.after(() => {
      client.config.systemClockOffset = offset;
    });
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 25 * HOUR });
    client.config.systemClockOffset = offset - 25 * HOUR;
    assert.strictEqual(await blobs.collect(), 2);
    assert.deepStrictEqual([await uploadsAt(under), await uploadsAt(uploads)], [[], []]);
    assert.strictEqual(await blobs.collect(), 0);
    await assert.rejects(left.commit(A), { code: 'ALX_ERR_BLOB_SESSION_EXPIRED' });
  });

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
