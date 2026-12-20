'use strict';

// A named lock of a database (src/locks/locks.js, and the core's own once it needs one): one holder of a name at a
// time among every instance over the medium — Web Locks in a browser (`syncom:lock:` and `[path, name]` as JSON,
// never lost), the engine's own where it has one (`db.mutex`, MongoDB's lease over `{ p, name }`), else the `locks`
// kv namespace held as the database's lock is (src/lock.js `acquireKey`: the lock `<name>`, its guard
// `<name>~takeover`, a holder's beat `<name>~<id>~beat` — a lease beaten every third of `staleAfter`, stale by its
// process or by its beat, taken again under the guard past two thirds, lost only where the lock or the guard is
// another opener's). Every grant hands a FENCING TOKEN above every one before: the engine's generation, or the
// count `<name>~gen` the holder bumps once it holds the lock — the lock read again after it, so an opener that paused
// past its lease since it made the lock hands out nothing. A name is a sid's class (`isLockName`: letters, digits,
// `_ @ - .`, 128 at most, no leading `.` — a kv key and a file name on every platform, as a sid is): `~` is in none,
// so the derived keys never meet a name. A grant also names its HOLDER as the medium knows it (`holder`: the engine's
// own word from `db.mutex`, `{ name, id }` of the kv lease, null under Web Locks, which are never lost): what a slot's
// handle is opened with (src/slot.js), so the medium refuses a write of a holder it no longer knows. Requires
// lock.js, engine.js and errors.js only.

const { SyncomError } = require('./errors.js');
const { kvNamespace } = require('./engine.js');
const { LOCKS_NAMESPACE, DEFAULT_STALE, parseLock, webLocks, webLock, unsupported, acquireKey } = require('./lock.js');

const LOCK_NAME = /^[A-Za-z0-9_@-][A-Za-z0-9._@-]{0,127}$/;

/** Whether `value` names a lock: a sid's class. */
const isLockName = (value) => typeof value === 'string' && LOCK_NAME.test(value);

// A named lock's keys in the `locks` namespace: the lock by its name, the rest after a `~`, which no name holds.
const namedKeys = (name) => ({
  lock: name,
  guard: `${name}~takeover`,
  beat: (id) => `${name}~${id}~beat`,
  gen: `${name}~gen`,
});

const namedErrors = (path, name) => {
  const held = (why) => new SyncomError(`Lock ${name} of ${path} ${why}`, { code: 'ALX_ERR_LOCKED', path, lock: name });
  return {
    held: () => held('is held by another instance'),
    still: (ms) => held(`is still held after ${ms} ms`),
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

// The count of the name's grants, one up: the holder's fencing token. Only a holder writes it.
const countGrant = async (store, key) => {
  const counted = parseLock(await store.get(key));
  const token = (Number.isSafeInteger(counted?.gen) && counted.gen > 0 ? counted.gen : 0) + 1;
  await store.put(key, JSON.stringify({ gen: token }));
  return token;
};

// A grant over the kv lease: its holder as the medium names it — the lock's name and its owner's id.
const kvGrant = (name, token, lease) => ({
  name,
  token,
  holder: Object.freeze({ name, id: lease.id }),
  get expiresAt() {
    return lease.expiresAt;
  },
  release: () => lease.release(),
});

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
 * the `locks` namespace of its kv as the database's lock is held (an exclusive `create` needed). `token` is one up at
 * every grant of the name (the engine's generation, or the namespace's count): a fencing token. `onLost(error)` hears
 * once that a held lock went (ALX_ERR_LOCK_LOST); `mode`, `timeout` and `signal` as the open's.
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
}) => {
  const errors = namedErrors(path, name);
  const store = kvNamespace(db.kv, LOCKS_NAMESPACE);
  const keys = namedKeys(name);
  const locks = webLocks();
  if (locks !== null) {
    const id = `syncom:lock:${JSON.stringify([path, name])}`;
    const lock = await webLock(locks, id, mode, timeout, signal, () => errors.still(timeout));
    if (lock === null) throw errors.held();
    try {
      const token = await countGrant(store, keys.gen);
      return { name, token, holder: null, expiresAt: null, release: () => lock.release() };
    } catch (error) {
      await letGo(lock);
      throw error;
    }
  }
  if (typeof db.mutex === 'function') {
    const held = await db.mutex(name, { mode, staleAfter, poll, timeout, signal, onLost });
    return {
      name,
      token: held.token,
      holder: held.holder ?? null,
      get expiresAt() {
        return held.expiresAt ?? null;
      },
      release: () => held.release(),
    };
  }
  if (typeof store.create !== 'function') {
    throw unsupported(`Lock ${name} of ${path} cannot be held: its backend has no exclusive create`, {
      path,
      lock: name,
    });
  }
  const deadlineMs = Number.isFinite(timeout) ? Date.now() + timeout : Infinity;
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
      errors,
    });
    let token = 0;
    try {
      token = await countGrant(store, keys.gen);
    } catch (error) {
      await letGo(lease);
      throw error;
    }
    // Still this opener's once counted: one that paused past its lease since it made the lock hands out nothing.
    if (parseLock(await store.get(keys.lock))?.id === lease.id) return kvGrant(name, token, lease);
    await letGo(lease);
    if (mode === 'fail') throw errors.held();
    if (Date.now() >= deadlineMs) throw errors.still(timeout);
  }
};

module.exports = { isLockName, namedErrors, acquireNamed };
