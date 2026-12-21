'use strict';

// The leases of the MongoDB engine (src/mongodb/mongodb.js): the database's — a document of `locks` a path, its
// generation the fence of every document its holder writes — and a named lock's — a document of `mutexes` a name,
// its generation the fencing token — made or taken in ONE statement on the server's clock, renewed on one timer an
// engine, and the line of those who wait for a name (`waits`). The rules are src/mongodb/CLAUDE.md's: "The lease is
// the server's clock and a generation" and "A named lock is the lease over another key". What a lease does with the
// handle that holds it (the generation it writes with, the slot it is opened as) stays the engine's.
// Requires errors.js, random.js and runtime.js only.

const { SyncomError, ArgumentError } = require('../errors.js');
const { randomText } = require('../random.js');
const { processInfo } = require('../runtime.js');

const DEFAULT_LEASE = 30_000;
const DUPLICATE = 11000;
// The server's answer to a statement that ran out of its `maxTimeMS`.
const TIME_EXPIRED = 50;
// The least a take is given on the server, in ms (a third of the lease where that is less): a try is a round trip,
// and one cut at the millisecond a wait had left read a free lock as held.
const TAKE_FLOOR = 1000;
// A lease's generation at a take, as the server works it out. The database's is a COUNT, one up: every document of
// its holder carries it (the fence), and its lease document stays as long as the database does. A named lock's is its
// fencing token, the larger of one up and the server's clock in ms: a name whose document is gone (swept once long
// unused) is granted above every token handed out before, never from 1 again.
const EPOCH = new Date(0);
// How long the document of a named lock nobody asks for is kept, in seconds: a week.
const MUTEX_KEEP = 7 * 24 * 60 * 60;
// How long the ticket a waiter left behind is kept past its last word, in seconds: it counts for nothing once its
// lease went by, and the server takes it within the hour.
const WAIT_KEEP = 60 * 60;
const COUNTED = { $add: [{ $ifNull: ['$gen', 0] }, 1] };
const TIMED = { $max: [COUNTED, { $toLong: '$$NOW' }] };
// A lease's length and a waiter's poll are timers' periods, and the length an operand of the server's clock: a
// number of ms a timer takes, never an object (which the server would read as an expression of its own).
const MAX_TIMER = 2 ** 31 - 1;

// A duplicate key as the driver reports it: the code on the error, or on the first write error of a bulk.
const isDuplicate = (error) => error?.code === DUPLICATE || error?.writeErrors?.[0]?.code === DUPLICATE;

const isPeriod = (value) => typeof value === 'number' && value >= 1 && value <= MAX_TIMER;

const token = () => `${Date.now().toString(36)}${randomText(6)}`;

// `holder`: who holds it, as its document says (`{ pid, host, since, ttl }`), or null where it says nothing; `reason`
// `busy` where the last try ran out of its time on the server — a transaction keeps the document, and no holder was
// read (a frozen holder's, or one that writes on: the take cannot tell).
const BUSY = 'is busy: a transaction on the server kept its lease document past the take’s time';

const locked = (path, why, holder, reason) =>
  new SyncomError(`Database at ${path} ${why}`, {
    code: 'ALX_ERR_LOCKED',
    path,
    holder: holder ?? undefined,
    reason: reason ?? undefined,
  });

// What a lease says of itself: the database's (`held`/`still` ALX_ERR_LOCKED, `lost` ALX_ERR_LEASE_LOST where it was
// taken, the failure itself where its renewals gave up), and a named lock's (ALX_ERR_LOCKED and ALX_ERR_LOCK_LOST
// with the name as `lock`).
const leaseErrors = (path) => ({
  held: (holder = null, reason = null) =>
    locked(path, reason === 'busy' ? BUSY : 'is leased by another instance', holder, reason),
  still: (ms, holder = null, reason = null) => locked(path, `is still leased after ${ms} ms`, holder, reason),
  lost: (reason, cause) =>
    reason === 'taken'
      ? new SyncomError(`The lease on ${path} was taken by another instance`, {
          code: 'ALX_ERR_LEASE_LOST',
          path,
          reason,
        })
      : cause,
});

