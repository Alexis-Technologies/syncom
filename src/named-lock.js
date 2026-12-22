'use strict';

// A named lock of a database (src/locks/locks.js, and the core's own once it needs one): one holder of a name at a
// time among every instance over the medium — Web Locks in a browser (`syncom:lock:` and `[path, name]` as JSON,
// lost only to another context's `steal`: webLock's `onLost`), the engine's own where it has one (`db.mutex`, MongoDB's lease over `{ p, name }`), else the `locks`
// kv namespace held as the database's lock is (src/lock.js `acquireKey`: the lock `<name>`, a claim on one
// incarnation of it `<name>~takeover~<id>`, a holder's beat `<name>~<id>~beat` — a lease beaten every third of
// `staleAfter`, stale by its process or by its beat, taken again under the claim on its own incarnation past two
// thirds, lost only where the lock or that claim is another opener's). Every grant hands a FENCING TOKEN above every
// one before: the engine's generation, or the
// count `<name>~gen` the holder moves once it holds the lock (`countGrant`: one up, or the clock in ms where that is
// more) — the lock read again after it, so an opener that paused past its lease since it made the lock hands out
// nothing. A name is a sid's class (`isLockName`: letters, digits,
// `_ @ - .`, 128 at most, no leading `.` — a kv key and a file name on every platform, as a sid is): `~` is in none,
// so the derived keys never meet a name. A grant also names its HOLDER as the medium knows it (`holder`: the engine's
// own word from `db.mutex`, `{ name, id }` of the kv lease, null under Web Locks, which never lapse): what a slot's
// handle is opened with (src/slot.js), so the medium refuses a write of a holder it no longer knows. Requires lock.js, engine.js, errors.js, sleep.js and sid.js only.

const { SyncomError } = require('./errors.js');
const { kvNamespace } = require('./engine.js');
const {
  LOCKS_NAMESPACE,
  WAITS_NAMESPACE,
  DEFAULT_STALE,
  parseLock,
  webLocks,
  webLock,
  unsupported,
  peekKey,
  webHeld,
  acquireKey,
} = require('./lock.js');
const { sleep } = require('./sleep.js');
const { isRecordSid } = require('./sid.js');

// The Web Locks name of a named lock: `syncom:lock:` and `[path, name]` as JSON.
const WEB_PREFIX = 'syncom:lock:';

// A name's count of grants, beside its lock.
const GEN_SUFFIX = '~gen';
// How long the count of a name nobody asks for is kept: a week.
const GEN_KEEP = 7 * 24 * 60 * 60 * 1000;
// How many polls apart a wait that may last for good comes to ask (`isPatient`); a slot's wait the same.
const PATIENT_POLLS = 20;
const NOOP = () => {};
// The wait for the clock to pass the lock's making is bounded: a clock set back spun here for as long as it went back
// (the token is `last + 1` past it all the same).
const MAX_TICK_WAIT = 50;

/** Whether `value` names a lock: a sid's class. */
const isLockName = (value) => isRecordSid(value);

// A named lock's keys in the `locks` namespace: the lock by its name, the rest after a `~`, which no name holds.
const namedKeys = (name) => ({
  lock: name,
  claimOf: (key, id) => `${key}~takeover~${id}`,
  beat: (id) => `${name}~${id}~beat`,
  gen: `${name}${GEN_SUFFIX}`,
});

const namedErrors = (path, name) => {
  const held = (why, holder, reason) =>
    new SyncomError(`Lock ${name} of ${path} ${why}`, {
      code: 'ALX_ERR_LOCKED',
      path,
      lock: name,
      // Who holds it, where the medium says (a lease's body: `{ pid, host, since, ttl }`), and why where it is not a
      // holder's (`busy`: MongoDB's take ran out of its time behind a transaction).
      holder: holder ?? undefined,
      reason: reason ?? undefined,
    });
  return {
    held: (holder) => held('is held by another instance', holder),
    still: (ms, holder, reason) => held(`is still held after ${ms} ms`, holder, reason),
    lost: (at, reason, cause) => {
      const why = reason === 'taken' ? 'taken by another instance' : 'not renewed in time';
      return new SyncomError(`Lock ${name} of ${at} was ${why}`, {
        code: 'ALX_ERR_LOCK_LOST',
        path: at,
        lock: name,
        reason,
        cause,
      });
    },
  };
};

