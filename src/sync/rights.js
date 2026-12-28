'use strict';

// What a user may replicate here: the unit's `scopes(principal, hello)`, asked at hello and again for as long as the
// session lasts. Its answer is the scopes the user may have — a list, `'*'` in it for every one — and a node is granted
// what it asked for of them. The answer is a right as of when it was given: past `revalidate` ms, or once somebody says
// that it may have changed (`touch`), it is asked again BEFORE anything more is taken from the peer or sent to it, and
// what the user may have no more goes (`Session.narrow`, src/sync/sessions.js). A function that cannot say — it threw —
// takes nothing away and lets nothing through: a call is 503, a feed waits and asks again, the rooms are left without a
// word to anybody (`Session.mute`). Whether the user is who it says, and may call at all, is the transport's to know
// (wrpc's `auth`). Requires rules.js, scope.js, grants.js, shape.js, sleep.js and telemetry/writer.js only.

const { coded, refuse } = require('./rules.js');
const { GLOBAL_SCOPE, isInScope } = require('../scope.js');
const { isException } = require('../grants.js');
const { isStreamName } = require('../shape.js');
const { idle } = require('../sleep.js');
const { now } = require('../telemetry/writer.js');

// A session whose user's rights nobody could tell is asked about again after this long, doubling up to the second.
const PAUSE = 1000;
const MAX_PAUSE = 30_000;
// How long an answer is on its way before its session hears no more of who is in its rooms, as while nobody can tell.
const MUTE_AFTER = 1000;
// How many answers of the function a host waits for at once — every session there is was asked about together as
// somebody said that rights had changed — and how long whoever asked waits for one, its turn included: past it nobody
// can tell. Counted from the turn, a function that hung had a hello behind 20 000 wait for hours.
const ASKS_AT_ONCE = 64;
const ASK_TIMEOUT = 30_000;
// An answer is asked again after `revalidate` or up to this much of it sooner, at random: the sessions greeted together,
// as a host came up, are not asked about together for good.
const SPREAD = 0.1;
// A store of rights that is down fails every session's ask: said this often, and not for each.
const SAID_EVERY = 10_000;
// How often one hello, or one look at a session, asks while the rights it asks about are said to change.
const MAX_ASKS = 5;

/** The caller as the transport knows it (wrpc's `context.principal`), or null where nobody signs in. */
const principalOf = (context) => context?.principal ?? null;
/** What tells one caller from another: the principal's `id`, or null. */
const idOf = (principal) => principal?.id ?? null;

/**
 * What a function answered, or a peer asked for, as a list of scopes, each once; null for what is no list: a function
 * that forgot to answer allowed nothing.
 */
const scopeListOf = (answer) => {
  if (!Array.isArray(answer)) return null;
  const list = [];
  const seen = new Set();
  for (let i = 0; i < answer.length; i++) {
    const scope = answer[i];
    if (seen.has(scope) || (scope !== GLOBAL_SCOPE && !isStreamName(scope))) continue;
    seen.add(scope);
    list.push(scope);
  }
  return list;
};

/**
 * What of `asked` a user allowed `allowed` is granted: everything it may have where it asked for everything — but what
 * `asked`, a grant asked about again, leaves out of it.
 */
const grantedOf = (asked, allowed) => {
  const isAsking = asked.includes(GLOBAL_SCOPE);
  const isFree = allowed.includes(GLOBAL_SCOPE);
  if (isFree && !isAsking) return asked;
  const granted = [];
  if (isFree) {
    for (let i = 0; i < asked.length; i++) {
      if (asked[i] === GLOBAL_SCOPE || isException(asked[i])) granted.push(asked[i]);
    }
    return granted;
  }
  if (isAsking) {
    for (let i = 0; i < allowed.length; i++) if (isInScope(allowed[i], asked)) granted.push(allowed[i]);
    return granted;
  }
  const may = new Set(allowed);
  for (let i = 0; i < asked.length; i++) if (may.has(asked[i])) granted.push(asked[i]);
  return granted;
};

// Whether a hello said now would be granted more than the session has: of what the node asked for, but what was taken
// back from it.
const hasMore = ({ hello, scopes, withheld }, allowed) => {
  if (withheld.has(GLOBAL_SCOPE)) return false;
  const granted = grantedOf(hello.scopes ?? [GLOBAL_SCOPE], allowed);
  for (let i = 0; i < granted.length; i++) {
    const scope = granted[i];
    const isHad = scope === GLOBAL_SCOPE ? scopes.includes(scope) : isInScope(scope, scopes);
    if (!isHad && !withheld.has(scope)) return true;
  }
  return false;
};

