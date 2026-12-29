'use strict';

// A database moved between engines (@alexify/syncom/engines `copyEngine`):
// every record with its pieces, every tag's copies, every kv text, the op
// log with its index — the node's identity, epoch, vector and heads — so the
// node opens on the new engine as itself and no peer bootstraps from it. Over
// CLOSED databases: both are held for the copy (the lock the database would
// take; a lease lost on the way fails it), and a target that holds anything
// is refused (ALX_ERR_TARGET_NOT_EMPTY). The identity — node.json, the keys — lands
// LAST, so a copy cut short is no node of that name, and a copy that fails
// takes what it wrote away again — and marks its target first (`copy.json`,
// removed last), so one cut short by a crash is taken away by the next copy;
// a source moved elsewhere by rotateAtRest (`moved.json`) is refused (ALX_ERR_MOVED).
// The log's sealed entries go as one segment, `batch` entries a group; the
// open groups as they were. A record's `_id` is not carried: it is the source
// medium's own name of the record, and the target names it its own way; nor is
// a unique key's reservation (the `uniques` store and kv namespace): derived from
// the records, made again by the target's open. Requires
// engine.js, local-id.js, errors.js, lock.js, concurrent.js, crypto/keys.js (the keys' file mode),
// crypto/hasher.js, many-writers.js, logger.js and random.js only. A
// target without a blobs store while the source holds blobs is refused
// (ALX_ERR_BLOBS_UNSUPPORTED) before anything is written.

const { checkEngine, checkEngineDb, kvNamespace, KV_NAMESPACES } = require('../engine.js');
const { withoutLocalId } = require('../local-id.js');
const { KEY_FILE_MODE } = require('../crypto/keys.js');
const { createHasher } = require('../crypto/hasher.js');
const { SyncomError, ArgumentError } = require('../errors.js');
const { acquireLock, isLockKey, LOCKS_NAMESPACE, WAITS_NAMESPACE } = require('../lock.js');
const { isMarkedMany } = require('../concurrent.js');
const { manyWriters } = require('../many-writers.js');
const { createLogger } = require('../logger.js');
const { randomText } = require('../random.js');

const NODE_FILE = 'node.json';
// The mark of a copy in flight on its target (written first, taken away last): a target that carries one and no
// identity is a copy cut short, taken away before the next. The fence of a moved source (src/identity.js): never copied.
const COPY_FILE = 'copy.json';
const MOVED_FILE = 'moved.json';
const KEYS = 'keys';
// The reservations of the unique keys and the marker of the keys reserved: derived, made again at the target's open.
const UNIQUES = 'uniques';
const TAGS_FILE = 'tags.json';
const PENDING = '.pending';

const empty = (path) =>
  new SyncomError(`copyEngine(): the target holds a database at ${path}`, { code: 'ALX_ERR_TARGET_NOT_EMPTY', path });
// A source that rotateAtRest moved elsewhere: copied again it would be the node in two places.
const movedAway = (path, text) => {
  let to = null;
  try {
    to = JSON.parse(text)?.to ?? null;
  } catch {
    // A fence that does not read is a fence still.
  }
  return new SyncomError(`copyEngine(): the database at ${path} was moved (rotateAtRest): copy it from where it went`, {
    code: 'ALX_ERR_MOVED',
    path,
    to,
  });
};
const noBlobs = (engine, blobs) =>
  new SyncomError(`copyEngine(): the ${engine} engine has no blobs store, and the source holds ${blobs} blob(s)`, {
    code: 'ALX_ERR_BLOBS_UNSUPPORTED',
    engine,
    blobs,
  });
const lost = (path, cause) =>
  new SyncomError(`copyEngine(): the lease on ${path} was lost during the copy`, {
    code: 'ALX_ERR_LEASE_LOST',
    path,
    cause,
  });

