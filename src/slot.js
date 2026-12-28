'use strict';

// A slot: an instance's own node within a database several instances write at once (`createDatabase({ writers:
// 'many' })`). Slot `<name>` is held by the named lock `@slot.<name>` (src/named-lock.js: the engine's `mutex`, a
// lease on the server's clock) — the explicit `instance`, or the first free of `slots` (`0`, `1`, …). What is one
// NODE's lives under the slot, so each instance has its own identity (`node.json`: its origin, its keys), its own
// op log (the engine opens the log per slot: `engine.open(path, { slot })`), its own seqs, chain and cursor: the
// kv namespaces of a node (`NODE_NAMESPACES`) are read and written as `~<slot>` and `~<slot>/<ns>` through the view
// `slotView` lays over the engine's database — the store calls, a write set's kv member, and the kv of the rest of a
// landing that rides with a log group (`with`, src/log.js). What is the DATABASE's is shared by every slot:
// records, pieces, the catalog's rows, reservations, tombstones, locks, the pipelines' and connectors'
// checkpoints, uploads, blobs. The slot's handle is opened with the lock's `holder` (`open(path, { slot, holder })`):
// the MEDIUM refuses a write of a holder it no longer knows (ALX_ERR_LEASE_LOST) — a holder that paused past its
// lease would otherwise write on under the origin the next holder has, one op over the other in the slot's log.
// Requires named-lock.js, lock.js, concurrent.js, errors.js and sleep.js only.

const { PATIENT_POLLS, acquireNamed, heldNames } = require('./named-lock.js');
const { DEFAULT_STALE } = require('./lock.js');
const { sleep } = require('./sleep.js');
const { SyncomError } = require('./errors.js');
const { WRITERS_FILE, isMarkedMany } = require('./concurrent.js');

// The named lock a slot is held by: `@slot.<name>`.
const SLOT_LOCKS = '@slot.';
// A slot's node, said in the database's root namespace: `slot.<name>.json`, `{ origin }` — written by the slot's
// holder once its identity is read. Every instance reads them: an op that names a sibling slot's origin is the
// database's own, however it came back (src/replication/apply.js `admit`).
const SLOT_FILE = 'slot.';
const SLOT_SUFFIX = '.json';
// How many slot files an open reads at once.
const SLOT_READS = 32;

/** The key of the root namespace that says which node slot `slot` is. */
const slotFile = (slot) => `${SLOT_FILE}${slot}${SLOT_SUFFIX}`;

// The origin a slot's file names, or null for a text that names none.
const originOf = (text) => {
  try {
    const origin = JSON.parse(text)?.origin ?? null;
    return typeof origin === 'string' ? origin : null;
  } catch {
    return null;
  }
};

/**
 * Every slot the database's root namespace names, by name — its origin (the slot's node) — a Map: the slot files
 * listed by their prefix and read `SLOT_READS` at a time. An open read the root's every key and then each slot's
 * file one after another, a round trip a slot (301 instance names, 301 of them).
 */
const slotNames = async (db) => {
  const keys = await db.kv.list('', { prefix: SLOT_FILE });
  const files = [];
  for (let i = 0; i < keys.length; i++) {
    if (keys[i].startsWith(SLOT_FILE) && keys[i].endsWith(SLOT_SUFFIX)) files.push(keys[i]);
  }
  const out = new Map();
  for (let at = 0; at < files.length; at += SLOT_READS) {
    const page = files.slice(at, at + SLOT_READS);
    const reads = [];
    for (let i = 0; i < page.length; i++) reads.push(db.kv.get('', page[i]));
    const texts = await Promise.all(reads);
    for (let i = 0; i < page.length; i++) {
      const origin = originOf(texts[i]);
      if (origin !== null) out.set(page[i].slice(SLOT_FILE.length, -SLOT_SUFFIX.length), origin);
    }
  }
  return out;
};

