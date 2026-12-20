'use strict';

// One writer of a database several processes write at once (tests/many-writers.mongodb.test.js over MONGODB_URL,
// tests/many-writers.sqlite.test.js over one SQLite file): opens the database with `writers: 'many'` over the engine
// its argument names (`engine: 'sqlite'` and a `file`, else MongoDB at `url`), writes `count` times to the shared
// records — an inc and an add on one record, a record of its own, a claim of a unique value every one wants — and
// tells its parent what it did and how many sids it heard the others write. With `barrier`, it says `{ ready }` once
// open and writes once told `go`, so every writer writes at once.

const { createDatabase } = require('../../src/all/all.js');

// The engine the options name, and how to let go of what it holds.
const engineOf = async (options) => {
  if (options.engine === 'sqlite') {
    require('./quiet-sqlite.js');
    const { sqliteEngine } = require('../../src/sqlite/sqlite.js');
    const engine = sqliteEngine({ file: options.file, poll: 10 });
    return { engine, done: () => engine.close() };
  }
  const { MongoClient } = require('mongodb');
  const { mongoEngine } = require('../../src/mongodb/mongodb.js');
  const client = await new MongoClient(options.url).connect();
  const engine = mongoEngine({ client, name: options.name, transactions: true, changes: true });
  return { engine, done: () => client.close() };
};

// The engine with every change its databases hear counted (the sids another instance wrote).
const counted = (engine, heard) => ({
  ...engine,
  open: async (at, options) => {
    const db = await engine.open(at, options);
    if (db.changes === undefined) return db;
    const subscribe = (listener) =>
      db.changes.subscribe((message) => {
        if (Array.isArray(message?.records)) heard.count += message.records.length;
        listener(message);
      });
    return { ...db, changes: { subscribe } };
  },
});

// The parent's `go`: one message, the listener gone with it (the channel lets the process exit again).
const go = () => new Promise((resolve) => process.once('message', resolve));

const main = async () => {
  const options = JSON.parse(process.argv[2]);
  const { path, sid, count, tag } = options;
  const { engine, done } = await engineOf(options);
  const heard = { count: 0 };
  const schema = { entities: { Claim: { unique: ['value'] } } };
  const db = await createDatabase({
    engine: counted(engine, heard),
    path,
    logger: false,
    writers: { retries: 64 },
    schema,
    lock: 'wait',
  });
  if (options.barrier === true) {
    const told = go();
    process.send({ ready: true });
    await told;
  }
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
  // A moment for the others' last writes to be heard — and, where it wrote beside others, until one of theirs was:
  // a process that held the medium for its whole run (SQLite's busy handler is not fair) hears the others once
  // they get to write, a poll after that, not 50 ms after its own last write (it failed so twice under coverage).
  const until = Date.now() + (options.barrier === true ? 5000 : 0);
  do await new Promise((resolve) => setTimeout(resolve, 50));
  while (heard.count === 0 && Date.now() < until);
  process.send({ tag, claimed, slot: db.stats().writers.slot, heard: heard.count });
  await db.close();
  await done();
};

main().catch((error) => {
  process.send({ error: String(error?.stack ?? error) });
  process.exitCode = 1;
});
