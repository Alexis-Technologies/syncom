'use strict';

// Branches — the `@alexify/syncom/branch` subpath. A branch is a storage
// forked from another: a new directory, a new identity (its own keys, its
// own log), standing at the parent's state or at a tag of it. It is a
// storage like any other — it dials, hosts, tags, has a history — and it
// is merged back, or the parent into it, as ops: what one log has that the
// other lacks, by the other's version vector, handed over through
// `applyRemote` the way a peer's push lands (src/replication/outbound.js picks them,
// as a push does). A source that compacted past what the other holds is
// joined as state instead — its snapshot pages, then its vector adopted.
// The bytes of the attachments go with the records that name them, ahead of
// them: copied at the fork (a branch is a storage of its own: its parent may
// drop them, sweep and close), and by a merge where the other side lacks them
// (src/blobs/carry.js). What is nowhere is named, never passed over.
// Nothing here requires database.js: a branch is opened through the
// parent's own constructor, so this subpath bundles no engine.

const { outbound, unreachable } = require('../replication/outbound.js');
const { asJson, isPlainObject } = require('../shape.js');
const { carrying, landBehind, carriedFrom } = require('../blobs/carry.js');
const { registersOf } = require('../blobs/register.js');
const { DEFAULT_PAGE_SIZE } = require('../sync/protocol.js');
const { SyncomError, ArgumentError } = require('../errors.js');
const { manyWriters } = require('../many-writers.js');
const { PLUGINS, DB, SOURCE } = require('../symbols.js');

// The longest name a database takes (src/options.js).
const NAME_MAX = 128;
const FILE = 'branch.json';
const FORMAT = 1;
// The digests `branch.json` names of those the branch was made without.
const MAX_NAMED = 100;

const isStorage = (value) =>
  value !== null &&
  typeof value === 'object' &&
  typeof value.snapshot === 'function' &&
  typeof value.mergeSnapshot === 'function' &&
  typeof value.applyRemote === 'function' &&
  typeof value.nodeId === 'string' &&
  value.log !== undefined;

// What is handed from `source` to `into`, each page behind the bytes its records or ops name — none brought where
// `isCarrying` is false. `told()` is the blobs brought and the digests `into` names in the end whose bytes are
// nowhere: an op names what a later one took off again, and those bytes may be swept at the source by then.
const carrierOf = (source, into, carried, isCarrying = true) => {
  const bring = isCarrying ? carriedFrom(source, carried) : null;
  const seam = into[SOURCE];
  // The digests lacked, each with the records that named it on the way.
  const lackedBy = new Map();
  let blobs = 0;
  const land = async (items, run) => {
    carried.stop();
    const named = new Map();
    for (let i = 0; i < items.length; i++) {
      const { sid, data } = items[i];
      if (!isPlainObject(data)) continue;
      registersOf(data, (name, { digest }) => {
        const sids = named.get(digest);
        if (sids === undefined) named.set(digest, new Set([sid]));
        else sids.add(sid);
      });
    }
    const { brought, lacked } = await landBehind(into, new Set(named.keys()), bring, run);
    blobs += brought;
    for (const digest of lacked) {
      const sids = lackedBy.get(digest);
      if (sids === undefined) lackedBy.set(digest, named.get(digest));
      else for (const sid of named.get(digest)) sids.add(sid);
    }
  };
  const isNamed = async (digest, sids) => {
    let isFound = false;
    const look = (data) => {
      if (data !== null) registersOf(data, (name, entry) => void (isFound ||= entry.digest === digest));
    };
    for (const sid of sids) {
      look(await seam.load(sid));
      look(await seam.loadHeld(sid));
      if (isFound) return true;
    }
    return false;
  };
  const told = async () => {
    const missing = [];
    for (const pair of lackedBy) {
      if (await isNamed(pair[0], pair[1])) missing.push(pair[0]);
    }
    missing.sort();
    if (isCarrying && missing.length > 0) {
      seam.logger.warn({ event: 'branch.blobs.missing', from: source.nodeId, blobs: missing.length });
    }
    return { blobs, missing };
  };
  return { land, told };
};

// Every page of `pages(cursor)` joined into `into`, as the node `from`'s state.
const join = async (into, pages, from, carrier) => {
  let cursor = null;
  let count = 0;
  do {
    const page = await pages(cursor);
    if (page.records.length > 0) {
      const records = asJson(page.records);
      await carrier.land(records, () => into.mergeSnapshot(records, { from }));
    }
    cursor = page.cursor;
    count++;
  } while (cursor !== null);
  return count;
};

