'use strict';

// A database copied between engines keeps the node: the identity, the epoch,
// the vector, every record with its pieces, every tag, the chain — files →
// memory → IndexedDB → SQLite → files — and a peer resumes from its cursor
// without a bootstrap. A target that holds anything is refused.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { IDBFactory, IDBKeyRange } = require('fake-indexeddb');
const syncom = require('../src/all/all.js');
const { memory } = require('../src/memory/memory.js');
const { idbEngine } = require('../src/idb/idb.js');
const { copyEngine } = require('../src/engines/engines.js');
const { atRest } = require('../src/encryption/encryption.js');
const { attachments } = require('../src/attachments/attachments.js');
const { migrateStorage } = require('../src/dump/dump.js');
const { createMesh } = require('./utils/mesh.js');
const { settle } = require('./utils/mesh.js');
const { createTemp, cleanupTemp } = require('./utils/temp.js');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const nodeFsi = require('../src/fsi.js');

require('./utils/quiet-sqlite.js');
const { sqliteEngine } = require('../src/sqlite/sqlite.js');
const { mongoEngine } = require('../src/mongodb/mongodb.js');
const { createFakeMongo } = require('./utils/fake-mongo.js');
const { PIECES_MIN } = require('../src/text/sequence.js');

const { createDatabase, filesEngine, memoryEngine } = syncom;
const base = { logger: false, defer: 0, schema: { entities: { Note: { index: ['kind'] } } } };

// What a database reads as, for the comparison across engines.
const picture = async (db) => {
  const ids = await db.list();
  const records = {};
  for (const id of ids) records[id] = await db.get(id);
  const tagged = {};
  for (const id of await db.at('v1').list()) tagged[id] = await db.at('v1').get(id);
  return {
    nodeId: db.nodeId,
    vector: db.vector,
    epoch: db.stats().log.epoch,
    floor: db.stats().log.floor,
    next: db.stats().log.next,
    length: db.stats().log.length,
    records,
    tagged,
    kinds: (await db.Note.select({ kind: 'b' }).fetch()).length,
    valid: await db.validate(),
  };
};

