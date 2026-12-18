'use strict';

// The engine over MongoDB: the contract suite over the driver in memory
// (tests/utils/fake-mongo.js) with and without transactions, what a write
// costs the medium, a set that fails midway, another instance's change
// stream, a database over it, the log over documents — and the same contract
// over the real driver when MONGODB_URL names a replica set.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { serviceSkip } = require('./utils/services.js');
const { createDatabase, memoryEngine } = require('../src/all/all.js');
const { outbound } = require('../index.js');
const { mongoEngine } = require('../src/mongodb/mongodb.js');
const { createFakeMongo, FakeCollection } = require('./utils/fake-mongo.js');
const { runEngineTests, stored } = require('./suites/engine.js');
const { runBlobStreamTests, bytesOf, pattern } = require('./suites/blobs.js');

// A database whose `log` collection, once `arm()`ed, lands the next bulk
// write and then reports it failed — the acknowledgement lost on the way
// back; the driver's Db and the fake's alike.
const ackLostOnce = (database) => {
  let armed = false;
  const db = {
    collection(name) {
      const collection = database.collection(name);
      if (name !== 'log') return collection;
      return new Proxy(collection, {
        get(target, key) {
          if (key !== 'bulkWrite') {
            const member = target[key];
            return typeof member === 'function' ? member.bind(target) : member;
          }
          return async (...args) => {
            const result = await target.bulkWrite(...args);
            if (!armed) return result;
            armed = false;
            throw new Error('the acknowledgement was lost after the group landed');
          };
        },
      });
    },
    dropDatabase: () => database.dropDatabase(),
  };
  return {
    db,
    arm: () => {
      armed = true;
    },
  };
};

// R-16: a group that failed after it landed is not a group — the same over the fake and the driver.
const failedGroupIsNoGroup = async (database, path) => {
  const lossy = ackLostOnce(database);
  const engine = mongoEngine({ db: lossy.db });
  const options = { path, engine, logger: false, defer: 0, lock: false, chain: false };
  const db = await createDatabase(options);
  const a = await db.insert({ n: 'a' });
  lossy.arm();
  await assert.rejects(
    () =>
      db.transact(async (tx) => {
        await tx.insert({ n: 'p1' });
        await tx.insert({ n: 'p2' });
        await tx.insert({ n: 'p3' });
      }),
    { message: /acknowledgement was lost/ },
  );
  assert.strictEqual(db.stats().log.appendFailures, 1);
  const b = await db.insert({ n: 'b' });
  await db.close();
  const again = await createDatabase(options);
  const values = [];
  for (const id of await again.list()) values.push((await again.get(id)).n);
  assert.deepStrictEqual(values.sort(), ['a', 'b'], 'nothing of the rejected transaction came back');
  assert.deepStrictEqual((await again.list()).sort(), [a, b].sort());
  const docs = await database
    .collection('log')
    .find({ p: path }, { sort: { seq: 1 } })
    .toArray();
  const seqs = [];
  for (const doc of docs) seqs.push([doc.seq, doc.first, doc.last]);
  assert.deepStrictEqual(seqs, [
    [1, 1, 1],
    [2, 2, 2],
  ]);
  // The stream chains whole: a peer takes every op.
  const peer = await createDatabase({ path: 'peer', engine: memoryEngine(), logger: false, defer: 0, lock: false });
  const errors = [];
  peer.on('error', (error) => errors.push(error.code));
  const toPeer = outbound(again.log, { exclude: peer.nodeId, vector: peer.vector, own: again.nodeId });
  const result = await peer.applyRemote(toPeer.ops);
  assert.deepStrictEqual([result.applied, result.equivocations, errors], [toPeer.ops.length, 0, []]);
  assert.deepStrictEqual((await peer.list()).sort(), [a, b].sort());
  await again.close();
  await peer.close();
};

let n = 0;
const vroot = async () => `/mongo-${++n}`;
const fresh = (options = {}) => mongoEngine({ client: createFakeMongo(), ...options });

// How many bulk writes the fake's collections took while `fn` ran; `failing` names a collection whose bulk writes throw.
const bulkWrites = async (fn, { failing = null } = {}) => {
  const original = FakeCollection.prototype.bulkWrite;
  let count = 0;
  FakeCollection.prototype.bulkWrite = function (...args) {
    if (this.collectionName === failing) throw new Error(`refused: ${failing}`);
    count++;
    return original.apply(this, args);
  };
  try {
    await fn();
  } finally {
    FakeCollection.prototype.bulkWrite = original;
  }
  return count;
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const until = async (check, what, timeout = 3000) => {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeout) throw new Error(`timed out waiting for ${what}`);
    await settle();
  }
};

