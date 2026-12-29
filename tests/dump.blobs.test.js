'use strict';

// The bytes of a dump's attachments (src/dump/dump.js): `exportBlobs` hands
// out what the live records of a dump name and nothing else, `importJSON({
// blobs })` takes them — asked for by digest, or as they come — before the
// records that name them, and says which are nowhere; a move into an open
// database brings them along. Over a store that streams (memory) and one
// that keeps a blob whole (files).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { Readable } = require('node:stream');
const syncom = require('../src/all/all.js');
const { memory, memoryEngine } = require('../src/memory/memory.js');
const { atRest } = require('../src/encryption/encryption.js');
const { attachments } = require('../src/attachments/attachments.js');
const { exportBlobs, exportJSON, exportPages, importJSON, migrateStorage } = require('../src/dump/dump.js');
const { DB, SOURCE } = require('../src/symbols.js');
const { INVALID_ARGUMENT } = require('./utils/errors.js');

const schema = { entities: { Post: {}, Tag: {} } };
const MEDIA = {
  memory: () => ({ engine: memoryEngine() }),
  files: () => ({ fsi: memory() }),
};
const openAt = async (t, where = MEDIA.memory(), options = {}) => {
  const warned = [];
  const logger = { debug() {}, info() {}, warn: (line) => warned.push(line), error() {} };
  const db = await syncom.createDatabase({
    ...where,
    path: 'd',
    defer: 0,
    logger,
    schema,
    plugins: [attachments()],
    ...options,
  });
  t.after(() => db.close().catch(() => {}));
  return Object.assign(db, { warned });
};
const carried = (dump) => JSON.parse(JSON.stringify(dump));
const text = (bytes) => Buffer.from(bytes).toString();
const missed = (db) => db.warned.filter((line) => line.event === 'dump.blobs.missing');
// Every blob exported, read whole: digest → bytes, null where this node lacks them.
const saved = async (blobs) => {
  const out = new Map();
  for await (const { digest, size, chunks } of blobs) {
    assert.strictEqual(out.has(digest), false, 'each digest once');
    if (chunks === null) {
      assert.strictEqual(size, null);
      out.set(digest, null);
      continue;
    }
    const parts = [];
    for await (const chunk of chunks) parts.push(chunk);
    const bytes = Buffer.concat(parts);
    assert.strictEqual(bytes.length, size);
    out.set(digest, bytes);
  }
  return out;
};
// A source with two posts and a tag: `a.txt` on both posts (one blob), `b.txt` on one, `t.txt` on the tag.
const filled = async (t, where, options) => {
  const db = await openAt(t, where, options);
  const one = await db.Post.insert({ n: 1 });
  const two = await db.Post.insert({ n: 2 });
  const tag = await db.Tag.insert({ n: 3 });
  const a = await db.attachments.put(one.sid, 'a.txt', 'AAA', { type: 'text/plain' });
  await db.attachments.put(two.sid, 'a.txt', 'AAA', { type: 'text/plain' });
  const b = await db.attachments.put(two.sid, 'b.txt', 'BBBB', { type: 'text/plain' });
  const c = await db.attachments.put(tag.sid, 't.txt', 'CCCCC', { type: 'text/plain' });
  return { db, one, two, tag, a, b, c };
};