describe('a database copied between engines', () => {
  it('should keep the same node on every engine: files → memory → IndexedDB → SQLite → files', async () => {
    const files = filesEngine(memory());
    const appPath = 'app';
    const db = await createDatabase({ ...base, path: appPath, engine: files });
    const ids = [];
    for (let i = 0; i < 30; i++) ids.push(await db.insert({ n: i, kind: i % 2 ? 'a' : 'b', $type: 'Note' }));
    // A text of more runs than fit the record file: its pieces ride beside it (src/text/sequence.js PIECES_MIN).
    for (let i = 0; i < PIECES_MIN + 10; i++) await db.splice(ids[0], 'body', 0, 0, String.fromCharCode(97 + (i % 26)));
    await db.tag('v1');
    await db.update(ids[0], { n: 100 });
    await db.delete(ids[1]);
    await db.purge(ids[2]);
    await db.close();
    const probe = await createDatabase({ ...base, path: appPath, engine: files });
    let expected = await picture(probe);
    await probe.close();
    const hops = [
      memoryEngine(),
      idbEngine({ indexedDB: new IDBFactory(), IDBKeyRange, channel: null }),
      sqliteEngine(),
      filesEngine(memory()),
    ];
    let from = files;
    let expectRecords = 30;
    for (const to of hops) {
      const counts = await copyEngine(from, to, { path: appPath, batch: 7 });
      assert.strictEqual(counts.records, expectRecords, 'the records, tombstones and the purged ones included');
      assert.ok(counts.pieces > 0, 'the pieces');
      assert.ok(counts.copies >= 2, 'the tag’s copies: the records changed after the tag (a purge copies nothing)');
      assert.ok(counts.kv >= 3, 'node.json, the catalog, the chain…');
      assert.strictEqual(counts.entries, expected.length);
      const copied = await createDatabase({ ...base, path: appPath, engine: to });
      assert.deepStrictEqual(await picture(copied), expected, to.name);
      // The copy is a working database: a write lands and the chain stays valid; the next hop carries it on.
      const more = await copied.insert({ n: 999, kind: 'b', $type: 'Note' });
      assert.strictEqual(await copied.validate(), true);
      await copied.delete(more);
      await copied.purge(more);
      expectRecords++;
      expected = await picture(copied);
      await copied.close();
      from = to;
    }
    for (const engine of hops) await engine.close?.();
  });

  it('should refuse a target that holds a database with TARGET_NOT_EMPTY; both are held for the copy', async () => {
    const from = memoryEngine();
    const to = memoryEngine();
    const a = await createDatabase({ ...base, path: 'p', engine: from });
    await a.insert({ n: 1 });
    await a.close();
    const b = await createDatabase({ ...base, path: 'p', engine: to });
    await b.insert({ n: 2 });
    await b.close();
    await assert.rejects(() => copyEngine(from, to, { path: 'p' }), { code: 'ALX_ERR_TARGET_NOT_EMPTY', path: 'p' });
    const open = await createDatabase({ ...base, path: 'p', engine: from });
    await assert.rejects(() => copyEngine(from, memoryEngine(), { path: 'p' }), { code: 'ALX_ERR_LOCKED' });
    await open.close();
    await assert.rejects(() => copyEngine(from, to, {}), { name: 'ArgumentError', message: /path/ });
    await assert.rejects(() => copyEngine(from, to, { path: 'p', batch: 0 }), {
      name: 'ArgumentError',
      message: /batch/,
    });
    await copyEngine(from, memoryEngine(), { path: 'p' });
    const again = await createDatabase({ ...base, path: 'p', engine: from });
    assert.strictEqual((await again.list()).length, 1, 'the source is as it was, unlocked');
    await again.close();
  });

  it('should make copyEngine refuse a target without a blobs store while the source holds one, before it writes', async () => {
    const from = memoryEngine();
    const a = await createDatabase({ ...base, path: 'p', engine: from });
    await a.insert({ n: 1 });
    await a.close();
    const source = await from.open('p');
    const three = new Uint8Array([1, 2, 3]);
    const threes = crypto.createHash('sha256').update(three).digest('hex');
    await source.blobs.put(threes, three);
    // An engine like the memory one without a blobs store.
    const plain = memoryEngine();
    const without = Object.freeze({
      name: 'no-blobs',
      capabilities: Object.freeze({ ...plain.capabilities, blobs: false }),
      open: async (dir, options) => {
        const { blobs, ...rest } = await plain.open(dir, options);
        return Object.freeze(rest);
      },
      remove: (dir) => plain.remove(dir),
    });
    await assert.rejects(
      () => copyEngine(from, without, { path: 'p' }),
      (error) => {
        assert.strictEqual(error.code, 'ALX_ERR_BLOBS_UNSUPPORTED');
        assert.strictEqual(error.engine, 'no-blobs');
        assert.strictEqual(error.blobs, 1);
        return true;
      },
    );
    const target = await plain.open('p');
    assert.strictEqual(await target.kv.has('', 'node.json'), false, 'nothing written');
    assert.deepStrictEqual(await target.kv.list(''), []);
    assert.deepStrictEqual(await target.records.sids({ limit: 1 }), []);
    // A source without blobs copies into such a target; one with blobs into an engine that keeps them.
    await source.blobs.remove(threes);
    const counts = await copyEngine(from, without, { path: 'p' });
    assert.strictEqual(counts.blobs, 0);
    assert.strictEqual(counts.records, 1);
    await source.blobs.put(threes, three);
    const kept = await copyEngine(from, memoryEngine(), { path: 'p' });
    assert.strictEqual(kept.blobs, 1);
  });

  it('should copy a blob as a stream where both engines stream — held whole by neither, past what a whole read holds — and whole where one keeps a blob whole', async () => {
    const MIB = 1024 * 1024;
    const from = memoryEngine();
    const a = await createDatabase({ ...base, path: 'p', engine: from });
    await a.insert({ n: 1 });
    await a.close();
    // Two blobs laid by sessions: one of a few parts, one past the 64 MiB a whole read holds.
    const source = await from.open('p');
    const megabyte = new Uint8Array(MIB).map((unused, index) => (index * 31) % 251);
    const lay = async (count) => {
      const hash = crypto.createHash('sha256');
      const session = await source.blobs.write();
      for (let i = 0; i < count; i++) {
        hash.update(megabyte);
        await session.write(megabyte);
      }
      const digest = hash.digest('hex');
      await session.commit(digest);
      return digest;
    };
    const small = await lay(3);
    const large = await lay(65);
    // A target that tells which members of its blobs a copy called.
    const watch = (engine, strip = []) => {
      const calls = { get: 0, put: 0, read: 0, write: 0, chunks: 0, largest: 0 };
      const watched = {
        name: engine.name,
        capabilities: engine.capabilities,
        remove: (dir) => engine.remove(dir),
        open: async (dir, options) => {
          const opened = await engine.open(dir, options);
          const blobs = { ...opened.blobs };
          for (const name of ['get', 'put', 'read']) {
            blobs[name] = (...args) => {
              calls[name]++;
              return opened.blobs[name](...args);
            };
          }
          blobs.write = async (options2) => {
            calls.write++;
            const session = await opened.blobs.write(options2);
            return {
              ...session,
              write: (chunk) => {
                calls.chunks++;
                calls.largest = Math.max(calls.largest, chunk.length);
                return session.write(chunk);
              },
            };
          };
          for (const name of strip) delete blobs[name];
          return { ...opened, blobs };
        },
      };
      return { engine: watched, calls };
    };
    const reader = watch(from);
    const writer = watch(memoryEngine());
    const counts = await copyEngine(reader.engine, writer.engine, { path: 'p' });
    assert.strictEqual(counts.blobs, 2);
    assert.deepStrictEqual(
      { get: reader.calls.get, read: reader.calls.read, put: writer.calls.put, write: writer.calls.write },
      { get: 0, read: 2, put: 0, write: 2 },
      'read into sessions: never a whole get, never a whole put',
    );
    assert.ok(writer.calls.chunks >= 68, `${writer.calls.chunks} chunks for 68 MiB`);
    assert.ok(writer.calls.largest <= MIB, `no chunk past a part: ${writer.calls.largest}`);
    const copied = await (await writer.engine.open('p')).blobs;
    assert.deepStrictEqual(await copied.list(), [small, large].sort());
    assert.strictEqual(await copied.size(large), 65 * MIB);
    const tail = await copied.read(large, { start: 65 * MIB - 3 });
    const parts = [];
    for await (const chunk of tail.chunks) parts.push(Buffer.from(chunk));
    assert.deepStrictEqual([...Buffer.concat(parts)], [...megabyte.subarray(MIB - 3)]);
    // A target that keeps a blob whole takes what a whole blob may be — and the copy fails by the source's own
    // refusal for the one that is larger, leaving the target empty.
    const whole = watch(memoryEngine(), ['maxBytes', 'size', 'read', 'write', 'collect']);
    await assert.rejects(copyEngine(from, whole.engine, { path: 'p' }), { code: 'ALX_ERR_BLOB_TOO_LARGE' });
    assert.strictEqual(await (await whole.engine.open('p')).kv.has('', 'node.json'), false, 'taken away again');
    await source.blobs.remove(large);
    whole.calls.put = 0;
    assert.strictEqual((await copyEngine(from, whole.engine, { path: 'p' })).blobs, 1);
    assert.deepStrictEqual([whole.calls.put, whole.calls.write], [1, 0]);
    assert.strictEqual((await (await whole.engine.open('p')).blobs.get(small)).length, 3 * MIB);
    // And a source that keeps a blob whole is read whole into a target that streams.
    const plain = watch(from, ['maxBytes', 'size', 'read', 'write', 'collect']);
    const streaming = watch(memoryEngine());
    assert.strictEqual((await copyEngine(plain.engine, streaming.engine, { path: 'p' })).blobs, 1);
    assert.deepStrictEqual([plain.calls.get, streaming.calls.put, streaming.calls.write], [1, 1, 0]);
  });

  it('should hash a blob as it is copied and keep none whose bytes are not its digest’s — as a stream and whole — and carry them as they are only where told', async () => {
    const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
    const from = memoryEngine();
    const a = await createDatabase({ ...base, path: 'p', engine: from });
    await a.insert({ n: 1 });
    await a.close();
    const source = await from.open('p');
    const good = new Uint8Array(3 * 1024 * 1024).map((unused, index) => (index * 17) % 251);
    await source.blobs.put(sha(good), good);
    // Bytes that are no longer what their digest names: a store that rotted, a part laid over another's.
    const rotten = new Uint8Array(2 * 1024 * 1024).fill(9);
    const named = sha(new Uint8Array(2 * 1024 * 1024).fill(8));
    const session = await source.blobs.write();
    await session.write(rotten);
    await session.commit(named);
    const refused = (error) => {
      assert.deepStrictEqual(
        [error.name, error.code, error.reason, error.digest],
        ['SyncomError', 'ALX_ERR_BLOB_MISMATCH', 'digest', named],
      );
      assert.match(error.message, /not the bytes its digest names .* atRest\(\), or with blobs: 'carry'/);
      return true;
    };
    const emptied = async (engine) => {
      const opened = await engine.open('p');
      return [await opened.kv.has('', 'node.json'), await opened.blobs.list()];
    };
    // As a stream: hashed chunk by chunk, the session aborted, and nothing of the copy left.
    const to = memoryEngine();
    await assert.rejects(copyEngine(from, to, { path: 'p' }), refused);
    assert.deepStrictEqual(await emptied(to), [false, []]);
    // Whole, where a side keeps a blob whole: hashed before it is put.
    const whole = (engine) => ({
      name: engine.name,
      capabilities: engine.capabilities,
      remove: (dir) => engine.remove(dir),
      open: async (dir, options) => {
        const opened = await engine.open(dir, options);
        const { get, has, list, put, remove } = opened.blobs;
        return { ...opened, blobs: { get, has, list, put, remove } };
      },
    });
    const plain = memoryEngine();
    await assert.rejects(copyEngine(from, whole(plain), { path: 'p' }), refused);
    assert.deepStrictEqual(await emptied(plain), [false, []]);
    // Told to carry them, a copy counts the bytes and no more: they land as they are, under the name they had.
    const carried = memoryEngine();
    assert.strictEqual((await copyEngine(from, carried, { path: 'p', blobs: 'carry' })).blobs, 2);
    assert.deepStrictEqual([...(await (await carried.open('p')).blobs.get(named))].slice(0, 4), [9, 9, 9, 9]);
    const carriedWhole = memoryEngine();
    assert.strictEqual((await copyEngine(from, whole(carriedWhole), { path: 'p', blobs: 'carry' })).blobs, 2);
    // What a copy is told is one of the two.
    for (const blobs of ['check', true, null]) {
      await assert.rejects(copyEngine(from, memoryEngine(), { path: 'p', blobs }), {
        code: 'ALX_ERR_INVALID_ARGUMENT',
        message: /blobs is 'verify' or 'carry'/,
      });
    }
    // The good bytes alone: verified, as a stream and whole.
    await source.blobs.remove(named);
    const clean = memoryEngine();
    assert.strictEqual((await copyEngine(from, clean, { path: 'p' })).blobs, 1);
    assert.strictEqual(sha(await (await clean.open('p')).blobs.get(sha(good))), sha(good));
    assert.strictEqual((await copyEngine(from, whole(memoryEngine()), { path: 'p' })).blobs, 1);
    // A blob that went between the list and its read is none to copy, and none to hash.
    const vanishing = {
      name: from.name,
      capabilities: from.capabilities,
      remove: (dir) => from.remove(dir),
      open: async (dir, options) => {
        const opened = await from.open(dir, options);
        const { has, list, put, remove } = opened.blobs;
        return { ...opened, blobs: { get: async () => null, has, list, put, remove } };
      },
    };
    assert.strictEqual((await copyEngine(vanishing, memoryEngine(), { path: 'p' })).blobs, 0);
  });

  it('should copy an engine sealed at rest through its wrapper — the bytes verified as they open — and from under it only as bytes carried', async () => {
    const key = crypto.randomBytes(32);
    const inner = memoryEngine();
    const sealed = atRest(inner, { key });
    const db = await createDatabase({ logger: false, defer: 0, path: 'p', engine: sealed, plugins: [attachments()] });
    const id = await db.insert({ title: 'sealed' });
    const bytes = new Uint8Array(70_000).map((unused, index) => (index * 3) % 251);
    const entry = await db.attachments.put(id, 'a.bin', bytes);
    await db.close();
    const reopened = async (engine) => {
      const opened = await createDatabase({ logger: false, defer: 0, path: 'p', engine, plugins: [attachments()] });
      const read = await opened.attachments.get(id, 'a.bin', { fetch: false });
      await opened.close();
      return [...read.bytes.subarray(0, 8)];
    };
    // Through the wrapper on both sides, the bytes a copy hashes are the blob's own.
    const through = memoryEngine();
    assert.strictEqual((await copyEngine(sealed, atRest(through, { key }), { path: 'p' })).blobs, 1);
    assert.deepStrictEqual(await reopened(atRest(through, { key })), [...bytes.subarray(0, 8)]);
    // From under it, what lies under the digest is ciphertext: refused, with what to do about it said.
    await assert.rejects(copyEngine(inner, memoryEngine(), { path: 'p' }), (error) => {
      assert.deepStrictEqual(
        [error.code, error.reason, error.digest],
        ['ALX_ERR_BLOB_MISMATCH', 'digest', entry.digest],
      );
      return true;
    });
    // Carried, the sealed bytes land as they are and open under the same key at the same path.
    const under = memoryEngine();
    assert.strictEqual((await copyEngine(inner, under, { path: 'p', blobs: 'carry' })).blobs, 1);
    assert.deepStrictEqual(await reopened(atRest(under, { key })), [...bytes.subarray(0, 8)]);
    // migrateStorage hands the word on.
    const moved = memoryEngine();
    await assert.rejects(migrateStorage({ from: inner, to: moved, path: 'p' }), { code: 'ALX_ERR_BLOB_MISMATCH' });
    assert.strictEqual((await migrateStorage({ from: inner, to: moved, path: 'p', blobs: 'carry' })).blobs, 1);
  });

  it('should let go of a blob’s reading where the target opens no session for it: a reading is a connection held', async () => {
    const from = memoryEngine();
    const a = await createDatabase({ ...base, path: 'p', engine: from });
    await a.insert({ title: 'a record' });
    await a.close();
    const source = await from.open('p');
    const bytes = new Uint8Array(3000).fill(5);
    const digest = crypto.createHash('sha256').update(bytes).digest('hex');
    await source.blobs.put(digest, bytes);
    // A source whose readings say whether they were let go of, a target that opens no session.
    const seen = { opened: 0, returned: 0 };
    const tracked = {
      name: from.name,
      capabilities: from.capabilities,
      remove: (dir) => from.remove(dir),
      open: async (dir, options) => {
        const opened = await from.open(dir, options);
        const read = async (key, range) => {
          const reading = await opened.blobs.read(key, range);
          seen.opened++;
          const chunks = {
            [Symbol.asyncIterator]: () => ({
              next: async () => ({ done: true, value: undefined }),
              async return() {
                seen.returned++;
                return { done: true, value: undefined };
              },
            }),
          };
          return { size: reading.size, chunks };
        };
        return { ...opened, blobs: { ...opened.blobs, read } };
      },
    };
    const plain = memoryEngine();
    const away = {
      name: plain.name,
      capabilities: plain.capabilities,
      remove: (dir) => plain.remove(dir),
      open: async (dir, options) => {
        const opened = await plain.open(dir, options);
        const write = async () => Promise.reject(new Error('the target is away'));
        return { ...opened, blobs: { ...opened.blobs, write } };
      },
    };
    await assert.rejects(copyEngine(tracked, away, { path: 'p' }), { message: 'the target is away' });
    assert.deepStrictEqual(seen, { opened: 1, returned: 1 });
  });

  it('should commit no blob whose read ended short of its size, abort its session, and stop at the chunk after a lease was lost', async () => {
    const MIB = 1024 * 1024;
    const from = memoryEngine();
    const a = await createDatabase({ ...base, path: 'p', engine: from });
    await a.insert({ n: 1 });
    await a.close();
    const bytes = new Uint8Array(4 * MIB).fill(7);
    const digest = crypto.createHash('sha256').update(bytes).digest('hex');
    const source = await from.open('p');
    const session = await source.blobs.write();
    await session.write(bytes);
    await session.commit(digest);
    // The source over a medium that lost the blob's last part, or whose lease goes while the blob is read.
    const hazards = { short: false, lose: null };
    const read = { chunks: 0 };
    const hazardous = {
      name: from.name,
      capabilities: Object.freeze({ ...from.capabilities, lock: 'native' }),
      remove: (dir) => from.remove(dir),
      open: async (dir, options) => {
        const opened = await from.open(dir, options);
        let onLost = null;
        const blobs = {
          ...opened.blobs,
          read: async (wanted, range) => {
            const reading = await opened.blobs.read(wanted, range);
            const chunks = (async function* chunks() {
              let index = 0;
              for await (const chunk of reading.chunks) {
                if (hazards.short && index === 3) return;
                read.chunks++;
                yield chunk;
                if (hazards.lose !== null && index === 0) onLost(hazards.lose);
                index++;
              }
            })();
            return { size: reading.size, chunks };
          },
        };
        const lock = async (held) => {
          onLost = held.onLost;
          return { release: async () => {} };
        };
        return { ...opened, capabilities: Object.freeze({ ...opened.capabilities, lock: 'native' }), blobs, lock };
      },
    };
    // The target tells what became of its sessions.
    const sessions = { committed: 0, aborted: 0 };
    const inner = memoryEngine();
    const target = {
      name: inner.name,
      capabilities: inner.capabilities,
      remove: (dir) => inner.remove(dir),
      open: async (dir, options) => {
        const opened = await inner.open(dir, options);
        const write = async (options2) => {
          const made = await opened.blobs.write(options2);
          return {
            write: (chunk) => made.write(chunk),
            commit: async (name) => {
              sessions.committed++;
              return made.commit(name);
            },
            abort: async () => {
              sessions.aborted++;
              return made.abort();
            },
          };
        };
        return { ...opened, blobs: { ...opened.blobs, write } };
      },
    };
    hazards.short = true;
    await assert.rejects(copyEngine(hazardous, target, { path: 'p' }), (error) => {
      assert.deepStrictEqual(
        { code: error.code, digest: error.digest, reason: error.reason },
        { code: 'ALX_ERR_BLOB_MISMATCH', digest, reason: 'length' },
      );
      assert.match(error.message, /3145728 bytes of 4194304/);
      return true;
    });
    assert.deepStrictEqual(sessions, { committed: 0, aborted: 1 });
    assert.deepStrictEqual(await (await inner.open('p')).blobs.list(), []);
    assert.strictEqual(await (await inner.open('p')).kv.has('', 'node.json'), false, 'the copy taken away');
    // A lease lost while a blob is read fails the copy at the next chunk, not once the blob went.
    hazards.short = false;
    hazards.lose = new Error('another holder took the lease');
    read.chunks = 0;
    await assert.rejects(copyEngine(hazardous, target, { path: 'p' }), {
      code: 'ALX_ERR_LEASE_LOST',
      cause: hazards.lose,
    });
    assert.strictEqual(read.chunks, 2, 'the chunk the loss came under, and the one the check met');
    assert.deepStrictEqual(sessions, { committed: 0, aborted: 2 });
    // Whole again, it copies.
    hazards.lose = null;
    assert.strictEqual((await copyEngine(hazardous, target, { path: 'p' })).blobs, 1);
    assert.deepStrictEqual(sessions, { committed: 1, aborted: 2 });
  });

  it('should let a peer resume from its cursor against the copy: no bootstrap, the same vector', async (t2) => {
    const engines = { A: memoryEngine(), B: memoryEngine() };
    const makeNode = async (t3, name, options = {}) => {
      const storage = await createDatabase({ ...base, path: name, engine: engines[name], ...options });
      t3.after(() => storage.close().catch(() => {}));
      return storage;
    };
    const mesh = await createMesh(t2, ['A', 'B'], [['B', 'A']], makeNode);
    const a = mesh.get('A');
    const b = mesh.get('B');
    for (let i = 0; i < 10; i++) await a.insert({ n: i, $type: 'Note' });
    await settle([a, b]);
    assert.strictEqual((await b.list()).length, 10);
    const vector = a.vector;
    await a.close();
    // A moves to SQLite; B dials the copy as the same node.
    const moved = sqliteEngine();
    await copyEngine(engines.A, moved, { path: 'A' });
    engines.A = moved;
    const copied = await createDatabase({
      ...base,
      path: 'A',
      engine: moved,
      sync: { connect: mesh.connect, autoStart: false },
    });
    t2.after(() => copied.close().catch(() => {}));
    assert.deepStrictEqual(copied.vector, vector);
    assert.strictEqual(copied.nodeId, a.nodeId);
    const bootstraps = [];
    b.sync.on('bootstrap', (info) => bootstraps.push(info));
    // B dials again: its link reaches the unit of the copy, the same node at the same position.
    await b.sync.stop();
    mesh.units.set('A', copied.sync.unit({ access: 'public' }));
    await b.sync.start();
    await copied.insert({ n: 'after the move', $type: 'Note' });
    await settle([copied, b]);
    assert.strictEqual((await b.list()).length, 11, 'B followed from its cursor');
    assert.deepStrictEqual(bootstraps, [], 'no bootstrap: the same epoch, the same seqs');
    await moved.close();
  });
});

