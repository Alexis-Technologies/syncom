'use strict';

// Several instances writing one database at once (`writers: 'many'`) over MongoDB — the fake here, a replica set
// under MONGODB_URL in tests/many-writers.mongodb.test.js: a slot each (its own node over the shared records), a
// local write landed with its log group in one transaction at the rev it read, made again from its prepare where
// another instance moved a record first, a unique value claimed in the set, the others heard through the change
// stream, and what one writer alone may do refused.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createDatabase, memoryEngine } = require('../src/all/all.js');
const { mongoEngine, mongoSharedLog } = require('../src/mongodb/mongodb.js');
const { MemoryLink } = require('./utils/memory-link.js');
const { versions } = require('../src/versions/versions.js');
const { cleanup } = require('../src/cleanup/cleanup.js');
const { createPipeline } = require('../src/pipeline/pipeline.js');
const { replicate } = require('../src/connector/connector.js');
const { createFakeMongo } = require('./utils/fake-mongo.js');
const { waitUntil } = require('./utils/mesh.js');
const { serviceSkip } = require('./utils/services.js');

let n = 0;

// The MongoDB the instances share: the fake, or the driver's client under MONGODB_URL.
let clientOf = () => createFakeMongo();

// One MongoDB, and an instance over it at a time: `open()` is another instance of the same database.
const cluster = (t, { path = `many-${process.pid}-${++n}`, ...given } = {}) => {
  const client = clientOf();
  const engine = mongoEngine({ client, name: 'syncom_many', transactions: true, changes: true });
  const open = async (options = {}) => {
    const db = await createDatabase({ engine, path, logger: false, writers: 'many', ...given, ...options });
    t.after(() => db.close().catch(() => {}));
    return db;
  };
  return { client, engine, path, open };
};

