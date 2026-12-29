'use strict';

// Named locks (@alexify/syncom/locks): the suite over every engine — memory, files, SQLite, IndexedDB, MongoDB (the
// fake, and the driver under MONGODB_URL) and an engine over a message port — then what is a medium's own: a holder
// gone taken over by its beat, the `locks` namespace a follower writes and a copy leaves, the wrappers handing the
// engine's mutex through, `/shared`'s locks through a promotion.

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { MessageChannel } = require('node:worker_threads');
const { IDBFactory, IDBKeyRange } = require('fake-indexeddb');
require('./utils/quiet-sqlite.js');
const { createDatabase, memoryEngine } = require('../src/all/all.js');
const { locks } = require('../src/locks/locks.js');
const { filesEngine } = require('../src/fs/files.js');
const nodeFsi = require('../src/fsi.js');
const { sqliteEngine } = require('../src/sqlite/sqlite.js');
const { idbEngine } = require('../src/idb/idb.js');
const { mongoEngine } = require('../src/mongodb/mongodb.js');
const { serveEngine, remoteEngine, copyEngine } = require('../src/engines/engines.js');
const { blobsEngine, memoryBlobs } = require('../src/blobs/blobs.js');
const { openShared } = require('../src/shared/shared.js');
const { acquireNamed, sweepCounts } = require('../src/named-lock.js');
const { acquireSlot } = require('../src/slot.js');
const { processInfo } = require('../src/runtime.js');
const { createFakeMongo } = require('./utils/fake-mongo.js');
const { createFakeLocks } = require('./utils/fake-locks.js');
const { createLeaderPort } = require('./utils/fake-port.js');
const { waitUntil } = require('./utils/mesh.js');
const { turn } = require('./utils/clock.js');
const { serviceSkip } = require('./utils/services.js');
const { runLockTests } = require('./suites/locks.js');

let n = 0;

// Another holder of a name behind the store's back: the kv lock taken away (the holder's next beat finds it gone).
const stealKv = async (raw, name) => raw.kv.remove('locks', name);
// The engine's document taken by another owner, its generation one up: what a takeover does.
const stealMongo = (database) => async (raw, name) =>
  database
    .collection('mutexes')
    .updateOne({ p: raw.path, name }, [{ $set: { owner: 'thief', gen: { $add: ['$gen', 1] } } }]);

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), 'syncom-locks-'));

// Closed with the describe: an open port keeps the file's process, which would then end under --test-force-exit alone.
const ports = [];
const served = (inner) => {
  const { port1, port2 } = new MessageChannel();
  ports.push(port1);
  serveEngine(inner, port1, { logger: false });
  return remoteEngine(port2, { name: inner.name, capabilities: inner.capabilities });
};

const deps = { createDatabase, locks };