// What a copy must get right whatever the engines: every sid whatever order the
// source lists in, nothing left behind by a copy that failed, the identity
// last, the keys' mode kept.
describe('a copy out of a files engine: order, failure, the keys', () => {
  const stored = (data) => ({
    data,
    meta: { clock: {}, base: 0, deleted: 0 },
    encrypted: false,
    timestamp: 1,
    block: null,
  });

  it('should copy 1 500 records out of a files engine whose backend lists backwards: none skipped, in id order', async () => {
    const backend = memory();
    const fsi = {
      ...backend,
      async list(dir) {
        return (await backend.list(dir)).reverse();
      },
    };
    const from = filesEngine(fsi);
    const source = await from.open('app', { logger: null });
    const ids = [];
    for (let i = 0; i < 500; i++) {
      const k = `k${String(i).padStart(3, '0')}`;
      ids.push(k, `${k}-x`, `${k}.y`);
    }
    for (let i = 0; i < ids.length; i += 300) {
      const rows = [];
      for (const id of ids.slice(i, i + 300)) rows.push({ sid: id, stored: stored({ id }) });
      await source.write({ records: rows });
    }
    await source.close();
    const to = memoryEngine();
    const copied = await copyEngine(from, to, { path: 'app', batch: 200 });
    assert.strictEqual(copied.records, 1500);
    const target = await to.open('app', { logger: null });
    const got = await target.records.sids();
    assert.strictEqual(got.length, 1500);
    assert.deepStrictEqual(got, ids.slice().sort());
    await target.close();
  });

  it('should leave the target empty when a copy fails midway; the identity lands last', async () => {
    const from = memoryEngine();
    const source = await from.open('app', { logger: null });
    await source.write({
      kv: {
        put: [
          ['', 'node.json', '{"id":"n"}', undefined],
          ['keys', 'private.pem', 'secret', undefined],
          ['index', 'catalog.json', '{}', undefined],
        ],
      },
      records: [
        { sid: 'a', stored: stored({ a: 1 }) },
        { sid: 'b', stored: stored({ b: 1 }) },
      ],
    });
    await source.close();
    const inner = memoryEngine();
    const sets = [];
    let failAt = Infinity;
    const to = {
      ...inner,
      open: async (dir, options) => {
        const db = await inner.open(dir, options);
        return {
          ...db,
          write: async (batch) => {
            const keys = batch.kv ? batch.kv.put.map((put) => put[1]).join('|') : '';
            sets.push(`${Object.keys(batch).join(',')}:${keys}`);
            if (sets.length === failAt) throw new Error('disk full');
            return db.write(batch);
          },
        };
      },
    };
    failAt = 2;
    await assert.rejects(copyEngine(from, to, { path: 'app', batch: 1 }), /disk full/);
    const after = await inner.open('app', { logger: null });
    assert.strictEqual(await after.kv.has('', 'node.json'), false, 'no identity on a target the copy left');
    assert.deepStrictEqual(await after.records.sids(), [], 'no record either');
    await after.close();
    sets.length = 0;
    failAt = Infinity;
    const copied = await copyEngine(from, to, { path: 'app', batch: 1 });
    assert.strictEqual(copied.records, 2);
    assert.ok(sets[sets.length - 1].includes('node.json'), `the identity is the last write set: ${sets.join(' / ')}`);
    assert.ok(sets[sets.length - 2].includes('private.pem'), `the keys just before it: ${sets.join(' / ')}`);
  });

  it('should copy a record the medium holds that is no record as its text, the rest as records', async () => {
    const fsi = memory();
    const from = filesEngine(fsi);
    const source = await from.open('torn', { logger: null });
    await source.write({
      records: [
        { sid: 'a', stored: stored({ a: 1 }) },
        { sid: 'torn', text: '{"data":' },
      ],
    });
    await source.close();
    const to = memoryEngine();
    const copied = await copyEngine(from, to, { path: 'torn', batch: 10 });
    assert.strictEqual(copied.records, 2);
    const target = await to.open('torn', { logger: null });
    assert.deepStrictEqual((await target.records.get('a')).data, { a: 1 });
    assert.strictEqual(await target.records.raw('torn'), '{"data":', 'carried as it was found');
    await assert.rejects(target.records.get('torn'), { code: 'ALX_ERR_INTEGRITY' });
    await target.close();
  });

  it('should leave a record’s _id behind: the target names every record its own way, no row carrying the source’s', async () => {
    const from = memoryEngine();
    const source = await from.open('ids', { logger: null });
    // The source's counter run on first, so its _ids are not the ones a fresh target hands out.
    await source.write({ records: [{ sid: 'gone', stored: stored({}) }] });
    await source.write({ remove: ['gone'] });
    await source.write({
      records: [
        { sid: 'a', stored: stored({ a: 1 }) },
        { sid: 'b', stored: stored({ b: 1 }) },
      ],
    });
    assert.deepStrictEqual([(await source.records.get('a'))._id, (await source.records.get('b'))._id], [2, 3]);
    await source.close();
    const fsi = memory();
    const inner = filesEngine(fsi);
    const rows = [];
    const to = {
      ...inner,
      open: async (dir, options) => {
        const db = await inner.open(dir, options);
        return {
          ...db,
          write: async (batch) => {
            for (const row of batch.records ?? []) rows.push(row);
            return db.write(batch);
          },
        };
      },
    };
    await copyEngine(from, to, { path: 'ids' });
    assert.strictEqual(rows.length, 2);
    for (const row of rows) {
      assert.strictEqual(row._id, undefined, `${row.sid}: the row names no _id`);
      assert.strictEqual(Object.hasOwn(row.stored, '_id'), false, `${row.sid}: nor does the record`);
    }
    const target = await inner.open('ids', { logger: null });
    assert.deepStrictEqual([(await target.records.get('a'))._id, (await target.records.get('b'))._id], [1, 2]);
    assert.deepStrictEqual(JSON.parse(await target.records.raw('a')), stored({ a: 1 }), 'the record as it was');
    await target.close();
  });

  it('should leave a unique key’s reservations behind, their namespace too: the target reserves again what it holds', async () => {
    const fsi = memory();
    const from = filesEngine(fsi);
    const source = await from.open('reserved', { logger: null });
    await source.write({
      records: [{ sid: 'a', stored: stored({ email: 'a@x' }) }],
      kv: { put: [['uniques', 'keys.json', '[["Task","email"]]', undefined]] },
      uniques: { put: [['Task', 'email', '"a@x"', 'a']] },
    });
    assert.strictEqual((await source.kv.list('uniques')).length, 2, 'the marker and a reservation’s file');
    await source.close();
    const to = memoryEngine();
    const counts = await copyEngine(from, to, { path: 'reserved' });
    assert.strictEqual(counts.records, 1);
    const target = await to.open('reserved', { logger: null });
    assert.deepStrictEqual((await target.records.get('a')).data, { email: 'a@x' });
    assert.deepStrictEqual(await target.uniques.list('Task', 'email'), [], 'no reservation copied');
    assert.deepStrictEqual(await target.kv.list('uniques'), [], 'nor the marker of the keys reserved');
    await target.close();
  });

  it('should keep the mode of the private keys on a files target', async () => {
    // One path on both engines: the source lives under the target's directory name.
    const dir = await createTemp();
    const from = memoryEngine();
    const source = await from.open(dir, { logger: null });
    await source.write({
      kv: {
        put: [
          ['', 'node.json', '{"id":"n"}', undefined],
          ['keys', 'private.pem', 'secret', undefined],
          ['keys', 'public.pem', 'open', undefined],
        ],
      },
    });
    await source.close();
    try {
      await copyEngine(from, filesEngine(nodeFsi), { path: dir });
      const { mode } = await fs.stat(path.join(dir, 'keys', 'private.pem'));
      // Windows keeps no POSIX mode: a file reads 0o666 there, or 0o444 read-only.
      if (process.platform !== 'win32') assert.strictEqual(mode & 0o777, 0o600);
      assert.strictEqual((await fs.readFile(path.join(dir, 'node.json'), 'utf8')).length > 0, true);
    } finally {
      await cleanupTemp(dir);
    }
  });
});

