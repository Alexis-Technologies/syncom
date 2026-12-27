'use strict';

// The lock key's takeover (src/lock.js): the right to move ONE incarnation of a lock is a claim made exclusively —
// held by one opener, whatever the order their calls of the store land in. The store here is in memory and hands
// every call to a seeded scheduler: several openers' gets, creates, puts and removes interleave in an order the seed
// picks, a few hundred orders a test. Then what a holder does past its fence: a store that fails is no lost lease,
// a listener that throws ends no beat.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const { acquireKey, beatKeyOf, claimKeyOf, LOCK_FILE } = require('../src/lock.js');
const { waitUntil } = require('./utils/mesh.js');

const KEYS = Object.freeze({ lock: LOCK_FILE, claimOf: (key, id) => `${key}.takeover.${id}`, beat: beatKeyOf });
const coded = (message, code) => Object.assign(new Error(message), { code });
const ERRORS = {
  held: () => coded('held', 'ALX_ERR_LOCKED'),
  still: () => coded('still held', 'ALX_ERR_LOCKED'),
  lost: (path, reason, cause) => Object.assign(coded(`lost: ${reason}`, 'ALX_ERR_LEASE_LOST'), { reason, cause }),
};
// A holder that is gone: a pid nothing runs under, on this host.
const dead = (id) => ({ id, pid: 999_999, host: os.hostname(), started: 1, since: Date.now() - 120_000, ttl: 30_000 });

// A kv in memory whose calls land one at a time, in the order `seed` picks among the calls waiting: each store
// handed out is one opener's, and an opener's own calls keep their order.
const interleaved = (seed) => {
  const data = new Map();
  const waiting = [];
  let state = seed >>> 0;
  let isPumping = false;
  // mulberry32: every bit of it moves — a generator whose low bit alternates never picks one opener three times
  // running, which is the order a lost race needs.
  const roll = (count) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) % count;
  };
  const pump = () => {
    if (isPumping) return;
    isPumping = true;
    // A turn of the event loop a call: the openers' next calls are waiting by then.
    setImmediate(() => {
      isPumping = false;
      if (waiting.length === 0) return;
      const [next] = waiting.splice(roll(waiting.length), 1);
      next();
      pump();
    });
  };
  const call = (fn) =>
    new Promise((resolve, reject) => {
      waiting.push(() => {
        try {
          resolve(fn());
        } catch (error) {
          reject(error);
        }
      });
      pump();
    });
  const store = () => ({
    get: (key) => call(() => data.get(key) ?? null),
    put: (key, value) => call(() => void data.set(key, value)),
    remove: (key) => call(() => void data.delete(key)),
    create: (key, value) =>
      call(() => {
        if (data.has(key)) throw coded('exists', 'EEXIST');
        data.set(key, value);
      }),
  });
  return { data, store };
};

const open = (store, more = {}) =>
  acquireKey({
    store,
    keys: KEYS,
    path: 'db',
    mode: 'fail',
    staleAfter: 30_000,
    poll: 5,
    timeout: 2000,
    errors: ERRORS,
    ...more,
  });