const mutexErrors = (path, name) => {
  const held = (why, holder, reason) =>
    new SyncomError(`Lock ${name} of ${path} ${why}`, {
      code: 'ALX_ERR_LOCKED',
      path,
      lock: name,
      holder: holder ?? undefined,
      reason: reason ?? undefined,
    });
  return {
    held: (holder = null, reason = null) =>
      held(reason === 'busy' ? BUSY : 'is held by another instance', holder, reason),
    still: (ms, holder = null, reason = null) => held(`is still held after ${ms} ms`, holder, reason),
    lost: (reason, cause) => {
      const why = reason === 'taken' ? 'taken by another instance' : 'not renewed in time';
      return new SyncomError(`Lock ${name} of ${path} was ${why}`, {
        code: 'ALX_ERR_LOCK_LOST',
        path,
        lock: name,
        reason,
        cause,
      });
    },
  };
};

// A pause a signal cuts short, its timer and listener let go of either way.
const sleep = (ms, signal = null) =>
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

// One collection's leases renewed in one bulk write; a bulk that lands short or fails hands each its own renewal.
// A call of the server's answered within `ms`, or a rejection: a renewal the server never answers is a failure at its
// margin — it held `isRenewing` for good once, and every lease of the engine with it.
const answeredWithin = async (call, ms) => {
  let timer = null;
  const waited = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      reject(
        new SyncomError(`A renewal did not answer within ${ms} ms`, {
          code: 'ALX_ERR_ENGINE_UNREACHABLE',
          reason: 'timeout',
        }),
      );
    }, ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([call, waited]);
  } finally {
    clearTimeout(timer);
  }
};

const renewGroup = async ({ collection, ops, held, margin }) => {
  const askedAt = Date.now();
  try {
    const result = await answeredWithin(collection.bulkWrite(ops, { maxTimeMS: margin }), margin);
    if (result.matchedCount === ops.length) {
      for (let i = 0; i < held.length; i++) held[i].renewed(askedAt);
      return;
    }
  } catch {
    // Each lease's own renewal says which failed, and keeps its own count of the run.
  }
  for (let i = 0; i < held.length; i++) held[i].renew();
};

// One renewal timer per engine: every lease this engine holds — by its
// holder's token: a lease lost and not yet noticed and the next one on the
// same path are two — is renewed in ONE (ordered) bulk write a tick, at the
// shortest margin among them; a hub with many databases on one engine
// spent a timer and a round trip per lease.
// A tick that lands short (a lease taken over) or fails hands every lease
// its own renewal, which tells the lost one from the rest and keeps the
// per-lease retry (`late`, then lost) as it is; a single lease renews on
// its own, the same path.
const createRenewals = () => {
  const leases = new Map();
  let ticker = null;
  let ticking = 0;
  // One bulk renewal at a time: setInterval does not await its callback, and while the server stalled a bulk write
  // was added every margin on top of the one in flight.
  let isRenewing = false;
  const renewAll = async () => {
    const ready = [];
    for (const lease of leases.values()) {
      if (lease.ready()) ready.push(lease);
    }
    if (ready.length === 0) return;
    if (ready.length === 1) return void ready[0].renew();
    // A bulk write per collection: the databases' leases, and the named locks.
    const groups = new Map();
    for (let i = 0; i < ready.length; i++) {
      const lease = ready[i];
      let group = groups.get(lease.collection);
      if (group === undefined) {
        group = { collection: lease.collection, ops: [], held: [], margin: lease.margin };
        groups.set(lease.collection, group);
      }
      if (lease.margin < group.margin) group.margin = lease.margin;
      group.ops.push({
        updateOne: { filter: lease.match, update: [{ $set: { expires: { $add: ['$$NOW', lease.staleAfter] } } }] },
      });
      group.held.push(lease);
    }
    for (const group of groups.values()) await renewGroup(group);
  };
  const tick = async () => {
    if (isRenewing) return;
    isRenewing = true;
    try {
      await renewAll();
    } finally {
      isRenewing = false;
    }
  };
  const arm = () => {
    let least = Infinity;
    for (const lease of leases.values()) {
      if (lease.margin < least) least = lease.margin;
    }
    const interval = leases.size === 0 ? 0 : Math.max(10, least);
    if (interval === ticking) return;
    if (ticker !== null) clearInterval(ticker);
    ticker = null;
    ticking = interval;
    if (interval === 0) return;
    ticker = setInterval(tick, interval);
    ticker.unref?.();
  };
  return {
    add(mine, lease) {
      leases.set(mine, lease);
      arm();
    },
    remove(mine) {
      leases.delete(mine);
      arm();
    },
  };
};

