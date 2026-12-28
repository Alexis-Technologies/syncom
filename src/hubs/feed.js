'use strict';

// What a unit serves over a shared log in place of its hub's own: the feed (`sharedChanges`, the unit's `changes`) and
// the position its snapshot is taken at (`positioned`). Handed to the host by the hub itself (`SharedHub.changes`,
// `SharedHub.positioned`), so that a host over its own log alone carries none of it. Requires entry.js, wire.js,
// rules.js, rights.js, sessions.js, scope.js, sleep.js and symbols.js only.

const { parseEntry } = require('./entry.js');
const { packOps } = require('../sync/wire.js');
const { refuseCall } = require('../host/rules.js');
const { settleRights } = require('../host/rights.js');
const { scopesFor, endOf, peerOf, lastingBy } = require('../host/sessions.js');
const { GLOBAL_SCOPE, isInScope, isOpInScope } = require('../scope.js');
const { idle } = require('../sleep.js');
const { SOURCE } = require('../symbols.js');

// A feed over a shared log labels a page at least every so many entries it passed without one for its peer.
const PASS_EVERY = 64;

// A feed whose read of the shared log failed waits this long before it reads again, doubling.
const FEED_BACKOFF = 1000;

const MAX_FEED_BACKOFF = 60_000;

// A feed over a shared log that read nothing for this long tells its peer it is caught up (an idle page).
const IDLE_AFTER = 50;

const IDLE = Symbol('syncom.idle');

const NOOP = () => {};

// The next entry of a shared read, or IDLE after `ms` with none.
const nextOrIdle = (pending, ms) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(IDLE), ms);
    timer.unref?.();
    pending.then(
      (result) => {
        clearTimeout(timer);
        return void resolve(result);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });

// Over a shared log a snapshot is positioned in the log, not in this hub's
// own: a marker appended first (behind every op the hub offered, refused
// while its relay is behind), the first page taken once the consumer passed
// it — so everything the log held before the marker is in the pages, and the
// client resumes after it — and the vector the page carries is what the hub's
// reads reflect (`shared.vector()`), never a position reserved but not landed.
// A hub that cannot write serves none: its shadow runs ahead of its engine,
// and a page of it could lack what the vector claims — a fresh client
// bootstraps from a hub that writes (the load balancer's rule).
const positioned = async (host, node) => {
  const { shared, storage } = host;
  if (storage.readOnly) {
    const message = 'A hub that cannot write serves no snapshot: bootstrap from a hub that writes';
    throw refuseCall(host, 'snapshot', message, 403, 'READ_ONLY', node);
  }
  try {
    const id = await shared.mark();
    await shared.reached(id);
    return id;
  } catch (error) {
    host.logger.warn({ event: 'sync.snapshot.failed', err: error });
    const refused = refuseCall(host, 'snapshot', 'The shared log did not answer', 503, 'SHARED_LOG', node);
    // What of the log: the relay `behind`, the `marker` not reached in time, a `stopped` consumer.
    refused.details.detail = error.reason ?? null;
    throw refused;
  }
};

// The ops of a shared entry this peer is sent, pushed to `ops`: in its scopes, neither its own nor relayed from it.
// True where the peer's own op is among the entry's.
const peerOps = (entryOps, node, scopes, ops) => {
  let isEchoed = false;
  for (let i = 0; i < entryOps.length; i++) {
    const op = entryOps[i];
    if (op.origin === node) isEchoed = true;
    else if (isOpInScope(op, scopes) && op.from !== node) ops.push(op);
  }
  return isEchoed;
};

// What a peer of `scopes` is told of a refusal a hub appended, or null for nothing of its.
const undoneFor = (host, { refused, records }, scopes) => {
  const told = [];
  for (let i = 0; i < refused.length; i++) {
    if (isInScope(refused[i].scope ?? GLOBAL_SCOPE, scopes)) told.push(refused[i]);
  }
  if (told.length === 0) return null;
  // No records at all (an entry too large for the topic): the peer goes by its own log.
  return { refused: told, records: records === null ? null : host.storage[SOURCE].readableOf(records, scopes) };
};