// Every document of every collection, by `_id`: what a comparison before and after reads.
// Every document of the database at `path`, by collection — the lease document included: what a fence test
// compares, and nothing of another path's (over the driver one database serves every test of the file).
const byId = (a, b) => {
  if (a._id < b._id) return -1;
  if (a._id > b._id) return 1;
  return 0;
};
const dump = async (database, path) => {
  const out = [];
  for (const name of ['kv', 'records', 'pieces', 'copies', 'log', 'meta', 'catalog', 'locks']) {
    const filter = name === 'locks' ? { _id: path } : { p: path };
    const docs = await database.collection(name).find(filter).toArray();
    docs.sort(byId);
    out.push([name, docs]);
  }
  return out;
};
const docIn = (dumped, collection, _id) => {
  for (const [name, docs] of dumped) if (name === collection) for (const doc of docs) if (doc._id === _id) return doc;
  return null;
};

// Another instance finding the lease lapsed and taking it — what `lock()` does, by hand.
const takeOver = (database, path) =>
  database
    .collection('locks')
    .findOneAndUpdate({ _id: path }, [
      { $set: { owner: 'other', gen: { $add: [{ $ifNull: ['$gen', 0] }, 1] }, expires: { $add: ['$$NOW', 60_000] } } },
    ]);

// S-2: the fence — every document a handle writes carries its lease's
// generation, and none of a newer lease is written over, removed or sealed
// by an older one; the same over the fake and the driver, with and without
// transactions.
const fenceHolds = async (client, name, path, transactions) => {
  const database = client.db(name);
  const engine = mongoEngine({ client, name, transactions });
  const old = await engine.open(path);
  const lost = [];
  const lease = await old.lock({ staleAfter: 60, onLost: (error) => lost.push(error) });
  assert.strictEqual(lease.gen, 1);
  const set = (value) => ({
    records: [{ sid: 'r', stored: stored({ n: value }), pieces: { put: [['r~1.json', `{"n":${value}}`]] } }],
    kv: { put: [['', 'node.json', `{"n":${value}}`, undefined]] },
    copies: { put: [['v1', 'r', `{"n":${value}}`]] },
  });
  await old.write(set(1));
  await old.log.append([{ seq: 1, op: { type: 'write', sid: 'r', n: 1 } }], null, { first: 1, last: 1, onFail() {} });
  await old.log.saveIndex({ floor: 1, n: 1 });
  await old.log.seal([{ seq: 1 }], 1, 1);
  for (const [collection, docs] of await dump(database, path)) {
    if (collection !== 'locks') for (const doc of docs) assert.strictEqual(doc.gen, 1, `${collection} ${doc._id}`);
  }
  await takeOver(database, path);
  await until(() => lost.length === 1, 'the lease lost');
  // A handle opened now writes as the generation the lease document holds — the new holder's.
  const next = await engine.open(path);
  await next.write(set(2));
  await next.log.append([{ seq: 1, op: { type: 'write', sid: 'r', n: 2 } }], null, { first: 1, last: 1, onFail() {} });
  await next.log.saveIndex({ floor: 1, n: 2 });
  await next.log.seal([{ seq: 1 }], 1, 1);
  const snapshot = await dump(database, path);
  for (const [collection, docs] of snapshot) {
    if (collection !== 'locks') for (const doc of docs) assert.strictEqual(doc.gen, 2, `${collection} ${doc._id}`);
  }
  // The old generation over the new one's documents: every statement refused, nothing moved.
  const refused = { code: 'ALX_ERR_LEASE_LOST', path };
  await assert.rejects(() => old.write(set('stale')), refused);
  await assert.rejects(() => old.kv.put('', 'node.json', '{"n":"stale"}'), refused);
  await assert.rejects(() => old.copies.put('v1', 'r', '{"n":"stale"}'), refused);
  const failures = [];
  const appended = await old.log.append([{ seq: 1, op: { type: 'write', sid: 'r', n: 'stale' } }], null, {
    first: 1,
    last: 1,
    onFail: (error) => failures.push(error),
  });
  assert.deepStrictEqual([appended, failures.length, failures[0]?.code], [false, 1, 'ALX_ERR_LEASE_LOST']);
  await assert.rejects(() => old.log.saveIndex({ floor: 1, n: 'stale' }), refused);
  await assert.rejects(() => old.log.seal([{ seq: 1 }], 1, 1), refused);
  if (transactions) {
    // The lease is checked first, inside the transaction: nothing of an old generation lands, a removal or a document nobody newer wrote included.
    await assert.rejects(() => old.write({ remove: ['r'], kv: { remove: [['', 'node.json']] } }), refused);
    await assert.rejects(() => old.copies.drop('v1'), refused);
    await assert.rejects(() => old.write({ records: [{ sid: 'fresh', stored: stored({}) }] }), refused);
  } else {
    // The fence is per document: a removal of a newer document is nothing, and where nothing newer sits the old generation lands.
    await old.write({ remove: ['r'], kv: { remove: [['', 'node.json']] } });
    await old.copies.drop('v1');
    await old.write({ records: [{ sid: 'fresh', stored: stored({}) }] });
    const freshId = JSON.stringify([path, 'fresh']);
    assert.strictEqual((await database.collection('records').findOne({ _id: freshId })).gen, 1);
    await database.collection('records').deleteOne({ _id: freshId });
  }
  await lease.release();
  assert.deepStrictEqual(
    await dump(database, path),
    snapshot,
    'no document of the newer lease was written over, removed or sealed',
  );
  assert.strictEqual(
    (await database.collection('locks').findOne({ _id: path })).owner,
    'other',
    'a release lets go of nothing another holds',
  );
};

