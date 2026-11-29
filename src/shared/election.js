'use strict';

// Who leads among the instances of one database in one browser profile, or
// one process: Web Locks where the platform has them — `locks.request(name,
// { mode: 'exclusive' }, held)` resolves when the lock is granted, and a
// grant outlives nothing but its holder (a tab that dies lets go) — else a
// heartbeat over a BroadcastChannel-shaped `channel` (`postMessage`,
// `addEventListener('message')` or `onmessage`, `close`): a candidate claims
// with its token and waits one beat; a leader says `lead` every `heartbeat`
// ms; a candidate that hears no leader for `misses` beats and no smaller
// claim in its round leads; a leader that hears a lead from a smaller token
// yields (`onLost`). The election is re-armable: `onLead` fires at EVERY
// grant, the first included (never before `elect()` returns, so a listener
// attached right after it hears it), `yield()` lets the lock (or the lead)
// go and `request()` asks for it again — an instance that could not open as
// the leader steps aside and comes back. Two leaders at once never write at once: the database's own
// lock is the last word, and a claimant it refuses tries again. A
// `follower` never leads (a tab beside a SharedWorker that does). Requires argument-errors.js and random.js only.

const { ArgumentError } = require('../argument-errors.js');
const { randomText } = require('../random.js');

const DEFAULT_HEARTBEAT = 1000;
const DEFAULT_MISSES = 3;

const randomToken = () => `${Date.now().toString(36)}${randomText(8)}`;

const listen = (channel, listener) => {
  if (typeof channel.addEventListener === 'function') {
    channel.addEventListener('message', listener);
    return () => channel.removeEventListener?.('message', listener);
  }
  // A channel without addEventListener takes its one handler as `onmessage`, which also starts a port.
  channel.onmessage = listener;
  return () => {
    // The same fallback: only the handler this listen set is taken off.
    if (channel.onmessage === listener) channel.onmessage = null;
  };
};

/**
 * `{ leader, token, mode, onLead, onLost, yield, request, release }`: `onLead(listener)` is called at every
 * grant, the first included (answers the off), `leader` is whether this instance leads now (false on return),
 * `mode` is `'locks'`, `'heartbeat'`, `'follower'` (never leads) or `'alone'` (neither given: this instance leads
 * a microtask later — one process, one instance); `yield()` steps aside, `request()` asks again, `release()`
 * leaves for good.
 */