describe('the lock key: a takeover under a claim', () => {
  // Three openers over what `lay` left in the store, in the order `seed` picks: one holds the lock, the others are
  // refused, and no claim is left behind.
  const race = async (seed, lay) => {
    const { data, store } = interleaved(seed);
    data.set(LOCK_FILE, JSON.stringify(dead('gone')));
    lay(data);
    const tries = await Promise.allSettled([open(store()), open(store()), open(store())]);
    const holders = [];
    for (const outcome of tries) {
      if (outcome.status === 'fulfilled') holders.push(outcome.value);
      else assert.strictEqual(outcome.reason.code, 'ALX_ERR_LOCKED', `seed ${seed}: ${outcome.reason.message}`);
    }
    assert.strictEqual(holders.length, 1, `seed ${seed}: ${holders.length} openers hold the lock`);
    assert.strictEqual(JSON.parse(data.get(LOCK_FILE)).id, holders[0].id, `seed ${seed}: the lock names its holder`);
    const claims = [...data.keys()].filter((key) => key.startsWith('lock.json.takeover.'));
    assert.deepStrictEqual(claims, [], `seed ${seed}: no claim left`);
    await holders[0].release();
    assert.strictEqual(data.has(LOCK_FILE), false, `seed ${seed}: released`);
  };

  it('should give a stale lock to one opener, whatever order the calls of three land in', async () => {
    for (let seed = 1; seed <= 120; seed++) await race(seed, () => {});
  });

  // The takeover's guard was ONE key, and a stale one was taken by a read, a remove and a create: of these orders
  // twelve (19, 31, 58, 84, 89, 108, 129, 142…) gave the database to two openers.
  it('should give a stale lock whose taker died mid-takeover to one opener: the claim it left is moved under a claim of its own', async () => {
    for (let seed = 1; seed <= 240; seed++) {
      await race(seed, (data) => {
        data.set(claimKeyOf('gone'), JSON.stringify(dead('taker')));
        // Every fourth order: the one that moved the taker's claim died too.
        if (seed % 4 === 0) data.set(`${claimKeyOf('gone')}.takeover.taker`, JSON.stringify(dead('second')));
      });
    }
  });

  it('should take a stale lock beneath more stale claims than an opener goes down, the deepest long gone, and answer a try either way', async () => {
    // Four takers that died one under the other: deeper than an opener goes (three), the deepest made long ago.
    const data = new Map();
    data.set(LOCK_FILE, JSON.stringify(dead('gone')));
    let key = claimKeyOf('gone');
    const takers = ['t1', 't2', 't3', 't4'];
    for (let i = 0; i < takers.length; i++) {
      data.set(key, JSON.stringify(dead(takers[i])));
      key = `${key}.takeover.${takers[i]}`;
    }
    const store = {
      get: async (k) => data.get(k) ?? null,
      has: async (k) => data.has(k),
      put: async (k, value) => void data.set(k, value),
      remove: async (k) => void data.delete(k),
      create: async (k, value) => {
        if (data.has(k)) throw coded('exists', 'EEXIST');
        data.set(k, value);
      },
      list: async () => [...data.keys()],
    };
    // Beneath them the lock could never be taken, and `fail` never answered (a loop with no deadline).
    const lease = await open(store, { staleAfter: 30_000 });
    assert.strictEqual(JSON.parse(data.get(LOCK_FILE)).id, lease.id);
    await lease.release();
    // A chain whose deepest claim is fresh is a live taker's: `fail` answers LOCKED, at once.
    data.set(LOCK_FILE, JSON.stringify(dead('gone')));
    key = claimKeyOf('gone');
    for (let i = 0; i < takers.length; i++) {
      const fresh = i === takers.length - 1;
      data.set(key, JSON.stringify(fresh ? { ...dead(takers[i]), since: Date.now() } : dead(takers[i])));
      key = `${key}.takeover.${takers[i]}`;
    }
    await assert.rejects(open(store, { staleAfter: 30_000 }), { code: 'ALX_ERR_LOCKED' });
  });

  it('should judge a holder whose beat comes from the future by whether it moves: the same beat a lease on is a holder gone', async () => {
    const data = new Map();
    // A holder on another host whose clock ran a minute ahead, gone now: its last beat is a minute in the future.
    data.set(
      LOCK_FILE,
      JSON.stringify({ id: 'ahead', pid: 1, host: 'elsewhere', since: Date.now() - 120_000, ttl: 100 }),
    );
    data.set(beatKeyOf('ahead'), JSON.stringify({ at: Date.now() + 60_000 }));
    const store = {
      get: async (k) => data.get(k) ?? null,
      has: async (k) => data.has(k),
      put: async (k, value) => void data.set(k, value),
      remove: async (k) => void data.delete(k),
      create: async (k, value) => {
        if (data.has(k)) throw coded('exists', 'EEXIST');
        data.set(k, value);
      },
      list: async () => [...data.keys()],
    };
    // Waited for, it is taken once its beat stood still a lease long — not a minute on, when this clock passes it.
    const started = Date.now();
    const lease = await open(store, { mode: 'wait', staleAfter: 100, poll: 10, timeout: 5000 });
    assert.ok(Date.now() - started < 5000);
    assert.strictEqual(JSON.parse(data.get(LOCK_FILE)).id, lease.id);
    await lease.release();
  });

  it('should judge a beat that reads torn only once it reads so twice apart: a live holder in the middle of a write keeps its lock', async () => {
    // A holder on another host — judged by its beat alone — beating as it should; its beat file is caught between its
    // truncation and its write, for two reads in a row.
    const data = new Map();
    data.set(
      LOCK_FILE,
      JSON.stringify({ id: 'live', pid: 1, host: 'elsewhere', since: Date.now() - 120_000, ttl: 30_000 }),
    );
    data.set(beatKeyOf('live'), JSON.stringify({ at: Date.now() }));
    let torn = 2;
    const store = {
      get: async (key) => {
        if (key === beatKeyOf('live') && torn > 0) {
          torn--;
          return '';
        }
        return data.get(key) ?? null;
      },
      has: async (key) => data.has(key),
      put: async (key, value) => void data.set(key, value),
      remove: async (key) => void data.delete(key),
      create: async (key, value) => {
        if (data.has(key)) throw coded('exists', 'EEXIST');
        data.set(key, value);
      },
      list: async () => [...data.keys()],
    };
    // Read empty twice at once, the beat was none, the lock aged by its `since`: taken from a live holder.
    await assert.rejects(open(store), { code: 'ALX_ERR_LOCKED' });
    assert.strictEqual(JSON.parse(data.get(LOCK_FILE)).id, 'live');
  });

  it('should take a lock that does not read under the mark of one, by one opener', async () => {
    for (let seed = 1; seed <= 60; seed++) {
      const { data, store } = interleaved(seed);
      data.set(LOCK_FILE, 'not json {');
      const tries = await Promise.allSettled([open(store()), open(store())]);
      const held = tries.filter((outcome) => outcome.status === 'fulfilled');
      assert.strictEqual(held.length, 1, `seed ${seed}`);
      await held[0].value.release();
    }
  });

  // The lock was read and removed in two calls with nothing held between them: of these orders four (55, 80, 116,
  // 219) removed the lock an opener had just taken over.
  it('should never remove a lock another opener took over while its former holder lets go', async () => {
    for (let seed = 1; seed <= 240; seed++) {
      const { data, store } = interleaved(seed);
      // A holder whose lease lapsed unbeaten (away past it), still here to let go — and an opener that takes over.
      const real = Date.now;
      const holder = await open(store(), { staleAfter: 40 });
      Date.now = () => real() + 60_000;
      let taken = null;
      try {
        const settled = await Promise.allSettled([holder.release(), open(store(), { staleAfter: 40 })]);
        assert.strictEqual(settled[0].status, 'fulfilled', `seed ${seed}: ${settled[0].reason?.message}`);
        if (settled[1].status === 'fulfilled') taken = settled[1].value;
      } finally {
        Date.now = real;
      }
      if (taken === null) continue;
      // The taker's lock is the taker's: its former holder's release took nothing of it.
      assert.strictEqual(
        JSON.parse(data.get(LOCK_FILE) ?? '{}').id,
        taken.id,
        `seed ${seed}: the taker's lock is gone`,
      );
      await taken.release();
    }
  });
});