const isStatus = (error) => Number.isInteger(error?.code) && error.code >= 400 && error.code <= 599;
const isUndecided = (error) => error?.code === 503 && error.details?.check === 'UNDECIDED';

const undecided = (host) => {
  host.otel.recordRefusal(503, 'UNDECIDED');
  const refused = coded('This host cannot tell now what the caller may sync: ask again', 503, 'UNDECIDED');
  refused.details.reason = 'undecided';
  return refused;
};

/**
 * The scopes `principal` may have, by the unit's function. An error of the function's with a status of its own is its
 * answer, thrown as it came; no list is 403; any other error is 503 `UNDECIDED`, wrpc's own word beside it. `asker`:
 * whose connection it is asked for (`Asker`). `state`: the session, null at hello.
 */
const allowedTo = async (host, principal, hello, { state = null, asker = null } = {}) => {
  if (host.scopes === null) return [GLOBAL_SCOPE];
  const startedMs = host.otel.enabled ? now() : 0;
  const took = (result) => host.otel.enabled && host.otel.recordAsk(result, now() - startedMs);
  let answer = null;
  try {
    answer = await host.asks.run(async () => host.scopes(principal, hello), asker);
  } catch (error) {
    // Nobody is there to hear it, and it is no failure of the function's.
    if (asker?.isGone) throw undecided(host);
    took(isStatus(error) ? 'refused' : 'undecided');
    if (isStatus(error)) throw error;
    host.asks.failed(host.logger, hello.node, error);
    if (state !== null) state.isUndecided = true;
    throw undecided(host);
  }
  const allowed = scopeListOf(answer);
  took(allowed === null ? 'refused' : 'ok');
  if (allowed === null) throw refuse(host, 'Not authorized to sync', 403, 'UNAUTHORIZED', hello.node);
  return allowed;
};

/** Until when an answer given now stands. */
const standsUntil = (host) => {
  if (host.scopes === null || host.revalidate === 0) return Infinity;
  return Date.now() + host.revalidate * (1 - SPREAD * Math.random());
};

/** Whether the rights of a session are to be asked again before anything goes by them — or are being asked now. */
const isDue = (host, state) => {
  if (host.scopes === null || state.hello === null) return false;
  if (state.isStale || state.asking !== null) return true;
  const at = Date.now();
  // A clock set back would have an answer stand for as much longer.
  return at >= state.dueAt || at < state.askedAt;
};

// Asked, and asked again where a word came meanwhile that the answer may be of before — MAX_ASKS times, past which
// nobody can tell for now.
const ask = async (host, state) => {
  const slow = setTimeout(() => state.session.mute(), MUTE_AFTER);
  slow.unref?.();
  try {
    let allowed = null;
    let asks = 0;
    do {
      if (asks++ >= MAX_ASKS) throw undecided(host);
      state.isStale = false;
      allowed = await allowedTo(host, state.principal, state.hello, { state, asker: state.asker });
    } while (state.isStale);
    state.askedAt = Date.now();
    state.dueAt = standsUntil(host);
    state.isUndecided = false;
    state.pause = 0;
    // The next hello stands meanwhile, asked for itself: its rooms are no more this one's to leave.
    if (state.isOver) return;
    const granted = grantedOf(state.scopes, allowed);
    const kept = new Set(granted);
    const gone = [];
    for (let i = 0; i < state.scopes.length; i++) {
      if (!kept.has(state.scopes[i]) && !isException(state.scopes[i])) gone.push(state.scopes[i]);
    }
    // Either has the peer greet again: what its user may have more of is the next hello's to grant.
    if (gone.length > 0) state.session.narrow(granted, gone);
    else if (hasMore(state, allowed)) state.session.widen();
    state.session.unmute();
  } catch (error) {
    state.isStale = true;
    // Its answer, and no: nothing of the hello stands. (A feed says the same: `endOf`.)
    if (!isUndecided(error)) {
      state.refusal = error;
      state.session.end('refused');
      throw error;
    }
    // Jittered (±25 %): sessions that wait for one store do not ask it in step.
    state.session.mute();
    state.pause = state.pause === 0 ? PAUSE : Math.min(state.pause * 2, MAX_PAUSE);
    state.askAfter = Date.now() + state.pause * (0.75 + Math.random() / 2);
    throw error;
  } finally {
    clearTimeout(slow);
    // Over with the last look at `isStale`, nothing awaited since: a word that came a step later joined an ask that was
    // done, and nobody asked again until the peer called — one that called nobody was never told that it may have more.
    state.asking = null;
  }
  // The feeds that waited for a word look at once.
  for (const waiting of state.waiting) waiting.abort();
};