describe('dumps: the blobs exported', () => {
  it('should hand out the blobs the records of a dump name, each once, and none of a record left out of it', async (t) => {
    for (const name of Object.keys(MEDIA)) {
      const { db, two, tag, a, b, c } = await filled(t, MEDIA[name]());
      const whole = await saved(exportBlobs(db, await exportJSON(db)));
      assert.deepStrictEqual([...whole.keys()].sort(), [a.digest, b.digest, c.digest].sort(), name);
      assert.strictEqual(text(whole.get(b.digest)), 'BBBB');
      const posts = await exportJSON(db, { collections: ['Post'] });
      assert.deepStrictEqual([...(await saved(exportBlobs(db, posts))).keys()].sort(), [a.digest, b.digest].sort());
      const plain = carried(await exportJSON(db, { collections: ['Post'], meta: false }));
      assert.deepStrictEqual([...(await saved(exportBlobs(db, plain))).keys()].sort(), [a.digest, b.digest].sort());
      // A name taken off, a record deleted: their blobs lie in the store until a sweep, and are nobody's.
      await db.attachments.remove(two.sid, 'b.txt');
      await db.delete(tag.sid);
      assert.deepStrictEqual([...(await saved(exportBlobs(db, await exportJSON(db)))).keys()], [a.digest]);
    }
  });

  it('should leave out what the caller skips, and say with no chunks what this node does not hold', async (t) => {
    const { db, a, b, c } = await filled(t);
    const dump = await exportJSON(db);
    const asked = [];
    const skip = async (digest) => {
      asked.push(digest);
      return digest === a.digest;
    };
    assert.deepStrictEqual(
      [...(await saved(exportBlobs(db, dump, { skip }))).keys()].sort(),
      [b.digest, c.digest].sort(),
    );
    assert.deepStrictEqual(asked.sort(), [a.digest, b.digest, c.digest].sort());
    await db[SOURCE].blobStore().remove(b.digest);
    const held = await saved(exportBlobs(db, dump));
    assert.strictEqual(held.get(b.digest), null);
    assert.strictEqual(text(held.get(c.digest)), 'CCCCC');
  });

  it('should let go of a reading nobody read to its end, and of one left with the loop', async (t) => {
    const { db } = await filled(t);
    const dump = await exportJSON(db);
    // Every reading the store opens, and whether its source was told that no more is read.
    const readings = [];
    const lent = db.attachments[SOURCE];
    const read = async (digest) => {
      const reading = await lent.read(digest);
      const state = { isOver: false };
      readings.push(state);
      const iterator = reading.chunks[Symbol.asyncIterator]();
      const chunks = {
        [Symbol.asyncIterator]: () => ({
          next: () => iterator.next(),
          return: async () => {
            state.isOver = true;
            return iterator.return();
          },
        }),
      };
      return { size: reading.size, chunks };
    };
    Object.defineProperty(db.attachments, SOURCE, { value: { ...lent, read }, configurable: true });
    let count = 0;
    for await (const { chunks } of exportBlobs(db, dump)) {
      assert.notStrictEqual(chunks, null);
      if (++count === 2) break;
    }
    assert.deepStrictEqual(readings, [{ isOver: true }, { isOver: true }]);
  });

  it('should ask for the attachments plugin where a dump names an attachment, and for nothing where none does', async (t) => {
    const { db } = await filled(t);
    const dump = await exportJSON(db);
    const bare = await openAt(t, MEDIA.memory(), { plugins: [] });
    await assert.rejects(saved(exportBlobs(bare, dump)), { code: 'ALX_ERR_PLUGIN_MISSING' });
    assert.strictEqual((await saved(exportBlobs(bare, { records: [] }))).size, 0);
    await assert.rejects(saved(exportBlobs({}, dump)), INVALID_ARGUMENT);
    await assert.rejects(saved(exportBlobs(db, {})), INVALID_ARGUMENT);
    await assert.rejects(saved(exportBlobs(db, dump, { skip: 1 })), INVALID_ARGUMENT);
  });
});

