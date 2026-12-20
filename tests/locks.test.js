'use strict';

// Named locks (@alexify/syncom/locks): the suite over every engine — memory, files, SQLite, IndexedDB, MongoDB (the
// fake, and the driver under MONGODB_URL) and an engine over a message port — then what is a medium's own: a holder
// gone taken over by its beat, the `locks` namespace a follower writes and a copy leaves, the wrappers handing the
// engine's mutex through, `/shared`'s locks through a promotion.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { MessageChannel } = require('node:worker_threads');
const { IDBFactory, IDBKeyRange } = require('fake-indexeddb');
require('./utils/quiet-sqlite.js');
const { createDatabase, memoryEngine } = require('../src/all/all.js');
const { locks } = require('../src/locks/locks.js');
const { filesEngine } = require('../src/files/files.js');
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

const served = (inner) => {
  const { port1, port2 } = new MessageChannel();
  serveEngine(inner, port1);
  return remoteEngine(port2, { name: inner.name, capabilities: inner.capabilities });
};

const deps = { createDatabase, locks };

describe('Named locks', () => {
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
      const database = connected.db(name);
      return { engine: mongoEngine({ client: connected, name }), path: `d-${++n}`, steal: stealMongo(database) };
    }, deps);
    it('should drop what it made', async () => {
      if (client === null) return;
      await client.db(name).dropDatabase();
      await client.close();
    });
  });

  describe("what a medium's own", () => {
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
      await new Promise((resolve) => setTimeout(resolve, 80));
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
      assert.strictEqual(await sweepCounts({ db: raw }), 2);
      const left = (await raw.kv.list('locks')).filter((key) => key.endsWith('~gen')).sort();
      assert.deepStrictEqual(left, ['order-2~gen', 'order-3~gen']);
      await holding.release();
      // A name whose count went is granted above what it handed out before: the clock is in the token.
      assert.ok((await grant('order-1')) > old);
      // An engine that holds named locks itself keeps no counts in the kv.
      const mongo = await mongoEngine({ client: createFakeMongo() }).open('names');
      t.after(() => mongo.close());
      assert.strictEqual(await sweepCounts({ db: mongo }), 0);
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