/**
 * The rights of a session asked again, once however many wait for the answer. Within the pause after nobody could tell,
 * nobody is asked: a peer that goes on calling had a store that was down asked at every call.
 */
const renew = async (host, state) => {
  if (state.asking === null && Date.now() < state.askAfter) throw undecided(host);
  // Asked a turn later: a function of the application's that says `reauthorize()` itself finds the ask under way.
  state.asking ??= Promise.resolve().then(() => ask(host, state));
  return state.asking;
};

/** The rights of a session may have changed: asked again at once, and before anything more goes by them. */
const touch = (host, state) => {
  if (host.scopes === null || state.isOver) return;
  state.isStale = true;
  state.askAfter = 0;
  // Told by the ask itself; a session nobody can tell of stays due.
  renew(host, state).catch(() => {});
};

/**
 * What a feed does before it hands a page over: the rights of its session asked again where they are due. While
 * nobody can tell it waits and asks — nothing is sent, and its position does not move, so nothing is lost — and it
 * never throws: what became of the session is for the feed to look at.
 */
const settleRights = async (host, state, signal) => {
  for (;;) {
    if (!isDue(host, state) || state.isOver || signal?.aborted) return;
    try {
      await renew(host, state);
    } catch (error) {
      if (!isUndecided(error)) return;
      const waiting = new AbortController();
      state.waiting.add(waiting);
      const cut = signal ? AbortSignal.any([signal, waiting.signal]) : waiting.signal;
      await idle(Math.max(state.askAfter - Date.now(), 1), cut);
      state.waiting.delete(waiting);
    }
  }
};

/**
 * Whose connection something is asked for: `leave()` as it goes, and the ask that waits for it — one at a time — gives its
 * turn up. No AbortSignal: one a hello, where most ask nobody, made a hello half as slow again.
 */
class Asker {
  isGone = false;
  // What the ask that waits is told by, or null for none.
  heard = null;

  leave() {
    this.isGone = true;
    this.heard?.();
  }
}

/** The turns of a unit's asks: ASKS_AT_ONCE of them at once, the rest in the order they came. */
class Asks {
  #open = 0;
  // Who waits for a turn: a function each, called with it. A Set: one whose connection is gone leaves from the middle.
  #waiting = new Set();
  // Every one asked and not answered, over the units of a manager, for the gauge.
  #count;
  // The failures since the line that said of one, and when that was.
  #failures = 0;
  #saidAt = -Infinity;

  constructor(count = { open: 0 }) {
    this.#count = count;
  }

  /** An ask failed: a line of the log for it, with how many failed since the last, one in SAID_EVERY at most. */
  failed(logger, node, error) {
    this.#failures++;
    const at = Date.now();
    if (at >= this.#saidAt && at - this.#saidAt < SAID_EVERY) return;
    logger.warn({ event: 'sync.scopes.failed', node, failures: this.#failures, err: error });
    this.#failures = 0;
    this.#saidAt = at;
  }

  /** What `work()` resolves to, begun in its turn; rejects past ASK_TIMEOUT from now, and as its asker leaves. */
  async run(work, asker = null) {
    const { promise: over, reject } = Promise.withResolvers();
    const timer = setTimeout(() => reject(new Error(`No answer within ${ASK_TIMEOUT} ms`)), ASK_TIMEOUT);
    timer.unref?.();
    const gone = () => reject(new Error('Whoever asked is gone'));
    if (asker !== null) asker.heard = gone;
    if (asker?.isGone) gone();
    this.#count.open++;
    try {
      await this.#turn(over);
      try {
        return await Promise.race([work(), over]);
      } finally {
        this.#next();
      }
    } finally {
      this.#count.open--;
      clearTimeout(timer);
      if (asker !== null) asker.heard = null;
    }
  }

  async #turn(over) {
    if (this.#open < ASKS_AT_ONCE) return void this.#open++;
    const { promise: turn, resolve: take } = Promise.withResolvers();
    this.#waiting.add(take);
    try {
      await Promise.race([turn, over]);
    } catch (error) {
      // Handed its turn as it gave up: the next one's.
      if (!this.#waiting.delete(take)) this.#next();
      throw error;
    }
  }

  // A turn handed on, or given back.
  #next() {
    for (const take of this.#waiting) {
      this.#waiting.delete(take);
      return void take();
    }
    this.#open--;
  }
}

module.exports = {
  MAX_ASKS,
  principalOf,
  idOf,
  scopeListOf,
  grantedOf,
  allowedTo,
  standsUntil,
  isDue,
  renew,
  touch,
  settleRights,
  Asker,
  Asks,
};
