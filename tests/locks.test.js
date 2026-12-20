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
const { acquireNamed } = require('../src/named-lock.js');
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
      await raw.kv.put('locks', 'nightly~gen', JSON.stringify({ gen: 41 }));
      await raw.kv.put('locks', 'nightly~dead~beat', JSON.stringify({ at: since }));
      assert.strictEqual(await db.locks.request('nightly', (lock) => lock.token), 42);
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
      assert.strictEqual(await follower.locks.request('job', (lock) => lock.token), 1, 'the namespace is the medium’s');
      assert.strictEqual(await writer.locks.request('job', (lock) => lock.token), 2);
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
      const held = await acquireNamed({ db: raw, path: 'count', name: 'job', staleAfter: 1000 });
      assert.ok(held.expiresAt > Date.now() && held.token > 2, 'a number skipped, never one again');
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
      assert.strictEqual(await db.locks.request('job', (lock) => lock.token), 1);
      const doc = await client.db('syncom').collection('mutexes').findOne({ p: 'b', name: 'job' });
      assert.strictEqual(doc.gen, 1, 'the engine’s document, not the kv');
      const follower = await createDatabase({ engine, path: 'b', plugins: [locks], logger: false, readOnly: true });
      t.after(() => follower.close());
      assert.strictEqual(await follower.locks.request('job', (lock) => lock.token), 2);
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
      assert.deepStrictEqual(second.locks.query().held, [{ name: 'sync', token: 1 }], 'a follower holds one');
      assert.strictEqual(await first.locks.request('sync', { ifAvailable: true }, (lock) => lock), null);
      port.mount(null);
      await first.close();
      await waitUntil(() => second.leader);
      gate.resolve();
      assert.strictEqual(await holding, false, 'held through the promotion');
      assert.strictEqual(await second.locks.request('sync', (lock) => lock.token), 2);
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
