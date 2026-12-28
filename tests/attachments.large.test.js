'use strict';

// A large attachment across a chain of nodes, A — H1 — H2 — B: put as a stream on A, uploaded to the hub A dials,
// uploaded on by that hub to the one it dials, fetched from there by B when it reads it. 256 MiB, and no node holds
// it: every store here keeps no bytes at all — a session counts what it is handed and a read makes the bytes again
// from where they stand in the blob — so what the test holds each hop to is what the path itself keeps in flight.
// A hop reads its source only as fast as its target stores: the bytes read and not yet written stay within a few
// chunks, with a target that stores slowly too, and no store is ever asked for a blob whole.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const syncom = require('../src/all/all.js');
const { attachments } = require('../src/attachments/attachments.js');
const { blobsEngine } = require('../src/blobs/blobs.js');
const { MAX_BLOB_BYTES } = require('../src/blobs/door.js');
const { MemoryLink } = require('./utils/memory-link.js');
const { untilAttached, waitUntil } = require('./utils/mesh.js');
const { BLOCK, film, hollowStore } = require('./utils/hollow-store.js');

const MIB = 1024 * 1024;
const SIZE = 256 * MIB;
// What a link carries at a time (a store hands a reader a BLOCK).
const PIECE = 64 * 1024;
// What a hop may hold between its source's read and its target's write: the block being cut into pieces, the pieces
// the link holds unread, the piece being stored — a few chunks, whatever the blob's size.
const IN_FLIGHT = BLOCK + 8 * PIECE;

describe('a large attachment across a chain of nodes', () => {
  it('should carry 256 MiB from A over two hubs to B with no node holding it: every hop reads its source only as fast as its target stores, and no store is asked for a blob whole', async (t) => {
    assert.ok(SIZE > MAX_BLOB_BYTES, 'past what a whole read or a whole put holds');
    const nodes = {};
    const open = async (name, { dials = null, slow = false } = {}) => {
      const { store, stats } = hollowStore({ slow });
      const options = {
        engine: blobsEngine(syncom.memoryEngine(), store),
        path: `large-${name}`,
        logger: false,
        defer: 0,
        plugins: [attachments()],
      };
      if (dials !== null) {
        const unit = nodes[dials].db.sync.unit({ access: 'public', limits: { bytesPerBlob: Infinity } });
        options.sync = { connect: () => new MemoryLink(unit, { streams: true }), autoStart: false };
      }
      const db = await syncom.createDatabase(options);
      t.after(() => db.close().catch(() => {}));
      nodes[name] = { db, stats };
      if (dials === null) return;
      await db.sync.addNode({ url: `mem://${dials}` });
      await db.sync.start();
      await db.sync.awaitInitialReplication();
    };
    // H2 hosts; H1 dials it and hosts; A dials H1; B dials H2. H2 stores slowly.
    await open('H2', { slow: true });
    await open('H1', { dials: 'H2' });
    await open('A', { dials: 'H1' });
    await open('B', { dials: 'H2' });
    const { A, H1, H2, B } = nodes;
    const failures = [];
    for (const node of [A, H1, B]) node.db.sync.on('error', (error) => failures.push(error));

    // What each hop holds in flight, at its most: the bytes its source handed out less the bytes its target took.
    const lag = { put: 0, 'A→H1': 0, 'H1→H2': 0, 'H2→B': 0 };
    const seen = { made: 0, onMade: null };
    const watch = (hop, source, target) => {
      const sample = () => {
        lag[hop] = Math.max(lag[hop], source() - target.stats.written);
      };
      return sample;
    };
    const put = watch('put', () => seen.made, A);
    const up = watch('A→H1', () => A.stats.read, H1);
    const on = watch('H1→H2', () => H1.stats.read, H2);
    const down = watch('H2→B', () => H2.stats.read, B);
    seen.onMade = put;
    A.stats.onWrite = put;
    A.stats.onRead = up;
    H1.stats.onWrite = up;
    H1.stats.onRead = on;
    H2.stats.onWrite = on;
    H2.stats.onRead = down;
    B.stats.onWrite = down;

    const id = await A.db.insert({ title: 'a film' });
    const told = [];
    const entry = await A.db.attachments.put(id, 'film.bin', film(SIZE, seen), {
      type: 'video/mp4',
      onProgress: (progress) => told.push(progress.bytes),
    });
    assert.deepStrictEqual({ type: entry.type, length: entry.length }, { type: 'video/mp4', length: SIZE });
    assert.strictEqual(told.at(-1), SIZE);
    assert.ok(told.length >= 256, `${told.length} words of progress`);

    // Up to the hub A dials, and on to the hub that one dials.
    await waitUntil(() => H1.db.attachments.has(id, 'film.bin'), { timeout: 60_000 });
    await waitUntil(() => H2.db.attachments.has(id, 'film.bin'), { timeout: 60_000 });
    assert.deepStrictEqual([A.stats.read, H1.stats.written, H1.stats.read, H2.stats.written], [SIZE, SIZE, SIZE, SIZE]);

    // And down to B when it reads: fetched into its store, then read from it — what comes out is what went in.
    await untilAttached(B.db, id, 'film.bin', { timeout: 60_000 });
    assert.strictEqual(await B.db.attachments.has(id, 'film.bin'), false, 'nothing comes down ahead of a read');
    const reading = await B.db.attachments.stream(id, 'film.bin');
    assert.strictEqual(reading.length, SIZE);
    const hash = crypto.createHash('sha256');
    let count = 0;
    for await (const chunk of reading.bytes) {
      hash.update(chunk);
      count += chunk.length;
    }
    assert.strictEqual(count, SIZE);
    assert.strictEqual(hash.digest('hex'), entry.digest, 'the same bytes, in the same order, three hops on');
    assert.deepStrictEqual([H2.stats.read, B.stats.written], [SIZE, SIZE]);

    // No hop ran ahead of the store it fed — the slow one's neither — and no store was asked for a blob whole.
    for (const [hop, bytes] of Object.entries(lag)) {
      assert.ok(bytes <= IN_FLIGHT, `${hop}: ${bytes} bytes read and not yet written (${IN_FLIGHT} at most)`);
      assert.ok(bytes > 0, `${hop} was watched`);
    }
    for (const [name, { stats }] of Object.entries(nodes)) {
      assert.deepStrictEqual([stats.gets, stats.puts, stats.sessions], [0, 0, 1], `${name}: one session, never whole`);
      assert.ok(stats.largest <= BLOCK, `${name}: no chunk past a block (${stats.largest})`);
    }
    for (const name of ['H1', 'H2', 'B']) {
      assert.ok(nodes[name].stats.largest <= PIECE, `${name}: the link's pieces (${nodes[name].stats.largest})`);
    }
    assert.deepStrictEqual(failures, []);
  });
});
