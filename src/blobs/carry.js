'use strict';

// The bytes of attachments brought into a database ahead of the records that name them: what an import of a dump
// (src/dump/dump.js), a move into an open database and a branch — its fork and its merges (src/branch/branch.js) —
// land their records behind. A register is on the record and its bytes are in the store of one database, so records
// handed over alone name bytes the other side has nowhere. `landBehind` is the order it is done in, `carriedFrom`
// the bytes of another open database. Every blob goes through the attachments plugin's seam (`db.attachments[SOURCE]`:
// `hold`, `read`, `take`), which checks it by digest: none of its code is bundled here. Requires symbols.js only.

const { SOURCE } = require('../symbols.js');

// The blobs a store is asked about at once: over a bucket each is a request.
const ASKED_AT_ONCE = 16;

/** The attachments plugin's seam, or null on a database without the plugin, whose `db.attachments` throws. */
const attachmentsOf = (db) => {
  try {
    return db.attachments[SOURCE];
  } catch {
    return null;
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
 * `land()` — the records — behind the bytes they name (`digests`, a Set): a blob no record names yet is a sweep's to
 * take, a record whose bytes never came is a name of nothing. So every digest is held from before the store is asked
 * for it until the records have landed, and bytes that are wrong or whose source failed land no record. What came
 * stays: the same again asks for the rest. `bring(lent, lacked)` takes what it has into the plugin's seam and off
 * `lacked`; null brings nothing, and so does a database without the plugin. Answers the blobs brought and the
 * digests lacked.
 */
const landBehind = async (db, digests, bring, land) => {
  const lent = attachmentsOf(db);
  const releases = [];
  try {
    if (lent !== null) {
      for (const digest of digests) releases.push(await lent.hold(digest));
    }
    const lacked = digests.size === 0 ? digests : await lackedOf(db[SOURCE].blobStore(), digests);
    const before = lacked.size;
    if (bring !== null && lent !== null && before > 0) await bring(lent, lacked);
    await land();
    return { brought: before - lacked.size, lacked };
  } finally {
    for (let i = 0; i < releases.length; i++) releases[i]();
  }
};

/**
 * A `bring` of the bytes the open database `from` holds, or null where it runs without the plugin. Each is held at
 * its source while it is read: a fork of the past reads blobs no live record names, and a sweep there takes those.
 */
const carriedFrom = (from) => {
  const source = attachmentsOf(from);
  if (source === null) return null;
  return async (lent, lacked) => {
    // A Set is walked whole under a delete.
    for (const digest of lacked) {
      const release = await source.hold(digest);
      try {
        const reading = await source.read(digest);
        if (reading === null) continue;
        await lent.take(digest, reading.chunks);
        lacked.delete(digest);
      } finally {
        release();
      }
    }
  };
};

module.exports = { attachmentsOf, landBehind, carriedFrom };