// Everything `source` has that `into` lacks, handed over through `carrier`: `{ ops, pages, joined }`.
const handOver = async (source, into, carrier) => {
  const vector = into.vector;
  // Every stream, not the source's own alone: a merge is the receiver's one
  // way to a third node's ops the source holds, so a stream the source
  // compacted past what the receiver has is joined as state, never skipped.
  const selection = { exclude: into.nodeId, vector, own: source.nodeId, allStreams: true };
  const { ops, first } = outbound(source.log, selection);
  const from = source.nodeId;
  if (Object.keys(unreachable(first, vector)).length > 0) {
    // Of before the pages: what lands while they go out is on none of them, or on one, and comes with the next merge.
    const { vector: whole } = source.log.landed();
    const pages = await join(into, (cursor) => source.snapshot({ cursor }), from, carrier);
    await into.adoptVector(whole, { from, proofs: await source[SOURCE].proofsOf(whole) });
    return { ops: 0, pages, joined: true };
  }
  let applied = 0;
  let pages = 0;
  for (let index = 0; index < ops.length; index += DEFAULT_PAGE_SIZE) {
    const page = asJson(ops.slice(index, index + DEFAULT_PAGE_SIZE));
    await carrier.land(page, async () => {
      const result = await into.applyRemote(page, { via: { url: null, node: from }, adoptFrom: from });
      applied += result.applied;
    });
    pages++;
  }
  return { ops: applied, pages, joined: false };
};

/**
 * Hands `into` everything `source` has that it lacks. `{ ops, pages,
 * joined, blobs, missing }`: the ops applied and the pages they went in, or —
 * when the source's log no longer holds what `into` would need — `joined:
 * true` for a join of the source's state and vector; the attachments' blobs
 * brought along, and the digests what came names whose bytes neither has.
 * `signal` stops it between two pages or amid a blob: what landed stays, and
 * the same merge goes on from there; `onProgress` hears of every blob.
 */
const merge = async (source, { into, signal, onProgress } = {}) => {
  if (!isStorage(source) || !isStorage(into)) {
    throw new ArgumentError('merge() takes two storages: merge(source, { into })');
  }
  if (source === into) throw new ArgumentError('merge(): a storage does not merge into itself');
  const carrier = carrierOf(source, into, carrying({ signal, onProgress }, into[SOURCE].logger, 'merge()'));
  const result = await handOver(source, into, carrier);
  return { ...result, ...(await carrier.told()) };
};

/**
 * A storage forked from `parent` at `path` — a new identity standing at the
 * parent's state, or at tag `from.tag` — opened with `options` (the
 * schema, the hooks, the logger it should run with; `sync` is given
 * `retention: { ops: 0 }` and `autoStart: false`, so every op stays for
 * the merge back and no node is dialed before the caller says so). The bytes
 * of the attachments are copied with the records — `attachments: false`
 * leaves them — and what the branch was made without is named in
 * `branchInfo()`. Writes `branch.json` there; rejects with `ALX_ERR_BRANCH_EXISTS` when one is there
 * already.
 */
