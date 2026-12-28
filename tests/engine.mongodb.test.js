'use strict';

// The engine over MongoDB: the contract suite over the driver in memory
// (tests/utils/fake-mongo.js) with and without transactions, what a write
// costs the medium, a set that fails midway, another instance's change
// stream, a database over it, the log over documents — and the same contract
// over the real driver when MONGODB_URL names a replica set.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { serviceSkip } = require('./utils/services.js');
const { waitUntil } = require('./utils/mesh.js');
const { createDatabase, memoryEngine } = require('../src/all/all.js');
const { outbound } = require('../src/replication/replication.js');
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
    // The asks of the first open: the server's version, the records made to keep their pre-images.
    admin: () => database.admin(),
    command: (command) => database.command(command),
    createCollection: (name, options) => database.createCollection(name, options),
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const settle = () => sleep(20);
const until = async (check, what, timeout = 10_000) => {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeout) throw new Error(`timed out waiting for ${what}`);
    await settle();
  }
};

// Every document of the database at `path`, by collection — the lease document included: what a fence test
// compares, and nothing of another path's (over the driver one database serves every test of the file). In the
// order of their `_id`s, MongoDB's: a document written over keeps its own, one removed and made again has another.
const byId = (a, b) => {
  const left = a._id.toHexString();
  const right = b._id.toHexString();
  if (left < right) return -1;
  return left > right ? 1 : 0;
};
const dump = async (database, path) => {
  const out = [];
  for (const name of ['kv', 'records', 'pieces', 'copies', 'log', 'meta', 'catalog', 'uniques', 'locks']) {
    const docs = await database.collection(name).find({ p: path }).toArray();
    docs.sort(byId);
    out.push([name, docs]);
  }
  return out;
};
// The document of a dumped collection whose fields are `key`'s.
const docIn = (dumped, collection, key) => {
  for (const [name, docs] of dumped) {
    if (name !== collection) continue;
    for (const doc of docs) if (Object.keys(key).every((field) => doc[field] === key[field])) return doc;
  }
  return null;
};
// An ObjectId as the driver and the fake hand one out: what has `toHexString`, 24 hex digits.
const isObjectId = (value) => typeof value?.toHexString === 'function' && /^[0-9a-f]{24}$/.test(value.toHexString());

// Another instance finding the lease lapsed and taking it — what `lock()` does, by hand.
const takeOver = (database, path) =>
  database
    .collection('locks')
    .findOneAndUpdate({ p: path }, [
      { $set: { owner: 'other', gen: { $add: [{ $ifNull: ['$gen', 0] }, 1] }, expires: { $add: ['$$NOW', 60_000] } } },
    ]);

// S-2: the fence — every document a handle writes carries its lease's
// generation, and none of a newer lease is written over, removed or sealed
// by an older one; the same over the fake and the driver, with and without
// transactions.
const fenceHolds = async (client, name, path, transactions, staleAfter = 60) => {
  const database = client.db(name);
  const engine = mongoEngine({ client, name, transactions });
  const old = await engine.open(path);
  const lost = [];
  const lease = await old.lock({ staleAfter, onLost: (error) => lost.push(error) });
  assert.strictEqual(lease.gen, 1);
  const set = (value) => ({
    records: [{ sid: 'r', stored: stored({ n: value }), pieces: { put: [['r~1.json', `{"n":${value}}`]] } }],
    kv: { put: [['', 'node.json', `{"n":${value}}`, undefined]] },
    copies: { put: [['v1', 'r', `{"n":${value}}`]] },
    uniques: { put: [['Task', 'n', '"held"', `r${value}`]] },
  });
  await old.write(set(1));
  await old.log.append([{ seq: 1, op: { type: 'write', sid: 'r', n: 1 } }], null, { first: 1, last: 1, onFail() {} });
  await old.log.saveIndex({ floor: 1, n: 1 });
  await old.log.seal([{ seq: 1 }], 1, 1);
  for (const [collection, docs] of await dump(database, path)) {
    if (collection !== 'locks') for (const doc of docs) assert.strictEqual(doc.gen, 1, `${collection} ${doc._id}`);
  }
  for (const [collection, docs] of await dump(database, path)) {
    for (const doc of docs) assert.ok(isObjectId(doc._id), `${collection}: MongoDB's own _id`);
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
    await assert.rejects(() => old.write({ uniques: { drop: [['Task', 'n']] } }), refused);
    await assert.rejects(() => old.copies.drop('v1'), refused);
    await assert.rejects(() => old.write({ records: [{ sid: 'fresh', stored: stored({}) }] }), refused);
  } else {
    // The fence is per document: a removal of a newer document is nothing, and where nothing newer sits the old generation lands.
    await old.write({
      remove: ['r'],
      kv: { remove: [['', 'node.json']] },
      uniques: { drop: [['Task', 'n']], remove: [['Task', 'n', '"held"']] },
    });
    await old.copies.drop('v1');
    await old.write({ records: [{ sid: 'fresh', stored: stored({}) }] });
    const freshKey = { p: path, sid: 'fresh' };
    assert.strictEqual((await database.collection('records').findOne(freshKey)).gen, 1);
    await database.collection('records').deleteOne(freshKey);
  }
  await lease.release();
  assert.deepStrictEqual(
    await dump(database, path),
    snapshot,
    'no document of the newer lease was written over, removed or sealed',
  );
  assert.strictEqual(
    (await database.collection('locks').findOne({ p: path })).owner,
    'other',
    'a release lets go of nothing another holds',
  );
};

// S-2, the database: a writer whose lease was lost writes nothing more — not at its close either.
const lostLeaseWritesNothing = async (client, name, path, staleAfter = 60) => {
  const database = client.db(name);
  const engine = mongoEngine({ client, name });
  const options = { path, engine, logger: false, lock: { staleAfter } };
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
  assert.strictEqual(docIn(snapshot, 'records', { sid: r }).gen, 2);
  assert.strictEqual(docIn(snapshot, 'records', { sid: x }).gen, 2);
  assert.strictEqual(docIn(snapshot, 'meta', { key: 'index' }).gen, 2);
  // The old holder closes: no roll, no index, no catalog, the deferred window held as ALX_ERR_UNPERSISTED — nothing
  // written.
  await a.close();
  assert.strictEqual(errors.length, 2);
  assert.strictEqual(errors[1].code, 'ALX_ERR_UNPERSISTED');
  assert.deepStrictEqual(errors[1].sids, [x]);
  assert.deepStrictEqual(await dump(database, path), snapshot, 'the old holder’s close wrote nothing');
};