// The database held the way createDatabase() holds it: the engine's lease, or the lock key.
const hold = async (db, path, onLost) => {
  if (db.capabilities.lock === 'native' && typeof db.lock === 'function') return db.lock({ mode: 'fail', onLost });
  return acquireLock({ store: kvNamespace(db.kv, ''), path, mode: 'fail', onLost });
};

// The tags a database holds, from tags.json. None where it does not read, and said: the text is copied as it is, to be
// repaired by hand, and the copies its tags keep are not — nothing names them.
const tagNames = async (db, path, logger) => {
  const text = await db.kv.get('', TAGS_FILE);
  if (text === null) return [];
  let tags = null;
  let failure = null;
  try {
    tags = JSON.parse(text)?.tags;
  } catch (error) {
    failure = error;
  }
  if (!Array.isArray(tags)) {
    logger.warn({ event: 'engines.copy.unread', path, what: 'tags', err: failure });
    return [];
  }
  const names = [];
  for (let i = 0; i < tags.length; i++) {
    if (typeof tags[i]?.name === 'string') names.push(tags[i].name);
  }
  return names;
};

// The pieces a stored record names: `meta.blocks[field].parts`, a name per slot (null for an inline run).
const piecesOf = (stored) => {
  const names = [];
  const blocks = stored?.meta?.blocks;
  if (blocks === null || typeof blocks !== 'object') return names;
  for (const field of Object.keys(blocks)) {
    const parts = blocks[field]?.parts;
    if (!Array.isArray(parts)) continue;
    for (let i = 0; i < parts.length; i++) {
      if (typeof parts[i] === 'string') names.push(parts[i]);
    }
  }
  return names;
};

// A record of a page as a row of the target's write set: the object the page read — its `_id` left behind, the
// source's own — or its text where the page did not read whole; null where it is gone.
const rowOf = async (source, sid, found) => {
  if (found !== null) {
    const stored = found.get(sid) ?? null;
    return stored === null ? null : { sid, stored: withoutLocalId(stored) };
  }
  const text = await source.records.raw(sid);
  return text === null ? null : { sid, text };
};

// What a row's record holds, for the pieces it names: its object, or its text parsed (null where it does not parse).
const storedOf = (row) => {
  if (row.stored !== undefined) return row.stored;
  try {
    return JSON.parse(row.text);
  } catch {
    return null;
  }
};

// How many records that do not read a line names.
const MAX_NAMED = 32;
const countUnread = (unread, sid) => {
  if (unread.sids.length < MAX_NAMED) unread.sids.push(sid);
  unread.count++;
};

// The pieces named that the source holds, as a write set's puts: `[name, text]`.
const piecesMade = async (source, sid, names) => {
  const pieces = await source.pieces.getMany(sid, names);
  const made = [];
  for (let k = 0; k < names.length; k++) {
    const piece = pieces.get(names[k]);
    if (piece !== undefined) made.push([names[k], piece]);
  }
  return made;
};

// A group the target fails to append fails the copy: the error thrown on, out of the append.
const rethrow = (error) => {
  throw error;
};

// The kv texts of `ns`, as puts: the lock's keys (the lock, a claim on it, a holder's beat) are the holder's, the identity
// is kept for last.
const kvPuts = async (source, ns, { identity }) => {
  const puts = [];
  const keys = await source.kv.list(ns);
  for (let k = 0; k < keys.length; k++) {
    const key = keys[k];
    if (ns === '' && (isLockKey(key) || key === COPY_FILE || key === MOVED_FILE)) continue;
    if (ns === '' && (key === NODE_FILE) !== identity) continue;
    const value = await source.kv.get(ns, key);
    if (value === null) continue;
    puts.push([ns, key, value, ns === KEYS ? { mode: KEY_FILE_MODE } : undefined]);
  }
  return puts;
};