// S-2, the database: a writer whose lease was lost writes nothing more — not at its close either.
const lostLeaseWritesNothing = async (client, name, path) => {
  const database = client.db(name);
  const engine = mongoEngine({ client, name });
  const options = { path, engine, logger: false, lock: { staleAfter: 60 } };
  const a = await createDatabase({ ...options, defer: 1000 });
  const errors = [];
  a.on('error', (error) => errors.push(error));
  const r = await a.insert({ title: 'first' });
  await a.flush();
  // Logged; its file waits in the deferred window.
  const x = await a.insert({ title: 'deferred' });
  assert.strictEqual(a.stats().deferred, 1);
  await takeOver(database, path);
  await until(() => errors.length === 1, 'ALX_ERR_LEASE_LOST');
  assert.strictEqual(errors[0].code, 'ALX_ERR_LEASE_LOST');
  assert.strictEqual(a.readOnly, true);
  // The new holder — a database that never locks writes as the generation the lease document holds — replays the tail and writes on.
  const b = await createDatabase({ ...options, lock: false, defer: 0 });
  assert.strictEqual((await b.get(x)).title, 'deferred', 'the log held x: the new holder replayed it');
  await b.update(r, { title: 'second' });
  await b.close();
  const snapshot = await dump(database, path);
  assert.strictEqual(docIn(snapshot, 'records', JSON.stringify([path, r])).gen, 2);
  assert.strictEqual(docIn(snapshot, 'records', JSON.stringify([path, x])).gen, 2);
  assert.strictEqual(docIn(snapshot, 'meta', JSON.stringify([path, 'index'])).gen, 2);
  // The old holder closes: no roll, no index, no catalog, the deferred window held as ALX_ERR_UNPERSISTED — nothing
  // written.
  await a.close();
  assert.strictEqual(errors.length, 2);
  assert.strictEqual(errors[1].code, 'ALX_ERR_UNPERSISTED');
  assert.deepStrictEqual(errors[1].sids, [x]);
  assert.deepStrictEqual(await dump(database, path), snapshot, 'the old holder’s close wrote nothing');
};

