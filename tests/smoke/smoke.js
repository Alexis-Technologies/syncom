'use strict';

// A smoke of the package on a runtime that is not Node.js's test runner —
// Deno (`deno run -A tests/smoke/smoke.js`), Bun (`bun tests/smoke/smoke.js`)
// and Node itself (`node tests/smoke/smoke.js`): plain `node:assert`, no
// runner, and the package reached through its own `exports` (the self-reference
// `@alexify/syncom/<subpath>`), so what resolves here is what a consumer resolves.
// A database in memory is opened, written, queried; two nodes over the testing
// subpath's link converge; the shared facade leads alone; an attachment's bytes
// are put and read — whole in the engine, and as a stream into a store of their
// own, in memory and over a bucket (the AWS SDK in memory of the repository's
// tests); a named lock is held, a collection is read and written with MongoDB's
// driver methods, and two instances write one database (over MongoDB's driver
// in memory, the repository's tests' too). What fails here is the runtime's,
// not a test's.

const assert = require('node:assert/strict');
const syncom = require('@alexify/syncom/all');
const { createMesh, settle, memoryEngine } = require('@alexify/syncom/testing');
const { openShared } = require('@alexify/syncom/shared');
const { attachments } = require('@alexify/syncom/attachments');
const { blobsEngine, memoryBlobs } = require('@alexify/syncom/blobs');
const { s3Blobs } = require('@alexify/syncom/s3');
const { mongoEngine } = require('@alexify/syncom/mongodb');
const { createFakeS3 } = require('../utils/fake-aws-sdk.js');
const { createFakeMongo } = require('../utils/fake-mongo.js');

// The runtime this smoke runs on, by name.
const runtime = () => {
  if (globalThis.Deno) return 'Deno';
  return globalThis.Bun ? 'Bun' : 'Node';
};

const main = async () => {
  const engine = memoryEngine();
  const schema = { entities: { Task: { index: ['done'] } } };
  const db = await syncom.createDatabase({ engine, path: 'smoke', logger: false, defer: 0, schema });
  const id = await db.insert({ $type: 'Task', title: 'runs here', done: false });
  await db.Task.update(id, { done: true });
  assert.deepStrictEqual(await db.get(id), { $type: 'Task', title: 'runs here', done: true });
  assert.strictEqual(await db.Task.count({ done: true }), 1);
  assert.strictEqual((await db.Task.select({ done: true }).fetch())[0].title, 'runs here');
  // A named lock (the locks plugin) and MongoDB's driver methods (the mql plugin), both in /all.
  const token = await db.locks.request('report', (lock) => lock.token);
  assert.ok(Number.isSafeInteger(token) && token > 0);
  const inserted = await db.Task.insertOne({ title: 'by the driver', done: false });
  await db.Task.updateOne({ _id: inserted.insertedId }, { $set: { done: true } });
  assert.strictEqual(await db.Task.countDocuments({ done: true }), 2);
  await db.close();

  // Two instances writing one database (`writers: 'many'`): what one writes, the other reads.
  const client = createFakeMongo();
  const mongo = mongoEngine({ client, name: 'smoke', transactions: true, changes: true });
  const many = { engine: mongo, path: 'smoke/many', logger: false, defer: 0, schema };
  const first = await syncom.createDatabase({ ...many, writers: { mode: 'many', instance: 'api-1' } });
  const second = await syncom.createDatabase({ ...many, writers: { mode: 'many', instance: 'api-2' } });
  const written = await first.insert({ $type: 'Task', title: 'from api-1', done: false });
  for (let i = 0; i < 200 && (await second.get(written)) === null; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepStrictEqual(await second.get(written), { $type: 'Task', title: 'from api-1', done: false });
  await first.close();
  await second.close();

  // Two nodes over the testing subpath's link: an op made on one lands on the other.
  const createStorage = (name, options) =>
    syncom.createDatabase({ engine, path: `smoke/${name}`, logger: false, defer: 0, schema, ...options });
  const mesh = await createMesh(['A', 'B'], [['B', 'A']], { createStorage });
  const a = mesh.get('A');
  const b = mesh.get('B');
  const shared = await a.insert({ $type: 'Task', title: 'from A', done: false });
  await settle([a, b]);
  assert.deepStrictEqual(await b.get(shared), { $type: 'Task', title: 'from A', done: false });
  await a.close();
  await b.close();

  // The shared facade alone: no election, no channel — it leads, and reads and writes as a database.
  const tab = await openShared({
    createDatabase: syncom.createDatabase,
    engine,
    path: 'smoke/tabs',
    logger: false,
    defer: 0,
    schema,
  });
  assert.strictEqual(tab.leader, true);
  const led = await tab.insert({ $type: 'Task', title: 'led', done: false });
  assert.deepStrictEqual(await tab.get(led), { $type: 'Task', title: 'led', done: false });
  await tab.close();

  // An attachment: bytes in the engine's blobs store, named on the record, read back whole.
  const withBlobs = await syncom.createDatabase({
    engine,
    path: 'smoke/blobs',
    logger: false,
    defer: 0,
    schema,
    plugins: [attachments()],
  });
  const holder = await withBlobs.insert({ $type: 'Task', title: 'with bytes', done: false });
  const bytes = new Uint8Array([1, 2, 3, 4, 5]);
  await withBlobs.attachments.put(holder, 'five.bin', bytes, { type: 'application/octet-stream' });
  const got = await withBlobs.attachments.get(holder, 'five.bin');
  assert.deepStrictEqual([...got.bytes], [1, 2, 3, 4, 5]);
  assert.strictEqual(got.length, 5);
  await withBlobs.close();

  // A store of its own for the bytes — in memory, and over a bucket: a stream put that neither end holds whole, and
  // a range of it read back as a stream (the hasher, the sessions and a body's chunks are the runtime's to carry).
  const fake = createFakeS3();
  const stores = [
    ['memory', memoryBlobs()],
    ['s3', s3Blobs({ client: fake.client, sdk: fake.sdk, bucket: 'bucket' })],
  ];
  for (const [label, store] of stores) {
    const kept = await syncom.createDatabase({
      engine: blobsEngine(memoryEngine(), store),
      path: `smoke/store-${label}`,
      logger: false,
      defer: 0,
      schema,
      plugins: [attachments()],
    });
    const owner = await kept.insert({ $type: 'Task', title: 'with a stream', done: false });
    const pieces = (async function* pieces() {
      yield new Uint8Array(70_000).fill(1);
      yield new Uint8Array(30_000).fill(2);
    })();
    const entry = await kept.attachments.put(owner, 'stream.bin', pieces);
    assert.strictEqual(entry.length, 100_000, label);
    const reading = await kept.attachments.stream(owner, 'stream.bin', { start: 69_999, end: 70_001 });
    const read = [];
    for await (const chunk of reading.bytes) read.push(...chunk);
    assert.deepStrictEqual(read, [1, 2], label);
    assert.strictEqual((await kept.attachments.sweep()).removed, 0, label);
    await kept.close();
  }

  console.log(
    `syncom smoke ok on ${runtime()} ${globalThis.Deno?.version?.deno ?? globalThis.Bun?.version ?? process.version}`,
  );
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
