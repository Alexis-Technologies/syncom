'use strict';

// One rule of a logger, at every door that takes one — `createDatabase()`, `serveEngine()`, `copyEngine()`,
// `rotateAtRest()`, `mongoSharedLog()`, an OpLog opened by hand: without one the console hears `warn` and `error`,
// `false` or `null` silences it, one that is given hears every level, and one that throws fails nothing. What is said
// at each door is a file of the medium that does not read: the loss nobody's promise rejects with.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { MessageChannel } = require('node:worker_threads');
const { createDatabase, memoryEngine, filesEngine } = require('../src/all/all.js');
const { memory } = require('../src/memory/memory.js');
const { copyEngine, serveEngine, connectEngine } = require('../src/engines/engines.js');
const { atRest, rotateAtRest } = require('../src/encryption/encryption.js');
const { migrateStorage } = require('../src/dump/dump.js');
const { mongoSharedLog } = require('../src/mongodb/mongodb.js');
const { createFakeMongo } = require('./utils/fake-mongo.js');
const { openLog } = require('./utils/log.js');
const { waitUntil } = require('./utils/mesh.js');

const LOST = 'log.segment.unreadable';
const FROM = { key: new Uint8Array(32).fill(1) };
const TO = { key: new Uint8Array(32).fill(2) };

// A logger that keeps `[level, event]` of what it hears.
const listening = () => {
  const heard = [];
  const keep = (level) => (record) => void heard.push([level, record.event]);
  return { heard, logger: { debug: keep('debug'), info: keep('info'), warn: keep('warn'), error: keep('error') } };
};
// The console while a test runs: what it was told, by level, and printed nowhere.
const consoleOf = (t) => {
  const heard = [];
  for (const level of ['debug', 'info', 'warn', 'error']) {
    t.mock.method(console, level, (record) => void heard.push([level, record?.event]));
  }
  return heard;
};
// A closed database at `app` whose log holds a sealed segment that does not read: an entry altered under its checksum,
// or, sealed at rest, a text that is no ciphertext of that place.
const damaged = async (seal = null) => {
  const fsi = memory();
  const over = seal === null ? fsi : atRest(fsi, seal);
  const db = await createDatabase({ path: 'app', engine: filesEngine(over), logger: false, defer: 0 });
  for (let i = 0; i < 4; i++) await db.set(`k${i}`, { n: i });
  await db.close();
  const [segment] = (await fsi.list('app/log')).filter((name) => name.startsWith('seg'));
  const text = await over.read('app/log', segment);
  await over.write('app/log', segment, text.replace('"n":3', '"n":7'));
  return fsi;
};
// Every door that reads the log of a database, as `run(fsi, options)`.
const DOORS = {
  createDatabase: async (fsi, options) => {
    const db = await createDatabase({ path: 'app', engine: filesEngine(fsi), defer: 0, ...options });
    await db.close();
  },
  copyEngine: (fsi, options) => copyEngine(filesEngine(fsi), memoryEngine(), { path: 'app', ...options }),
  migrateStorage: (fsi, options) =>
    migrateStorage({ from: filesEngine(fsi), to: memoryEngine(), path: 'app', ...options }),
  serveEngine: async (fsi, options) => {
    const { port1, port2 } = new MessageChannel();
    const server = serveEngine(filesEngine(fsi), port1, options);
    const engine = await connectEngine(port2);
    // The database is silent: what is heard is the served side's.
    const db = await createDatabase({ path: 'app', engine, defer: 0, logger: false });
    await db.close();
    await engine.close();
    await server.close();
  },
};

