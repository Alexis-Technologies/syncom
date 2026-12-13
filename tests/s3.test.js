'use strict';

// The blobs store over S3 (@alexify/syncom/s3), through the AWS SDK in memory (tests/utils/fake-aws-sdk.js): the
// store's contract in each form a GetObject's body takes, the engine contract over the wrapper, the keys and the
// objects it makes, a database's attachments end to end beside MongoDB, the options, the pages of a list, what the
// service refuses — to a database and to a hub taking a peer's upload — and the bound of a whole read.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const syncom = require('../src/all/all.js');
const { s3Blobs } = require('../src/s3/s3.js');
const { pathKey, keyspaceOf, uploadsOf, publishedOf, bytesOf } = require('../src/s3/store.js');
const { PUBLISHED_FOR, MAX_REMEMBERED } = require('../src/s3/publication.js');
const { CHECKED_FOR } = require('../src/s3/presign.js');
const session = require('../src/s3/session.js');
const chunked = require('../src/blobs/chunked.js');
const { keep } = require('../src/blobs/pipe.js');
const { blobsEngine } = require('../src/blobs/blobs.js');
const { attachments } = require('../src/attachments/attachments.js');
const { atRest } = require('../src/encryption/encryption.js');
const { mongoEngine } = require('../src/mongodb/mongodb.js');
const { MAX_STORED_BYTES } = require('../src/blobs/door.js');
const { hashBytes } = require('../src/crypto/digest.js');
const { DB } = require('../src/symbols.js');
const { createFakeS3, serviceError } = require('./utils/fake-aws-sdk.js');
const { createFakeMongo } = require('./utils/fake-mongo.js');
const { MemoryLink } = require('./utils/memory-link.js');
const { waitUntil } = require('./utils/mesh.js');
const { runBlobStoreTests } = require('./suites/blob-store.js');
const { runBlobStreamTests, bytesOf: readOf, pattern } = require('./suites/blobs.js');
const { runEngineTests } = require('./suites/engine.js');
const { INVALID_ARGUMENT } = require('./utils/errors.js');
const { responseOf, variantOf } = require('../src/blobs/response.js');

let n = 0;
const vroot = async () => `/s3-${++n}`;
const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const bytesFor = (text) => new TextEncoder().encode(text);
const same = (a, b) => assert.deepStrictEqual([...a], [...b]);
// A store over a fresh fake, the two handed back together.
const fresh = (options = {}, storeOptions = {}) => {
  const fake = createFakeS3(options);
  const store = s3Blobs({ client: fake.client, sdk: fake.sdk, bucket: 'bucket', ...storeOptions });
  return { fake, store };
};
const FAILED = { name: 'SyncomError', code: 'ALX_ERR_BLOB_STORE_FAILED' };
const MIB = 1024 * 1024;
// The smallest part S3 takes: what the stream tests cut a stream by.
const PART = 5 * MIB;
const HOUR = 3600 * 1000;
const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
// The variant of a published copy, worked out apart from the source: none for bytes to download that say nothing
// else, 16 hex digits of the SHA-256 of what the copy says otherwise.
const variantNow = ({ type, encoding = '', disposition = '' }) => {
  if (type === 'application/octet-stream' && encoding === '' && disposition !== '') return '';
  return sha(`${type}\n${encoding}\n${disposition}`).slice(0, 16);
};
// The keyspace of a fresh store behind the wrapper's door, as a database reaches it, with where its keys lie.
const through = async (options = {}, storeOptions = {}) => {
  const { fake, store } = fresh(options, { partSize: PART, ...storeOptions });
  const path = await vroot();
  const { blobs } = await blobsEngine(syncom.memoryEngine(), store).open(path);
  return { fake, store, blobs, path, under: keyspaceOf('', path), uploads: uploadsOf('', path) };
};
// What was asked of the bucket, by the commands' names — the probes of a test (a HEAD, a list) left out.
const asked = (fake, ...without) => {
  const names = [];
  for (const { command } of fake.sent) {
    if (!without.includes(command)) names.push(command.replace(/Command$/, ''));
  }
  return names;
};
// A session fed `bytes` a megabyte at a time.
const fed = async (blobs, bytes, options) => {
  const made = await blobs.write(options);
  for (let at = 0; at < bytes.length; at += 1_000_000) await made.write(bytes.subarray(at, at + 1_000_000));
  return made;
};