// A blob in the two collections, read past the engine: over the fake and over the driver alike. Answers the handle.
const blobLayout = async (client, name, path) => {
  const engine = mongoEngine({ client, name });
  const db = await engine.open(path, { logger: null });
  const other = await engine.open(`${path}-other`, { logger: null });
  const heads = engine.database.collection('blobs');
  const parts = engine.database.collection('blobParts');
  const PART = 4 * 1024 * 1024;
  // Two parts and a byte: three documents of bytes and a head.
  const big = pattern(2 * PART + 1);
  const digest = 'c'.repeat(64);
  await db.blobs.put(digest, big);
  await other.blobs.put(digest, pattern(10, 5));
  const head = await heads.findOne({ _id: JSON.stringify([path, digest]) });
  assert.deepStrictEqual(
    { p: head.p, digest: head.digest, size: head.size, count: head.count },
    { p: path, digest, size: big.length, count: 3 },
  );
  assert.notStrictEqual(head.id, digest, 'never under the digest');
  const laid = await parts.find({ p: path }, { sort: { n: 1 }, projection: { _id: 1, id: 1, n: 1 } }).toArray();
  assert.deepStrictEqual(
    laid.map((doc) => [doc._id, doc.id, doc.n]),
    [0, 1, 2].map((part) => [JSON.stringify([path, head.id, part]), head.id, part]),
  );
  const back = await db.blobs.get(digest);
  assert.ok(Buffer.from(back).equals(Buffer.from(big)), 'read back whole, in order');
  assert.deepStrictEqual(await bytesOf(await db.blobs.read(digest, { start: PART - 2, end: PART + 2 })), [
    ...big.subarray(PART - 2, PART + 2),
  ]);
  // A small blob is a head and a part, an empty one its head; has, list and remove see a blob, never its parts.
  const small = 'd'.repeat(64);
  const empty = 'e'.repeat(64);
  await db.blobs.put(small, new Uint8Array([1, 2, 3]));
  await db.blobs.put(empty, new Uint8Array(0));
  assert.strictEqual(await heads.countDocuments({ p: path }), 3);
  assert.strictEqual(await parts.countDocuments({ p: path }), 4);
  assert.deepStrictEqual(await db.blobs.list(), [digest, small, empty]);
  assert.deepStrictEqual([...(await db.blobs.get(empty))], []);
  // A small blob costs no lookup before it is laid — its part, then its head, which decides — and its removal finds
  // and takes the head in ONE ask of the collection, where it was a find and then a delete. (Counted where the
  // engine's collection is the one this test holds: the driver hands out an object a call.)
  if (engine.database.collection('blobs') === heads) {
    const counted = { findOne: 0, findOneAndDelete: 0 };
    const real = {};
    for (const call of Object.keys(counted)) {
      real[call] = heads[call];
      heads[call] = function count(...args) {
        counted[call]++;
        return real[call].apply(this, args);
      };
    }
    const lone = 'f'.repeat(64);
    await db.blobs.put(lone, new Uint8Array([9]));
    assert.deepStrictEqual(counted, { findOne: 0, findOneAndDelete: 0 });
    await db.blobs.remove(lone);
    assert.deepStrictEqual(counted, { findOne: 0, findOneAndDelete: 1 });
    for (const call of Object.keys(counted)) heads[call] = real[call];
    assert.strictEqual(await db.blobs.has(lone), false);
    await db.blobs.remove(lone);
  }
  // A session's documents are named by no head; its abort takes them.
  const session = await db.blobs.write();
  await session.write(pattern(PART + 5));
  assert.strictEqual(await parts.countDocuments({ p: path }), 5);
  assert.deepStrictEqual(await db.blobs.list(), [digest, small, empty]);
  await session.abort();
  assert.strictEqual(await parts.countDocuments({ p: path }), 4);
  await db.blobs.remove(digest);
  assert.strictEqual(await parts.countDocuments({ p: path, id: head.id }), 0, 'every part gone');
  assert.strictEqual(await db.blobs.has(digest), false);
  assert.strictEqual(await db.blobs.get(digest), null);
  assert.deepStrictEqual(await db.blobs.list(), [small, empty]);
  // A head whose part is gone reads as none, whole; the other path keeps its own.
  await parts.deleteMany({ p: path, n: 0 });
  assert.strictEqual(await db.blobs.get(small), null);
  assert.deepStrictEqual([...(await other.blobs.get(digest))], [...pattern(10, 5)]);
  await engine.remove(path);
  assert.strictEqual(await heads.countDocuments({ p: path }), 0);
  assert.strictEqual(await parts.countDocuments({ p: `${path}-other` }), 1);
  return db;
};

