'use strict';

// A store of their own for the attachments' bytes (@alexify/syncom/blobs): the contract's check, the store in
// memory, and the engine wrapper that keeps a database's blobs in a store — the engine contract held over it, the
// door it lays over any store, what it forwards and in what order it removes and closes.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { blobsEngine, memoryBlobs, isBlobStore } = require('../src/blobs/blobs.js');
const { memoryEngine } = require('../src/memory/engine.js');
const { memory } = require('../src/memory/memory.js');
const { filesEngine } = require('../src/files/files.js');
const { runEngineTests } = require('./suites/engine.js');
const { runBlobStoreTests } = require('./suites/blob-store.js');
const { runBlobStreamTests, bytesOf, pattern } = require('./suites/blobs.js');
const { hasStreams, streamed } = require('../src/blobs/stream.js');
const { atRest } = require('../src/encryption/encryption.js');
const { INVALID_ARGUMENT } = require('./utils/errors.js');

let n = 0;
const vroot = async () => `/blobs-${++n}`;
const A = 'a'.repeat(64);
const B = 'b'.repeat(64);

describe('a blobs store of its own', () => {
  describe('the store contract over memoryBlobs()', () => {
    runBlobStoreTests({ create: memoryBlobs, root: vroot });
  });

  describe('the engine contract over blobsEngine(memoryEngine(), memoryBlobs())', () => {
    runEngineTests({ create: () => blobsEngine(memoryEngine(), memoryBlobs()), root: vroot });
  });

  describe('the engine contract over blobsEngine(filesEngine(memory()), memoryBlobs())', () => {
    runEngineTests({ create: () => blobsEngine(filesEngine(memory()), memoryBlobs()), root: vroot });
  });

  describe('the stream members of a keyspace of memoryBlobs(), in parts of a mebibyte', () => {
    runBlobStreamTests({ open: async () => memoryBlobs().open(await vroot()), ages: 1024 * 1024 + 1 });
  });

  describe('the stream members through the door of blobsEngine(memoryEngine(), memoryBlobs())', () => {
    runBlobStreamTests({
      open: async () => (await blobsEngine(memoryEngine(), memoryBlobs()).open(await vroot())).blobs,
      ages: 1024 * 1024 + 1,
    });
  });

  it('should lay the door over a store’s stream members: a key, a range, a chunk and a session checked before the store sees them, the cap the store’s', async () => {
    // A store whose keyspace streams with a cap of ten bytes, recording what reaches it.
    const inner = await memoryBlobs().open('/held');
    const reached = [];
    const session = { aborted: 0, committed: 0 };
    const store = {
      name: 'recording',
      remove: async () => {},
      open: async () => ({
        get: inner.get,
        has: inner.has,
        list: inner.list,
        put: inner.put,
        remove: inner.remove,
        maxBytes: 10,
        async size(digest) {
          reached.push(['size', digest]);
          return inner.size(digest);
        },
        async read(digest, range) {
          reached.push(['read', digest]);
          return inner.read(digest, range);
        },
        async collect(options) {
          reached.push(['collect', options]);
          return 7;
        },
        async write(options) {
          reached.push(['write', options]);
          const real = await inner.write(options);
          return {
            async write(chunk) {
              reached.push(['chunk', chunk.length]);
              return real.write(chunk);
            },
            async commit(digest) {
              session.committed++;
              return real.commit(digest);
            },
            async abort() {
              session.aborted++;
              return real.abort();
            },
          };
        },
      }),
    };
    const { blobs } = await blobsEngine(memoryEngine(), store).open(await vroot());
    assert.strictEqual(hasStreams(blobs), true);
    assert.strictEqual(blobs.maxBytes, 10, 'the cap is the store’s');
    assert.ok(Object.isFrozen(blobs));
    for (const call of [
      () => blobs.size('nope'),
      () => blobs.read('A'.repeat(64)),
      () => blobs.read(A, { start: -1 }),
      () => blobs.read(A, { start: 3, end: 2 }),
    ]) {
      await assert.rejects(call, INVALID_ARGUMENT);
    }
    assert.deepStrictEqual(reached, [], 'none of them reached the store');
    const writing = await blobs.write({ digest: A, length: 4 });
    await assert.rejects(() => writing.write('text'), INVALID_ARGUMENT);
    await assert.rejects(() => writing.write([1, 2]), INVALID_ARGUMENT);
    await assert.rejects(() => writing.commit('nope'), INVALID_ARGUMENT);
    await writing.write(pattern(10));
    await assert.rejects(() => writing.write(pattern(1)), {
      name: 'DataError',
      code: 'ALX_ERR_BLOB_TOO_LARGE',
      details: { length: 11, max: 10 },
    });
    assert.deepStrictEqual(reached, [
      ['write', { digest: A, length: 4 }],
      ['chunk', 10],
    ]);
    await writing.commit(A);
    // Over: nothing more reaches the store's session, an abort least of all.
    await assert.rejects(() => writing.write(pattern(1)), INVALID_ARGUMENT);
    await assert.rejects(() => writing.commit(A), INVALID_ARGUMENT);
    await writing.abort();
    assert.deepStrictEqual(session, { aborted: 0, committed: 1 });
    assert.strictEqual(await blobs.size(A), 10);
    assert.deepStrictEqual(await bytesOf(await blobs.read(A, { start: 8 })), [...pattern(10).subarray(8)]);
    assert.strictEqual(await blobs.collect({ olderThan: 5 }), 7);
    assert.deepStrictEqual(reached.at(-1), ['collect', { olderThan: 5 }]);
    // An abort reaches the store once, whatever is called after it.
    const dropped = await blobs.write();
    await dropped.write(pattern(2));
    await dropped.abort();
    await dropped.abort();
    await assert.rejects(() => dropped.commit(B), INVALID_ARGUMENT);
    assert.deepStrictEqual(session, { aborted: 1, committed: 1 });
  });

  it('should hand on a store’s whole members alone where its keyspace does not stream, and refuse a keyspace with a part of the stream members', async () => {
    const inner = await memoryBlobs().open('/whole');
    const whole = { get: inner.get, has: inner.has, list: inner.list, put: inner.put, remove: inner.remove };
    const plain = { name: 'whole', open: async () => whole, remove: async () => {} };
    const { blobs } = await blobsEngine(memoryEngine(), plain).open(await vroot());
    assert.strictEqual(hasStreams(blobs), false);
    assert.deepStrictEqual(Object.keys(blobs).sort(), ['get', 'has', 'list', 'put', 'remove']);
    // Whoever streams asks for the view: a session gathered and put whole, through the door.
    const view = streamed(blobs);
    const session = await view.write();
    await session.write(pattern(5));
    await session.commit(A);
    assert.deepStrictEqual([...(await inner.get(A))], [...pattern(5)]);
    const half = {
      name: 'half',
      open: async () => ({ ...whole, read: inner.read, maxBytes: 5 }),
      remove: async () => {},
    };
    const elsewhere = await vroot();
    await assert.rejects(() => blobsEngine(memoryEngine(), half).open(elsewhere), {
      ...INVALID_ARGUMENT,
      message: /^blobsEngine\(\): size, read, write, collect and maxBytes come together/,
    });
  });

  it('should tell a blobs store by its name, open and remove — and from an engine by the capabilities it lacks', () => {
    assert.strictEqual(isBlobStore(memoryBlobs()), true);
    assert.strictEqual(isBlobStore({ name: 'mine', open: async () => ({}), remove: async () => {} }), true);
    assert.strictEqual(isBlobStore(memoryEngine()), false, 'an engine has a name, open and remove too');
    assert.strictEqual(isBlobStore({ name: '', open() {}, remove() {} }), false);
    assert.strictEqual(isBlobStore({ name: 'mine', open() {} }), false);
    assert.strictEqual(isBlobStore({ name: 'mine', remove() {} }), false);
    assert.strictEqual(isBlobStore(null), false);
    assert.strictEqual(isBlobStore('store'), false);
  });

  it('should keep a keyspace a path in memoryBlobs: a copy in and a copy out, the list in order, remove(path) its own alone', async () => {
    const store = memoryBlobs();
    assert.strictEqual(store.name, 'memory');
    assert.deepStrictEqual(store.paths, []);
    const one = await store.open('one');
    const two = await store.open('two');
    assert.strictEqual(await one.get(A), null);
    assert.strictEqual(await one.has(A), false);
    assert.deepStrictEqual(await one.list(), []);
    const bytes = new Uint8Array([1, 2, 3]);
    await one.put(B, bytes);
    await one.put(A, new Uint8Array([9]));
    await two.put(A, new Uint8Array([7, 7]));
    bytes[0] = 99;
    const read = await one.get(B);
    assert.deepStrictEqual([...read], [1, 2, 3], 'a copy in');
    read[1] = 42;
    assert.deepStrictEqual([...(await one.get(B))], [1, 2, 3], 'a copy out');
    assert.deepStrictEqual(await one.list(), [A, B]);
    assert.deepStrictEqual([...(await two.get(A))], [7, 7], 'the same digest under another path is another blob');
    assert.deepStrictEqual(store.paths, ['one', 'two']);
    assert.strictEqual(store.size('one'), 2);
    assert.strictEqual(store.size('none'), 0);
    await one.remove(A);
    await one.remove(A);
    assert.deepStrictEqual(await one.list(), [B]);
    // A path's blobs go together, and no other path's with them; a handle opened before writes into the new keyspace.
    await store.remove('one');
    assert.deepStrictEqual(store.paths, ['two']);
    assert.strictEqual(await one.has(B), false);
    assert.deepStrictEqual(await one.list(), []);
    await one.remove(B);
    await one.put(B, new Uint8Array([5]));
    assert.strictEqual(store.size('one'), 1);
    assert.strictEqual(await two.has(A), true);
  });

  it('should keep the blobs of a wrapped engine in the store and none in the engine, under the engine’s own name', async () => {
    const inner = memoryEngine();
    const store = memoryBlobs();
    const engine = blobsEngine(inner, store);
    assert.strictEqual(engine.name, 'memory', 'the core asks an engine by its name');
    assert.strictEqual(engine.blobStore, store);
    assert.strictEqual(engine.capabilities.blobs, true);
    assert.strictEqual(engine.capabilities.atomicBatch, inner.capabilities.atomicBatch);
    assert.strictEqual(Object.isFrozen(engine), true);
    const db = await engine.open('held');
    assert.strictEqual(db.path, 'held');
    assert.strictEqual(db.capabilities, engine.capabilities);
    assert.strictEqual(Object.isFrozen(db), true);
    await db.blobs.put(A, new Uint8Array([1, 2]));
    assert.strictEqual(store.size('held'), 1);
    assert.deepStrictEqual(await (await inner.open('held')).blobs.list(), [], 'the engine’s own store is left unread');
    assert.deepStrictEqual([...(await db.blobs.get(A))], [1, 2]);
    // What the engine has beside its stores comes through: the catalog's rows, the changes, the room.
    const opened = await inner.open('held');
    assert.strictEqual(db.catalog, opened.catalog);
    assert.strictEqual(db.changes, opened.changes);
    assert.strictEqual(typeof (await db.estimate()).usage, 'number');
    await db.kv.put('', 'node.json', '{"id":"n"}');
    assert.strictEqual(await opened.kv.get('', 'node.json'), '{"id":"n"}', 'every other byte is the engine’s');
    await db.close();
  });

  it('should give an engine without blobs a blobs store, and pass the files engine’s backend through', async () => {
    const fsi = memory();
    const plain = filesEngine(fsi);
    const bare = Object.freeze({
      name: plain.name,
      capabilities: Object.freeze({ ...plain.capabilities, blobs: false }),
      fsi,
      open: async (path, options) => {
        const opened = await plain.open(path, options);
        const { blobs: _blobs, ...rest } = opened;
        return rest;
      },
      remove: (path) => plain.remove(path),
    });
    assert.strictEqual((await bare.open('none')).blobs, undefined);
    const engine = blobsEngine(bare, memoryBlobs());
    assert.strictEqual(engine.name, 'files');
    assert.strictEqual(engine.fsi, fsi);
    assert.strictEqual(engine.capabilities.blobs, true);
    const db = await engine.open('none');
    assert.strictEqual(db.fsi, fsi);
    await db.blobs.put(A, new Uint8Array([4]));
    assert.deepStrictEqual(await db.blobs.list(), [A]);
    assert.strictEqual(typeof engine.destroy, 'undefined', 'an engine without destroy() gets none');
  });

  it('should lay the door over any store: a key that is no digest and a blob that is no bytes never reach it, and the list is the digests alone, in order', async () => {
    const seen = [];
    const held = new Map();
    const store = {
      name: 'loose',
      open: async () => ({
        async get(digest) {
          seen.push(['get', digest]);
          return held.get(digest) ?? null;
        },
        async has(digest) {
          seen.push(['has', digest]);
          return held.has(digest);
        },
        // What a bucket's prefix may hold beside a database's blobs, in the order it pleases.
        list: async () => [B, 'README.txt', A, `${A}.part`, 'uploads/1'],
        async put(digest, bytes) {
          seen.push(['put', digest]);
          held.set(digest, bytes);
        },
        async remove(digest) {
          seen.push(['remove', digest]);
          held.delete(digest);
        },
      }),
      remove: async () => {},
    };
    const db = await blobsEngine(memoryEngine(), store).open('door');
    for (const key of ['../etc/hosts', 'x', 'A'.repeat(64), 7, null]) {
      await assert.rejects(() => db.blobs.get(key), INVALID_ARGUMENT);
      await assert.rejects(() => db.blobs.has(key), INVALID_ARGUMENT);
      await assert.rejects(() => db.blobs.put(key, new Uint8Array([1])), INVALID_ARGUMENT);
      await assert.rejects(() => db.blobs.remove(key), INVALID_ARGUMENT);
    }
    await assert.rejects(() => db.blobs.put(A, 'text'), INVALID_ARGUMENT);
    await assert.rejects(() => db.blobs.put(A, [1, 2]), INVALID_ARGUMENT);
    assert.deepStrictEqual(seen, [], 'nothing reached the store');
    assert.deepStrictEqual(await db.blobs.list(), [A, B]);
    await db.blobs.put(A, new Uint8Array([1]));
    assert.strictEqual(await db.blobs.has(A), true);
    await db.blobs.remove(A);
    assert.deepStrictEqual(seen, [
      ['put', A],
      ['has', A],
      ['remove', A],
    ]);
  });

  it('should remove the store’s blobs first and the engine’s database after, so a removal cut short can be run again', async () => {
    const order = [];
    const inner = memoryEngine();
    const blobs = memoryBlobs();
    let isFailing = true;
    const store = {
      name: 'failing',
      open: (path) => blobs.open(path),
      remove: async (path) => {
        order.push('store');
        if (isFailing) throw new Error('the bucket is away');
        await blobs.remove(path);
      },
    };
    const watched = Object.freeze({
      name: inner.name,
      capabilities: inner.capabilities,
      open: (path) => inner.open(path),
      remove: async (path) => {
        order.push('engine');
        await inner.remove(path);
      },
    });
    const engine = blobsEngine(watched, store);
    const db = await engine.open('gone');
    await db.kv.put('', 'node.json', '{"id":"n"}');
    await db.blobs.put(A, new Uint8Array([1]));
    await assert.rejects(() => engine.remove('gone'), /the bucket is away/);
    assert.deepStrictEqual(order, ['store'], 'the engine’s database was not touched');
    assert.strictEqual(await (await inner.open('gone')).kv.has('', 'node.json'), true);
    isFailing = false;
    await engine.remove('gone');
    assert.deepStrictEqual(order, ['store', 'store', 'engine']);
    assert.strictEqual(blobs.size('gone'), 0);
    assert.deepStrictEqual(inner.paths, []);
  });

  it('should close both the database and its blobs, the engine and its store, each whatever the other did, and destroy both where the engine can', async () => {
    const closed = [];
    const inner = memoryEngine();
    const failing = (name, fails) => async () => {
      closed.push(name);
      if (fails) throw new Error(`${name} failed`);
    };
    const engineOf = ({ db = false, blobs = false, engine = false, store = false } = {}) =>
      blobsEngine(
        Object.freeze({
          name: 'memory',
          capabilities: inner.capabilities,
          open: async (path) => ({ ...(await inner.open(path)), close: failing('db', db) }),
          remove: (path) => inner.remove(path),
          close: failing('engine', engine),
          destroy: failing('engine.destroy', engine),
        }),
        {
          name: 'closing',
          open: async (path) => ({ ...(await memoryBlobs().open(path)), close: failing('blobs', blobs) }),
          remove: async () => {},
          close: failing('store', store),
          destroy: failing('store.destroy', store),
        },
      );
    const both = engineOf();
    await (await both.open('c')).close();
    await both.close();
    await both.destroy();
    assert.deepStrictEqual(closed, ['db', 'blobs', 'engine', 'store', 'engine.destroy', 'store.destroy']);
    // The first failure is the one thrown, and the other side is closed all the same.
    closed.length = 0;
    const first = engineOf({ db: true, blobs: true, engine: true, store: true });
    await assert.rejects(async () => (await first.open('c')).close(), /db failed/);
    await assert.rejects(() => first.close(), /engine failed/);
    await assert.rejects(() => first.destroy(), /engine.destroy failed/);
    assert.deepStrictEqual(closed, ['db', 'blobs', 'engine', 'store', 'engine.destroy', 'store.destroy']);
    closed.length = 0;
    const second = engineOf({ blobs: true, store: true });
    await assert.rejects(async () => (await second.open('c')).close(), /blobs failed/);
    await assert.rejects(() => second.close(), /store failed/);
    await assert.rejects(() => second.destroy(), /store.destroy failed/);
    // A store and an engine with nothing to close close as nothing.
    const none = blobsEngine(memoryEngine(), memoryBlobs());
    await (await none.open('c')).close();
    await none.close();
  });

  it('should close the database it opened when the store cannot open its keyspace, and say the store’s failure', async () => {
    let closes = 0;
    const inner = memoryEngine();
    const counted = Object.freeze({
      name: 'memory',
      capabilities: inner.capabilities,
      open: async (path) => ({ ...(await inner.open(path)), close: async () => void closes++ }),
      remove: (path) => inner.remove(path),
    });
    const away = { name: 'away', open: async () => Promise.reject(new Error('no bucket')), remove: async () => {} };
    await assert.rejects(() => blobsEngine(counted, away).open('x'), /no bucket/);
    assert.strictEqual(closes, 1);
    // A keyspace that is no blobs store is refused the same way, by the member it lacks.
    const partial = { name: 'partial', open: async () => ({ get() {}, has() {}, list() {} }), remove: async () => {} };
    await assert.rejects(() => blobsEngine(counted, partial).open('x'), {
      ...INVALID_ARGUMENT,
      message: /keyspace has no put/,
    });
    const nothing = { name: 'nothing', open: async () => null, remove: async () => {} };
    await assert.rejects(() => blobsEngine(counted, nothing).open('x'), { ...INVALID_ARGUMENT, message: /no get/ });
    assert.strictEqual(closes, 3);
    // `removeMany` is a keyspace's to have or not; where it has one it is a function.
    const five = { get() {}, has() {}, list() {}, put() {}, remove() {} };
    const odd = { name: 'odd', open: async () => ({ ...five, removeMany: true }), remove: async () => {} };
    await assert.rejects(() => blobsEngine(counted, odd).open('x'), { ...INVALID_ARGUMENT, message: /removeMany/ });
  });

  it('should hand on a keyspace’s removeMany behind the door — every digest checked first — and none where the store has none', async () => {
    const asked = [];
    const inner = memoryBlobs();
    const batching = {
      name: 'batching',
      remove: (path) => inner.remove(path),
      async open(path) {
        const blobs = await inner.open(path);
        const removeMany = async (digests) => {
          asked.push([...digests]);
          for (const digest of digests) await blobs.remove(digest);
        };
        return { ...blobs, removeMany };
      },
    };
    const { blobs } = await blobsEngine(memoryEngine(), batching).open('many');
    const digests = ['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64)];
    for (const digest of digests) await blobs.put(digest, new Uint8Array([1]));
    await blobs.removeMany(digests.slice(0, 2));
    assert.deepStrictEqual([asked, await blobs.list()], [[digests.slice(0, 2)], [digests[2]]]);
    // What is no list of digests never reaches the store.
    for (const wrong of [digests[2], [digests[2], '../etc'], [7], null]) {
      await assert.rejects(blobs.removeMany(wrong), INVALID_ARGUMENT);
    }
    assert.strictEqual(asked.length, 1);
    // Sealed at rest the keyspace hands it on the same way: a digest is a name, in the clear.
    const sealed = await atRest(batching, { key: new Uint8Array(32).fill(3) }).open('sealed');
    await sealed.put(digests[0], new Uint8Array([1, 2, 3]));
    await sealed.removeMany([digests[0]]);
    assert.strictEqual(await sealed.has(digests[0]), false);
    await assert.rejects(sealed.removeMany(['not a digest']), INVALID_ARGUMENT);
    // A store without one has none behind the door: a sweep then removes a blob at a time.
    assert.strictEqual((await blobsEngine(memoryEngine(), memoryBlobs()).open('plain')).blobs.removeMany, undefined);
  });

  it('should refuse what is no engine, what is no store, an engine where the store goes and an engine wrapped already', () => {
    const store = memoryBlobs();
    assert.throws(() => blobsEngine(null, store), INVALID_ARGUMENT);
    assert.throws(() => blobsEngine({ open() {} }, store), INVALID_ARGUMENT);
    assert.throws(() => blobsEngine(memoryEngine(), null), { ...INVALID_ARGUMENT, message: /blobs store has no open/ });
    assert.throws(() => blobsEngine(memoryEngine(), { name: 's', open() {} }), {
      ...INVALID_ARGUMENT,
      message: /blobs store has no remove/,
    });
    assert.throws(() => blobsEngine(memoryEngine(), { open() {}, remove() {} }), {
      ...INVALID_ARGUMENT,
      message: /blobs store has no name/,
    });
    assert.throws(() => blobsEngine(memoryEngine(), memoryEngine()), {
      ...INVALID_ARGUMENT,
      message: /an engine was given where a blobs store goes/,
    });
    assert.throws(() => blobsEngine(blobsEngine(memoryEngine(), store), memoryBlobs()), {
      ...INVALID_ARGUMENT,
      message: /a store of their own already/,
    });
  });
});
