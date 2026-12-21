'use strict';

// The reservations of the unique keys the storage checks (`unique: 'storage'`, a key's `check`), kept in step with
// the keys a database's collections name: which keys are reserved (`reservedKeys`), and the marker of the keys the
// engine holds reservations of moved to them — a key new to it backfilled from the catalog, one it names no longer
// dropped (`syncReservations`). The reservations of a WRITE are EntryStore's, in the landing's write set
// (src/entries.js `#reserve`); this is what runs at the open and at a change of the collections. Database hands in
// what it works over (`state`: the engine's database, the catalog, the keys, how conflicts are told) — nothing here
// reaches the facade. Requires engine.js, named-lock.js and errors.js only.

const { kvNamespace } = require('./engine.js');
const { acquireNamed } = require('./named-lock.js');
const { SyncomError, ArgumentError } = require('./errors.js');

// The kv namespace of the marker of the keys reserved (`keys.json`: the `[entity, key]` pairs), and the page a
// backfill writes reservations in.
const UNIQUES = 'uniques';
const RESERVED_FILE = 'keys.json';
const RESERVE_PAGE = 500;
// How long an open waits for another instance to move the marker, where the database's lock says no `timeout`.
const UNIQUES_TIMEOUT = 60 * 1000;

// The unique keys of `entities` the storage keeps reservations of, by collection — a key's own `check`, else the
// database's `unique` (`fallback`) — refused (`label`) where the engine keeps none (`hasUniques`).
const reservedKeys = (entities, label, { isMany, fallback, hasUniques, engine }) => {
  const byType = new Map();
  if (entities === null) return byType;
  for (const def of entities.values()) {
    const keys = [];
    for (let k = 0; k < def.unique.length; k++) {
      // Several writers: a key the catalog alone checks is checked by nobody — each instance has a catalog of its own.
      if (isMany && def.checks?.[k] === 'catalog') {
        const key = def.unique[k].join(',');
        throw new ArgumentError(
          `${label}: ${def.name}'s unique key ${key} is checked by the storage alone under writers: 'many' (check: 'catalog')`,
        );
      }
      if ((def.checks?.[k] ?? fallback) === 'storage') {
        keys.push({ name: def.unique[k].join(','), fields: def.unique[k] });
      }
    }
    if (keys.length > 0) byType.set(def.name, keys);
  }
  if (byType.size > 0 && !hasUniques) {
    throw new ArgumentError(
      `${label}: the ${engine} engine keeps no reservations (capabilities.uniques): ` +
        "a unique key is checked by the catalog over it (check: 'catalog')",
    );
  }
  return byType;
};

// The marker of the keys reserved, read: `[entity, key]` pairs — a text that is none fails the open with a code
// (it was a bare SyntaxError, naming nothing).
const markedKeys = (raw, path) => {
  let pairs = null;
  try {
    pairs = JSON.parse(raw);
  } catch (cause) {
    pairs = cause;
  }
  if (Array.isArray(pairs)) return pairs;
  throw new SyncomError(`Database at ${path}: the marker of its reserved keys does not read`, {
    code: 'ALX_ERR_CORRUPT',
    key: `${UNIQUES}/${RESERVED_FILE}`,
    cause: pairs instanceof Error ? pairs : undefined,
  });
};

// What the marker lacks of the keys this instance checks (`added`), what it names beyond them (`dropped`, none
// where `canDrop` is false) and the keys it is to name; null where it is in step.
const reservationMoves = async (state, canDrop) => {
  const marked = new Map();
  const raw = await kvNamespace(state.db.kv, UNIQUES).get(RESERVED_FILE);
  if (raw !== null) {
    for (const pair of markedKeys(raw, state.path)) marked.set(`${pair[0]}\0${pair[1]}`, pair);
  }
  const wanted = new Map();
  for (const type of state.keys.keys()) {
    const keys = state.keys.get(type);
    for (let k = 0; k < keys.length; k++) {
      wanted.set(`${type}\0${keys[k].name}`, [type, keys[k].name, keys[k].fields]);
    }
  }
  const dropped = [];
  const reserved = [];
  for (const id of marked.keys()) {
    const pair = marked.get(id);
    if (wanted.has(id)) continue;
    if (canDrop) dropped.push([pair[0], pair[1]]);
    else reserved.push([pair[0], pair[1]]);
  }
  const added = [];
  for (const id of wanted.keys()) {
    if (!marked.has(id)) added.push(wanted.get(id));
  }
  if (dropped.length === 0 && added.length === 0) return null;
  for (const key of wanted.values()) reserved.push([key[0], key[1]]);
  return { dropped, added, reserved };
};