// The lease document of `key` in `collection` made or taken, on the server's clock: `{ gen }` once it is this
// instance's, null while another holds it. ONE statement, whatever it finds, its filter the key alone: the
// pipeline takes a document that lapsed — or that the upsert just made, which has no expiry yet — and lays a
// live one back as it is, which the server writes nowhere. The expiry is the server's from the start (the
// client's clock is trusted nowhere), and two takers of one key are the server's to put in a row: an upsert whose
// filter is the unique key's equalities is run again by it where another made the document first. It was an
// insertOne that failed and then a second statement: two round trips a poll of everyone who waits. (The lapse
// cannot be the filter's: the server refuses `$expr` in the predicate of an upsert — code 224.) `generation` is how
// the generation of a take is worked out: COUNTED for the database's lease, TIMED for a named lock.
//
// The statement waits `within` ms at most (`maxTimeMS`: a third of the lease, less where the wait has less left,
// never under `TAKE_FLOOR`), and one that ran out of it took nothing: held. A slot's
// holder writes its lease document first in every transaction (the fence), so a holder FROZEN inside one — stopped,
// swapped out, cut off — keeps the document locked until the server ends its transaction
// (`transactionLifetimeLimitSeconds`, 60 s by default): a take behind it waited that long whatever its caller's
// `timeout` said, and an opener that asked to fail at once hung for a minute (measured against a replica set).
// Who takes a lease, laid on its document beside its owner — the pid, the host, since when (the server's clock) and
// for how long a lease — so a refusal and an operator can name the holder, as a lock key's body does: an owner's token
// alone said nothing of who it was. A release lays `pid` null: a lease let go of is no holder's, a lapsed one is.
const HOST = processInfo().host;
const PID = globalThis.process?.pid ?? null;

// Who a lease's document says holds it — `{ pid, host, since, ttl }`, the fields of a lock key's holder — or null
// where it names no process (let go of). `prefix` reads the holder a take replaced (`priorPid`…).
const holderOf = (doc, prefix = '') => {
  const pid = doc?.[prefix === '' ? 'pid' : `${prefix}Pid`];
  if (pid === null || pid === undefined) return null;
  const at = (name) => doc[prefix === '' ? name : `${prefix}${name[0].toUpperCase()}${name.slice(1)}`] ?? null;
  const since = at('since');
  return Object.freeze({
    pid,
    host: at('host'),
    since: since instanceof Date ? since.getTime() : since,
    ttl: at('ttl'),
  });
};

