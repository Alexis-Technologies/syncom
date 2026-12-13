'use strict';

// A blob sealed at rest (src/encryption/sealed-blobs.js): in segments of a mebibyte under a key of the blob's own,
// that key sealed after them at the blob's place — so a blob larger than memory is sealed as it is written and
// opened as it is read, whole or by a range. The sealed keyspace is held to the contract every keyspace that
// streams is held to; the format to its lengths; a blob that was cut, moved or reordered to its failure.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const syncom = require('../src/all/all.js');
const { atRest, rotateAtRest } = require('../src/encryption/encryption.js');
const { SEGMENT, SEALED_KEY, sealedLength, plainLength } = require('../src/encryption/sealed-blobs.js');
const { attachments } = require('../src/attachments/attachments.js');
const { blobsEngine, memoryBlobs } = require('../src/blobs/blobs.js');
const { MAX_BLOB_BYTES, MAX_STORED_BYTES, SEAL_OVERHEAD } = require('../src/blobs/door.js');
const { hasStreams } = require('../src/blobs/stream.js');
const { copyEngine } = require('../src/engines/copy.js');
const { s3Blobs } = require('../src/s3/s3.js');
const { keyspaceOf } = require('../src/s3/store.js');
const { createFakeS3 } = require('./utils/fake-aws-sdk.js');
const { runBlobStreamTests, bytesOf: readOf, pattern } = require('./suites/blobs.js');
const { INVALID_ARGUMENT } = require('./utils/errors.js');

const KEY = new Uint8Array(32).fill(7);
const OTHER = new Uint8Array(32).fill(9);
const TAG = 16;
const FAILED = { name: 'SyncomError', code: 'ALX_ERR_DECRYPT_FAILED', reason: 'key' };
const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
let n = 0;
const vroot = () => `/sealed-${++n}`;
// The sealed keyspace of a fresh database over an engine in memory, and the engine's own beside it.
const opened = async (key = KEY) => {
  const inner = syncom.memoryEngine();
  const path = vroot();
  const sealed = (await atRest(inner, { key }).open(path, { logger: null })).blobs;
  const plain = (await inner.open(path)).blobs;
  return { inner, path, sealed, plain };
};
const written = async (blobs, bytes, options) => {
  const session = await blobs.write(options);
  for (let at = 0; at < bytes.length; at += 300_000) await session.write(bytes.subarray(at, at + 300_000));
  await session.commit(sha(bytes));
  return sha(bytes);
};
const whole = async (reading) => {
  const parts = [];
  for await (const chunk of reading.chunks) parts.push(Buffer.from(chunk));
  return Buffer.concat(parts);
};