const runManyWriterTests = () => {
  it('should run what writes for the whole database on one instance: the maintenance lock, handed on at a close', async (t) => {
    const { open } = cluster(t, { lock: { poll: 20 } });
    const a = await open();
    const b = await open();
    const made = [];
    a.maintenance.live((db) => void made.push(['a', a.maintenance.isLeader(), db === a]));
    b.maintenance.live((db) => void made.push(['b', b.maintenance.isLeader(), db === b]));
    await waitUntil(() => a.maintenance.isLeader() !== b.maintenance.isLeader());
    const [holder, other] = a.maintenance.isLeader() ? [a, b] : [b, a];
    assert.ok(
      made.every((one) => one[2]),
      'made over its own database',
    );
    // The sweeps, the pipelines and the connectors of several writers are one instance's.
    assert.throws(() => cleanup(other), { name: 'ArgumentError', message: /leader: db\.maintenance/ });
    assert.throws(() => createPipeline(other, { name: 'p', source: 'Task', handler: () => {} }), {
      name: 'ArgumentError',
      message: /leader: db\.maintenance/,
    });
    assert.throws(() => replicate(other, { collection: 'Task', pull: { handler: async () => ({ documents: [] }) } }), {
      code: 'ALX_ERR_MANY_WRITERS',
    });
    const sweeper = cleanup(other, { leader: other.maintenance });
    assert.strictEqual((await sweeper.run()).folded ?? 0, 0, 'the other instance sweeps nothing');
    await holder.close();
    await waitUntil(() => other.maintenance.isLeader(), { timeout: 3000 });
  });

  it('should host from every instance over the shared log: a client reads what both wrote, and resumes on the other', async (t) => {
    const client = clientOf();
    const engine = mongoEngine({ client, name: 'syncom_many', transactions: true, changes: true });
    const path = `hosted-${process.pid}-${++n}`;
    const sharedLog = () => mongoSharedLog({ client, name: 'syncom_many', collection: `log_${path}`, poll: 20 });
    const open = async () => {
      const db = await createDatabase({
        engine,
        path,
        logger: false,
        writers: 'many',
        sync: { sharedLog: sharedLog() },
      });
      t.after(() => db.close().catch(() => {}));
      return db;
    };
    const a = await open();
    const b = await open();
    const units = new Map([
      ['A', a.sync.unit({ access: 'public' })],
      ['B', b.sync.unit({ access: 'public' })],
    ]);
    let target = 'A';
    const connect = () => new MemoryLink(units.get(target));
    const reader = await createDatabase({
      path: `reader-${++n}`,
      engine: memoryEngine(),
      logger: false,
      defer: 0,
      sync: { connect, autoStart: false },
    });
    t.after(() => reader.close().catch(() => {}));
    const fromA = await a.insert({ by: 'a' });
    await reader.sync.addNode({ url: 'mem://hub' });
    await reader.sync.start();
    await waitUntil(async () => (await reader.get(fromA)) !== null);
    // B writes: A hosts it from the topic, B's own relay put it there.
    const fromB = await b.insert({ by: 'b' });
    await waitUntil(async () => (await reader.get(fromB)) !== null);
    // The reader moves to B — one topic, one position for both — and B's next write reaches it.
    await reader.sync.stop();
    target = 'B';
    await reader.sync.start();
    const again = await b.insert({ by: 'b again' });
    const late = await a.insert({ by: 'a again' });
    await waitUntil(async () => (await reader.get(again)) !== null && (await reader.get(late)) !== null);
    assert.deepStrictEqual((await reader.get(again)).by, 'b again');
  });

  it('should give each instance a slot of its own: its own node over the records they share', async (t) => {
    const { open } = cluster(t);
    const a = await open();
    const b = await open();
    const ws = [a.stats().writers, b.stats().writers];
    assert.deepStrictEqual([ws[0].mode, ws[1].mode], ['many', 'many']);
    assert.notStrictEqual(ws[0].slot, ws[1].slot);
    assert.notStrictEqual(ws[0].origin, ws[1].origin, 'an origin each: their seqs never meet');
    const sid = await a.insert({ title: 'from a' });
    await waitUntil(async () => (await b.get(sid))?.title === 'from a');
    await b.update(sid, { done: true });
    await waitUntil(async () => (await a.get(sid))?.done === true);
    assert.deepStrictEqual(await a.get(sid), { title: 'from a', done: true });
  });

  it('should lose no update when two instances write one record at once', async (t) => {
    // One record written 60 times over by both at once, the hottest a record gets: more tries than the default.
    const { open } = cluster(t, { writers: { retries: 16 } });
    const a = await open();
    const b = await open();
    const sid = await a.insert({ title: 'board' });
    await waitUntil(async () => (await b.get(sid)) !== null);
    const writes = [];
    for (let i = 0; i < 20; i++) {
      writes.push(a.inc(sid, 'votes', 1));
      writes.push(b.inc(sid, 'votes', 1));
      writes.push((i % 2 === 0 ? a : b).add(sid, 'tags', [`t${i}`]));
    }
    await Promise.all(writes);
    // Both instances read what both wrote, once the change stream brought the other's last write.
    const whole = async (db) => {
      const record = await db.get(sid);
      return record?.votes === 40 && record.tags.length === 20;
    };
    await waitUntil(async () => (await whole(a)) && (await whole(b)));
    assert.deepStrictEqual(await a.get(sid), await b.get(sid));
  });

  it("should decide an insert's absence against what the storage holds: one of two inserts of a sid lands", async (t) => {
    const schema = { entities: { Note: { sidField: 'code' } } };
    const { open } = cluster(t, { schema });
    const a = await open();
    const b = await open();
    const results = await Promise.allSettled([
      a.insert({ $type: 'Note', code: 'x', by: 'a' }),
      b.insert({ $type: 'Note', code: 'x', by: 'b' }),
    ]);
    const refused = results.filter((result) => result.status === 'rejected');
    assert.strictEqual(refused.length, 1, 'never both');
    assert.strictEqual(refused[0].reason.code, 'ALX_ERR_EXISTS');
    const kept = results.find((result) => result.status === 'fulfilled');
    await waitUntil(async () => (await a.get('x')) !== null && (await b.get('x')) !== null);
    assert.deepStrictEqual((await a.get('x')).by, (await b.get('x')).by);
    assert.ok(kept !== undefined);
  });

  it('should claim a unique value in the write set: two instances never both take one', async (t) => {
    const schema = { entities: { User: { unique: ['email'] } } };
    const { open } = cluster(t, { schema });
    const a = await open();
    const b = await open();
    const results = await Promise.allSettled([
      a.insert({ $type: 'User', email: 'ann@x' }),
      b.insert({ $type: 'User', email: 'ann@x' }),
    ]);
    const taken = results.filter((result) => result.status === 'fulfilled');
    const refused = results.filter((result) => result.status === 'rejected');
    assert.strictEqual(taken.length, 1, 'one of them');
    assert.strictEqual(refused.length, 1);
    assert.strictEqual(refused[0].reason.name, 'ValidationError');
    assert.strictEqual(refused[0].reason.issues[0].code, 'unique');
  });

  it('should take a slot by its instance name, refuse a second holder of it, and free it at close', async (t) => {
    const { open } = cluster(t);
    const a = await open({ writers: { instance: 'web-1' } });
    assert.strictEqual(a.stats().writers.slot, 'web-1');
    await assert.rejects(open({ writers: { instance: 'web-1' } }), { code: 'ALX_ERR_LOCKED' });
    const origin = a.stats().writers.origin;
    await a.close();
    const again = await open({ writers: { instance: 'web-1' } });
    assert.strictEqual(again.stats().writers.origin, origin, "the slot's node, the same across opens");
    // A pool of one, held: the next instance is refused at once.
    const pooled = await open({ writers: { slots: 1 } });
    await assert.rejects(open({ writers: { slots: 1 } }), { code: 'ALX_ERR_LOCKED' });
    await pooled.close();
  });

  it('should refuse what one writer alone may do', async (t) => {
    const { open, engine, path } = cluster(t);
    // A tag's copies are one writer's: a tag is refused (`/all` registers the versions plugin: history reads on).
    const tagged = await open({ plugins: [versions] });
    await assert.rejects(tagged.tag('v1'), {
      name: 'DataError',
      code: 'ALX_ERR_MANY_WRITERS',
      details: { feature: 'tags' },
    });
    await tagged.close();
    await assert.rejects(open({ defer: 16 }), { name: 'ArgumentError', message: /defer: 0/ });
    await assert.rejects(open({ unique: 'catalog' }), { name: 'ArgumentError' });
    await assert.rejects(open({ readOnly: true }), { name: 'ArgumentError' });
    const db = await open();
    await assert.rejects(db.drop(), { code: 'ALX_ERR_MANY_WRITERS' });
    // An engine one instance writes: refused, whatever its other gifts.
    const single = mongoEngine({ client: createFakeMongo() });
    await assert.rejects(createDatabase({ engine: single, path, logger: false, writers: 'many' }), {
      name: 'ArgumentError',
      message: /capabilities\.concurrent/,
    });
    assert.strictEqual(engine.capabilities.concurrent, true);
  });

  it('should make a write again from its prepare after a conflict, and give up after its retries', async (t) => {
    const client = createFakeMongo();
    const inner = mongoEngine({ client, transactions: true, changes: true });
    // An engine whose landings meet a conflict as many times as `conflicts` says: as if another instance moved the
    // record between every prepare and its landing.
    let conflicts = 0;
    let tried = 0;
    const engine = {
      ...inner,
      open: async (path, options) => {
        const db = await inner.open(path, options);
        if (options?.slot === undefined) return db;
        const log = Object.create(db.log);
        log.append = (entries, headers, appendOptions) => {
          if (appendOptions?.with === undefined) return db.log.append(entries, headers, appendOptions);
          tried++;
          if (conflicts === 0) return db.log.append(entries, headers, appendOptions);
          conflicts--;
          const sids = [];
          for (let i = 0; i < entries.length; i++) sids.push(entries[i].op.sid);
          const error = Object.assign(new Error('rev moved'), { code: 'ALX_ERR_WRITE_CONFLICT', sids, uniques: [] });
          appendOptions.onFail(error);
          return Promise.resolve(false);
        };
        return { ...db, log };
      },
    };
    const db = await createDatabase({ engine, path: `conflict-${++n}`, logger: false, writers: { retries: 3 } });
    t.after(() => db.close());
    const sid = await db.insert({ n: 1 });
    conflicts = 2;
    tried = 0;
    await db.update(sid, { n: 2 });
    assert.strictEqual(tried, 3, 'twice refused, then landed');
    assert.strictEqual((await db.get(sid)).n, 2);
    conflicts = 5;
    tried = 0;
    await assert.rejects(db.update(sid, { n: 3 }), (error) => {
      assert.strictEqual(error.code, 'ALX_ERR_WRITE_CONFLICT');
      assert.strictEqual(error.sid, sid);
      assert.strictEqual(error.attempts, 3);
      return true;
    });
    assert.strictEqual(tried, 3);
    assert.strictEqual((await db.get(sid)).n, 2, 'nothing of the write landed');
    conflicts = 0;
    await db.update(sid, { n: 4 });
    assert.strictEqual((await db.get(sid)).n, 4, 'the seqs taken back: the next write goes on');
  });
};

describe('Several writers (MongoDB, the fake)', () => {
  runManyWriterTests();
});

describe('Several writers (MongoDB, the driver)', { skip: serviceSkip('MONGODB_URL') }, () => {
  let client = null;
  before(async () => {
    const { MongoClient } = require('mongodb');
    client = await new MongoClient(process.env.MONGODB_URL).connect();
    clientOf = () => client;
  });
  after(async () => {
    clientOf = () => createFakeMongo();
    if (client === null) return;
    await client.db('syncom_many').dropDatabase();
    await client.close();
  });
  runManyWriterTests();
});
