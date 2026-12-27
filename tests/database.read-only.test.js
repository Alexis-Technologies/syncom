'use strict';

// A follower (`readOnly: true`) over the engine another instance writes
// through: it reads, refuses every write, holds no lock, and — over an engine
// with a change stream — hears what the writer lands. And the lease an engine
// holds a database by (MongoDB): ALX_ERR_LOCKED while held, taken once lapsed, lost
// to its holder when another instance takes it.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
// node:sqlite is experimental: Node says so once per process at the require, which this test is not about.
process.removeAllListeners('warning');
process.on('warning', (warning) => {
  // Any other warning is printed: the test means it to be seen.
  // oxlint-disable-next-line no-console
  if (warning.name !== 'ExperimentalWarning') console.error(warning.stack);
});
const { createDatabase, memoryEngine, memory, filesEngine } = require('../src/all/all.js');
const { mongoEngine } = require('../src/mongodb/mongodb.js');
const { sqliteEngine } = require('../src/sqlite/sqlite.js');
const { createFakeMongo } = require('./utils/fake-mongo.js');
const { readOnlyDb } = require('../src/readonly.js');
const { hasStreams } = require('../src/blobs/stream.js');
const { DB } = require('../src/symbols.js');
const { waitUntil } = require('./utils/mesh.js');
const { bytesOf, pattern } = require('./suites/blobs.js');

const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));
const base = { logger: false, defer: 0, schema: { entities: { Note: {} } } };

