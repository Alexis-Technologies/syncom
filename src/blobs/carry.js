'use strict';

// The bytes of attachments brought into a database ahead of the records that name them: what an import of a dump
// (src/dump/dump.js), a move into an open database and a branch — its fork and its merges (src/branch/branch.js) —
// land their records behind. A register is on the record and its bytes are in the store of one database, so records
// handed over alone name bytes the other side has nowhere. `landBehind` is the order it is done in, `carriedFrom`
// the bytes of another open database, `carrying` what a caller may say of it all — stop, and tell how far it is. Every blob goes through the attachments plugin's seam (`db.attachments[SOURCE]`:
// `hold`, `read`, `take`), which checks it by digest: none of its code is bundled here. Requires symbols.js and argument-errors.js only.

const { SOURCE } = require('../symbols.js');
const { ArgumentError } = require('../argument-errors.js');

// The blobs a store is asked about at once: over a bucket each is a request.
const ASKED_AT_ONCE = 16;
// The blobs brought at once: each is a reading open at one store and a session at the other, some megabytes of parts. One
// at a time was two round trips a blob, whatever its size: 9 s for 200 of them at 20 ms. Only between stores that stream:
// one that holds a blob whole, as the files engine does, would hold four of 64 MiB.
const CARRIED_AT_ONCE = 4;
const atOnceOf = (store) => (typeof store?.write === 'function' ? CARRIED_AT_ONCE : 1);

/** The attachments plugin's seam, or null on a database without the plugin, whose `db.attachments` throws. */
const attachmentsOf = (db) => {
  try {
    return db.attachments[SOURCE];
  } catch {
    return null;
  }
};

// The bytes' way under its span, ended with what it ended by.
const spanned = async (otel, span, run) => {
  try {
    await run();
  } catch (error) {
    otel.recordError(span, error);
    throw error;
  } finally {
    otel.endSpan(span);
  }
};

// The digests the store does not hold, of those named.
const lackedOf = async (store, digests) => {
  const all = [...digests];
  if (store === undefined || store === null) return new Set(all);
  const lacked = new Set();
  for (let from = 0; from < all.length; from += ASKED_AT_ONCE) {
    const page = all.slice(from, from + ASKED_AT_ONCE);
    const asked = [];
    for (let i = 0; i < page.length; i++) asked.push(store.has(page[i]));
    const held = await Promise.all(asked);
    for (let i = 0; i < page.length; i++) {
      if (!held[i]) lacked.add(page[i]);
    }
  }
  return lacked;
};

/**
 * What a caller said of a carrying, `{ signal, onProgress }`, checked: `stop()` throws the signal's reason once it
 * aborted, `told(digest, size)` counts a blob brought and tells the caller, `onProgress({ blobs, digest, size })`. A
 * listener that throws, or answers a promise that rejects, is told to `logger` and stops nothing. `blobs` is how many
 * were brought by now: what a caller that failed halfway says of itself.
 */
const carrying = ({ signal = null, onProgress = null } = {}, logger, what) => {
  if (signal !== null && typeof signal?.aborted !== 'boolean') {
    throw new ArgumentError(`${what}: signal is an AbortSignal`);
  }
  if (onProgress !== null && typeof onProgress !== 'function') {
    throw new ArgumentError(`${what}: onProgress is a function`);
  }
  const failed = (error) => logger.warn({ event: 'listener.error', name: 'onProgress', err: error });
  let blobs = 0;
  return {
    signal,
    get blobs() {
      return blobs;
    },
    stop: () => {
      if (signal !== null && signal.aborted) throw signal.reason;
    },
    told: (digest, size) => {
      blobs++;
      if (onProgress === null) return;
      try {
        onProgress({ blobs, digest, size })?.then?.(undefined, failed);
      } catch (error) {
        failed(error);
      }
    },
  };
};

/**
 * `run(digest, signal)` over `digests`, `atOnce` at a time. The first failure, or the caller's signal, stops what has not
 * begun and aborts what has — `signal` — and is thrown once that is over: the caller lets go of every digest then, and a
 * sweep would take what is still being written.
 */
const carryEach = async (digests, atOnce, { signal }, run) => {
  const queue = [...digests];
  const failures = [];
  const ended = new AbortController();
  const both = signal === null ? ended.signal : AbortSignal.any([signal, ended.signal]);
  let next = 0;
  const work = async () => {
    while (!both.aborted && next < queue.length) {
      try {
        await run(queue[next++], both);
      } catch (error) {
        failures.push(error);
        ended.abort(error);
      }
    }
  };
  const workers = [];
  for (let i = 0; i < atOnce && i < queue.length; i++) workers.push(work());
  await Promise.all(workers);
  if (signal !== null && signal.aborted) throw signal.reason;
  if (failures.length > 0) throw failures[0];
};

/**
 * `land()` — the records — behind the bytes they name (`digests`, a Set): a blob no record names yet is a sweep's to
 * take, a record whose bytes never came is a name of nothing. So every digest is held from before the store is asked
 * for it until the records have landed, and bytes that are wrong or whose source failed land no record. What came
 * stays: the same again asks for the rest. `bring(lent, lacked, atOnce)` takes what it has into the plugin's seam and off
 * `lacked`, as many at once as the store may take; null brings nothing, and so does a database without the plugin. Answers
 * the blobs brought and the digests lacked.
 */
const landBehind = async (db, digests, bring, land) => {
  const lent = attachmentsOf(db);
  const releases = [];
  const { otel } = db[SOURCE];
  try {
    if (lent !== null) {
      for (const digest of digests) releases.push(await lent.hold(digest));
    }
    const store = db[SOURCE].blobStore();
    const lacked = digests.size === 0 ? digests : await lackedOf(store, digests);
    const before = lacked.size;
    if (bring !== null && lent !== null && before > 0) {
      const run = () => bring(lent, lacked, atOnceOf(store));
      const said = { 'syncom.blobs.lacked': before };
      if (!otel.enabled) await run();
      else await otel.withSpan('syncom.blobs.carry', said, (span) => spanned(otel, span, run));
    }
    await land();
    const brought = before - lacked.size;
    if (otel.enabled) otel.recordCarry(brought, lacked.size);
    return { brought, lacked };
  } finally {
    for (let i = 0; i < releases.length; i++) releases[i]();
  }
};

/**
 * A `bring` of the bytes the open database `from` holds, or null where it runs without the plugin. Each is held at
 * its source while it is read: a fork of the past reads blobs no live record names, and a sweep there takes those.
 */
const carriedFrom = (from, carried) => {
  const source = attachmentsOf(from);
  if (source === null) return null;
  const own = atOnceOf(from[SOURCE].blobStore());
  return (lent, lacked, atOnce) =>
    carryEach(lacked, Math.min(atOnce, own), carried, async (digest, signal) => {
      const release = await source.hold(digest);
      try {
        const reading = await source.read(digest);
        if (reading === null) return;
        await lent.take(digest, reading.chunks, signal);
        lacked.delete(digest);
        carried.told(digest, reading.size);
      } finally {
        release();
      }
    });
};

module.exports = { attachmentsOf, carrying, carryEach, landBehind, carriedFrom };