// The holder's fencing token: the larger of one above the name's last and this clock in ms, kept as `{ gen, at }`
// (`at`: when, for the sweep of names long unused). Only a holder writes it — and the kv has no compare-and-set, so
// a holder whose write stalled past its lease lays its old number over the newer ones: a count alone then handed the
// next holder a token handed out before, and began again at 1 where a name's count was gone. The clock is what a
// stale count cannot take back — read a tick past `made`, when this holder had its lock: every holder before it
// counted before that, so its clock reads above theirs, never the same millisecond's (a hold, a release and the next
// grant fit in one over a fast medium). A millisecond at most, at a grant. Under Web Locks nothing is lost and no
// count is laid late: `made` is 0.
const countGrant = async (store, key, made, signal) => {
  for (let waited = 0; Date.now() <= made && waited < MAX_TICK_WAIT; waited++) {
    if (signal?.aborted) throw signal.reason;
    await sleep(1, signal);
  }
  const counted = parseLock(await store.get(key));
  const last = Number.isSafeInteger(counted?.gen) && counted.gen > 0 ? counted.gen : 0;
  const at = Date.now();
  const token = Math.max(last + 1, at);
  await store.put(key, JSON.stringify({ gen: token, at }));
  return token;
};

// A grant over the kv lease: its holder as the medium names it — the lock's name and its owner's id.
const kvGrant = (name, token, lease) => ({
  name,
  token,
  holder: Object.freeze({ name, id: lease.id }),
  // Whose it was, where a stale lock was taken over (`{ pid, host, since, ttl }`).
  replaced: lease.replaced ?? null,
  get expiresAt() {
    return lease.expiresAt;
  },
  subscribe: (listener) => lease.subscribe(listener),
  release: () => lease.release(),
});

// A grant over the engine's own lock: its token and its holder the engine's word.
const mutexGrant = (name, held) => ({
  name,
  token: held.token,
  holder: held.holder ?? null,
  replaced: held.replaced ?? null,
  get expiresAt() {
    return held.expiresAt ?? null;
  },
  // Its renewals told where the engine's mutex tells them (MongoDB's lease): `late`, `renewed` — a slot's lease said
  // nothing until it was lost.
  subscribe: (listener) => (typeof held.subscribe === 'function' ? held.subscribe(listener) : NOOP),
  release: () => held.release(),
});

// The named locks of `path` Web Locks holds whose name begins with `prefix`.
const webNames = async (locks, path, prefix) => {
  const names = [];
  const held = await webHeld(locks);
  for (let i = 0; i < held.length; i++) {
    if (!held[i].startsWith(WEB_PREFIX)) continue;
    let pair = null;
    try {
      pair = JSON.parse(held[i].slice(WEB_PREFIX.length));
    } catch {
      continue;
    }
    if (Array.isArray(pair) && pair[0] === path && typeof pair[1] === 'string' && pair[1].startsWith(prefix)) {
      names.push(pair[1]);
    }
  }
  return names;
};

/**
 * The named locks of the database at `path` a live holder holds now whose name begins with `prefix` — read, none
 * taken: Web Locks asked in a browser, the engine's own word where it holds named locks itself (`db.held`), else the
 * `locks` kv namespace, each lock judged as an opener would judge it. An engine that holds named locks and cannot
 * say which is refused (ALX_ERR_LOCK_UNSUPPORTED): none read is not none held.
 */
const heldNames = async ({ db, path, prefix, staleAfter = DEFAULT_STALE }) => {
  const locks = webLocks();
  if (locks !== null) return webNames(locks, path, prefix);
  if (typeof db.held === 'function') return (await db.held(prefix)).names;
  if (typeof db.mutex === 'function') {
    throw unsupported(`Database at ${path}: its engine holds named locks and cannot say which are held`, { path });
  }
  const store = kvNamespace(db.kv, LOCKS_NAMESPACE);
  const keys = await store.list();
  const names = [];
  for (let i = 0; i < keys.length; i++) {
    const name = keys[i];
    // A derived key (`<name>~…`) is a lock's own; a name holds no `~`.
    if (name.indexOf('~') !== -1 || !name.startsWith(prefix)) continue;
    if (await peekKey({ store, keys: namedKeys(name), staleAfter })) names.push(name);
  }
  return names;
};

/**
 * The counts of the names nobody asked for in `keep` ms taken out of the `locks` kv namespace: `{ removed, listed }`
 * — how many went, and how many keys the namespace held (what the next sweep waits for: src/locks/locks.js). A name
 * asked for once left its count (`<name>~gen`) for good — a key, a file of the files engine, a name. A count whose
 * name is locked now stays, and so does one counted lately. The kv has no compare-and-set, so a count laid this
 * very moment may go with it: the next grant of its name is the clock's, above it all the same (`countGrant`). An
 * engine that holds named locks itself keeps no counts here.
 */
const sweepCounts = async ({ db, keep = GEN_KEEP }) => {
  if (typeof db.mutex === 'function') return { removed: 0, listed: 0 };
  const store = kvNamespace(db.kv, LOCKS_NAMESPACE);
  const keys = await store.list();
  const locked = new Set();
  for (let i = 0; i < keys.length; i++) if (keys[i].indexOf('~') === -1) locked.add(keys[i]);
  const before = Date.now() - keep;
  let removed = 0;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (!key.endsWith(GEN_SUFFIX) || locked.has(key.slice(0, -GEN_SUFFIX.length))) continue;
    const counted = parseLock(await store.get(key));
    // A count that says no time is no count of this build's: as old as any.
    if (typeof counted?.at === 'number' && counted.at > before) continue;
    await store.remove(key);
    removed++;
  }
  return { removed, listed: keys.length };
};