describe('a read-only database', () => {
  it('should open a follower beside the writer without a lock, read what it wrote and refuse every write with READ_ONLY', async () => {
    const engine = memoryEngine();
    const writer = await createDatabase({ ...base, path: 'app', engine });
    const id = await writer.insert({ title: 'Draft', $type: 'Note' });
    await writer.push(id, 'body', 'x'.repeat(2000));
    await writer.tag('v1');
    const follower = await createDatabase({ ...base, path: 'app', engine, readOnly: true });
    assert.strictEqual(follower.stats().readOnly, true);
    assert.strictEqual(follower.stats().lock, null, 'no lock of its own: the writer holds the database');
    assert.deepStrictEqual(
      { ...writer.stats().lock, expiresAt: typeof writer.stats().lock.expiresAt },
      {
        kind: 'kv',
        mode: 'fail',
        expiresAt: 'number',
        lost: false,
        late: false,
      },
    );
    assert.strictEqual(follower.nodeId, writer.nodeId, 'the same node: it is the same database');
    assert.strictEqual((await follower.get(id)).title, 'Draft');
    assert.strictEqual((await follower.get(id)).body.length, 2000);
    assert.deepStrictEqual(await follower.list(), [id]);
    assert.strictEqual(follower.hasRecord(id), true);
    assert.deepStrictEqual((await follower.at('v1').get(id)).title, 'Draft');
    assert.strictEqual((await follower.Note.select({ title: 'Draft' }).fetch()).length, 1);
    const refused = { code: 'ALX_ERR_READ_ONLY', path: 'app', lease: false };
    await assert.rejects(() => follower.insert({ title: 'no' }), refused);
    await assert.rejects(() => follower.update(id, { title: 'no' }), refused);
    await assert.rejects(() => follower.delete(id), refused);
    await assert.rejects(() => follower.transact(async (tx) => tx.insert({})), refused);
    await assert.rejects(() => follower.tag('v2'), refused);
    await assert.rejects(() => follower.repair(id), refused);
    await assert.rejects(() => follower.applyRemote([]), refused);
    assert.strictEqual((await writer.get(id)).title, 'Draft', 'the writer saw nothing of it');
    await assert.rejects(
      () => createDatabase({ ...base, path: 'app', engine, readOnly: true, sync: { connect: () => null } }),
      { name: 'ArgumentError', message: /does not dial/ },
    );
    assert.throws(() => createDatabase({ ...base, readOnly: 'yes' }), { name: 'ArgumentError', message: /boolean/ });
    await follower.close();
    await writer.update(id, { title: 'Still the writer’s' });
    await writer.close();
    const again = await createDatabase({ ...base, path: 'app', engine });
    assert.strictEqual((await again.get(id)).title, 'Still the writer’s', 'the follower wrote nothing');
    assert.strictEqual(again.stats().log.unapplied, 0);
    await again.close();
  });

  it('should let a follower read the writer’s blobs whole and in pieces, and refuse a put, a remove, a session and a collect with READ_ONLY', async () => {
    const engine = memoryEngine();
    const writer = await createDatabase({ ...base, path: 'blobs', engine });
    const follower = await createDatabase({ ...base, path: 'blobs', engine, readOnly: true });
    const digest = 'a'.repeat(64);
    const whole = pattern(2_500_000);
    await writer[DB].blobs.put(digest, whole);
    const blobs = follower[DB].blobs;
    assert.strictEqual(hasStreams(blobs), true, 'every stream member, the writes among them refusing');
    assert.strictEqual(blobs.maxBytes, writer[DB].blobs.maxBytes);
    assert.strictEqual(await blobs.size(digest), 2_500_000);
    assert.strictEqual(await blobs.size('b'.repeat(64)), null);
    const reading = await blobs.read(digest, { start: 1_048_570, end: 1_048_580 });
    assert.strictEqual(reading.size, 2_500_000);
    assert.deepStrictEqual(await bytesOf(reading), [...whole.subarray(1_048_570, 1_048_580)]);
    assert.strictEqual(await blobs.read('b'.repeat(64)), null);
    assert.strictEqual((await blobs.get(digest)).length, 2_500_000);
    for (const write of [
      () => blobs.put('b'.repeat(64), new Uint8Array(1)),
      () => blobs.remove(digest),
      () => blobs.write({ digest: 'b'.repeat(64) }),
      () => blobs.collect(),
    ]) {
      await assert.rejects(write, { name: 'SyncomError', code: 'ALX_ERR_READ_ONLY' });
    }
    assert.deepStrictEqual(await writer[DB].blobs.list(), [digest]);
    await follower.close();
    await writer.close();
    // A keyspace with the whole members alone is read whole on a follower, as it is on its writer.
    const db = await memoryEngine().open('/whole');
    const plain = {
      get: db.blobs.get,
      has: db.blobs.has,
      list: db.blobs.list,
      put: db.blobs.put,
      remove: db.blobs.remove,
    };
    const refuse = (what) => Object.assign(new Error(what), { code: 'ALX_ERR_READ_ONLY' });
    const wrapped = readOnlyDb({ ...db, blobs: plain }, refuse).blobs;
    assert.strictEqual(hasStreams(wrapped), false);
    assert.deepStrictEqual(Object.keys(wrapped).sort(), ['get', 'has', 'list', 'put', 'remove']);
  });

  it('should refuse a follower over an engine that is not shared: the files engine and SQLite, a TypeError naming the engine', async () => {
    const files = filesEngine(memory());
    assert.strictEqual(files.capabilities.shared, false);
    assert.strictEqual(sqliteEngine().capabilities.shared, false);
    assert.strictEqual(memoryEngine().capabilities.shared, true);
    assert.strictEqual(mongoEngine({ client: createFakeMongo() }).capabilities.shared, true);
    const writer = await createDatabase({ ...base, path: 'app', engine: files });
    await writer.insert({ title: 'Draft' });
    await assert.rejects(() => createDatabase({ ...base, path: 'app', engine: files, readOnly: true }), {
      name: 'ArgumentError',
      message: /the files engine is not shared/,
    });
    await writer.close();
    const sqlite = sqliteEngine();
    await assert.rejects(() => createDatabase({ ...base, path: 'app', engine: sqlite, readOnly: true }), {
      name: 'ArgumentError',
      message: /the sqlite engine is not shared/,
    });
    await sqlite.close();
    // The writer's files are as it left them: the refusal came before the engine opened anything.
    const again = await createDatabase({ ...base, path: 'app', engine: files });
    assert.strictEqual((await again.list()).length, 1);
    await again.close();
  });

  it('should let a follower neither dial nor host: sync.unit() is READ_ONLY with reason hosting', async () => {
    const engine = memoryEngine();
    const writer = await createDatabase({ ...base, path: 'app', engine });
    const follower = await createDatabase({ ...base, path: 'app', engine, readOnly: true });
    assert.strictEqual(follower.readOnly, true);
    assert.strictEqual(writer.readOnly, false);
    assert.throws(() => follower.sync.unit({ access: 'public' }), {
      code: 'ALX_ERR_READ_ONLY',
      path: 'app',
      lease: false,
      reason: 'hosting',
    });
    assert.strictEqual(typeof writer.sync.unit({ access: 'public' }), 'object', 'the writer hosts');
    await follower.close();
    await writer.close();
  });

  it('should let a follower hear what the writer lands through the engine’s change stream', async () => {
    const client = createFakeMongo();
    const writer = await createDatabase({ ...base, path: 'app', engine: mongoEngine({ client, name: 'shared' }) });
    const follower = await createDatabase({
      ...base,
      path: 'app',
      engine: mongoEngine({ client, name: 'shared' }),
      readOnly: true,
    });
    const id = await writer.insert({ title: 'Draft', $type: 'Note' });
    await settle();
    assert.strictEqual((await follower.get(id)).title, 'Draft', 'a record it never saw');
    assert.strictEqual(follower.hasRecord(id), true, 'the catalog row came with it');
    const live = await follower.document(id);
    const seen = [];
    const stop = follower.Note.select({}).watch((rows) => seen.push(rows.length));
    await settle();
    await writer.update(id, { title: 'Final' });
    const other = await writer.insert({ title: 'Another', $type: 'Note' });
    await settle();
    assert.strictEqual(live.title, 'Final', 'the live Document refreshed');
    assert.strictEqual((await follower.get(other)).title, 'Another');
    assert.deepStrictEqual((await follower.list()).sort(), [id, other].sort());
    assert.strictEqual(seen[seen.length - 1], 2, 'the watcher woke');
    await writer.delete(other);
    await settle();
    assert.strictEqual(await follower.get(other), null);
    assert.strictEqual(follower.hasRecord(other), false);
    stop();
    await follower.close();
    await writer.close();
    assert.ok(follower.stats().follow.heard >= 1, `heard: ${JSON.stringify(follower.stats().follow)}`);
    assert.strictEqual(follower.stats().follow.failed, 0);
    assert.strictEqual(writer.stats().follow, null, 'a writer follows nothing');
  });

  it('should let a follower hear a record landed while it was opening, subscribed before the load', async () => {
    const client = createFakeMongo();
    const engine = mongoEngine({ client, name: 'gap' });
    // The writer's catalog is saved (its close), so the follower resumes it from its log rather than rebuild.
    const first = await createDatabase({ ...base, path: 'app', engine });
    const early = await first.insert({ title: 'Early', $type: 'Note' });
    await first.close();
    const writer = await createDatabase({ ...base, path: 'app', engine });
    // The writer lands a record the moment the follower has loaded the log: the
    // follower's log lacks it, its saved catalog too — the change stream alone tells.
    const logs = client.db('gap').collection('log');
    const find = logs.find.bind(logs);
    let late = null;
    let armed = true;
    logs.find = (...args) => {
      const cursor = find(...args);
      if (!armed) return cursor;
      armed = false;
      const toArray = cursor.toArray;
      cursor.toArray = async () => {
        const docs = await toArray();
        late = await writer.insert({ title: 'Late', $type: 'Note' });
        return docs;
      };
      return cursor;
    };
    const follower = await createDatabase({ ...base, path: 'app', engine, readOnly: true });
    logs.find = find;
    assert.ok(late !== null, 'landed during the open');
    await settle();
    assert.strictEqual(follower.hasRecord(early), true);
    assert.strictEqual(follower.hasRecord(late), true, 'heard from before the load');
    assert.strictEqual((await follower.get(late)).title, 'Late');
    assert.deepStrictEqual((await follower.list()).sort(), [early, late].sort());
    await follower.close();
    await writer.close();
  });

  it('should let a follower whose change stream ends hear FOLLOW_LOST once, read every record again and follow on', async () => {
    const client = createFakeMongo();
    const engine = mongoEngine({ client, name: 'broken' });
    const writer = await createDatabase({ ...base, path: 'app', engine });
    const kept = await writer.insert({ title: 'Kept', $type: 'Note' });
    const gone = await writer.insert({ title: 'Gone', $type: 'Note' });
    const follower = await createDatabase({ ...base, path: 'app', engine, readOnly: true });
    const errors = [];
    follower.on('error', (error) => errors.push(error));
    const live = await follower.document(kept);
    const records = client.db('broken').collection('records');
    // The stream falls silent (a deployment that changed under it) while the writer goes on, then errs.
    const [stream] = records.watchers;
    records.watchers.delete(stream);
    await writer.update(kept, { title: 'Changed' });
    const added = await writer.insert({ title: 'Added', $type: 'Note' });
    await writer.delete(gone);
    await settle();
    assert.strictEqual(live.title, 'Kept', 'deaf: nothing heard');
    assert.strictEqual(follower.hasRecord(added), false);
    stream.emit('error', new Error('the resume token is gone'));
    await settle(60);
    assert.strictEqual(errors.length, 1, 'told once');
    assert.deepStrictEqual([errors[0].code, errors[0].path], ['ALX_ERR_FOLLOW_LOST', 'app']);
    assert.match(errors[0].cause.message, /resume token/);
    assert.strictEqual(live.title, 'Changed', 'read again: the live Document refreshed');
    assert.strictEqual(follower.hasRecord(added), true);
    assert.strictEqual(follower.hasRecord(gone), false, 'a record removed meanwhile lost its row');
    assert.strictEqual(await follower.get(gone), null);
    assert.deepStrictEqual((await follower.list()).sort(), [kept, added].sort());
    // Subscribed again: what the writer lands from here on is heard.
    const more = await writer.insert({ title: 'More', $type: 'Note' });
    await settle();
    assert.strictEqual(follower.hasRecord(more), true, 'follows on');
    assert.strictEqual(errors.length, 1);
    await follower.close();
    await writer.close();
  });
});