// The key of each collection's documents: syncom's, a unique compound index over these flat fields.
const KEYS = {
  kv: ['p', 'ns', 'key'],
  records: ['p', 'sid'],
  pieces: ['p', 'sid', 'name'],
  copies: ['p', 'tag', 'sid'],
  log: ['p', 's', 'seq'],
  meta: ['p', 'key'],
  catalog: ['p', 'sid'],
  blobs: ['p', 'digest'],
  blobParts: ['p', 'id', 'n'],
  uniques: ['p', 'entity', 'key', 'value'],
  locks: ['p'],
};

// MongoDB owns `_id`: every document of the eleven collections carries the ObjectId the server gave it at its insert,
// syncom's key is the flat fields beside it, and the key's unique index refuses a second document of one key;
// a put of a key held keeps the document and its `_id`. Over the fake and over the driver alike.
const ownIds = async (client, name, path) => {
  const engine = mongoEngine({ client, name });
  const db = await engine.open(path, { logger: null });
  const lease = await db.lock({ staleAfter: 60_000 });
  await db.write({
    records: [{ sid: 'r', stored: stored({ n: 1 }), pieces: { put: [['r~1.json', '{}']] } }],
    kv: { put: [['', 'node.json', '{}', undefined]] },
    copies: { put: [['v1', 'r', '{}']] },
    uniques: { put: [['Task', 'email', '"a@x"', 'r']] },
  });
  await db.log.append([{ seq: 1, op: { type: 'write', sid: 'r' } }], null, { first: 1, last: 1, onFail() {} });
  await db.log.saveIndex({ floor: 1, n: 1 });
  await db.catalog.save({}, 1, { all: () => [['r', { fields: {} }]], changed: new Map(), whole: true });
  await db.blobs.put('a'.repeat(64), new Uint8Array([1, 2, 3]));
  for (const [collection, fields] of Object.entries(KEYS)) {
    const docs = await engine.database.collection(collection).find({ p: path }).toArray();
    assert.ok(docs.length > 0, `${collection} holds a document`);
    for (const doc of docs) {
      assert.ok(isObjectId(doc._id), `${collection}: MongoDB’s ObjectId`);
      for (const field of fields) assert.notStrictEqual(doc[field], undefined, `${collection}: ${field} flat`);
    }
    // The same key a second time, under an `_id` of its own: the unique index refuses it.
    const again = {};
    for (const field of Object.keys(docs[0])) if (field !== '_id') again[field] = docs[0][field];
    await assert.rejects(
      () => engine.database.collection(collection).insertOne(again),
      (error) => error.code === 11000,
      `${collection}: the key is unique`,
    );
  }
  const kv = engine.database.collection('kv');
  const held = await kv.findOne({ p: path, ns: '', key: 'node.json' });
  await db.kv.put('', 'node.json', '{"n":2}');
  const written = await kv.findOne({ p: path, ns: '', key: 'node.json' });
  assert.deepStrictEqual(
    [written._id.toHexString(), written.v],
    [held._id.toHexString(), '{"n":2}'],
    'kept by the upsert',
  );
  await lease.release();
};

// The storage-local `_id` of a record (src/engine.js): `get` and `getMany` answer its document's ObjectId as 24 hex
// digits, `raw` the text as handed in; `write()` resolves the `_id`s of the records its upserts inserted, never of
// one it wrote over (which keeps its own), and never takes a row's `_id` or a stored object's own.
const localIds = async (client, name, path, transactions) => {
  const engine = mongoEngine({ client, name, transactions });
  const db = await engine.open(path, { logger: null });
  assert.strictEqual(db.capabilities.localId, true);
  const first = await db.write({
    records: [
      { sid: 'a', stored: stored({ n: 1 }) },
      { sid: 'b', stored: stored({ n: 2 }) },
    ],
  });
  assert.ok(first.assigned instanceof Map);
  assert.deepStrictEqual([...first.assigned.keys()].sort(), ['a', 'b']);
  for (const id of first.assigned.values()) assert.match(id, /^[0-9a-f]{24}$/);
  assert.notStrictEqual(first.assigned.get('a'), first.assigned.get('b'));
  const records = engine.database.collection('records');
  const a = await db.records.get('a');
  assert.deepStrictEqual(a, { ...stored({ n: 1 }), _id: first.assigned.get('a'), rev: 1 });
  assert.strictEqual((await records.findOne({ p: path, sid: 'a' }))._id.toHexString(), a._id, 'the document’s');
  assert.deepStrictEqual(JSON.parse(await db.records.raw('a')), stored({ n: 1 }), 'the text as handed in');
  // An update keeps the document's `_id` and answers none; a row's `_id` and the stored object's own are not
  // MongoDB's, and neither is written.
  const forged = 'f'.repeat(24);
  const second = await db.write({
    records: [
      { sid: 'a', stored: { ...a, data: { n: 3 } }, _id: forged },
      { sid: 'c', stored: stored({ n: 4 }), _id: forged },
    ],
  });
  assert.deepStrictEqual([...second.assigned.keys()], ['c'], 'the inserted record alone');
  assert.notStrictEqual(second.assigned.get('c'), forged);
  const updated = await db.records.get('a');
  assert.deepStrictEqual([updated._id, updated.data], [a._id, { n: 3 }], 'kept across the update');
  assert.strictEqual(JSON.parse(await db.records.raw('a'))._id, undefined, 'no `_id` in the text');
  const many = await db.records.getMany(['c', 'missing', 'a']);
  assert.deepStrictEqual([...many.keys()], ['c', 'a']);
  assert.deepStrictEqual([many.get('c')._id, many.get('a')._id], [second.assigned.get('c'), a._id]);
  // A record removed and made again is another document: another `_id`.
  assert.deepStrictEqual((await db.write({ remove: ['b'] })).assigned, new Map());
  const back = await db.write({ records: [{ sid: 'b', stored: stored({ n: 5 }) }] });
  assert.notStrictEqual(back.assigned.get('b'), first.assigned.get('b'));
  // Made and removed in one set: no `_id` held, none answered.
  const both = await db.write({ records: [{ sid: 'd', stored: stored({}) }], remove: ['d'] });
  assert.deepStrictEqual(both.assigned, new Map());
  assert.deepStrictEqual(
    await db.write({}),
    { assigned: new Map(), revs: new Map() },
    'an empty write set made nothing',
  );
};