/** The origins of every slot the database's root namespace names, added to `origins` (a Set). */
const readOrigins = async (db, origins) => {
  for (const origin of (await slotNames(db)).values()) origins.add(origin);
  return origins;
};

/** The slots of the database at `path` a live instance holds now, by name — read, none taken (`heldNames`). */
const heldSlots = async ({ db, path, staleAfter }) => {
  const names = await heldNames({ db, path, prefix: SLOT_LOCKS, staleAfter });
  const slots = [];
  for (let i = 0; i < names.length; i++) slots.push(names[i].slice(SLOT_LOCKS.length));
  return slots;
};

/**
 * A database several instances write, taken as one writer's (an open with `writers: 'one'`, a drop): refused while a
 * live instance holds a slot (ALX_ERR_LOCKED naming the slot's lock) — read, never taken. Asked BEFORE any lock of the
 * database and again under it: the engine's lease is what fences every slot over MongoDB, and taken to look it fenced
 * the instances it then refused to drop. `where` says the database (`Database at <path>`, or its name).
 */
const refuseHeldSlots = async ({ db, path, where = `Database at ${path}`, staleAfter }) => {
  const slots = await heldSlots({ db, path, staleAfter });
  if (slots.length === 0) return;
  throw new SyncomError(`${where}: slot ${slots[0]} is held by another instance`, {
    code: 'ALX_ERR_LOCKED',
    path,
    lock: `${SLOT_LOCKS}${slots[0]}`,
  });
};

// The kv namespaces that are a node's: its identity and name (the root), its keys, the proofs of its log, its
// shared log's cursor, its local documents, the peers it knows.
const NODE_NAMESPACES = new Set(['', 'keys', 'proofs', 'shared', 'local', 'remote']);
// Its chain is its own too — the chain's index (`.blockchain.json`, src/chain/chain.js) — over blocks every slot
// shares: a block is named by its hash, and a record another slot wrote is verified against that slot's block.
const CHAIN = 'blockchain';
const CHAIN_INDEX = '.blockchain.json';

/** The namespace `ns` (of key `key`) of slot `slot` as the engine keeps it. */
const nodeNamespace = (slot, ns, key = null) => {
  const isNode = NODE_NAMESPACES.has(ns) || (ns === CHAIN && key === CHAIN_INDEX);
  if (!isNode) return ns;
  return ns === '' ? `~${slot}` : `~${slot}/${ns}`;
};

// A write set's kv member with the node's namespaces laid under the slot; the set itself otherwise as it is.
const kvOf = (kv, slot) => {
  if (kv === undefined || kv === null) return kv;
  const out = {};
  if (kv.put !== undefined) {
    out.put = [];
    for (let i = 0; i < kv.put.length; i++) {
      const put = kv.put[i];
      const moved = [nodeNamespace(slot, put[0], put[1]), put[1], put[2]];
      if (put.length > 3) moved.push(put[3]);
      out.put.push(moved);
    }
  }
  if (kv.remove !== undefined) {
    out.remove = [];
    for (let i = 0; i < kv.remove.length; i++) {
      const removal = kv.remove[i];
      out.remove.push([nodeNamespace(slot, removal[0], removal[1]), removal[1]]);
    }
  }
  return out;
};

const batchOf = (batch, slot) => (batch?.kv === undefined ? batch : { ...batch, kv: kvOf(batch.kv, slot) });

/**
 * The engine's database as slot `slot` sees it: the node's kv namespaces its own, the rest of the database shared.
 * `log` is the handle's (the engine opened it per slot); the rest of a landing that rides with a log group has its
 * kv laid under the slot too.
 */
