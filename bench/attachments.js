/**
 * Attachments (src/attachments/attachments.js) over the memory engine: a blob
 * put and read back, plain and at rest — the bytes sealed as iv ‖ ciphertext
 * at the blob's place (review №7, E7.4; the first version's base64 round trips
 * made a 64 MiB put cost 28× its size in memory) — and what the at-rest put
 * of a 64 MiB blob costs in time and resident memory. And a sweep of blobs no record names over a store a
 * round trip away — a bucket — where the store removes many at once and where it removes one (review №8, SC-6:
 * a request a blob was 500 round trips for 500 blobs).
 *
 * Run with `node bench/attachments.js` or `pnpm bench`.
 */

'use strict';

const { bench } = require('./support/harness.js');
const { createDatabase, memoryEngine } = require('../src/all/all.js');
const { attachments } = require('../src/attachments/attachments.js');
const { atRest } = require('../src/encryption/encryption.js');
const { blobsEngine, memoryBlobs } = require('../src/blobs/blobs.js');

const MIB = 1024 * 1024;
const SIZE = 16 * MIB;
const LARGE = 64 * MIB;
const KEY = new Uint8Array(32).fill(7);

// How long one ask of the store takes in the sweep's rows, and how many unnamed blobs they sweep.
const ROUND_TRIP_MS = 2;
const UNNAMED = 500;

// The store in memory, every ask of a keyspace a round trip away; with `removeMany` where `hasMany`.
const distant = (hasMany) => {
  const inner = memoryBlobs();
  const away = () => new Promise((resolve) => void setTimeout(resolve, ROUND_TRIP_MS));
  const open = async (path) => {
    const blobs = await inner.open(path);
    const list = async () => {
      await away();
      return blobs.list();
    };
    const remove = async (digest) => {
      await away();
      return blobs.remove(digest);
    };
    const removeMany = async (digests) => {
      await away();
      for (const digest of digests) await blobs.remove(digest);
    };
    return hasMany ? { ...blobs, list, remove, removeMany } : { ...blobs, list, remove };
  };
  return { name: 'distant', open, remove: (path) => inner.remove(path) };
};

// One sweep of UNNAMED blobs no record names, timed once: a sweep is no loop to average.
const sweepOnce = async (label, hasMany) => {
  const engine = blobsEngine(memoryEngine(), distant(hasMany));
  const db = await createDatabase({ engine, path: 'bench/sweep', logger: false, defer: 0, plugins: [attachments()] });
  const { blobs } = await engine.open('bench/sweep', {});
  for (let i = 0; i < UNNAMED; i++) await blobs.put(i.toString(16).padStart(64, '0'), new Uint8Array(64));
  const started = performance.now();
  const swept = await db.attachments.sweep();
  const ms = performance.now() - started;
  console.log(
    `sweep — ${swept.removed} unnamed blobs, a store ${ROUND_TRIP_MS} ms away, ${label}: ${ms.toFixed(0)} ms`,
  );
  await db.close();
};

const bytesOf = (size) => {
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i++) out[i] = (i * 2654435761) >>> 24;
  return out;
};

const main = async () => {
  const bytes = bytesOf(SIZE);
  const subjects = [
    ['plain', memoryEngine()],
    ['at rest', atRest(memoryEngine(), { key: KEY })],
  ];
  for (const [label, engine] of subjects) {
    const db = await createDatabase({ engine, path: 'bench/a', logger: false, defer: 0, plugins: [attachments()] });
    const id = await db.insert({ title: 'a record with a file' });
    let n = 0;
    await bench(
      `put — 16 MiB ${label}: the blob stored by its digest, the register written`,
      () => db.attachments.put(id, `f${n++}.bin`, bytes, { type: 'application/octet-stream' }),
      { warmup: 1, measureMs: 1 },
    );
    await bench(`get — 16 MiB ${label}: the bytes read back, checked against the register`, () =>
      db.attachments.get(id, 'f0.bin', { fetch: false }));
    await db.close();
  }

  const sealed = await createDatabase({
    engine: atRest(memoryEngine(), { key: KEY }),
    path: 'bench/large',
    logger: false,
    defer: 0,
    plugins: [attachments()],
  });
  const id = await sealed.insert({ title: 'a record with a large file' });
  const large = bytesOf(LARGE);
  global.gc?.();
  const before = process.memoryUsage().rss;
  const started = performance.now();
  await sealed.attachments.put(id, 'large.bin', large, { type: 'application/octet-stream' });
  const ms = performance.now() - started;
  const grown = process.memoryUsage().rss - before;
  console.log(
    `put — 64 MiB at rest, once: ${ms.toFixed(0)} ms, RSS +${(grown / MIB).toFixed(0)} MiB (${(grown / LARGE).toFixed(1)}× the blob)`,
  );
  await sealed.close();

  await sweepOnce('removed many at once (removeMany)', true);
  await sweepOnce('removed one by one', false);
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