// One blob from a keyspace into another, false where the source holds it no more. Where both stream it is held
// whole by neither: the source's read is written into a session of the target a chunk at a time — each read only when
// the one before it was written — counted against the size the read said and HASHED as it goes by, and committed
// under the digest only if the count is that size and the hash is the digest (ALX_ERR_BLOB_MISMATCH otherwise,
// `reason` `'length'` — a read that ended short or ran on — or `'digest'`); whatever fails, the session is aborted
// and nothing of the blob is left. A copy is where bytes that rotted in the source would become the target's for
// good, and the last time anybody reads them all: so it is held to the name they go by. `hasher` is null where the
// caller said the bytes are not the digest's own (`blobs: 'carry'`: an engine copied from under its at-rest
// wrapper holds ciphertext under a plain blob's digest) — then they are counted alone. Where either side keeps a
// blob whole it is read, hashed and put whole, so a blob too large for that side is its own refusal
// (ALX_ERR_BLOB_TOO_LARGE).
const mismatch = (digest, reason, message) =>
  new SyncomError(`copyEngine(): blob ${digest} ${message}`, { code: 'ALX_ERR_BLOB_MISMATCH', digest, reason });
const NOT_ITS_BYTES =
  "is not the bytes its digest names — an engine sealed at rest is copied through atRest(), or with blobs: 'carry'";

// A reading opened and not read: its source told so, whatever it then says.
const letGo = async (reading) => {
  try {
    await reading.chunks[Symbol.asyncIterator]().return?.();
  } catch {
    // Nothing is held.
  }
};

const copyBlob = async (source, target, digest, check, hasher) => {
  if (typeof source.read !== 'function' || typeof target.write !== 'function') {
    const bytes = await source.get(digest);
    if (bytes === null) return false;
    if (hasher !== null) {
      await hasher.update(bytes);
      if (hasher.digest() !== digest) throw mismatch(digest, 'digest', NOT_ITS_BYTES);
    }
    await target.put(digest, bytes);
    return true;
  }
  const reading = await source.read(digest);
  if (reading === null) return false;
  let session = null;
  try {
    session = await target.write({ digest, length: reading.size });
  } catch (error) {
    // Opened for nothing: a reading is a connection held where the source is a bucket.
    await letGo(reading);
    throw error;
  }
  try {
    let size = 0;
    for await (const chunk of reading.chunks) {
      // The leases, at every chunk: a blob may take longer than a lease lasts.
      check();
      size += chunk.length;
      // Hashed before it is handed on: a chunk is its session's once written.
      if (hasher !== null) await hasher.update(chunk);
      await session.write(chunk);
    }
    if (size !== reading.size) throw mismatch(digest, 'length', `read as ${size} bytes of ${reading.size}`);
    if (hasher !== null && hasher.digest() !== digest) throw mismatch(digest, 'digest', NOT_ITS_BYTES);
    await session.commit(digest);
  } catch (error) {
    await session.abort().catch(() => {});
    throw error;
  }
  return true;
};

// The entries as the groups they are appended in, `most` each: every one its seqs without a hole, as a group the log
// writes is. Where an entry did not read the next begins a group of its own: MongoDB takes a group short of its
// documents for one that was never acknowledged, and dropped five hundred entries for the one before them.
const groupsOf = (entries, most) => {
  const pages = [];
  let page = [];
  for (let i = 0; i < entries.length; i++) {
    const isNext = page.length > 0 && entries[i].seq === page[page.length - 1].seq + 1;
    if (page.length > 0 && (!isNext || page.length === most)) {
      pages.push(page);
      page = [];
    }
    page.push(entries[i]);
  }
  if (page.length > 0) pages.push(page);
  return pages;
};

