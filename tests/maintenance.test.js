'use strict';

// The maintenance of a database (src/maintenance.js) by itself: the lock it follows is handed in, so every way it
// can come and go is made to happen here — an ask that fails and is made again, a lock stolen while held, a close
// while an ask is on its way. Over real engines it is tests/suites/many-writers.js.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { Maintenance } = require('../src/maintenance.js');
const { waitUntil } = require('./utils/mesh.js');

const logging = () => {
  const records = [];
  const keep = (level) => (record) => void records.push({ level, ...record });
  return {
    logger: { debug: keep('debug'), info: keep('info'), warn: keep('warn'), error: keep('error') },
    events: () => records.map((record) => `${record.level} ${record.event}`),
    records,
  };
};

describe('the maintenance of a database', () => {
  it('should lead at once where the database has one writer, and follow no lock', async () => {
    const db = { name: 'one' };
    const maintenance = new Maintenance(db, null, logging().logger);
    assert.deepStrictEqual([maintenance.isLeader(), maintenance.db], [true, db]);
    const made = [];
    const stop = maintenance.live((given) => {
      made.push(given);
      return () => made.push('stopped');
    });
    assert.deepStrictEqual(made, [db]);
    assert.deepStrictEqual(maintenance.stats(), { leader: true, changes: 0, live: 1 });
    stop();
    assert.deepStrictEqual(made, [db, 'stopped']);
    await maintenance.close();
    assert.strictEqual(maintenance.isLeader(), false);
  });

  it('should ask again after an ask that failed, lead once granted, and give the lead up where its lock is stolen', async () => {
    const { logger, events, records } = logging();
    const asks = [];
    const released = [];
    let failing = 1;
    const acquire = async (onLost, signal) => {
      asks.push({ onLost, signal });
      if (failing > 0) {
        failing--;
        throw new Error('the medium is away');
      }
      const token = asks.length;
      return { token, release: async () => void released.push(token) };
    };
    const told = [];
    const maintenance = new Maintenance({ name: 'many' }, acquire, logger, (isLeader) => told.push(isLeader));
    const lives = [];
    maintenance.live(() => {
      lives.push(maintenance.isLeader());
      return null;
    });
    // The first making is at once, before any lock; the first ask fails, is said and is made again a second later.
    assert.deepStrictEqual(lives, [false]);
    await waitUntil(() => events().includes('warn maintenance.ask.failed'));
    assert.strictEqual(maintenance.isLeader(), false);
    await waitUntil(() => maintenance.isLeader(), { timeout: 5000 });
    assert.strictEqual(asks.length, 2);
    assert.deepStrictEqual([lives, told], [[false, true], [true]]);
    assert.deepStrictEqual(maintenance.stats(), { leader: true, changes: 1, live: 1 });
    assert.deepStrictEqual(
      records.filter((record) => record.event === 'maintenance.leader').map((record) => [record.leader, record.token]),
      [[true, 2]],
    );
    // Stolen: the lock says so, the live things are made again over a follower, and the lock is asked for again.
    asks[1].onLost(new Error('taken'));
    assert.deepStrictEqual(
      [lives, told],
      [
        [false, true, false],
        [true, false],
      ],
    );
    await waitUntil(() => maintenance.isLeader());
    assert.deepStrictEqual([asks.length, lives.length, told], [3, 4, [true, false, true]]);
    assert.deepStrictEqual(maintenance.stats(), { leader: true, changes: 3, live: 1 });
    // The close lets the lock go, and nothing asks after it.
    await maintenance.close();
    assert.deepStrictEqual([released, maintenance.isLeader()], [[3], false]);
    asks[2].onLost(new Error('late'));
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.strictEqual(asks.length, 3);
  });

  it('should cut an ask on its way short at the close, and let go of a lock granted meanwhile', async () => {
    const granted = Promise.withResolvers();
    const released = [];
    let signalled = null;
    const acquire = (onLost, signal) => {
      signalled = signal;
      return granted.promise;
    };
    const maintenance = new Maintenance({}, acquire, logging().logger);
    maintenance.live(() => null);
    assert.strictEqual(signalled.aborted, false);
    const closing = maintenance.close();
    assert.strictEqual(signalled.aborted, true, 'the ask is told to stop');
    // The lock arrives after the close began: let go of at once, never led.
    granted.resolve({ token: 1, release: async () => void released.push(1) });
    await closing;
    assert.deepStrictEqual([released, maintenance.isLeader()], [[1], false]);
    // An ask that rejects at the close is no failure to say.
    const quiet = logging();
    const failing = Promise.withResolvers();
    const other = new Maintenance({}, () => failing.promise, quiet.logger);
    other.live(() => null);
    const ending = other.close();
    failing.reject(new Error('aborted'));
    await ending;
    assert.deepStrictEqual(quiet.events(), []);
  });
});
