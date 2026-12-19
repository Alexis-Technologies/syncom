'use strict';

// One writer of a database several processes write at once (tests/many-writers.mongodb.test.js): opens the database
// with `writers: 'many'` over MONGODB_URL, writes `count` times to the shared records — an inc and an add on one
// record, a record of its own, a claim of a unique value every one wants — and tells its parent what it did.

const { MongoClient } = require('mongodb');
const { createDatabase } = require('../../src/all/all.js');
const { mongoEngine } = require('../../src/mongodb/mongodb.js');

const main = async () => {
  const { url, name, path, sid, count, tag } = JSON.parse(process.argv[2]);
  const client = await new MongoClient(url).connect();
  const engine = mongoEngine({ client, name, transactions: true, changes: true });
  const schema = { entities: { Claim: { unique: ['value'] } } };
  const db = await createDatabase({ engine, path, logger: false, writers: { retries: 64 }, schema, lock: 'wait' });
  let claimed = 0;
  for (let i = 0; i < count; i++) {
    await db.inc(sid, 'votes', 1);
    await db.add(sid, 'tags', [`${tag}-${i}`]);
    await db.set(`${tag}-${i}`, { by: tag, i });
    try {
      await db.insert({ $type: 'Claim', value: `v${i}` });
      claimed++;
    } catch (error) {
      if (error?.name !== 'ValidationError') throw error;
    }
  }
  process.send({ tag, claimed, slot: db.stats().writers.slot });
  await db.close();
  await client.close();
};

main().catch((error) => {
  process.send({ error: String(error?.stack ?? error) });
  process.exitCode = 1;
});