// The log's index as the copy keeps it. Where the source's medium lost entries it is told there, as an open of the
// source tells itself (src/log.js `droppedTs`: up to the newest stamp known): what is copied reads whole, so nothing of
// the copy could tell its reader of the past that some of it is gone. Without an index that reads there was none to
// tell it in, and the log begins a new epoch as an open of the source would — its other fields only the files' to raise.
const indexOf = (loaded, logger) => {
  const { index, hasIndex, entries, floor } = loaded;
  if (loaded.lost !== true) return index;
  let latestTs = index === null ? 0 : index.latestTs;
  for (let i = 0; i < entries.length; i++) {
    const ts = entries[i].op?.ts;
    if (typeof ts === 'number' && ts > latestTs) latestTs = ts;
  }
  if (index !== null) return { ...index, latestTs, droppedTs: Math.max(index.droppedTs, latestTs) };
  const epoch = `${Date.now().toString(36)}${randomText(6)}`;
  const reason = hasIndex ? 'unreadable index' : 'no index';
  logger.warn({ event: 'log.epoch.new', epoch, reason, entries: entries.length });
  return { epoch, floor, next: 1, vector: {}, heads: {}, latestTs, droppedTs: latestTs };
};

/**
 * `copyEngine(from, to, { path, targetPath, batch, blobs, logger })` — the database at `path` copied
 * from one engine to another (at `targetPath` there, `path` by default), `batch` records (or log entries) per write set
 * (500). A blob is hashed as it is copied and kept only where it is its digest's bytes (`blobs: 'verify'`, the
 * default); `'carry'` copies the bytes as they are, counted alone — for an engine whose blobs are sealed below it.
 * `logger` hears what the two media say of their files, as `createDatabase({ logger })` does (`warn` and `error` to the
 * console without one, `false` for silence): a segment of the source's log that does not read is not in the copy.
 * Answers what was copied: `{ records, pieces, copies, kv, entries, blobs }`, and `lost`: whether the source's log held
 * entries that did not read. They are not in the copy, which knows it as the source did (`droppedTs`, `history()`).
 */
