'use strict';

const { SyncomError, DataError } = require('./errors.js');
const { fsiNamespace } = require('./engine.js');
const { randomText } = require('./random.js');
const { processInfo } = require('./runtime.js');
// Exclusive open. Two storages over one directory would both read the log's
// vector and both mint the next `origin:seq` — the same number for two
// different ops, which a peer drops as a duplicate and nothing ever
// reconciles. So a directory is held by one instance at a time: through the
// Web Locks API in a browser (the browser releases it when the tab dies),
// through the `lock.json` key of the database's root namespace otherwise —
// Node's `navigator.locks` is one THREAD's (a worker's lock is not seen by
// another thread of the process: verified on 24.14), so it holds nothing here.
//
// The lock key is a lease. `lock.json` is made once, exclusively, and never
// written again: `{ id, pid, threadId, host, started, space, since, ttl }`. Its holder
// beats under a key of its own (`lock.<id>.beat`, `{ at }`) every third of
// `ttl` — a key no one else writes, so a beat never lays itself over a lock
// another opener took (the kv has no compare-and-set). A lock is stale when
// its process is known gone (another pid of this host, dead; this very pid
// with another start time: the pid's last incarnation), or when it was not
// beaten for `ttl` (a worker thread that died or was terminated, a pid another
// process took, another host — or another SPACE of this host's name: a pid and
// a start are a pid namespace's and a boot's, src/runtime.js, so two containers
// of one `hostname:` over one volume, each its own pid 1 started at its own
// time, once read each other's live lock as "this pid's last incarnation" and
// took it at once).
// The holder fences itself: a beat that failed is `late` and tried again
// every `poll` ms; two thirds of `ttl` without one that landed — a blocked
// event loop, a laptop that slept, a clock that jumped, which `check()` tells
// before every write — is a beat no longer safe to lay plainly (an opener may
// be taking the lock over this very moment), so the holder takes its lock
// again under the CLAIM on its own incarnation, which is the exclusive step a
// taker needs too: the lock and its beat still its own, it beats there and
// goes on (the writes waited); the claim or the lock another opener's, the
// lease is lost, once. A store that fails meanwhile is no loss where every write
// of the holder asks first (`isGated`: the database's lock through `leasedDb`,
// a slot through the medium's own check of its holder): the lease is `late`,
// its writes are refused with the store's error, and the lock is asked for again
// every `poll`. Where nothing asks (a named lock: its holder's work runs on) it
// is lost, `late`, while the lock is still its own on the medium — before another
// opener may take it.
//
// A claim is the right to move ONE incarnation of a lock: `lock.json.takeover.
// <id>`, the id the lock named, made exclusively — two openers that judged one
// lock stale cannot both make it, and one made for an incarnation that is gone
// moves nothing (the lock is read again under it). The takeover's guard was one
// key for every incarnation, and a stale one was taken by a read, a remove and
// a create: two openers that met a stale lock AND a stale guard (an opener died
// mid-takeover) both removed it, both made it, and both held the database. A
// claim an opener died holding is stale like a lock and is moved the same way,
// under a claim on ITS incarnation (`…takeover.<id>.takeover.<id>`), to a depth.
// A lock or a claim that does not read has no id: it is claimed under a mark.
// The lease is keyed (`acquireKey`): the database's lock is it over the root's
// `lock.json`, a named lock (src/named-lock.js) over a key of the `locks`
// namespace. Requires errors.js, engine.js, random.js and runtime.js only:
// shared code.

const LOCK_FILE = 'lock.json';
// A claim on an incarnation of the lock: this, then the id the lock named (`claimKeyOf`).
const TAKEOVER_PREFIX = 'lock.json.takeover.';
// What a lock or a claim that does not read is claimed under: no id is this.
const UNREADABLE = '-';
// An id as a claim's key may hold it: what `random()` draws, and nothing a name could not be.
const ID = /^[A-Za-z0-9]{1,64}$/;
// How deep a claim on a claim on a claim goes before an opener gives the try up.
const MAX_CLAIM_DEPTH = 3;
const BEAT_PREFIX = 'lock.';
const BEAT_SUFFIX = '.beat';
const DEFAULT_STALE = 30 * 1000;
// How far apart two reads of a lock that does not parse are, where nothing says (a peek), and how often it is read
// again before it is judged as it reads.
const DEFAULT_POLL = 100;
const SETTLE_ROUNDS = 3;
// A beat written whole or not at all, where the medium writes in steps (an fsi's file).
const ATOMIC = Object.freeze({ atomic: true });
// The namespace of the named locks (src/named-lock.js): a holder's, never copied.
const LOCKS_NAMESPACE = 'locks';
// The namespace of the tickets of those who wait for one: a waiter's, never copied.
const WAITS_NAMESPACE = 'waits';
// A ticket's time in its key, base 36 at a width that sorts as it counts (until the year 5188).
const TICKET_WIDTH = 9;
// Two start times of one process, read in two threads, differ by a rounding at most; two incarnations of a pid by
// the restart between them, which takes longer than this.
const STARTED_SLACK = 1000;