// sharedChanges' read of the topic from the feed's cursor, read again after a failure, backed off.
const sharedFeed = async function* (host, state, feed, signal) {
  const { shared } = host;
  const { node, scopes } = feed;
  let cursor = feed.cursor;
  let passed = 0;
  let backoff = 0;
  // Whether the last page told the peer it was caught up: told once per lull.
  let isIdle = false;
  for (;;) {
    if (signal.aborted) return;
    // The read is this feed's own: let go of with it however the feed leaves (its grant over, its consumer's
    // return) — its tail's reader count and change stream once stayed for good, a read in flight unheard.
    const reading = new AbortController();
    const readSignal = AbortSignal.any([signal, reading.signal]);
    let iterator = null;
    let pending = null;
    try {
      iterator = shared.read(cursor, readSignal)[Symbol.asyncIterator]();
      pending = iterator.next();
      for (;;) {
        // A lull in the log — nothing for IDLE_AFTER — is the peer's `caughtUp`: an empty page, labelled
        // with the cursor, says so once; the read goes on.
        const result = isIdle ? await pending : await nextOrIdle(pending, IDLE_AFTER);
        if (signal.aborted) return;
        if (result === IDLE) {
          isIdle = true;
          yield host.track(cursor, { ops: [], eventId: cursor, idle: true });
          continue;
        }
        if (result.done) break;
        const entry = result.value;
        pending = iterator.next();
        backoff = 0;
        const parsed = parseEntry(entry.value);
        // An op a hub took and a host refused it, or its writer did a client's (src/hubs/shared.js `tellRefused`).
        const undone = parsed?.refused === undefined ? null : undoneFor(host, parsed, scopes);
        const ops = [];
        // The peer's own op, landed by a writer: no page for it, but the lull after it is told (an idle
        // page) — what the peer waits for of its own ops, an upload this hub said "not yet" to, is asked again.
        if (parsed !== null && parsed !== undefined && peerOps(parsed.ops, node, scopes, ops)) isIdle = false;
        cursor = entry.id;
        // Nothing for this peer: the position moves without a page, labelled
        // every PASS_EVERY entries so a resume looks at few of these again.
        if (ops.length === 0 && undone === null && ++passed < PASS_EVERY) continue;
        passed = 0;
        isIdle = false;
        feed.cursor = cursor;
        // `beforeSend` rules a hosted page as it rules a push: an op it says no to goes as its header.
        const sent = ops.length === 0 ? ops : await host.manager.sendable(ops, state.ref);
        // Whose word of what a state covers these ops may carry: the hub that appended them — as good as this one's,
        // which takes it itself (src/hubs/shared.js #apply).
        const page = { ops: packOps(sent), eventId: cursor, ...undone };
        if (parsed !== null && parsed !== undefined && parsed.node !== host.storage.nodeId) page.by = parsed.node;
        // The last thing before a page goes: whether its reader may still have it. (A hook was awaited since.)
        await settleRights(host, state, signal);
        if (signal.aborted) return;
        yield host.track(cursor, page);
      }
      // The read ended without an abort — the log closed, a tail that ends: read again from the cursor.
    } catch (error) {
      if (signal.aborted) return;
      if (error?.code === 410 || error?.code === 400) {
        yield { bootstrap: true };
        return;
      }
      host.logger.warn({ event: 'shared.feed.failed', topic: shared.topic, node, err: error });
    } finally {
      reading.abort();
      pending?.catch(NOOP);
      if (iterator !== null) Promise.resolve(iterator.return?.()).catch(NOOP);
    }
    backoff = backoff === 0 ? FEED_BACKOFF : Math.min(backoff * 2, MAX_FEED_BACKOFF);
    // Jittered (±25 %), so feeds that failed together do not read again in step.
    await idle(backoff * (0.75 + Math.random() / 2), signal);
  }
};

// The feed over a shared log: the topic from the client's cursor on, every
// entry's ops narrowed to its scopes and less its own echoes, one page per
// entry, labelled with the entry's id — the same position on every hub. A
// position the log no longer has (another log's, trimmed past) ends the feed
// with `bootstrap`; a fresh subscription (no cursor) too: the snapshot's first
// page is what positions a client in the log. A read that fails is read again
// from the cursor, backed off.
const sharedChanges = async function* (host, context, args, subscription) {
  const { feeds } = host;
  const state = await peerOf(host, context);
  const { node, standing } = state;
  const { lastEventId, signal } = subscription;
  const scopes = scopesFor(host, state, args?.scopes);
  if (lastEventId === undefined || lastEventId === null) {
    yield { bootstrap: true };
    return;
  }
  const feed = { node, scopes, since: Date.now(), cursor: lastEventId };
  feeds.add(feed);
  try {
    yield* sharedFeed(host, state, feed, lastingBy(signal, standing));
    if (state.isOver && !signal?.aborted) throw endOf(host, state);
  } finally {
    feeds.delete(feed);
  }
};

module.exports = { positioned, sharedChanges };