describe('the lock key: a holder past its fence', () => {
  // A store whose calls fail while `down`, counted.
  const failing = () => {
    const data = new Map();
    const state = { down: false, failed: 0 };
    const call = (fn) => async () => {
      if (state.down) {
        state.failed++;
        throw coded('the medium is down', 'EIO');
      }
      return fn();
    };
    const store = {
      get: (key) => call(() => data.get(key) ?? null)(),
      put: (key, value) => call(() => void data.set(key, value))(),
      remove: (key) => call(() => void data.delete(key))(),
      create: (key, value) =>
        call(() => {
          if (data.has(key)) throw coded('exists', 'EEXIST');
          data.set(key, value);
        })(),
    };
    return { data, state, store };
  };

  it('should keep its lease through a store that fails: the write that asks hears the store, and the lock is taken again once it answers', async () => {
    const { data, state, store } = failing();
    const lost = [];
    const gated = { isGated: true, staleAfter: 300, poll: 20, onLost: (error) => lost.push(error) };
    const lease = await open(store, gated);
    const events = [];
    lease.subscribe((event) => events.push(event.state));
    assert.strictEqual(lease.check(), true);
    // Past the fence with the medium down: the lock cannot be taken again — which is not another opener in.
    const real = Date.now;
    Date.now = () => real() + 250;
    try {
      state.down = true;
      await assert.rejects(async () => lease.check(), { code: 'EIO' }, 'the write hears the store');
      await assert.rejects(async () => lease.check(), { code: 'EIO' });
      assert.deepStrictEqual(lost, [], 'nobody took the lock: nothing lost');
      assert.strictEqual(JSON.parse(data.get(LOCK_FILE)).id, lease.id);
      assert.ok(events.includes('late'));
      // The medium answers again: the lock is this holder's still, taken again under its claim.
      state.down = false;
      assert.strictEqual(await lease.check(), true);
    } finally {
      Date.now = real;
    }
    assert.deepStrictEqual(lost, []);
    assert.ok(events.includes('renewed'));
    await lease.release();
    assert.strictEqual(data.has(LOCK_FILE), false);
  });

  it('should ask for its lock again by its timer while the store is down, and lose it only to another opener', async () => {
    const { data, state, store } = failing();
    const lost = [];
    const gated = { isGated: true, staleAfter: 90, poll: 10, onLost: (error) => lost.push(error.reason) };
    const lease = await open(store, gated);
    state.down = true;
    // Past the lease with nothing asked: the timer alone tries, and tries again — waited for, not slept for.
    await waitUntil(() => state.failed >= 3, { timeout: 5000 });
    assert.deepStrictEqual(lost, []);
    // Another opener takes the lapsed lock meanwhile (its own store is up): now it IS lost.
    data.set(LOCK_FILE, JSON.stringify({ ...dead('theirs'), pid: process.pid, since: Date.now() }));
    state.down = false;
    await waitUntil(() => lost.length > 0, { timeout: 5000 });
    assert.deepStrictEqual(lost, ['taken']);
    assert.strictEqual(lease.check(), false);
  });

  it('should lose a lease nothing asks to a store that fails, late and with its cause, while the lock is still its own', async () => {
    const { data, state, store } = failing();
    const lost = [];
    // A named lock's: its holder's work runs on, so a lock it cannot take again is told lost before it lapses.
    const lease = await open(store, { staleAfter: 90, poll: 10, onLost: (error) => lost.push(error) });
    state.down = true;
    await waitUntil(() => lost.length > 0, { timeout: 5000 });
    // Told once: the timer that told it is not armed again.
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.strictEqual(lost.length, 1, 'told once');
    assert.deepStrictEqual([lost[0].code, lost[0].reason, lost[0].cause.code], ['ALX_ERR_LEASE_LOST', 'late', 'EIO']);
    assert.strictEqual(lease.check(), false);
    assert.strictEqual(JSON.parse(data.get(LOCK_FILE)).id, lease.id, 'nobody else in');
    state.down = false;
    await lease.release();
    assert.strictEqual(data.has(LOCK_FILE), false, 'let go of once the store answers');
  });

  it('should beat on past a listener that throws', async () => {
    const { data, store } = failing();
    const lease = await open(store, { staleAfter: 60, poll: 10 });
    const heard = [];
    lease.subscribe(() => {
      throw new Error('a logger that throws');
    });
    lease.subscribe((event) => heard.push(event.state));
    const beats = () => heard.filter((state) => state === 'renewed').length;
    await waitUntil(() => beats() >= 3, { timeout: 5000 });
    assert.strictEqual(lease.check(), true);
    assert.ok(Date.now() - JSON.parse(data.get(beatKeyOf(lease.id))).at < 60);
    await lease.release();
  });
});