const letGo = async (lease) => {
  try {
    await lease.release();
  } catch {
    // Let go of as well as the medium allows: the lock is stale once its beats stop.
  }
};

/**
 * One named lock of the database at `path`, over `db` (an engine's database): `{ name, token, expiresAt, release() }`.
 * Web Locks in a browser (`syncom:lock:` and `[path, name]` as JSON), the engine's own (`db.mutex`, MongoDB), else
 * the `locks` namespace of its kv as the database's lock is held (an exclusive `create` needed). `token` is above
 * every one granted of the name before (the engine's generation, or the namespace's count: one up, or the clock in
 * ms where that is more): a fencing token. `onLost(error)` hears
 * once that a held lock went (ALX_ERR_LOCK_LOST); `mode`, `timeout` and `signal` as the open's. `isGated` says the
 * medium asks the lock's holder before every write of it (a slot): a kv lease whose store fails is then late, never
 * lost — where nothing asks, it is lost before its lock lapses. `isQueued: false` leaves the line of the name's
 * waiters out (a slot: tried, the next one tried, never waited for in turn). `isPatient` is a wait that may last for
 * good (the maintenance's, while another instance leads): asked twice as far apart each time, up to twenty polls.
 */
const acquireNamed = async ({
  db,
  path,
  name,
  mode = 'wait',
  staleAfter = DEFAULT_STALE,
  poll = 100,
  timeout = Infinity,
  signal = null,
  onLost = null,
  isGated = false,
  isQueued = true,
  isPatient = false,
}) => {
  const errors = namedErrors(path, name);
  // A wait that may last for good asks less and less often: up to twenty polls apart, never slower than a third of
  // the lease.
  const maxPoll = isPatient ? Math.min(staleAfter / 3, PATIENT_POLLS * poll) : poll;
  const store = kvNamespace(db.kv, LOCKS_NAMESPACE);
  const keys = namedKeys(name);
  const locks = webLocks();
  if (locks !== null) {
    const id = `${WEB_PREFIX}${JSON.stringify([path, name])}`;
    const taken = (cause) => onLost?.(errors.lost(path, 'taken', cause));
    const lock = await webLock(locks, id, mode, timeout, signal, () => errors.still(timeout), taken);
    if (lock === null) throw errors.held();
    try {
      const token = await countGrant(store, keys.gen, 0, signal);
      return { name, token, holder: null, expiresAt: null, release: () => lock.release() };
    } catch (error) {
      await letGo(lock);
      throw error;
    }
  }
  if (typeof db.mutex === 'function') {
    const asked = { mode, staleAfter, poll, timeout, signal, onLost, queue: isQueued, maxPoll };
    return mutexGrant(name, await db.mutex(name, asked));
  }
  if (typeof store.create !== 'function') {
    throw unsupported(`Lock ${name} of ${path} cannot be held: its backend has no exclusive create`, {
      path,
      lock: name,
    });
  }
  const deadlineMs = Number.isFinite(timeout) ? Date.now() + timeout : Infinity;
  // A wait given up says the time its caller asked for — never what was left of it when the key was asked, a
  // millisecond or more short of that.
  const asked = { ...errors, still: (ms, holder) => errors.still(timeout, holder) };
  for (;;) {
    const left = Number.isFinite(deadlineMs) ? Math.max(0, deadlineMs - Date.now()) : Infinity;
    const lease = await acquireKey({
      store,
      keys,
      path,
      mode,
      staleAfter,
      poll,
      timeout: left,
      signal,
      onLost,
      errors: asked,
      isGated,
      maxPoll,
      // Those who wait for a name stand in line for it: first come first served among the instances.
      queue: isQueued ? { store: kvNamespace(db.kv, WAITS_NAMESPACE), name } : null,
    });
    let token = 0;
    let isStill = false;
    try {
      token = await countGrant(store, keys.gen, Date.now(), signal);
      // Still this opener's once counted: one that paused past its lease since it made the lock hands out nothing.
      // Read inside the `try`: a read that failed rejected the request and left the lease beating for good — the
      // name held by nobody's request, LOCKED to every other, after a reopen too.
      isStill = parseLock(await store.get(keys.lock))?.id === lease.id;
    } catch (error) {
      await letGo(lease);
      throw error;
    }
    if (isStill) return kvGrant(name, token, lease);
    await letGo(lease);
    if (mode === 'fail') throw errors.held();
    if (Date.now() >= deadlineMs) throw errors.still(timeout);
  }
};

module.exports = { PATIENT_POLLS, isLockName, namedErrors, heldNames, sweepCounts, acquireNamed };