describe('a copy of a database whose log lost entries', () => {
  // The engines a database is copied to, each over a medium of its own.
  const targets = async (t) => {
    const dir = await createTemp();
    t.after(() => cleanupTemp(dir));
    return {
      files: filesEngine(memory()),
      memory: memoryEngine(),
      idb: idbEngine({ indexedDB: new IDBFactory(), IDBKeyRange, name: 'copied' }),
      sqlite: sqliteEngine({ file: path.join(dir, 'copied.db') }),
      mongodb: mongoEngine({ client: createFakeMongo() }),
    };
  };
  const WRITES = 20;
  // Twenty writes of one record, closed.
  const written = async (engine) => {
    const db = await createDatabase({ engine, path: 'app', logger: false, defer: 0 });
    for (let i = 0; i < WRITES; i++) await db.set('k', { n: i });
    await db.close();
    return engine;
  };
  // A database per engine whose medium can hold an entry that does not read: its engine, made anew at every call as a
  // process that opens it does, and how many entries still read.
  const damaged = {
    // The one segment altered under its checksum: nothing of it reads.
    files: async () => {
      const fsi = memory();
      await written(filesEngine(fsi));
      const segment = (await fsi.list('app/log')).find((name) => name.startsWith('seg'));
      const text = await fsi.read('app/log', segment);
      await fsi.write('app/log', segment, text.replace('"n":3', '"n":7'));
      return { open: () => filesEngine(fsi), left: 0 };
    },
    sqlite: async (t) => {
      const dir = await createTemp();
      t.after(() => cleanupTemp(dir));
      const file = path.join(dir, 'source.db');
      await (await written(sqliteEngine({ file }))).close();
      const { DatabaseSync } = require('node:sqlite');
      const raw = new DatabaseSync(file);
      assert.strictEqual(Number(raw.prepare("UPDATE log SET entry = '{torn' WHERE seq = 5").run().changes), 1);
      raw.close();
      return { open: () => sqliteEngine({ file }), left: WRITES - 1 };
    },
    mongodb: async () => {
      const client = createFakeMongo();
      await written(mongoEngine({ client }));
      const { matchedCount } = await client
        .db('syncom')
        .collection('log')
        .updateOne({ seq: 5 }, { $set: { e: '{torn' } });
      assert.strictEqual(matchedCount, 1);
      return { open: () => mongoEngine({ client }), left: WRITES - 1 };
    },
  };
  // What a database says of its past: how many entries its log holds, and whether that is all there was.
  const pastOf = async (engine) => {
    const db = await createDatabase({ engine, path: 'app', logger: false, defer: 0 });
    const { complete, exact } = await db.history('k');
    const past = { entries: db.log.length, isWhole: db.log.droppedTs === 0, complete, exact };
    assert.deepStrictEqual(await db.get('k'), { n: WRITES - 1 }, 'the record itself is whole');
    await db.close();
    await engine.close?.();
    return past;
  };

  it('should know on every engine what its source lost: a past that is not whole, with every entry that reads', async (t) => {
    for (const from of Object.keys(damaged)) {
      const { open, left } = await damaged[from](t);
      const copies = await targets(t);
      const pasts = {};
      for (const [name, engine] of Object.entries(copies)) {
        const source = open();
        const { lost, entries } = await copyEngine(source, engine, { path: 'app', logger: false });
        assert.deepStrictEqual([lost, entries], [true, left], `${from} → ${name}`);
        await source.close?.();
        pasts[name] = await pastOf(engine);
      }
      const known = { entries: left, isWhole: false, complete: false, exact: false };
      assert.deepStrictEqual(await pastOf(open()), known, 'the source, opened as it is');
      for (const [name, past] of Object.entries(pasts)) assert.deepStrictEqual(past, known, `${from} → ${name}`);
    }
  });

  it('should answer lost: false for a whole log, and keep on in the copy of a copy what the first had lost', async () => {
    const whole = await written(memoryEngine());
    const lines = [];
    const logger = { info: (line) => lines.push(line) };
    const next = memoryEngine();
    assert.strictEqual((await copyEngine(whole, next, { path: 'app', logger })).lost, false);
    assert.strictEqual(lines[0].lost, false);
    assert.strictEqual((await pastOf(next)).isWhole, true);
    // The first copy's log reads whole: what it says of its past is what it was told.
    const { open } = await damaged.files();
    const [first, second] = [memoryEngine(), memoryEngine()];
    assert.strictEqual((await copyEngine(open(), first, { path: 'app', logger: false })).lost, true);
    assert.strictEqual((await copyEngine(first, second, { path: 'app', logger: false })).lost, false);
    assert.strictEqual((await pastOf(second)).complete, false);
  });

  it('should begin a new epoch, told, where the index does not read either, and know the loss all the same', async () => {
    const fsi = memory();
    await written(filesEngine(fsi));
    await fsi.write('app/log', 'index.json', '{torn');
    // A segment past the one that reads: what is left begins at the first seq, as a whole log does.
    await fsi.write('app/log', 'seg-0000000030.json', '{"e":[],"c":"00000000"}');
    const lines = [];
    const logger = { warn: (line) => lines.push(line), error() {} };
    const target = memoryEngine();
    assert.strictEqual((await copyEngine(filesEngine(fsi), target, { path: 'app', logger })).lost, true);
    const [line] = lines.filter(({ event }) => event === 'log.epoch.new');
    const copied = await createDatabase({ engine: target, path: 'app', logger: false, defer: 0 });
    assert.deepStrictEqual([line.epoch, line.reason, line.entries], [copied.log.epoch, 'unreadable index', WRITES]);
    assert.ok(copied.log.droppedTs > 0);
    assert.strictEqual((await copied.history('k')).complete, false);
    // Written on: the next op of the stream follows the last one copied.
    await copied.set('k', { n: WRITES });
    assert.strictEqual(copied.log.length, WRITES + 1);
    await copied.close();
  });
});