describe('One rule of a logger', () => {
  it('should say what a log lost at every door that reads one: to the console without a logger, to the one given, to nobody under false or null', async (t) => {
    const told = consoleOf(t);
    const isLost = ([level, event]) => level === 'error' && event === LOST;
    const broken = () => {
      throw new Error('the logger has a bug');
    };
    for (const [name, run] of Object.entries(DOORS)) {
      told.length = 0;
      await run(await damaged(), {});
      assert.ok(told.some(isLost), `${name}: ${JSON.stringify(told)}`);
      const routine = told.filter(([level]) => level === 'debug' || level === 'info');
      assert.deepStrictEqual(routine, [], `${name}: nothing routine`);
      told.length = 0;
      const { heard, logger } = listening();
      await run(await damaged(), { logger });
      assert.ok(heard.some(isLost), name);
      for (const silence of [false, null]) await run(await damaged(), { logger: silence });
      // One that throws is an observer that failed: the work goes on. A level it lacks is skipped.
      await run(await damaged(), { logger: { debug: broken, info: broken, warn: broken, error: broken } });
      await run(await damaged(), { logger: { info() {} } });
      assert.deepStrictEqual(told, [], `${name}: the console hears none of these`);
    }
  });

  it('should say through rotateAtRest what a log lost, by the same rule', async (t) => {
    const told = consoleOf(t);
    const run = async (options) => {
      const fsi = await damaged(FROM);
      await rotateAtRest({ fsi, filesEngine }, { path: 'app', from: FROM, to: TO, into: { path: 'next' }, ...options });
    };
    await run({});
    assert.ok(told.some(([level, event]) => level === 'error' && event === LOST));
    told.length = 0;
    const { heard, logger } = listening();
    await run({ logger });
    assert.ok(heard.some(([level, event]) => level === 'error' && event === LOST));
    await run({ logger: false });
    assert.deepStrictEqual(told, []);
  });

  it('should say through mongoSharedLog that a change stream failed, by the same rule', async (t) => {
    const told = consoleOf(t);
    const run = async (options, until) => {
      const client = createFakeMongo();
      const log = mongoSharedLog({ client, poll: 10, ...options });
      const read = [];
      const stop = new AbortController();
      const tailing = (async () => {
        for await (const entry of log.read('q', { signal: stop.signal })) read.push(entry.value);
      })();
      await log.append('q', 'a');
      await waitUntil(() => read.length === 1);
      client.db('syncom').collection('shared').breakStreams(new Error('resume token gone'));
      await waitUntil(until);
      await log.append('q', 'b');
      await waitUntil(() => read.length === 2);
      stop.abort();
      await tailing;
      await log.close();
    };
    const isTold = () => told.some(([level, event]) => level === 'warn' && event === 'shared.stream.failed');
    await run({}, isTold);
    told.length = 0;
    const { heard, logger } = listening();
    await run({ logger }, () => heard.length > 0);
    assert.deepStrictEqual(heard[0], ['warn', 'shared.stream.failed']);
    await run({ logger: false }, () => true);
    assert.deepStrictEqual(told, []);
  });

  it('should say through an OpLog opened by hand that a group was not written, by the same rule', async (t) => {
    const told = consoleOf(t);
    const run = async (options) => {
      const fsi = memory();
      let isFull = false;
      const full =
        (write) =>
        async (...args) => {
          if (isFull) throw new Error('the disk is full');
          return write(...args);
        };
      const filling = { ...fsi, write: full(fsi.write), append: full(fsi.append), create: full(fsi.create) };
      const log = await openLog('app', { fsi: filling, ...options });
      isFull = true;
      const op = { origin: 'a', scope: '*', seq: 1, ts: 1, type: 'set', sid: 'k', data: { n: 1 } };
      await assert.rejects(log.append([op]), /the disk is full/);
    };
    await run({});
    assert.ok(told.some(([level, event]) => level === 'error' && event === 'log.append.failed'));
    told.length = 0;
    const { heard, logger } = listening();
    await run({ logger });
    assert.ok(heard.some(([level, event]) => level === 'error' && event === 'log.append.failed'));
    await run({ logger: false });
    assert.deepStrictEqual(told, []);
  });
});