describe('a blob sealed at rest', () => {
  describe('the stream contract over atRest(memoryEngine())', () => {
    runBlobStreamTests({ open: async () => (await opened()).sealed, ages: SEGMENT + 1 });
  });

  describe('the stream contract over blobsEngine(memoryEngine(), atRest(memoryBlobs()))', () => {
    runBlobStreamTests({
      open: async () => {
        const engine = blobsEngine(syncom.memoryEngine(), atRest(memoryBlobs(), { key: KEY }));
        return (await engine.open(vroot())).blobs;
      },
      ages: SEGMENT + 1,
    });
  });

  it('should be as long at rest as sealedLength says: a tag a segment — one for a blob of no bytes — and the blob’s key, whichever way it was written', async () => {
    assert.strictEqual(SEGMENT, 1024 * 1024);
    assert.strictEqual(SEALED_KEY, 12 + 32 + 16, 'a key as the cipher seals bytes: an iv, the key, a tag');
    for (const [length, segments] of [
      [0, 1],
      [1, 1],
      [SEGMENT - 1, 1],
      [SEGMENT, 1],
      [SEGMENT + 1, 2],
      [3 * SEGMENT, 3],
      [3 * SEGMENT + 5, 4],
    ]) {
      assert.strictEqual(sealedLength(length), length + segments * TAG + SEALED_KEY, `${length}`);
      assert.strictEqual(plainLength(sealedLength(length)), length, `${length} back`);
    }
    // No sealed blob is shorter than a tag and a key, nor ends in a segment that is less than a tag.
    for (const stored of [
      0,
      1,
      SEALED_KEY,
      SEALED_KEY + TAG - 1,
      sealedLength(SEGMENT) + 1,
      sealedLength(SEGMENT) + TAG,
    ]) {
      assert.strictEqual(plainLength(stored), -1, `${stored}`);
    }
    // What an engine's store takes for a blob at the cap is what the cap is sealed as.
    assert.strictEqual(MAX_STORED_BYTES, sealedLength(MAX_BLOB_BYTES));
    assert.strictEqual(SEAL_OVERHEAD, sealedLength(MAX_BLOB_BYTES) - MAX_BLOB_BYTES);
    const { sealed, plain } = await opened();
    for (const length of [0, 1, SEGMENT, SEGMENT + 1, 2 * SEGMENT + 77]) {
      const bytes = pattern(length, length % 251);
      // Whole, and as a stream: the same length at rest, and each reads back the other way.
      await sealed.put(sha(bytes), bytes);
      assert.strictEqual(await plain.size(sha(bytes)), sealedLength(length), `${length} put`);
      assert.strictEqual(await sealed.size(sha(bytes)), length);
      assert.ok((await whole(await sealed.read(sha(bytes)))).equals(Buffer.from(bytes)), `${length} put, read`);
      await sealed.remove(sha(bytes));
      await written(sealed, bytes);
      assert.strictEqual(await plain.size(sha(bytes)), sealedLength(length), `${length} written`);
      assert.ok(Buffer.from(await sealed.get(sha(bytes))).equals(Buffer.from(bytes)), `${length} written, got`);
      await sealed.remove(sha(bytes));
    }
    // Nothing of the blob lies in the clear, and the same blob is sealed anew each time: a key of its own.
    const secret = pattern(SEGMENT + 9, 3);
    await sealed.put(sha(secret), secret);
    const first = Buffer.from(await plain.get(sha(secret)));
    assert.ok(!first.includes(Buffer.from(secret.subarray(0, 64))));
    await sealed.remove(sha(secret));
    await sealed.put(sha(secret), secret);
    assert.ok(!first.equals(Buffer.from(await plain.get(sha(secret)))));
  });

  it('should take the stream members from the keyspace under it — its cap less what sealing adds — and have none over a keyspace that keeps a blob whole', async () => {
    const { sealed, plain } = await opened();
    assert.strictEqual(hasStreams(sealed, 'sealed'), true);
    assert.strictEqual(sealedLength(sealed.maxBytes) <= plain.maxBytes, true);
    assert.strictEqual(sealedLength(sealed.maxBytes + 1) > plain.maxBytes, true, 'not a byte less than fits');
    // Over a store of whole blobs alone: the five whole members, sealed the same.
    const held = new Map();
    const wholeStore = {
      name: 'whole',
      remove: async () => held.clear(),
      open: async () => ({
        get: async (digest) => held.get(digest)?.slice() ?? null,
        has: async (digest) => held.has(digest),
        list: async () => [...held.keys()],
        put: async (digest, bytes) => void held.set(digest, bytes.slice()),
        remove: async (digest) => void held.delete(digest),
      }),
    };
    const over = await atRest(wholeStore, { key: KEY }).open('/whole');
    assert.deepStrictEqual(Object.keys(over).sort(), ['get', 'has', 'list', 'put', 'remove']);
    const bytes = pattern(SEGMENT + 3, 5);
    await over.put(sha(bytes), bytes);
    assert.strictEqual(held.get(sha(bytes)).length, sealedLength(bytes.length));
    assert.ok(Buffer.from(await over.get(sha(bytes))).equals(Buffer.from(bytes)));
    // A session is its own door: a chunk a Uint8Array, the bytes within the cap, nothing after its end.
    const capped = await atRest(memoryBlobs(), { key: KEY }).open(vroot());
    const session = await capped.write();
    await assert.rejects(session.write('text'), INVALID_ARGUMENT);
    await assert.rejects(session.write([1, 2]), INVALID_ARGUMENT);
    await session.write(new Uint8Array(3));
    await assert.rejects(session.commit('not a digest'), INVALID_ARGUMENT);
    await session.abort();
    await assert.rejects(capped.read('no digest'), INVALID_ARGUMENT);
    await assert.rejects(capped.size('no digest'), INVALID_ARGUMENT);
  });

  it('should read a range by asking the keyspace under it for the blob’s key and the segments the range lies in, and no others', async () => {
    const { plain } = await opened();
    const bytes = pattern(4 * SEGMENT + 1000, 1);
    const stored = sealedLength(bytes.length);
    // What the sealed keyspace asks of the one under it.
    const asked = [];
    // What the keyspace under it may do wrong: answer more than the range asked for — of the segments, or of the
    // key —, stop short of it, or answer nothing.
    const hazard = { more: false, less: false, key: false, gone: false };
    const watched = {
      ...plain,
      read: async (name, range) => {
        asked.push([range.start, range.end]);
        if (hazard.gone) return null;
        const reading = await plain.read(name, range);
        const isKey = range.end - range.start === SEALED_KEY;
        if (isKey ? !hazard.key : !(hazard.more || hazard.less)) return reading;
        const chunks = (async function* bent() {
          let last = null;
          for await (const chunk of reading.chunks) {
            if (last !== null) yield last;
            last = chunk;
          }
          // Short: the last chunk never comes. Long: a byte after it.
          if (!hazard.less) yield last;
          if (hazard.more || hazard.key) yield new Uint8Array(1);
        })();
        return { size: reading.size, chunks };
      },
    };
    const store = { name: 'watched', open: async () => watched, remove: async () => {} };
    const over = await atRest(store, { key: KEY }).open('/watched');
    const local = await written(over, bytes, { length: bytes.length });
    const sealedSegment = SEGMENT + TAG;
    for (const [start, end, from, to] of [
      [0, 10, 0, sealedSegment],
      [SEGMENT - 1, SEGMENT + 1, 0, 2 * sealedSegment],
      [2 * SEGMENT, 3 * SEGMENT, 2 * sealedSegment, 3 * sealedSegment],
      [4 * SEGMENT + 990, undefined, 4 * sealedSegment, stored - SEALED_KEY],
      [undefined, undefined, 0, stored - SEALED_KEY],
    ]) {
      asked.length = 0;
      const reading = await over.read(local, { start, end });
      assert.strictEqual(reading.size, bytes.length);
      assert.ok(
        (await whole(reading)).equals(Buffer.from(bytes.subarray(start ?? 0, end ?? bytes.length))),
        `${start}-${end}`,
      );
      assert.deepStrictEqual(asked, [
        [stored - SEALED_KEY, stored],
        [from, to],
      ]);
    }
    // A range of no bytes reads the key and no segment; a reader that never begins reads none either.
    asked.length = 0;
    assert.strictEqual((await whole(await over.read(local, { start: 5, end: 5 }))).length, 0);
    assert.deepStrictEqual(asked, [[stored - SEALED_KEY, stored]]);
    asked.length = 0;
    const unread = await over.read(local);
    assert.strictEqual(unread.size, bytes.length);
    assert.deepStrictEqual(asked, [[stored - SEALED_KEY, stored]], 'the segments are asked for when they are read');
    // A keyspace that answers more than the range, or less, or that the blob left meanwhile: no bytes of the
    // blob's are made up or silently short — the read fails.
    for (const what of ['more', 'less', 'key']) {
      hazard[what] = true;
      await assert.rejects(async () => whole(await over.read(local, { start: 0, end: SEGMENT + 5 })), FAILED, what);
      hazard[what] = false;
    }
    hazard.gone = true;
    await assert.rejects(over.read(local), FAILED);
    hazard.gone = false;
    assert.ok((await whole(await over.read(local, { start: 7, end: 9 }))).equals(Buffer.from(bytes.subarray(7, 9))));
  });

  it('should open nothing of a blob that was cut, reordered, moved or sealed under another key — and tell it as ALX_ERR_DECRYPT_FAILED where the read reaches it', async () => {
    const { inner, path, sealed, plain } = await opened();
    const bytes = pattern(3 * SEGMENT + 500, 2);
    const digest = await written(sealed, bytes);
    const stored = Buffer.from(await plain.get(digest));
    const sealedSegment = SEGMENT + TAG;
    const planted = async (name, raw) => {
      await plain.remove(name);
      await plain.put(name, new Uint8Array(raw));
    };
    const fails = async (name, where = {}) => {
      await assert.rejects(async () => whole(await sealed.read(name, where)), FAILED);
      await assert.rejects(sealed.get(name), FAILED);
    };
    // A byte of the second segment turned: that segment does not open — and a range that keeps clear of it does.
    const turned = Buffer.from(stored);
    turned[sealedSegment + 10] ^= 1;
    await planted(digest, turned);
    await fails(digest);
    assert.ok(
      (await whole(await sealed.read(digest, { start: 0, end: 100 }))).equals(Buffer.from(bytes.subarray(0, 100))),
    );
    await assert.rejects(async () => whole(await sealed.read(digest, { start: SEGMENT, end: SEGMENT + 1 })), FAILED);
    // Two segments changed places: each is sealed for where it stands.
    const swapped = Buffer.concat([
      stored.subarray(sealedSegment, 2 * sealedSegment),
      stored.subarray(0, sealedSegment),
      stored.subarray(2 * sealedSegment),
    ]);
    await planted(digest, swapped);
    await fails(digest, { start: 0, end: 10 });
    // The end cut off — the last segment gone, the key laid after the third: a segment that is not the last does
    // not open as the last.
    const cut = Buffer.concat([stored.subarray(0, 3 * sealedSegment), stored.subarray(stored.length - SEALED_KEY)]);
    await planted(digest, cut);
    assert.strictEqual(await sealed.size(digest), 3 * SEGMENT, 'a length a sealed blob may have');
    await fails(digest, { start: 2 * SEGMENT });
    // A byte short, a blob never sealed, a blob of no bytes: none opens. A size is told from the length alone, so
    // it fails only for a length no sealed blob has.
    for (const raw of [stored.subarray(0, stored.length - 1), bytes.subarray(0, 1000), new Uint8Array(0)]) {
      await planted(digest, raw);
      await fails(digest);
    }
    await assert.rejects(sealed.size(digest), FAILED);
    await planted(digest, stored.subarray(0, sealedSegment + SEALED_KEY + 5));
    await assert.rejects(sealed.size(digest), FAILED);
    await assert.rejects(sealed.read(digest), FAILED);
    await assert.rejects(sealed.get(digest), FAILED);
    // The same with the blob's own key laid after it: the length alone says it is none.
    await planted(
      digest,
      Buffer.concat([stored.subarray(0, sealedSegment + 5), stored.subarray(stored.length - SEALED_KEY)]),
    );
    await assert.rejects(sealed.get(digest), FAILED);
    // Moved under another digest, to the same place in another database, or read with another key: the key of the
    // blob is sealed at its place.
    await planted(digest, stored);
    assert.ok((await whole(await sealed.read(digest))).equals(Buffer.from(bytes)));
    await planted('b'.repeat(64), stored);
    await fails('b'.repeat(64));
    await (await inner.open('/elsewhere')).blobs.put(digest, new Uint8Array(stored));
    const elsewhere = (await atRest(inner, { key: KEY }).open('/elsewhere', { logger: null })).blobs;
    await assert.rejects(async () => whole(await elsewhere.read(digest)), FAILED);
    const other = (await atRest(inner, { key: OTHER }).open(path, { logger: null })).blobs;
    await assert.rejects(async () => whole(await other.read(digest)), FAILED);
    await assert.rejects(other.get(digest), FAILED);
    // The failure names the place, never the key.
    await assert.rejects(other.get(digest), (error) => {
      assert.strictEqual(error.path, `${path.length}:${path}/blobs/${digest}`);
      return true;
    });
  });

  it('should seal a stream as it is written — a segment once the next byte shows it is not the last — and leave nothing of a session that did not commit', async () => {
    const { plain } = await opened();
    // What reaches the keyspace under it, chunk by chunk.
    const lengths = [];
    const sessions = { committed: 0, aborted: 0 };
    const watched = {
      ...plain,
      write: async (options) => {
        const session = await plain.write(options);
        lengths.push(['session', options.length]);
        return {
          write: (chunk) => {
            lengths.push(chunk.length);
            return session.write(chunk);
          },
          commit: (digest) => {
            sessions.committed++;
            return session.commit(digest);
          },
          abort: () => {
            sessions.aborted++;
            return session.abort();
          },
        };
      },
    };
    const over = await atRest(
      { name: 'watched', open: async () => watched, remove: async () => {} },
      { key: KEY },
    ).open('/w');
    const bytes = pattern(2 * SEGMENT, 4);
    const session = await over.write({ digest: sha(bytes), length: bytes.length });
    assert.deepStrictEqual(lengths, [['session', sealedLength(bytes.length)]], 'the length said is the sealed one');
    await session.write(bytes.subarray(0, SEGMENT));
    assert.strictEqual(lengths.length, 1, 'a full segment is held: it may be the last');
    await session.write(bytes.subarray(SEGMENT, SEGMENT + 1));
    assert.deepStrictEqual(lengths.slice(1), [SEGMENT + TAG], 'a byte after it: sealed as one that is not');
    await session.write(bytes.subarray(SEGMENT + 1));
    await session.commit(sha(bytes));
    assert.deepStrictEqual(lengths.slice(1), [SEGMENT + TAG, SEGMENT + TAG, SEALED_KEY]);
    assert.ok((await whole(await over.read(sha(bytes)))).equals(Buffer.from(bytes)));
    // An abort is the session's under it; so is a commit whose last step fails.
    const dropped = await over.write();
    await dropped.write(pattern(SEGMENT + 5));
    await dropped.abort();
    await dropped.abort();
    assert.deepStrictEqual(sessions, { committed: 1, aborted: 1 });
    await assert.rejects(dropped.write(new Uint8Array(1)), INVALID_ARGUMENT);
    // A commit whose last step fails — the key not laid — lets go of the session under it, and is the failure.
    const refusal = new Error('the medium is full');
    const failing = {
      ...watched,
      write: async (options) => {
        const made = await watched.write(options);
        return {
          ...made,
          write: async (chunk) => (chunk.length === SEALED_KEY ? Promise.reject(refusal) : made.write(chunk)),
        };
      },
    };
    const torn = await (
      await atRest({ name: 'failing', open: async () => failing, remove: async () => {} }, { key: KEY }).open('/f')
    ).write();
    await torn.write(pattern(10));
    await assert.rejects(torn.commit(sha(pattern(10))), (error) => error === refusal);
    assert.deepStrictEqual(sessions, { committed: 1, aborted: 2 });
    assert.strictEqual(await plain.has(sha(pattern(10))), false);
    // And one whose commit the keyspace under it refuses is aborted there too: it had been marked over first, the
    // abort that followed did nothing, and the parts it had laid stayed until a collect.
    const refusing = {
      ...watched,
      write: async (options) => ({ ...(await watched.write(options)), commit: async () => Promise.reject(refusal) }),
    };
    const failed = await (
      await atRest({ name: 'refusing', open: async () => refusing, remove: async () => {} }, { key: KEY }).open('/r')
    ).write();
    await failed.write(pattern(10));
    await assert.rejects(failed.commit(sha(pattern(10))), (error) => error === refusal);
    assert.deepStrictEqual(sessions, { committed: 1, aborted: 3 });
    await failed.abort();
    assert.strictEqual(sessions.aborted, 3, 'once');
    // A stream longer than it was said to be is sealed all the same: the length is a hint for the buffer, no promise.
    const hinted = pattern(SEGMENT + 300, 8);
    const grows = await over.write({ length: 10 });
    await grows.write(hinted.subarray(0, 5));
    await grows.write(hinted.subarray(5, 200));
    await grows.write(hinted.subarray(200));
    await grows.commit(sha(hinted));
    assert.ok((await whole(await over.read(sha(hinted)))).equals(Buffer.from(hinted)));
    // A blob in hand past what a whole blob may be is refused before it is sealed, by the plain cap.
    await assert.rejects(over.put('e'.repeat(64), new Uint8Array(MAX_BLOB_BYTES + 1)), {
      name: 'DataError',
      code: 'ALX_ERR_BLOB_TOO_LARGE',
      details: { length: MAX_BLOB_BYTES + 1, max: MAX_BLOB_BYTES },
    });
    // More than the sealed keyspace takes: refused by its own count, a byte past its cap.
    const small = { ...watched, maxBytes: sealedLength(SEGMENT + 10) };
    const capped = await atRest({ name: 'small', open: async () => small, remove: async () => {} }, { key: KEY }).open(
      '/c',
    );
    assert.strictEqual(capped.maxBytes, SEGMENT + 10);
    const long = await capped.write();
    await long.write(pattern(SEGMENT + 10));
    await assert.rejects(long.write(new Uint8Array(1)), {
      name: 'DataError',
      code: 'ALX_ERR_BLOB_TOO_LARGE',
      details: { length: SEGMENT + 11, max: SEGMENT + 10 },
    });
    await long.abort();
  });

  it('should carry a large attachment through a database sealed at rest as a stream: put, read by a range, the key rotated by a copy that holds no blob whole', async (t) => {
    const inner = syncom.memoryEngine();
    const open = (engine, path) =>
      syncom.createDatabase({ engine, path, logger: false, defer: 0, plugins: [attachments()] });
    const db = await open(atRest(inner, { key: KEY }), 'vault');
    t.after(() => db.close().catch(() => {}));
    const id = await db.insert({ title: 'sealed, and large' });
    const film = pattern(3 * SEGMENT + 321, 6);
    const chunks = (async function* chunksOfFilm() {
      for (let at = 0; at < film.length; at += 250_000) yield film.subarray(at, at + 250_000);
    })();
    const entry = await db.attachments.put(id, 'film.bin', chunks);
    assert.strictEqual(entry.digest, sha(film));
    const raw = (await inner.open('vault')).blobs;
    assert.strictEqual(await raw.size(entry.digest), sealedLength(film.length));
    const part = await db.attachments.stream(id, 'film.bin', { start: SEGMENT - 2, end: SEGMENT + 2 });
    assert.deepStrictEqual(await readOf({ chunks: part.bytes }), [...film.subarray(SEGMENT - 2, SEGMENT + 2)]);
    assert.ok(Buffer.from((await db.attachments.get(id, 'film.bin')).bytes).equals(Buffer.from(film)));
    await db.close();
    // The key rotated: a copy from the engine under the old key into one under the new — a blob read out of its
    // segments and sealed into new ones as it goes, never asked for whole on either side.
    const target = syncom.memoryEngine();
    const calls = { get: 0, put: 0 };
    const counting = (engine) => ({
      name: engine.name,
      capabilities: engine.capabilities,
      remove: (path) => engine.remove(path),
      open: async (path, options) => {
        const opened2 = await engine.open(path, options);
        const blobs = {
          ...opened2.blobs,
          get: (digest) => {
            calls.get++;
            return opened2.blobs.get(digest);
          },
          put: (digest, bytes) => {
            calls.put++;
            return opened2.blobs.put(digest, bytes);
          },
        };
        return { ...opened2, blobs };
      },
    });
    const copied = await copyEngine(atRest(counting(inner), { key: KEY }), atRest(counting(target), { key: OTHER }), {
      path: 'vault',
    });
    assert.strictEqual(copied.blobs, 1);
    assert.deepStrictEqual(calls, { get: 0, put: 0 });
    const again = await open(atRest(target, { key: OTHER }), 'vault');
    t.after(() => again.close().catch(() => {}));
    const reading = await again.attachments.stream(id, 'film.bin');
    assert.strictEqual(sha(await whole({ chunks: reading.bytes })), sha(film));
    await assert.rejects(
      async () =>
        whole(await (await atRest(target, { key: KEY }).open('vault', { logger: null })).blobs.read(sha(film))),
      FAILED,
    );
    assert.strictEqual(typeof rotateAtRest, 'function');
  });

  it('should seal a stream into a bucket: a multipart upload of ciphertext under the plain digest, read back by a range with the key and the segments alone', async () => {
    const fake = createFakeS3();
    const store = s3Blobs({ client: fake.client, sdk: fake.sdk, bucket: 'bucket', partSize: 5 * 1024 * 1024 });
    const path = vroot();
    const { blobs } = await blobsEngine(syncom.memoryEngine(), atRest(store, { key: KEY })).open(path);
    const bytes = pattern(6 * SEGMENT + 12, 7);
    const digest = await written(blobs, bytes);
    const object = fake.objects().get(keyspaceOf('', path) + digest);
    assert.strictEqual(object.bytes.length, sealedLength(bytes.length));
    assert.ok(!Buffer.from(object.bytes).includes(Buffer.from(bytes.subarray(0, 64))));
    assert.ok(fake.sent.some(({ command }) => command === 'CompleteMultipartUploadCommand'));
    fake.sent.length = 0;
    const reading = await blobs.read(digest, { start: 2 * SEGMENT + 5, end: 2 * SEGMENT + 9 });
    assert.strictEqual(reading.size, bytes.length);
    assert.deepStrictEqual(await readOf(reading), [...bytes.subarray(2 * SEGMENT + 5, 2 * SEGMENT + 9)]);
    const stored = sealedLength(bytes.length);
    assert.deepStrictEqual(
      fake.sent.map(({ command, input }) => [command, input.Range]),
      [
        ['HeadObjectCommand', undefined],
        ['GetObjectCommand', `bytes=${stored - SEALED_KEY}-${stored - 1}`],
        ['GetObjectCommand', `bytes=${2 * (SEGMENT + TAG)}-${3 * (SEGMENT + TAG) - 1}`],
      ],
      'the size, the key, one segment',
    );
  });
});