// A deletion's event names the document's `_id` alone: its path and sid are the pre-image's, which `records` keeps
// (`changeStreamPreAndPostImages`) — so a follower hears a record another instance removed, of its own path alone.
const deletionHeard = async (client, name, path, warm) => {
  const writer = mongoEngine({ client, name });
  const follower = mongoEngine({ client, name });
  const db = await writer.open(path, { logger: null });
  const elsewhere = await writer.open(`${path}-elsewhere`, { logger: null });
  const watching = await follower.open(path, { logger: null });
  await db.write({
    records: [
      { sid: 'r', stored: stored({}) },
      { sid: 'kept', stored: stored({}) },
    ],
  });
  await elsewhere.write({ records: [{ sid: 'r', stored: stored({}) }] });
  const paths = new Set([path, `${path}-elsewhere`]);
  const raw = [];
  const stream = writer.database
    .collection('records')
    .watch([{ $match: { operationType: 'delete' } }, { $project: { 'fullDocumentBeforeChange.t': 0 } }], {
      fullDocumentBeforeChange: 'whenAvailable',
    });
  stream.on('change', (event) => {
    if (paths.has(event.fullDocumentBeforeChange?.p)) raw.push(event);
  });
  const heard = [];
  const stop = watching.changes.subscribe((message) => heard.push(message));
  await sleep(warm);
  await db.write({ remove: ['r'] });
  await elsewhere.write({ remove: ['r'] });
  await until(() => raw.length === 2 && heard.length === 1, 'both deletions');
  await sleep(warm);
  assert.deepStrictEqual(heard, [{ p: path, records: ['r'] }], 'its own path’s, told by the pre-image');
  for (const event of raw) {
    assert.deepStrictEqual(Object.keys(event.documentKey), ['_id'], 'no key of syncom’s in the event');
    assert.ok(isObjectId(event.documentKey._id));
    assert.strictEqual(event.fullDocumentBeforeChange.sid, 'r');
    assert.strictEqual('t' in event.fullDocumentBeforeChange, false);
  }
  stop();
  await stream.close();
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
  const head = await heads.findOne({ p: path, digest });
  assert.ok(isObjectId(head._id), 'MongoDB’s own _id');
  assert.deepStrictEqual(
    { p: head.p, digest: head.digest, size: head.size, count: head.count },
    { p: path, digest, size: big.length, count: 3 },
  );
  assert.notStrictEqual(head.id, digest, 'never under the digest');
  const laid = await parts.find({ p: path }, { sort: { n: 1 }, projection: { _id: 1, id: 1, n: 1 } }).toArray();
  assert.deepStrictEqual(
    laid.map((doc) => [isObjectId(doc._id), doc.id, doc.n]),
    [0, 1, 2].map((part) => [true, head.id, part]),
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

// E6, many writers. A database whose collection `name` answers `method` through `wrap(call, args)` once `arm()`ed —
// the next call alone; the driver's Db and the fake's alike, with what the first open asks of a Db.
const armedDb = (database, name, method, wrap) => {
  let armed = false;
  const db = {
    collection(collectionName) {
      const collection = database.collection(collectionName);
      if (collectionName !== name) return collection;
      return new Proxy(collection, {
        get(target, key) {
          const member = target[key];
          if (typeof member !== 'function') return member;
          const call = member.bind(target);
          if (key !== method) return call;
          return (...args) => {
            if (!armed) return call(...args);
            armed = false;
            return wrap(call, args);
          };
        },
      });
    },
    dropDatabase: () => database.dropDatabase(),
    admin: () => database.admin(),
    command: (command) => database.command(command),
    createCollection: (collectionName, options) => database.createCollection(collectionName, options),
    listCollections: (filter) => database.listCollections(filter),
  };
  return {
    db,
    arm: () => {
      armed = true;
    },
  };
};
const conflict = (sids, uniques = []) => ({ code: 'ALX_ERR_WRITE_CONFLICT', sids, uniques });
const noFailure = (error) => assert.fail(error);
const opsOf = (entries) => entries.map((entry) => entry.op?.n);

// Two slots over one path keep two logs — their documents, their index and segments — and share every other store;
// a handle without a slot has the log of `''`; remove(path) takes every slot's.
const slotsApart = async (client, name, path) => {
  const database = client.db(name);
  const a = mongoEngine({ client, name, transactions: true });
  const b = mongoEngine({ client, name, transactions: true });
  const west = await a.open(path, { logger: null, slot: '0' });
  const east = await b.open(path, { logger: null, slot: 'east' });
  const none = await a.open(path, { logger: null });
  const group = (first, last) => ({ first, last, onFail: noFailure });
  assert.strictEqual(await west.log.append([{ seq: 1, op: { n: 'w1' } }], null, group(1, 1)), true);
  const two = [
    { seq: 1, op: { n: 'e1' } },
    { seq: 2, op: { n: 'e2' } },
  ];
  assert.strictEqual(await east.log.append(two, null, group(1, 2)), true, 'seq 1 again: another slot’s');
  assert.strictEqual(await none.log.append([{ seq: 1, op: { n: 'n1' } }], null, group(1, 1)), true);
  await west.log.saveIndex({ floor: 1, n: 'west' });
  await east.log.saveIndex({ floor: 1, n: 'east' });
  await east.log.seal(two, 1, 2);
  const docs = await database
    .collection('log')
    .find({ p: path }, { sort: { s: 1, seq: 1 } })
    .toArray();
  assert.deepStrictEqual(
    docs.map((doc) => [doc.s, doc.seq]),
    [
      ['', 1],
      ['0', 1],
      ['east', 1],
      ['east', 2],
    ],
  );
  const keys = (await database.collection('meta').find({ p: path }).toArray()).map((doc) => doc.key).sort();
  assert.deepStrictEqual(keys, ['index:0', 'index:east', 'segments:east']);
  // Opened again — through the other engine — each slot loads its own log alone.
  const westAgain = await b.open(path, { logger: null, slot: '0' });
  const eastAgain = await a.open(path, { logger: null, slot: 'east' });
  const loadedWest = await westAgain.log.load();
  assert.deepStrictEqual([opsOf(loadedWest.entries), loadedWest.index], [['w1'], { floor: 1, n: 'west' }]);
  assert.deepStrictEqual(westAgain.log.segments, []);
  const loadedEast = await eastAgain.log.load();
  assert.deepStrictEqual([opsOf(loadedEast.entries), loadedEast.index], [['e1', 'e2'], { floor: 1, n: 'east' }]);
  assert.deepStrictEqual(eastAgain.log.segments, [{ from: 1, to: 2, count: 2 }]);
  const loadedNone = await (await b.open(path, { logger: null })).log.load();
  assert.deepStrictEqual([opsOf(loadedNone.entries), loadedNone.index], [['n1'], null]);
  // A drop is the slot's own segment.
  await eastAgain.log.drop(eastAgain.log.segments[0]);
  assert.deepStrictEqual(await database.collection('log').countDocuments({ p: path, s: 'east' }), 0);
  assert.deepStrictEqual(await database.collection('log').countDocuments({ p: path, s: '0' }), 1);
  // Every other store is the path's: one slot writes, the other reads.
  await west.write({ records: [{ sid: 'r', stored: stored({ n: 1 }) }], kv: { put: [['index', 'x.json', '1']] } });
  assert.deepStrictEqual((await east.records.get('r')).data, { n: 1 });
  assert.strictEqual(await east.kv.get('index', 'x.json'), '1');
  // A slot is a text of a record sid's class.
  for (const slot of ['', 'a/b', '.hidden', 7, {}]) {
    await assert.rejects(() => a.open(path, { slot }), { name: 'ArgumentError', message: /slot/ }, `${slot}`);
  }
  await a.remove(path);
  assert.strictEqual(await database.collection('log').countDocuments({ p: path }), 0, 'every slot’s log');
  assert.strictEqual(await database.collection('meta').countDocuments({ p: path }), 0);
};

// A record counts its writes: `rev` 1 at its insert and one up at every write, answered by get and getMany, never in
// its text; a set based on revs answers the rev each record it wrote holds now.
const revsCounted = async (client, name, path, transactions) => {
  const engine = mongoEngine({ client, name, transactions });
  const records = engine.database.collection('records');
  const db = await engine.open(path, { logger: null });
  const first = await db.write({ records: [{ sid: 'a', stored: stored({ n: 1 }) }] });
  assert.deepStrictEqual(first.revs, new Map(), 'no row based on a rev: none read');
  assert.strictEqual((await db.records.get('a')).rev, 1);
  await db.write({
    records: [
      { sid: 'a', stored: stored({ n: 2 }) },
      { sid: 'b', text: JSON.stringify(stored({})) },
    ],
  });
  const both = await db.records.getMany(['b', 'a']);
  assert.deepStrictEqual([both.get('a').rev, both.get('b').rev], [2, 1]);
  // A record read back and written again: neither its `_id` nor its `rev` lands in the text.
  await db.write({ records: [{ sid: 'a', stored: await db.records.get('a') }] });
  const doc = await records.findOne({ p: path, sid: 'a' });
  assert.deepStrictEqual([JSON.parse(doc.t), doc.rev], [stored({ n: 2 }), 3]);
  assert.strictEqual(JSON.parse(await db.records.raw('a')).rev, undefined);
  // Removed and made again: another document, counted from 1.
  await db.write({ remove: ['b'] });
  await db.write({ records: [{ sid: 'b', stored: stored({}) }] });
  assert.strictEqual((await db.records.get('b')).rev, 1);
  if (!transactions) return;
  const answer = await db.write({
    records: [
      { sid: 'a', stored: stored({ n: 4 }), rev: 3 },
      { sid: 'c', stored: stored({}), rev: 0 },
      { sid: 'b', stored: stored({ n: 5 }) },
      { sid: 'd', stored: stored({}), rev: 0 },
    ],
    remove: ['d'],
  });
  assert.deepStrictEqual(
    [...answer.revs].sort(),
    [
      ['a', 4],
      ['b', 2],
      ['c', 1],
    ],
    'every record written, the one removed none',
  );
  assert.deepStrictEqual([...answer.assigned.keys()], ['c']);
  assert.strictEqual((await db.records.get('a')).rev, 4);
};

// A set based on a rev that moved writes nothing — neither through write() nor with a log group — and names every
// record that moved; rev 0 refuses a record that exists; based on what is there now, the set lands.
const conflictWritesNothing = async (client, name, path) => {
  const database = client.db(name);
  const mine = await mongoEngine({ client, name, transactions: true }).open(path, { logger: null, slot: '0' });
  const theirs = await mongoEngine({ client, name, transactions: true }).open(path, { logger: null, slot: '1' });
  await mine.write({
    records: [
      { sid: 'a', stored: stored({ n: 1 }), rev: 0 },
      { sid: 'b', stored: stored({ n: 1 }), rev: 0 },
    ],
  });
  // Another writer moves b.
  await theirs.write({ records: [{ sid: 'b', stored: stored({ n: 2 }), rev: 1 }] });
  const set = {
    records: [
      { sid: 'a', stored: stored({ n: 9 }), rev: 1, pieces: { put: [['a~1.json', '{}']] } },
      { sid: 'b', stored: stored({ n: 9 }), rev: 1 },
      { sid: 'c', stored: stored({}), rev: 0 },
    ],
    kv: { put: [['index', 'x.json', '1']], remove: [['index', 'kept.json']] },
    copies: { put: [['v1', 'a', '{}']] },
    uniques: { put: [['Task', 'k', '"v"', 'a']], claim: [['Task', 'k', '"w"', 'c']] },
  };
  await mine.kv.put('index', 'kept.json', '1');
  const snapshot = await dump(database, path);
  await assert.rejects(() => mine.write(set), conflict(['b']));
  assert.deepStrictEqual(await dump(database, path), snapshot, 'nothing of the set');
  // Rev 0 is "the record must not exist": every one that does is named.
  const made = [
    { sid: 'a', stored: stored({}), rev: 0 },
    { sid: 'new', stored: stored({}), rev: 0 },
    { sid: 'b', stored: stored({}), rev: 0 },
  ];
  await assert.rejects(() => mine.write({ records: made }), conflict(['a', 'b']));
  // With a log group: `onFail` hears the conflict, and neither the group nor the set landed.
  const failures = [];
  const options = { first: 1, last: 1, onFail: (error) => failures.push(error), with: set };
  assert.strictEqual(await mine.log.append([{ seq: 1, op: { n: 1 } }], null, options), false);
  assert.deepStrictEqual(
    [failures.length, failures[0].code, failures[0].sids, failures[0].uniques],
    [1, 'ALX_ERR_WRITE_CONFLICT', ['b'], []],
  );
  assert.deepStrictEqual(await dump(database, path), snapshot, 'nothing of the group nor of the set');
  // Based on what b holds now, the set lands with its group.
  set.records[1].rev = 2;
  const answer = await mine.log.append([{ seq: 1, op: { n: 1 } }], null, { ...options, onFail: noFailure });
  assert.deepStrictEqual([...answer.revs].sort(), [
    ['a', 2],
    ['b', 3],
    ['c', 1],
  ]);
  assert.deepStrictEqual([...answer.assigned.keys()], ['c']);
  assert.deepStrictEqual((await theirs.records.get('b')).data, { n: 9 });
  assert.strictEqual(await theirs.kv.get('index', 'kept.json'), null);
  assert.strictEqual(await database.collection('log').countDocuments({ p: path, s: '0' }), 1);
};

// A claim is a put where nobody holds the value or its own sid does; another holder refuses the set whole, named
// with its holder — beside any record that moved. Without transactions a claim, a rev and `with` are refused.
const claimsHeld = async (client, name, path) => {
  const database = client.db(name);
  const db = await mongoEngine({ client, name, transactions: true }).open(path, { logger: null, slot: '0' });
  await db.write({
    records: [{ sid: 'r1', stored: stored({}), rev: 0 }],
    uniques: { claim: [['Task', 'email', '"a"', 'r1']] },
  });
  assert.strictEqual(await db.uniques.get('Task', 'email', '"a"'), 'r1');
  // Its own sid claims it again: granted, with the rest of the set.
  await db.write({
    records: [{ sid: 'r1', stored: stored({ n: 2 }), rev: 1 }],
    uniques: {
      claim: [
        ['Task', 'email', '"a"', 'r1'],
        ['Task', 'email', '"b"', 'r1'],
      ],
    },
  });
  assert.deepStrictEqual(await db.uniques.list('Task', 'email'), [
    ['"a"', 'r1'],
    ['"b"', 'r1'],
  ]);
  const snapshot = await dump(database, path);
  // Another holder: refused, nothing of the set — a value of another key, or not held, would have been granted.
  const claimed = {
    records: [{ sid: 'r2', stored: stored({}), rev: 0 }],
    uniques: {
      claim: [
        ['Task', 'email', '"a"', 'r2'],
        ['Task', 'email', '"c"', 'r2'],
        ['Task', 'name', '"a"', 'r2'],
      ],
    },
  };
  await assert.rejects(() => db.write(claimed), conflict([], [['Task', 'email', '"a"', 'r1']]));
  assert.deepStrictEqual(await dump(database, path), snapshot, 'nothing of the set');
  // A rev that moved and a value held: both named.
  await assert.rejects(
    () =>
      db.write({
        records: [{ sid: 'r1', stored: stored({}), rev: 1 }],
        uniques: { claim: [['Task', 'email', '"b"', 'r2']] },
      }),
    conflict(['r1'], [['Task', 'email', '"b"', 'r1']]),
  );
  await assert.rejects(() => db.write({ records: [{ sid: 'r', stored: stored({}), rev: -1 }] }), {
    name: 'ArgumentError',
    message: /rev/,
  });
  // Without transactions nothing is checked atomically: refused.
  const plain = await mongoEngine({ client, name }).open(`${path}-plain`, { logger: null });
  assert.strictEqual(plain.capabilities.concurrent, false);
  await assert.rejects(() => plain.write({ uniques: { claim: [['Task', 'email', '"a"', 'r']] } }), {
    name: 'ArgumentError',
    message: /claim/,
  });
  await assert.rejects(() => plain.write({ records: [{ sid: 'r', stored: stored({}), rev: 0 }] }), {
    name: 'ArgumentError',
    message: /rev/,
  });
  const failures = [];
  const options = { first: 1, last: 1, onFail: (error) => failures.push(error), with: {} };
  assert.strictEqual(await plain.log.append([{ seq: 1, op: {} }], null, options), false);
  assert.deepStrictEqual([failures[0].name, /transactions/.test(failures[0].message)], ['ArgumentError', true]);
  assert.strictEqual(await database.collection('log').countDocuments({ p: `${path}-plain` }), 0);
};

// `with` lands with the group in one transaction: what the set answers comes back from append(), and a failure of
// the group's own statement — after every statement of the set — leaves neither.
const landsWithGroup = async (client, name, path) => {
  const database = client.db(name);
  const refusing = armedDb(database, 'log', 'bulkWrite', async () => {
    throw new Error('refused: log');
  });
  const db = await mongoEngine({ client, db: refusing.db, transactions: true }).open(path, { logger: null, slot: '0' });
  const set = {
    records: [{ sid: 'r', stored: stored({ n: 1 }), rev: 0, pieces: { put: [['r~1.json', '{}']] } }],
    kv: { put: [['blockchain', 'h.json', '{}']] },
    uniques: { claim: [['Task', 'n', '1', 'r']] },
  };
  const answer = await db.log.append([{ seq: 1, op: { n: 1 } }], null, {
    first: 1,
    last: 1,
    onFail: noFailure,
    with: set,
  });
  assert.deepStrictEqual([...answer.revs], [['r', 1]]);
  assert.deepStrictEqual([...answer.assigned.keys()], ['r']);
  assert.deepStrictEqual((await db.records.get('r')).data, { n: 1 });
  assert.strictEqual(await db.pieces.get('r', 'r~1.json'), '{}');
  assert.strictEqual(await db.kv.get('blockchain', 'h.json'), '{}');
  assert.strictEqual(await db.uniques.get('Task', 'n', '1'), 'r');
  const snapshot = await dump(database, path);
  refusing.arm();
  const failures = [];
  const next = {
    records: [
      { sid: 'r', stored: stored({ n: 2 }), rev: 1, pieces: { remove: ['r~1.json'] } },
      { sid: 's', stored: stored({}), rev: 0 },
    ],
    kv: { put: [['blockchain', 'i.json', '{}']] },
    uniques: { claim: [['Task', 'n', '2', 's']] },
    copies: { put: [['v1', 'r', '{}']] },
  };
  const failed = await db.log.append([{ seq: 2, op: { n: 2 } }], null, {
    first: 2,
    last: 2,
    onFail: (error) => failures.push(error),
    with: next,
  });
  assert.deepStrictEqual([failed, failures.length], [false, 1]);
  assert.match(failures[0].message, /refused: log/);
  assert.deepStrictEqual(await dump(database, path), snapshot, 'neither the group nor the set');
  // The same group lands next, and without `with` an append answers true as it always did.
  assert.strictEqual(
    (await db.log.append([{ seq: 2, op: { n: 2 } }], null, { first: 2, last: 2, onFail: noFailure, with: next })).revs
      .size,
    2,
  );
  const plain = { first: 3, last: 3, onFail: noFailure };
  assert.strictEqual(await db.log.append([{ seq: 3, op: { n: 3 } }], null, plain), true);
  const loaded = await (await mongoEngine({ client, name }).open(path, { logger: null, slot: '0' })).log.load();
  assert.deepStrictEqual(opsOf(loaded.entries), [1, 2, 3]);
};

// Where the check read missed a record made since (a stale read), the rev-0 row's insert collides with the key's
// index — the set's conflict; a row whose rev the check found, over a document of a newer lease, is the fence's.
const collisionIsConflict = async (client, name, path) => {
  const database = client.db(name);
  const blind = armedDb(database, 'records', 'find', () => ({ toArray: async () => [] }));
  const db = await mongoEngine({ client, db: blind.db, transactions: true }).open(path, { logger: null, slot: '0' });
  await db.write({ records: [{ sid: 'a', stored: stored({ n: 1 }), rev: 0 }] });
  const snapshot = await dump(database, path);
  blind.arm();
  await assert.rejects(
    () =>
      db.write({
        records: [
          { sid: 'fresh', stored: stored({}), rev: 0 },
          { sid: 'a', stored: stored({ n: 2 }), rev: 0 },
        ],
      }),
    conflict(['a']),
  );
  assert.deepStrictEqual(await dump(database, path), snapshot, 'the transaction took the record made before back');
  // A newer lease wrote b: a row based on b's rev is refused by the fence, not as a conflict.
  const holder = await mongoEngine({ client, name, transactions: true }).open(path, { logger: null });
  const lease = await holder.lock({ staleAfter: 60_000 });
  await holder.write({ records: [{ sid: 'b', stored: stored({}) }] });
  await assert.rejects(() => db.write({ records: [{ sid: 'b', stored: stored({ n: 1 }), rev: 1 }] }), {
    code: 'ALX_ERR_LEASE_LOST',
  });
  await lease.release();
};

// Two engines over one client — two processes over one server — writing one record through compare-and-set: every
// write lands once, none lost, and each hears the other's records, never its own.
const noLostUpdate = async (client, name, path, exact) => {
  const a = await mongoEngine({ client, name, transactions: true }).open(path, { logger: null, slot: '0' });
  const b = await mongoEngine({ client, name, transactions: true }).open(path, { logger: null, slot: '1' });
  const heard = [];
  const stop = a.changes.subscribe((message) => heard.push(message));
  await sleep(exact ? 0 : 500);
  let conflicts = 0;
  const bump = async (db, times) => {
    for (let i = 0; i < times; i++) {
      for (;;) {
        const held = await db.records.get('counter');
        const count = held === null ? 0 : held.data.n;
        try {
          await db.write({ records: [{ sid: 'counter', stored: stored({ n: count + 1 }), rev: held?.rev ?? 0 }] });
          break;
        } catch (error) {
          if (error.code !== 'ALX_ERR_WRITE_CONFLICT') throw error;
          conflicts++;
        }
      }
    }
  };
  await Promise.all([bump(a, 15), bump(b, 15)]);
  const final = await b.records.get('counter');
  assert.deepStrictEqual([final.data.n, final.rev], [30, 30], 'thirty writes, none lost');
  await until(() => heard.length > 0, 'the other writer heard');
  await sleep(exact ? 20 : 500);
  stop();
  assert.ok(
    heard.every((message) => message.records?.[0] === 'counter'),
    JSON.stringify(heard),
  );
  if (exact) {
    // In memory an event carries the document as it was written: a's are its own, b's fifteen heard.
    assert.ok(conflicts > 0, 'the two raced');
    assert.strictEqual(heard.length, 15);
  }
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

  it('should give every document of every collection MongoDB’s own ObjectId _id, the key a unique compound index of its flat fields', async () => {
    await ownIds(createFakeMongo(), 'ids', '/ids');
  });

  it('should answer a record’s _id (its document’s ObjectId, 24 hex) on get and getMany, and from write() the ones it inserted, kept across an update, in order and in transactions', async () => {
    await localIds(createFakeMongo(), 'local', '/local', false);
    await localIds(createFakeMongo(), 'local', '/local', true);
  });

  it('should let a follower hear a deletion through the record’s pre-image, of its own path alone', async () => {
    await deletionHeard(createFakeMongo(), 'deleted', '/d', 20);
  });

  it('should refuse change streams on a server before 6.0 at the first open, ask the version once, and keep the records’ pre-images on a later one', async () => {
    const old = createFakeMongo({ version: '5.0.9' });
    const refused = mongoEngine({ client: old });
    const message = /MongoDB 6\.0 or later.*5\.0\.9.*changes: false/;
    await assert.rejects(() => refused.open('/old'), { name: 'ArgumentError', message });
    await assert.rejects(() => createDatabase({ path: '/old', engine: refused, logger: false, defer: 0 }), {
      name: 'ArgumentError',
      message,
    });
    // `changes: false` asks nothing of the version: a standalone server of any.
    const standalone = await mongoEngine({ client: old, changes: false }).open('/old');
    await standalone.write({ records: [{ sid: 'r', stored: stored({}) }] });
    assert.strictEqual(standalone.changes, undefined);
    // 6.0: `records` made by an engine without change streams, then changed to keep pre-images (collMod) by the
    // first that has them — whose version is asked once, at its first open.
    const client = createFakeMongo({ version: '6.0.0' });
    const database = client.db('syncom');
    const plain = await mongoEngine({ client, changes: false }).open('/p');
    await plain.write({ records: [{ sid: 'r', stored: stored({}) }] });
    assert.strictEqual(database.collection('records').preImages, false);
    let asked = 0;
    const admin = database.admin.bind(database);
    database.admin = () => {
      asked++;
      return admin();
    };
    const engine = mongoEngine({ client });
    await engine.open('/p');
    await engine.open('/q');
    assert.strictEqual(asked, 1, 'once per engine');
    assert.strictEqual(database.collection('records').preImages, true, 'changed so');
    const made = createFakeMongo();
    await mongoEngine({ client: made }).open('/p');
    assert.strictEqual(made.db('syncom').collection('records').preImages, true, 'made so');
    // Over a collection that keeps them, nothing is asked of it: collMod is a dbAdmin's, and readWrite opens there.
    const kept = made.db('syncom');
    const changed = [];
    const command = kept.command.bind(kept);
    kept.command = (body) => {
      changed.push(Object.keys(body)[0]);
      return command(body);
    };
    kept.createCollection = () => assert.fail('no collection made twice');
    await mongoEngine({ client: made }).open('/p');
    assert.deepStrictEqual(changed, []);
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
    assert.strictEqual((await heads.findOne({ p: '/race', digest })).id, 'theirs-0000000000');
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
    assert.strictEqual(engine.capabilities.localId, true, 'a record answers its document’s ObjectId');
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
        uniques: { drop: [['Task', 'old']], put: [['Task', 'email', '"a@x"', 'a']] },
      }),
    );
    assert.strictEqual(count, 5, 'uniques, kv, pieces, records, copies');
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
      uniques: { put: [['Task', 'n', '1', 'r']] },
    };
    const ordered = await fresh().open('/p');
    await ordered.kv.put('', 'kept.json', '1');
    // The order is the files engine's: the reservations, kv puts, a tag's copies, the pieces a record makes, the
    // records, the pieces it drops, kv removals — a failure at the records leaves the copy and the pieces, never a
    // changed record alone.
    await assert.rejects(() => bulkWrites(() => ordered.write(set), { failing: 'records' }), { message: /refused/ });
    assert.strictEqual(await ordered.records.get('r'), null, 'the record did not land');
    assert.strictEqual(await ordered.uniques.get('Task', 'n', '1'), 'r', 'its reservation came before it');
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
    assert.strictEqual(await atomic.uniques.get('Task', 'n', '1'), null);
    assert.strictEqual(await atomic.pieces.get('r', 'r~1.json'), null);
    assert.strictEqual(await atomic.kv.get('', 'new.json'), null);
    assert.strictEqual(await atomic.kv.get('', 'kept.json'), '1');
    await atomic.write(set);
    assert.deepStrictEqual((await atomic.records.get('r')).data, { n: 1 }, 'the next set lands');
  });

  it('should wipe a log group whose write failed after it landed, never replay it, and give the seqs it left to the next group', async () => {
    await failedGroupIsNoGroup(createFakeMongo().db('r16'), '/app');
  });

  it('should give a transaction up at transactionTimeout where the driver would run it again for two minutes, having landed nothing', async () => {
    const client = createFakeMongo();
    const engine = mongoEngine({ client, name: 'bound', transactions: true, transactionTimeout: 80 });
    const db = await engine.open('/app');
    await db.write({ records: [{ sid: 'a', stored: stored({ n: 1 }) }] });
    // A record another transaction holds, or a server that is away: the driver's transient error, at every try.
    const records = client.db('bound').collection('records');
    const bulk = records.bulkWrite.bind(records);
    const transient = () =>
      Object.assign(new Error('WriteConflict'), {
        code: 112,
        hasErrorLabel: (label) => label === 'TransientTransactionError',
      });
    let tries = 0;
    let isAway = true;
    records.bulkWrite = async (...args) => {
      if (!isAway) return bulk(...args);
      tries++;
      throw transient();
    };
    const started = Date.now();
    await assert.rejects(
      () =>
        db.write({ records: [{ sid: 'a', stored: stored({ n: 2 }) }], kv: { put: [['', 'beside', 'x', undefined]] } }),
      (error) => {
        assert.strictEqual(error.code, 'ALX_ERR_ENGINE_UNREACHABLE');
        assert.strictEqual(error.reason, 'timeout');
        assert.strictEqual(error.tries, tries, 'every try told');
        assert.strictEqual(error.cause.message, 'WriteConflict');
        return true;
      },
    );
    const took = Date.now() - started;
    assert.ok(took >= 70 && took < 2000 && tries >= 2, `${tries} tries in ${took} ms`);
    // Nothing of it landed — the kv put of the same set neither — and the engine writes on once the server answers.
    assert.strictEqual((await db.records.get('a')).data.n, 1);
    assert.strictEqual(await db.kv.get('', 'beside'), null);
    isAway = false;
    await db.write({ records: [{ sid: 'a', stored: stored({ n: 3 }) }] });
    assert.strictEqual((await db.records.get('a')).data.n, 3);
    // A transaction that lands in time is run once, whatever the bound; a bound no timer takes is refused.
    for (const odd of [0, -1, '100', Infinity, 2 ** 31]) {
      assert.throws(() => mongoEngine({ client, transactions: true, transactionTimeout: odd }), {
        name: 'ArgumentError',
        message: /transactionTimeout/,
      });
    }
    await db.close();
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
    assert.deepStrictEqual(await client.db('app').listCollections().toArray(), []);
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

describe('MongoDB engine (the driver in memory): many writers, each through a slot', () => {
  it('should say concurrent where it has transactions and change streams, and nowhere else', () => {
    assert.strictEqual(fresh().capabilities.concurrent, false);
    assert.strictEqual(fresh({ transactions: true }).capabilities.concurrent, true);
    assert.strictEqual(fresh({ transactions: true, changes: false }).capabilities.concurrent, false);
  });

  it('should keep two slots’ logs apart over one path — documents, index and segments — and share every other store', async () => {
    await slotsApart(createFakeMongo(), 'slots', '/slots');
  });

  it('should count a record’s writes as its rev, answer it on get and getMany and never in its text, in order and in transactions', async () => {
    await revsCounted(createFakeMongo(), 'revs', '/revs', false);
    await revsCounted(createFakeMongo(), 'revs', '/revs', true);
  });

  it('should write nothing of a set whose rev moved — through write() or with a log group — and fail it ALX_ERR_WRITE_CONFLICT with every sid that moved', async () => {
    await conflictWritesNothing(createFakeMongo(), 'conflict', '/conflict');
  });

  it('should grant a claim where nobody or the same sid holds the value, refuse the set whole where another does, and refuse a claim, a rev and with outside a transaction', async () => {
    await claimsHeld(createFakeMongo(), 'claims', '/claims');
  });

  it('should land the write set of `with` in the group’s transaction, answer it from append(), and leave neither where the group’s statement fails', async () => {
    await landsWithGroup(createFakeMongo(), 'with', '/with');
  });

  it('should take a rev-0 row’s insert that collides with the key’s index as the conflict, and a newer lease’s document as the fence', async () => {
    await collisionIsConflict(createFakeMongo(), 'collide', '/collide');
  });

  it('should lose no write of two engines over one client writing one record by its rev, each hearing the other’s alone', async () => {
    await noLostUpdate(createFakeMongo(), 'race', '/race', true);
  });
});

describe('MongoDB engine (the driver)', { skip: serviceSkip('MONGODB_URL') }, () => {
  let client = null;
  // A take and a renewal have a third of the lease on the server: 20 ms of one of 60 were not enough for a loaded one,
  // whose lease document nobody held was answered as busy.
  const LEASE = 3000;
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

  it('should give every document of every collection MongoDB’s own ObjectId _id, the key a unique compound index (the driver)', async () => {
    await ownIds(client, name, '/ids');
  });

  it('should answer a record’s _id on get and getMany, and from write() the ones it inserted (the driver)', async () => {
    await localIds(client, name, '/local-ordered', false);
    await localIds(client, name, '/local-transactions', true);
  });

  it('should let a follower hear a deletion through the record’s pre-image (the driver)', async () => {
    await deletionHeard(client, name, '/deleted', 500);
  });

  it('should keep a blob as a head document and its bytes as documents of blobParts under the head’s id (the driver)', async () => {
    await blobLayout(client, name, '/layout');
  });

  it('should wipe a log group whose write failed after it landed, never replay it, and give the seqs it left to the next group (the driver)', async () => {
    await failedGroupIsNoGroup(client.db(name), '/r16');
  });

  it('should fence the old holder when another instance takes the lease (the driver)', async () => {
    await fenceHolds(client, name, '/fence-ordered', false, LEASE);
    await fenceHolds(client, name, '/fence-transactions', true, LEASE);
  });

  it('should let a writer whose lease was lost write nothing more, not at its close (the driver)', async () => {
    await lostLeaseWritesNothing(client, name, '/lost', LEASE);
  });

  it('should keep two slots’ logs apart over one path and share every other store (the driver)', async () => {
    await slotsApart(client, name, '/e6-slots');
  });

  it('should count a record’s writes as its rev (the driver)', async () => {
    await revsCounted(client, name, '/e6-revs-ordered', false);
    await revsCounted(client, name, '/e6-revs-transactions', true);
  });

  it('should write nothing of a set whose rev moved and fail it ALX_ERR_WRITE_CONFLICT (the driver)', async () => {
    await conflictWritesNothing(client, name, '/e6-conflict');
  });

  it('should grant a claim to nobody’s or the same sid’s value and refuse another holder’s (the driver)', async () => {
    await claimsHeld(client, name, '/e6-claims');
  });

  it('should land the write set of `with` in the group’s transaction, and neither where the group fails (the driver)', async () => {
    await landsWithGroup(client, name, '/e6-with');
  });

  it('should take a rev-0 row’s collision as the conflict and a newer lease’s document as the fence (the driver)', async () => {
    await collisionIsConflict(client, name, '/e6-collide');
  });

  it('should lose no write of two engines writing one record by its rev (the driver)', async () => {
    await noLostUpdate(client, name, '/e6-race', false);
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
    // The change stream's word is waited for: half a second was the guess of a quiet machine.
    await waitUntil(() => heard.some((message) => message.records?.[0] === id), { timeout: 10_000 });
    stop();
    assert.ok(
      heard.every((message) => message.log === undefined && message.error === undefined),
      'the records alone, and no error',
    );
  });
});
