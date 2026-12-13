'use strict';

// The blobs over the browser halves (package.json#browser): what names a stream there is the hasher in JavaScript
// (src/crypto/hasher.browser.js: SHA-256 of bytes that come in pieces, the event loop let run every 8 ms) and what
// names bytes in hand is Web Crypto (src/crypto/digest.browser.js). The store's contract and the stream members run
// over them, an attachment is put and read as a stream, and its bytes cross between two nodes — the paths the two
// platform splits of this branch lie on, which no twin ran.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { installBrowserGlobals, requireBrowserAll, prime } = require('./utils/browser-env.js');
// Before the suites and everything they load: the shared modules resolve to the browser halves.
prime();
const { runBlobStreamTests, pattern } = require('./suites/blobs.js');
const { runBlobStoreTests } = require('./suites/blob-store.js');
const { memoryBlobs, blobsEngine } = require('../src/blobs/blobs.js');
const { keep } = require('../src/blobs/pipe.js');
const { attachments } = require('../src/attachments/attachments.js');
const hasher = require('../src/crypto/hasher.js');
const browserHasher = require('../src/crypto/hasher.browser.js');
const digest = require('../src/crypto/digest.js');
const browserDigest = require('../src/crypto/digest.browser.js');
const { MemoryLink } = require('./utils/memory-link.js');
const { waitUntil } = require('./utils/mesh.js');
const { DB } = require('../src/symbols.js');

const MIB = 1024 * 1024;
const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
let n = 0;
const vroot = async () => `/blobs-browser-${++n}`;
// Bytes as a stream of chunks of uneven sizes: what a file read in pieces is.
const pieces = async function* pieces(bytes, sizes = [1, 70_000, 3, 64 * 1024, 200_000]) {
  let at = 0;
  for (let i = 0; at < bytes.length; i++) {
    const end = Math.min(bytes.length, at + sizes[i % sizes.length]);
    yield bytes.subarray(at, end);
    at = end;
  }
};