/** The key a holder of the database's lock beats under. */
const beatKeyOf = (id) => `${BEAT_PREFIX}${id}${BEAT_SUFFIX}`;

/** The key of the claim on incarnation `id` of the database's lock. */
const claimKeyOf = (id) => `${TAKEOVER_PREFIX}${id}`;

// The keys of the database's lock, in the root namespace: `claimOf(key, id)` the claim on incarnation `id` of what
// `key` holds — the lock, or a claim.
const ROOT_KEYS = Object.freeze({ lock: LOCK_FILE, claimOf: (key, id) => `${key}.takeover.${id}`, beat: beatKeyOf });

/** Whether `key` of the root namespace is the lock's: the lock, a claim on it (or on a claim), a holder's beat. */
const isLockKey = (key) =>
  key === LOCK_FILE || key.startsWith(TAKEOVER_PREFIX) || (key.startsWith(BEAT_PREFIX) && key.endsWith(BEAT_SUFFIX));

// Who holds a lock, as its body says it: what an operator reads off ALX_ERR_LOCKED and a takeover's record — the
// process, its host, since when, for how long a lease. Null for a body that names no process.
const holderOf = (lock) => {
  if (lock === null || typeof lock !== 'object' || !Number.isInteger(lock.pid)) return null;
  return {
    pid: lock.pid,
    host: typeof lock.host === 'string' ? lock.host : null,
    since: typeof lock.since === 'number' ? lock.since : null,
    ttl: typeof lock.ttl === 'number' ? lock.ttl : null,
  };
};

const locked = (path, why = 'is locked by another instance', holder = null) =>
  new SyncomError(`Storage at ${path} ${why}`, { code: 'ALX_ERR_LOCKED', path, holder: holder ?? undefined });

const leaseLost = (path, reason, cause) =>
  new SyncomError(
    `Storage at ${path}: the lock was ${reason === 'taken' ? 'taken by another instance' : 'not renewed in time'}`,
    {
      code: 'ALX_ERR_LEASE_LOST',
      path,
      reason,
      cause,
    },
  );

// An owner id no other opener draws: the time it was made, and random text of the platform's generator.
const random = () => `${Date.now().toString(36)}${randomText(12)}`;

// Whether the process that wrote a lockfile is still running: true, false,
// or null when there is no way to tell (no pid, or no `process.kill`).
const alive = (pid) => {
  const kill = globalThis.process?.kill;
  if (!Number.isInteger(pid) || typeof kill !== 'function') return null;
  try {
    kill.call(globalThis.process, pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
};

const isPositive = (value) => typeof value === 'number' && value > 0;

// This process and thread, as a lock names its holder and an opener judges one: the pid, and what src/runtime.js
// tells of it.
const whoAmI = () => ({ pid: globalThis.process?.pid ?? null, ...processInfo() });

// Whether a lock (or a claim on one) is stale, judged by `me` — this process: `{ pid, host, started, space }` —
// with `beat` the holder's last beat as read (null for none) and `staleAfter` the opener's own lease where the lock
// names none. A lock of another host, or of another space under this host's name (another pid namespace, another
// boot: a container beside this one, the machine before its restart), is judged by its beat alone: its pid and its
// start say nothing here.
const stale = (lock, beat, staleAfter, me) => {
  const ttl = isPositive(lock.ttl) ? lock.ttl : staleAfter;
  const last = typeof beat?.at === 'number' ? beat.at : lock.since;
  const isAged = typeof last !== 'number' || Date.now() - last > ttl;
  const isOtherHost = typeof lock.host === 'string' && typeof me.host === 'string' && lock.host !== me.host;
  if (isOtherHost || (lock.space ?? null) !== me.space) return isAged;
  if (lock.pid !== me.pid) return alive(lock.pid) === false || isAged;
  const isEarlierIncarnation =
    typeof lock.started === 'number' &&
    typeof me.started === 'number' &&
    Math.abs(lock.started - me.started) > STARTED_SLACK;
  return isEarlierIncarnation || isAged;
};

const parseLock = (raw) => {
  if (raw === null) return null;
  try {
    const lock = JSON.parse(raw);
    return typeof lock === 'object' && lock !== null ? lock : null;
  } catch {
    return null;
  }
};

// The lock as read: its text, what it parses to, and the text of its holder's beat (null for none).
const readState = async (store, keys) => {
  const raw = await store.get(keys.lock);
  const lock = parseLock(raw);
  const beatRaw = typeof lock?.id === 'string' ? await store.get(keys.beat(lock.id)) : null;
  return { raw, lock, beatRaw, beat: parseLock(beatRaw) };
};

// A text there that does not parse — a lock or a beat read between two steps of its writer, a medium without whole
// writes — is judged as it reads only where two reads `poll` apart are the same text; another text read is the one
// judged (decision 10 of review №12: a read empty took a live holder's lock).
const isTorn = (seen) => (seen.raw !== null && seen.lock === null) || (seen.beatRaw !== null && seen.beat === null);
const readSettled = async (store, keys, poll) => {
  let seen = await readState(store, keys);
  for (let round = 0; round < SETTLE_ROUNDS && isTorn(seen); round++) {
    await sleep(poll);
    const again = await readState(store, keys);
    if (again.raw === seen.raw && again.beatRaw === seen.beatRaw) return again;
    seen = again;
  }
  return seen;
};

// The medium of a lease did not answer within `ms`: the engine unreachable, its time out.
const hung = (path, ms) =>
  new SyncomError(`The lock of ${path} did not answer within ${ms} ms`, {
    code: 'ALX_ERR_ENGINE_UNREACHABLE',
    reason: 'timeout',
    path,
  });

// Whether a lock that reads live by a beat from the future — its holder's clock ahead of this one — is a holder gone:
// the same beat text read again past a lease since this opener first saw it. A dead holder's future beat kept its lock
// live until this clock passed it, however long that was. `future` is the opener's own memory of its tries.
const isStill = (future, seen, ttl) => {
  if (future === undefined || seen.beat === null || typeof seen.beat.at !== 'number') return false;
  if (seen.beat.at <= Date.now()) return false;
  if (future.raw !== seen.beatRaw) {
    future.raw = seen.beatRaw;
    future.seenAt = Date.now();
    return false;
  }
  return Date.now() - future.seenAt > ttl;
};

// A pause the open's signal cuts short, its timer and listener let go of either way.
const sleep = (ms, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted) return void resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });

// Web Locks: `request` holds the lock for as long as the callback's promise
// is pending; `ifAvailable` answers with `null` instead of waiting, and a
// wait ends with `timeout` (the request's signal aborts: ALX_ERR_LOCKED, as
// the poll's deadline says it) — it once waited forever, whatever was asked.
const webLock = (locks, name, mode, timeout, given, stillLocked) => {
  const held = Promise.withResolvers();
  const isTimed = mode === 'wait' && Number.isFinite(timeout);
  const timer = isTimed ? AbortSignal.timeout(timeout) : null;
  const waits = [];
  if (timer !== null) waits.push(timer);
  if (given) waits.push(given);
  const signal = waits.length === 0 ? undefined : AbortSignal.any(waits);
  const options = mode === 'fail' ? { ifAvailable: true } : { signal };
  return new Promise((resolve, reject) => {
    locks
      .request(name, options, (lock) => {
        if (lock === null) return void resolve(null);
        resolve({ release: async () => held.resolve() });
        return held.promise;
      })
      .catch((error) => {
        if (given?.aborted) return void reject(given.reason);
        reject(timer?.aborted ? stillLocked() : error);
      });
  });
};

// An exclusive create of `key`: whether this opener made it.
const createKey = async (store, key, body) => {
  try {
    await store.create(key, body);
    return true;
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    return false;
  }
};

// The incarnation a lock or a claim as read names: its id, or the mark of one that does not read.
const incarnationOf = (held) => (typeof held?.id === 'string' && ID.test(held.id) ? held.id : UNREADABLE);

// A claim let go of. One that cannot be removed (the store failed) is left: stale in time, and of an incarnation
// that is gone by then.
const dropClaim = async (store, claimKey) => {
  try {
    await store.remove(claimKey);
  } catch {
    // The medium's failure is the next call's to tell.
  }
};

// A claim on one incarnation of a key's value, made exclusively at `claimKey`: its key while this opener holds it,
// null where another does. A claim an opener died holding is stale like a lock — its process gone, or past its
// `ttl` — and is moved under a claim on ITS incarnation, the same way, `depth` deep at most: read again there (still
// the one judged), removed, and made anew exclusively — an opener that came between makes it first, and this one
// yields. Never a remove and a create of one key by a judgment two openers share.
const takeClaim = async (store, keys, claimKey, me, ttl, depth) => {
  const body = JSON.stringify({
    id: random(),
    pid: me.pid,
    host: me.host,
    started: me.started,
    space: me.space,
    since: Date.now(),
    ttl,
  });
  if (await createKey(store, claimKey, body)) return claimKey;
  const raw = await store.get(claimKey);
  // Let go of meanwhile: one more exclusive try.
  if (raw === null) return (await createKey(store, claimKey, body)) ? claimKey : null;
  const held = parseLock(raw);
  if (held !== null && !stale(held, null, ttl, me)) return null;
  if (depth >= MAX_CLAIM_DEPTH) {
    // The deepest claim this opener goes to: one stale past two leases is a taker long gone, removed and made anew —
    // under it, a stale lock beneath four stale claims could never be taken, and `'fail'` never answered.
    const since = typeof held?.since === 'number' ? held.since : 0;
    if (Date.now() - since <= 2 * ttl || (await store.get(claimKey)) !== raw) return null;
    await store.remove(claimKey);
    return (await createKey(store, claimKey, body)) ? claimKey : null;
  }
  const inner = await takeClaim(store, keys, keys.claimOf(claimKey, incarnationOf(held)), me, ttl, depth + 1);
  if (inner === null) return null;
  try {
    if ((await store.get(claimKey)) !== raw) return null;
    await store.remove(claimKey);
    return (await createKey(store, claimKey, body)) ? claimKey : null;
  } finally {
    await dropClaim(store, inner);
  }
};

