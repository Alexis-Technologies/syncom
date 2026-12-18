'use strict';

// Attachments as streams (src/attachments/attachments.js, src/attachments/streams.js): a put of bytes that come in
// pieces — a Blob, a ReadableStream, a Node.js Readable, an iterable — written into a session of the store and held
// whole nowhere, compressed on the way where the plugin was told to; a read as a stream, whole or by a range, held
// to what the register says; a signal that stops either; and what a put that did not finish leaves.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const zlib = require('node:zlib');
const syncom = require('../src/all/all.js');
const { attachments, FIELD } = require('../src/attachments/attachments.js');
const { blobsEngine, memoryBlobs } = require('../src/blobs/blobs.js');
const { MAX_BLOB_BYTES } = require('../src/blobs/door.js');
const { keep } = require('../src/blobs/pipe.js');
const { chunksOf } = require('../src/attachments/streams.js');
const { DB } = require('../src/symbols.js');
const { DISABLED } = require('../src/telemetry/writer.js');
const { MemoryLink } = require('./utils/memory-link.js');
const { waitUntil } = require('./utils/mesh.js');
const { pattern } = require('./suites/blobs.js');
const { INVALID_ARGUMENT } = require('./utils/errors.js');

const MIB = 1024 * 1024;
let n = 0;
const open = async (t, options = {}) => {
  const db = await syncom.createDatabase({
    engine: syncom.memoryEngine(),
    path: `attachments-stream-${++n}`,
    logger: false,
    defer: 0,
    plugins: [attachments()],
    ...options,
  });
  t.after(() => db.close().catch(() => {}));
  return db;
};
const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
// `bytes` as an async stream of chunks of `size` bytes, telling how far it was read and whether it was let go of.
const streamOf = (bytes, size = 100_000, { fail = null, failAt = Infinity } = {}) => {
  const seen = { read: 0, released: false };
  const chunks = (async function* chunks() {
    try {
      for (let at = 0; at < bytes.length; at += size) {
        if (at >= failAt) throw fail;
        seen.read = Math.min(at + size, bytes.length);
        yield bytes.subarray(at, at + size);
      }
    } finally {
      seen.released = true;
    }
  })();
  return { chunks, seen };
};
const whole = async (reading) => {
  const parts = [];
  for await (const chunk of reading.bytes) parts.push(Buffer.from(chunk));
  return Buffer.concat(parts);
};
// A store that counts its sessions and whole puts, over the one in memory.
const counting = () => {
  const inner = memoryBlobs();
  const seen = { puts: 0, sessions: 0, aborted: 0, gets: 0 };
  const store = {
    name: 'counting',
    remove: (path) => inner.remove(path),
    async open(path) {
      const blobs = await inner.open(path);
      return {
        ...blobs,
        async get(digest) {
          seen.gets++;
          return blobs.get(digest);
        },
        async put(digest, bytes) {
          seen.puts++;
          return blobs.put(digest, bytes);
        },
        async write(options) {
          seen.sessions++;
          const session = await blobs.write(options);
          return {
            ...session,
            async abort() {
              seen.aborted++;
              return session.abort();
            },
          };
        },
      };
    },
  };
  return { store, seen, inner };
};