const take = async (collection, key, mine, staleAfter, generation, within) => {
  const lapsed = { $lt: [{ $ifNull: ['$expires', EPOCH] }, '$$NOW'] };
  const taking = {
    owner: { $cond: [lapsed, { $literal: mine }, '$owner'] },
    gen: { $cond: [lapsed, generation, '$gen'] },
    expires: { $cond: [lapsed, { $add: ['$$NOW', staleAfter] }, '$expires'] },
    pid: { $cond: [lapsed, { $literal: PID }, '$pid'] },
    host: { $cond: [lapsed, { $literal: HOST }, '$host'] },
    since: { $cond: [lapsed, '$$NOW', '$since'] },
    ttl: { $cond: [lapsed, staleAfter, '$ttl'] },
    // The holder a take replaced, read off the document as it lapsed (every field of a stage reads the document as it
    // came in): a lease that lapsed with its pid still on it was not let go of — a takeover, said by the opener.
    priorPid: { $cond: [lapsed, '$pid', '$priorPid'] },
    priorHost: { $cond: [lapsed, '$host', '$priorHost'] },
    priorSince: { $cond: [lapsed, '$since', '$priorSince'] },
    priorTtl: { $cond: [lapsed, '$ttl', '$priorTtl'] },
  };
  try {
    const options = { upsert: true, returnDocument: 'after', includeResultMetadata: false, maxTimeMS: within };
    const taken = await collection.findOneAndUpdate(key, [{ $set: taking }], options);
    // The document (the driver 6 or later); `{ value }` around it on an older one.
    const doc = taken?.value ?? taken;
    // A number, whatever the driver made of the server's 64-bit integer.
    if (doc !== null && doc !== undefined && doc.owner === mine) {
      return { gen: Number(doc.gen), holder: null, replaced: holderOf(doc, 'prior'), isBusy: false };
    }
    return { gen: null, holder: holderOf(doc), replaced: null, isBusy: false };
  } catch (error) {
    // Another taker made the document first and the server did not run the upsert again: held. And so is a
    // document a transaction kept the statement from for all of its time — `busy`, no holder to name.
    if (isDuplicate(error)) return { gen: null, holder: null, replaced: null, isBusy: false };
    if (error?.code === TIME_EXPIRED) return { gen: null, holder: null, replaced: null, isBusy: true };
    throw error;
  }
};

// The line of those who wait for one named lock, first come first served among every instance, on the server's
// clock: a ticket a waiter in `waits` (`since` when it came, `seen` when it last said so — both `$$NOW`'s), live
// while `seen` is within the waiter's lease, and the lock asked for only by the one with no live ticket before
// its own — a newcomer without one passes none. A waiter counts the tickets ahead of it, the k-th in line every
// k polls, and the head, whose place nobody takes, asks for the lock alone: one round trip a poll, as before.
// The tickets order, the lease's document still excludes.
const lineOf = (waits, key, mine, staleAfter) => {
  const live = { $gt: ['$seen', { $add: ['$$NOW', -staleAfter] }] };
  const filter = { ...key, id: mine };
  let since = null;
  let stayed = 0;
  let isHead = false;
  return {
    // How many live tickets stand before this instance's (every live one, where it has none yet): 0 is its turn.
    async ahead() {
      if (isHead) return 0;
      const earlier = {
        $or: [{ $lt: ['$since', since] }, { $and: [{ $eq: ['$since', since] }, { $lt: ['$id', { $literal: mine }] }] }],
      };
      const before = since === null ? live : { $and: [live, earlier] };
      const places = await waits.countDocuments({ ...key, id: { $ne: mine }, $expr: before });
      isHead = places === 0 && since !== null;
      return places;
    },
    // This instance's ticket: made at its first wait, said again once a third of its lease went by.
    async stay() {
      if (since !== null && Date.now() - stayed < staleAfter / 3) return;
      const saying = [{ $set: { since: { $ifNull: ['$since', '$$NOW'] }, seen: '$$NOW' } }];
      const options = { upsert: true, returnDocument: 'after', includeResultMetadata: false };
      const answer = await waits.findOneAndUpdate(filter, saying, options);
      since = (answer?.value ?? answer).since;
      stayed = Date.now();
    },
    // Out of the line: with the lock, or without it. A ticket that could not be taken out counts for nothing
    // once its lease went by.
    async leave() {
      if (since === null) return;
      since = null;
      try {
        await waits.deleteOne(filter);
      } catch {
        // The server's failure is the next call's to tell.
      }
    },
  };
};