describe('MongoDB engine (the driver in memory)', () => {
  describe('the stream members of its blobs, in parts of four mebibytes, in order', () => {
    runBlobStreamTests({
      open: async () => (await mongoEngine({ client: createFakeMongo() }).open(await vroot(), { logger: null })).blobs,
      ages: 4 * 1024 * 1024 + 1,
    });
  });

  describe('the stream members of its blobs, in transactions', () => {
    runBlobStreamTests({
      open: async () => {
        const engine = mongoEngine({ client: createFakeMongo(), transactions: true });
        return (await engine.open(await vroot(), { logger: null })).blobs;
      },
      ages: 4 * 1024 * 1024 + 1,
    });
  });

  describe('the contract, in order', () => {
    runEngineTests({ create: () => fresh(), root: vroot });
  });
  describe('the contract, in transactions', () => {
    runEngineTests({ create: () => fresh({ transactions: true }), root: vroot });
  });

  it('should keep a blob as a head document and its bytes as documents of blobParts under the head’s id, none past a document’s 16 MiB', async () => {
    const client = createFakeMongo();
    const db = await blobLayout(client, 'chunked', '/c');
    // The room is the server's to know: nothing said.
    assert.strictEqual(db.estimate, undefined);
  });

  it('should answer false, not a lost lease, where two writers lay one digest’s head at once', async () => {
    const client = createFakeMongo();
    const engine = mongoEngine({ client, name: 'race' });
    const db = await engine.open('/race', { logger: null });
    const heads = engine.database.collection('blobs');
    const digest = 'a'.repeat(64);
    // The other writer's insert lands between this one's look and its own insert: the driver's E11000.
    const updateOne = heads.updateOne.bind(heads);
    let raced = 0;
    heads.updateOne = async (filter, update, options) => {
      if (raced++ === 0) {
        await updateOne(filter, { $setOnInsert: { ...update.$setOnInsert, id: 'theirs-0000000000' } }, options);
        throw Object.assign(new Error('E11000 duplicate key error'), { code: 11000 });
      }
      return updateOne(filter, update, options);
    };
    await db.blobs.put(digest, new Uint8Array([1, 2, 3]));
    assert.strictEqual(raced, 1);
    assert.strictEqual((await heads.findOne({ _id: JSON.stringify(['/race', digest]) })).id, 'theirs-0000000000');
    assert.strictEqual(
      await engine.database.collection('blobParts').countDocuments({ p: '/race' }),
      0,
      'the loser’s part is gone',
    );
  });

  it('should report its capabilities and names: atomic with transactions, exclusive create, a change stream unless told not', () => {
    const engine = fresh();
    assert.strictEqual(engine.name, 'mongodb');
    assert.strictEqual(engine.capabilities.atomicBatch, false);
    assert.strictEqual(engine.capabilities.exclusiveCreate, true);
    assert.strictEqual(engine.capabilities.changeStream, true);
    assert.strictEqual(fresh({ transactions: true }).capabilities.atomicBatch, true);
    assert.strictEqual(fresh({ changes: false }).capabilities.changeStream, false);
    const client = createFakeMongo();
    assert.strictEqual(mongoEngine({ client, name: 'named' }).database, client.db('named'));
    assert.strictEqual(mongoEngine({ db: client.db('given') }).database, client.db('given'));
    assert.throws(() => mongoEngine(), { name: 'ArgumentError', message: /client|database/ });
    assert.throws(() => mongoEngine({ client: {} }), { name: 'ArgumentError', message: /client/ });
    assert.throws(() => mongoEngine({ db: client.db('x'), transactions: true }), {
      name: 'ArgumentError',
      message: /sessions/,
    });
    assert.throws(() => mongoEngine({ db: {} }), { name: 'ArgumentError', message: /no collection/ });
  });

  it('should make a write set a bulk write per collection, in the files engine’s order, and a database’s write cost two (the log group, the landing)', async () => {
    const engine = fresh();
    const db = await engine.open('/p');
    const count = await bulkWrites(() =>
      db.write({
        records: [
          { sid: 'a', stored: stored({ n: 1 }), pieces: { put: [['a~1.json', '{}']] } },
          { sid: 'b', stored: stored({ n: 2 }) },
        ],
        kv: { put: [['blockchain', 'h.json', '{}', undefined]] },
        copies: { put: [['v1', 'a', '{}']] },
      }),
    );
    assert.strictEqual(count, 4, 'kv, pieces, records, copies');
    assert.strictEqual(await bulkWrites(() => db.write({})), 0, 'an empty write set is nothing');
    const plain = await createDatabase({ path: '/app', engine, logger: false, defer: 0, lock: false, chain: false });
    await plain.insert({ title: 'warm' });
    assert.strictEqual(await bulkWrites(() => plain.insert({ title: 'x' })), 2, 'the log group and the landing');
    const perTransaction = await bulkWrites(() =>
      plain.transact(async (tx) => {
        for (let i = 0; i < 50; i++) await tx.insert({ n: i });
      }),
    );
    assert.strictEqual(perTransaction, 2, 'fifty records: the same two');
    await plain.close();
    const chained = await createDatabase({ path: '/chained', engine, logger: false, defer: 0, lock: false });
    await chained.insert({ title: 'warm' });
    const withChain = await bulkWrites(() => chained.insert({ title: 'x' }));
    assert.strictEqual(withChain, 3, 'the chain block and its tail are the kv collection’s bulk write');
    assert.strictEqual(await chained.validate(), true);
    await chained.close();
  });

  it('should land a set that fails midway in order without transactions and not at all with them', async () => {
    const set = {
      kv: { put: [['', 'new.json', '2', undefined]], remove: [['', 'kept.json']] },
      records: [{ sid: 'r', stored: stored({ n: 1 }), pieces: { put: [['r~1.json', '{}']] } }],
      copies: { put: [['v1', 'r', '{}']] },
    };
    const ordered = await fresh().open('/p');
    await ordered.kv.put('', 'kept.json', '1');
    // The order is the files engine's: kv puts, a tag's copies, the pieces a record makes, the records, the pieces
    // it drops, kv removals — a failure at the records leaves the copy and the pieces, never a changed record alone.
    await assert.rejects(() => bulkWrites(() => ordered.write(set), { failing: 'records' }), { message: /refused/ });
    assert.strictEqual(await ordered.records.get('r'), null, 'the record did not land');
    assert.strictEqual(await ordered.pieces.get('r', 'r~1.json'), '{}', 'the pieces it makes came before it');
    assert.strictEqual(await ordered.kv.get('', 'new.json'), '2');
    assert.strictEqual(await ordered.copies.get('v1', 'r'), '{}', 'the tag’s copy came before the record');
    assert.strictEqual(await ordered.kv.get('', 'kept.json'), '1', 'the kv removals come last: not yet');
    await ordered.write(set);
    assert.deepStrictEqual(
      (await ordered.records.get('r')).data,
      { n: 1 },
      'landed again whole: the same set, idempotent',
    );
    assert.strictEqual(await ordered.kv.get('', 'kept.json'), null);
    const atomic = await fresh({ transactions: true }).open('/p');
    await atomic.kv.put('', 'kept.json', '1');
    await assert.rejects(() => bulkWrites(() => atomic.write(set), { failing: 'copies' }), { message: /refused/ });
    assert.strictEqual(await atomic.records.get('r'), null, 'nothing of the set');
    assert.strictEqual(await atomic.pieces.get('r', 'r~1.json'), null);
    assert.strictEqual(await atomic.kv.get('', 'new.json'), null);
    assert.strictEqual(await atomic.kv.get('', 'kept.json'), '1');
    await atomic.write(set);
    assert.deepStrictEqual((await atomic.records.get('r')).data, { n: 1 }, 'the next set lands');
  });

  it('should wipe a log group whose write failed after it landed, never replay it, and give the seqs it left to the next group', async () => {
    await failedGroupIsNoGroup(createFakeMongo().db('r16'), '/app');
  });

  it('should fence the old holder when another instance takes the lease: every statement over a newer document is LEASE_LOST, in order and in transactions', async () => {
    await fenceHolds(createFakeMongo(), 'fence', '/app', false);
    await fenceHolds(createFakeMongo(), 'fence', '/app', true);
  });

  it('should let a writer whose lease was lost write nothing more, not at its close, the deferred window UNPERSISTED', async () => {
    await lostLeaseWritesNothing(createFakeMongo(), 'lost', '/app');
  });

  it('should let another instance over the same database hear a record document, never its own, a removal once and the stream’s end as an error', async () => {
    const client = createFakeMongo();
    const a = mongoEngine({ client, name: 'shared' });
    const b = mongoEngine({ client, name: 'shared' });
    const other = mongoEngine({ client, name: 'other' });
    const heard = [];
    const own = [];
    const dbA = await a.open('/p');
    const dbB = await b.open('/p');
    const dbOther = await other.open('/p');
    const elsewhere = await a.open('/q');
    const stop = dbB.changes.subscribe((message) => heard.push(message));
    const stopOwn = dbA.changes.subscribe((message) => own.push(message));
    await dbA.write({ records: [{ sid: 'r', stored: stored({}) }] });
    await dbA.log.append([{ seq: 1, op: { type: 'write', sid: 'r' } }], null, { first: 1, last: 1, onFail() {} });
    await dbOther.write({ records: [{ sid: 'elsewhere', stored: stored({}) }] });
    await elsewhere.write({ records: [{ sid: 'q', stored: stored({}) }] });
    await dbA.write({ remove: ['r'] });
    await settle();
    assert.deepStrictEqual(heard, [
      { p: '/p', records: ['r'] },
      { p: '/p', records: ['r'] },
    ]);
    assert.deepStrictEqual(own, [], 'an instance never hears itself, its removals included');
    stop();
    stopOwn();
    await dbB.write({ records: [{ sid: 's', stored: stored({}) }] });
    await settle();
    assert.strictEqual(heard.length, 2, 'unsubscribed');
    // The stream watches `records` of this path alone, without the record's text; an update is looked up.
    const records = client.db('shared').collection('records');
    const raw = [];
    const stream = records.watch([{ $match: { 'fullDocument.p': '/p' } }, { $project: { 'fullDocument.t': 0 } }], {
      fullDocument: 'updateLookup',
    });
    stream.on('change', (event) => raw.push(event));
    await dbA.write({ records: [{ sid: 'u', stored: stored({ n: 1 }) }] });
    await dbA.write({ records: [{ sid: 'u', stored: stored({ n: 2 }) }] });
    await settle();
    assert.deepStrictEqual(
      raw.map((event) => [event.operationType, event.fullDocument.sid, 't' in event.fullDocument]),
      [
        ['insert', 'u', false],
        ['update', 'u', false],
      ],
    );
    await stream.close();
    // The stream's end — an error — reaches the subscriber once as `{ error }`, and the subscription is over.
    const ended = [];
    dbB.changes.subscribe((message) => ended.push(message));
    records.breakStreams(new Error('the resume token is gone'));
    await settle();
    await dbA.write({ records: [{ sid: 'after', stored: stored({}) }] });
    await settle();
    assert.strictEqual(ended.length, 1);
    assert.strictEqual(ended[0].p, '/p');
    assert.match(ended[0].error.message, /resume token/);
  });

  it('should keep a database over the engine through writes, pieces, tags, the chain and a reopen through another engine over the client, and take it with remove(path) and destroy()', async () => {
    const client = createFakeMongo();
    const first = mongoEngine({ client, name: 'app', transactions: true });
    const options = { path: 'store', logger: false, defer: 0, lock: false };
    const db = await createDatabase({ ...options, engine: first });
    const id = await db.insert({ title: 'Draft' });
    await db.push(id, 'body', 'y'.repeat(3000));
    await db.tag('v1');
    await db.update(id, { title: 'Final' });
    await db.close();
    await first.close();
    const second = mongoEngine({ client, name: 'app' });
    const again = await createDatabase({ ...options, engine: second });
    assert.strictEqual(again.nodeId, db.nodeId);
    assert.strictEqual((await again.get(id)).title, 'Final');
    assert.strictEqual((await again.get(id)).body.length, 3000);
    assert.deepStrictEqual((await again.at('v1').get(id)).title, 'Draft');
    assert.strictEqual(await again.validate(), true, 'the chain reads back');
    await again.close();
    await second.remove('store');
    const empty = await createDatabase({ ...options, engine: second });
    assert.deepStrictEqual(await empty.list(), []);
    await empty.close();
    await second.destroy();
    assert.deepStrictEqual(await client.db('app').listCollections(), []);
  });

  it('should keep the log over documents: a reopen replays the unsealed groups, a roll seals a range, compaction drops documents', async () => {
    const client = createFakeMongo();
    const engine = mongoEngine({ client, name: 'log' });
    const options = {
      path: '/log',
      engine,
      logger: false,
      defer: 0,
      lock: false,
      sync: { log: { rollAfter: 2 }, retention: { ops: 6 } },
    };
    const db = await createDatabase(options);
    const ids = [];
    for (let i = 0; i < 12; i++) ids.push(await db.insert({ n: i }));
    await db.flush();
    assert.ok(db.stats().log.floor > 1, 'compacted');
    await db.purge(ids[11]);
    const { floor, next, length } = db.stats().log;
    await db.close();
    const again = await createDatabase(options);
    const reopened = again.stats().log;
    assert.deepStrictEqual([reopened.floor, reopened.next, reopened.length], [floor, next, length]);
    assert.deepStrictEqual(await again.get(ids[10]), { n: 10 });
    assert.strictEqual(await again.get(ids[11]), null);
    const kept = await client.db('log').collection('log').countDocuments({ p: '/log' });
    assert.strictEqual(kept, length, 'a document per retained entry');
    await again.close();
  });
});