// How many duplicates one backfill says a line of: the rest are counted (`unsaid` on its `uniques.backfill`) — a key
// added over a collection of 1 000 values two records hold was 1 000 lines of warn.
const DUPLICATES_SAID = 32;

// One key's reservations made from the catalog, a page a write set.
const backfill = async (state, type, name, fields) => {
  let put = [];
  let duplicates = 0;
  const holdings = state.catalog.holdings(type, name);
  for (const value of holdings.keys()) {
    const holders = holdings.get(value);
    let least = null;
    for (const sid of holders) {
      if (least === null || sid < least) least = sid;
    }
    put.push([type, name, value, least]);
    for (const other of holders) {
      if (other === least) continue;
      // Said three ways: no listener can be on the database yet at its open, where most backfills run — the
      // log record (never the value) and the count are what an operator has of a duplicate found then.
      duplicates++;
      if (duplicates <= DUPLICATES_SAID) {
        state.logger.warn({ event: 'uniques.duplicate', entity: type, key: name, sid: other, other: least });
      }
      state.conflict({ kind: 'unique', entity: type, fields, sid: other, other: least, op: null });
    }
    if (put.length === RESERVE_PAGE) {
      await state.db.write({ uniques: { put } });
      put = [];
    }
  }
  if (put.length > 0) await state.db.write({ uniques: { put } });
  const unsaid = Math.max(0, duplicates - DUPLICATES_SAID);
  state.logger.info({ event: 'uniques.backfill', entity: type, key: name, values: holdings.size, duplicates, unsaid });
};

const moveReservations = async (state, { dropped, added, reserved }) => {
  if (dropped.length > 0) await state.db.write({ uniques: { drop: dropped } });
  for (let i = 0; i < added.length; i++) await backfill(state, added[i][0], added[i][1], added[i][2]);
  await state.db.write({ kv: { put: [[UNIQUES, RESERVED_FILE, JSON.stringify(reserved), { atomic: true }]] } });
};

// The reservations in step with the keys the storage checks: a key checked now and not in the marker is
// BACKFILLED from the catalog, a page a write set — the smallest sid among each value's holders, every other one
// told once as `conflict`; a key in the marker no longer checked is dropped; then the marker is written. The
// writer's, at the open (after the replay: the catalog is whole) and at a change of the collections.
//
// Several writers: the marker is the database's, and every instance has a schema of its own while a deploy rolls —
// so an open only ADDS keys (`canDrop` false: the marker keeps every key some instance checks; an instance whose
// schema lacked a key once dropped every reservation of it, and the next backfilled them all again), a key is
// dropped by the maintenance leader alone, at a change of its collections, and one instance at a time moves the
// marker (the named lock `@uniques`, taken only where there is something to move).
const syncReservations = async (state, canDrop) => {
  if (state.db.capabilities.uniques !== true) return;
  const moves = await reservationMoves(state, canDrop);
  if (moves === null) return;
  if (!state.isMany) return void (await moveReservations(state, moves));
  const lock = state.lock ?? {};
  // Waited for as the database's own lock is: for its `timeout` (60 s by default) and its `signal` — no bound once,
  // and an open over a medium where the lock's holder hung waited with no end.
  const held = await acquireNamed({
    db: state.root,
    path: state.path,
    name: '@uniques',
    mode: 'wait',
    staleAfter: lock.staleAfter,
    poll: lock.poll,
    timeout: lock.timeout ?? UNIQUES_TIMEOUT,
    signal: lock.signal ?? null,
  });
  try {
    // Read again under the lock: another instance may have moved the marker while this one waited.
    const fresh = await reservationMoves(state, canDrop);
    if (fresh !== null) await moveReservations(state, fresh);
  } finally {
    await held.release().catch((cause) => state.logger.warn({ event: 'uniques.sync.failed', err: cause }));
  }
};

module.exports = { reservedKeys, syncReservations };