describe('a follower that hears another instance: what it heard is read, never taken as read', () => {
  // The follower's engine: its change stream muted and ended at will, its reads failing while a count runs down.
  const flaky = (inner) => {
    // `endAfter`: every subscription ends that many ms after it is made, once.
    const state = { listener: null, muted: false, failing: 0, subscriptions: 0, endAfter: null };
    const away = () => {
      state.failing--;
      return Promise.reject(new Error('ECONNRESET: the medium failed a read'));
    };
    const engine = {
      ...inner,
      open: async (path, options) => {
        const db = await inner.open(path, options);
        const records = {
          ...db.records,
          sids: (...args) => (state.failing > 0 ? away() : db.records.sids(...args)),
          getMany: (...args) => (state.failing > 0 ? away() : db.records.getMany(...args)),
          get: (...args) => (state.failing > 0 ? away() : db.records.get(...args)),
        };
        const changes = {
          subscribe: (fn) => {
            state.subscriptions++;
            state.listener = fn;
            let isOn = true;
            const off = db.changes.subscribe((message) => (state.muted || !isOn ? undefined : fn(message)));
            if (state.endAfter !== null) {
              setTimeout(() => isOn && fn({ error: new Error('ended again') }), state.endAfter);
            }
            return () => {
              isOn = false;
              off();
            };
          },
        };
        return { ...db, records, changes };
      },
    };
    return { engine, state };
  };
  const logged = () => {
    const records = [];
    const keep = (record) => void records.push(record);
    return { records, logger: { debug() {}, info: keep, warn: keep, error: keep } };
  };

  it('should keep a loss open while its reading fails, read again after a pause, and say recovered once it read whole', async (t) => {
    const inner = memoryEngine();
    const writer = await createDatabase({ engine: inner, path: 'p', logger: false, defer: 0 });
    t.after(() => writer.close());
    const sid = await writer.insert({ title: 'v1' });
    const { engine, state } = flaky(inner);
    const { records, logger } = logged();
    const follower = await createDatabase({ engine, path: 'p', readOnly: true, logger, defer: 0 });
    t.after(() => follower.close());
    const told = [];
    follower.on('error', () => {});
    follower.on('follow', (info) => told.push(info));
    // The stream goes down: what the writer lands now is not heard; it ends, and the reading of every record fails.
    state.muted = true;
    await writer.update(sid, { title: 'v2' });
    const second = await writer.insert({ title: 'new while down' });
    state.failing = 1;
    state.muted = false;
    state.listener({ error: new Error('the stream ended') });
    await waitUntil(() => records.some((record) => record.event === 'follow.failed'));
    assert.strictEqual(follower.stats().follow.recovered, 0, 'a reading that failed is no recovery');
    assert.deepStrictEqual(
      told.map((info) => info.state),
      ['lost'],
    );
    // Read again after its pause: whole now.
    await waitUntil(() => follower.stats().follow.recovered === 1, { timeout: 5000 });
    assert.strictEqual((await follower.get(sid)).title, 'v2');
    assert.strictEqual(follower.hasRecord(second), true);
    assert.deepStrictEqual(
      told.map((info) => info.state),
      ['lost', 'recovered'],
    );
    assert.strictEqual(typeof told[1].ms, 'number');
    assert.ok(told[1].records >= 2, 'how many it read');
  });

  it('should ask a stream that fails at once again after a pause that grows, not hundreds of times a second', async (t) => {
    const inner = memoryEngine();
    const writer = await createDatabase({ engine: inner, path: 'p', logger: false, defer: 0 });
    t.after(() => writer.close());
    await writer.insert({ title: 'v1' });
    const { engine, state } = flaky(inner);
    const follower = await createDatabase({ engine, path: 'p', readOnly: true, logger: false, defer: 0 });
    t.after(() => follower.close());
    follower.on('error', () => {});
    // Every subscription ends a moment after it is made.
    state.endAfter = 5;
    const before = state.subscriptions;
    state.listener({ error: new Error('the stream ended') });
    await new Promise((resolve) => setTimeout(resolve, 1000));
    state.endAfter = null;
    // Asked again at once at every reading that finished, it was 178 subscriptions in a second.
    assert.ok(state.subscriptions - before < 15, `${state.subscriptions - before} subscriptions in a second`);
  });

  it('should read again a page of what it heard that did not read, said once, never dropped', async (t) => {
    const inner = memoryEngine();
    const writer = await createDatabase({ engine: inner, path: 'p', logger: false, defer: 0 });
    t.after(() => writer.close());
    const { engine, state } = flaky(inner);
    const { records, logger } = logged();
    const follower = await createDatabase({ engine, path: 'p', readOnly: true, logger, defer: 0 });
    t.after(() => follower.close());
    // A transaction of 200 records lands while the follower's reads fail: one line for the page, then read again.
    state.failing = 201;
    const sids = await writer.transact(async (tx) => {
      const made = [];
      for (let i = 0; i < 200; i++) made.push(await tx.insert({ n: i }));
      return made;
    });
    await waitUntil(() => sids.every((sid) => follower.hasRecord(sid)), { timeout: 5000 });
    const failed = records.filter((record) => record.event === 'follow.failed');
    assert.ok(failed.length >= 1 && failed.length <= 3, `${failed.length} lines for one page`);
    assert.ok(follower.stats().follow.failed >= 1);
  });
});