describe('dumps: the blobs imported', () => {
  it('should bring the bytes in by digest or as they come, in either mode, over a store that streams and one that does not', async (t) => {
    for (const name of Object.keys(MEDIA)) {
      for (const mode of ['merge', 'insert']) {
        const { db, one, two, a } = await filled(t, MEDIA[name]());
        const dump = carried(await exportJSON(db));
        const files = await saved(exportBlobs(db, dump));
        const sources = {
          bytes: (digest) => files.get(digest),
          stream: async (digest) => Readable.from([files.get(digest)]),
          blob: (digest) => new Blob([files.get(digest)]),
          web: (digest) => new Blob([files.get(digest)]).stream(),
          exported: exportBlobs(db, dump),
          list: [...files].map(([digest, bytes]) => ({ digest, chunks: [bytes] })),
          lazy: (function* () {
            for (const [digest, bytes] of files) yield { digest, chunks: bytes };
          })(),
        };
        for (const given of Object.keys(sources)) {
          const label = `${name}, ${mode}, ${given}`;
          const target = await openAt(t, MEDIA[name]());
          const result = await importJSON(target, dump, { mode, blobs: sources[given] });
          assert.deepStrictEqual(result, { mode, records: 3, blobs: 3, missing: [] }, label);
          assert.strictEqual(text((await target.attachments.get(two.sid, 'b.txt')).bytes), 'BBBB', label);
          assert.deepStrictEqual(await target.attachments.list(one.sid), [{ name: 'a.txt', ...a }], label);
          assert.deepStrictEqual(missed(target), [], label);
        }
      }
    }
  });

  it('should carry compressed attachments as they are stored', async (t) => {
    const { db, two, b } = await filled(t, MEDIA.memory(), { plugins: [attachments({ compression: 'gzip' })] });
    assert.strictEqual(b.encoding, 'gzip');
    const dump = carried(await exportJSON(db));
    const target = await openAt(t);
    await importJSON(target, dump, { blobs: exportBlobs(db, dump) });
    assert.strictEqual(text((await target.attachments.get(two.sid, 'b.txt')).bytes), 'BBBB');
  });

  it('should hand out the plain bytes of an engine sealed at rest, and seal what it takes', async (t) => {
    const at = () => ({ engine: atRest(memoryEngine(), { key: randomBytes(32) }) });
    const { db, two, b } = await filled(t, at());
    const dump = carried(await exportJSON(db));
    const files = await saved(exportBlobs(db, dump));
    assert.strictEqual(text(files.get(b.digest)), 'BBBB');
    const target = await openAt(t, at());
    assert.strictEqual((await importJSON(target, dump, { blobs: (digest) => files.get(digest) })).blobs, 3);
    assert.strictEqual(text((await target.attachments.get(two.sid, 'b.txt')).bytes), 'BBBB');
  });

  it('should ask for the bytes it lacks alone, and take a dump a page at a time', async (t) => {
    const { db, b } = await filled(t);
    const files = await saved(exportBlobs(db, await exportJSON(db)));
    const target = await openAt(t);
    const holder = await target.Post.insert({});
    await target.attachments.put(holder.sid, 'mine', 'BBBB');
    const asked = [];
    const blobs = (digest) => {
      asked.push(digest);
      return files.get(digest);
    };
    let brought = 0;
    for await (const records of exportPages(db, { limit: 1 })) {
      const result = await importJSON(target, carried({ records }), { blobs });
      brought += result.blobs;
      assert.deepStrictEqual(result.missing, []);
    }
    assert.strictEqual(brought, 2, 'one was here, one is named twice');
    assert.strictEqual(asked.includes(b.digest), false);
    assert.strictEqual(new Set(asked).size, asked.length);
    // Whatever comes unasked is let go of, and the stream is read no further than the last one wanted.
    const taken = [];
    const stray = Readable.from(['x']);
    let isCancelled = false;
    const web = new ReadableStream({ cancel: () => void (isCancelled = true) });
    const offered = async function* offered() {
      yield { digest: 'f'.repeat(64), chunks: stray };
      yield { digest: 'e'.repeat(64), chunks: web };
      yield { digest: 'd'.repeat(64), chunks: [] };
      for (const [digest, bytes] of files) {
        taken.push(digest);
        yield { digest, chunks: [bytes] };
      }
      assert.fail('read past the last blob wanted');
    };
    const again = await openAt(t);
    assert.strictEqual((await importJSON(again, carried(await exportJSON(db)), { blobs: offered() })).blobs, 3);
    assert.strictEqual(taken.length, 3);
    assert.strictEqual(stray.destroyed, true);
    assert.strictEqual(isCancelled, true);
  });

  it('should import the records and say which bytes are nowhere, until they are brought', async (t) => {
    const { db, two, a, b, c } = await filled(t);
    const dump = carried(await exportJSON(db));
    const files = await saved(exportBlobs(db, dump));
    const target = await openAt(t);
    const all = [a.digest, b.digest, c.digest].sort();
    assert.deepStrictEqual(await importJSON(target, dump), { mode: 'merge', records: 3, blobs: 0, missing: all });
    assert.deepStrictEqual(
      missed(target).map((line) => line.blobs),
      [3],
    );
    assert.strictEqual((await target.Post.get(two.sid)).n, 2);
    for (const none of [null, undefined]) {
      const result = await importJSON(target, dump, {
        blobs: (digest) => (digest === a.digest ? files.get(digest) : none),
      });
      assert.deepStrictEqual(result.missing, [b.digest, c.digest].sort());
    }
    const nowhere = [{ digest: b.digest, size: null, chunks: null }];
    assert.deepStrictEqual((await importJSON(target, dump, { blobs: nowhere })).missing, [b.digest, c.digest].sort());
    const log = target.log.length;
    const result = await importJSON(target, dump, { blobs: (digest) => files.get(digest) });
    assert.deepStrictEqual(result, { mode: 'merge', records: 3, blobs: 2, missing: [] });
    assert.strictEqual(target.log.length, log, 'the records were here: the bytes alone came');
    assert.strictEqual(text((await target.attachments.get(two.sid, 'b.txt')).bytes), 'BBBB');
  });

  it('should land no record where bytes are not what their digest names or their source fails, and go on from there', async (t) => {
    const { db } = await filled(t);
    const dump = carried(await exportJSON(db));
    const files = await saved(exportBlobs(db, dump));
    const broken = new Error('the disk is gone');
    const failures = [
      [() => Buffer.from('forged'), { code: 'ALX_ERR_BLOB_MISMATCH', reason: 'digest' }],
      [() => Promise.reject(broken), broken],
      [
        () =>
          (async function* () {
            yield Buffer.from('x');
            throw broken;
          })(),
        broken,
      ],
      [() => 7, INVALID_ARGUMENT],
    ];
    for (const mode of ['merge', 'insert']) {
      for (const [fail, error] of failures) {
        const target = await openAt(t);
        let asked = 0;
        const blobs = (digest) => (asked++ === 1 ? fail() : files.get(digest));
        await assert.rejects(importJSON(target, dump, { mode, blobs }), error);
        assert.deepStrictEqual(await target.list(), []);
        const kept = (await target[SOURCE].blobStore().list()).length;
        assert.ok(kept < 3, 'what came beside it is kept, and nothing of what did not');
        asked = 2;
        const { blobs: brought } = await importJSON(target, dump, { mode, blobs });
        assert.strictEqual(brought, 3 - kept, 'and is not asked for again');
      }
    }
  });

  it('should refuse a blob larger than the store takes', async (t) => {
    const { db } = await filled(t);
    const dump = carried(await exportJSON(db));
    // The files engine keeps a blob whole, 64 MiB at most: the stream is let go of at the chunk that passes it.
    const target = await openAt(t, MEDIA.files());
    const chunk = new Uint8Array(16 * 1024 * 1024);
    let sent = 0;
    const endless = async function* endless() {
      for (; sent < 8; sent++) yield chunk;
    };
    await assert.rejects(importJSON(target, dump, { blobs: () => endless() }), { code: 'ALX_ERR_BLOB_TOO_LARGE' });
    assert.ok(sent <= 5, `${sent} chunks of 16 MiB read`);
    assert.deepStrictEqual(await target.list(), []);
  });

  it('should hold the bytes it brought against a sweep until the records that name them land', async (t) => {
    const { db, one, two } = await filled(t);
    const dump = carried(await exportJSON(db));
    const files = await saved(exportBlobs(db, dump));
    const target = await openAt(t);
    const swept = [];
    const blobs = async (digest) => {
      swept.push((await target.attachments.sweep()).removed);
      return files.get(digest);
    };
    await importJSON(target, dump, { blobs });
    assert.deepStrictEqual(swept, [0, 0, 0]);
    assert.strictEqual(await target.attachments.has(one.sid, 'a.txt'), true);
    assert.strictEqual(await target.attachments.has(two.sid, 'b.txt'), true);
    assert.strictEqual(target.attachments.stats().pending, 0, 'let go of after');
    await assert.rejects(importJSON(await openAt(t), dump, { blobs: () => Promise.reject(new Error('no')) }));
  });

  it('should refuse bytes it has nowhere to check, a source that is none, and a database that takes no writes', async (t) => {
    const { db } = await filled(t);
    const dump = carried(await exportJSON(db));
    const bare = await openAt(t, MEDIA.memory(), { plugins: [] });
    await assert.rejects(importJSON(bare, dump, { blobs: () => null }), { code: 'ALX_ERR_PLUGIN_MISSING' });
    assert.deepStrictEqual(await bare.list(), []);
    assert.strictEqual((await importJSON(bare, dump)).missing.length, 3, 'without the plugin the records come alone');
    const target = await openAt(t);
    for (const blobs of [7, 'dir', {}]) await assert.rejects(importJSON(target, dump, { blobs }), INVALID_ARGUMENT);
    for (const item of [null, {}, { digest: 'x', chunks: [] }]) {
      await assert.rejects(importJSON(target, dump, { blobs: [item] }), INVALID_ARGUMENT);
    }
    assert.deepStrictEqual(await target.list(), []);
    let asked = 0;
    const blobs = () => asked++;
    const engine = memoryEngine();
    const writer = await openAt(t, { engine });
    const follower = await openAt(t, { engine }, { readOnly: true });
    await assert.rejects(importJSON(follower, dump, { blobs }), { code: 'ALX_ERR_READ_ONLY' });
    await writer.close();
    await assert.rejects(importJSON(writer, dump, { blobs }), { code: 'ALX_ERR_CLOSED' });
    assert.strictEqual(asked, 0, 'refused before a byte was asked for');
  });
});