describe('the blobs store over S3', () => {
  describe('the store contract, a body a web stream, a list in pages of two', () => {
    runBlobStoreTests({ create: () => fresh({ body: 'web', pageSize: 2, chunk: 1000 }).store, root: vroot });
  });

  describe('the store contract, a body a Node.js stream', () => {
    runBlobStoreTests({ create: () => fresh({ body: 'node', chunk: 4096 }).store, root: vroot });
  });

  describe('the store contract, a body the SDK’s mixin alone, under a prefix', () => {
    runBlobStoreTests({ create: () => fresh({ body: 'mixin' }, { prefix: 'app/files' }).store, root: vroot });
  });

  describe('the engine contract over blobsEngine(memoryEngine(), s3Blobs())', () => {
    runEngineTests({ create: () => blobsEngine(syncom.memoryEngine(), fresh().store), root: vroot });
  });

  it('should lay a database’s blobs under <prefix>blobs/<path as one segment>/<digest>, each an octet-stream with the input given and no encoding', async () => {
    assert.strictEqual(pathKey('app'), 'app');
    assert.strictEqual(pathKey('a/b'), 'a_2Fb');
    assert.strictEqual(pathKey('./data/app.db'), '_2E_2Fdata_2Fapp_2Edb');
    assert.strictEqual(pathKey('x_y-z 9'), 'x_5Fy-z_209');
    assert.strictEqual(pathKey('шлях'), '_D1_88_D0_BB_D1_8F_D1_85');
    assert.strictEqual(pathKey('a') === pathKey('A'), false);
    assert.strictEqual(keyspaceOf('', 'a/b'), 'blobs/a_2Fb/');
    assert.strictEqual(keyspaceOf('p/', 'a'), 'p/blobs/a/');
    assert.strictEqual(keyspaceOf('', 'a/b').startsWith(keyspaceOf('', 'a')), false, 'a is no prefix of a/b');
    const { fake, store } = fresh(
      {},
      { prefix: 'tenant-1/files', input: { ServerSideEncryption: 'aws:kms', StorageClass: 'STANDARD_IA' } },
    );
    assert.strictEqual(store.name, 's3');
    assert.strictEqual(Object.isFrozen(store), true);
    const blobs = await store.open('./data/app');
    assert.deepStrictEqual(fake.sent, [], 'open() made no round trip');
    await blobs.put(A, new Uint8Array([1, 2, 3]));
    const key = `tenant-1/files/blobs/_2E_2Fdata_2Fapp/${A}`;
    assert.deepStrictEqual([...fake.objects().keys()], [key]);
    assert.deepStrictEqual(fake.objects().get(key).input, {
      ServerSideEncryption: 'aws:kms',
      StorageClass: 'STANDARD_IA',
      ContentLength: 3,
      ContentType: 'application/octet-stream',
    });
    assert.strictEqual(fake.sent[0].command, 'PutObjectCommand');
    assert.strictEqual(fake.sent[0].input.Bucket, 'bucket');
    assert.strictEqual('ContentEncoding' in fake.sent[0].input, false);
    // The input cannot name another bucket, key, body or type: the store's own fields are laid last.
    const forced = fresh({}, { input: { Bucket: 'other', Key: 'k', ContentType: 'text/html', ContentLength: 9 } });
    await (await forced.store.open('p')).put(A, new Uint8Array([5]));
    assert.deepStrictEqual([...forced.fake.objects().keys()], [`blobs/p/${A}`]);
    assert.strictEqual(forced.fake.objects().get(`blobs/p/${A}`).input.ContentType, 'application/octet-stream');
    // A prefix with or without its slash is the same prefix; an sdk of the five classes alone is enough.
    const slashed = fresh({}, { prefix: 'tenant-1/files/' });
    await (await slashed.store.open('./data/app')).put(A, new Uint8Array([1]));
    assert.deepStrictEqual([...slashed.fake.objects().keys()], [key]);
    const full = createFakeS3();
    const { GetBucketLocationCommand: _left, ...five } = full.sdk;
    const lean = s3Blobs({ client: full.client, sdk: five, bucket: 'bucket' });
    await (await lean.open('p')).put(B, new Uint8Array([2]));
    assert.strictEqual(await (await lean.open('p')).has(B), true);
  });

  it('should keep a database’s attachments in the bucket beside MongoDB: put, read after a reopen, list, sweep, and a dropped database’s objects gone', async (t2) => {
    const fake = createFakeS3();
    const mongo = createFakeMongo();
    const engineOf = () =>
      blobsEngine(
        mongoEngine({ client: mongo }),
        s3Blobs({ client: fake.client, sdk: fake.sdk, bucket: 'bucket', prefix: 'attachments' }),
      );
    const open = async (path) => {
      const db = await syncom.createDatabase({
        engine: engineOf(),
        path,
        logger: false,
        defer: 0,
        plugins: [attachments()],
      });
      t2.after(() => db.close().catch(() => {}));
      return db;
    };
    const db = await open('app');
    assert.strictEqual(db.engine.name, 'mongodb');
    const id = await db.insert({ title: 'with a file' });
    const bytes = new Uint8Array(200_000).fill(5);
    const entry = await db.attachments.put(id, 'big.bin', bytes, { type: 'application/x-test' });
    assert.deepStrictEqual([...fake.objects().keys()], [`attachments/blobs/app/${entry.digest}`]);
    assert.strictEqual(await mongo.db('syncom').collection('blobs').countDocuments({}), 0, 'none in MongoDB');
    assert.ok((await mongo.db('syncom').collection('records').countDocuments({})) > 0, 'the records are');
    await db.close();
    const again = await open('app');
    const read = await again.attachments.get(id, 'big.bin');
    assert.strictEqual(read.type, 'application/x-test');
    same(read.bytes, bytes);
    // What lies under the keyspace and is no blob of the database's is neither listed nor swept.
    fake.objects().set('attachments/blobs/app/README.txt', { bytes: bytesFor('not a blob'), input: {} });
    assert.deepStrictEqual(await again[DB].blobs.list(), [entry.digest]);
    await again.attachments.remove(id, 'big.bin');
    assert.deepStrictEqual(await again.attachments.sweep(), {
      blobs: 1,
      marked: 0,
      removed: 1,
      pending: 0,
      sessions: 0,
    });
    assert.deepStrictEqual([...fake.objects().keys()], ['attachments/blobs/app/README.txt']);
    // Another database of the same bucket is another keyspace; a drop takes its own, whatever lies there.
    const other = await open('other');
    const otherId = await other.insert({ title: 'another database' });
    await other.attachments.put(otherId, 'a.txt', bytesFor('the other’s'));
    await again.close();
    await engineOf().remove('app');
    assert.deepStrictEqual(
      [...fake.objects().keys()],
      [`attachments/blobs/other/${await hashBytes(bytesFor('the other’s'))}`],
    );
  });

  it('should refuse a client without send, an sdk without a command class, a bucket and a prefix that are none, and a path that makes no key', async () => {
    const { client, sdk } = createFakeS3();
    const base = { client, sdk, bucket: 'bucket' };
    assert.throws(() => s3Blobs(), INVALID_ARGUMENT);
    assert.throws(() => s3Blobs({ ...base, client: null }), {
      ...INVALID_ARGUMENT,
      message: /client must be an S3Client/,
    });
    assert.throws(() => s3Blobs({ ...base, client: {} }), INVALID_ARGUMENT);
    assert.throws(() => s3Blobs({ ...base, sdk: null }), { ...INVALID_ARGUMENT, message: /sdk must be/ });
    assert.throws(() => s3Blobs({ ...base, sdk: 'aws' }), INVALID_ARGUMENT);
    const classes = [
      'PutObjectCommand',
      'GetObjectCommand',
      'HeadObjectCommand',
      'DeleteObjectCommand',
      'DeleteObjectsCommand',
      'ListObjectsV2Command',
      'CreateMultipartUploadCommand',
      'UploadPartCommand',
      'CompleteMultipartUploadCommand',
      'AbortMultipartUploadCommand',
      'ListMultipartUploadsCommand',
      'CopyObjectCommand',
    ];
    for (const name of classes) {
      assert.throws(() => s3Blobs({ ...base, sdk: { ...sdk, [name]: undefined } }), {
        ...INVALID_ARGUMENT,
        message: new RegExp(`sdk\\.${name} must be a command class`),
      });
    }
    // The twelve classes are all a store asks of the sdk.
    const picked = Object.fromEntries(classes.map((name) => [name, sdk[name]]));
    assert.strictEqual(s3Blobs({ ...base, sdk: picked }).name, 's3');
    // How a stream is taken, held to what S3 takes: a part 5 MiB at least, a blob 5 GiB at most.
    for (const maxBytes of [0, -1, 1.5, '1', 5 * 1024 * MIB + 1, null]) {
      assert.throws(() => s3Blobs({ ...base, maxBytes }), { ...INVALID_ARGUMENT, message: /maxBytes/ });
    }
    for (const partSize of [0, PART - 1, 1.5, '8', 5 * 1024 * MIB + 1, null]) {
      assert.throws(() => s3Blobs({ ...base, partSize }), { ...INVALID_ARGUMENT, message: /partSize/ });
    }
    for (const concurrency of [0, -1, 1.5, '4', 65, null]) {
      assert.throws(() => s3Blobs({ ...base, concurrency }), { ...INVALID_ARGUMENT, message: /concurrency/ });
    }
    const sized = await s3Blobs({ ...base, maxBytes: 1, partSize: PART, concurrency: 64 }).open('sized');
    assert.strictEqual(sized.maxBytes, 1);
    assert.strictEqual((await s3Blobs(base).open('sized')).maxBytes, 5 * 1024 * MIB, '5 GiB where nothing is said');
    assert.throws(() => s3Blobs({ ...base, sdk: { ...sdk, ListObjectsV2Command: {} } }), INVALID_ARGUMENT);
    assert.throws(() => s3Blobs({ ...base, bucket: '' }), { ...INVALID_ARGUMENT, message: /bucket/ });
    assert.throws(() => s3Blobs({ ...base, bucket: 7 }), INVALID_ARGUMENT);
    for (const prefix of ['a//b', '/a', 'a/../b', './a', 'a b', 'a/b?', 7, null, 'x'.repeat(257)]) {
      assert.throws(() => s3Blobs({ ...base, prefix }), INVALID_ARGUMENT, `prefix ${prefix}`);
    }
    for (const input of [null, 'x', [1]]) {
      assert.throws(() => s3Blobs({ ...base, input }), { ...INVALID_ARGUMENT, message: /input/ });
    }
    // The sdk may be the module itself: a function as well as an object.
    const callable = Object.assign(() => {}, sdk);
    assert.strictEqual(s3Blobs({ ...base, sdk: callable }).name, 's3');
    const store = s3Blobs(base);
    await assert.rejects(() => store.open(''), { ...INVALID_ARGUMENT, message: /open\(\) takes the path/ });
    await assert.rejects(() => store.open(7), INVALID_ARGUMENT);
    await assert.rejects(() => store.remove(''), { ...INVALID_ARGUMENT, message: /remove\(\) takes the path/ });
    // A key is 1024 bytes at most: a path that leaves no room for a digest is refused before any request.
    await store.open('p'.repeat(1024 - 'blobs/'.length - 1 - 64));
    await assert.rejects(() => store.open('p'.repeat(1024 - 'blobs/'.length - 64)), {
      ...INVALID_ARGUMENT,
      message: /makes a key past 1024 bytes/,
    });
    await assert.rejects(() => store.remove('é'.repeat(400)), INVALID_ARGUMENT);
  });

  it('should read a list page by page, and refuse a page that says there is more without saying where', async () => {
    const { fake, store } = fresh({ pageSize: 3 });
    const blobs = await store.open('paged');
    const digests = [];
    for (let i = 0; i < 8; i++) digests.push(`${i}`.repeat(64));
    for (const digest of digests) await blobs.put(digest, new Uint8Array([1]));
    fake.sent.length = 0;
    assert.deepStrictEqual(await blobs.list(), digests);
    assert.deepStrictEqual(
      fake.sent.map((call) => call.input.ContinuationToken),
      [undefined, `blobs/paged/${digests[2]}`, `blobs/paged/${digests[5]}`],
    );
    // remove(path) walks the same pages and removes what they list in one request: a thousand keys a DeleteObjects,
    // where it was a request a key.
    fake.sent.length = 0;
    await store.remove('paged');
    assert.strictEqual(fake.objects().size, 0);
    const removals = fake.sent.filter((call) => call.command.startsWith('DeleteObject'));
    assert.deepStrictEqual(
      removals.map((call) => [call.command, call.input.Delete.Objects.length, call.input.Delete.Quiet]),
      [['DeleteObjectsCommand', 8, true]],
    );
    // A truncated page with no token, an empty one, or the token it was asked with: a failure, never a loop.
    for (const token of [undefined, '', 'same']) {
      const broken = fresh();
      const { send } = broken.fake.client;
      let pages = 0;
      broken.fake.client.send = async (command) => {
        if (command.constructor.name !== 'ListObjectsV2Command') return send(command);
        pages++;
        return { IsTruncated: true, NextContinuationToken: pages === 1 && token === 'same' ? 'same' : token };
      };
      await assert.rejects(
        async () => (await broken.store.open('p')).list(),
        (error) => {
          assert.strictEqual(error.code, 'ALX_ERR_BLOB_STORE_FAILED');
          assert.strictEqual(error.reason, 'response');
          assert.strictEqual(error.operation, 'list');
          assert.strictEqual(error.key, 'blobs/p/');
          assert.strictEqual(error.retry, false, 'an answer that was wrong is wrong again');
          assert.strictEqual('statusCode' in error, false);
          return true;
        },
      );
      assert.ok(pages <= 2);
    }
  });

  it('should answer null and false for a blob that is not there, and say ALX_ERR_BLOB_STORE_FAILED with the service’s word for whatever else it refuses', async () => {
    const { fake, store } = fresh();
    const blobs = await store.open('errors');
    assert.strictEqual(await blobs.get(A), null);
    assert.strictEqual(await blobs.has(A), false);
    // A HEAD cannot tell an absent bucket from an absent key; a read can, and a write fails loudly.
    const nowhere = s3Blobs({ client: fake.client, sdk: fake.sdk, bucket: 'no-such-bucket' });
    const lost = await nowhere.open('errors');
    assert.strictEqual(await lost.has(A), false);
    await assert.rejects(() => lost.get(A), { ...FAILED, reason: 'NoSuchBucket', statusCode: 404, retry: false });
    await assert.rejects(() => lost.put(A, new Uint8Array([1])), { ...FAILED, reason: 'NoSuchBucket' });
    await assert.rejects(() => lost.list(), { ...FAILED, reason: 'NoSuchBucket', operation: 'list' });
    await assert.rejects(() => nowhere.remove('errors'), { ...FAILED, reason: 'NoSuchBucket' });
    // A service that answers a HEAD's 404 under another name is believed by the status.
    fake.fail((command) => (command === 'HeadObjectCommand' ? serviceError('UnknownError', 404) : null));
    assert.strictEqual(await blobs.has(A), false);
    // What the service refuses: its status, its word, what was asked, and whether asking again may help.
    const refusals = [
      [serviceError('AccessDenied', 403), { statusCode: 403, reason: 'AccessDenied', retry: false }],
      [serviceError('SlowDown', 503), { statusCode: 503, reason: 'SlowDown', retry: true }],
      [serviceError('TooManyRequests', 429), { statusCode: 429, reason: 'TooManyRequests', retry: true }],
      [serviceError('InternalError', 500, { $metadata: { httpStatusCode: 500, attempts: 3 } }), { attempts: 3 }],
      [serviceError('RequestTimeout', 400, { $retryable: { throttling: false } }), { statusCode: 400, retry: true }],
      [serviceError('BadRequest', 400, { $retryable: null }), { statusCode: 400, retry: false }],
    ];
    for (const [thrown, fields] of refusals) {
      fake.fail(() => thrown);
      for (const [operation, call] of [
        ['get', () => blobs.get(A)],
        ['has', () => blobs.has(A)],
        ['put', () => blobs.put(A, new Uint8Array([1]))],
        ['remove', () => blobs.remove(A)],
      ]) {
        // A HEAD's 404 is "not there"; every other status is the service's refusal.
        await assert.rejects(call, (error) => {
          assert.strictEqual(error.code, 'ALX_ERR_BLOB_STORE_FAILED', `${operation} ${thrown.name}`);
          assert.strictEqual(error.operation, operation);
          assert.strictEqual(error.key, `blobs/errors/${A}`);
          assert.strictEqual(error.cause, thrown);
          for (const name of Object.keys(fields)) assert.strictEqual(error[name], fields[name], name);
          assert.match(error.message, new RegExp(`could not ${operation} blobs/errors/${A} \\(${thrown.name}`));
          return true;
        });
      }
    }
    // No answer at all — the network, an abort: no status, and worth asking again; an error of no name is `unknown`.
    const network = Object.assign(new Error('socket hang up'), { name: 'TimeoutError' });
    fake.fail(() => network);
    await assert.rejects(
      () => blobs.get(A),
      (error) => {
        assert.strictEqual(error.reason, 'TimeoutError');
        assert.strictEqual(error.retry, true);
        assert.strictEqual('statusCode' in error, false);
        assert.strictEqual('attempts' in error, false);
        assert.strictEqual(error.cause, network);
        return true;
      },
    );
    fake.fail(() => Object.assign(new Error('?'), { name: '' }));
    await assert.rejects(() => blobs.get(A), { ...FAILED, reason: 'unknown', retry: true });
    // A command the fake does not know is told so, like any refusal.
    fake.fail(null);
    await assert.rejects(() => fake.client.send(new fake.sdk.GetBucketLocationCommand({})), { name: 'NotImplemented' });
    // One key of several that the service does not remove fails remove(path): the request went, the key did not —
    // told with the key and the service's word for it. A request that fails whole names what it was asked under.
    for (const digest of [A, B]) await blobs.put(digest, new Uint8Array([1]));
    fake.refuse(`blobs/errors/${B}`);
    await assert.rejects(() => store.remove('errors'), {
      ...FAILED,
      operation: 'remove',
      key: `blobs/errors/${B}`,
      reason: 'AccessDenied',
    });
    assert.deepStrictEqual(await blobs.list(), [B], 'the key beside it went');
    fake.refuse();
    fake.fail((command) => (command === 'DeleteObjectsCommand' ? serviceError('SlowDown', 503) : null));
    await assert.rejects(() => store.remove('errors'), {
      ...FAILED,
      operation: 'remove',
      key: 'blobs/errors/',
      reason: 'SlowDown',
      retry: true,
    });
    fake.fail(null);
  });

  it('should remove many blobs in as few requests as the service takes — a thousand keys each — and the blobs alone', async () => {
    const { fake, store } = fresh({ pageSize: 1000 });
    const blobs = await store.open('many');
    assert.strictEqual(typeof blobs.removeMany, 'function');
    // Laid straight into the bucket: 2100 objects of the keyspace, and one of another path beside them.
    const digests = [];
    for (let i = 0; i < 2100; i++) digests.push(i.toString(16).padStart(64, '0'));
    for (const digest of digests) fake.objects().set(`blobs/many/${digest}`, { bytes: new Uint8Array(1), input: {} });
    await (await store.open('other')).put(A, new Uint8Array([1]));
    fake.sent.length = 0;
    await blobs.removeMany(digests.slice(0, 2050));
    assert.deepStrictEqual(
      fake.sent.map((call) => [call.command, call.input.Delete.Objects.length]),
      [
        ['DeleteObjectsCommand', 1000],
        ['DeleteObjectsCommand', 1000],
        ['DeleteObjectsCommand', 50],
      ],
    );
    assert.deepStrictEqual(await blobs.list(), digests.slice(2050));
    assert.strictEqual(await (await store.open('other')).has(A), true);
    // None named: nothing asked. One that is not there: no failure, as for a removal of one.
    fake.sent.length = 0;
    await blobs.removeMany([]);
    assert.strictEqual(fake.sent.length, 0);
    await blobs.removeMany([digests[0], digests[2050]]);
    assert.deepStrictEqual(await blobs.list(), digests.slice(2051));
    // A key the service does not remove fails the call, with its name.
    fake.refuse(`blobs/many/${digests[2060]}`);
    await assert.rejects(blobs.removeMany(digests.slice(2051, 2070)), {
      ...FAILED,
      operation: 'remove',
      key: `blobs/many/${digests[2060]}`,
      reason: 'AccessDenied',
    });
    fake.refuse();
  });

  it('should leave a peer’s upload to be sent again when the hub’s bucket refuses the write: a failure of the store is no refusal of the bytes', async (t2) => {
    const { fake, store } = fresh();
    const open = (path, engine, options = {}) =>
      syncom.createDatabase({ engine, path, logger: false, defer: 0, plugins: [attachments()], ...options });
    const hub = await open('hub', blobsEngine(syncom.memoryEngine(), store));
    t2.after(() => hub.close().catch(() => {}));
    const unit = hub.sync.unit({ access: 'public' });
    const device = await open('device', syncom.memoryEngine(), {
      sync: { connect: () => new MemoryLink(unit), autoStart: false },
    });
    t2.after(() => device.close().catch(() => {}));
    await device.sync.addNode({ url: 'mem://hub' });
    await device.sync.start();
    await device.sync.awaitInitialReplication();
    // The bucket refuses every write, with a status a host's own refusal of an upload carries too.
    fake.fail((command) => (command === 'PutObjectCommand' ? serviceError('AccessDenied', 403) : null));
    const failures = [];
    device.sync.on('error', (error) => {
      if (error.code === 'ALX_ERR_BLOB_UPLOAD_FAILED') failures.push(error);
    });
    const id = await device.insert({ title: 'with a file' });
    await device.attachments.put(id, 'kept.txt', bytesFor('kept'));
    await waitUntil(() => failures.length > 0);
    assert.strictEqual(failures[0].retry, true, 'the upload is kept: the host refused nothing, its store failed');
    assert.strictEqual(failures[0].attachment, 'kept.txt');
    assert.strictEqual(await hub.attachments.has(id, 'kept.txt'), false);
    assert.strictEqual(fake.objects().size, 0);
    // The bucket takes writes again: the bytes are owed, and go up when they are next tried.
    fake.fail(null);
    await device.sync.sync();
    await waitUntil(() => hub.attachments.has(id, 'kept.txt'));
    same((await hub.attachments.get(id, 'kept.txt', { fetch: false })).bytes, bytesFor('kept'));
    assert.strictEqual(fake.objects().size, 1);
  });

  it('should bound a whole read: an object announced past the cap is never read, and a body that runs past it is let go of', async () => {
    const { fake, store } = fresh();
    const blobs = await store.open('bound');
    await blobs.put(A, new Uint8Array([1, 2, 3]));
    // The length the service announces first: past the cap, the body is not touched.
    fake.announce(() => MAX_STORED_BYTES + 1);
    const { send } = fake.client;
    let isRead = false;
    fake.client.send = async (command) => {
      const answer = await send(command);
      if (answer.Body !== undefined) {
        answer.Body = {
          getReader() {
            isRead = true;
            throw new Error('the body was read');
          },
        };
      }
      return answer;
    };
    await assert.rejects(
      () => blobs.get(A),
      (error) => {
        assert.strictEqual(error.name, 'DataError');
        assert.strictEqual(error.code, 'ALX_ERR_BLOB_TOO_LARGE');
        assert.deepStrictEqual(error.details, { length: MAX_STORED_BYTES + 1, max: MAX_STORED_BYTES });
        return true;
      },
    );
    assert.strictEqual(isRead, false);
    // At the cap exactly, the announced length is no refusal.
    fake.client.send = send;
    fake.announce(() => MAX_STORED_BYTES);
    same(await blobs.get(A), [1, 2, 3]);
    // No length announced, or a false one: the bytes are counted as they come, and past the bound the rest is not read.
    const megabyte = new Uint8Array(1024 * 1024);
    let pulled = 0;
    let isCancelled = false;
    const endless = () =>
      new ReadableStream({
        pull(controller) {
          pulled++;
          controller.enqueue(megabyte);
        },
        cancel() {
          isCancelled = true;
        },
      });
    assert.strictEqual(await bytesOf(endless(), 3 * megabyte.length), null);
    assert.strictEqual(isCancelled, true, 'the reader let go of the stream');
    // A body that is an async iterable and no more is let go of by its iterator's return.
    let isReturned = false;
    const iterable = (async function* iterable() {
      try {
        for (;;) yield megabyte;
      } finally {
        isReturned = true;
      }
    })();
    assert.strictEqual(await bytesOf(iterable, 3 * megabyte.length), null);
    assert.strictEqual(isReturned, true);
    assert.ok(pulled <= 6, `${pulled} chunks pulled for a bound of three`);
    same(await bytesOf(new Blob([new Uint8Array([4, 5])]).stream(), 2), [4, 5]);
    assert.strictEqual(await bytesOf(new Blob([new Uint8Array([4, 5, 6])]).stream(), 2), null);
    same(await bytesOf(new Blob([]).stream(), 0), []);
    // A body that breaks on the way is the service's failure, told with its key.
    fake.announce(() => undefined);
    fake.client.send = async (command) => {
      const answer = await send(command);
      if (answer.Body !== undefined) {
        answer.Body = new ReadableStream({
          pull(controller) {
            controller.error(Object.assign(new Error('connection reset'), { name: 'ECONNRESET' }));
          },
        });
      }
      return answer;
    };
    await assert.rejects(() => blobs.get(A), { ...FAILED, operation: 'get', reason: 'ECONNRESET', retry: true });
  });
});