describe('blobs (browser)', () => {
  let env = null;
  let browser = null;
  before(() => {
    env = installBrowserGlobals();
    browser = requireBrowserAll();
  });
  after(() => env.uninstall());

  it('should run over the browser halves: the hasher in JavaScript, the digest by Web Crypto', async () => {
    assert.strictEqual(hasher.createHasher, browserHasher.createHasher);
    assert.strictEqual(digest.hashBytes, browserDigest.hashBytes);
    // The hasher names what node:crypto names, whatever the pieces: none, one byte, a block and its edges, megabytes.
    for (const length of [0, 1, 55, 56, 63, 64, 65, 1000, 3 * MIB + 17]) {
      const bytes = pattern(length, length % 251);
      const hashing = hasher.createHasher();
      for await (const chunk of pieces(bytes)) await hashing.update(chunk);
      assert.strictEqual(await hashing.digest(), sha(bytes), `${length} bytes`);
      assert.strictEqual(await digest.hashBytes(bytes), sha(bytes), `${length} bytes in hand`);
    }
  });

  describe('the store contract over memoryBlobs()', () => {
    runBlobStoreTests({ create: memoryBlobs, root: vroot });
  });

  describe('the stream members of a keyspace of memoryBlobs(), in parts of a mebibyte', () => {
    runBlobStreamTests({ open: async () => memoryBlobs().open(await vroot()), ages: MIB + 1 });
  });

  it('should keep a stream by the digest the browser’s hasher says, and nothing of one that is another’s', async () => {
    const blobs = await memoryBlobs().open(await vroot());
    const bytes = pattern(2 * MIB + 5, 7);
    const kept = await keep(blobs, pieces(bytes), { digest: sha(bytes), length: bytes.length });
    assert.deepStrictEqual([kept.outcome, kept.size], ['kept', bytes.length]);
    const wrong = await keep(blobs, pieces(bytes), { digest: 'f'.repeat(64), length: bytes.length });
    assert.strictEqual(wrong.outcome, 'mismatch');
    assert.deepStrictEqual(await blobs.list(), [sha(bytes)]);
    // No digest said: named by what went by.
    const named = await keep(blobs, pieces(pattern(70_000, 9)), {});
    assert.deepStrictEqual([named.outcome, named.digest], ['kept', sha(pattern(70_000, 9))]);
  });

  it('should put an attachment as a stream and read it back as one, a range of it too, between two nodes as well', async (t) => {
    const open = (path, options = {}) =>
      browser.createDatabase({
        engine: browser.memoryEngine(),
        path,
        logger: false,
        defer: 0,
        plugins: [attachments()],
        ...options,
      });
    const host = await open(`blobs-browser-host-${++n}`);
    t.after(() => host.close().catch(() => {}));
    const film = pattern(3 * MIB + 123, 4);
    const id = await host.insert({ title: 'a film' });
    const told = [];
    const entry = await host.attachments.put(id, 'film.bin', pieces(film), {
      type: 'video/mp4',
      onProgress: (progress) => told.push(progress.bytes),
    });
    assert.deepStrictEqual(entry, { digest: sha(film), type: 'video/mp4', length: film.length });
    assert.strictEqual(told.at(-1), film.length);
    const whole = async (reading) => {
      const parts = [];
      for await (const chunk of reading.bytes) parts.push(Buffer.from(chunk));
      return Buffer.concat(parts);
    };
    assert.strictEqual(sha(await whole(await host.attachments.stream(id, 'film.bin'))), entry.digest);
    const range = await whole(await host.attachments.stream(id, 'film.bin', { start: MIB - 3, end: MIB + 9 }));
    assert.deepStrictEqual([...range], [...film.subarray(MIB - 3, MIB + 9)]);
    // A blob from a Blob: what a page is handed by a file input.
    const photo = pattern(300_000, 2);
    const fromBlob = await host.attachments.put(id, 'photo.png', new Blob([photo]), { type: 'image/png' });
    assert.strictEqual(fromBlob.digest, sha(photo));
    // Another node reads it from the host: the stream written into its store, named by its own hasher.
    const unit = host.sync.unit({ access: 'public' });
    const dialer = await open(`blobs-browser-dialer-${++n}`, {
      sync: { connect: () => new MemoryLink(unit, { streams: true }), autoStart: false },
    });
    t.after(() => dialer.close().catch(() => {}));
    await dialer.sync.addNode({ url: 'mem://host' });
    await dialer.sync.start();
    await dialer.sync.awaitInitialReplication();
    await waitUntil(() => dialer.hasRecord(id));
    assert.strictEqual(sha(await whole(await dialer.attachments.stream(id, 'film.bin'))), entry.digest);
    assert.strictEqual(await dialer[DB].blobs.has(entry.digest), true);
    // And the other way: what the dialer attaches goes up, hashed as the host keeps it.
    const note = pattern(MIB + 1, 5);
    const up = await dialer.attachments.put(id, 'note.bin', pieces(note));
    await dialer.sync.awaitInSync();
    await waitUntil(() => host[DB].blobs.has(up.digest));
    assert.strictEqual(sha((await host.attachments.get(id, 'note.bin', { fetch: false })).bytes), sha(note));
  });

  it('should keep a database’s blobs in a store of their own through the wrapper', async (t) => {
    const store = memoryBlobs();
    const db = await browser.createDatabase({
      engine: blobsEngine(browser.memoryEngine(), store),
      path: `blobs-browser-wrapped-${++n}`,
      logger: false,
      defer: 0,
      plugins: [attachments()],
    });
    t.after(() => db.close().catch(() => {}));
    const id = await db.insert({ title: 'kept apart' });
    const bytes = pattern(MIB + 7, 3);
    const entry = await db.attachments.put(id, 'a.bin', pieces(bytes));
    assert.strictEqual(entry.digest, sha(bytes));
    assert.deepStrictEqual(await (await store.open(db[DB].path)).list(), [entry.digest]);
  });
});
