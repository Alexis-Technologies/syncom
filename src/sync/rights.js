'use strict';

// What a user may replicate here: the unit's `scopes(principal, hello)`, asked at hello and again for as long as the
// session lasts. Its answer is the scopes the user may have — a list, `'*'` in it for every one — and a node is granted
// what it asked for of them. The answer is a right as of when it was given: past `revalidate` ms, or once somebody says
// that it may have changed (`touch`), it is asked again BEFORE anything more is taken from the peer or sent to it, and
// what the user may have no more goes (`Session.narrow`, src/sync/sessions.js). A function that cannot say — it threw —
// takes nothing away and lets nothing through: a call is 503, a feed waits and asks again. Whether the user is who it
// says, and may call at all, is the transport's to know (wrpc's `auth`). Requires rules.js, scope.js, grants.js,
// shape.js and sleep.js only.

const { coded, refuse } = require('./rules.js');
const { GLOBAL_SCOPE, isInScope } = require('../scope.js');
const { isException } = require('../grants.js');
const { isStreamName } = require('../shape.js');
const { idle } = require('../sleep.js');

// A feed whose user's rights nobody can tell asks again after this long, doubling up to the second.
const PAUSE = 1000;
const MAX_PAUSE = 30_000;

/** The caller as the transport knows it (wrpc's `context.principal`), or null where nobody signs in. */
const principalOf = (context) => context?.principal ?? null;
/** What tells one caller from another: the principal's `id`, or null. */
const idOf = (principal) => principal?.id ?? null;

// The function's answer as a list of scopes, each once; null for what is none: a function that forgot to answer
// allowed nothing.
const listOf = (answer) => {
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

const isStatus = (error) => Number.isInteger(error?.code) && error.code >= 400 && error.code <= 599;
const isUndecided = (error) => error?.code === 503 && error.details?.check === 'UNDECIDED';

/**
 * The scopes `principal` may have, by the unit's function. An error of the function's with a status of its own is its
 * answer, thrown as it came; no list is 403; any other error is 503 `UNDECIDED`, wrpc's own word beside it — logged
 * once for a session (`state`) until its rights are told again, however often it asks.
 */
const allowedTo = async (host, principal, hello, state = null) => {
  if (host.scopes === null) return [GLOBAL_SCOPE];
  let answer = null;
  try {
    answer = await host.scopes(principal, hello);
  } catch (error) {
    if (isStatus(error)) throw error;
    if (state?.isUndecided !== true) host.logger.warn({ event: 'sync.scopes.failed', node: hello.node, err: error });
    if (state !== null) state.isUndecided = true;
    host.otel.recordRefusal(503, 'UNDECIDED');
    const refused = coded('This host cannot tell now what the caller may sync: ask again', 503, 'UNDECIDED');
    refused.details.reason = 'undecided';
    throw refused;
  }
  const allowed = listOf(answer);
  if (allowed === null) throw refuse(host, 'Not authorized to sync', 403, 'UNAUTHORIZED', hello.node);
  return allowed;
};

/** Whether the rights of a session are to be asked again before anything goes by them — or are being asked now. */
const isDue = (host, state) =>
  host.scopes !== null &&
  state.hello !== null &&
  (state.isStale || state.asking !== null || (host.revalidate > 0 && Date.now() - state.askedAt >= host.revalidate));

// Asked, and asked again where a word came meanwhile that the answer may be of before.
const ask = async (host, state) => {
  try {
    let allowed = null;
    do {
      state.isStale = false;
      allowed = await allowedTo(host, state.principal, state.hello, state);
    } while (state.isStale);
    state.askedAt = Date.now();
    state.isUndecided = false;
    // The next hello stands meanwhile, asked for itself: its rooms are no more this one's to leave.
    if (state.isOver) return;
    // Narrower alone: what the user may have more of is the next hello's. A feed that took up a scope halfway would
    // begin its streams in the middle.
    const granted = grantedOf(state.scopes, allowed);
    const kept = new Set(granted);
    const gone = [];
    for (let i = 0; i < state.scopes.length; i++) {
      if (!kept.has(state.scopes[i]) && !isException(state.scopes[i])) gone.push(state.scopes[i]);
    }
    if (gone.length > 0) state.session.narrow(granted, gone);
  } catch (error) {
    state.isStale = true;
    // Its answer, and no: nothing of the hello stands. (A feed says the same: `endOf`.)
    if (!isUndecided(error)) {
      state.refusal = error;
      state.session.end();
    }
    throw error;
  }
  // The feeds that waited for a word look at once.
  for (const waiting of state.waiting) waiting.abort();
};

/** The rights of a session asked again, once however many wait for the answer. */
const renew = (host, state) => {
  state.asking ??= ask(host, state).finally(() => {
    state.asking = null;
  });
  return state.asking;
};

/** The rights of a session may have changed: asked again at once, and before anything more goes by them. */
const touch = (host, state) => {
  if (host.scopes === null || state.isOver) return;
  state.isStale = true;
  // Told by the ask itself; a session nobody can tell of stays due.
  renew(host, state).catch(() => {});
};

/**
 * What a feed does before it hands a page over: the rights of its session asked again where they are due. While
 * nobody can tell it waits and asks — nothing is sent, and its position does not move, so nothing is lost — and it
 * never throws: what became of the session is for the feed to look at.
 */
const settleRights = async (host, state, signal) => {
  let pause = PAUSE;
  for (;;) {
    if (!isDue(host, state) || state.isOver || signal?.aborted) return;
    try {
      await renew(host, state);
    } catch (error) {
      if (!isUndecided(error)) return;
      const waiting = new AbortController();
      state.waiting.add(waiting);
      const cut = signal ? AbortSignal.any([signal, waiting.signal]) : waiting.signal;
      // Jittered (±25 %): feeds that wait for one store do not ask it in step.
      await idle(pause * (0.75 + Math.random() / 2), cut);
      state.waiting.delete(waiting);
      pause = Math.min(pause * 2, MAX_PAUSE);
    }
  }
};

module.exports = { principalOf, idOf, grantedOf, allowedTo, isDue, renew, touch, settleRights };