describe('the blobs store over S3 as a stream', () => {
  describe('the stream contract through the door, a body a web stream', () => {
    runBlobStreamTests({ open: async () => (await through({ body: 'web', chunk: 1000 })).blobs, ages: PART + 1 });
  });

  describe('the stream contract through the door, a body a Node.js stream', () => {
    runBlobStreamTests({ open: async () => (await through({ body: 'node', chunk: 4096 })).blobs, ages: PART + 1 });
  });

  describe('the stream contract through the door, a body the SDK’s mixin alone, under a prefix', () => {
    runBlobStreamTests({
      open: async () => (await through({ body: 'mixin' }, { prefix: 'app/files' })).blobs,
      ages: PART + 1,
    });
  });

  it('should put a stream that never fills a part as one object at its commit, under its digest, with the input given', async () => {
    const { fake, blobs, under } = await through({}, { input: { ServerSideEncryption: 'AES256' } });
    const bytes = pattern(70_000);
    const made = await blobs.write();
    await made.write(bytes.subarray(0, 10));
    await made.write(bytes.subarray(10));
    assert.deepStrictEqual(fake.sent, [], 'nothing is asked of the bucket before the commit');
    await made.commit(sha(bytes));
    assert.deepStrictEqual(asked(fake), ['PutObject']);
    const { Key, ContentLength, ContentType, ContentEncoding, ServerSideEncryption } = fake.sent[0].input;
    assert.deepStrictEqual(
      { Key, ContentLength, ContentType, ContentEncoding, ServerSideEncryption },
      {
        Key: under + sha(bytes),
        ContentLength: 70_000,
        ContentType: 'application/octet-stream',
        ContentEncoding: undefined,
        ServerSideEncryption: 'AES256',
      },
    );
    same(fake.objects().get(under + sha(bytes)).bytes, bytes);
    // The same of a stream whose digest was said: one object, no upload begun.
    fake.sent.length = 0;
    const other = pattern(PART - 1, 3);
    await (await fed(blobs, other, { digest: sha(other), length: other.length })).commit(sha(other));
    assert.deepStrictEqual(asked(fake), ['PutObject']);
    assert.strictEqual(fake.uploads().size, 0);
  });

  it('should send a stream whose digest is known as a multipart upload at the blob’s own key — parts of partSize, the last what is left, completed in order — and show nothing of it before', async () => {
    const { fake, blobs, under } = await through({}, { input: { StorageClass: 'STANDARD_IA' } });
    const bytes = pattern(2 * PART + 1234, 5);
    const digest = sha(bytes);
    const made = await fed(blobs, bytes, { digest, length: bytes.length });
    assert.strictEqual(await blobs.has(digest), false);
    assert.strictEqual(await blobs.size(digest), null);
    assert.deepStrictEqual(await blobs.list(), []);
    assert.strictEqual(fake.uploads().size, 1, 'an upload on its way, nothing an object yet');
    assert.strictEqual(fake.objects().size, 0);
    await made.commit(digest);
    assert.deepStrictEqual(asked(fake, 'HeadObjectCommand', 'ListObjectsV2Command'), [
      'CreateMultipartUpload',
      'UploadPart',
      'UploadPart',
      'UploadPart',
      'CompleteMultipartUpload',
    ]);
    const of = (name) => fake.sent.filter(({ command }) => command === name).map(({ input }) => input);
    const [begun] = of('CreateMultipartUploadCommand');
    assert.deepStrictEqual(
      { Key: begun.Key, ContentType: begun.ContentType, StorageClass: begun.StorageClass },
      { Key: under + digest, ContentType: 'application/octet-stream', StorageClass: 'STANDARD_IA' },
    );
    const parts = of('UploadPartCommand').sort((a, b) => a.PartNumber - b.PartNumber);
    assert.deepStrictEqual(
      parts.map((part) => [part.Key, part.PartNumber, part.ContentLength, part.Body.length]),
      [
        [under + digest, 1, PART, PART],
        [under + digest, 2, PART, PART],
        [under + digest, 3, 1234, 1234],
      ],
    );
    const [done] = of('CompleteMultipartUploadCommand');
    assert.deepStrictEqual(
      done.MultipartUpload.Parts.map((part) => [part.PartNumber, typeof part.ETag]),
      [
        [1, 'string'],
        [2, 'string'],
        [3, 'string'],
      ],
    );
    assert.strictEqual(fake.uploads().size, 0);
    assert.strictEqual(Buffer.compare(Buffer.from(fake.objects().get(under + digest).bytes), Buffer.from(bytes)), 0);
    assert.strictEqual(await blobs.size(digest), bytes.length);
    // Read back across the parts' seams.
    for (const [start, end] of [
      [PART - 2, PART + 2],
      [2 * PART - 1, 2 * PART + 1234],
    ]) {
      assert.deepStrictEqual(await readOf(await blobs.read(digest, { start, end })), [...bytes.subarray(start, end)]);
    }
    // A stream of whole parts and nothing over completes with no empty part.
    const even = pattern(2 * PART, 9);
    fake.sent.length = 0;
    await (await fed(blobs, even, { digest: sha(even) })).commit(sha(even));
    assert.deepStrictEqual(asked(fake), [
      'CreateMultipartUpload',
      'UploadPart',
      'UploadPart',
      'CompleteMultipartUpload',
    ]);
    assert.strictEqual(await blobs.size(sha(even)), 2 * PART);
  });

  it('should send a stream whose digest is not known yet to a key of its own under uploads/, copy it under its digest at the commit and take the upload’s object away', async () => {
    const { fake, blobs, under, uploads } = await through({}, { input: { ServerSideEncryption: 'aws:kms' } });
    const bytes = pattern(PART + 77, 2);
    const digest = sha(bytes);
    const before = Date.now();
    const made = await fed(blobs, bytes);
    const [[, flying]] = [...fake.uploads()];
    assert.ok(flying.Key.startsWith(uploads), flying.Key);
    const id = flying.Key.slice(uploads.length);
    assert.match(id, /^[0-9a-z]{8,9}-[0-9a-z]{10}$/, 'a session’s id: its time and a random text');
    assert.ok(session.timeOf(id) >= before && session.timeOf(id) <= Date.now());
    assert.deepStrictEqual(await blobs.list(), [], 'an upload is no blob');
    await made.commit(digest);
    assert.deepStrictEqual(asked(fake, 'ListObjectsV2Command'), [
      'CreateMultipartUpload',
      'UploadPart',
      'UploadPart',
      'CompleteMultipartUpload',
      'CopyObject',
      'DeleteObject',
    ]);
    const copy = fake.sent.find(({ command }) => command === 'CopyObjectCommand').input;
    assert.deepStrictEqual(
      { Key: copy.Key, CopySource: copy.CopySource, ServerSideEncryption: copy.ServerSideEncryption },
      { Key: under + digest, CopySource: `bucket/${flying.Key}`, ServerSideEncryption: 'aws:kms' },
    );
    assert.deepStrictEqual([...fake.objects().keys()], [under + digest], 'the blob, and nothing left of the upload');
    const kept = fake.objects().get(under + digest);
    assert.strictEqual(kept.input.ContentType, 'application/octet-stream');
    assert.strictEqual(Buffer.compare(Buffer.from(kept.bytes), Buffer.from(bytes)), 0);
    // The one writer of a stream does the same: hashed on the way, committed under what the bytes are.
    const more = pattern(PART + 5, 8);
    const chunks = [more.subarray(0, PART), more.subarray(PART)];
    assert.deepStrictEqual(await keep(blobs, chunks), { outcome: 'kept', size: PART + 5, digest: sha(more) });
    assert.strictEqual(await blobs.size(sha(more)), PART + 5);
    assert.strictEqual(fake.objects().size, 2);
  });

  it('should take a chunk while a slot is free and make the writer wait only when every slot is taken: concurrency parts on their way at most', async () => {
    const { fake, blobs } = await through({}, { concurrency: 2 });
    // Every UploadPart waits at a gate of its own.
    const gates = [];
    let peak = 0;
    let waiting = 0;
    fake.hold((command) => {
      if (command !== 'UploadPartCommand') return undefined;
      peak = Math.max(peak, ++waiting);
      return new Promise((resolve) => {
        gates.push(() => {
          waiting--;
          resolve();
        });
      });
    });
    const part = pattern(PART, 1);
    const digest = sha(Buffer.concat([part, part, part, part]));
    const made = await blobs.write({ digest });
    // The first part goes and the writer is free at once: a slot is left.
    await made.write(part);
    await waitUntil(() => gates.length === 1);
    // The second takes the last slot: the writer waits until a part landed.
    let isTaken = false;
    const second = (async () => {
      await made.write(part);
      isTaken = true;
    })();
    await waitUntil(() => gates.length === 2);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.strictEqual(isTaken, false, 'both slots taken: the write waits');
    gates[0]();
    await second;
    // And so on — a part that landed is no slot for the next two: never more than two on their way.
    let isThird = false;
    const third = (async () => {
      await made.write(part);
      isThird = true;
    })();
    await waitUntil(() => gates.length === 3);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.strictEqual(isThird, false, 'the second and the third on their way: the write waits again');
    gates[1]();
    await third;
    const fourth = made.write(part);
    await waitUntil(() => gates.length === 4);
    gates[2]();
    await fourth;
    gates[3]();
    await made.commit(digest);
    assert.strictEqual(peak, 2);
    assert.strictEqual(await blobs.size(digest), 4 * PART);
  });

  it('should fail a session by the part the bucket refused — at the next write or the commit — and leave nothing of it: the parts on their way waited for, the upload aborted', async () => {
    const { fake, blobs } = await through();
    fake.fail((command, input) =>
      command === 'UploadPartCommand' && input.PartNumber === 2 ? serviceError('SlowDown', 503) : null,
    );
    const bytes = pattern(3 * PART + 9, 4);
    const made = await blobs.write({ digest: sha(bytes) });
    await assert.rejects(
      async () => {
        for (let at = 0; at < bytes.length; at += PART) await made.write(bytes.subarray(at, at + PART));
        await made.commit(sha(bytes));
      },
      { ...FAILED, operation: 'write', reason: 'SlowDown', statusCode: 503, retry: true },
    );
    await made.abort();
    assert.ok(asked(fake).includes('AbortMultipartUpload'));
    assert.strictEqual(fake.uploads().size, 0);
    assert.strictEqual(fake.objects().size, 0);
    await made.abort();
    // The one writer of a stream tells it as the store's failure, the session gone.
    const answer = await keep(blobs, [bytes.subarray(0, PART), bytes.subarray(PART)], { digest: sha(bytes) });
    assert.deepStrictEqual([answer.outcome, answer.error.code], ['store', 'ALX_ERR_BLOB_STORE_FAILED']);
    assert.strictEqual(fake.uploads().size, 0);
    // The last part goes with the commit: refused, it is the commit's failure and the upload is aborted by it.
    fake.fail((command, input) =>
      command === 'UploadPartCommand' && input.PartNumber === 2 ? serviceError('SlowDown', 503) : null,
    );
    fake.sent.length = 0;
    const tail = await fed(blobs, bytes.subarray(0, PART + 7), { digest: A });
    await assert.rejects(tail.commit(A), { ...FAILED, operation: 'write', reason: 'SlowDown' });
    assert.deepStrictEqual(asked(fake), ['CreateMultipartUpload', 'UploadPart', 'UploadPart', 'AbortMultipartUpload']);
    assert.strictEqual(fake.uploads().size, 0);
    // An upload the bucket would not begin fails the same way, and there is none to abort.
    fake.fail((command) => (command === 'CreateMultipartUploadCommand' ? serviceError('AccessDenied', 403) : null));
    fake.sent.length = 0;
    const refused = await blobs.write();
    await assert.rejects(
      async () => {
        await refused.write(bytes.subarray(0, PART));
        await refused.commit(sha(bytes));
      },
      { ...FAILED, operation: 'write', reason: 'AccessDenied', retry: false },
    );
    await refused.abort();
    assert.ok(!asked(fake).includes('AbortMultipartUpload'));
  });

  it('should leave nothing where a commit fails: an upload that would not complete aborted, a copy that failed taking the upload’s object with it; an object the commit could not take away is collect’s', async (t) => {
    const { fake, blobs, under, uploads } = await through();
    const bytes = pattern(PART + 3, 6);
    const digest = sha(bytes);
    // The upload does not complete.
    fake.fail((command) => (command === 'CompleteMultipartUploadCommand' ? serviceError('InternalError', 500) : null));
    const first = await fed(blobs, bytes, { digest });
    await assert.rejects(first.commit(digest), { ...FAILED, operation: 'write', reason: 'InternalError', retry: true });
    assert.strictEqual(fake.uploads().size, 0, 'aborted');
    assert.strictEqual(fake.objects().size, 0);
    await assert.rejects(first.write(new Uint8Array(1)), INVALID_ARGUMENT);
    // It completes under uploads/ and the copy fails: the upload's object goes with the failure.
    fake.fail((command) => (command === 'CopyObjectCommand' ? serviceError('AccessDenied', 403) : null));
    const second = await fed(blobs, bytes);
    await assert.rejects(second.commit(digest), { ...FAILED, operation: 'write', key: under + digest });
    assert.strictEqual(fake.objects().size, 0);
    assert.strictEqual(fake.uploads().size, 0);
    // The copy lands and the upload's object cannot be taken away: the blob is there, the commit no failure.
    fake.fail((command) => (command === 'DeleteObjectCommand' ? serviceError('SlowDown', 503) : null));
    const third = await fed(blobs, bytes);
    await third.commit(digest);
    assert.strictEqual(await blobs.size(digest), bytes.length);
    const left = [...fake.objects().keys()].filter((key) => key.startsWith(uploads));
    assert.strictEqual(left.length, 1);
    fake.fail(null);
    assert.strictEqual(await blobs.collect(), 0, 'not while a session of its age may still commit');
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 25 * HOUR });
    assert.strictEqual(await blobs.collect(), 1);
    assert.deepStrictEqual([...fake.objects().keys()], [under + digest]);
  });

  it('should refuse a commit under another digest than the session was opened for, one later than a session may commit, and a stream past maxBytes — each leaving nothing', async (t) => {
    const { fake, blobs } = await through({}, { maxBytes: PART + 10 });
    assert.strictEqual(blobs.maxBytes, PART + 10);
    const bytes = pattern(PART + 3, 7);
    const other = await fed(blobs, bytes, { digest: A });
    await assert.rejects(other.commit(B), { ...INVALID_ARGUMENT, message: /another digest/ });
    assert.strictEqual(fake.uploads().size, 0);
    assert.strictEqual(fake.objects().size, 0);
    // One byte past what the store takes for a blob.
    const long = await blobs.write();
    await long.write(pattern(PART + 10));
    await assert.rejects(long.write(new Uint8Array(1)), (error) => {
      assert.deepStrictEqual(
        [error.name, error.code, error.details],
        ['DataError', 'ALX_ERR_BLOB_TOO_LARGE', { length: PART + 11, max: PART + 10 }],
      );
      return true;
    });
    await long.abort();
    assert.strictEqual(fake.uploads().size, 0);
    // The time a session may commit in is every keyspace's: the same twelve hours, the same day before a collect.
    assert.strictEqual(session.COMMIT_WITHIN, chunked.COMMIT_WITHIN);
    assert.strictEqual(session.COLLECT_AFTER, chunked.COLLECT_AFTER);
    const late = await fed(blobs, bytes, { digest: sha(bytes) });
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 12 * HOUR + 1000 });
    await assert.rejects(late.commit(sha(bytes)), (error) => {
      assert.deepStrictEqual(
        [error.code, error.max, error.age > 12 * HOUR],
        ['ALX_ERR_BLOB_SESSION_EXPIRED', 12 * HOUR, true],
      );
      return true;
    });
    assert.strictEqual(fake.uploads().size, 0);
    assert.strictEqual(fake.objects().size, 0);
  });

  it('should read a blob with one GetObject — ranged where a range was asked — and ask for the size apart only where the answer does not say it', async () => {
    const { fake, blobs, under } = await through({ chunk: 1000 });
    const bytes = pattern(5000);
    await blobs.put(A, bytes);
    const read = async (range) => {
      fake.sent.length = 0;
      const reading = await blobs.read(A, range);
      return { size: reading.size, bytes: await readOf(reading), sent: fake.sent.map(({ input }) => input.Range) };
    };
    const names = () => asked(fake);
    assert.deepStrictEqual(await read(), { size: 5000, bytes: [...bytes], sent: [undefined] });
    assert.deepStrictEqual(names(), ['GetObject']);
    assert.deepStrictEqual(await read({ start: 5, end: 10 }), {
      size: 5000,
      bytes: [...bytes.subarray(5, 10)],
      sent: ['bytes=5-9'],
    });
    assert.deepStrictEqual((await read({ start: 4990 })).sent, ['bytes=4990-']);
    assert.deepStrictEqual((await read({ end: 3 })).sent, ['bytes=0-2']);
    assert.deepStrictEqual(names(), ['GetObject']);
    // A range that ends past the blob is cut by the service; one that begins at its end is no failure.
    assert.deepStrictEqual(await read({ start: 4999, end: 9000 }), {
      size: 5000,
      bytes: [bytes[4999]],
      sent: ['bytes=4999-8999'],
    });
    assert.deepStrictEqual((await read({ start: 5000 })).bytes, []);
    assert.deepStrictEqual(names(), ['GetObject', 'HeadObject']);
    // A range of no bytes asks for none.
    assert.deepStrictEqual(await read({ start: 7, end: 7 }), { size: 5000, bytes: [], sent: [undefined] });
    assert.deepStrictEqual(names(), ['HeadObject']);
    // A blob that is not there, whole or by any range.
    for (const range of [undefined, { start: 1, end: 2 }, { start: 3, end: 3 }, { start: 9000 }]) {
      assert.strictEqual(await blobs.read(B, range), null);
    }
    // An answer that does not say how large the blob is — a header a browser was not shown: the size by a HEAD.
    fake.hide('ContentRange');
    assert.deepStrictEqual(await read({ start: 10, end: 20 }), {
      size: 5000,
      bytes: [...bytes.subarray(10, 20)],
      sent: ['bytes=10-19', undefined],
    });
    assert.deepStrictEqual(names(), ['GetObject', 'HeadObject']);
    fake.hide('ContentLength');
    assert.deepStrictEqual((await read()).size, 5000);
    assert.deepStrictEqual(names(), ['GetObject', 'HeadObject']);
    // And a body that cannot be told to be the range asked for is refused, its connection let go of.
    fake.hide('ContentRange');
    fake.announce((length) => length + 1);
    const released = fake.bodies.released;
    await assert.rejects(blobs.read(A, { start: 10, end: 20 }), {
      ...FAILED,
      operation: 'read',
      key: under + A,
      reason: 'response',
      retry: false,
    });
    assert.strictEqual(fake.bodies.released, released + 1);
  });

  // A read's body let go of, in a form the client hands one over.
  const letsGo = (body) => async () => {
    const { fake, blobs, under } = await through({ body, chunk: 1000 });
    await blobs.put(A, pattern(50_000));
    const settled = () => new Promise((resolve) => setImmediate(resolve));
    // A reader that leaves after a chunk.
    for await (const chunk of (await blobs.read(A)).chunks) {
      assert.ok(chunk.length > 0);
      break;
    }
    await settled();
    assert.deepStrictEqual(fake.bodies, { opened: 1, ended: 0, released: 1 });
    // A reading nobody reads, let go of by its iterator's return.
    const unread = await blobs.read(A, { start: 10 });
    await unread.chunks[Symbol.asyncIterator]().return();
    // The body has one iterator: let go of again, by whoever else holds the reading, nothing more happens.
    await unread.chunks[Symbol.asyncIterator]().return();
    await settled();
    assert.deepStrictEqual(fake.bodies, { opened: 2, ended: 0, released: 2 });
    // Read to its end, a body is let go of by nobody.
    assert.strictEqual((await readOf(await blobs.read(A))).length, 50_000);
    await settled();
    assert.deepStrictEqual(fake.bodies, { opened: 3, ended: 1, released: 2 });
    // A body that breaks on its way: the store's failure, at the chunk it broke under.
    const { send } = fake.client;
    fake.client.send = async (command) => {
      const answer = await send(command);
      if (answer.Body === undefined) return answer;
      let pulled = 0;
      answer.Body = new ReadableStream({
        pull(controller) {
          if (pulled++ === 0) controller.enqueue(new Uint8Array(10));
          else controller.error(Object.assign(new Error('connection reset'), { name: 'ECONNRESET' }));
        },
      });
      return answer;
    };
    const broken = await blobs.read(A);
    const iterator = broken.chunks[Symbol.asyncIterator]();
    assert.strictEqual((await iterator.next()).value.length, 10);
    await assert.rejects(iterator.next(), { ...FAILED, operation: 'read', key: under + A, reason: 'ECONNRESET' });
    assert.deepStrictEqual(await iterator.next(), { done: true, value: undefined });
  };

  it(
    'should let go of a read’s body where its reader stops, or never begins, and tell a body that broke on its way with its key — a web stream',
    letsGo('web'),
  );

  it(
    'should let go of a read’s body where its reader stops, or never begins, and tell a body that broke on its way with its key — a Node.js stream',
    letsGo('node'),
  );

  it('should collect the uploads nobody finished — a digest’s own and a stream’s under uploads/, page by page — once they are a day old, and no other path’s', async (t) => {
    const { fake, store, blobs, path, under, uploads } = await through({ pageSize: 1 });
    const elsewhere = await store.open(`${path}/nested`);
    const bytes = pattern(PART + 1);
    // Three sessions of this path left where they were, and one of another path.
    await fed(blobs, bytes, { digest: A });
    await fed(blobs, bytes, { digest: B });
    await fed(blobs, bytes);
    await fed(elsewhere, bytes, { digest: A });
    await blobs.put('c'.repeat(64), new Uint8Array([1]));
    assert.strictEqual(fake.uploads().size, 4);
    assert.strictEqual(await blobs.collect(), 0);
    assert.strictEqual(await blobs.collect({ olderThan: 0 }), 0, 'never under the time a session may commit in');
    await assert.rejects(blobs.collect({ olderThan: -1 }), INVALID_ARGUMENT);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 25 * HOUR });
    // One begun now is no one's to take.
    const young = await fed(blobs, bytes);
    fake.sent.length = 0;
    assert.strictEqual(await blobs.collect(), 3);
    const lists = fake.sent
      .filter(({ command }) => command === 'ListMultipartUploadsCommand')
      .map(({ input }) => input);
    assert.ok(lists.length >= 4, `${lists.length} pages of uploads`);
    assert.ok(lists.every((input) => input.Prefix === under || input.Prefix === uploads));
    assert.ok(lists.some((input) => typeof input.KeyMarker === 'string' && typeof input.UploadIdMarker === 'string'));
    const left = [...fake.uploads().values()].map((upload) => upload.Key);
    assert.strictEqual(left.length, 2, 'the young one and the other path’s');
    assert.ok(left.some((key) => key.startsWith(uploads)));
    assert.ok(left.some((key) => key.startsWith(keyspaceOf('', `${path}/nested`))));
    assert.deepStrictEqual(await blobs.list(), ['c'.repeat(64)], 'a blob is no session');
    assert.strictEqual(await blobs.collect(), 0);
    // The young one commits all the same.
    await young.commit(sha(bytes));
    assert.strictEqual(await blobs.size(sha(bytes)), bytes.length);
    // A list of uploads that says there is more without saying where is refused, never asked for ever.
    const { send } = fake.client;
    fake.client.send = async (command) => {
      const answer = await send(command);
      if (command.constructor.name === 'ListMultipartUploadsCommand') {
        answer.IsTruncated = true;
        delete answer.NextKeyMarker;
      }
      return answer;
    };
    await assert.rejects(blobs.collect(), { ...FAILED, operation: 'list', reason: 'response', retry: false });
  });

  it('should take a path’s uploads on their way and what its streams left under uploads/ away with remove(path), and no other path’s', async () => {
    const { fake, store, blobs, path, uploads } = await through();
    const elsewhere = await store.open(`${path}-sibling`);
    const bytes = pattern(PART + 1);
    await fed(blobs, bytes, { digest: A });
    await fed(blobs, bytes);
    await fed(elsewhere, bytes);
    await blobs.put(B, new Uint8Array([1]));
    await elsewhere.put(B, new Uint8Array([2]));
    // An object a commit completed under uploads/ and never carried on.
    fake.objects().set(`${uploads}leftover`, { bytes: new Uint8Array([9]), input: {}, modified: new Date() });
    await store.remove(path);
    assert.deepStrictEqual(
      [...fake.uploads().values()].map((upload) => upload.Key.startsWith(uploadsOf('', `${path}-sibling`))),
      [true],
    );
    assert.deepStrictEqual([...fake.objects().keys()], [keyspaceOf('', `${path}-sibling`) + B]);
    await store.remove(path);
  });

  it('should sign URLs for a blob only where the store was given a presigner: a PUT held to the blob’s length and SHA-256 as headers, a GET that says what the response is, a check of what lies there', async (t) => {
    assert.strictEqual((await through()).blobs.presign, undefined, 'no presigner, no presign');
    assert.throws(() => fresh({}, { presigner: 'getSignedUrl' }), {
      ...INVALID_ARGUMENT,
      message: /presigner must be/,
    });
    const fake = createFakeS3();
    const input = { ServerSideEncryption: 'aws:kms', SSEKMSKeyId: 'key-1', StorageClass: 'STANDARD_IA' };
    const store = s3Blobs({ client: fake.client, sdk: fake.sdk, bucket: 'bucket', presigner: fake.presigner, input });
    const path = await vroot();
    const { blobs } = await blobsEngine(syncom.memoryEngine(), store).open(path);
    const under = keyspaceOf('', path);
    assert.deepStrictEqual(Object.keys(blobs.presign).sort(), ['check', 'get', 'put']);
    assert.strictEqual(Object.isFrozen(blobs.presign), true);
    const bytes = pattern(1000, 3);
    const digest = sha(bytes);
    const sum = crypto.createHash('sha256').update(bytes).digest('base64');
    // A PUT: the client the store was given, a PutObject of the length and the checksum, the checksum kept a header.
    const put = await blobs.presign.put(digest, { length: 1000, expiresIn: 60 });
    const [{ command, input: sent, options }] = fake.signed;
    assert.strictEqual(command, 'PutObjectCommand');
    assert.deepStrictEqual(
      { ...sent },
      {
        ...input,
        Bucket: 'bucket',
        Key: under + digest,
        ContentLength: 1000,
        ContentType: 'application/octet-stream',
        ChecksumSHA256: sum,
      },
    );
    assert.strictEqual(sent.Body, undefined, 'no body is signed for: the uploader has it');
    assert.strictEqual(options.expiresIn, 60);
    assert.deepStrictEqual([...options.unhoistableHeaders], ['x-amz-checksum-sha256']);
    assert.deepStrictEqual([...options.signableHeaders], ['content-type']);
    assert.strictEqual(put.method, 'PUT');
    const url = new URL(put.url);
    assert.strictEqual(url.pathname, `/${under}${digest}`);
    assert.strictEqual(
      url.searchParams.get('X-Amz-SignedHeaders'),
      'content-length;content-type;host;x-amz-checksum-sha256;x-amz-server-side-encryption;x-amz-server-side-encryption-aws-kms-key-id',
    );
    assert.strictEqual(
      url.searchParams.get('x-amz-storage-class'),
      'STANDARD_IA',
      'what the service takes in the query',
    );
    // What the uploader must send as it was signed: the type, the checksum, and what the input adds as a header.
    assert.deepStrictEqual(put.headers, {
      'content-type': 'application/octet-stream',
      'x-amz-checksum-sha256': sum,
      'x-amz-server-side-encryption': 'aws:kms',
      'x-amz-server-side-encryption-aws-kms-key-id': 'key-1',
    });
    // A GET: the response said by the URL where it is asked for, an octet-stream of its own otherwise.
    fake.signed.length = 0;
    const plain = await blobs.presign.get(digest, { expiresIn: 30 });
    assert.deepStrictEqual({ ...fake.signed[0].input }, { Bucket: 'bucket', Key: under + digest });
    assert.deepStrictEqual(fake.signed[0].options, { expiresIn: 30 });
    assert.strictEqual(new URL(plain.url).pathname, `/${under}${digest}`);
    const said = await blobs.presign.get(digest, {
      expiresIn: 30,
      type: 'image/png',
      encoding: 'gzip',
      disposition: 'attachment',
    });
    assert.deepStrictEqual(
      { ...fake.signed[1].input },
      {
        Bucket: 'bucket',
        Key: under + digest,
        ResponseContentType: 'image/png',
        ResponseContentEncoding: 'gzip',
        ResponseContentDisposition: 'attachment',
      },
    );
    assert.strictEqual(new URL(said.url).searchParams.get('response-content-type'), 'image/png');
    // A check: nothing there; one object put with its checksum; one a multipart upload made.
    assert.strictEqual(await blobs.presign.check(digest), null);
    const object = { Bucket: 'bucket', Key: under + digest, Body: bytes, ContentLength: 1000, ChecksumSHA256: sum };
    await fake.client.send(new fake.sdk.PutObjectCommand(object));
    assert.deepStrictEqual(await blobs.presign.check(digest), { size: 1000, sha256: digest });
    assert.strictEqual(fake.sent.at(-1).input.ChecksumMode, 'ENABLED');
    const large = pattern(PART + 1, 4);
    await (await fed(blobs, large, { digest: sha(large) })).commit(sha(large));
    assert.deepStrictEqual(await blobs.presign.check(sha(large)), { size: PART + 1, sha256: null });
    // A checksum of parts is none of the whole. (Changed under the store by hand: asked of the service anew.)
    fake.objects().get(under + digest).input.ChecksumType = 'COMPOSITE';
    assert.deepStrictEqual(await blobs.presign.check(digest, { fresh: true }), { size: 1000, sha256: null });
    // What a check found is remembered: a link asked for again costs no HEAD — a hundred links were a hundred. The
    // answer is a copy; nothing is remembered of a blob that is not there.
    const heads = () => fake.sent.filter((call) => call.command === 'HeadObjectCommand').length;
    fake.sent.length = 0;
    const found = await blobs.presign.check(digest);
    found.size = 7;
    assert.deepStrictEqual(await blobs.presign.check(digest), { size: 1000, sha256: null });
    assert.strictEqual(heads(), 0);
    const absent = 'e'.repeat(64);
    assert.deepStrictEqual([await blobs.presign.check(absent), await blobs.presign.check(absent)], [null, null]);
    assert.strictEqual(heads(), 2);
    // `fresh` asks the service whatever is remembered: what a peer says it uploaded is held to what lies there now.
    await blobs.presign.check(digest, { fresh: true });
    assert.strictEqual(heads(), 3);
    // Forgotten with the blob — removed alone, or among many — and once its time is up.
    await blobs.remove(digest);
    assert.strictEqual(await blobs.presign.check(digest), null);
    await blobs.removeMany([sha(large)]);
    assert.strictEqual(await blobs.presign.check(sha(large)), null);
    await fake.client.send(new fake.sdk.PutObjectCommand(object));
    assert.strictEqual((await blobs.presign.check(digest)).size, 1000);
    fake.sent.length = 0;
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + CHECKED_FOR - 1000 });
    await blobs.presign.check(digest);
    assert.strictEqual(heads(), 0, 'within its time');
    t.mock.timers.tick(2000);
    await blobs.presign.check(digest);
    assert.strictEqual(heads(), 1, 'past it');
    t.mock.timers.reset();
    // The door holds a digest to being one before anything is signed for it.
    fake.signed.length = 0;
    for (const call of [
      () => blobs.presign.put('../etc/passwd', { length: 1, expiresIn: 60 }),
      () => blobs.presign.get('A'.repeat(64), { expiresIn: 60 }),
      () => blobs.presign.check('x'),
    ]) {
      await assert.rejects(call, INVALID_ARGUMENT);
    }
    assert.deepStrictEqual(fake.signed, []);
  });

  it('should hand out no URL that does not hold its body to the length and the checksum, nor one whose headers nobody can tell, and say a presigner’s failure as the store’s', async () => {
    const fake = createFakeS3();
    const make = (presigner, input = {}) =>
      blobsEngine(
        syncom.memoryEngine(),
        s3Blobs({ client: fake.client, sdk: fake.sdk, bucket: 'bucket', presigner, input }),
      ).open('/signing');
    const asking = { length: 10, expiresIn: 60 };
    const refused = { ...FAILED, operation: 'presign', reason: 'response', retry: false };
    // A presigner that moves the checksum into the query — where the service takes any body — or signs no length.
    const hoisting = (client, command, options) => fake.presigner(client, command, { expiresIn: options.expiresIn });
    await assert.rejects((await make(hoisting)).blobs.presign.put(A, asking), refused);
    const lengthless = async (client, command, options) => {
      const url = new URL(await fake.presigner(client, command, options));
      url.searchParams.set('X-Amz-SignedHeaders', 'host;x-amz-checksum-sha256');
      return String(url);
    };
    await assert.rejects((await make(lengthless)).blobs.presign.put(A, asking), refused);
    // One that signs the length and the checksum and leaves the TYPE unsigned (it ignores `signableHeaders`): the
    // uploader would say its own — `text/html` on an object this store calls an octet-stream.
    const typeless = (client, command, options) =>
      fake.presigner(client, command, { expiresIn: options.expiresIn, unhoistableHeaders: options.unhoistableHeaders });
    await assert.rejects((await make(typeless)).blobs.presign.put(A, asking), refused);
    // A header the URL was signed with that the command never wrote: the uploader could not send it.
    const adding = async (client, command, options) => {
      const url = new URL(await fake.presigner(client, command, options));
      url.searchParams.set('X-Amz-SignedHeaders', `${url.searchParams.get('X-Amz-SignedHeaders')};x-amz-meta-owner`);
      return String(url);
    };
    await assert.rejects((await make(adding)).blobs.presign.put(A, asking), refused);
    // A presigner that fails, or answers what is no URL: the store's failure, the presigner's error its cause.
    const broken = new Error('no credentials');
    broken.name = 'CredentialsProviderError';
    const failing = async () => {
      throw broken;
    };
    for (const call of ['put', 'get']) {
      await assert.rejects((await make(failing)).blobs.presign[call](A, asking), (error) => {
        assert.deepStrictEqual(
          [error.code, error.operation, error.reason, error.cause],
          ['ALX_ERR_BLOB_STORE_FAILED', 'presign', 'CredentialsProviderError', broken],
        );
        assert.ok(!error.message.includes('X-Amz'), 'nothing of a URL in the message');
        return true;
      });
    }
    await assert.rejects((await make(async () => null)).blobs.presign.get(A, asking), {
      ...FAILED,
      operation: 'presign',
    });
    // A week is what a signature may last: past it the presigner refuses, and so does the store.
    await assert.rejects((await make(fake.presigner)).blobs.presign.get(A, { expiresIn: 604_801 }), {
      ...FAILED,
      operation: 'presign',
    });
    // A store sealed at rest signs nothing: what lies in the bucket is ciphertext a peer could not read.
    const sealed = atRest(
      s3Blobs({ client: fake.client, sdk: fake.sdk, bucket: 'bucket', presigner: fake.presigner }),
      {
        key: new Uint8Array(32).fill(1),
      },
    );
    assert.strictEqual((await blobsEngine(syncom.memoryEngine(), sealed).open('/sealed')).blobs.presign, undefined);
    // A keyspace whose presign is not all three is refused at the door.
    const partial = {
      name: 'partial',
      remove: async () => {},
      open: async () => ({
        ...(await s3Blobs({ client: fake.client, sdk: fake.sdk, bucket: 'bucket' }).open('/p')),
        presign: { put: async () => ({}) },
      }),
    };
    await assert.rejects(blobsEngine(syncom.memoryEngine(), partial).open('/p'), {
      ...INVALID_ARGUMENT,
      message: /presign is put, get and check/,
    });
  });

  it('should publish a blob as a copy of its own under public/ where the store has a publicUrl: what a browser needs said on the copy, the blob’s own object left as it is, the copy gone with unpublish, with the blob and with the path', async (t2) => {
    assert.strictEqual((await through()).blobs.publication, undefined, 'no publicUrl, no publication');
    const publicUrl = 'https://bucket.s3.fake';
    const { fake, blobs, path, under, store } = await through({}, { publicUrl, publicTypes: ['application/pdf'] });
    const copies = publishedOf('', path);
    assert.strictEqual(copies, under.replace('blobs/', 'public/'));
    fake.allowPublic('bucket', 'public/');
    const { publication } = blobs;
    assert.deepStrictEqual(Object.keys(publication).sort(), [
      'access',
      'list',
      'publish',
      'published',
      'unpublish',
      'url',
    ]);
    assert.strictEqual(Object.isFrozen(publication), true);
    assert.strictEqual(publication.access, 'all');
    const bytes = pattern(1000, 5);
    const digest = sha(bytes);
    await blobs.put(digest, bytes);
    // A copy is named by its blob and by the variant of what it says: none for bytes to download that say nothing
    // else, 16 hex digits of the SHA-256 of the type, the encoding and the disposition otherwise.
    const png = variantNow({ type: 'image/png' });
    assert.match(png, /^[0-9a-f]{16}$/);
    assert.deepStrictEqual(
      [await variantOf(responseOf({ type: 'image/png' })), await variantOf(responseOf(null))],
      [png, ''],
    );
    // A URL is the base, a slash and the copy's key: no request, and no word on whether the copy is there.
    fake.sent.length = 0;
    assert.strictEqual(publication.url(digest), `${publicUrl}/${copies}${digest}`);
    assert.strictEqual(publication.url(digest, png), `${publicUrl}/${copies}${digest}.${png}`);
    assert.deepStrictEqual(asked(fake), []);
    assert.strictEqual(await publication.published(digest, png), false);
    assert.strictEqual((await fake.fetch(publication.url(digest, png))).status, 404);
    // Published: one copy with the metadata replaced — the type, a year of immutable cache — and nothing else moved.
    // (This process's Date stands still from here, for what a copy is remembered by.)
    t2.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    fake.sent.length = 0;
    assert.deepStrictEqual(await publication.publish(digest, { type: 'image/png' }), {
      url: publication.url(digest, png),
    });
    assert.deepStrictEqual(asked(fake), ['CopyObject']);
    assert.deepStrictEqual(fake.sent[0].input, {
      Bucket: 'bucket',
      Key: `${copies}${digest}.${png}`,
      CopySource: `bucket/${under}${digest}`,
      MetadataDirective: 'REPLACE',
      ContentType: 'image/png',
      CacheControl: 'public, max-age=31536000, immutable',
    });
    const read = async (named, variant = '') => {
      const response = await fake.fetch(publication.url(named, variant));
      const headers = {};
      for (const name of ['content-type', 'content-encoding', 'cache-control', 'content-disposition']) {
        if (response.headers.has(name)) headers[name] = response.headers.get(name);
      }
      return { status: response.status, headers, digest: sha(new Uint8Array(await response.arrayBuffer())) };
    };
    const cached = 'public, max-age=31536000, immutable';
    assert.deepStrictEqual(await read(digest, png), {
      status: 200,
      headers: { 'content-type': 'image/png', 'cache-control': cached },
      digest,
    });
    assert.strictEqual((await read(digest)).status, 404, 'no copy of it as bytes: another variant, another copy');
    // The blob's own object is what it was, and nobody reads it without a signature.
    assert.strictEqual(fake.objects().get(under + digest).input.ContentType, 'application/octet-stream');
    assert.strictEqual((await fake.fetch(`${publicUrl}/${under}${digest}`)).status, 403);
    // Seen or made, a copy is remembered: no request for a while, then one again.
    fake.sent.length = 0;
    assert.strictEqual(await publication.published(digest, png), true);
    assert.deepStrictEqual(asked(fake), []);
    t2.mock.timers.tick(PUBLISHED_FOR - 1);
    assert.strictEqual(await publication.published(digest, png), true);
    assert.deepStrictEqual(asked(fake), []);
    t2.mock.timers.tick(1);
    assert.strictEqual(await publication.published(digest, png), true);
    assert.deepStrictEqual(asked(fake), ['HeadObject']);
    fake.sent.length = 0;
    assert.strictEqual(await publication.published(digest, png), true, 'and remembered again');
    assert.deepStrictEqual(asked(fake), []);
    t2.mock.timers.reset();
    // Two registers may name the same bytes as two types: each reads the copy that says its own, and neither the
    // other's — one copy a digest said whatever the first that asked for it said.
    const jpeg = variantNow({ type: 'image/jpeg' });
    await publication.publish(digest, { type: 'image/jpeg' });
    assert.deepStrictEqual(
      [(await read(digest, png)).headers['content-type'], (await read(digest, jpeg)).headers['content-type']],
      ['image/png', 'image/jpeg'],
    );
    // What a browser may not show is published as bytes to download — decided at the door, whatever the store —
    // unless the operator named the type, which the store shows.
    const page = pattern(64, 9);
    await blobs.put(sha(page), page);
    const html = variantNow({ type: 'text/html', encoding: 'gzip', disposition: 'attachment' });
    await publication.publish(sha(page), { type: 'text/html', encoding: 'gzip' });
    assert.deepStrictEqual((await read(sha(page), html)).headers, {
      'content-type': 'application/octet-stream',
      'content-encoding': 'gzip',
      'cache-control': cached,
      'content-disposition': 'attachment',
    });
    const pdf = variantNow({ type: 'application/pdf', disposition: 'attachment' });
    await publication.publish(sha(page), { type: 'application/pdf' });
    assert.deepStrictEqual((await read(sha(page), pdf)).headers, {
      'content-type': 'application/pdf',
      'cache-control': cached,
    });
    // No type said, or one that is no media type: bytes to download, the copy that has no variant.
    await publication.publish(sha(page));
    assert.strictEqual((await read(sha(page))).headers['content-disposition'], 'attachment', 'no type said: bytes');
    fake.sent.length = 0;
    await publication.publish(sha(page), { type: 'text/html\r\nx-evil: 1' });
    assert.deepStrictEqual(
      [fake.sent[0].input.Key, fake.sent[0].input.ContentType],
      [copies + sha(page), 'application/octet-stream'],
      'a type that is no media type is not said',
    );
    // Words that are none never reach the store: a type that is no text, an encoding the plugin does not make.
    fake.sent.length = 0;
    await assert.rejects(publication.publish(sha(page), { type: null }), INVALID_ARGUMENT);
    await assert.rejects(
      publication.publish(sha(page), { type: 'image/png', encoding: 'x-evil, br' }),
      INVALID_ARGUMENT,
    );
    assert.deepStrictEqual(asked(fake), []);
    // No such blob: no copy, and null — an absent blob is an answer.
    assert.strictEqual(await publication.publish('e'.repeat(64), { type: 'image/png' }), null);
    assert.strictEqual(await publication.published('e'.repeat(64), png), false);
    // The list is the copies there are, each by its blob and its variant; what else lies under the prefix is none.
    fake.objects().set(`${copies}readme.txt`, { bytes: new Uint8Array(1), input: {}, modified: new Date() });
    fake.objects().set(`${copies}${digest}.nope`, { bytes: new Uint8Array(1), input: {}, modified: new Date() });
    const byName = (a, b) => (a.digest + a.variant < b.digest + b.variant ? -1 : 1);
    assert.deepStrictEqual(
      await publication.list(),
      [
        { digest, variant: png },
        { digest, variant: jpeg },
        { digest: sha(page), variant: '' },
        { digest: sha(page), variant: html },
        { digest: sha(page), variant: pdf },
      ].sort(byName),
    );
    fake.objects().delete(`${copies}${digest}.nope`);
    // Through the door: a digest and a variant, or nothing is asked.
    fake.sent.length = 0;
    assert.throws(() => publication.url('nope'), INVALID_ARGUMENT);
    assert.throws(() => publication.url(digest, 'nope'), INVALID_ARGUMENT);
    for (const member of ['publish', 'unpublish', 'published']) {
      await assert.rejects(publication[member]('nope'), INVALID_ARGUMENT);
    }
    for (const member of ['unpublish', 'published']) {
      await assert.rejects(publication[member](digest, '../x'), INVALID_ARGUMENT);
    }
    assert.deepStrictEqual(asked(fake), []);
    // Unpublished: that copy alone goes, and is forgotten at once.
    await publication.unpublish(sha(page), html);
    assert.strictEqual(await publication.published(sha(page), html), false);
    assert.strictEqual((await read(sha(page), html)).status, 404);
    assert.deepStrictEqual([(await read(sha(page))).status, (await read(sha(page), pdf)).status], [200, 200]);
    assert.strictEqual(await blobs.has(sha(page)), true);
    // A blob that is removed takes its every copy with it, whatever each says.
    await blobs.remove(digest);
    assert.deepStrictEqual([(await read(digest, png)).status, (await read(digest, jpeg)).status], [404, 404]);
    assert.strictEqual(await publication.published(digest, png), false);
    await blobs.remove(sha(page));
    // And a path that is removed takes every copy of it, and no other path’s.
    const other = await store.open('another');
    await other.put(digest, bytes);
    // (A keyspace asked without the door is handed the words as the door makes them.)
    await other.publication.publish(digest, { type: 'image/png', variant: png });
    await blobs.put(digest, bytes);
    await publication.publish(digest, { type: 'image/png' });
    await store.remove(path);
    assert.deepStrictEqual(
      [...fake.objects().keys()].sort(),
      [`${keyspaceOf('', 'another')}${digest}`, `${publishedOf('', 'another')}${digest}.${png}`].sort(),
    );
    // What is remembered is bounded: past the bound it is all forgotten, and asked for again.
    const nth = (index) => index.toString(16).padStart(64, '0');
    const there = { bytes: new Uint8Array(1), input: {}, modified: new Date() };
    for (let i = 0; i < MAX_REMEMBERED; i++) fake.objects().set(`${publishedOf('', 'another')}${nth(i)}`, there);
    for (let i = 0; i < MAX_REMEMBERED; i++) assert.strictEqual(await other.publication.published(nth(i)), true);
    fake.sent.length = 0;
    assert.strictEqual(await other.publication.published(nth(0)), true);
    assert.deepStrictEqual(asked(fake), ['HeadObject'], 'the bound was reached by the copy before: forgotten');
    for (let i = 0; i < MAX_REMEMBERED; i++) fake.objects().delete(`${publishedOf('', 'another')}${nth(i)}`);
    // A failure of the service is the store's failure, named.
    const refused = Object.assign(new Error('no'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } });
    fake.fail((command) => (command === 'CopyObjectCommand' ? refused : undefined));
    await assert.rejects(other.publication.publish(digest, { type: 'image/png', variant: png }), {
      ...FAILED,
      reason: 'AccessDenied',
      operation: 'publish',
    });
    fake.fail(null);
  });

  it('should lay the copy of a public attachment as it is put, in one request more: no ask first whether one is there', async (t2) => {
    const fake = createFakeS3();
    const store = s3Blobs({
      client: fake.client,
      sdk: fake.sdk,
      bucket: 'bucket',
      publicUrl: 'https://cdn.example.com',
    });
    const db = await syncom.createDatabase({
      engine: blobsEngine(syncom.memoryEngine(), store),
      path: 'laid',
      logger: false,
      defer: 0,
      plugins: [attachments()],
    });
    t2.after(() => db.close().catch(() => {}));
    const id = await db.insert({ title: 'a profile' });
    fake.sent.length = 0;
    await db.attachments.put(id, 'avatar.png', pattern(500, 3), { type: 'image/png', access: 'public' });
    // The blob, then its copy: a HEAD of the copy before it was a third request for every public put.
    assert.deepStrictEqual(
      fake.sent.map((call) => call.command),
      ['PutObjectCommand', 'CopyObjectCommand'],
    );
    // A link asked for it afterwards finds the copy by what the store remembers: nothing is asked.
    fake.sent.length = 0;
    assert.strictEqual((await db.attachments.url(id, 'avatar.png')).public, true);
    assert.deepStrictEqual(fake.sent, []);
  });

  it('should keep the published copies in another bucket where it is named, and take publicUrl, publicAccess, publicBucket and publicTypes as what they are', async () => {
    const fake = createFakeS3({ buckets: ['bucket', 'assets'] });
    const options = { client: fake.client, sdk: fake.sdk, bucket: 'bucket', prefix: 'prod' };
    const base = 'https://cdn.example.com';
    const store = s3Blobs({ ...options, publicUrl: `${base}/files/`, publicBucket: 'assets', publicAccess: 'marked' });
    const path = await vroot();
    const { blobs } = await blobsEngine(syncom.memoryEngine(), store).open(path);
    const { publication } = blobs;
    assert.strictEqual(publication.access, 'marked');
    const bytes = pattern(300, 2);
    const digest = sha(bytes);
    await blobs.put(digest, bytes);
    const mp4 = variantNow({ type: 'video/mp4' });
    const copy = `${publishedOf('prod/', path)}${digest}.${mp4}`;
    assert.strictEqual(copy.startsWith('prod/public/'), true);
    assert.strictEqual(publication.url(digest, mp4), `${base}/files/${copy}`, 'one slash, whatever the base ends with');
    await publication.publish(digest, { type: 'video/mp4' });
    assert.deepStrictEqual([...fake.objects('assets').keys()], [copy]);
    assert.deepStrictEqual([...fake.objects('bucket').keys()], [`${keyspaceOf('prod/', path)}${digest}`]);
    assert.strictEqual(fake.objects('assets').get(copy).input.ContentType, 'video/mp4');
    assert.strictEqual(await publication.published(digest, mp4), true);
    assert.deepStrictEqual(await publication.list(), [{ digest, variant: mp4 }]);
    await blobs.remove(digest);
    assert.deepStrictEqual([...fake.objects('assets').keys()], []);
    await blobs.put(digest, bytes);
    await publication.publish(digest, { type: 'video/mp4' });
    await store.remove(path);
    assert.deepStrictEqual([[...fake.objects('assets').keys()], [...fake.objects('bucket').keys()]], [[], []]);
    // The options, held to what they are.
    const refuses = (given, message) =>
      assert.throws(() => s3Blobs({ ...options, ...given }), { ...INVALID_ARGUMENT, message });
    const urls = [
      'cdn.example.com',
      'ftp://cdn.example.com',
      `${base}/?a=1`,
      `${base}/#top`,
      'https://user@cdn.example.com',
    ];
    for (const publicUrl of [...urls, 42, null]) refuses({ publicUrl }, /publicUrl is where/);
    assert.doesNotThrow(() => s3Blobs({ ...options, publicUrl: 'http://127.0.0.1:9000/assets' }));
    refuses({ publicUrl: base, publicAccess: 'none' }, /publicAccess is 'all' or 'marked'/);
    refuses({ publicUrl: base, publicBucket: '' }, /publicBucket must be/);
    refuses({ publicUrl: base, publicBucket: 7 }, /publicBucket must be/);
    refuses({ publicUrl: base, publicTypes: 'image/svg+xml' }, /publicTypes is a list/);
    refuses({ publicUrl: base, publicTypes: ['svg'] }, /"svg" in publicTypes is no media type/);
    refuses({ publicUrl: base, publicTypes: [7] }, /in publicTypes is no media type/);
    // Without publicUrl none of the others means anything: said, never ignored.
    for (const given of [{ publicAccess: 'marked' }, { publicBucket: 'assets' }, { publicTypes: ['image/svg+xml'] }]) {
      refuses(given, /need publicUrl/);
    }
    assert.doesNotThrow(() => s3Blobs({ ...options, publicAccess: 'all', publicTypes: [] }));
    // A store whose publication is not whole is refused at the door.
    const broken = {
      name: 'broken',
      open: async () => ({ ...blobs, publication: { url: () => '' } }),
      remove: async () => {},
    };
    await assert.rejects(blobsEngine(syncom.memoryEngine(), broken).open('x'), {
      ...INVALID_ARGUMENT,
      message: /publication is url, publish, unpublish, published and list together/,
    });
    // And so is one whose `access` is no word of the two: read as 'all', a store's slip published everything.
    for (const access of ['Marked', 'none', undefined, true]) {
      const loose = {
        name: 'loose',
        open: async () => ({ ...blobs, publication: { ...blobs.publication, access } }),
        remove: async () => {},
      };
      await assert.rejects(blobsEngine(syncom.memoryEngine(), loose).open('x'), {
        ...INVALID_ARGUMENT,
        message: /publication\.access is 'all' or 'marked'/,
      });
    }
  });

  it('should keep a database’s large attachment in the bucket as a stream: put in parts, read by a range, taken by a hub from a peer in parts and served to another', async (t2) => {
    const { fake, store } = fresh({}, { partSize: PART });
    const open = (path, engine, options = {}) =>
      syncom.createDatabase({ engine, path, logger: false, defer: 0, plugins: [attachments()], ...options });
    const hub = await open('stream-hub', blobsEngine(syncom.memoryEngine(), store));
    t2.after(() => hub.close().catch(() => {}));
    const unit = hub.sync.unit({ access: 'public', limits: { bytesPerBlob: Infinity } });
    const dial = (path) =>
      open(path, syncom.memoryEngine(), {
        sync: { connect: () => new MemoryLink(unit, { streams: true }), autoStart: false },
      });
    const film = pattern(2 * PART + 500, 11);
    const chunks = async function* chunksOfFilm() {
      for (let at = 0; at < film.length; at += 300_000) yield film.subarray(at, at + 300_000);
    };
    // The hub's own put of a stream: its digest known at the end — uploaded apart, copied under it.
    const local = await hub.insert({ title: 'the hub’s own film' });
    const entry = await hub.attachments.put(local, 'film.bin', chunks(), { type: 'video/mp4' });
    assert.strictEqual(entry.digest, sha(film));
    assert.ok(asked(fake).includes('CopyObject'));
    assert.ok(!asked(fake).includes('PutObject'), 'never one object of the whole');
    fake.sent.length = 0;
    const part = await hub.attachments.stream(local, 'film.bin', { start: PART - 3, end: PART + 3 });
    assert.deepStrictEqual(await readOf({ chunks: part.bytes }), [...film.subarray(PART - 3, PART + 3)]);
    assert.deepStrictEqual(
      fake.sent.map(({ command, input }) => [command, input.Range]),
      [['GetObjectCommand', `bytes=${PART - 3}-${PART + 2}`]],
    );
    // A peer's upload: the digest is the register's, so the parts go to the blob's own key and nothing is copied.
    const device = await dial('stream-device');
    t2.after(() => device.close().catch(() => {}));
    await device.sync.addNode({ url: 'mem://hub' });
    await device.sync.start();
    await device.sync.awaitInitialReplication();
    const other = pattern(PART + 9, 12);
    const id = await device.insert({ title: 'a peer’s film' });
    fake.sent.length = 0;
    await device.attachments.put(id, 'peer.bin', [other]);
    await waitUntil(() => hub.attachments.has(id, 'peer.bin'));
    assert.deepStrictEqual(asked(fake, 'HeadObjectCommand'), [
      'CreateMultipartUpload',
      'UploadPart',
      'UploadPart',
      'CompleteMultipartUpload',
    ]);
    // And served to another peer from the bucket, a chunk at a time.
    const reader = await dial('stream-reader');
    t2.after(() => reader.close().catch(() => {}));
    await reader.sync.addNode({ url: 'mem://hub' });
    await reader.sync.start();
    await reader.sync.awaitInitialReplication();
    await waitUntil(() => reader.hasRecord(id));
    const fetched = await reader.attachments.stream(id, 'peer.bin');
    assert.strictEqual(sha(Buffer.from(await readOf({ chunks: fetched.bytes }))), sha(other));
    // A sweep collects the sessions nobody finished with it.
    fake.sent.length = 0;
    await hub.attachments.sweep();
    assert.ok(asked(fake).includes('ListMultipartUploads'));
  });
});