const elect = ({
  name,
  locks = null,
  channel = null,
  follower = false,
  heartbeat = DEFAULT_HEARTBEAT,
  misses = DEFAULT_MISSES,
  token = randomToken(),
} = {}) => {
  if (typeof name !== 'string' || name.length === 0) throw new ArgumentError('elect(): name is required');
  // A timer takes 2^31 − 1 ms at most: past it Node fires after 1 ms.
  if (!Number.isFinite(heartbeat) || heartbeat <= 0 || heartbeat > 2 ** 31 - 1) {
    throw new ArgumentError('elect(): heartbeat must be a positive number, 2^31 − 1 at most');
  }
  if (!Number.isInteger(misses) || misses < 1) throw new ArgumentError('elect(): misses must be a positive integer');
  if (typeof follower !== 'boolean') throw new ArgumentError('elect(): follower must be a boolean');
  let isLeader = false;
  let isReleased = false;
  const leads = new Set();
  const lost = new Set();
  const granted = () => {
    isLeader = true;
    for (const listener of leads) listener();
  };
  const taken = () => {
    isLeader = false;
    for (const listener of lost) listener();
  };
  const result = {
    token,
    mode: 'alone',
    get leader() {
      return isLeader;
    },
    onLead(listener) {
      leads.add(listener);
      return () => leads.delete(listener);
    },
    onLost(listener) {
      lost.add(listener);
      return () => lost.delete(listener);
    },
    yield() {
      isLeader = false;
    },
    request() {
      if (!isReleased && !isLeader) granted();
    },
    release() {
      isReleased = true;
      isLeader = false;
    },
  };

  if (follower) {
    result.mode = 'follower';
    result.request = () => {};
    return result;
  }

  if (locks !== null && typeof locks?.request === 'function') {
    result.mode = 'locks';
    // `wanted`: whether a grant is to be kept when it comes; `pending`: a request in flight; `free` lets the held
    // grant go. A yield before the grant lets the lock go the moment it is granted.
    let isWanted = true;
    let isPending = false;
    let free = null;
    const request = () => {
      isWanted = true;
      if (isReleased || isPending || isLeader) return;
      isPending = true;
      const held = Promise.withResolvers();
      free = held.resolve;
      locks
        .request(name, { mode: 'exclusive' }, () => {
          isPending = false;
          if (isReleased || !isWanted) return undefined;
          granted();
          return held.promise;
        })
        .catch(() => {
          // The request was aborted — the lock stolen from under a holder: a loss, said; before a grant, nothing.
          isPending = false;
          if (isLeader) taken();
        });
    };
    result.yield = () => {
      isWanted = false;
      if (isLeader) {
        isLeader = false;
        free?.();
      }
    };
    result.request = request;
    result.release = () => {
      isReleased = true;
      isWanted = false;
      isLeader = false;
      free?.();
    };
    // The first request a microtask later: a free lock may be granted inside `request()` (Node's `navigator.locks`
    // does), and `onLead` attached right after `elect()` must hear that grant. A yield or a release in the same tick
    // stands: nothing is asked.
    queueMicrotask(() => {
      if (isWanted) request();
    });
    return result;
  }

  if (channel !== null && typeof channel?.postMessage === 'function') {
    result.mode = 'heartbeat';
    let lastLead = 0;
    let hasRival = false;
    let isSuspended = false;
    const say = (kind) => {
      try {
        // A BroadcastChannel's postMessage takes no target origin.
        // oxlint-disable-next-line unicorn/require-post-message-target-origin
        channel.postMessage({ syncom: name, t: kind, token });
      } catch {
        // A closed channel: the next beat tells.
      }
    };
    const hear = (event) => {
      const message = event !== null && typeof event === 'object' && 'data' in event ? event.data : event;
      if (message === null || typeof message !== 'object' || message.syncom !== name || message.token === token) return;
      if (message.t === 'lead') {
        lastLead = Date.now();
        // Two leaders — the smaller token stays; this one yields, and claims again once the other goes quiet.
        if (isLeader && message.token < token) taken();
      } else if (message.t === 'claim') {
        if (isLeader) say('lead');
        else if (message.token < token) hasRival = true;
      } else if (message.t === 'bye') {
        // The leader left: a claim round — every candidate says so, and the smallest token leads at the next beat.
        lastLead = 0;
        if (!isLeader && !isSuspended) say('claim');
      }
    };
    const unlisten = listen(channel, hear);
    const tick = () => {
      if (isReleased) return;
      if (isLeader) return void say('lead');
      if (!isSuspended && Date.now() - lastLead >= misses * heartbeat && !hasRival) {
        say('lead');
        granted();
      }
      hasRival = false;
    };
    say('claim');
    lastLead = Date.now() - (misses - 1) * heartbeat;
    const timer = setInterval(tick, heartbeat);
    result.yield = () => {
      isSuspended = true;
      if (isLeader) {
        isLeader = false;
        say('bye');
      }
    };
    result.request = () => {
      if (isReleased || isLeader) return;
      isSuspended = false;
      lastLead = Date.now();
      say('claim');
    };
    result.release = () => {
      isReleased = true;
      clearInterval(timer);
      if (isLeader) say('bye');
      isLeader = false;
      unlisten();
    };
    return result;
  }

  // Nothing to elect with: one instance, the leader — granted a microtask later, as a free lock is, so `onLead`
  // attached right after `elect()` hears it.
  queueMicrotask(() => result.request());
  return result;
};

module.exports = { DEFAULT_HEARTBEAT, DEFAULT_MISSES, elect };