// One try at a lock that is free or stale (`seen` the lock as read): whether this opener holds it now. A free lock
// is an exclusive create, which one opener alone wins. A stale or unreadable one is taken over by one opener at a
// time, under the claim on the incarnation it read: two that read the same stale lock once both "removed it" — the
// second removing the lock the first had just made — and both held the database. Under the claim the lock is
// removed only if it and its holder's beat are still the ones read (a beat that landed since says its holder lives,
// another id that the incarnation claimed is gone), with that beat, then made.
const claimLock = async (store, keys, seen, body, staleAfter, me) => {
  if (seen.raw === null) return createKey(store, keys.lock, body);
  const claim = await takeClaim(store, keys, keys.claimOf(keys.lock, incarnationOf(seen.lock)), me, staleAfter, 0);
  if (claim === null) return false;
  try {
    const now = await readState(store, keys);
    if (now.raw !== seen.raw || now.beatRaw !== seen.beatRaw) return false;
    await store.remove(keys.lock);
    if (typeof seen.lock?.id === 'string') await store.remove(keys.beat(seen.lock.id)).catch(() => {});
    return await createKey(store, keys.lock, body);
  } finally {
    await dropClaim(store, claim);
  }
};

// Web Locks only where a lock outlives nothing but the tab: Node's `navigator.locks` is a thread's.
const webLocks = () => {
  const isInBrowser = typeof globalThis.self !== 'undefined' || typeof globalThis.window !== 'undefined';
  const locks = isInBrowser ? globalThis.navigator?.locks : null;
  return locks && typeof locks.request === 'function' ? locks : null;
};

const unsupported = (message, details) => new DataError(message, { code: 'ALX_ERR_LOCK_UNSUPPORTED', details });

// Whether the lease over `keys` of `store` is a live holder's now: read, never taken — what an opener that must not
// take the lock asks (several writers of one writer's lock, one writer of the slots).
const peekKey = async ({ store, keys, staleAfter = DEFAULT_STALE, poll = DEFAULT_POLL }) => {
  const me = whoAmI();
  const seen = await readSettled(store, keys, poll);
  return seen.lock !== null && !stale(seen.lock, seen.beat, staleAfter, me);
};

/** The names Web Locks holds now (`locks.query()`); none where the platform does not say. */
const webHeld = async (locks) => {
  const names = [];
  if (typeof locks.query !== 'function') return names;
  const { held = [] } = await locks.query();
  for (let i = 0; i < held.length; i++) names.push(held[i].name);
  return names;
};

/** Whether the database at `path` is held by one writer now: its lock read (Web Locks asked), never taken. */
const peekLock = async ({ store, path, staleAfter = DEFAULT_STALE }) => {
  const locks = webLocks();
  if (locks === null) return peekKey({ store, keys: ROOT_KEYS, staleAfter });
  return (await webHeld(locks)).indexOf(`syncom:${path}`) !== -1;
};

// What a try at a lock answers while a live holder has it (or, to an opener in a line, while others stand before it).
const TAKEN = Symbol('taken');

// One try at the lock of `keys`: its lease once this opener made it, TAKEN while a live holder has it, null where it
// was free or stale and another opener was the one to take it.
const tryKey = async (asked) => {
  const { store, keys, path, staleAfter, poll, onLost, errors, id, me, isGated } = asked;
  const seen = await readSettled(store, keys, poll);
  if (seen.lock !== null && !stale(seen.lock, seen.beat, staleAfter, me) && !isStill(asked.future, seen, staleAfter)) {
    // Who has it: what a refusal says.
    asked.holder = holderOf(seen.lock);
    return TAKEN;
  }
  const body = JSON.stringify({
    id,
    pid: me.pid,
    threadId: me.threadId,
    host: me.host,
    started: me.started,
    space: me.space,
    since: Date.now(),
    ttl: staleAfter,
  });
  if (!(await claimLock(store, keys, seen, body, staleAfter, me))) return null;
  // A stale lock taken over: whose it was rides on the lease (`replaced`).
  const replaced = seen.raw === null ? null : holderOf(seen.lock);
  const held = { store, keys, lostOf: errors.lost, path, id, ttl: staleAfter, poll, onLost, me, isGated, replaced };
  return new KvLease(held);
};