describe('attachments as streams', () => {
  it('should keep bytes that come in pieces — an async iterable, a Blob, a ReadableStream, a Node.js Readable, an iterable of chunks — in a session of the store, never whole', async (t) => {
    const { store, seen, inner } = counting();
    const db = await open(t, { engine: blobsEngine(syncom.memoryEngine(), store) });
    const id = await db.insert({ title: 'with films' });
    const bytes = pattern(3 * MIB + 17);
    const digest = sha(bytes);
    const sources = {
      generator: () => streamOf(bytes).chunks,
      blob: () => new Blob([bytes]),
      web: () => new Blob([bytes]).stream(),
      readable: () => Readable.from([Buffer.from(bytes.subarray(0, MIB)), Buffer.from(bytes.subarray(MIB))]),
      iterable: () => [bytes.subarray(0, 5), bytes.subarray(5)],
    };
    for (const [name, make] of Object.entries(sources)) {
      const entry = await db.attachments.put(id, `${name}.bin`, make(), { type: 'video/mp4' });
      assert.deepStrictEqual(entry, { digest, type: 'video/mp4', length: bytes.length }, name);
    }
    assert.strictEqual(seen.sessions, 5, 'a session each');
    assert.strictEqual(seen.puts, 0, 'never a whole put');
    assert.strictEqual(inner.size(db[DB].path), 1, 'the same bytes are the same blob');
    assert.ok((await whole(await db.attachments.stream(id, 'web.bin'))).equals(Buffer.from(bytes)));
    assert.ok(Buffer.from((await db.attachments.get(id, 'blob.bin')).bytes).equals(Buffer.from(bytes)));
    assert.strictEqual((await db.attachments.list(id)).length, 5);
    // Bytes in hand are hashed at once and put whole, as they always were.
    await db.attachments.put(id, 'small.txt', 'in hand');
    assert.deepStrictEqual([seen.sessions, seen.puts], [5, 1]);
    // A stream of nothing is an attachment of no bytes.
    const empty = await db.attachments.put(id, 'empty.bin', streamOf(new Uint8Array(0)).chunks);
    assert.deepStrictEqual(empty, { digest: sha(new Uint8Array(0)), type: 'application/octet-stream', length: 0 });
    assert.strictEqual((await whole(await db.attachments.stream(id, 'empty.bin'))).length, 0);
  });

  it('should compress a stream as it is stored and inflate it as it is read, the digest the stored bytes’ and the length the plain ones’', async (t) => {
    const db = await open(t, { plugins: [attachments({ compression: 'gzip' })] });
    const id = await db.insert({ title: 'a report' });
    const text = Buffer.from('day,tasks\n'.repeat(300_000));
    const entry = await db.attachments.put(id, 'report.csv', streamOf(text).chunks, { type: 'text/csv' });
    assert.deepStrictEqual(
      { type: entry.type, length: entry.length, encoding: entry.encoding },
      { type: 'text/csv', length: 3_000_000, encoding: 'gzip' },
    );
    const stored = await db[DB].blobs.get(entry.digest);
    assert.ok(stored.length < 100_000, `${stored.length} bytes stored of three million`);
    assert.strictEqual(sha(stored), entry.digest);
    assert.ok(zlib.gunzipSync(stored).equals(text));
    assert.ok((await whole(await db.attachments.stream(id, 'report.csv'))).equals(text));
    assert.ok(Buffer.from((await db.attachments.get(id, 'report.csv')).bytes).equals(text));
    // A range is of the attachment's own bytes, whatever the store holds of them.
    const part = await db.attachments.stream(id, 'report.csv', { start: 1_999_995, end: 2_000_012 });
    assert.deepStrictEqual([part.length, part.encoding], [3_000_000, 'gzip']);
    assert.strictEqual((await whole(part)).toString(), text.subarray(1_999_995, 2_000_012).toString());
    // A source that fails under the compression: its own error, the source let go of, nothing kept or named.
    const broken = Object.assign(new Error('the upload was cut'), { code: 'ECONNRESET' });
    const cut = streamOf(text, 100_000, { fail: broken, failAt: 500_000 });
    await assert.rejects(db.attachments.put(id, 'cut.csv', cut.chunks), (error) => error === broken);
    assert.strictEqual(cut.seen.released, true);
    assert.deepStrictEqual(
      (await db.attachments.list(id)).map((attachment) => attachment.name),
      ['report.csv'],
    );
    assert.strictEqual((await db[DB].blobs.list()).length, 1);
  });

  it('should let go of the store’s read where a reader of a compressed attachment stops before its end, and where a plain blob is not the size its register says', async (t) => {
    // The memory engine, its blobs' read slowed to a part every few milliseconds — a store that is not memory — and
    // telling how far it was read and whether it was let go of.
    const reads = [];
    const inner = syncom.memoryEngine();
    const watched = {
      name: inner.name,
      capabilities: inner.capabilities,
      remove: (path) => inner.remove(path),
      open: async (path, options) => {
        const opened = await inner.open(path, options);
        const read = async (digest, range) => {
          const reading = await opened.blobs.read(digest, range);
          if (reading === null) return null;
          const seen = { chunks: 0, released: false, returned: false };
          reads.push(seen);
          const pieces = (async function* pieces() {
            try {
              for await (const chunk of reading.chunks) {
                await new Promise((resolve) => setTimeout(resolve, 5));
                seen.chunks++;
                yield chunk;
              }
            } finally {
              seen.released = true;
            }
          })();
          // An iterable whose `return` is heard even where nothing was read of it — as a response body's is.
          const chunks = {
            [Symbol.asyncIterator]: () => ({
              next: () => pieces.next(),
              return: (value) => {
                seen.returned = true;
                return pieces.return(value);
              },
            }),
          };
          return { size: reading.size, chunks };
        };
        return { ...opened, blobs: { ...opened.blobs, read } };
      },
    };
    const db = await open(t, { engine: watched, plugins: [attachments({ compression: 'gzip' })] });
    const id = await db.insert({ title: 'bytes that do not compress' });
    // Random bytes: the stored blob is as large as the plain one, several parts of the engine's.
    const noise = crypto.randomBytes(5 * MIB);
    const entry = await db.attachments.put(id, 'noise.bin', streamOf(noise).chunks);
    assert.ok((await db[DB].blobs.size(entry.digest)) > 4 * MIB);
    const head = await whole(await db.attachments.stream(id, 'noise.bin', { start: 10, end: 20 }));
    assert.ok(head.equals(noise.subarray(10, 20)));
    await waitUntil(() => reads[0].released);
    const parts = Math.ceil((await db[DB].blobs.size(entry.digest)) / MIB);
    assert.ok(reads[0].chunks < parts, `${reads[0].chunks} parts read of ${parts} for ten bytes`);
    // A reader that breaks out of a whole read does the same.
    for await (const chunk of (await db.attachments.stream(id, 'noise.bin')).bytes) {
      assert.ok(chunk.length > 0);
      break;
    }
    await waitUntil(() => reads[1].released);
    assert.ok(reads[1].chunks < parts, `${reads[1].chunks} parts read of ${parts} by a reader that left`);
    // A plain register over the same bytes that says another size: refused before a byte is read, and the reading
    // the store had opened for it is let go of.
    await db.update(id, { [`${FIELD}/plain.bin`]: { digest: entry.digest, type: 'x', length: 7 } });
    await assert.rejects(db.attachments.stream(id, 'plain.bin'), { code: 'ALX_ERR_BLOB_MISMATCH', reason: 'length' });
    assert.deepStrictEqual(reads[2], { chunks: 0, released: false, returned: true });
  });

  it('should tell a put’s progress once a mebibyte at most and at its end, the size where the source knows it', async (t) => {
    const db = await open(t);
    const id = await db.insert({ title: 'progress' });
    const bytes = pattern(3 * MIB + 17);
    const told = [];
    await db.attachments.put(id, 'a.bin', streamOf(bytes, 65_536).chunks, { onProgress: (event) => told.push(event) });
    assert.deepStrictEqual(told, [
      { bytes: 16 * 65_536, size: null },
      { bytes: 32 * 65_536, size: null },
      { bytes: 48 * 65_536, size: null },
      { bytes: bytes.length, size: null },
    ]);
    const sized = [];
    await db.attachments.put(id, 'b.bin', new Blob([bytes]), { onProgress: (event) => sized.push(event) });
    // (A Blob hands out chunks of the platform's size: a word per chunk at most, never more than one a mebibyte.)
    assert.ok(sized.length >= 1 && sized.length <= 4, `${sized.length} words for three mebibytes`);
    assert.ok(sized.every((event) => event.size === bytes.length));
    assert.deepStrictEqual(sized.at(-1), { bytes: bytes.length, size: bytes.length });
    const once = [];
    await db.attachments.put(id, 'c.txt', 'in hand', { onProgress: (event) => once.push(event) });
    assert.deepStrictEqual(once, [{ bytes: 7, size: 7 }]);
  });

  it('should contain an onProgress that throws — the put lands, the listener’s failure is said — and count a put that failed or was stopped as what ended it', async (t) => {
    const warned = [];
    const logger = { warn: (event) => warned.push(event), error: () => {}, info: () => {}, debug: () => {} };
    const counted = [];
    const telemetry = {
      ...DISABLED,
      enabled: true,
      recordBlob: (direction, result) => void counted.push(`${direction}/${result}`),
    };
    const db = await open(t, { logger, telemetry });
    const id = await db.insert({ title: 'listened to' });
    const bytes = pattern(2 * MIB + 5, 3);
    // A listener that throws at every word, one whose promise rejects, over a stream and over bytes in hand: the
    // bytes were in the store by then, and a put that failed there left them with no register to name them.
    const boom = new Error('the progress bar is gone');
    const hostile = [
      () => {
        throw boom;
      },
      () => Promise.reject(boom),
    ];
    for (const [index, onProgress] of hostile.entries()) {
      const piped = await db.attachments.put(id, `piped-${index}.bin`, streamOf(bytes, 65_536).chunks, { onProgress });
      assert.strictEqual(piped.length, bytes.length);
      const held = await db.attachments.put(id, `held-${index}.txt`, 'in hand', { onProgress });
      assert.strictEqual(held.length, 7);
    }
    await new Promise((resolve) => void setImmediate(resolve));
    assert.strictEqual((await db.attachments.list(id)).length, 4, 'every put landed');
    // Three words of a stream a little past two mebibytes and one of bytes in hand, for each of the two listeners.
    assert.deepStrictEqual(
      warned.map((event) => [event.event, event.name, event.err]),
      Array.from({ length: 8 }, () => ['listener.error', 'onProgress', boom]),
    );
    await assert.rejects(db.attachments.put(id, 'a.bin', bytes, { onProgress: 'loud' }), INVALID_ARGUMENT);
    assert.deepStrictEqual(counted, ['put/ok', 'put/ok', 'put/ok', 'put/ok'], 'an argument refused is no put');
    // A put that did not land is counted as what ended it: the caller's signal, or anything else.
    counted.length = 0;
    const controller = new AbortController();
    const stopping = db.attachments.put(id, 'stopped.bin', streamOf(pattern(3 * MIB), 65_536).chunks, {
      signal: controller.signal,
      onProgress: () => controller.abort(new Error('closed')),
    });
    await assert.rejects(stopping, { message: 'closed' });
    const broken = Object.assign(new Error('the upload was cut'), { code: 'ECONNRESET' });
    const cut = streamOf(bytes, 100_000, { fail: broken, failAt: 300_000 }).chunks;
    await assert.rejects(db.attachments.put(id, 'cut.bin', cut), { code: 'ECONNRESET' });
    assert.deepStrictEqual(counted, ['put/aborted', 'put/failed']);
  });

  it('should keep nothing of a put that did not finish — a signal, a source that failed, a chunk that is none, more than the store takes — name nothing on the record, and read no byte of a source it refuses at the door', async (t) => {
    const { store, seen, inner } = counting();
    const capped = { ...store, open: async (path) => ({ ...(await store.open(path)), maxBytes: MIB }) };
    const db = await open(t, { engine: blobsEngine(syncom.memoryEngine(), capped) });
    const id = await db.insert({ title: 'unfinished' });
    const bytes = pattern(600_000);
    // The signal: stopped at the chunk after it aborted — here halfway, by the progress it is told — and the
    // source let go of.
    const controller = new AbortController();
    const reason = new Error('the user closed the tab');
    const stopped = streamOf(pattern(3 * MIB), 65_536);
    await assert.rejects(
      db.attachments.put(id, 'stopped.bin', stopped.chunks, {
        signal: controller.signal,
        onProgress: () => controller.abort(reason),
      }),
      (error) => error === reason,
    );
    assert.strictEqual(stopped.seen.released, true);
    assert.ok(stopped.seen.read <= MIB + 65_536, `${stopped.seen.read} bytes read of three mebibytes`);
    // Aborted before it began, a name that is none, a sealed record: refused before a byte of the source is read —
    // the source is the caller's still.
    const again = streamOf(bytes);
    await assert.rejects(
      db.attachments.put(id, 'stopped.bin', again.chunks, { signal: controller.signal }),
      (error) => error === reason,
    );
    await assert.rejects(db.attachments.put(id, '../etc', again.chunks), INVALID_ARGUMENT);
    await assert.rejects(db.attachments.put(id, 'typed.bin', again.chunks, { type: '' }), INVALID_ARGUMENT);
    await assert.rejects(db.attachments.put('absent', 'a.bin', again.chunks), {
      code: 'ALX_ERR_NOT_FOUND',
      sid: 'absent',
    });
    await assert.rejects(db.attachments.put('no id!', 'a.bin', again.chunks), { code: 'ALX_ERR_INVALID_SID' });
    assert.deepStrictEqual(again.seen, { read: 0, released: false });
    assert.strictEqual(seen.sessions, 1, 'no session of the store for any of the five');
    // Bytes in hand for a record that is not there are not stored either.
    await assert.rejects(db.attachments.put('absent', 'a.bin', pattern(10)), { code: 'ALX_ERR_NOT_FOUND' });
    assert.strictEqual(seen.puts, 0);
    // A source that fails on its way: its own error, as it came.
    const broken = Object.assign(new Error('the upload was cut'), { code: 'ECONNRESET' });
    await assert.rejects(
      db.attachments.put(id, 'cut.bin', streamOf(bytes, 100_000, { fail: broken, failAt: 300_000 }).chunks),
      {
        code: 'ECONNRESET',
      },
    );
    // A chunk that is no bytes.
    await assert.rejects(db.attachments.put(id, 'text.bin', ['not', 'bytes']), INVALID_ARGUMENT);
    await assert.rejects(db.attachments.put(id, 'numbers.bin', [1, 2, 3]), INVALID_ARGUMENT);
    // More than the store takes for one blob.
    const over = streamOf(pattern(MIB + 1));
    await assert.rejects(db.attachments.put(id, 'large.bin', over.chunks), (error) => {
      assert.deepStrictEqual([error.name, error.code, error.details.max], ['DataError', 'ALX_ERR_BLOB_TOO_LARGE', MIB]);
      assert.ok(error.details.length > MIB, 'the bytes that had come when the cap was crossed');
      return true;
    });
    assert.strictEqual(over.seen.released, true);
    assert.strictEqual(inner.size(db[DB].path), 0, 'no blob of any of them');
    assert.strictEqual(seen.aborted, seen.sessions, 'every session that began was aborted');
    assert.ok(seen.sessions >= 5, `${seen.sessions} sessions`);
    assert.deepStrictEqual(await db.attachments.list(id), []);
    assert.strictEqual((await db.get(id))._attachments, undefined);
    assert.strictEqual(db.attachments.stats().pending, 0);
  });

  it('should end a put at its signal though its source stands still — an abort, a timeout — with the session gone and the source let go of', async (t) => {
    const { store, seen } = counting();
    const db = await open(t, { engine: blobsEngine(syncom.memoryEngine(), store) });
    const id = await db.insert({ title: 'a film' });
    // An upload's body that sends a megabyte and then stands still: no chunk, no end, no error.
    const stalling = () => {
      const state = { isCancelled: false };
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(pattern(MIB, 1));
        },
        pull: () => new Promise(() => {}),
        cancel() {
          state.isCancelled = true;
        },
      });
      return { body, state };
    };
    // An abort: heard at once, not at the next chunk — which never comes.
    const first = stalling();
    const controller = new AbortController();
    const reason = new DOMException('the user gave up', 'AbortError');
    const putting = db.attachments.put(id, 'film.bin', first.body, { signal: controller.signal });
    await waitUntil(() => seen.sessions === 1);
    const started = Date.now();
    controller.abort(reason);
    await assert.rejects(putting, (error) => error === reason);
    assert.ok(Date.now() - started < 1000, 'at the abort');
    await waitUntil(() => first.state.isCancelled);
    assert.deepStrictEqual([seen.sessions, seen.aborted], [1, 1], 'the session is gone');
    assert.deepStrictEqual(await db[DB].blobs.list(), []);
    assert.deepStrictEqual([db.attachments.stats().pending, (await db.get(id))[FIELD]], [0, undefined]);
    // A timeout is a signal like any other; and a source that cannot be told to stop (a generator that waits) is
    // left where it stands — the put ends all the same.
    const never = (async function* never() {
      yield pattern(1000, 2);
      await new Promise(() => {});
    })();
    await assert.rejects(db.attachments.put(id, 'film.bin', never, { signal: AbortSignal.timeout(40) }), {
      name: 'TimeoutError',
    });
    assert.deepStrictEqual([seen.sessions, seen.aborted], [2, 2]);
    // A compressed put the same: the signal is heard through the transform.
    const zipped = await open(t, {
      engine: blobsEngine(syncom.memoryEngine(), store),
      plugins: [attachments({ compression: 'gzip' })],
    });
    const zid = await zipped.insert({ title: 'compressed' });
    const second = stalling();
    await assert.rejects(zipped.attachments.put(zid, 'a.bin', second.body, { signal: AbortSignal.timeout(40) }), {
      name: 'TimeoutError',
    });
    await waitUntil(() => second.state.isCancelled);
    assert.deepStrictEqual([seen.sessions, seen.aborted], [3, 3]);
    // The pipe itself, as a host or a fetch uses it: a stream that stands still is `stalled` with the signal's
    // reason, the session aborted — and nothing waits for a source that never answers.
    const blobs = await store.open('/keep-signal');
    const third = stalling();
    const stop = new AbortController();
    setTimeout(() => stop.abort(new Error('the node is closing')), 30);
    const kept = await keep(blobs, chunksOf(third.body), { signal: stop.signal });
    assert.deepStrictEqual([kept.outcome, kept.error.message, kept.size], ['stalled', 'the node is closing', MIB]);
    await waitUntil(() => third.state.isCancelled);
    assert.strictEqual(seen.aborted, 4);
    // A signal aborted already ends it before a chunk is asked for; one that never aborts changes nothing.
    const fourth = stalling();
    const early = await keep(blobs, chunksOf(fourth.body), { signal: AbortSignal.abort(new Error('closed')) });
    assert.deepStrictEqual([early.outcome, early.size], ['stalled', 0]);
    const bytes = pattern(70_000, 5);
    const quiet = await keep(blobs, [bytes], { signal: new AbortController().signal });
    assert.deepStrictEqual([quiet.outcome, quiet.digest], ['kept', sha(bytes)]);
  });

  it('should read an attachment as a stream — whole, by a range, larger than a whole read holds — and hold it to what the register says', async (t) => {
    const db = await open(t);
    const id = await db.insert({ title: 'read as a stream' });
    const bytes = pattern(3 * MIB + 17);
    const entry = await db.attachments.put(id, 'film.bin', streamOf(bytes).chunks, { type: 'video/mp4' });
    const reading = await db.attachments.stream(id, 'film.bin');
    assert.deepStrictEqual(
      { type: reading.type, length: reading.length, digest: reading.digest, encoding: reading.encoding },
      { type: 'video/mp4', length: bytes.length, digest: entry.digest, encoding: undefined },
    );
    assert.strictEqual(typeof reading.bytes[Symbol.asyncIterator], 'function');
    assert.ok((await whole(reading)).equals(Buffer.from(bytes)));
    for (const [start, end] of [
      [0, 10],
      [MIB - 3, MIB + 3],
      [3 * MIB, undefined],
      [undefined, 5],
      [bytes.length, undefined],
    ]) {
      const part = await db.attachments.stream(id, 'film.bin', { start, end });
      assert.strictEqual(part.length, bytes.length, 'the length is the whole attachment’s');
      assert.ok(
        (await whole(part)).equals(Buffer.from(bytes.subarray(start ?? 0, end ?? bytes.length))),
        `${start}-${end}`,
      );
    }
    await assert.rejects(db.attachments.stream(id, 'film.bin', { start: 5, end: 4 }), INVALID_ARGUMENT);
    assert.strictEqual(await db.attachments.stream(id, 'no-such.bin'), null);
    // Other bytes of another size under the digest: said before a byte is handed out.
    await db[DB].blobs.remove(entry.digest);
    await db[DB].blobs.put(entry.digest, new Uint8Array(10));
    await assert.rejects(db.attachments.stream(id, 'film.bin'), { code: 'ALX_ERR_BLOB_MISMATCH', reason: 'length' });
    // Gone, and nobody to ask.
    await db[DB].blobs.remove(entry.digest);
    await assert.rejects(db.attachments.stream(id, 'film.bin'), {
      code: 'ALX_ERR_BLOB_NOT_FOUND',
      attachment: 'film.bin',
    });
    await assert.rejects(db.attachments.stream(id, 'film.bin', { fetch: false }), { code: 'ALX_ERR_BLOB_NOT_FOUND' });
    // Past what a whole read holds: stored in pieces, read in pieces, and refused whole by its length alone.
    const megabyte = pattern(MIB, 3);
    const large = (async function* chunks() {
      for (let i = 0; i < 65; i++) yield megabyte;
    })();
    const big = await db.attachments.put(id, 'big.bin', large);
    assert.strictEqual(big.length, 65 * MIB);
    assert.ok(big.length > MAX_BLOB_BYTES);
    const tail = await whole(await db.attachments.stream(id, 'big.bin', { start: 65 * MIB - 4 }));
    assert.ok(tail.equals(Buffer.from(megabyte.subarray(MIB - 4))));
    await assert.rejects(db.attachments.get(id, 'big.bin'), {
      name: 'DataError',
      code: 'ALX_ERR_BLOB_TOO_LARGE',
      details: { length: 65 * MIB, max: MAX_BLOB_BYTES },
    });
  });

  it('should stop a compressed stream the moment it inflates past the register’s length, and say where one ends short of it', async (t) => {
    const db = await open(t, { plugins: [attachments({ compression: 'gzip' })] });
    const id = await db.insert({ title: 'a register that lies' });
    const zeros = Buffer.alloc(8 * MIB);
    const entry = await db.attachments.put(id, 'zeros.bin', zeros);
    // The same stored bytes under a register that says a hundred: a few KiB of gzip may name megabytes.
    await db.update(id, { [`${FIELD}/short.bin`]: { ...entry, length: 100 } });
    let handed = 0;
    await assert.rejects(
      async () => {
        for await (const chunk of (await db.attachments.stream(id, 'short.bin')).bytes) handed += chunk.length;
      },
      { code: 'ALX_ERR_BLOB_MISMATCH', reason: 'inflated' },
    );
    assert.ok(handed <= 100, `${handed} bytes handed out of a register of a hundred`);
    await db.update(id, { [`${FIELD}/long.bin`]: { ...entry, length: 9 * MIB } });
    await assert.rejects(whole(await db.attachments.stream(id, 'long.bin')), {
      code: 'ALX_ERR_BLOB_MISMATCH',
      reason: 'length',
    });
    // A range that ends before the blob does is not held to its end.
    const part = await whole(await db.attachments.stream(id, 'long.bin', { start: 10, end: 20 }));
    assert.strictEqual(part.length, 10);
  });

  it('should fetch what this node lacks into its store in pieces before it streams it, and end a read or a wait at the signal', async (t) => {
    const bytes = pattern(2 * MIB + 5);
    const host = await open(t);
    const id = await host.insert({ title: 'held by the host' });
    const entry = await host.attachments.put(id, 'film.bin', streamOf(bytes).chunks);
    const { store, seen } = counting();
    let link = null;
    const dialer = await open(t, {
      engine: blobsEngine(syncom.memoryEngine(), store),
      sync: {
        connect: () => {
          link = new MemoryLink(host.sync.unit({ access: 'public' }), { streams: true });
          return link;
        },
        autoStart: false,
      },
    });
    await dialer.sync.addNode({ url: 'mem://host' });
    await dialer.sync.start();
    await dialer.sync.awaitInitialReplication();
    await waitUntil(() => dialer.hasRecord(id));
    assert.strictEqual(await dialer.attachments.has(id, 'film.bin'), false);
    await assert.rejects(dialer.attachments.stream(id, 'film.bin', { fetch: false }), {
      code: 'ALX_ERR_BLOB_NOT_FOUND',
    });
    const part = await dialer.attachments.stream(id, 'film.bin', { start: MIB, end: MIB + 8 });
    assert.ok((await whole(part)).equals(Buffer.from(bytes.subarray(MIB, MIB + 8))));
    assert.deepStrictEqual(
      [seen.sessions, seen.puts, seen.gets],
      [1, 0, 0],
      'fetched into a session, read as a stream',
    );
    assert.strictEqual(await dialer[DB].blobs.has(entry.digest), true);
    assert.strictEqual(dialer.attachments.stats().fetched, 1);
    // A signal ends a read at the next chunk, and a wait for a fetch at once.
    const controller = new AbortController();
    const reason = new Error('scrolled away');
    const reading = await dialer.attachments.stream(id, 'film.bin', { signal: controller.signal });
    let read = 0;
    await assert.rejects(
      async () => {
        for await (const chunk of reading.bytes) {
          read += chunk.length;
          controller.abort(reason);
        }
      },
      (error) => error === reason,
    );
    assert.ok(read > 0 && read < bytes.length);
    await dialer[DB].blobs.remove(entry.digest);
    await assert.rejects(
      dialer.attachments.get(id, 'film.bin', { signal: controller.signal }),
      (error) => error === reason,
    );
    await assert.rejects(
      dialer.attachments.stream(id, 'film.bin', { signal: controller.signal }),
      (error) => error === reason,
    );
  });

  it('should keep the blob of a stream put while a sweep runs: in flight from the moment its digest is known, stored anew after a removal of those very bytes', async (t) => {
    // The memory engine with two places a test may step in: the read of tags.json (the sweep reads it once every
    // live record is marked) and the store's remove — each hook runs before the store's own call.
    const hooks = { tags: null, remove: null };
    const inner = syncom.memoryEngine();
    const hooked = {
      name: inner.name,
      capabilities: inner.capabilities,
      open: async (path, options) => {
        const opened = await inner.open(path, options);
        const kv = {
          ...opened.kv,
          get: async (ns, key) => {
            if (key === 'tags.json' && hooks.tags !== null) await hooks.tags();
            return opened.kv.get(ns, key);
          },
        };
        const blobs = {
          ...opened.blobs,
          remove: async (digest) => {
            if (hooks.remove !== null) await hooks.remove(digest);
            return opened.blobs.remove(digest);
          },
        };
        return { ...opened, kv, blobs };
      },
      remove: (path) => inner.remove(path),
    };
    const db = await open(t, { engine: hooked });
    const store = db[DB].blobs;
    const id = await db.insert({ title: 'read by the sweep before the put' });
    // 1. Bytes the store held unnamed — so the sweep listed them — named by a stream put that begins and lands once
    //    the sweep has read its record: no mark of the scan names the digest, and the put is in flight no more
    //    when its blob is reached.
    const early = pattern(300_000, 1);
    await store.put(sha(early), early);
    let scanned = null;
    hooks.tags = async () => {
      hooks.tags = null;
      scanned = await db.attachments.put(id, 'a.bin', streamOf(early).chunks);
    };
    assert.strictEqual((await db.attachments.sweep()).removed, 0);
    assert.strictEqual(scanned.digest, sha(early));
    assert.strictEqual(await store.has(scanned.digest), true);
    // 2. Bytes the store held unnamed, named again by a stream put while the sweep removes that very blob: the put
    //    is in flight once its bytes all went, waits for the removal and commits after it — committed first, the
    //    removal would take what the register names.
    const stray = pattern(300_000, 2);
    await store.put(sha(stray), stray);
    let renamed = null;
    hooks.remove = async (digest) => {
      if (digest !== sha(stray)) return;
      hooks.remove = null;
      assert.strictEqual(db.attachments.stats().pending, 0);
      renamed = db.attachments.put(id, 'b.bin', streamOf(stray).chunks);
      await waitUntil(() => db.attachments.stats().pending > 0);
    };
    assert.strictEqual(
      (await db.attachments.sweep()).removed,
      1,
      'the stray went: nothing named it when the sweep looked',
    );
    assert.strictEqual((await renamed).digest, sha(stray));
    assert.strictEqual(await store.has(sha(stray)), true, 'and came back with the put that named it');
    assert.ok((await whole(await db.attachments.stream(id, 'b.bin'))).equals(Buffer.from(stray)));
    assert.deepStrictEqual(await db.attachments.sweep(), { blobs: 2, marked: 2, removed: 0, pending: 0, sessions: 0 });
  });

  it('should take away with a sweep what a write session left that nobody finished, once it is too old to commit', async (t) => {
    const infos = [];
    const logger = { info: (event) => infos.push(event), warn: () => {}, error: () => {}, debug: () => {} };
    const db = await open(t, { logger });
    const id = await db.insert({ title: 'kept' });
    await db.attachments.put(id, 'kept.bin', pattern(1000));
    // What the database holds but its lock's beat (src/lock.js): the clock moved on below beats once more.
    const usage = async () => {
      let beats = 0;
      for (const key of await db[DB].kv.list('')) {
        if (key.endsWith('.beat')) beats += (await db[DB].kv.get('', key)).length;
      }
      return (await db[DB].estimate()).usage - beats;
    };
    const held = await usage();
    // An upload cut off halfway: a part of it lies in the store, named by nothing.
    const session = await db[DB].blobs.write();
    await session.write(pattern(2 * MIB));
    assert.ok((await db[DB].estimate()).usage >= held + 2 * MIB);
    assert.deepStrictEqual(await db.attachments.sweep(), { blobs: 1, marked: 1, removed: 0, pending: 0, sessions: 0 });
    assert.strictEqual(infos.at(-1).sessions, 0, 'not while it may still commit');
    assert.strictEqual((await db.attachments.sweep({ dryRun: true })).removed, 0);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 25 * 3600 * 1000 });
    assert.strictEqual((await db.attachments.sweep({ dryRun: true })).removed, 0);
    assert.ok((await db[DB].estimate()).usage >= held + 2 * MIB, 'a dry run takes nothing');
    // Taken, and said where the caller reads it: the result, not the log alone.
    assert.deepStrictEqual(await db.attachments.sweep(), { blobs: 1, marked: 1, removed: 0, pending: 0, sessions: 1 });
    assert.deepStrictEqual([infos.at(-1).event, infos.at(-1).sessions], ['attachments.sweep', 1]);
    assert.strictEqual(await usage(), held);
    assert.strictEqual((await db.attachments.get(id, 'kept.bin')).bytes.length, 1000);
  });
});