const url = process.env.MONGODB_URL;
describe('MongoDB engine (the driver in memory): the catalog and what does not read', () => {
  it('should keep the catalog as a document a record: a save writes what changed, a reopen reads them, other indexes replace them', async () => {
    const client = createFakeMongo();
    const engine = mongoEngine({ client, changes: false });
    const schema = { entities: { Note: { index: ['kind'] } } };
    const options = { path: 'cat', engine, logger: false, defer: 0, lock: false, chain: false, schema };
    const rows = async () => client.db('syncom').collection('catalog').find({ p: 'cat' }).toArray();
    const db = await createDatabase(options);
    const ids = [];
    for (let i = 0; i < 5; i++) ids.push(await db.insert({ $type: 'Note', kind: i % 2 ? 'a' : 'b' }));
    await db.close();
    assert.strictEqual((await rows()).length, 5, 'a document a record');
    const again = await createDatabase(options);
    assert.strictEqual(
      (await again.Note.select({ kind: 'a' }).fetch()).length,
      2,
      'read from the documents, not rebuilt',
    );
    await again.update(ids[1], { kind: 'b' });
    await again.delete(ids[0]);
    await again.close();
    const saved = await rows();
    assert.strictEqual(
      JSON.parse(saved.find((doc) => doc.sid === ids[1]).row).fields.kind,
      'b',
      'the row that changed was written',
    );
    assert.strictEqual(
      JSON.parse(saved.find((doc) => doc.sid === ids[0]).row).gone,
      true,
      'a tombstone is a row flagged gone',
    );
    const other = { ...options, schema: { entities: { Note: { index: ['kind', 'title'] } } } };
    const rebuilt = await createDatabase(other);
    await rebuilt.insert({ $type: 'Note', kind: 'c', title: 't' });
    await rebuilt.close();
    assert.strictEqual((await rows()).length, 6, 'other indexes: every document replaced, none left over');
  });

  it('should count a log document that does not parse corrupt and leave it out, and read a meta document that does not as none', async () => {
    const client = createFakeMongo();
    const engine = mongoEngine({ client, changes: false });
    const options = { path: 'rows', engine, logger: false, defer: 0, lock: false, chain: false };
    const db = await createDatabase(options);
    const ids = [];
    for (let i = 0; i < 3; i++) ids.push(await db.insert({ n: i }));
    await db.close();
    const log = client.db('syncom').collection('log');
    await log.updateOne({ p: 'rows', seq: 2 }, { $set: { e: 'garbage' } });
    await client
      .db('syncom')
      .collection('meta')
      .updateOne({ p: 'rows', key: 'index' }, { $set: { v: '{not json' } });
    const warned = [];
    const logger = { warn: (event) => warned.push(event.event), info() {}, error() {}, debug() {} };
    const again = await createDatabase({ ...options, logger });
    const { corrupt, lost } = again.stats().log;
    assert.deepStrictEqual([corrupt, lost], [1, true]);
    assert.ok(warned.includes('log.row.unreadable') && warned.includes('log.meta.unreadable'), warned.join(','));
    for (const id of ids) assert.ok(await again.get(id), 'the records are on their documents still');
    await again.close();
  });
});