// A lease: one document per key, this instance's while it renews it
// every third of `staleAfter` on the server's clock; a lapsed one is
// taken over, a live one is ALX_ERR_LOCKED (at once, or after `timeout` under
// 'wait'). A renewal that fails is tried again every `poll` ms while two
// thirds of `staleAfter` are left since the last one that landed, then
// given up as lost; lost — taken by another instance, or given up —
// `onLost` hears once, and `lease.subscribe` hears every renewal and the
// first failure of a run (`late`). `errors` says what the lease is (the
// database's, a named lock's); `engine` is what `createLeases` holds of the engine.
const holdLease = async (engine, collection, key, options, errors) => {
  const { mutexes, waits, ensure, renewals } = engine;
  const { mode = 'fail', staleAfter = DEFAULT_LEASE, poll = 100, timeout = Infinity } = options;
  const { onLost = null, signal = null, queue = true, maxPoll = poll } = options;
  if (!isPeriod(staleAfter) || !isPeriod(poll)) {
    throw new ArgumentError(`A lease's staleAfter and poll are numbers of ms, 1 to ${MAX_TIMER}`);
  }
  await ensure();
  const mine = token();
  const isNamed = collection === mutexes;
  // Those who wait for a NAME stand in line for it; the database's lease, and a slot, are tried.
  const line = isNamed && queue ? lineOf(waits, key, mine, staleAfter) : null;
  const deadlineMs = Number.isFinite(timeout) ? Date.now() + timeout : Infinity;
  let held = null;
  // Who held it at the last try that read one, and whether the last try ran out of its time: what a refusal names.
  let holder = null;
  let reason = null;
  // How far apart a long wait asks: twice as far each time, up to `maxPoll` (the maintenance's; `poll` itself
  // for a wait that is expected to end).
  let apart = poll;
  try {
    for (;;) {
      if (signal?.aborted) throw signal.reason;
      const places = line === null ? 0 : await line.ahead();
      // One statement waits a third of the lease at most, no longer than the wait has left — and long enough to be
      // a try (`timeout: 0` is one try, not a statement of no time).
      const third = Math.ceil(staleAfter / 3);
      const within = Math.max(Math.min(third, TAKE_FLOOR), Math.min(third, Math.ceil(deadlineMs - Date.now())));
      if (places === 0) {
        const taken = await take(collection, key, mine, staleAfter, isNamed ? TIMED : COUNTED, within);
        if (taken.gen !== null) held = taken;
        else holder = taken.holder ?? holder;
        reason = taken.isBusy ? 'busy' : null;
      }
      if (held !== null) break;
      if (mode === 'fail') throw errors.held(holder, reason);
      if (Date.now() >= deadlineMs) throw errors.still(timeout, holder, reason);
      if (line !== null) await line.stay();
      // Jittered, so instances waiting for one lease do not ask in step; the k-th in line every k polls, a long
      // wait further and further apart, never slower than its ticket is kept; cut short by the signal.
      const pace = Math.min(Math.max(apart, poll * Math.max(1, places)), staleAfter / 3);
      apart = Math.min(apart * 2, isPeriod(maxPoll) ? maxPoll : poll);
      await sleep(Math.min(pace * (0.75 + Math.random() / 2), deadlineMs - Date.now()), signal);
    }
  } finally {
    if (line !== null) await line.leave();
  }
  const generation = held.gen;
  const match = { ...key, owner: mine, gen: generation };
  let isHolding = true;
  let retry = null;
  let isRenewingLease = false;
  let isLate = false;
  // When the last renewal landed, on this clock: what `expiresAt` and the retries count from.
  let lastRenewed = Date.now();
  // The third kept back: a renewal that keeps failing is given up while the lease is still live.
  const margin = Math.floor(staleAfter / 3);
  const listeners = new Set();
  // A listener is its owner's: one that throws fails neither the renewal it heard of (a `renewed` that threw
  // was read as a renewal that failed) nor the listeners after it.
  const tell = (event) => {
    for (const listener of listeners) {
      try {
        listener(event);
      } catch {
        // Nothing of the lease's to say it with.
      }
    }
  };
  const lost = (error) => {
    if (!isHolding) return;
    isHolding = false;
    renewals.remove(mine);
    if (retry !== null) clearTimeout(retry);
    if (onLost !== null) onLost(error);
  };
  // `at`: when the renewal was asked — the server laid `expires` from then, and a slow answer counted from its own time
  // made `expiresAt` later than the server's.
  const renewed = (at = Date.now()) => {
    lastRenewed = at;
    isLate = false;
    tell({ state: 'renewed' });
  };
  const renew = async () => {
    if (!isHolding || isRenewingLease) return;
    isRenewingLease = true;
    const askedAt = Date.now();
    try {
      const update = [{ $set: { expires: { $add: ['$$NOW', staleAfter] } } }];
      // Answered within the margin, or a failure there: one the server never answered held the lease for good.
      const result = await answeredWithin(collection.updateOne(match, update, { maxTimeMS: margin }), margin);
      if (result.matchedCount === 0) return void lost(errors.lost('taken', null));
      renewed(askedAt);
    } catch (error) {
      if (Date.now() >= lastRenewed + staleAfter - margin) return void lost(errors.lost('late', error));
      if (!isLate) {
        isLate = true;
        tell({ state: 'late', error });
      }
      retry = setTimeout(renew, poll);
      retry.unref?.();
    } finally {
      isRenewingLease = false;
    }
  };
  renewals.add(mine, {
    collection,
    match,
    staleAfter,
    margin,
    ready: () => isHolding && !isRenewingLease,
    renewed,
    renew,
  });
  return {
    owner: mine,
    gen: generation,
    // Who held it before this take, where it lapsed unreleased: whose it was, the one thing an operator asks.
    replaced: held.replaced,
    /** When the lease lapses unless renewed, on this clock; null once it is let go or lost. */
    get expiresAt() {
      return isHolding ? lastRenewed + staleAfter : null;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async release() {
      if (!isHolding) return;
      isHolding = false;
      renewals.remove(mine);
      if (retry !== null) clearTimeout(retry);
      // The document stays, lapsed: the generation counts on from it, so a later holder is a newer one. The
      // database's lapses at the epoch; a named lock's a millisecond ago on the server's clock (a take in this
      // very millisecond finds it lapsed) — what its TTL counts a week from (at the epoch, the monitor would
      // take it within the minute).
      const now = [{ $set: { expires: { $add: ['$$NOW', -1] }, pid: null } }];
      const lapse = isNamed ? now : { $set: { expires: EPOCH, pid: null } };
      await collection.updateOne(match, lapse);
    },
  };
};

/**
 * The leases of one engine: `hold(collection, key, options, errors)` makes or takes the lease document of `key` and
 * renews it on the engine's one timer. `mutexes` and `waits` are the collections of the named locks and of those who
 * wait for one (a lease over `mutexes` is a named lock's: its generation a token, its waiters in line); `ensure`
 * resolves once the engine's indexes are made.
 */
const createLeases = ({ mutexes, waits, ensure }) => {
  const engine = { mutexes, waits, ensure, renewals: createRenewals() };
  return { hold: (collection, key, options, errors) => holdLease(engine, collection, key, options, errors) };
};

module.exports = {
  MUTEX_KEEP,
  WAIT_KEEP,
  MAX_TIMER,
  isDuplicate,
  isPeriod,
  token,
  leaseErrors,
  mutexErrors,
  createLeases,
};