describe('the lease an engine holds a database by (MongoDB)', () => {
  it('should give up a lease whose renewals the server never answers, at its margin, never hold it on', async (t) => {
    const client = createFakeMongo();
    // The server stops answering the renewals: the `locks` collection's writes hang, they do not fail.
    const state = { hang: false };
    const bound = (target, value) => (typeof value === 'function' ? value.bind(target) : value);
    const locksOf = (collection) =>
      new Proxy(collection, {
        get: (target, key) => {
          const value = Reflect.get(target, key);
          if (key !== 'updateOne' && key !== 'bulkWrite') return bound(target, value);
          return (...args) => (state.hang ? new Promise(() => {}) : value.apply(target, args));
        },
      });
    const dbOf = (db) =>
      new Proxy(db, {
        get: (target, key) => {
          if (key !== 'collection') return bound(target, Reflect.get(target, key));
          return (name, ...rest) => {
            const collection = target.collection(name, ...rest);
            return name === 'locks' ? locksOf(collection) : collection;
          };
        },
      });
    const hanging = new Proxy(client, {
      get: (target, key) =>
        key === 'db' ? (...args) => dbOf(target.db(...args)) : bound(target, Reflect.get(target, key)),
    });
    const engine = mongoEngine({ client: hanging, name: 'hung' });
    const db = await createDatabase({ ...base, path: 'app', engine, lock: { staleAfter: 300, poll: 20 } });
    t.after(() => db.close().catch(() => {}));
    const errors = [];
    db.on('error', (error) => errors.push(error));
    state.hang = true;
    // A renewal the server never answered held the lease for good — `isRenewing` too, for every lease of the engine.
    await waitUntil(() => errors.some((error) => error.code === 'ALX_ERR_LEASE_LOST'), { timeout: 3000 });
    assert.strictEqual(db.stats().lock.lost, true);
    state.hang = false;
  });

  it('should be LOCKED while another instance holds the lease, take it once it lapsed and wait for it under lock: wait', async () => {
    const client = createFakeMongo();
    const engine = mongoEngine({ client, name: 'leased' });
    // Another process over the same server: an engine of its own, which this process's registry does not hold.
    const other = mongoEngine({ client, name: 'leased' });
    const a = await createDatabase({ ...base, path: 'app', engine, lock: { staleAfter: 200 } });
    const { lock } = a.stats();
    assert.deepStrictEqual([lock.kind, lock.mode, lock.lost], ['native', 'fail', false]);
    assert.ok(lock.expiresAt > Date.now() && lock.expiresAt <= Date.now() + 200, 'when the lease lapses');
    await assert.rejects(() => createDatabase({ ...base, path: 'app', engine: other }), {
      code: 'ALX_ERR_LOCKED',
      path: 'app',
      message: /is leased by another instance/,
    });
    await assert.rejects(() => createDatabase({ ...base, path: 'app', engine }), {
      code: 'ALX_ERR_LOCKED',
      message: /is open in this process already/,
    });
    await assert.rejects(
      () => createDatabase({ ...base, path: 'app', engine: other, lock: { mode: 'wait', timeout: 60 } }),
      { code: 'ALX_ERR_LOCKED' },
    );
    await a.close();
    // A lapsed lease (its holder gone without a close) is taken over.
    await client
      .db('leased')
      .collection('locks')
      .updateOne({ p: 'app' }, { $set: { owner: 'gone', expires: new Date(Date.now() - 1) } });
    const b = await createDatabase({ ...base, path: 'app', engine });
    await b.insert({ n: 1 });
    // `wait` outlasts a holder that lets go.
    const waiting = createDatabase({ ...base, path: 'app', engine, lock: { mode: 'wait', poll: 10 } });
    await settle(40);
    await b.close();
    const c = await waiting;
    assert.deepStrictEqual(await c.list().then((ids) => ids.length), 1);
    await c.close();
  });

  it('should keep the lease on the server’s clock: a client a minute ahead or behind takes no live lease, a lapsed one is taken when the server says so, the generation one up', async () => {
    const client = createFakeMongo();
    const engine = mongoEngine({ client, name: 'clock' });
    // Another process over the same server: an engine of its own, which this process's registry does not hold.
    const other = mongoEngine({ client, name: 'clock' });
    const locks = client.db('clock').collection('locks');
    const a = await createDatabase({ ...base, path: 'app', engine, lock: { staleAfter: 200 } });
    const first = await locks.findOne({ p: 'app' });
    assert.strictEqual(first.gen, 1);
    assert.ok(first.expires instanceof Date, 'the expiry is a Date, set on the server’s clock');
    // A client whose clock is off: `Date.now` stands for it (the fake's server clock is its own).
    const skewed = async (ms, fn) => {
      const now = Date.now;
      Date.now = () => now() + ms;
      try {
        return await fn();
      } finally {
        Date.now = now;
      }
    };
    for (const ms of [60_000, -60_000]) {
      await skewed(ms, () =>
        assert.rejects(() => createDatabase({ ...base, path: 'app', engine: other }), {
          code: 'ALX_ERR_LOCKED',
          path: 'app',
          message: /is leased by another instance/,
        }),
      );
    }
    const still = await locks.findOne({ p: 'app' });
    assert.deepStrictEqual([still.owner, still.gen], [first.owner, 1], 'a skewed client took nothing');
    const errors = [];
    a.on('error', (error) => errors.push(error.code));
    // The server's clock moves past the lease, whatever any client's says: the next opener takes it.
    client.advance(201);
    const b = await createDatabase({ ...base, path: 'app', engine: other });
    const second = await locks.findOne({ p: 'app' });
    assert.strictEqual(second.gen, 2);
    assert.notStrictEqual(second.owner, first.owner);
    await settle(150);
    assert.deepStrictEqual(errors, ['ALX_ERR_LEASE_LOST'], 'the old holder’s renewal found the lease another’s');
    await b.close();
    await a.close();
    // A release leaves the document, lapsed: the next lease is a newer generation still.
    const released = await locks.findOne({ p: 'app' });
    assert.strictEqual(released.gen, 2);
    assert.ok(released.expires.getTime() < Date.now());
    const c = await createDatabase({ ...base, path: 'app', engine });
    assert.strictEqual((await locks.findOne({ p: 'app' })).gen, 3);
    await c.close();
  });

  it('should keep one renewal timer per engine, every lease it holds renewed in one bulk write a tick, a lease taken over lost alone', async () => {
    const client = createFakeMongo();
    const engine = mongoEngine({ client, name: 'many' });
    const locks = client.db('many').collection('locks');
    const lock = { staleAfter: 90, poll: 10 };
    const a = await createDatabase({ ...base, path: 'one', engine, lock });
    const b = await createDatabase({ ...base, path: 'two', engine, lock });
    const states = { one: [], two: [] };
    a.on('lease', (event) => states.one.push(event.state));
    b.on('lease', (event) => states.two.push(event.state));
    // The fake's bulk write runs its operations through `updateOne`: a single renewal is one made outside a bulk.
    const calls = { bulk: 0, single: 0 };
    let inBulk = false;
    const bulk = locks.bulkWrite.bind(locks);
    const single = locks.updateOne.bind(locks);
    locks.bulkWrite = async (...args) => {
      calls.bulk++;
      inBulk = true;
      try {
        return await bulk(...args);
      } finally {
        inBulk = false;
      }
    };
    locks.updateOne = (...args) => {
      if (!inBulk) calls.single++;
      return single(...args);
    };
    await settle(120);
    assert.ok(calls.bulk >= 2, `the leases renewed together: ${calls.bulk} bulk writes`);
    assert.strictEqual(calls.single, 0, 'no renewal of its own while the tick lands whole');
    assert.ok(states.one.includes('renewed') && states.two.includes('renewed'));
    // Another instance takes the second: the tick lands short, each lease renews on its own, and only the taken one is lost.
    await locks.updateOne({ p: 'two' }, { $set: { owner: 'elsewhere', gen: 2 } });
    await settle(120);
    assert.strictEqual(states.two[states.two.length - 1], 'lost');
    assert.strictEqual(b.stats().lock.lost, true);
    assert.ok(!states.one.includes('lost'));
    assert.strictEqual(a.stats().lock.lost, false);
    await a.insert({ n: 1 });
    await b.close();
    // The one lease left renews on its own; the timer goes with the last release.
    const before = calls.single;
    await settle(60);
    assert.ok(calls.single > before, 'a single lease renews with its own statement');
    await a.close();
    await settle(60);
    const after = calls.single + calls.bulk;
    await settle(60);
    assert.strictEqual(calls.single + calls.bulk, after, 'nothing renews once every lease is let go');
  });

  it('should try a renewal that fails again every poll while two thirds of staleAfter are left: late once, then renewed, past that lost', async () => {
    const client = createFakeMongo();
    const engine = mongoEngine({ client, name: 'late' });
    const locks = client.db('late').collection('locks');
    const a = await createDatabase({ ...base, path: 'app', engine, lock: { staleAfter: 300, poll: 10 } });
    const states = [];
    const errors = [];
    a.on('lease', (event) => states.push(event.state));
    a.on('error', (error) => errors.push(error.code));
    // The network blinks: two renewals in a row fail, the third lands.
    const original = locks.updateOne.bind(locks);
    let failing = 2;
    locks.updateOne = async (...args) => {
      if (failing > 0) {
        failing--;
        throw new Error('the connection blinked');
      }
      return original(...args);
    };
    await settle(180);
    assert.deepStrictEqual(states.slice(0, 2), ['late', 'renewed'], 'late once for the run, then renewed');
    assert.ok(!states.includes('lost'));
    assert.deepStrictEqual(errors, []);
    assert.strictEqual(a.readOnly, false);
    assert.strictEqual(a.stats().lock.lost, false);
    await a.insert({ n: 1 });
    // A renewal that keeps failing is given up a third of staleAfter before the lease lapses.
    failing = Infinity;
    await settle(320);
    assert.strictEqual(states[states.length - 1], 'lost');
    assert.deepStrictEqual(errors, ['ALX_ERR_LEASE_LOST']);
    assert.strictEqual(a.stats().lock.lost, true);
    assert.strictEqual(a.stats().lock.expiresAt, null);
    locks.updateOne = original;
    await a.close();
  });

  it('should make, take and wait for a lease in one statement each, on the server’s clock alone: a waiter writes nothing', async () => {
    const client = createFakeMongo();
    const engine = mongoEngine({ client, name: 'take' });
    const locks = client.db('take').collection('locks');
    const calls = { insertOne: 0, findOneAndUpdate: 0 };
    for (const name of Object.keys(calls)) {
      const call = locks[name].bind(locks);
      locks[name] = (...args) => {
        calls[name]++;
        return call(...args);
      };
    }
    const first = await engine.open('app');
    const second = await engine.open('app');
    // A client whose clock is a day off makes the lease: its expiry is the server's from the start.
    const real = Date.now;
    Date.now = () => real() - 86_400_000;
    let lease = null;
    try {
      lease = await first.lock({ staleAfter: 60_000 });
    } finally {
      Date.now = real;
    }
    const made = await locks.findOne({ p: 'app' });
    assert.ok(Math.abs(made.expires.getTime() - (real() + 60_000)) < 5000, 'the server’s clock, not the client’s');
    assert.deepStrictEqual([made.gen, lease.gen], [1, 1], 'the database’s generation is a count');
    assert.deepStrictEqual(calls, { insertOne: 0, findOneAndUpdate: 1 }, 'made in one statement');
    // A waiter asks once a poll, and the document it meets is left as it is.
    await assert.rejects(second.lock({ mode: 'wait', staleAfter: 60_000, poll: 10, timeout: 55 }), {
      code: 'ALX_ERR_LOCKED',
    });
    assert.strictEqual(calls.insertOne, 0, 'never an insert that fails first');
    assert.ok(calls.findOneAndUpdate >= 4 && calls.findOneAndUpdate <= 9, `${calls.findOneAndUpdate} statements`);
    assert.deepStrictEqual(await locks.findOne({ p: 'app' }), made, 'a live lease is laid back as it is');
    // Let go of: the next take is the generation one up, in one statement.
    await lease.release();
    const before = calls.findOneAndUpdate;
    const next = await second.lock({ staleAfter: 60_000 });
    assert.deepStrictEqual([next.gen, calls.findOneAndUpdate - before], [2, 1]);
    await next.release();
    // The server refuses the lapse as an upsert's predicate, and so does the fake: the pipeline decides it.
    await assert.rejects(
      locks.findOneAndUpdate({ p: 'x', $expr: { $lt: ['$expires', '$$NOW'] } }, [{ $set: { gen: 1 } }], {
        upsert: true,
      }),
      { code: 224 },
    );
    await first.close();
    await second.close();
  });

  it('should let the document of a named lock nobody asked for in a week go, its next token above the last — and keep the database’s lease', async () => {
    const client = createFakeMongo();
    const engine = mongoEngine({ client, name: 'names' });
    const db = await engine.open('app');
    const mutexes = client.db('names').collection('mutexes');
    const locks = client.db('names').collection('locks');
    const lease = await db.lock({ staleAfter: 60_000 });
    await lease.release();
    const tokens = [];
    for (const name of ['order-1', 'order-2']) {
      const held = await db.mutex(name, { staleAfter: 60_000 });
      tokens.push(held.token);
      await held.release();
    }
    const kept = await db.mutex('kept', { staleAfter: 60_000 });
    // Let go of: lapsed NOW on the server's clock — the week counts from here, never from the epoch.
    const lapsed = await mutexes.findOne({ p: 'app', name: 'order-1' });
    assert.ok(Math.abs(lapsed.expires.getTime() - Date.now()) < 5000, String(lapsed.expires));
    assert.strictEqual(client.expire(), 0, 'nothing is a week old yet');
    client.advance(6 * 24 * 60 * 60 * 1000);
    assert.strictEqual(client.expire(), 0);
    assert.strictEqual(await mutexes.countDocuments({ p: 'app' }), 3);
    // order-2 is asked for again within its week: its document stays another one.
    const again = await db.mutex('order-2', { staleAfter: 60_000 });
    assert.ok(again.token > tokens[1]);
    await again.release();
    client.advance(2 * 24 * 60 * 60 * 1000);
    assert.strictEqual(client.expire(), 2, 'order-1, and the lock its holder stopped renewing eight days ago');
    assert.deepStrictEqual(
      (await mutexes.find({ p: 'app' }).toArray()).map((doc) => doc.name),
      ['order-2'],
    );
    assert.strictEqual(
      await locks.countDocuments({ p: 'app' }),
      1,
      'the database’s lease is never swept: its generation is the fence',
    );
    // A name whose document went is granted from the server's clock: above every token it handed out.
    const next = await db.mutex('order-1', { staleAfter: 60_000 });
    assert.ok(next.token > tokens[0], `${next.token} above ${tokens[0]}`);
    await next.release();
    await kept.release();
    await db.close();
  });

  it('should renew on past a listener of the lease that throws: neither late nor lost for it, the others told', async () => {
    const client = createFakeMongo();
    const engine = mongoEngine({ client, name: 'loud' });
    const handle = await engine.open('app');
    const lost = [];
    const lease = await handle.lock({ staleAfter: 90, poll: 10, onLost: (error) => lost.push(error.code) });
    const heard = [];
    lease.subscribe(() => {
      throw new Error('a logger that throws');
    });
    lease.subscribe((event) => heard.push(event.state));
    await settle(160);
    // A `renewed` that threw was read as a renewal that failed: late, then lost while the server held the lease.
    assert.ok(heard.length >= 3, `${heard.length} renewals heard past the listener`);
    assert.ok(!heard.includes('late'), 'a renewal that landed is not late for its listener');
    assert.deepStrictEqual(lost, []);
    assert.ok(lease.expiresAt > Date.now());
    await lease.release();
    await handle.close();
  });

  it('should make the holder of a lease taken by another instance read-only: LEASE_LOST once, READ_ONLY after', async () => {
    const client = createFakeMongo();
    const engine = mongoEngine({ client, name: 'lost' });
    const a = await createDatabase({ ...base, path: 'app', engine, lock: { staleAfter: 60 } });
    const errors = [];
    const states = [];
    a.on('error', (error) => errors.push(error));
    a.on('lease', (event) => states.push(event.state));
    const id = await a.insert({ n: 1 });
    // Another instance took the lease (as one does when it finds the lease lapsed).
    await client
      .db('lost')
      .collection('locks')
      .updateOne({ p: 'app' }, { $set: { owner: 'other' } });
    await settle(80);
    assert.strictEqual(errors.length, 1, 'heard once');
    assert.strictEqual(errors[0].code, 'ALX_ERR_LEASE_LOST');
    assert.strictEqual(errors[0].path, 'app');
    assert.deepStrictEqual(states, ['lost'], 'the lease event, once');
    assert.strictEqual(a.stats().readOnly, true);
    assert.deepStrictEqual(a.stats().lock, { kind: 'native', mode: 'fail', expiresAt: null, lost: true, late: false });
    await assert.rejects(() => a.insert({ n: 2 }), { code: 'ALX_ERR_READ_ONLY', lease: true });
    await assert.rejects(() => a.update(id, { n: 2 }), { code: 'ALX_ERR_READ_ONLY' });
    assert.deepStrictEqual(await a.get(id), { n: 1 }, 'reads go on');
    await a.close();
    const lock = await client.db('lost').collection('locks').findOne({ p: 'app' });
    assert.strictEqual(lock.owner, 'other', 'a close never releases what another instance holds');
  });
});