describe('MongoDB engine (the driver)', { skip: serviceSkip('MONGODB_URL') }, () => {
  let client = null;
  const name = `syncom-test-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  before(async () => {
    const { MongoClient } = require('mongodb');
    client = await new MongoClient(url).connect();
  });
  after(async () => {
    if (client === null) return;
    await client.db(name).dropDatabase();
    await client.close();
  });
  runEngineTests({ create: () => mongoEngine({ client, name, transactions: true }), root: vroot });

  describe('the stream members of its blobs (the driver)', () => {
    runBlobStreamTests({
      open: async () =>
        (await mongoEngine({ client, name, transactions: true }).open(await vroot(), { logger: null })).blobs,
      ages: 4 * 1024 * 1024 + 1,
    });
  });

  it('should keep a blob as a head document and its bytes as documents of blobParts under the head’s id (the driver)', async () => {
    await blobLayout(client, name, '/layout');
  });

  it('should wipe a log group whose write failed after it landed, never replay it, and give the seqs it left to the next group (the driver)', async () => {
    await failedGroupIsNoGroup(client.db(name), '/r16');
  });

  it('should fence the old holder when another instance takes the lease (the driver)', async () => {
    await fenceHolds(client, name, '/fence-ordered', false);
    await fenceHolds(client, name, '/fence-transactions', true);
  });

  it('should let a writer whose lease was lost write nothing more, not at its close (the driver)', async () => {
    await lostLeaseWritesNothing(client, name, '/lost');
  });

  it('should keep a database over the driver through writes, pieces, tags, the chain and a reopen, a follower hearing it', async () => {
    const engine = mongoEngine({ client, name, transactions: true });
    const follower = mongoEngine({ client, name });
    const heard = [];
    const stop = (await follower.open('real')).changes.subscribe((message) => heard.push(message));
    const options = { path: 'real', engine, logger: false, defer: 0, lock: false };
    const db = await createDatabase(options);
    const id = await db.insert({ title: 'Draft' });
    await db.push(id, 'body', 'y'.repeat(3000));
    await db.tag('v1');
    await db.update(id, { title: 'Final' });
    await db.close();
    const again = await createDatabase(options);
    assert.strictEqual(again.nodeId, db.nodeId);
    assert.strictEqual((await again.get(id)).title, 'Final');
    assert.strictEqual((await again.get(id)).body.length, 3000);
    assert.deepStrictEqual((await again.at('v1').get(id)).title, 'Draft');
    assert.strictEqual(await again.validate(), true);
    await again.close();
    await new Promise((resolve) => setTimeout(resolve, 500));
    stop();
    assert.ok(
      heard.some((message) => message.records?.[0] === id),
      'the follower heard the record',
    );
    assert.ok(
      heard.every((message) => message.log === undefined && message.error === undefined),
      'the records alone, and no error',
    );
  });
});
