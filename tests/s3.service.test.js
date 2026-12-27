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
const { serviceSkip } = require('./utils/services.js');
const crypto = require('node:crypto');
const syncom = require('../src/all/all.js');
const { s3Blobs } = require('../src/s3/s3.js');
const { keyspaceOf, uploadsOf, publishedOf } = require('../src/s3/store.js');
const { blobsEngine } = require('../src/blobs/blobs.js');
const { attachments } = require('../src/attachments/attachments.js');
const { runBlobStoreTests } = require('./suites/blob-store.js');
const { runBlobStreamTests, bytesOf: readOf, pattern } = require('./suites/blobs.js');
const { openRealS3, mayOpen, openedTo, removeUnder } = require('./utils/real-s3.js');
const { waitUntil } = require('./utils/mesh.js');
const { MemoryLink } = require('./utils/memory-link.js');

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

describe('the blobs store over S3 (a real S3 API)', { skip: serviceSkip('S3_BUCKET') }, () => {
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

  it('should sign a PUT the service holds to the blob’s length and SHA-256, a GET that says what the response is and expires, and tell what was uploaded', async () => {
    // The real presigner, signing with the real client's credentials; the URLs asked with this platform's fetch.
    const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
    const { blobs } = await through({ presigner: getSignedUrl });
    const bytes = pattern(100_000, 9);
    const digest = sha(bytes);
    const put = await blobs.presign.put(digest, { length: bytes.length, expiresIn: 60 });
    assert.strictEqual(put.method, 'PUT');
    assert.deepStrictEqual(Object.keys(put.headers).sort(), ['content-type', 'x-amz-checksum-sha256']);
    const signed = new URL(put.url).searchParams;
    assert.strictEqual(signed.get('X-Amz-SignedHeaders'), 'content-length;content-type;host;x-amz-checksum-sha256');
    assert.strictEqual(signed.get('X-Amz-Expires'), '60');
    const upload = async (body, headers = put.headers) => {
      const answer = await fetch(put.url, { method: put.method, headers, body, duplex: 'half' });
      await answer.arrayBuffer();
      return answer.status;
    };
    // Other bytes of the same length, another length, no checksum, another type: none is taken.
    const other = bytes.slice();
    other[7] ^= 1;
    assert.strictEqual(await upload(other), 400, 'other bytes are not the checksum signed for');
    assert.strictEqual(await upload(new Uint8Array(bytes.length + 1)), 403, 'another length is no signature');
    assert.strictEqual(await upload(bytes, { 'content-type': put.headers['content-type'] }), 403);
    assert.strictEqual(await upload(bytes, { ...put.headers, 'content-type': 'text/html' }), 403);
    assert.strictEqual(await blobs.presign.check(digest), null);
    assert.strictEqual(await blobs.has(digest), false);
    // The blob itself, as a stream whose length is said: taken, and there for every reader of the store.
    const chunks = new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.subarray(0, 40_000));
        controller.enqueue(bytes.subarray(40_000));
        controller.close();
      },
    });
    assert.strictEqual(await upload(chunks, { ...put.headers, 'content-length': String(bytes.length) }), 200);
    assert.deepStrictEqual(await blobs.presign.check(digest), { size: bytes.length, sha256: digest });
    assert.strictEqual(Buffer.compare(Buffer.from(await blobs.get(digest)), Buffer.from(bytes)), 0);
    // A GET: the response as the URL says it, a range of it, and nothing once it expired.
    const get = await blobs.presign.get(digest, {
      expiresIn: 60,
      type: 'image/png',
      disposition: 'attachment; filename="a.png"',
    });
    const got = await fetch(get.url);
    assert.deepStrictEqual(
      [got.status, got.headers.get('content-type'), got.headers.get('content-disposition')],
      [200, 'image/png', 'attachment; filename="a.png"'],
    );
    assert.strictEqual(sha(new Uint8Array(await got.arrayBuffer())), digest);
    const ranged = await fetch(get.url, { headers: { range: 'bytes=10-19' } });
    assert.deepStrictEqual([ranged.status, ranged.headers.get('content-range')], [206, `bytes 10-19/${bytes.length}`]);
    assert.deepStrictEqual([...new Uint8Array(await ranged.arrayBuffer())], [...bytes.subarray(10, 20)]);
    const plain = await fetch((await blobs.presign.get(digest, { expiresIn: 60 })).url);
    assert.strictEqual(plain.headers.get('content-type'), 'application/octet-stream');
    await plain.arrayBuffer();
    const brief = await blobs.presign.get(digest, { expiresIn: 1 });
    await new Promise((resolve) => setTimeout(resolve, 2200));
    const late = await fetch(brief.url);
    await late.arrayBuffer();
    assert.strictEqual(late.status, 403, 'a URL is good for as long as it was signed for');
    // A blob a multipart upload made has no SHA-256 of the whole for the service to tell.
    const large = pattern(PART + 1, 10);
    const session = await blobs.write({ digest: sha(large) });
    await session.write(large);
    await session.commit(sha(large));
    assert.deepStrictEqual(await blobs.presign.check(sha(large)), { size: PART + 1, sha256: null });
  });

  it('should publish a blob as a copy that says what a browser needs, readable with no signature only under public/ and only where a policy opens it', async (t) => {
    // Where the copies are read: this service's own address of the bucket (path-style), AWS's otherwise.
    const endpoint = process.env.S3_ENDPOINT;
    const publicUrl = endpoint ? `${endpoint}/${bucket}` : `https://${bucket}.s3.amazonaws.com`;
    const { blobs, path, under, kept } = await through({ publicUrl, publicTypes: ['application/pdf'] });
    const copies = publishedOf(`${prefix}/`, path);
    const { publication } = blobs;
    const bytes = pattern(4096, 6);
    const digest = sha(bytes);
    await blobs.put(digest, bytes);
    // A copy is named by its blob and by the variant of what it says (16 hex digits of the SHA-256 of its words).
    const variantNow = (type, encoding = '', disposition = '') =>
      sha(`${type}\n${encoding}\n${disposition}`).slice(0, 16);
    const png = variantNow('image/png', 'gzip');
    const html = variantNow('text/html', '', 'attachment');
    const pdf = variantNow('application/pdf', '', 'attachment');
    assert.strictEqual(await publication.published(digest, png), false);
    assert.strictEqual(await publication.publish('e'.repeat(64), { type: 'image/png' }), null, 'no such blob');
    assert.deepStrictEqual(await publication.publish(digest, { type: 'image/png', encoding: 'gzip' }), {
      url: `${publicUrl}/${copies}${digest}.${png}`,
    });
    const said = async (key) => {
      const head = await send('HeadObjectCommand', { Key: key });
      const { ContentType, ContentEncoding, CacheControl, ContentDisposition, ContentLength } = head;
      return { ContentType, ContentEncoding, CacheControl, ContentDisposition, ContentLength };
    };
    // The copy says the type, the encoding and a year of cache; the blob's own object is what it was.
    assert.deepStrictEqual(await said(`${copies}${digest}.${png}`), {
      ContentType: 'image/png',
      ContentEncoding: 'gzip',
      CacheControl: 'public, max-age=31536000, immutable',
      ContentDisposition: undefined,
      ContentLength: 4096,
    });
    assert.strictEqual((await said(under + digest)).ContentType, 'application/octet-stream');
    assert.strictEqual((await said(under + digest)).CacheControl, undefined);
    assert.strictEqual(await publication.published(digest, png), true);
    assert.deepStrictEqual(await publication.list(), [{ digest, variant: png }]);
    // Published as a type a browser may not show: a copy of its own, bytes to download; as one the operator named:
    // a third, saying itself. The first says what it said.
    await publication.publish(digest, { type: 'text/html' });
    assert.deepStrictEqual(await said(`${copies}${digest}.${html}`), {
      ContentType: 'application/octet-stream',
      ContentEncoding: undefined,
      CacheControl: 'public, max-age=31536000, immutable',
      ContentDisposition: 'attachment',
      ContentLength: 4096,
    });
    await publication.publish(digest, { type: 'application/pdf' });
    assert.strictEqual((await said(`${copies}${digest}.${pdf}`)).ContentType, 'application/pdf');
    assert.strictEqual((await said(`${copies}${digest}.${png}`)).ContentType, 'image/png');
    assert.strictEqual((await publication.list()).length, 3);
    // Against a server of the test's own, a policy opens public/ and nothing else to a reader with no signature.
    // (Only where the bucket is this test's to rule — tests/utils/real-s3.js `mayOpen` — and what it had is put
    // back: a policy replaces the one before it.)
    if (endpoint && mayOpen()) {
      const anonymous = (key) => fetch(`${publicUrl}/${key}`);
      t.after(await openedTo({ sdk, client, bucket }));
      const response = await fetch(publication.url(digest, pdf));
      assert.deepStrictEqual(
        [response.status, response.headers.get('content-type'), response.headers.get('cache-control')],
        [200, 'application/pdf', 'public, max-age=31536000, immutable'],
      );
      assert.strictEqual(sha(new Uint8Array(await response.arrayBuffer())), digest);
      assert.strictEqual((await anonymous(under + digest)).status, 403, 'the blob’s own object stays private');
    }
    // Unpublished — that copy alone — then every copy removed with its blob, then with its path.
    await publication.unpublish(digest, pdf);
    assert.strictEqual(await publication.published(digest, pdf), false);
    assert.strictEqual((await keysAt(copies)).length, 2);
    await blobs.remove(digest);
    assert.deepStrictEqual([await keysAt(copies), await keysAt(under)], [[], []]);
    await blobs.put(digest, bytes);
    await publication.publish(digest, { type: 'image/png' });
    await kept.remove(path);
    assert.deepStrictEqual([await keysAt(copies), await keysAt(under)], [[], []]);
  });

  it('should carry an attachment between nodes and a host through the bucket itself: sent to a URL the host signed and found there by the host, fetched by a URL it signed — over a link that carries no bytes', async (t2) => {
    const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
    // A bucket of AWS is https; one of a server named by S3_ENDPOINT is an origin the dialers are told.
    const origins = process.env.S3_ENDPOINT ? [new URL(process.env.S3_ENDPOINT).origin] : [];
    const path = await vroot();
    const engine = blobsEngine(syncom.memoryEngine(), store({ presigner: getSignedUrl, partSize: PART }));
    const open = async (options) => {
      const db = await syncom.createDatabase({ logger: false, defer: 0, plugins: [attachments()], ...options });
      t2.after(() => db.close().catch(() => {}));
      return db;
    };
    const host = await open({ engine, path });
    t2.after(() => host.close().then(() => engine.remove(path)));
    const unit = host.sync.unit({ access: 'public', direct: true, limits: { bytesPerBlob: Infinity } });
    // A link with no stream: six mebibytes cross it as base64 in one call, or not at all.
    const dial = async (name) => {
      const calls = [];
      const connect = () => {
        const link = new MemoryLink(unit);
        const { call } = link;
        link.call = (procedure, args) => {
          calls.push([
            procedure,
            Object.keys(args ?? {})
              .sort()
              .join(),
          ]);
          return call.call(link, procedure, args);
        };
        return link;
      };
      const sync = { connect, autoStart: false, direct: { origins } };
      const db = await open({ engine: syncom.memoryEngine(), path: `${path}-${name}`, sync });
      const failed = [];
      db.sync.on('error', (error) => failed.push(error));
      await db.sync.addNode({ url: 'mem://host' });
      await db.sync.start();
      await db.sync.awaitInitialReplication();
      return { db, calls, failed };
    };
    const a = await dial('a');
    const film = pattern(6 * MIB + 11, 12);
    const id = await a.db.insert({ title: 'a film' });
    const entry = await a.db.attachments.put(id, 'film.bin', [film], { type: 'video/mp4' });
    await a.db.sync.awaitInSync();
    assert.deepStrictEqual(
      a.calls.filter(([procedure]) => procedure === 'syncom/blobPut'),
      [
        ['syncom/blobPut', 'digest,direct,name,sid,size'],
        ['syncom/blobPut', 'digest,done,name,sid,size'],
      ],
      'a probe that asks for a URL, then the word that the bytes are there: never the bytes',
    );
    assert.deepStrictEqual(a.failed, []);
    // The host found them in its bucket, by the service's own checksum.
    const { blobs } = await engine.open(path);
    assert.deepStrictEqual(await blobs.presign.check(entry.digest), { size: film.length, sha256: entry.digest });
    assert.strictEqual(await host.attachments.has(id, 'film.bin'), true);
    // Another node reads it: a URL the host signed, the bytes from the bucket, hashed as they are kept.
    const b = await dial('b');
    await waitUntil(() => b.db.hasRecord(id));
    const reading = await b.db.attachments.stream(id, 'film.bin');
    const hash = crypto.createHash('sha256');
    for await (const chunk of reading.bytes) hash.update(chunk);
    assert.strictEqual(hash.digest('hex'), entry.digest);
    assert.deepStrictEqual(
      b.calls.filter(([procedure]) => procedure === 'syncom/blob'),
      [['syncom/blob', 'digest,direct,name,sid']],
    );
    assert.deepStrictEqual(b.failed, []);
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
    assert.deepStrictEqual(await again.attachments.sweep(), {
      blobs: 2,
      marked: 1,
      removed: 1,
      pending: 0,
      sessions: 0,
    });
    await again.close();
    await blobsEngine(inner, store()).remove(path);
    assert.deepStrictEqual(await (await store().open(path)).list(), []);
  });
});