describe('drop()', () => {
  it('should make drop() READ_ONLY on a follower, and sweep under the lock', async () => {
    const inner = memoryEngine();
    let held = null;
    // The engine's `remove`, told whether the lock was still held when the sweep began.
    const engine = {
      name: 'memory+watched',
      capabilities: inner.capabilities,
      open: (path, options) => inner.open(path, options),
      async remove(path) {
        const db = await inner.open(path, {});
        try {
          held = await db.kv.has('', 'lock.json');
        } finally {
          await db.close();
        }
        return inner.remove(path);
      },
    };
    const writer = await createDatabase({ ...base, path: 'app', engine });
    const id = await writer.insert({ title: 'kept', $type: 'Note' });
    const follower = await createDatabase({ ...base, path: 'app', engine, readOnly: true });
    await assert.rejects(() => follower.drop(), { code: 'ALX_ERR_READ_ONLY', path: 'app', lease: false });
    assert.deepStrictEqual(await writer.get(id), { title: 'kept', $type: 'Note' }, 'nothing of the writer went');
    await follower.close();
    await writer.drop();
    assert.strictEqual(held, true, 'swept while the lock was held');
    const check = await inner.open('app', {});
    try {
      assert.strictEqual(await check.records.has(id), false);
      assert.strictEqual(await check.kv.has('', 'node.json'), false);
      assert.strictEqual(await check.kv.has('', 'lock.json'), false, 'the lock went with the rest');
    } finally {
      await check.close();
    }
    // Closed first: the same, through dropDatabase — under a lock of its own.
    const again = await createDatabase({ ...base, path: 'app', engine });
    await again.insert({ title: 'x', $type: 'Note' });
    await again.close();
    await again.drop();
    const empty = await inner.open('app', {});
    try {
      assert.deepStrictEqual(await empty.records.sids({ limit: 1 }), []);
      assert.strictEqual(await empty.kv.has('', 'node.json'), false);
    } finally {
      await empty.close();
    }
  });
});
