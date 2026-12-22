'use strict';

// A pause, and what a timer takes — one rule for the whole package: seven copies of the pause and four checks of a
// lease's period (by three rules: a number of one, an integer of two, 30 ms and up at the open) let `staleAfter:
// 1000.5` through the open and refused it at a served MongoDB's door. No requires.

/** The longest period a timer takes, in ms: 2^31 − 1 (more is taken as 1 by setTimeout). */
const MAX_TIMER = 2 ** 31 - 1;

/** Whether `value` is a period a timer takes: an integer of ms, 1 to MAX_TIMER. */
const isPeriod = (value) => Number.isInteger(value) && value >= 1 && value <= MAX_TIMER;

// A pause of `ms` its `signal` cuts short, its timer kept alive or not.
const pauseOf = (ms, signal, isKept) =>
  new Promise((resolve) => {
    if (signal?.aborted) return void resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', done);
      resolve();
    };
    const timer = setTimeout(done, Math.max(0, ms));
    if (!isKept) timer.unref?.();
    signal?.addEventListener?.('abort', done, { once: true });
  });

/**
 * A pause of `ms` its `signal` cuts short (resolved, never rejected: the caller reads the signal), its timer and
 * listener let go of either way: a wait a caller awaits — it keeps the process alive.
 */
const sleep = (ms, signal = null) => pauseOf(ms, signal, true);

/** The same pause in a loop of the instance's own (a feed's poll, a pipeline's retry): it keeps no process alive. */
const idle = (ms, signal = null) => pauseOf(ms, signal, false);

module.exports = { MAX_TIMER, isPeriod, sleep, idle };