// The lease over the `keys` of `store` — the database's lock, or a named one: polled while another holds it under
// 'wait', its holder's lease once this opener made it. `errors` says what the lock is: `held()`, `still(timeout)`,
// `lost(path, reason, cause)`; `isGated` whether every write of its holder asks the lease (or the medium) first;
// `queue` (`{ store, name }`) the line its waiters stand in, none for a lock that is tried and never waited for in
// turn (the database's own, a slot); `maxPoll` how far apart a long wait's asks grow (twice as far each time from
// `poll`: a wait that may last for good — the maintenance's — asks less and less often; `poll` itself by default).
const acquireKey = async (given) => {
  const { store, keys, path, mode, staleAfter, poll, timeout, signal, onLost, errors } = given;
  const { isGated = false, queue = null, maxPoll = poll } = given;
  const id = random();
  const me = whoAmI();
  const line = queue === null ? null : new Line(queue, id, me, staleAfter);
  const deadlineMs = Number.isFinite(timeout) ? Date.now() + timeout : Infinity;
  let apart = poll;
  // A beat from the future (its holder's clock ahead of this one), as first read: judged by whether its text moves.
  const future = { raw: null, seenAt: 0 };
  let misses = 0;
  // Who held it at the last try that read a holder: what a wait given up names.
  let holder = null;
  try {
    for (;;) {
      if (signal?.aborted) throw signal.reason;
      const places = line === null ? 0 : await line.ahead();
      const mine = { store, keys, path, staleAfter, poll, onLost, errors, id, me, isGated, holder: null, future };
      const found = places === 0 ? await tryKey(mine) : TAKEN;
      if (found !== TAKEN && found !== null) return found;
      holder = mine.holder ?? holder;
      // Held, or others wait before this one: no lock for an opener that will not wait. (One that found the lock
      // stale and lost it to another taker asks once more: the other's lock is live by then — and no more than once,
      // or a lock it can never take kept `'fail'` from answering at all.)
      if (found === null) misses++;
      if (mode === 'fail' && (found === TAKEN || misses > 1)) throw errors.held(holder);
      if (Date.now() >= deadlineMs) throw errors.still(timeout, holder);
      if (line !== null) await line.stay();
      // Jittered, so openers waiting on one lock do not ask in step; the k-th in line every k polls, a long wait
      // further and further apart, never slower than its ticket is kept; never past the deadline.
      const pace = Math.min(Math.max(apart, poll * Math.max(1, places)), staleAfter / 3);
      apart = Math.min(apart * 2, maxPoll);
      await sleep(Math.min(pace * (0.75 + Math.random() / 2), deadlineMs - Date.now()), signal);
    }
  } finally {
    if (line !== null) await line.leave();
  }
};

// The line of those who wait for one lock, first come first served among every instance over the medium. A lock
// alone gave no order: whoever polled first after a release took it, and the one that had waited longest could
// wait for good. A waiter keeps a TICKET — `<name>~<when, base 36>~<id>` in `queue.store` (the `waits` namespace),
// its body a lock's (`{ id, pid, host, started, space, since, ttl }`), written again every third of its lease,
// stale as a lock is and taken out by whoever meets it so — and the lock is asked for only by the one with no live
// ticket before its own: a newcomer without a ticket passes none (`ifAvailable` too). The keys sort as they were
// made; a waiter reads the keys of its name (`list({ prefix })`: a range of the medium's index, never every name's —
// 500 waiters of other names were 501 keys a poll) and the body of the nearest ticket ahead of it alone, the k-th in line
// every k polls, and the head, whose place nobody takes, reads nothing more. The tickets ORDER, the lock's exclusive
// create still excludes: clocks apart, or two that look at once, cost a place in line, never two holders.
class Line {
  #store;
  #prefix;
  #id;
  #me;
  #ttl;
  #key = null;
  #since = 0;
  #isHead = false;

  constructor({ store, name }, id, me, ttl) {
    this.#store = store;
    this.#prefix = `${name}~`;
    this.#id = id;
    this.#me = me;
    this.#ttl = ttl;
  }