describe('Named locks', () => {
  after(() => {
    for (const port of ports) port.close();
  });
  describe('over the memory engine', () => {
    runLockTests(() => ({ engine: memoryEngine(), path: `m-${++n}`, steal: stealKv }), deps);
  });
  describe('over the files engine', () => {
    runLockTests(
      async () => ({ engine: filesEngine(nodeFsi), path: path.join(await tmp(), 'db'), steal: stealKv }),
      deps,
    );
  });
  describe('over SQLite', () => {
    runLockTests(() => ({ engine: sqliteEngine(), path: `/s-${++n}`, steal: stealKv }), deps);
  });
  describe('over IndexedDB', () => {
    runLockTests(
      () => ({
        engine: idbEngine({ indexedDB: new IDBFactory(), IDBKeyRange, channel: null }),
        path: `i-${++n}`,
        steal: stealKv,
      }),
      deps,
    );
  });
  describe("over MongoDB (the fake): the engine's own mutex", () => {
    runLockTests(() => {
      const client = createFakeMongo();
      return { engine: mongoEngine({ client }), path: `g-${++n}`, steal: stealMongo(client.db('syncom')) };
    }, deps);
  });
  describe('over an engine across a message port', () => {
    runLockTests(() => ({ engine: served(memoryEngine()), path: `r-${++n}`, steal: stealKv }), deps);
  });
  describe('over MongoDB across a message port: the mutex crosses', () => {
    runLockTests(() => {
      const client = createFakeMongo();
      return { engine: served(mongoEngine({ client })), path: `rg-${++n}`, steal: stealMongo(client.db('syncom')) };
    }, deps);
  });
  describe('over MongoDB (the driver)', { skip: serviceSkip('MONGODB_URL') }, () => {
    let client = null;
    const name = `syncom_locks_${process.pid}`;
    const connect = async () => {
      if (client !== null) return client;
      const { MongoClient } = require('mongodb');
      client = await new MongoClient(process.env.MONGODB_URL).connect();
      return client;
    };
    runLockTests(async () => {
      const connected = await connect();
      const steal = stealMongo(connected.db(name));
      // A third of a lease is what the server has for a take: 50 ms of one of 150 were not enough for a loaded one.
      return { engine: mongoEngine({ client: connected, name }), path: `d-${++n}`, steal, lease: 3000 };
    }, deps);
    it('should drop what it made', async () => {
      if (client === null) return;
      await client.db(name).dropDatabase();
      await client.close();
    });
  });

  describe("what a medium's own", () => {
    it('should count a lock the close let go of as closed and a wait its caller cut short as aborted, never as lost or failed', async () => {
      // A telemetry writer of the application's own: what the locks record, how each ended.
      const recorded = [];
      const telemetry = {
        enabled: true,
        withSpan: (name, attributes, fn) => fn(null),
        endSpan() {},
        recordError() {},
        recordLock: (phase, ms, result) => void recorded.push(`${phase}:${result}`),
      };
      const db = await createDatabase({
        engine: memoryEngine(),
        path: 'results',
        plugins: [locks],
        logger: false,
        telemetry,
      });
      const holding = Promise.withResolvers();
      const held = db.locks.request('job', (lease) => {
        holding.resolve();
        return new Promise((resolve) => lease.signal.addEventListener('abort', resolve, { once: true }));
      });
      held.catch(() => {});
      await holding.promise;
      // A wait for the name the caller gives up.
      const controller = new AbortController();
      const waiting = db.locks.request('job', { signal: controller.signal }, () => 'never');
      controller.abort(new Error('the caller went away'));
      await assert.rejects(waiting);
      await db.close();
      await assert.rejects(held, { code: 'ALX_ERR_CLOSED' });
      assert.ok(recorded.includes('held:closed'), recorded.join(' '));
      assert.ok(!recorded.includes('held:lost'), recorded.join(' '));
      assert.ok(recorded.includes('wait:aborted'), recorded.join(' '));
      assert.ok(!recorded.includes('wait:error'), recorded.join(' '));
    });

    it('should let go of a name whose grant could not read its lock back: free for the next request', async (t) => {
      const inner = memoryEngine();
      // The read of the lock just made, after its count, fails once: the medium hiccups.
      let armed = false;
      let isSpent = false;
      const engine = {
        ...inner,
        open: async (at, options) => {
          const db = await inner.open(at, options);
          const kv = {
            ...db.kv,
            create: async (ns, key, value) => {
              const made = await db.kv.create(ns, key, value);
              if (ns === 'locks' && key === 'job' && !isSpent) armed = true;
              return made;
            },
            get: (ns, key) => {
              if (armed && ns === 'locks' && key === 'job') {
                armed = false;
                isSpent = true;
                return Promise.reject(new Error('ECONNRESET: the medium failed a read'));
              }
              return db.kv.get(ns, key);
            },
          };
          return { ...db, kv };
        },
      };
      const db = await createDatabase({ engine, path: 'grant', plugins: [locks], logger: false, defer: 0 });
      t.after(() => db.close());
      await assert.rejects(
        db.locks.request('job', () => 'never'),
        /the medium failed a read/,
      );
      // Its lease was let go of with the request: the name is free at once, not LOCKED for good.
      assert.strictEqual(await db.locks.request('job', { ifAvailable: true }, (lease) => lease !== null), true);
    });

    it('should lose a name whose medium hangs at its fence, before another instance can take it', async (t) => {
      const inner = memoryEngine();
      // The first instance's engine: the `locks` namespace stops answering once `hang` is set — a mount that hangs,
      // never one that fails.
      let hang = false;
      const never = new Promise(() => {});
      const engine = {
        ...inner,
        open: async (at, options) => {
          const db = await inner.open(at, options);
          const kv = {};
          for (const name of ['get', 'has', 'list', 'put', 'remove', 'create']) {
            if (typeof db.kv[name] !== 'function') continue;
            kv[name] = (ns, ...rest) => (hang && ns === 'locks' ? never : db.kv[name](ns, ...rest));
          }
          return { ...db, kv };
        },
      };
      const lock = { staleAfter: 300, poll: 20 };
      const db = await createDatabase({ engine, path: 'hung', plugins: [locks], logger: false, defer: 0, lock });
      const raw = await inner.open('hung', { logger: null });
      const other = db.locks[Symbol.for('syncom.locks.over')](raw, lock);
      t.after(async () => {
        await other.close();
        await raw.close();
        await db.close();
      });
      let signal = null;
      const held = Promise.withResolvers();
      const first = db.locks.request('job', async (lease) => {
        signal = lease.signal;
        hang = true;
        held.resolve();
        await new Promise((resolve) => lease.signal.addEventListener('abort', resolve, { once: true }));
        return 'A';
      });
      first.catch(() => {});
      await held.promise;
      // B takes the name once A's beat is stale: by then A was told, at its fence.
      const abortedWhenTaken = await other.request('job', { timeout: 2000 }, () => signal.aborted);
      assert.strictEqual(abortedWhenTaken, true, 'A was told before B held the name');
      assert.strictEqual(signal.reason.code, 'ALX_ERR_LOCK_LOST');
    });

    it('should take a named lock over from a holder that is gone, by its beat, the token counting on', async (t) => {
      const engine = memoryEngine();
      const db = await createDatabase({
        engine,
        path: 'gone',
        plugins: [locks],
        logger: false,
        lock: { staleAfter: 200 },
      });
      t.after(() => db.close());
      const raw = await engine.open('gone');
      t.after(() => raw.close());
      // A holder of this process that stopped beating (a terminated worker) left its lock and its count.
      const since = Date.now() - 1000;
      const body = { id: 'dead', pid: process.pid, threadId: 9, host: os.hostname(), started: null, since, ttl: 200 };
      body.space = processInfo().space;
      await raw.kv.create('locks', 'nightly', JSON.stringify(body));
      // A count ahead of this clock (a holder elsewhere whose clock runs fast): counted on from, never below it.
      const ahead = Date.now() + 3_600_000;
      await raw.kv.put('locks', 'nightly~gen', JSON.stringify({ gen: ahead, at: since }));
      await raw.kv.put('locks', 'nightly~dead~beat', JSON.stringify({ at: since }));
      assert.strictEqual(await db.locks.request('nightly', (lock) => lock.token), ahead + 1);
      assert.strictEqual(await raw.kv.get('locks', 'nightly~dead~beat'), null, 'its beat taken with it');
      // A live holder is waited for, never taken.
      const live = { ...body, id: 'live', since: Date.now(), ttl: 60_000 };
      await raw.kv.create('locks', 'held', JSON.stringify(live));
      await assert.rejects(
        db.locks.request('held', { timeout: 30 }, () => 1),
        { code: 'ALX_ERR_LOCKED', lock: 'held' },
      );
    });

    it('should let a follower take named locks, and a copy leave the locks namespace behind', async (t) => {
      const engine = memoryEngine();
      const writer = await createDatabase({ engine, path: 'w', plugins: [locks], logger: false, defer: 0 });
      const follower = await createDatabase({ engine, path: 'w', plugins: [locks], logger: false, readOnly: true });
      t.after(() => follower.close());
      const asked = Date.now();
      const first = await follower.locks.request('job', (lock) => lock.token);
      assert.ok(first >= asked, 'the namespace is the medium’s: a follower counts in it');
      assert.ok((await writer.locks.request('job', (lock) => lock.token)) > first);
      await writer.insert({ title: 'x' });
      await writer.close();
      await follower.close();
      const target = memoryEngine();
      await copyEngine(engine, target, { path: 'w' });
      const copied = await target.open('w');
      t.after(() => copied.close());
      assert.deepStrictEqual(await copied.kv.list('locks'), [], 'a lock is its holder’s');
      assert.ok((await copied.kv.list('')).includes('node.json'));
    });

    it('should hand out nothing once its count failed or the lock went before it, and say when a lease lapses', async (t) => {
      const engine = memoryEngine();
      const raw = await engine.open('count');
      t.after(() => raw.close());
      const over = (put) => ({ ...raw, kv: { ...raw.kv, put } });
      // A count the medium refused: the lock let go of, the failure thrown.
      const refusing = over(async (ns, key, value, options) => {
        if (key.endsWith('~gen')) throw new Error('disk full');
        return raw.kv.put(ns, key, value, options);
      });
      await assert.rejects(acquireNamed({ db: refusing, path: 'count', name: 'job' }), { message: 'disk full' });
      assert.strictEqual(await raw.kv.get('locks', 'job'), null, 'let go of');
      // Taken between the lock and its count (this opener paused past its lease): no token handed out.
      const thief = {
        id: 'thief',
        pid: process.pid,
        host: os.hostname(),
        started: null,
        since: Date.now(),
        ttl: 60_000,
      };
      const stealing = over(async (ns, key, value, options) => {
        if (key.endsWith('~gen') && (await raw.kv.get('locks', 'job')) !== null) {
          await raw.kv.remove('locks', 'job');
          await raw.kv.create('locks', 'job', JSON.stringify(thief));
        }
        return raw.kv.put(ns, key, value, options);
      });
      await assert.rejects(acquireNamed({ db: stealing, path: 'count', name: 'job', mode: 'fail' }), {
        code: 'ALX_ERR_LOCKED',
        lock: 'job',
      });
      assert.strictEqual(JSON.parse(await raw.kv.get('locks', 'job')).id, 'thief', 'the other holder’s lock stays');
      await raw.kv.remove('locks', 'job');
      await assert.rejects(acquireNamed({ db: stealing, path: 'count', name: 'job', mode: 'wait', timeout: 0 }), {
        code: 'ALX_ERR_LOCKED',
        message: /still held after 0 ms/,
      });
      await raw.kv.remove('locks', 'job');
      const counted = JSON.parse(await raw.kv.get('locks', 'job~gen')).gen;
      const held = await acquireNamed({ db: raw, path: 'count', name: 'job', staleAfter: 1000 });
      assert.ok(held.expiresAt > Date.now() && held.token > counted, 'a number skipped, never one again');
      await held.release();
      assert.strictEqual(held.expiresAt, null);
      // The engine's own: its lease's lapse as it says it.
      const mongo = await mongoEngine({ client: createFakeMongo() }).open('count');
      t.after(() => mongo.close());
      const mutex = await acquireNamed({ db: mongo, path: 'count', name: 'job', staleAfter: 1000 });
      assert.ok(mutex.expiresAt > Date.now());
      await mutex.release();
      assert.strictEqual(mutex.expiresAt, null);
    });

    it("should tell a named lock lost, late, where its medium fails past the fence — and keep a slot's until the medium answers", async (t) => {
      const raw = await memoryEngine().open('down');
      t.after(() => raw.close());
      let isDown = false;
      const failing =
        (name) =>
        async (...args) => {
          if (isDown) throw Object.assign(new Error('the medium is down'), { code: 'EIO' });
          return raw.kv[name](...args);
        };
      const kv = { ...raw.kv };
      for (const name of ['get', 'put', 'create', 'remove']) kv[name] = failing(name);
      const db = { ...raw, kv };
      const lost = { job: [], slot: [] };
      const lease = { staleAfter: 90, poll: 10 };
      const job = await acquireNamed({
        db,
        path: 'down',
        name: 'job',
        ...lease,
        onLost: (error) => lost.job.push(error),
      });
      const held = await acquireSlot({
        db,
        path: 'down',
        instance: null,
        slots: 4,
        mode: 'fail',
        ...lease,
        onLost: (error) => lost.slot.push(error),
      });
      isDown = true;
      await waitUntil(() => lost.job.length === 1, { timeout: 2000 });
      // Nothing asks a named lock before its holder's work goes on: told lost while the lock is still its own.
      const { code, reason, cause } = lost.job[0];
      assert.deepStrictEqual([code, reason, cause.code], ['ALX_ERR_LOCK_LOST', 'late', 'EIO']);
      await turn(80);
      assert.deepStrictEqual(lost.slot, [], 'the medium asks a slot’s holder at every write: late, never lost');
      isDown = false;
      await waitUntil(() => held.lock.expiresAt > Date.now(), { timeout: 2000 });
      assert.deepStrictEqual(lost.slot, [], 'beaten again once the medium answers');
      assert.strictEqual(lost.job.length, 1, 'told once');
      await held.lock.release();
      await job.release();
      assert.deepStrictEqual(
        (await raw.kv.list('locks')).filter((key) => !key.endsWith('~gen')),
        [],
        'no lock, beat or claim left',
      );
    });

    it('should hand a token above every one before though a holder that stalled past its lease lays its old count over the newer ones', async () => {
      // One kv, a view of it an opener: A's writes stall from its count on (a process stopped, a mount that hangs).
      const data = new Map();
      const stalled = Promise.withResolvers();
      const resume = Promise.withResolvers();
      let isStalled = false;
      const kvOf = (tag) => ({
        get: async (ns, key) => data.get(`${ns}/${key}`) ?? null,
        has: async (ns, key) => data.has(`${ns}/${key}`),
        list: async () => [],
        put: async (ns, key, value) => {
          if (tag === 'a' && (isStalled || key.endsWith('~gen'))) {
            isStalled = true;
            stalled.resolve();
            await resume.promise;
          }
          data.set(`${ns}/${key}`, value);
        },
        remove: async (ns, key) => void data.delete(`${ns}/${key}`),
        create: async (ns, key, value) => {
          if (data.has(`${ns}/${key}`)) throw Object.assign(new Error('exists'), { code: 'EEXIST' });
          data.set(`${ns}/${key}`, value);
        },
      });
      const take = (tag, mode) =>
        acquireNamed({ db: { kv: kvOf(tag) }, path: 'db', name: 'job', mode, staleAfter: 60, poll: 10, timeout: 3000 });
      const first = await take('z', 'fail');
      await first.release();
      const a = take('a', 'fail');
      // A made the lock, read the count and laid one of its own — which has not landed, and neither does a beat.
      await stalled.promise;
      // Its lease lapses unbeaten: B takes the name over, then C.
      const b = await take('b', 'wait');
      assert.ok(b.token > first.token);
      await b.release();
      const c = await take('c', 'fail');
      assert.ok(c.token > b.token);
      // A's writes land now: its old count over C's. It finds the lock is not its own and hands out nothing.
      resume.resolve();
      await assert.rejects(a, { code: 'ALX_ERR_LOCKED', lock: 'job' });
      const laid = JSON.parse(data.get('locks/job~gen')).gen;
      assert.ok(laid < c.token, `the count went back: ${laid} under ${c.token}`);
      await c.release();
      // A count alone handed D the number C held (6, 7, then 7 again); the clock is past every one of them.
      const d = await take('d', 'fail');
      assert.ok(d.token > c.token, `${d.token} above ${c.token}`);
      await d.release();
    });

    it('should count a grant a tick of the clock past the making of its lock: two grants never share a millisecond', async (t) => {
      const raw = await memoryEngine().open('ticks');
      t.after(() => raw.close());
      const tokens = [];
      const counts = [];
      for (let i = 0; i < 40; i++) {
        const held = await acquireNamed({ db: raw, path: 'ticks', name: 'fast', mode: 'fail' });
        tokens.push(held.token);
        counts.push(JSON.parse(await raw.kv.get('locks', 'fast~gen')).at);
        await held.release();
      }
      for (let i = 1; i < tokens.length; i++) {
        assert.ok(tokens[i] > tokens[i - 1], `grant ${i}: ${tokens[i]} above ${tokens[i - 1]}`);
        assert.ok(counts[i] > counts[i - 1], `grant ${i} counted in a millisecond of its own`);
      }
      // Each is the clock's reading at its count: a count that was laid back cannot bring one of them again.
      assert.deepStrictEqual(tokens, counts);
    });

    it('should take the counts of names nobody asked for in a week out of the medium, and keep a held name’s and a late one’s', async (t) => {
      const raw = await memoryEngine().open('names');
      t.after(() => raw.close());
      const week = 7 * 24 * 60 * 60 * 1000;
      const grant = async (name) => {
        const held = await acquireNamed({ db: raw, path: 'names', name, mode: 'fail' });
        await held.release();
        return held.token;
      };
      const old = await grant('order-1');
      await grant('order-2');
      await grant('order-3');
      const backdate = async (name, ms) => {
        const counted = JSON.parse(await raw.kv.get('locks', `${name}~gen`));
        await raw.kv.put('locks', `${name}~gen`, JSON.stringify({ ...counted, at: counted.at - ms }));
      };
      await backdate('order-1', week + 1000);
      await backdate('order-2', week + 1000);
      // order-2 is held now, however old its count; order-3 was counted lately; a count of no time is as old as any.
      const holding = await acquireNamed({ db: raw, path: 'names', name: 'order-2', mode: 'fail' });
      await backdate('order-2', week + 1000);
      await raw.kv.put('locks', 'order-4~gen', JSON.stringify({ gen: 9 }));
      assert.deepStrictEqual(await sweepCounts({ db: raw }), { removed: 2, listed: 5 });
      const left = (await raw.kv.list('locks')).filter((key) => key.endsWith('~gen')).sort();
      assert.deepStrictEqual(left, ['order-2~gen', 'order-3~gen']);
      await holding.release();
      // A name whose count went is granted above what it handed out before: the clock is in the token.
      assert.ok((await grant('order-1')) > old);
      // An engine that holds named locks itself keeps no counts in the kv.
      const mongo = await mongoEngine({ client: createFakeMongo() }).open('names');
      t.after(() => mongo.close());
      assert.deepStrictEqual(await sweepCounts({ db: mongo }), { removed: 0, listed: 0 });
    });

    it('should sweep the counts of many names as often as they grow: what the sweeps read stays within a few reads a name', async () => {
      // What the sweeps list is what they read: one count a key listed.
      let listed = 0;
      const memory = memoryEngine();
      const engine = {
        ...memory,
        open: async (at, options) => {
          const db = await memory.open(at, options);
          const list = async (ns, ...rest) => {
            const keys = await db.kv.list(ns, ...rest);
            if (ns === 'locks') listed += keys.length;
            return keys;
          };
          return { ...db, kv: { ...db.kv, list } };
        },
      };
      const db = await createDatabase({ engine, path: 'orders', plugins: [locks], logger: false });
      // A lock an order: every name asked for once.
      const names = 2048;
      for (let i = 0; i < names; i++) await db.locks.request(`order-${i}`, () => null);
      // The close waits for a sweep that runs.
      await db.close();
      assert.ok(listed <= 3 * names, `${listed} keys read for ${names} names`);
    });

    it('should have a waiter read the tickets of its own name alone, never those of every name waited for', async () => {
      let most = 0;
      const memory = memoryEngine();
      const engine = {
        ...memory,
        open: async (at, options) => {
          const db = await memory.open(at, options);
          const list = async (ns, ...rest) => {
            const keys = await db.kv.list(ns, ...rest);
            if (ns === 'waits') most = Math.max(most, keys.length);
            return keys;
          };
          return { ...db, kv: { ...db.kv, list } };
        },
      };
      // Five hundred others wait for names of their own: tickets of a live process, this one's.
      const raw = await memory.open('line');
      const { host, started, space } = processInfo();
      const ticket = JSON.stringify({
        id: 'x',
        pid: process.pid,
        host,
        started,
        space,
        since: Date.now(),
        ttl: 600_000,
      });
      for (let i = 0; i < 500; i++) await raw.kv.put('waits', `order-${i}~${'0'.repeat(9)}~w${i}`, ticket);
      await raw.close();
      const db = await createDatabase({ engine, path: 'line', plugins: [locks], logger: false });
      const other = db.locks[Symbol.for('syncom.locks.over')](await engine.open('line', { logger: null }));
      const holding = Promise.withResolvers();
      const letGo = Promise.withResolvers();
      const held = db.locks.request('job', async () => {
        holding.resolve();
        await letGo.promise;
      });
      await holding.promise;
      await assert.rejects(
        other.request('job', { timeout: 300 }, () => 'never'),
        { code: 'ALX_ERR_LOCKED' },
      );
      letGo.resolve();
      await held;
      await other.close();
      await db.close();
      assert.ok(most > 0, 'the line was read');
      assert.ok(most <= 2, `${most} tickets read for one name`);
    });

    it('should have the instance that leads the maintenance sweep the counts, whether it lets go of a lock or not', async (t) => {
      const week = 7 * 24 * 60 * 60 * 1000;
      const old = () => JSON.stringify({ gen: 1, at: Date.now() - week - 1000 });
      // One writer leads from its open: the count a process before it left goes — no locks plugin, no release.
      const engine = memoryEngine();
      const raw = await engine.open('led');
      t.after(() => raw.close());
      await raw.kv.put('locks', 'left~gen', old());
      await raw.kv.put('locks', 'late~gen', JSON.stringify({ gen: 2, at: Date.now() }));
      const one = await createDatabase({ engine, path: 'led', logger: false, defer: 0 });
      t.after(() => one.close().catch(() => {}));
      await waitUntil(async () => (await raw.kv.get('locks', 'left~gen')) === null);
      assert.notStrictEqual(await raw.kv.get('locks', 'late~gen'), null, 'a count asked for lately stays');
      // A follower writes nothing: what it finds stays for the writer.
      await raw.kv.put('locks', 'left~gen', old());
      const follower = await createDatabase({ engine, path: 'led', logger: false, readOnly: true });
      await turn(30);
      await follower.close();
      assert.notStrictEqual(await raw.kv.get('locks', 'left~gen'), null, 'never a follower’s sweep');
      await one.close();
      // Several writers: an instance sweeps once it leads, and the maintenance is asked for from the first live
      // thing on — an instance nothing asked to lead sweeps nothing.
      const medium = sqliteEngine({ poll: 10 });
      t.after(() => medium.close());
      const fleet = { engine: medium, path: 'fleet', logger: false, writers: 'many' };
      await (await createDatabase(fleet)).close();
      const root = await medium.open('fleet');
      t.after(() => root.close());
      await root.kv.put('locks', 'left~gen', old());
      const instance = await createDatabase(fleet);
      t.after(() => instance.close().catch(() => {}));
      await turn(50);
      assert.notStrictEqual(await root.kv.get('locks', 'left~gen'), null, 'nobody leads yet: nothing swept');
      const stop = instance.maintenance.live(() => () => {});
      await waitUntil(() => instance.maintenance.isLeader());
      await waitUntil(async () => (await root.kv.get('locks', 'left~gen')) === null);
      stop();
    });

    it('should sweep at an instance’s first release and every 256th, and keep nothing of a name it let go of', async (t) => {
      const engine = memoryEngine();
      const raw = await engine.open('many');
      t.after(() => raw.close());
      const week = 7 * 24 * 60 * 60 * 1000;
      // What a process before this one left: a count nobody asked for in a week.
      await raw.kv.put('locks', 'left~gen', JSON.stringify({ gen: 1, at: Date.now() - week - 1000 }));
      const warned = [];
      const logger = { debug() {}, info() {}, warn: (record) => warned.push(record), error() {} };
      const db = await createDatabase({ engine, path: 'many', plugins: [locks], logger, defer: 0 });
      t.after(() => db.close());
      await db.locks.request('order-0', () => {});
      await waitUntil(async () => (await raw.kv.get('locks', 'left~gen')) === null);
      // 300 names a lock each, their counts a week old by the time the next sweep is due (the 257th release).
      const counts = async () => (await raw.kv.list('locks')).filter((key) => key.endsWith('~gen')).length;
      for (let i = 1; i <= 255; i++) await db.locks.request(`order-${i}`, () => {});
      assert.strictEqual(await counts(), 256, 'a count a name until the sweep is due');
      const keys = await raw.kv.list('locks');
      for (const key of keys) {
        const counted = JSON.parse(await raw.kv.get('locks', key));
        await raw.kv.put('locks', key, JSON.stringify({ ...counted, at: counted.at - week - 1000 }));
      }
      await db.locks.request('order-256', () => {});
      await waitUntil(async () => (await counts()) === 1);
      assert.deepStrictEqual(db.locks.query(), { held: [], pending: [] });
      // A medium that fails the sweep fails no release: said, and the lock let go of.
      const flaky = {
        ...engine,
        open: async (...args) => {
          const handle = await engine.open(...args);
          const list = (ns) => (ns === 'locks' ? Promise.reject(new Error('the medium is down')) : handle.kv.list(ns));
          return { ...handle, kv: { ...handle.kv, list } };
        },
      };
      const other = await createDatabase({ engine: flaky, path: 'other', plugins: [locks], logger, defer: 0 });
      t.after(() => other.close());
      assert.strictEqual(await other.locks.request('job', () => 'ran'), 'ran');
      await waitUntil(() => warned.some((record) => record.event === 'locks.sweep.failed'));
    });

    // One kv, a view of it an instance, its calls counted.
    const mediumOf = async (t, at) => {
      const raw = await memoryEngine().open(at);
      t.after(() => raw.close());
      const calls = { get: 0, list: 0, put: 0, create: 0, remove: 0 };
      const kv = { ...raw.kv };
      for (const name of Object.keys(calls)) {
        kv[name] = (...args) => {
          calls[name]++;
          return raw.kv[name](...args);
        };
      }
      const ask = (name, options) =>
        acquireNamed({ db: { ...raw, kv }, path: at, name, poll: 10, staleAfter: 3000, ...options });
      return { raw, calls, ask };
    };
    const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    it('should grant a name to those who wait for it in the order they came, among every instance over the medium', async (t) => {
      const { raw, calls, ask } = await mediumOf(t, 'line');
      const holder = await ask('job', { mode: 'fail' });
      const order = [];
      const waiting = [];
      for (let i = 0; i < 10; i++) {
        waiting.push(
          ask('job', { mode: 'wait', timeout: 20_000 }).then(async (held) => {
            order.push(i);
            await pause(5);
            await held.release();
            return held.token;
          }),
        );
        // A ticket's place is its millisecond: the next comes after it.
        await pause(3);
      }
      await waitUntil(async () => (await raw.kv.list('waits')).length === 10);
      const tickets = await raw.kv.list('waits');
      assert.ok(
        tickets.every((key) => /^job~[0-9a-z]{9}~[0-9a-z]+$/.test(key)),
        tickets[0],
      );
      // While the name is held: the head asks for the lock every poll, the k-th in line looks every k polls.
      const before = { ...calls, at: Date.now() };
      await pause(300);
      // A rate over the time that really went by: a loaded machine stretches the pause and the polls with it.
      const spent = Date.now() - before.at;
      const asked = calls.get - before.get + (calls.list - before.list);
      assert.ok(
        asked < 330 * (spent / 300),
        `${asked} reads by ten waiters in ${spent} ms (each one polling: 600 / 300 ms)`,
      );
      await holder.release();
      const tokens = await Promise.all(waiting);
      assert.deepStrictEqual(order, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], 'first come, first served');
      for (let i = 1; i < tokens.length; i++) assert.ok(tokens[i] > tokens[i - 1]);
      assert.deepStrictEqual(await raw.kv.list('waits'), [], 'a ticket leaves with its waiter');
    });

    it('should pass no live ticket — ifAvailable neither — and take a dead one out of the line', async (t) => {
      const { raw, ask } = await mediumOf(t, 'tickets');
      const holder = await ask('job', { mode: 'fail' });
      const waiter = ask('job', { mode: 'wait', poll: 80, timeout: 20_000 });
      await waitUntil(async () => (await raw.kv.list('waits')).length === 1);
      await holder.release();
      // Free this moment, and one waits for it: a newcomer that will not wait is told held, and takes nothing.
      await assert.rejects(ask('job', { mode: 'fail' }), { code: 'ALX_ERR_LOCKED', lock: 'job' });
      assert.strictEqual(await raw.kv.get('locks', 'job'), null, 'not taken past the one that waits');
      const first = await waiter;
      // Two tickets nobody stands behind: a process that is gone, and one that stopped writing its own.
      const { space } = processInfo();
      const body = {
        id: 'gone',
        pid: 2 ** 31 - 1,
        host: os.hostname(),
        started: 1,
        space,
        since: Date.now(),
        ttl: 3000,
      };
      await raw.kv.put('waits', 'job~000000001~gone', JSON.stringify(body));
      const aged = { ...body, id: 'aged', pid: process.pid, started: processInfo().started, since: Date.now() - 4000 };
      await raw.kv.put('waits', 'job~000000002~aged', JSON.stringify(aged));
      await raw.kv.put('waits', 'job~000000003~torn', 'not json {');
      const next = ask('job', { mode: 'wait', timeout: 20_000 });
      await pause(40);
      await first.release();
      const second = await next;
      assert.deepStrictEqual(await raw.kv.list('waits'), [], 'the dead tickets taken out by the one behind them');
      await second.release();
      // Another name's tickets are no place in this one's line.
      await raw.kv.put(
        'waits',
        'job-2~000000001~other',
        JSON.stringify({ ...body, pid: process.pid, started: aged.started }),
      );
      const free = await ask('job', { mode: 'fail' });
      await free.release();
    });

    it('should take its ticket out when a wait is given up, at its timeout or by its signal, and write it again while it waits', async (t) => {
      const { raw, ask } = await mediumOf(t, 'leave');
      const holder = await ask('job', { mode: 'fail' });
      await assert.rejects(ask('job', { mode: 'wait', timeout: 60 }), { code: 'ALX_ERR_LOCKED' });
      assert.deepStrictEqual(await raw.kv.list('waits'), []);
      const stop = new AbortController();
      const cut = ask('job', { mode: 'wait', timeout: 20_000, signal: stop.signal });
      await waitUntil(async () => (await raw.kv.list('waits')).length === 1);
      stop.abort(new Error('shutting down'));
      await assert.rejects(cut, /shutting down/);
      assert.deepStrictEqual(await raw.kv.list('waits'), []);
      // A waiter of a short lease writes its ticket again every third of it: live for as long as it waits.
      const patient = ask('job', { mode: 'wait', staleAfter: 90, timeout: 20_000 });
      await waitUntil(async () => (await raw.kv.list('waits')).length === 1);
      const [key] = await raw.kv.list('waits');
      const made = JSON.parse(await raw.kv.get('waits', key)).since;
      await waitUntil(async () => JSON.parse(await raw.kv.get('waits', key)).since > made + 25);
      // The holder's own lease is three seconds: not stale to the waiter, which goes on waiting.
      await holder.release();
      const held = await patient;
      await held.release();
      assert.deepStrictEqual(await raw.kv.list('waits'), []);
    });

    it('should grant an engine’s own named lock in the order its waiters came, a round trip a poll for the head, and pass no live ticket', async (t) => {
      const client = createFakeMongo();
      const engine = mongoEngine({ client, name: 'line' });
      const database = client.db('line');
      const waits = database.collection('waits');
      const mutexes = database.collection('mutexes');
      const handles = [];
      const open = async () => {
        const handle = await engine.open('app');
        handles.push(handle);
        return handle;
      };
      t.after(() => Promise.all(handles.map((handle) => handle.close())));
      const ask = async (options) =>
        acquireNamed({ db: await open(), path: 'app', name: 'job', poll: 10, staleAfter: 3000, ...options });
      const holder = await ask({ mode: 'fail' });
      const order = [];
      const waiting = [];
      for (let i = 0; i < 6; i++) {
        waiting.push(
          ask({ mode: 'wait', timeout: 20_000 }).then(async (held) => {
            order.push(i);
            await pause(5);
            await held.release();
            return held.token;
          }),
        );
        await pause(4);
      }
      await waitUntil(async () => (await waits.countDocuments({ p: 'app', name: 'job' })) === 6);
      // The head asks for the lock, one statement a poll; the others count the tickets ahead, the k-th every k polls.
      const calls = { take: 0, count: 0 };
      const take = mutexes.findOneAndUpdate.bind(mutexes);
      const count = waits.countDocuments.bind(waits);
      mutexes.findOneAndUpdate = (...args) => {
        calls.take++;
        return take(...args);
      };
      waits.countDocuments = (...args) => {
        calls.count++;
        return count(...args);
      };
      const from = Date.now();
      await pause(300);
      const scale = (Date.now() - from) / 300;
      assert.ok(
        calls.take <= 45 * scale,
        `${calls.take} takes in ${Date.now() - from} ms: the head's alone (six polling: 180 / 300 ms)`,
      );
      assert.ok(calls.count <= 75 * scale, `${calls.count} looks at the line by the five behind it`);
      // A newcomer that will not wait passes nobody, though the name is free this moment.
      waits.countDocuments = count;
      mutexes.findOneAndUpdate = take;
      await holder.release();
      await assert.rejects(ask({ mode: 'fail' }), { code: 'ALX_ERR_LOCKED', lock: 'job' });
      const tokens = await Promise.all(waiting);
      assert.deepStrictEqual(order, [0, 1, 2, 3, 4, 5], 'first come, first served');
      for (let i = 1; i < tokens.length; i++) assert.ok(tokens[i] > tokens[i - 1]);
      assert.strictEqual(await waits.countDocuments({ p: 'app' }), 0, 'a ticket leaves with its waiter');
      // A ticket its waiter left behind counts for nothing once its lease went by, and the server takes it in the hour.
      await waits.insertOne({
        p: 'app',
        name: 'job',
        id: 'gone',
        since: new Date(0),
        seen: new Date(Date.now() - 4000),
      });
      const free = await ask({ mode: 'fail' });
      await free.release();
      client.advance(2 * 60 * 60 * 1000);
      assert.strictEqual(client.expire(), 1);
      assert.strictEqual(await waits.countDocuments({ p: 'app' }), 0);
      // A slot is tried, never waited for in turn: no look at the line.
      waits.countDocuments = () => assert.fail('a slot stands in no line');
      const slot = await acquireSlot({
        db: await open(),
        path: 'app',
        instance: null,
        slots: 2,
        mode: 'fail',
        staleAfter: 3000,
      });
      await slot.lock.release();
      waits.countDocuments = count;
      // remove(path) takes the path's tickets with its mutexes.
      await waits.insertOne({ p: 'app', name: 'job', id: 'left', since: new Date(), seen: new Date() });
      await engine.remove('app');
      assert.strictEqual(await waits.countDocuments({ p: 'app' }), 0);
    });

    it('should ask less and less often in a wait that may last for good, and take the name within twenty polls of its release', async (t) => {
      // Over the kv: the reads of one that waits for the maintenance while another instance leads.
      const { raw, calls, ask } = await mediumOf(t, 'patient');
      const leader = await ask('@maintenance', { mode: 'fail' });
      const waiting = ask('@maintenance', { mode: 'wait', timeout: Infinity, isPatient: true });
      await waitUntil(async () => (await raw.kv.list('waits')).length === 1);
      const before = { reads: calls.get + calls.list, at: Date.now() };
      await pause(600);
      const spent = Date.now() - before.at;
      const reads = calls.get + calls.list - before.reads;
      // 10, 20, 40, 80, 160, then 200 ms apart (twenty polls): a handful of looks, where every poll was sixty.
      assert.ok(reads <= 30 * (spent / 600), `${reads} reads in ${spent} ms by one patient waiter (a poll each: 120)`);
      const released = calls.get + calls.list;
      await leader.release();
      const next = await waiting;
      // Taken at its first ask after the release (or the one in flight): a few reads, whatever the time between.
      assert.ok(
        calls.get + calls.list - released <= 10,
        `taken ${calls.get + calls.list - released} reads after the release`,
      );
      await next.release();
      // Over MongoDB: one statement an ask, as far apart.
      const client = createFakeMongo();
      const engine = mongoEngine({ client, name: 'patient' });
      const mutexes = client.db('patient').collection('mutexes');
      const first = await engine.open('app');
      const second = await engine.open('app');
      t.after(() => Promise.all([first.close(), second.close()]));
      const held = await acquireNamed({ db: first, path: 'app', name: '@maintenance', mode: 'fail' });
      const options = { path: 'app', name: '@maintenance', mode: 'wait', poll: 10, staleAfter: 3000, isPatient: true };
      const patient = acquireNamed({ db: second, ...options });
      let takes = 0;
      const take = mutexes.findOneAndUpdate.bind(mutexes);
      mutexes.findOneAndUpdate = (...args) => {
        takes++;
        return take(...args);
      };
      const started = Date.now();
      await pause(600);
      const took = Date.now() - started;
      assert.ok(takes <= 12 * (took / 600), `${takes} statements in ${took} ms (a poll each: 60 / 600 ms)`);
      mutexes.findOneAndUpdate = take;
      await held.release();
      await (await patient).release();
    });

    it('should try the free slots alone where the engine says which are held, and wait for one further and further apart', async (t) => {
      const client = createFakeMongo();
      const engine = mongoEngine({ client, name: 'slots' });
      const mutexes = client.db('slots').collection('mutexes');
      const handles = [];
      const open = async () => {
        const handle = await engine.open('app');
        handles.push(handle);
        return handle;
      };
      t.after(() => Promise.all(handles.map((handle) => handle.close())));
      const slot = async (more) =>
        acquireSlot({
          db: await open(),
          path: 'app',
          instance: null,
          slots: 4,
          mode: 'fail',
          staleAfter: 3000,
          ...more,
        });
      const held = [await slot(), await slot(), await slot()];
      assert.deepStrictEqual(
        held.map((one) => one.slot),
        ['0', '1', '2'],
      );
      // The fourth instance: one read of the names held, one take — of slot 3, the free one.
      const calls = { take: 0, find: 0 };
      const take = mutexes.findOneAndUpdate.bind(mutexes);
      const find = mutexes.find.bind(mutexes);
      mutexes.findOneAndUpdate = (...args) => {
        calls.take++;
        return take(...args);
      };
      mutexes.find = (...args) => {
        calls.find++;
        return find(...args);
      };
      const fourth = await slot();
      assert.deepStrictEqual([fourth.slot, calls.take, calls.find], ['3', 1, 1], 'slot K was K tries that failed');
      // Every slot held: a wait asks which are held, further and further apart, and takes the first one let go of.
      calls.take = 0;
      calls.find = 0;
      const waiting = slot({ mode: 'wait', poll: 10, timeout: 20_000 });
      const asked = Date.now();
      await pause(600);
      const waited = Date.now() - asked;
      assert.ok(
        calls.find <= 12 * (waited / 600) && calls.take === 0,
        `${calls.find} looks and ${calls.take} takes in ${waited} ms`,
      );
      await held[1].lock.release();
      const fifth = await waiting;
      assert.strictEqual(fifth.slot, '1');
      mutexes.findOneAndUpdate = take;
      mutexes.find = find;
      for (const one of [held[0], held[2], fourth, fifth]) await one.lock.release();
    });

    it('should refuse a named lock over a kv without an exclusive create, naming it', async () => {
      const db = {
        path: 'p',
        kv: {
          get: async () => null,
          put: async () => {},
          has: async () => false,
          list: async () => [],
          remove: async () => {},
        },
      };
      await assert.rejects(acquireNamed({ db, path: 'p', name: 'x' }), {
        name: 'DataError',
        code: 'ALX_ERR_LOCK_UNSUPPORTED',
        details: { path: 'p', lock: 'x' },
      });
    });

    it("should hand the engine's mutex through the blobs wrapper and over the read-only view", async (t) => {
      const client = createFakeMongo();
      const engine = blobsEngine(mongoEngine({ client }), memoryBlobs());
      const db = await createDatabase({ engine, path: 'b', plugins: [locks], logger: false, defer: 0 });
      t.after(() => db.close());
      const asked = Date.now();
      const first = await db.locks.request('job', (lock) => lock.token);
      assert.ok(first >= asked, 'the server’s clock in ms where the name was never leased');
      const doc = await client.db('syncom').collection('mutexes').findOne({ p: 'b', name: 'job' });
      assert.strictEqual(doc.gen, first, 'the engine’s document, not the kv');
      const follower = await createDatabase({ engine, path: 'b', plugins: [locks], logger: false, readOnly: true });
      t.after(() => follower.close());
      assert.ok((await follower.locks.request('job', (lock) => lock.token)) > first);
    });

    it('should hold a follower’s shared.locks by the lease the shared database was asked for', async (t) => {
      const engine = memoryEngine();
      const election = { locks: createFakeLocks() };
      const port = createLeaderPort();
      const open = async (lock) => {
        const shared = await openShared({
          createDatabase,
          engine,
          path: 'lease',
          plugins: [locks],
          logger: false,
          defer: 0,
          channel: port.dial,
          election,
          grace: 20,
          failover: 3000,
          lock,
        });
        if (shared.leader) port.mount(shared.serve());
        t.after(() => shared.close().catch(() => {}));
        return shared;
      };
      const raw = await engine.open('lease');
      t.after(() => raw.close());
      const leader = await open({ staleAfter: 900, poll: 10 });
      const follower = await open({ staleAfter: 900, poll: 10 });
      assert.deepStrictEqual([leader.leader, follower.leader], [true, false]);
      // A follower's own database is opened without a lock: its named locks were held by the default lease (30 s).
      for (const shared of [leader, follower]) {
        const ttl = await shared.locks.request('job', async () => JSON.parse(await raw.kv.get('locks', 'job')).ttl);
        assert.strictEqual(ttl, 900, shared.leader ? 'the leader' : 'a follower');
      }
      // A lease no timer takes is refused where the store is made, never beaten every millisecond.
      const over = leader.db.locks[Symbol.for('syncom.locks.over')];
      for (const lock of [{ staleAfter: '900' }, { poll: 0 }, { staleAfter: Infinity }]) {
        assert.throws(() => Reflect.apply(over, leader.db.locks, [raw, lock]), { name: 'ArgumentError' });
      }
    });

    it('should hold a lock of shared.locks through the promotion of its instance', async (t) => {
      const engine = memoryEngine();
      const election = { locks: createFakeLocks() };
      const port = createLeaderPort();
      const open = async () => {
        const shared = await openShared({
          createDatabase,
          engine,
          path: 'tabs',
          plugins: [locks],
          logger: false,
          defer: 0,
          channel: port.dial,
          election,
          grace: 20,
          failover: 3000,
        });
        const mount = () => port.mount(shared.serve());
        if (shared.leader) mount();
        shared.on('leader', mount);
        t.after(() => shared.close().catch(() => {}));
        return shared;
      };
      const first = await open();
      const second = await open();
      assert.deepStrictEqual([first.leader, second.leader], [true, false]);
      const gate = Promise.withResolvers();
      const holding = second.locks.request('sync', async (lock) => {
        await gate.promise;
        return lock.signal.aborted;
      });
      await waitUntil(() => second.locks.query().held.length === 1);
      const [{ name, token }] = second.locks.query().held;
      assert.ok(name === 'sync' && Number.isSafeInteger(token) && token > 0, 'a follower holds one');
      assert.strictEqual(await first.locks.request('sync', { ifAvailable: true }, (lock) => lock), null);
      port.mount(null);
      await first.close();
      await waitUntil(() => second.leader);
      gate.resolve();
      assert.strictEqual(await holding, false, 'held through the promotion');
      assert.ok((await second.locks.request('sync', (lock) => lock.token)) > token);
      const store = second.locks;
      await second.close();
      await assert.rejects(
        store.request('sync', () => 1),
        { code: 'ALX_ERR_CLOSED' },
      );
      assert.throws(() => second.locks, { code: 'ALX_ERR_CLOSED' }, 'as every member of a closed facade');
    });
  });
});