const branch = async (parent, given = {}) => {
  const { path, from = null, attachments: isCarrying = true, signal, onProgress, ...options } = given;
  if (!isStorage(parent) || typeof parent.constructor !== 'function') {
    throw new ArgumentError('branch() takes a storage');
  }
  // Several writers: a fork is read off one writer's log and catalog at a point no other instance moves — the
  // database of several has a log a slot and no such point.
  if (parent.stats().writers?.mode === 'many') {
    throw manyWriters('branch()', 'branch');
  }
  if (typeof path !== 'string' || path.length === 0) throw new ArgumentError('branch() takes a path for the branch');
  if (from !== null && (typeof from !== 'object' || (typeof from.tag !== 'string' && from.at === undefined))) {
    throw new ArgumentError('branch(): from is { tag } or { at }');
  }
  if (typeof isCarrying !== 'boolean') throw new ArgumentError('branch(): attachments is true or false');
  const carried = carrying({ signal, onProgress }, parent[SOURCE].logger, 'branch()');
  carried.stop();
  // Where the branch stores its bytes: the engine given, the parent's, or the
  // files engine over a backend given — the parent's engine by default.
  const { fsi, engine: own, ...rest } = options;
  const engine = own ?? (fsi === undefined ? parent.engine : null);
  // A branch opens in a directory of its own: one that holds a branch, or
  // files already — another storage, say — is not taken over and merged into.
  const probe = engine === null ? null : await engine.open(path, { logger: null });
  const taken = probe === null ? await fsi.exists(path, FILE) : await probe.kv.has('', FILE);
  if (taken) {
    await probe?.close();
    throw new SyncomError(`${path} holds a branch already`, { code: 'ALX_ERR_BRANCH_EXISTS', path });
  }
  let present = [];
  try {
    present = probe === null ? await fsi.list(path) : await probe.kv.list('');
    if (present.length === 0 && probe !== null) present = await probe.records.sids({ limit: 1 });
  } catch {
    present = [];
  }
  await probe?.close();
  if (present.length > 0) {
    const message = `${path} holds files already; a branch opens in a new directory`;
    throw new SyncomError(message, { code: 'ALX_ERR_BRANCH_EXISTS', path });
  }
  const sync = { ...rest.sync, retention: { ...rest.sync?.retention, ops: 0 }, autoStart: false };
  const Database = parent.constructor;
  const plugins = rest.plugins ?? parent[PLUGINS].modules;
  const where = engine === null ? { fsi } : { engine };
  // The branch is a database of its own, called after the one it forked from unless it is named.
  const forkName = `${parent.name}:${path}`;
  const name = rest.name ?? (forkName.length <= NAME_MAX ? forkName : path);
  const child = await new Database({ ...rest, ...where, path, name, sync, plugins });
  const origin = parent.nodeId;
  const carrier = carrierOf(parent, child, carried, isCarrying);
  let forkedAt = null;
  try {
    if (from !== null) {
      // At a tag, or at any version the parent's log can still give exactly.
      const view = typeof from.tag === 'string' ? parent.at(from.tag) : parent.atVersion(from.at);
      await join(child, (cursor) => view.snapshot({ cursor }), origin, carrier);
      await child.adoptVector(view.vector, { from: origin, proofs: await parent[SOURCE].proofsOf(view.vector) });
      const tag = typeof from.tag === 'string' ? from.tag : null;
      forkedAt = { eventId: view.eventId, vector: view.vector, ts: view.ts, tag, at: tag === null ? from.at : null };
    } else {
      // The parent's position before paging; what lands while the pages go
      // out is caught up as ops, so the branch stands at one cut.
      const { vector } = parent.log.landed();
      await join(child, (cursor) => parent.snapshot({ cursor }), origin, carrier);
      await child.adoptVector(vector, { from: origin, proofs: await parent[SOURCE].proofsOf(vector) });
      forkedAt = { ...parent.log.landed(), ts: parent.log.latestTs, tag: null, at: null };
      await handOver(parent, child, carrier);
    }
    const { missing } = await carrier.told();
    // Counted whole and named in part: a fork of a large store without its bytes named every one, in a file read whole.
    const told = { count: missing.length, sample: missing.slice(0, MAX_NAMED) };
    const info = { format: FORMAT, parent: origin, forkedAt, createdAt: Date.now(), missing: told };
    await child[DB].kv.put('', FILE, JSON.stringify(info), { atomic: true });
  } catch (error) {
    // Nothing half-made stays: a retry opens a new identity, not this one.
    await sweep(child).catch(() => {});
    throw error;
  }
  return child;
};

/** `{ parent, forkedAt, createdAt, missing }` of a storage opened on a branch's directory, or null for one that is no branch. */
const branchInfo = async (storage) => {
  if (!isStorage(storage) || typeof storage.path !== 'string') throw new ArgumentError('branchInfo() takes a storage');
  const text = await storage[DB].kv.get('', FILE);
  if (text === null) return null;
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new SyncomError(`${FILE} is unreadable`, { code: 'ALX_ERR_CORRUPT', cause: error });
  }
  if (!parsed || parsed.format !== FORMAT || typeof parsed.parent !== 'string' || !isPlainObject(parsed.missing)) {
    throw new SyncomError(`${FILE} is not a branch file`, { code: 'ALX_ERR_CORRUPT' });
  }
  const { parent, forkedAt, createdAt, missing } = parsed;
  return { parent, forkedAt, createdAt, missing };
};

// Closes a storage and removes its files — every store of the engine's
// database at its path, the tags' included (the engine knows its layout;
// the files engine empties every directory, `branch.json` last, so a sweep
// cut short leaves a directory `drop()` still takes). Closed first —
// whatever else fails — so its lock goes with it.
const sweep = async (storage) => {
  const { engine, path } = storage;
  await storage.close();
  await engine.remove(path);
};

/**
 * Closes a branch and removes its files — every file of the known layout,
 * the tags' included; the empty directories stay (no backend has rmdir).
 * A storage that is no branch (no `branch.json`) is refused: this is the
 * one call that deletes data, and it takes only what `branch()` made.
 */
const drop = async (storage) => {
  if (!isStorage(storage) || typeof storage.path !== 'string') throw new ArgumentError('drop() takes a storage');
  if ((await branchInfo(storage)) === null) {
    throw new ArgumentError(`drop() takes a branch: ${storage.path} holds no ${FILE}`);
  }
  await sweep(storage);
};

module.exports = { merge, branch, branchInfo, drop };
