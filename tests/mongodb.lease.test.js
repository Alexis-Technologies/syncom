'use strict';

// The MongoDB engine's leases by themselves (src/mongodb/lease.js), over a collection that answers as a server does
// where a transaction keeps a statement from a document: what the engine's own suites cannot make a fake do — a
// holder frozen inside a transaction. tests/engine.mongodb.test.js and tests/locks.test.js hold the rest.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createLeases, mutexErrors } = require('../src/mongodb/lease.js');

// A statement that ran out of its `maxTimeMS`, as the server says it.
const expired = () => Object.assign(new Error('operation exceeded time limit'), { code: 50 });

describe('the MongoDB engine’s leases', () => {
  it('should give a take a third of the lease on the server, less where the wait has less left and never less than a try takes: a document a frozen transaction keeps is a lock held, not a hang', async () => {
    const asked = [];
    const mutexes = {
      async findOneAndUpdate(key, update, options) {
        asked.push(options.maxTimeMS);
        throw expired();
      },
    };
    const leases = createLeases({ mutexes, waits: null, ensure: async () => {} });
    const key = { p: 'board', name: '@slot.web-1' };
    const errors = mutexErrors('board', '@slot.web-1');
    // Asked to fail at once: the server is given a third of the lease, and its giving up is the lock held.
    await assert.rejects(leases.hold(mutexes, key, { mode: 'fail', staleAfter: 3000, queue: false }, errors), {
      code: 'ALX_ERR_LOCKED',
      lock: '@slot.web-1',
      // Busy, not held: no holder was read, a transaction keeps the document.
      reason: 'busy',
      message: /busy/,
    });
    assert.deepStrictEqual(asked, [1000]);
    // Asked to wait 1.3 s of a lease of 9: a statement is given what is left of the wait, not the lease's 3 s —
    // and a second at least, however little is left: a try is a round trip.
    asked.length = 0;
    const began = Date.now();
    await assert.rejects(
      leases.hold(mutexes, key, { mode: 'wait', staleAfter: 9000, poll: 100, timeout: 1300, queue: false }, errors),
      { code: 'ALX_ERR_LOCKED', message: /still held after 1300 ms/ },
    );
    assert.ok(Date.now() - began < 2500, 'the wait ended at its timeout');
    assert.ok(asked.length >= 3, 'asked again while it waited');
    assert.ok(asked[0] > 1000 && asked[0] <= 1300, `the first statement: ${asked[0]} ms`);
    for (const within of asked) assert.ok(within >= 1000 && within <= 1300, `maxTimeMS ${within}`);
    assert.strictEqual(asked.at(-1), 1000, 'the least a try is given');
    // One try (`timeout: 0`) is a try: a second on the server, not a statement of no time.
    asked.length = 0;
    await assert.rejects(
      leases.hold(mutexes, key, { mode: 'wait', staleAfter: 9000, timeout: 0, queue: false }, errors),
      { code: 'ALX_ERR_LOCKED' },
    );
    assert.deepStrictEqual(asked, [1000]);
  });

  it('should hand on any other failure of a take as it is: only a duplicate and a statement out of time are a lock held', async () => {
    const denied = Object.assign(new Error('not authorized on syncom'), { code: 13 });
    const mutexes = {
      async findOneAndUpdate() {
        throw denied;
      },
    };
    const leases = createLeases({ mutexes, waits: null, ensure: async () => {} });
    const held = leases.hold(mutexes, { p: 'board', name: 'job' }, { queue: false }, mutexErrors('board', 'job'));
    await assert.rejects(held, (error) => error === denied);
  });
});
