'use strict';

// Several instances writing one database at once (`writers: 'many'`) over MongoDB — the fake here, a replica set
// under MONGODB_URL in tests/many-writers.mongodb.test.js: a slot each (its own node over the shared records), a
// local write landed with its log group in one transaction at the rev it read, made again from its prepare where
// another instance moved a record first, a unique value claimed in the set, the others heard through the change
// stream, and what one writer alone may do refused.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createDatabase, memoryEngine } = require('../src/all/all.js');
const { runManyWriterTests } = require('./suites/many-writers.js');
const { mongoEngine, mongoSharedLog } = require('../src/mongodb/mongodb.js');
const { MemoryLink } = require('./utils/memory-link.js');
const { createFakeMongo } = require('./utils/fake-mongo.js');
const { waitUntil } = require('./utils/mesh.js');
const { serviceSkip } = require('./utils/services.js');

let n = 0;

// The MongoDB the instances share: the fake, or the driver's client under MONGODB_URL.
let clientOf = () => createFakeMongo();

// A medium of its own per test: a fresh fake, or the server's database (each test opens a path of its own).
// Of this process alone: another run of this file over the same server drops its own at its end.
const DATABASE = `syncom_many_${process.pid}`;
const medium = () => mongoEngine({ client: clientOf(), name: DATABASE, transactions: true, changes: true });

// The lease of a slot is the engine's own here (`db.mutex`, a document of `mutexes`): lapsed on the server, as a
// holder away past it would leave it.
const lapse = async (engine, path, slot) => {
  const lease = { p: path, name: `@slot.${slot}` };
  const { matchedCount } = await engine.database
    .collection('mutexes')
    .updateOne(lease, { $set: { expires: new Date(0) } });
  return matchedCount === 1;
};

// A lease's length is an operand of the server's clock: a number, or the engine refuses it before it asks the server.
const runLeaseTests = () => {
  it('should refuse a lease whose length or poll is no number of ms a timer takes, before the server hears of it', async () => {
    const engine = medium();
    const db = await engine.open(`lease-${process.pid}-${++n}`);
    const asked = [{ staleAfter: { $function: {} } }, { staleAfter: Infinity }, { staleAfter: 0 }, { poll: '10' }];
    for (const options of asked) {
      await assert.rejects(db.mutex('nightly', options), { name: 'ArgumentError' }, JSON.stringify(options));
      await assert.rejects(db.lock({ mode: 'fail', ...options }), { name: 'ArgumentError' }, JSON.stringify(options));
    }
    assert.deepStrictEqual(await db.held(''), { lock: false, names: [] }, 'nothing was leased');
  });

  it('should read the live names under a prefix by a range of the index, never every name of the path', async (t) => {
    const engine = medium();
    const db = await engine.open(`held-${process.pid}-${++n}`);
    t.after(() => db.close());
    const held = [];
    for (const name of ['order-1', '@slot.0', '@slot.1', '@slotted', '@maintenance']) {
      held.push(await db.mutex(name, { mode: 'fail', queue: false }));
    }
    t.after(async () => {
      for (const lock of held) await lock.release();
    });
    // What the server is asked (the fake's collection is one object; the driver's a new one a call).
    const mutexes = engine.database.collection('mutexes');
    const asked = [];
    if (mutexes === engine.database.collection('mutexes')) {
      const find = mutexes.find.bind(mutexes);
      mutexes.find = (filter, ...rest) => {
        asked.push(filter);
        return find(filter, ...rest);
      };
    }
    const { names } = await db.held('@slot.');
    assert.deepStrictEqual(names.toSorted(), ['@slot.0', '@slot.1']);
    for (const filter of asked) assert.deepStrictEqual(filter.name, { $gte: '@slot.', $lt: '@slot/' });
    assert.deepStrictEqual((await db.held('')).names.toSorted(), [
      '@maintenance',
      '@slot.0',
      '@slot.1',
      '@slotted',
      'order-1',
    ]);
  });
};

// What only MongoDB has here: the shared log every instance hosts over.
const runMongoTests = () => {
  it('should host from every instance over the shared log: a client reads what both wrote, and resumes on the other', async (t) => {
    const client = clientOf();
    const engine = mongoEngine({ client, name: DATABASE, transactions: true, changes: true });
    const path = `hosted-${process.pid}-${++n}`;
    const sharedLog = () =>
      mongoSharedLog({ client, name: DATABASE, collection: `log_${path}`, poll: 20, logger: false });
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
};

describe('Several writers (MongoDB, the fake)', () => {
  runManyWriterTests(medium, { lapse });
  runMongoTests();
  runLeaseTests();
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
    await client.db(DATABASE).dropDatabase();
    await client.close();
  });
  runManyWriterTests(medium, { lapse });
  runMongoTests();
  runLeaseTests();
});
