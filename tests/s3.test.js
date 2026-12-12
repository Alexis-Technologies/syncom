'use strict';

// The blobs store over S3 (@alexify/syncom/s3), through the AWS SDK in memory (tests/utils/fake-aws-sdk.js): the
// store's contract in each form a GetObject's body takes, the engine contract over the wrapper, the keys and the
// objects it makes, a database's attachments end to end beside MongoDB, the options, the pages of a list, what the
// service refuses — to a database and to a hub taking a peer's upload — and the bound of a whole read.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const syncom = require('../src/all/all.js');
const { s3Blobs } = require('../src/s3/s3.js');
const { pathKey, keyspaceOf, bytesOf } = require('../src/s3/store.js');
const { blobsEngine } = require('../src/blobs/blobs.js');
const { attachments } = require('../src/attachments/attachments.js');
const { mongoEngine } = require('../src/mongodb/mongodb.js');
const { MAX_STORED_BYTES } = require('../src/blobs/door.js');
const { hashBytes } = require('../src/crypto/digest.js');
const { DB } = require('../src/symbols.js');
const { createFakeS3, serviceError } = require('./utils/fake-aws-sdk.js');
const { createFakeMongo } = require('./utils/fake-mongo.js');
const { MemoryLink } = require('./utils/memory-link.js');
const { waitUntil } = require('./utils/mesh.js');
const { runBlobStoreTests } = require('./suites/blob-store.js');
const { runEngineTests } = require('./suites/engine.js');
const { INVALID_ARGUMENT } = require('./utils/errors.js');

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
    assert.deepStrictEqual(await again.attachments.sweep(), { blobs: 1, marked: 0, removed: 1, pending: 0 });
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
    for (const name of ['PutObjectCommand', 'GetObjectCommand', 'HeadObjectCommand', 'DeleteObjectCommand']) {
      assert.throws(() => s3Blobs({ ...base, sdk: { ...sdk, [name]: undefined } }), {
        ...INVALID_ARGUMENT,
        message: new RegExp(`sdk\\.${name} must be a command class`),
      });
    }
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
    // remove(path) walks the same pages and removes them eight at a time.
    fake.sent.length = 0;
    await store.remove('paged');
    assert.strictEqual(fake.objects().size, 0);
    assert.strictEqual(fake.sent.filter((call) => call.command === 'DeleteObjectCommand').length, 8);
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
    // One removal of several that fails fails remove(path).
    for (const digest of [A, B]) await blobs.put(digest, new Uint8Array([1]));
    fake.fail((command, input) =>
      command === 'DeleteObjectCommand' && input.Key.endsWith(B) ? serviceError('AccessDenied', 403) : null,
    );
    await assert.rejects(() => store.remove('errors'), { ...FAILED, operation: 'remove', key: `blobs/errors/${B}` });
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
    // The bucket takes writes again: the bytes go up with the next push, unasked.
    fake.fail(null);
    await device.update(id, { title: 'pushed again' });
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