const slotView = (db, slot) => {
  const kv = {
    get: (ns, key) => db.kv.get(nodeNamespace(slot, ns, key), key),
    has: (ns, key) => db.kv.has(nodeNamespace(slot, ns, key), key),
    list: (ns, options) => db.kv.list(nodeNamespace(slot, ns), options),
    put: (ns, key, value, options) => db.kv.put(nodeNamespace(slot, ns, key), key, value, options),
    remove: (ns, key) => db.kv.remove(nodeNamespace(slot, ns, key), key),
  };
  if (typeof db.kv.create === 'function') {
    kv.create = (ns, key, value) => db.kv.create(nodeNamespace(slot, ns, key), key, value);
  }
  const log = Object.create(db.log);
  log.append = (entries, headers, options) =>
    db.log.append(
      entries,
      headers,
      options?.with === undefined ? options : { ...options, with: batchOf(options.with, slot) },
    );
  const view = { ...db, kv, log, write: (batch) => db.write(batchOf(batch, slot)), close: () => db.close() };
  return Object.freeze(view);
};

/**
 * A slot of the database at `path`, held: `{ slot, lock }` — `instance` named (its lock `@slot.<instance>`), else the
 * first free of `slots`. Every slot held: `ALX_ERR_LOCKED` at once under `mode: 'fail'`, tried again every `poll` ms
 * for `timeout` ms under `'wait'` — a wait `signal` cuts short with its reason. `onLost(error)` hears once that the
 * slot went (ALX_ERR_LOCK_LOST).
 */
const acquireSlot = async (given) => {
  const { db, path, instance, slots, mode, staleAfter, poll = 100, timeout = Infinity, signal = null, onLost } = given;
  const names = [];
  if (instance !== null) names.push(instance);
  else for (let k = 0; k < slots; k++) names.push(`${k}`);
  const deadlineMs = Number.isFinite(timeout) ? Date.now() + timeout : Infinity;
  // How far apart a wait for a slot asks: twice as far each round, up to twenty polls (a third of the lease at most).
  const farthest = Math.min((staleAfter ?? DEFAULT_STALE) / 3, PATIENT_POLLS * poll);
  let apart = poll;
  // Who holds the slot an instance named, as its last try read it: what the refusal names.
  let holder = null;
  for (;;) {
    if (signal?.aborted) throw signal.reason;
    // Where the engine says which names are held (MongoDB: one read), only the free slots are tried: slot K once
    // cost K tries that failed. A slot named is tried itself, which reads its holder.
    const isListed = names.length > 1 && typeof db.held === 'function';
    const taken = isListed ? new Set((await db.held(SLOT_LOCKS)).names) : null;
    for (let i = 0; i < names.length; i++) {
      if (taken !== null && taken.has(`${SLOT_LOCKS}${names[i]}`)) continue;
      try {
        const lock = await acquireNamed({
          db,
          path,
          name: `${SLOT_LOCKS}${names[i]}`,
          mode: 'fail',
          staleAfter,
          poll,
          signal,
          onLost,
          // The medium asks the slot's holder at every write (`open(path, { slot, holder })`).
          isGated: true,
          // A slot is tried and the next one after it: nobody stands in line for one.
          isQueued: false,
        });
        return { slot: names[i], lock };
      } catch (error) {
        if (error?.code !== 'ALX_ERR_LOCKED') throw error;
        holder = error.holder ?? holder;
      }
    }
    if (mode !== 'wait' || Date.now() >= deadlineMs) {
      const which = instance === null ? `every one of its ${slots} slots` : `slot ${instance}`;
      // The holder of the slot named (`{ pid, host, since, ttl }` where the medium says); of many, none is THE one.
      const fields = { code: 'ALX_ERR_LOCKED', path, holder: instance === null ? undefined : (holder ?? undefined) };
      throw new SyncomError(`Database at ${path}: ${which} held by another instance`, fields);
    }
    // Jittered, so instances waiting for a slot do not ask in step; never past the deadline, cut short by the signal.
    await sleep(Math.min(apart * (0.75 + Math.random() / 2), deadlineMs - Date.now()), signal);
    apart = Math.min(apart * 2, farthest);
  }
};

module.exports = {
  WRITERS_FILE,
  isMarkedMany,
  slotFile,
  slotNames,
  readOrigins,
  heldSlots,
  refuseHeldSlots,
  slotView,
  acquireSlot,
};