  // How many tickets stand before this opener's (every ticket of the name, where it has none yet): 0 is its turn.
  async ahead() {
    if (this.#isHead) return 0;
    // The name's tickets alone where the medium can range its keys (a hint: every other ticket filtered out here).
    const keys = await this.#store.list({ prefix: this.#prefix });
    const before = [];
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      if (!key.startsWith(this.#prefix) || key === this.#key) continue;
      if (this.#key === null || key < this.#key) before.push(key);
    }
    before.sort();
    // The nearest live one decides; what a waiter left behind — gone, or past its lease — is taken out on the way.
    for (let i = before.length - 1; i >= 0; i--) {
      const ticket = parseLock(await this.#store.get(before[i]));
      if (ticket !== null && !stale(ticket, null, this.#ttl, this.#me)) return i + 1;
      await dropClaim(this.#store, before[i]);
    }
    this.#isHead = this.#key !== null;
    return 0;
  }

  // This opener's ticket: made at its first wait, written again once a third of its lease went by.
  async stay() {
    const now = Date.now();
    if (this.#key === null) this.#key = `${this.#prefix}${now.toString(36).padStart(TICKET_WIDTH, '0')}~${this.#id}`;
    else if (now - this.#since < this.#ttl / 3) return;
    this.#since = now;
    const { pid, host, started, space } = this.#me;
    await this.#store.put(
      this.#key,
      JSON.stringify({ id: this.#id, pid, host, started, space, since: now, ttl: this.#ttl }),
    );
  }

  // Out of the line: with the lock, or without it.
  async leave() {
    if (this.#key === null) return;
    await dropClaim(this.#store, this.#key);
    this.#key = null;
    this.#isHead = false;
  }
}

// The lease this opener holds once it made the lock: beaten every third of `ttl` on a timer that keeps no process
// alive; `check()` is whether it may write now — `true`, `false` once lost (the lock or the claim on it another
// opener's, or a store that failed a lease nothing asks: told to `onLost` once), or a promise of the answer while it
// takes the lock again past the fence, which rejects with the store's error where the store failed a gated lease (it
// stays, late); `subscribe` hears every beat
// (`renewed`) and the first failure of a run (`late`), a listener that throws contained; `expiresAt` when the lock
// lapses unless beaten again, `halt()` stops the beats and keeps the lock.
class KvLease {
  #store;
  #keys;
  #lostOf;
  #path;
  #id;
  #ttl;
  #poll;
  #onLost;
  #me;
  #isGated;
  #replaced;
  #fence;
  #listeners = new Set();
  #lastRenewed = Date.now();
  #isHolding = true;
  #isLate = false;
  // The beat on its way, awaited by `halt()`: a beat that lands after a sweep would make the directory again.
  #inflight = null;
  // The lock taken again under the claim on its own incarnation, past the fence: what every write waits for meanwhile.
  #reclaiming = null;
  #timer = null;
  // The watch on a beat on its way, fired at the fence: a beat the medium never answers is late there.
  #watchdog = null;

  constructor({ store, keys, lostOf, path, id, ttl, poll, onLost, me, isGated, replaced = null }) {
    this.#isGated = isGated;
    this.#replaced = replaced;
    this.#store = store;
    this.#keys = keys;
    this.#lostOf = lostOf;
    this.#path = path;
    this.#id = id;
    this.#ttl = ttl;
    this.#poll = poll;
    this.#onLost = onLost;
    this.#me = me;
    this.#fence = Math.floor((ttl * 2) / 3);
    this.#schedule(this.#interval());
  }

  /** The owner id the lock names. */
  get id() {
    return this.#id;
  }

  /** Whose stale lock this one was taken over from (`{ pid, host, since, ttl }`); null for a lock that was free. */
  get replaced() {
    return this.#replaced;
  }

  get expiresAt() {
    return this.#isHolding ? this.#lastRenewed + this.#ttl : null;
  }

  check() {
    if (!this.#isHolding) return false;
    if (this.#reclaiming === null && Date.now() - this.#lastRenewed <= this.#fence) return true;
    return this.#reclaim();
  }

  /** Stops beating without letting go — before a sweep takes the directory — once the beat on its way is done. */
  async halt() {
    this.#stop();
    await this.#answered();
    await this.#settled();
  }

  // The beat on its way, waited for — `poll` ms at most: one the medium never answers held a close for good.
  async #answered() {
    if (this.#inflight === null) return true;
    let timer = null;
    const waited = new Promise((resolve) => {
      timer = setTimeout(() => resolve(false), this.#poll);
      timer.unref?.();
    });
    try {
      return await Promise.race([this.#inflight.then(() => true), waited]);
    } finally {
      clearTimeout(timer);
    }
  }

  // The lock being taken again, done one way or the other: a store's failure of it is its asker's to hear.
  async #settled() {
    try {
      await this.#reclaiming;
    } catch {
      // Told where it was asked for (`check()`), and tried again by the timer.
    }
  }

  subscribe(listener) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  // The lock let go of under the claim on its own incarnation — the step a taker needs too: read and removed in two
  // calls with nothing between them held, a lock an opener took over in that gap was removed as this one's. A taker
  // that holds the claim is moving the lock already: it is the taker's to remove.
  async release() {
    const wasHolding = this.#isHolding;
    this.#stop();
    await this.#answered();
    await this.#settled();
    this.#listeners.clear();
    const { lock, claimOf, beat } = this.#keys;
    const claim = await takeClaim(this.#store, this.#keys, claimOf(lock, this.#id), this.#me, this.#ttl, 0);
    let isOurs = false;
    if (claim !== null) {
      try {
        isOurs = parseLock(await this.#store.get(lock))?.id === this.#id;
        if (isOurs) await this.#store.remove(lock);
      } finally {
        await dropClaim(this.#store, claim);
      }
    }
    if (wasHolding || isOurs) await this.#store.remove(beat(this.#id)).catch(() => {});
  }

  #interval() {
    return Math.max(1, Math.floor(this.#ttl / 3));
  }

  // A listener is its owner's code: one that throws is its own failure, never the beat's — a logger that threw
  // here once ended the beats, and the lease lapsed unsaid.
  #tell(event) {
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch {
        // Nothing of the lease's to say it with: the next event reaches the others all the same.
      }
    }
  }

  #stop() {
    this.#isHolding = false;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    if (this.#watchdog !== null) clearTimeout(this.#watchdog);
    this.#watchdog = null;
  }

  #lost(reason, cause) {
    if (!this.#isHolding) return;
    this.#stop();
    if (this.#onLost !== null) this.#onLost(this.#lostOf(this.#path, reason, cause));
  }

  #schedule(ms) {
    if (!this.#isHolding) return;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#beat(), ms);
    this.#timer.unref?.();
  }

  #beat() {
    this.#timer = null;
    if (!this.#isHolding || this.#inflight !== null || this.#reclaiming !== null) return;
    if (Date.now() - this.#lastRenewed > this.#fence) return void this.#reclaimUnasked();
    this.#watch();
    this.#inflight = this.#beatOnce().finally(() => {
      this.#inflight = null;
      if (this.#watchdog !== null) clearTimeout(this.#watchdog);
      this.#watchdog = null;
    });
  }

  // A beat that has not answered by the fence: the medium hangs rather than fails, and nothing else would say so —
  // a holder of a name went on past a lock another instance took once the beat was stale. Late there; a lease
  // nothing asks is lost (its holder's work cannot go on past a lock it cannot say it holds), a gated one stays late,
  // its writes refused until the medium answers (`#reclaim`).
  #watch() {
    const left = this.#fence - (Date.now() - this.#lastRenewed);
    this.#watchdog = setTimeout(() => this.#overdue(), Math.max(0, left));
    this.#watchdog.unref?.();
  }

  #overdue() {
    this.#watchdog = null;
    if (!this.#isHolding || this.#inflight === null) return;
    const error = hung(this.#path, this.#fence);
    this.#late(error);
    if (!this.#isGated) this.#lost('late', error);
  }

  #renewed(at) {
    this.#lastRenewed = at;
    this.#isLate = false;
    this.#tell({ state: 'renewed' });
    this.#schedule(this.#interval());
  }

  async #beatOnce() {
    try {
      const current = parseLock(await this.#store.get(this.#keys.lock));
      if (!this.#isHolding) return;
      if (current?.id !== this.#id) return void this.#lost('taken', null);
      // Past the fence by the time the read answered: a plain beat there is the two-writers bug — the lock is taken
      // again under its claim, by the beat that comes at once (the fence was judged before the read, never after).
      if (Date.now() - this.#lastRenewed > this.#fence) return void this.#schedule(0);
      const at = Date.now();
      // Whole or not at all: a beat read between a truncation and its write parsed as none, and its live holder was
      // judged by the lock's age alone.
      await this.#store.put(this.#keys.beat(this.#id), JSON.stringify({ at }), ATOMIC);
      if (this.#isHolding) this.#renewed(at);
    } catch (error) {
      this.#failed(error);
    }
  }

  // A beat that failed: tried again every `poll` ms, the first of a run told as `late`; past the fence, taken again.
  #failed(error) {
    if (!this.#isHolding) return;
    this.#late(error);
    if (Date.now() - this.#lastRenewed > this.#fence) return void this.#reclaimUnasked();
    this.#schedule(this.#poll);
  }

  // The first failure of a run, told.
  #late(error) {
    if (this.#isLate) return;
    this.#isLate = true;
    this.#tell({ state: 'late', error });
  }

  // Past the fence: the lock taken again under its claim, once, whoever asks meanwhile waiting for the answer.
  // The timer's own asking: a store's failure of it is told as `late` and tried again, never thrown at a timer.
  async #reclaimUnasked() {
    try {
      await this.#reclaim();
    } catch {
      // Told (`late`) and scheduled again where it failed.
    }
  }

  #reclaim() {
    if (this.#reclaiming !== null) return this.#reclaiming;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    this.#reclaiming = (async () => {
      // A beat the medium never answers is waited for `poll` ms, no more: the write that asked is refused — the lease
      // late, asked again — where every write waited for it without end.
      if (!(await this.#answered())) {
        const error = hung(this.#path, this.#poll);
        this.#late(error);
        if (!this.#isGated) {
          this.#lost('late', error);
          return false;
        }
        this.#schedule(this.#poll);
        throw error;
      }
      return this.#reclaimOnce();
    })().finally(() => {
      this.#reclaiming = null;
    });
    return this.#reclaiming;
  }

  // The lock taken again: under the claim on this holder's own incarnation — a taker that judged the lock stale
  // needs the same claim, and whoever makes it first decides. The claim another opener's, or the lock no longer
  // this id's: lost, taken. A STORE that fails is neither: the medium is down, not another opener in — a gated
  // lease is late, the write that asked is refused with the store's error, and the lock is asked for again in
  // `poll` ms (it was lost at the first failed call, with `lock.json` still naming this holder and nobody else in).
  // A lease nothing asks is lost there, `late`: its holder's work would run on past a lock it cannot say it holds.
  async #reclaimOnce() {
    const { lock, claimOf, beat } = this.#keys;
    try {
      const claim = await takeClaim(this.#store, this.#keys, claimOf(lock, this.#id), this.#me, this.#ttl, 0);
      if (claim === null) {
        this.#lost('taken', null);
        return false;
      }
      try {
        const current = parseLock(await this.#store.get(lock));
        if (current?.id !== this.#id) {
          this.#lost('taken', null);
          return false;
        }
        const at = Date.now();
        await this.#store.put(beat(this.#id), JSON.stringify({ at }), ATOMIC);
        if (!this.#isHolding) return false;
        // Past its fence and its own again: said before the beat it laid.
        this.#tell({ state: 'fenced' });
        this.#renewed(at);
        return true;
      } finally {
        await dropClaim(this.#store, claim);
      }
    } catch (error) {
      if (!this.#isGated) {
        this.#lost('late', error);
        return false;
      }
      if (this.#isHolding) {
        this.#late(error);
        this.#schedule(this.#poll);
      }
      throw error;
    }
  }
}

/**
 * Holds `path` for this instance: a lease (`{ release(), check(), halt(), subscribe(), expiresAt }`). `mode` is `'fail'`
 * (an `Error` with `code: 'ALX_ERR_LOCKED'` when another instance holds it) or `'wait'` (poll until it is free or
 * stale — or `timeout` ms have passed, then `ALX_ERR_LOCKED` too). The store must have `create` (exclusive), so two
 * openers racing for a free lock lose deterministically: without it each wrote the lock, read its own back and both
 * held it, so such a store is refused (`ALX_ERR_LOCK_UNSUPPORTED`; `lock: false` opens without a lock). `store` is
 * the database's root namespace (src/engine.js `kvNamespace`); an `fsi` with the `path` as its directory is taken
 * instead where one is given. `staleAfter` is the lease's length (30 s): what this holder promises to beat within,
 * and what a lock that names none is judged by. `onLost(error)` hears once that the lease went (ALX_ERR_LEASE_LOST).
 */
const acquireLock = async ({
  store,
  fsi,
  path,
  mode,
  staleAfter = DEFAULT_STALE,
  poll = 100,
  timeout = Infinity,
  signal = null,
  onLost = null,
}) => {
  const errors = {
    held: (holder) => locked(path, undefined, holder),
    still: (ms, holder) => locked(path, `is still locked after ${ms} ms`, holder),
    lost: leaseLost,
  };
  const locks = webLocks();
  if (locks !== null) {
    const lock = await webLock(locks, `syncom:${path}`, mode, timeout, signal, () => errors.still(timeout));
    if (lock === null) throw errors.held();
    return lock;
  }
  const lockStore = store ?? fsiNamespace(fsi, path);
  if (typeof lockStore.create !== 'function') {
    const message = `Storage at ${path} cannot be locked: its backend has no exclusive create (lock: false opens it)`;
    throw unsupported(message, { path });
  }
  return acquireKey({
    store: lockStore,
    keys: ROOT_KEYS,
    path,
    mode,
    staleAfter,
    poll,
    timeout,
    signal,
    onLost,
    errors,
    isGated: true,
  });
};

module.exports = {
  LOCK_FILE,
  DEFAULT_STALE,
  LOCKS_NAMESPACE,
  WAITS_NAMESPACE,
  beatKeyOf,
  claimKeyOf,
  isLockKey,
  parseLock,
  sleep,
  webLock,
  webLocks,
  unsupported,
  peekKey,
  webHeld,
  peekLock,
  acquireKey,
  acquireLock,
};