describe('migrateStorage({ mode: "merge" }) and the blobs', () => {
  it('should bring the bytes along, and say which the source did not hold', async (t) => {
    for (const name of Object.keys(MEDIA)) {
      const { db, two, b, c } = await filled(t, MEDIA[name]());
      await db[SOURCE].blobStore().remove(c.digest);
      const target = await openAt(t, MEDIA[name]());
      const result = await migrateStorage({ from: db, to: target, mode: 'merge', batch: 1 });
      assert.deepStrictEqual(result, { mode: 'merge', records: 3, blobs: 2, missing: [c.digest] }, name);
      assert.strictEqual(missed(target).length, 1, 'said once');
      assert.strictEqual(text((await target.attachments.get(two.sid, 'b.txt')).bytes), 'BBBB');
      // Into a database without the plugin: the records, and the word that no bytes came.
      const bare = await openAt(t, MEDIA[name](), { plugins: [] });
      const moved = await migrateStorage({ from: db, to: bare, mode: 'merge' });
      assert.strictEqual(moved.blobs, 0);
      assert.ok(moved.missing.includes(b.digest));
    }
  });
});

describe('what an export of the attachments’ bytes says', () => {
  it('should say how many went out, and warn of the ones this node does not hold: a backup without them is not whole', async (t) => {
    const lines = [];
    const keep = (level) => (line) => void lines.push([level, line]);
    const logger = { debug: keep('debug'), info: keep('info'), warn: keep('warn'), error: keep('error') };
    const { db, b } = await filled(t, MEDIA.memory(), { logger });
    const said = () => {
      const found = [];
      for (const [level, { event, blobs, missing, whole }] of lines) {
        if (event.startsWith('dump.') && event !== 'dump.export') found.push([level, event, blobs, missing, whole]);
      }
      lines.length = 0;
      return found;
    };
    const dump = await exportJSON(db);
    await saved(exportBlobs(db, dump));
    assert.deepStrictEqual(said(), [['info', 'dump.export.blobs', 3, 0, true]]);
    await db[DB].blobs.remove(b.digest);
    await saved(exportBlobs(db, dump));
    assert.deepStrictEqual(said(), [
      ['warn', 'dump.blobs.missing', 1, undefined, undefined],
      ['info', 'dump.export.blobs', 2, 1, true],
    ]);
    for await (const { chunks } of exportBlobs(db, dump)) {
      assert.ok(chunks === null || typeof chunks === 'object');
      break;
    }
    assert.strictEqual(said().at(-1)[4], false, 'left before its end');
    // A dump that names none is no export of any.
    await saved(exportBlobs(db, { records: [] }));
    assert.deepStrictEqual(said(), []);
  });

  it('should say how many blobs an import had brought when it failed', async (t) => {
    const { db, a, b, c } = await filled(t);
    const dump = await exportJSON(db);
    const blobs = await saved(exportBlobs(db, dump));
    const target = await openAt(t);
    const failing = async function* () {
      yield { digest: a.digest, chunks: blobs.get(a.digest) };
      yield { digest: b.digest, chunks: blobs.get(c.digest) };
    };
    await assert.rejects(importJSON(target, dump, { blobs: failing() }), { code: 'ALX_ERR_BLOB_MISMATCH' });
    const [line] = target.warned.filter(({ event }) => event === 'dump.import.failed');
    assert.deepStrictEqual([line.records, line.of, line.blobs, line.err.code], [0, 3, 1, 'ALX_ERR_BLOB_MISMATCH']);
  });
});