const copyEngine = async (from, to, given = {}) => {
  const { path, targetPath = path, batch = 500, blobs = 'verify' } = given;
  const logger = createLogger(given.logger);
  checkEngine(from, 'copyEngine(from)');
  checkEngine(to, 'copyEngine(to)');
  if (typeof path !== 'string' || path.length === 0) throw new ArgumentError('copyEngine(): path');
  if (typeof targetPath !== 'string' || targetPath.length === 0) throw new ArgumentError('copyEngine(): targetPath');
  if (from === to && targetPath === path) {
    throw new ArgumentError('copyEngine(): the target is the source — another engine, or targetPath');
  }
  if (!Number.isInteger(batch) || batch < 1) throw new ArgumentError('copyEngine(): batch must be a positive integer');
  if (blobs !== 'verify' && blobs !== 'carry') throw new ArgumentError("copyEngine(): blobs is 'verify' or 'carry'");
  const started = Date.now();
  const source = checkEngineDb(await from.open(path, { logger }), 'copyEngine(from)');
  // A database several instances write is no one writer's to copy: its nodes are its slots', and the lease taken to
  // hold it fenced every instance of it over MongoDB. Refused before anything is held.
  if (await isMarkedMany(source)) {
    await source.close();
    throw manyWriters(`copyEngine() of the database at ${path}`, 'copy', { path });
  }
  let target = checkEngineDb(await to.open(targetPath, { logger }), 'copyEngine(to)');
  const held = [];
  const counts = { records: 0, pieces: 0, copies: 0, kv: 0, entries: 0, blobs: 0, lost: false };
  // A lease that goes while the copy runs: the next write set fails, nothing lands over another holder's.
  let gone = null;
  const onLost = (cause) => {
    gone ??= cause;
  };
  const check = () => {
    if (gone !== null) throw lost(path, gone);
  };
  const write = async (set) => {
    check();
    await target.write(set);
  };
  let isWritten = false;
  let isCopied = false;
  let answer = null;
  let cleanup = null;
  try {
    held.push(await hold(source, path, onLost));
    const fence = await source.kv.get('', MOVED_FILE);
    if (fence !== null) throw movedAway(path, fence);
    let lock = await hold(target, targetPath, onLost);
    // A copy cut short before this one — the mark without an identity: taken away, the target opened anew.
    if ((await target.kv.has('', COPY_FILE)) && !(await target.kv.has('', NODE_FILE))) {
      logger.info({ event: 'engines.copy.swept', path: targetPath });
      await lock.release();
      await target.close();
      await to.remove(targetPath);
      target = checkEngineDb(await to.open(targetPath, { logger }), 'copyEngine(to)');
      lock = await hold(target, targetPath, onLost);
    }
    held.push(lock);
    if ((await target.kv.has('', NODE_FILE)) || (await target.records.sids({ limit: 1 })).length > 0) {
      throw empty(targetPath);
    }
    // A target that cannot keep the attachments' bytes the source holds: refused before anything is written —
    // a copy that silently lost every blob would leave the registers naming bytes nowhere.
    if (source.blobs !== undefined && target.blobs === undefined) {
      const blobCount = (await source.blobs.list()).length;
      if (blobCount > 0) throw noBlobs(to.name, blobCount);
    }
    isWritten = true;
    // The mark of a copy in flight, first of all.
    await target.kv.put('', COPY_FILE, JSON.stringify({ from: path, started: Date.now() }), { atomic: true });
    // The kv texts, namespace by namespace — the identity (node.json, the keys) last of all.
    const tags = await tagNames(source, path, logger);
    const namespaces = [];
    for (let i = 0; i < KV_NAMESPACES.length; i++) {
      // A named lock is its holder's and a ticket its waiter's, never the copy's (the lock key of the root namespace
      // is left out the same); the reservations are the records', and the target reserves again what it holds.
      const ns = KV_NAMESPACES[i];
      if (ns !== KEYS && ns !== LOCKS_NAMESPACE && ns !== WAITS_NAMESPACE && ns !== UNIQUES) namespaces.push(ns);
    }
    for (let i = 0; i < tags.length; i++) namespaces.push(`tags/${tags[i]}/index`);
    for (let i = 0; i < namespaces.length; i++) {
      const puts = await kvPuts(source, namespaces[i], { identity: false });
      if (puts.length > 0) await write({ kv: { put: puts } });
      counts.kv += puts.length;
    }
    // The attachments' blobs, where both engines keep them: one by one, by digest.
    if (source.blobs !== undefined && target.blobs !== undefined) {
      const digests = await source.blobs.list();
      for (let i = 0; i < digests.length; i++) {
        check();
        const hasher = blobs === 'verify' ? createHasher() : null;
        if (await copyBlob(source.blobs, target.blobs, digests[i], check, hasher)) counts.blobs++;
      }
    }
    // The records with their pieces, `batch` per write set, in sid order.
    let after = null;
    const unread = { count: 0, sids: [] };
    for (;;) {
      const sids = await source.records.sids({ after, limit: batch });
      if (sids.length === 0) break;
      // The page's records in one read; a record the medium holds that is no record (ALX_ERR_INTEGRITY) goes as its
      // text, as it is — a copy carries what it finds — read one by one then.
      let found = null;
      try {
        found = await source.records.getMany(sids);
      } catch (error) {
        if (error?.code !== 'ALX_ERR_INTEGRITY') throw error;
      }
      const rows = [];
      for (let i = 0; i < sids.length; i++) {
        const row = await rowOf(source, sids[i], found);
        if (row === null) continue;
        const stored = storedOf(row);
        // Carried as the text it is: whatever pieces it had, it names none.
        if (stored === null || typeof stored !== 'object') countUnread(unread, row.sid);
        const names = piecesOf(stored);
        if (names.length > 0) {
          const made = await piecesMade(source, sids[i], names);
          row.pieces = { put: made };
          counts.pieces += made.length;
        }
        rows.push(row);
      }
      await write({ records: rows });
      counts.records += rows.length;
      after = sids[sids.length - 1];
    }
    if (unread.count > 0) logger.warn({ event: 'engines.copy.unread', path, what: 'record', ...unread });
    // A tag's copies, and the pending ones.
    const tagged = tags.slice();
    tagged.push(PENDING);
    for (let i = 0; i < tagged.length; i++) {
      const sids = await source.copies.sids(tagged[i]);
      const copied = [];
      for (let k = 0; k < sids.length; k++) {
        const text = await source.copies.get(tagged[i], sids[k]);
        if (text !== null) copied.push([tagged[i], sids[k], text]);
      }
      if (copied.length > 0) await write({ copies: { put: copied } });
      counts.copies += copied.length;
    }
    // The log: the sealed entries as one segment (a group of `batch` at a time), the open groups as they were, the index last.
    const loaded = await source.log.load();
    const { entries, groups } = loaded;
    const sealedTo = source.log.sealedTo ?? loaded.floor - 1;
    const sealed = [];
    const open = new Map();
    for (let i = 0; i < groups.length; i++) open.set(groups[i].first, { ...groups[i], entries: [] });
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (entry.seq <= sealedTo) {
        sealed.push(entry);
        continue;
      }
      for (const group of open.values()) {
        if (entry.seq >= group.first && entry.seq <= group.last) group.entries.push(entry);
      }
    }
    const append = async (page, sealedBelow) => {
      check();
      const options = {
        first: page[0].seq,
        last: page[page.length - 1].seq,
        sealedTo: sealedBelow,
        onFail: rethrow,
        entriesBetween: () => [],
      };
      await target.log.append(page, null, options);
    };
    if (sealed.length > 0) {
      const first = sealed[0].seq;
      const last = sealed[sealed.length - 1].seq;
      const pages = groupsOf(sealed, batch);
      for (let i = 0; i < pages.length; i++) await append(pages[i], first - 1);
      check();
      await target.log.seal(sealed, first, last);
      await target.log.sealed(last);
    }
    for (const group of open.values()) {
      const pages = groupsOf(group.entries, Infinity);
      for (let i = 0; i < pages.length; i++) await append(pages[i], sealedTo);
    }
    check();
    const index = indexOf(loaded, logger);
    if (index !== null) await target.log.saveIndex(index);
    counts.entries = entries.length;
    counts.lost = loaded.lost === true;
    // The identity last: the keys, then node.json — a node of that name only once it is whole.
    const keys = await kvPuts(source, KEYS, { identity: false });
    if (keys.length > 0) await write({ kv: { put: keys } });
    const identity = await kvPuts(source, '', { identity: true });
    if (identity.length > 0) await write({ kv: { put: identity } });
    counts.kv += keys.length + identity.length;
    // Whole: the mark goes.
    await target.kv.remove('', COPY_FILE);
    isWritten = false;
    isCopied = true;
    answer = counts;
  } finally {
    // Each step on its own (a release that fails skipped the closes and the target's removal once, and put its error
    // in the copy's place): the first failure of the cleanup is thrown where the copy itself did not throw. Every other
    // is said: the caller hears one error alone, and a target that was not taken away again is nobody's to guess.
    const step = async (name, run) => {
      try {
        await run();
      } catch (error) {
        if (isCopied && cleanup === null) cleanup = error;
        else logger.warn({ event: 'engines.copy.cleanup.failed', path, targetPath, step: name, err: error });
      }
    };
    for (let i = held.length - 1; i >= 0; i--) await step('a lock', () => held[i].release());
    await step('the source', () => source.close());
    await step('the target', () => target.close());
    // A copy that failed takes what it wrote away: the target was empty, and a retry finds it so.
    if (isWritten) await step('what was written', () => to.remove(targetPath));
  }
  const between = { path, targetPath, from: from.name, to: to.name };
  logger.info({ event: 'engines.copy', ...between, ...answer, ms: Date.now() - started });
  if (cleanup !== null) throw cleanup;
  return answer;
};

module.exports = { letGo, copyEngine };
