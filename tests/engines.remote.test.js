'use strict';

// An engine served over a message port and used from the other side: the
// contract suite over a MessageChannel, a database over it with the chain,
// pieces, tags and a reopen, a failed append and a scrub crossing the port,
// errors with their codes, a change stream and a lease pushed back — and a
// worker thread serving the engine in memory.

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { createDatabase, memoryEngine, filesEngine } = require('../src/all/all.js');
const { memory } = require('../src/memory/memory.js');
const { mongoEngine } = require('../src/mongodb/mongodb.js');
const { createFakeMongo } = require('./utils/fake-mongo.js');
const { serveEngine, remoteEngine, connectEngine } = require('../src/engines/engines.js');
const { atRest } = require('../src/encryption/encryption.js');
const { runEngineTests, stored } = require('./suites/engine.js');

let n = 0;
const vroot = async () => `/remote-${++n}`;
const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

// The log files under `dir`, by name, each as the seqs its lines hold.
const seqsOn = async (fsi, dir) => {
  const out = {};
  for (const name of (await fsi.list(dir)).sort()) {
    if (!name.endsWith('.json') && !name.endsWith('.jsonl')) continue;
    const seqs = [];
    for (const line of (await fsi.read(dir, name)).split('\n')) {
      if (!line.startsWith('{"e":')) continue;
      for (const entry of JSON.parse(line).e) seqs.push(entry[0]);
    }
    out[name] = seqs;
  }
  return out;
};

// An engine served over a fresh channel, and the proxy over the other end.
const served = (inner = memoryEngine()) => {
  const { port1, port2 } = new MessageChannel();
  const server = serveEngine(inner, port1, { logger: false });
  const engine = remoteEngine(port2, { name: inner.name, capabilities: inner.capabilities });
  return { inner, server, engine };
};

describe('an engine over a message port', () => {
  const open = [];
  after(async () => {
    for (const { server, engine } of open) {
      await engine.close();
      await server.close();
    }
  });
  describe('the contract, over a MessageChannel', () => {
    runEngineTests({
      create: () => {
        const pair = served();
        open.push(pair);
        return pair.engine;
      },
      root: vroot,
    });
  });

  it('should carry a record’s _id across the port: in a read as the medium answered it, and write’s assigned as entries rebuilt into a Map', async () => {
    const inner = memoryEngine();
    const { port1, port2 } = new MessageChannel();
    const answers = [];
    const send = port1.postMessage.bind(port1);
    port1.postMessage = (message, transfer) => {
      if (message?.ok?.assigned !== undefined) answers.push(message.ok);
      return send(message, transfer);
    };
    const server = serveEngine(inner, port1, { logger: false });
    const engine = remoteEngine(port2, { name: inner.name, capabilities: inner.capabilities });
    try {
      const db = await engine.open('/ids');
      const written = await db.write({
        records: [
          { sid: 'a', stored: stored({}) },
          { sid: 'b', stored: stored({}) },
        ],
      });
      assert.ok(written.assigned instanceof Map);
      assert.deepStrictEqual(
        [...written.assigned],
        [
          ['a', 1],
          ['b', 2],
        ],
      );
      assert.deepStrictEqual(
        answers[0],
        {
          assigned: [
            ['a', 1],
            ['b', 2],
          ],
        },
        'entries on the wire, never a Map',
      );
      assert.strictEqual((await db.records.get('a'))._id, 1);
      assert.strictEqual((await db.records.getMany(['b'])).get('b')._id, 2);
      const raw = await inner.open('/ids');
      assert.strictEqual((await raw.records.get('a'))._id, 1, 'the served medium’s own');
      // A row's _id crosses to the served side, checked there: one that is no local id is refused before a store sees it.
      const kept = await db.write({ records: [{ sid: 'a', stored: stored({ n: 2 }), _id: 1 }] });
      assert.strictEqual(kept.assigned.size, 0);
      await assert.rejects(() => db.write({ records: [{ sid: 'c', stored: stored({}), _id: -1 }] }), {
        name: 'ArgumentError',
        message: /_id/,
      });
      assert.strictEqual(await raw.records.get('c'), null);
      // A served engine that answers nothing of a write answers an empty Map here.
      const silent = { ...inner, open: async (p) => ({ ...(await inner.open(p)), write: async () => {} }) };
      const quiet = served(silent);
      const over = await quiet.engine.open('/quiet');
      assert.deepStrictEqual([...(await over.write({ records: [{ sid: 'x', stored: stored({}) }] })).assigned], []);
      await quiet.engine.close();
      await quiet.server.close();
    } finally {
      await engine.close();
      await server.close();
    }
  });

  it('should keep a database over the proxy through writes, pieces, tags, the chain and a reopen, the served side holding it all', async () => {
    const { inner, server, engine } = served();
    const options = { path: 'app', engine, logger: false, defer: 0, lock: false };
    const db = await createDatabase(options);
    const id = await db.insert({ title: 'Draft' });
    await db.push(id, 'body', 'x'.repeat(3000));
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
    const local = await inner.open('app');
    assert.deepStrictEqual((await local.records.get(id)).data.title, 'Final', 'the served engine holds the record');
    assert.strictEqual(await local.kv.has('', 'node.json'), true);
    await engine.remove('app');
    assert.strictEqual(await (await inner.open('app')).records.get(id), null, 'removed on the served side');
    await engine.close();
    await server.close();
  });

  it('should keep the log over the port: a reopen replays, a roll seals, compaction drops, a scrub rewrites', async () => {
    const { server, engine } = served();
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
    assert.ok(db.stats().log.segments > 0, 'the proxy reads the served segments');
    await db.purge(ids[11]);
    const { floor, next, length } = db.stats().log;
    await db.close();
    const again = await createDatabase(options);
    const reopened = again.stats().log;
    assert.deepStrictEqual([reopened.floor, reopened.next, reopened.length], [floor, next, length]);
    assert.deepStrictEqual(await again.get(ids[10]), { n: 10 });
    assert.strictEqual(await again.get(ids[11]), null);
    await again.close();
    await engine.close();
    await server.close();
  });

  it('should carry an error across with its code, fail the group of a failed append, and push a lease and a change stream back', async () => {
    const client = createFakeMongo();
    const inner = mongoEngine({ client, name: 'remote' });
    const { server, engine } = served(inner);
    const db = await engine.open('/p');
    await db.kv.create('', 'lock.json', '1');
    await assert.rejects(() => db.kv.create('', 'lock.json', '2'), { code: 'EEXIST' });
    await db.write({ records: [{ sid: 'torn', text: '{"data":' }] });
    await assert.rejects(() => db.records.get('torn'), { name: 'SyncomError', code: 'ALX_ERR_INTEGRITY', sid: 'torn' });
    await assert.rejects(() => db.log.drop({ from: 1, to: 2 }), { name: 'ArgumentError', message: /no such segment/ });
    // The served side's lease, held from here; lost there, heard here.
    const lost = [];
    const held = await db.lock({ staleAfter: 60, onLost: (error) => lost.push(error) });
    await assert.rejects(() => db.lock({ staleAfter: 60 }), { code: 'ALX_ERR_LOCKED' });
    await client
      .db('remote')
      .collection('locks')
      .updateOne({ p: '/p' }, { $set: { owner: 'other' } });
    await settle(80);
    assert.strictEqual(lost.length, 1);
    assert.match(lost[0].message, /taken/);
    await held.release();
    // Another instance's writes, heard through the port.
    // Another instance (its own writer token) over the same database: what the proxy's subscriber hears.
    const other = await mongoEngine({ client, name: 'remote' }).open('/p');
    const heard = [];
    const stop = db.changes.subscribe((message) => heard.push(message));
    await settle();
    await other.write({ records: [{ sid: 'r', stored: stored({}) }] });
    await settle();
    assert.deepStrictEqual(heard, [{ p: '/p', records: ['r'] }]);
    stop();
    await settle();
    await other.write({ records: [{ sid: 's', stored: stored({}) }] });
    await settle();
    assert.strictEqual(heard.length, 1, 'unsubscribed');
    // A group the served store cannot write fails here, through onFail.
    const failing = {
      ...inner,
      open: async (p) => {
        const real = await inner.open(p);
        return {
          ...real,
          log: {
            ...real.log,
            append: async (_e, _h, { onFail }) => {
              onFail(new Error('disk full'));
              return false;
            },
          },
        };
      },
    };
    const { port1, port2 } = new MessageChannel();
    const failServer = serveEngine(failing, port1, { logger: false });
    const failEngine = remoteEngine(port2, { name: 'mongodb', capabilities: inner.capabilities });
    const failDb = await failEngine.open('/q');
    const failures = [];
    const landed = await failDb.log.append([{ seq: 1 }], null, {
      first: 1,
      last: 1,
      onFail: (e) => failures.push(e),
    });
    assert.strictEqual(landed, false);
    assert.match(failures[0].message, /disk full/);
    await failEngine.close();
    await failServer.close();
    await engine.close();
    await server.close();
  });

  it('should refuse remoteEngine() without a name and capabilities, connectEngine() asking the served side', async () => {
    const { port1, port2 } = new MessageChannel();
    assert.throws(() => remoteEngine(port2), { name: 'ArgumentError', message: /connectEngine/ });
    assert.throws(() => remoteEngine({}, { name: 'x', capabilities: {} }), {
      name: 'ArgumentError',
      message: /postMessage/,
    });
    const server = serveEngine(memoryEngine(), port1, { logger: false });
    const engine = await connectEngine(port2);
    assert.strictEqual(engine.name, 'memory');
    assert.strictEqual(engine.capabilities.atomicBatch, true);
    assert.strictEqual(engine.capabilities.exclusiveCreate, true);
    await engine.close();
    await server.close();
  });

  describe('the contract, over a MessageChannel, the files engine served', () => {
    runEngineTests({
      create: () => {
        const pair = served(filesEngine(memory()));
        open.push(pair);
        return pair.engine;
      },
      root: vroot,
    });
  });

  it('should leave a served files engine’s segments and journals whole on a scrub over the port', async () => {
    const fsi = memory();
    const { server, engine } = served(filesEngine(fsi));
    const options = {
      path: '/scrub',
      engine,
      logger: false,
      defer: 0,
      lock: false,
      sync: { log: { rollAfter: 6 }, retention: { ops: 18 } },
    };
    const db = await createDatabase(options);
    const ids = [];
    for (let i = 0; i < 12; i++) ids.push(await db.insert({ n: i, secret: `s${i}` }));
    await db.flush();
    const beforePurge = await seqsOn(fsi, '/scrub/log');
    assert.deepStrictEqual(beforePurge['seg-0000000001.json'], [1, 2, 3, 4, 5], 'a segment of five');
    await db.purge(ids[3]);
    const { floor, next, length } = db.stats().log;
    await db.close();
    await engine.close();
    await server.close();
    const afterPurge = await seqsOn(fsi, '/scrub/log');
    assert.deepStrictEqual(afterPurge['seg-0000000001.json'], [1, 2, 3, 4, 5], 'the segment holds every entry still');
    const text = await fsi.read('/scrub/log', 'seg-0000000001.json');
    assert.ok(!text.includes('"s3"'), 'the purged payload is gone from it');
    const again = await createDatabase({ ...options, engine: filesEngine(fsi) });
    const reopened = again.stats().log;
    const read = [reopened.floor, reopened.next, reopened.length, reopened.corrupt, reopened.lost];
    assert.deepStrictEqual(read, [floor, next, length, 0, false]);
    assert.deepStrictEqual(await again.get(ids[2]), { n: 2, secret: 's2' });
    assert.strictEqual(await again.get(ids[3]), null);
    await again.close();
  });

  it('should keep the journal’s other groups on a failed append over the port', async () => {
    const base = memory();
    let appends = 0;
    const fsi = {
      ...base,
      async append(dir, name, text) {
        if (++appends === 4) throw Object.assign(new Error('ENOSPC: no space left'), { code: 'ENOSPC' });
        return base.append(dir, name, text);
      },
    };
    const { server, engine } = served(filesEngine(fsi));
    const options = { path: '/append', engine, logger: false, defer: 0, lock: false };
    const db = await createDatabase(options);
    const ids = [];
    let refused = null;
    for (let i = 0; i < 6; i++) {
      try {
        ids.push(await db.insert({ n: i }));
      } catch (error) {
        refused = error;
      }
    }
    assert.strictEqual(
      refused?.code,
      'ALX_ERR_QUOTA',
      'the fourth insert failed with its append: a full medium is QUOTA',
    );
    assert.strictEqual(refused.cause?.code, 'ENOSPC', 'the platform’s error crosses the port as the cause');
    assert.strictEqual(ids.length, 5);
    const { next, length } = db.stats().log;
    await db.close();
    await engine.close();
    await server.close();
    const again = await createDatabase({ ...options, engine: filesEngine(base) });
    const reopened = again.stats().log;
    assert.deepStrictEqual([reopened.next, reopened.length, reopened.corrupt, reopened.lost], [next, length, 0, false]);
    assert.strictEqual((await again.list()).length, 5);
    for (const id of ids) assert.strictEqual(again.log.entriesOf(id).length, 1, 'every insert answered is in the log');
    await again.close();
  });

  it('should drop every segment it should on compaction over the port, the proxy’s list read again after each drop', async () => {
    const { server, engine } = served();
    const wide = {
      path: '/compact',
      engine,
      logger: false,
      defer: 0,
      lock: false,
      sync: { log: { rollAfter: 2 }, retention: { ops: 100 } },
    };
    const db = await createDatabase(wide);
    for (let i = 0; i < 40; i++) await db.insert({ n: i });
    await db.flush();
    assert.ok(db.stats().log.segments > 10, 'many segments to drop at once');
    await db.close();
    const again = await createDatabase({ ...wide, sync: { log: { rollAfter: 2 }, retention: { ops: 4 } } });
    for (let i = 0; i < 6; i++) await again.insert({ n: 100 + i });
    await again.flush();
    const { segments, rollFailures, floor } = again.stats().log;
    assert.strictEqual(rollFailures, 0);
    assert.ok(segments <= 4, `segments left: ${segments}`);
    assert.ok(floor > 40, `floor: ${floor}`);
    await again.close();
    await engine.close();
    await server.close();
  });

  it('should reject with ENGINE_UNREACHABLE on a port that closes, a worker that exits, a call past timeout, the calls waiting too', async () => {
    const inner = memoryEngine();
    const { port1, port2 } = new MessageChannel();
    const server = serveEngine(inner, port1, { logger: false });
    const engine = remoteEngine(port2, { name: inner.name, capabilities: inner.capabilities });
    const db = await engine.open('/gone', {});
    await db.kv.put('', 'k', 'v');
    assert.deepStrictEqual(engine.stats(), { inflight: 0, oldestMs: 0, calls: 2, failures: 0, closed: false });
    const waiting = db.kv.get('', 'k');
    await server.close();
    await assert.rejects(waiting, { code: 'ALX_ERR_ENGINE_UNREACHABLE', reason: 'closed' });
    await assert.rejects(db.kv.get('', 'k'), { code: 'ALX_ERR_ENGINE_UNREACHABLE', reason: 'closed' });
    assert.deepStrictEqual(engine.stats(), { inflight: 0, oldestMs: 0, calls: 4, failures: 2, closed: true });
    await engine.close();

    const worker = new Worker(path.join(__dirname, 'utils', 'engine-worker.js'));
    const threaded = await connectEngine(worker);
    const tdb = await threaded.open('/gone', {});
    assert.strictEqual(await tdb.kv.get('', 'none'), null);
    await worker.terminate();
    await assert.rejects(tdb.kv.get('', 'none'), { code: 'ALX_ERR_ENGINE_UNREACHABLE', reason: 'closed' });
    await threaded.close();

    const slow = {
      ...inner,
      open: async (p, options) => {
        const opened = await inner.open(p, options);
        return { ...opened, kv: { ...opened.kv, get: () => new Promise(() => {}) } };
      },
    };
    const pair = new MessageChannel();
    const slowServer = serveEngine(slow, pair.port1, { logger: false });
    const timed = remoteEngine(pair.port2, { name: 'memory', capabilities: inner.capabilities, timeout: 30 });
    const sdb = await timed.open('/slow', {});
    await assert.rejects(sdb.kv.get('', 'k'), { code: 'ALX_ERR_ENGINE_UNREACHABLE', reason: 'timeout', ms: 30 });
    assert.strictEqual(timed.stats().failures, 1);
    await timed.close();
    await slowServer.close();
  });

  it('should fail the calls of a port that errs — a worker’s uncaught exception, a message that does not deserialize — never crash, and time a call out at 30 s by default', async () => {
    const { EventEmitter } = require('node:events');
    for (const event of ['error', 'messageerror']) {
      const port = new EventEmitter();
      port.postMessage = () => {};
      const engine = remoteEngine(port, { name: 'memory', capabilities: memoryEngine().capabilities });
      const opening = engine.open('/err', {});
      port.emit(event, new Error('the worker threw'));
      await assert.rejects(opening, { code: 'ALX_ERR_ENGINE_UNREACHABLE', reason: 'error' });
      await assert.rejects(engine.open('/err', {}), { code: 'ALX_ERR_ENGINE_UNREACHABLE', reason: 'error' });
      assert.strictEqual(port.listenerCount(event), 1, 'heard, so nothing is thrown');
    }
    const quiet = new EventEmitter();
    quiet.postMessage = () => {};
    const engine = remoteEngine(quiet, { name: 'memory', capabilities: memoryEngine().capabilities });
    const started = performance.now();
    const pending = engine.open('/slow', {});
    const timers = require('node:timers/promises');
    const raced = await Promise.race([
      pending.then(
        () => 'answered',
        () => 'failed',
      ),
      timers.setTimeout(50, 'waiting'),
    ]);
    assert.strictEqual(raced, 'waiting', 'a call waits for its answer, up to the default');
    assert.ok(performance.now() - started < 30_000);
    quiet.emit('close');
    await assert.rejects(pending, { reason: 'closed' });
  });

  it('should refuse on the served side what the contract does not name: a store, a method, a path, a key, a filter', async () => {
    const inner = memoryEngine();
    const { port1, port2 } = new MessageChannel();
    const server = serveEngine(inner, port1, { allow: ['/allowed'], logger: false });
    let asked = 100;
    const ask = (message) =>
      new Promise((resolve) => {
        const id = ++asked;
        const onMessage = (answer) => {
          if (answer?.id !== id) return;
          port2.off('message', onMessage);
          resolve(answer);
        };
        port2.on('message', onMessage);
        port2.postMessage({ ...message, id });
      });
    const refused = async (message, fragment) => {
      const answer = await ask(message);
      assert.strictEqual(answer.error?.name, 'ArgumentError', JSON.stringify(answer));
      assert.ok(answer.error.message.includes(fragment), `${answer.error.message} ⊅ ${fragment}`);
    };
    await refused({ open: '/other' }, 'not served over this port');
    await refused({ open: 'a\u0000b' }, 'control character');
    const { ok: h } = await ask({ open: '/allowed' });
    assert.strictEqual(typeof h, 'number');
    await refused({ h, store: 'fsi', method: 'write', args: [] }, 'no fsi.write');
    await refused({ h, store: 'lock', method: 'call', args: [] }, 'no lock.call');
    await refused({ h, store: 'kv', method: 'valueOf', args: [] }, 'no kv.valueOf');
    await refused({ h, store: 'kv', method: 'get', args: ['../x', 'k'] }, 'not a namespace');
    await refused({ h, store: 'kv', method: 'put', args: ['', 'a/b', 'v'] }, 'not a key');
    await refused({ h, store: 'kv', method: 'get', args: ['', 'k', 1, 2, 3] }, 'too many arguments');
    await refused({ h, store: 'records', method: 'get', args: [{ $exists: true }] }, 'not a record sid');
    await refused({ h, store: 'records', method: 'getMany', args: ['r'] }, 'is a list');
    await refused({ h, store: 'pieces', method: 'get', args: ['r', '../p'] }, 'not a piece');
    await refused({ h, store: 'copies', method: 'drop', args: [{ $ne: null }] }, 'not a tag');
    await refused({ h, store: 'write', args: [{ remove: { $exists: true } }] }, 'remove is a list');
    await refused({ h, store: 'write', args: [{ kv: { put: [['', '../k', 'v']] } }] }, 'not a key');
    await refused({ h, store: 'log', method: 'drop', args: ['oldest'] }, 'is an object');
    await refused({ remove: '/other' }, 'not served over this port');
    assert.strictEqual((await ask({ h, store: 'kv', method: 'put', args: ['', 'k', 'v'] })).error, undefined);
    assert.strictEqual((await ask({ h, close: true })).error, undefined);
    assert.strictEqual((await ask({ remove: '/allowed' })).error, undefined);
    await server.close();
    port2.close();

    const unguarded = new MessageChannel();
    const plain = serveEngine(memoryEngine(), unguarded.port1, { logger: false });
    const engine = remoteEngine(unguarded.port2, { name: 'memory', capabilities: inner.capabilities });
    await assert.rejects(engine.remove('/never-opened'), { name: 'ArgumentError', message: /was not opened/ });
    const db = await engine.open('/mine', {});
    await db.kv.put('', 'k', 'v');
    await db.close();
    await engine.remove('/mine');
    await engine.close();
    await plain.close();
  });

  it('should hand on what failed under a served engine’s failure, refuse a subscription id used twice and a port past its handles, and say its refusals', async () => {
    const { port1, port2 } = new MessageChannel();
    const warned = [];
    const logger = { debug() {}, info() {}, warn: (record) => warned.push(record), error() {} };
    // An engine whose kv fails with what failed under it.
    const inner = memoryEngine();
    const failing = {
      ...inner,
      open: async (at, options) => {
        const db = await inner.open(at, options);
        const under = Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' });
        const get = async () => {
          throw new Error('the medium failed a read', { cause: under });
        };
        return { ...db, kv: { ...db.kv, get } };
      },
    };
    const server = serveEngine(failing, port1, { logger });
    const engine = await connectEngine(port2);
    const db = await engine.open('/causes');
    await assert.rejects(db.kv.get('', 'k'), (error) => {
      assert.strictEqual(error.message, 'the medium failed a read');
      assert.deepStrictEqual([error.cause?.code, error.cause?.message], ['EIO', 'EIO: i/o error, read']);
      return true;
    });
    let asked = 300;
    const ask = (message) =>
      new Promise((resolve) => {
        const id = message.id ?? ++asked;
        const onMessage = (answer) => {
          if (answer?.id !== id) return;
          port2.off('message', onMessage);
          resolve(answer);
        };
        port2.on('message', onMessage);
        port2.postMessage({ ...message, id });
      });
    const { ok: h } = await ask({ open: '/subscribed' });
    assert.strictEqual((await ask({ h, subscribe: true, id: 'feed' })).ok, true);
    const again = await ask({ h, subscribe: true, id: 'feed' });
    assert.match(again.error?.message ?? '', /is live already/);
    // A refusal is said on the served side.
    assert.ok(
      warned.some((record) => record.event === 'engines.serve.refused'),
      JSON.stringify(warned),
    );
    // So many databases a port holds open at most.
    let refusedOpen = null;
    for (let i = 0; i < 1100 && refusedOpen === null; i++) {
      const answer = await ask({ open: `/many-${i}` });
      if (answer.error !== undefined) refusedOpen = answer.error;
    }
    assert.match(refusedOpen?.message ?? '', /1024 databases at most/);
    await server.close();
    port2.close();
  });

  it('should refuse at the door a group’s write set and a seq no safe integer: what passed reached the engine unchecked, or looped', async () => {
    const { port1, port2 } = new MessageChannel();
    const server = serveEngine(memoryEngine(), port1, { logger: false });
    let asked = 200;
    const ask = (message) =>
      new Promise((resolve) => {
        const id = ++asked;
        const onMessage = (answer) => {
          if (answer?.id !== id) return;
          port2.off('message', onMessage);
          resolve(answer);
        };
        port2.on('message', onMessage);
        port2.postMessage({ ...message, id });
      });
    const refused = async (message, fragment) => {
      const answer = await ask(message);
      assert.strictEqual(answer.error?.name, 'ArgumentError', JSON.stringify(answer));
      assert.ok(answer.error.message.includes(fragment), `${answer.error.message} ⊅ ${fragment}`);
    };
    const { ok: h } = await ask({ open: '/log' });
    const group = { first: 1, last: 1, with: { records: [{ sid: { $gt: '' }, stored: {} }] } };
    await refused({ h, store: 'log', method: 'append', args: [[], null, group] }, 'does not cross the port');
    await refused({ h, store: 'log', method: 'append', args: [[], null, { first: 1, onFail: 'x' }] }, 'takes no');
    await refused({ h, store: 'log', method: 'append', args: [[], null, { first: 0 }] }, 'first is a positive');
    // A scrub to 2^53 walked every integer up to it on the served thread, for good.
    await refused({ h, store: 'log', method: 'scrub', args: [[2 ** 53], {}, []] }, 'a seq is a positive safe integer');
    await refused({ h, store: 'log', method: 'scrub', args: [[1.5], {}, []] }, 'a seq is a positive safe integer');
    await server.close();
    port2.close();
  });

  it('should refuse on the served side a reservation the contract does not shape, and keep no uniques store where the engine keeps none', async () => {
    const { port1, port2 } = new MessageChannel();
    const server = serveEngine(memoryEngine(), port1, { logger: false });
    let asked = 100;
    const ask = (message) =>
      new Promise((resolve) => {
        const id = ++asked;
        const onMessage = (answer) => {
          if (answer?.id !== id) return;
          port2.off('message', onMessage);
          resolve(answer);
        };
        port2.on('message', onMessage);
        port2.postMessage({ ...message, id });
      });
    const refused = async (message, fragment) => {
      const answer = await ask(message);
      assert.strictEqual(answer.error?.name, 'ArgumentError', JSON.stringify(answer));
      assert.ok(answer.error.message.includes(fragment), `${answer.error.message} ⊅ ${fragment}`);
    };
    const { ok: h } = await ask({ open: '/u' });
    await refused({ h, store: 'uniques', method: 'get', args: ['', 'email', '"a"'] }, 'an entity');
    await refused({ h, store: 'uniques', method: 'get', args: ['Task', { $ne: null }, '"a"'] }, 'a unique key');
    await refused({ h, store: 'uniques', method: 'get', args: ['Task', 'email', { $exists: true }] }, 'is a text');
    await refused({ h, store: 'uniques', method: 'list', args: ['Task', 'email', { after: 7 }] }, 'after is a text');
    await refused({ h, store: 'uniques', method: 'list', args: ['Task', 'email', { limit: 0 }] }, 'limit');
    await refused({ h, store: 'uniques', method: 'put', args: ['Task', 'email', '"a"', 'r'] }, 'no uniques.put');
    await refused(
      { h, store: 'write', args: [{ uniques: { put: [['Task', 'email', '"a"', { $gt: '' }]] } }] },
      'a row is [entity, key, value, sid]',
    );
    await refused({ h, store: 'write', args: [{ uniques: { drop: [['Task']] } }] }, 'a row is [entity, key]');
    await refused(
      { h, store: 'write', args: [{ uniques: { remove: [['Task', 'email', 1]] } }] },
      'a row is [entity, key, value]',
    );
    await refused({ h, store: 'write', args: [{ uniques: { put: {} } }] }, 'uniques.put is a list');
    assert.strictEqual(
      (await ask({ h, store: 'write', args: [{ uniques: { put: [['T', 'k', '1', 'r']] } }] })).error,
      undefined,
    );
    assert.deepStrictEqual((await ask({ h, store: 'uniques', method: 'list', args: ['T', 'k'] })).ok, [['1', 'r']]);
    await server.close();
    port2.close();
    // An engine that keeps none (the at-rest wrapper): no store on this side.
    const atRestLike = served(atRest(memoryEngine(), { key: new Uint8Array(32).fill(3) }));
    const db = await atRestLike.engine.open('/sealed');
    assert.strictEqual(atRestLike.engine.capabilities.uniques, false);
    assert.strictEqual(db.uniques, undefined);
    await db.close();
    await atRestLike.engine.close();
    await atRestLike.server.close();
  });

  it('should answer concurrent false over a port and under atRest(), whatever the engine served says', async () => {
    const inner = mongoEngine({ client: createFakeMongo(), transactions: true });
    assert.strictEqual(inner.capabilities.concurrent, true);
    // A slot and a log group's write set do not cross the port: one writer's engine on this side.
    const pair = served(inner);
    assert.strictEqual(pair.engine.capabilities.concurrent, false);
    const db = await pair.engine.open('/one-writer');
    assert.deepStrictEqual(db.capabilities, pair.engine.capabilities);
    await db.close();
    await pair.engine.close();
    await pair.server.close();
    // At rest a record opened from its text has no rev, a claim is a reservation, and `with` would land unsealed.
    const sealed = atRest(inner, { key: new Uint8Array(32).fill(5) });
    assert.strictEqual(sealed.capabilities.concurrent, false);
  });

  it('should carry a lease’s life across the port: gen, expiresAt and its events', async () => {
    const inner = mongoEngine({ client: createFakeMongo(), changes: false });
    const { server, engine } = served(inner);
    const db = await engine.open('/leased', {});
    const lease = await db.lock({ mode: 'fail', staleAfter: 90, poll: 10 });
    try {
      assert.strictEqual(typeof lease.gen, 'number');
      assert.strictEqual(typeof lease.expiresAt, 'number', 'the served side’s estimate');
      const heard = [];
      const stop = lease.subscribe((event) => heard.push(event.state));
      await settle(120);
      assert.ok(heard.includes('renewed'), `renewals heard over the port: ${heard.join(',')}`);
      stop();
    } finally {
      await lease.release();
      await db.close();
      await engine.close();
      await server.close();
    }
  });

  it('should take of a lease’s options over the port only what a lease may be asked: numbers a timer takes, never a wait', async () => {
    const client = createFakeMongo();
    const inner = mongoEngine({ client, name: 'door' });
    const direct = await inner.open('/shop');
    const { port1, port2 } = new MessageChannel();
    const server = serveEngine(inner, port1, { logger: false });
    const answers = new Map();
    port2.on('message', (message) => answers.get(message.id)?.(message));
    let next = 1;
    const ask = (message) =>
      new Promise((resolve) => {
        const id = next++;
        answers.set(id, resolve);
        port2.postMessage({ id, ...message });
      });
    const h = (await ask({ open: '/shop' })).ok;
    // What reaches the engine's collections from here on.
    const reached = [];
    for (const name of ['locks', 'mutexes', 'waits']) {
      const collection = client.db('door').collection(name);
      for (const method of ['findOneAndUpdate', 'updateOne', 'countDocuments', 'insertOne']) {
        const call = collection[method].bind(collection);
        collection[method] = (...args) => {
          reached.push(`${name}.${method}`);
          return call(...args);
        };
      }
    }
    // An object as `staleAfter` was an expression of the caller's in the lease's pipeline, run by the server.
    const script = { $function: { body: 'function(){ return 86400000 }', args: [], lang: 'js' } };
    for (const odd of [script, '1000', Infinity, 0, 0.5, 2 ** 31, null]) {
      for (const option of ['staleAfter', 'poll']) {
        const options = { mode: 'fail', [option]: odd };
        const mutex = await ask({ h, mutex: { name: 'job', options } });
        const lock = await ask({ h, lock: options });
        for (const answer of [mutex, lock]) {
          assert.strictEqual(answer.error?.name, 'ArgumentError', `${option}: ${JSON.stringify(odd)}`);
          assert.match(answer.error.message, new RegExp(`${option} is a number of ms`));
        }
      }
    }
    assert.strictEqual(
      (await ask({ h, mutex: { name: 'job', options: { queue: 'no' } } })).error?.name,
      'ArgumentError',
    );
    assert.strictEqual((await ask({ h, lock: [] })).error?.name, 'ArgumentError');
    assert.deepStrictEqual(reached, [], 'refused at the door: nothing reached the engine');
    // A wait is never the served side's: a name held answers at once, whatever the message asks.
    const mine = await direct.mutex('@slot.0', { mode: 'fail', staleAfter: 300 });
    const started = Date.now();
    const waiting = await ask({ h, mutex: { name: '@slot.0', options: { mode: 'wait', timeout: 5000, poll: 1 } } });
    assert.strictEqual(waiting.error?.code, 'ALX_ERR_LOCKED');
    assert.ok(Date.now() - started < 1000, 'answered at once');
    const leased = await direct.lock({ staleAfter: 60_000 });
    assert.strictEqual((await ask({ h, lock: { mode: 'wait', timeout: 5000 } })).error?.code, 'ALX_ERR_LOCKED');
    await leased.release();
    // So the port's close leaves nothing waiting over there to take the name later.
    await server.close();
    port2.close();
    await mine.release();
    await settle(60);
    const again = await direct.mutex('@slot.0', { mode: 'fail', staleAfter: 300 });
    await again.release();
    await direct.close();
  });

  it('should let go at once of a lease the engine granted after its port had stopped', async () => {
    const inner = mongoEngine({ client: createFakeMongo(), name: 'late' });
    // An engine whose named lock answers late: the port closes while it is asked.
    const asked = Promise.withResolvers();
    const answer = Promise.withResolvers();
    const released = [];
    const slow = {
      ...inner,
      open: async (...args) => {
        const db = await inner.open(...args);
        const mutex = async (name, options) => {
          asked.resolve();
          await answer.promise;
          const held = await db.mutex(name, options);
          const release = () => {
            released.push(name);
            return held.release();
          };
          return { ...held, release };
        };
        return { ...db, mutex };
      },
    };
    const { port1, port2 } = new MessageChannel();
    const server = serveEngine(slow, port1, { logger: false });
    const answers = [];
    port2.on('message', (message) => answers.push(message));
    port2.postMessage({ id: 1, open: '/shop' });
    await settle();
    port2.postMessage({ id: 2, h: answers[0].ok, mutex: { name: '@slot.0', options: { staleAfter: 60_000 } } });
    await asked.promise;
    const closing = server.close();
    answer.resolve();
    await closing;
    await settle();
    assert.deepStrictEqual(released, ['@slot.0'], 'nobody is left to release it: the served side does');
    // Free for the next instance at once, not after its lease.
    const direct = await inner.open('/shop');
    const taken = await direct.mutex('@slot.0', { mode: 'fail', staleAfter: 60_000 });
    await taken.release();
    await direct.close();
    port2.close();
  });

  it('should wait for the engine’s lease on this side of the port: a try a call, cut by its signal, given up at its timeout', async () => {
    const inner = mongoEngine({ client: createFakeMongo(), name: 'wait', changes: false });
    const { server, engine } = served(inner);
    const db = await engine.open('/leased', {});
    const direct = await inner.open('/leased');
    const holder = await direct.lock({ staleAfter: 60_000 });
    await assert.rejects(() => db.lock({ mode: 'fail', staleAfter: 60_000 }), { code: 'ALX_ERR_LOCKED' });
    await assert.rejects(() => db.lock({ mode: 'wait', poll: 10, timeout: 60, staleAfter: 60_000 }), {
      code: 'ALX_ERR_LOCKED',
      path: '/leased',
      message: /still leased after 60 ms/,
    });
    const stop = new AbortController();
    const cut = db.lock({ mode: 'wait', poll: 10, timeout: 20_000, signal: stop.signal });
    setTimeout(() => stop.abort(new Error('shutting down')), 30);
    await assert.rejects(cut, /shutting down/);
    const waiting = db.lock({ mode: 'wait', poll: 10, timeout: 20_000, staleAfter: 60_000 });
    await settle(40);
    await holder.release();
    const lease = await waiting;
    assert.strictEqual(typeof lease.gen, 'number');
    await lease.release();
    await direct.close();
    await db.close();
    await engine.close();
    await server.close();
  });

  it('should carry an answer that does not clone across as an error', async () => {
    const inner = memoryEngine();
    const odd = {
      ...inner,
      open: async (p, options) => {
        const opened = await inner.open(p, options);
        return { ...opened, kv: { ...opened.kv, get: async () => () => 'a function' } };
      },
    };
    const { server, engine } = served(odd);
    const db = await engine.open('/odd', {});
    await assert.rejects(db.kv.get('', 'k'), /clone/i);
    await engine.close();
    await server.close();
  });

  it('should serve the engine in memory from a worker thread, the database living in the main thread', async () => {
    const worker = new Worker(path.join(__dirname, 'utils', 'engine-worker.js'));
    const engine = await connectEngine(worker);
    assert.strictEqual(engine.name, 'memory');
    const db = await createDatabase({ path: 'threaded', engine, logger: false, defer: 0, lock: false });
    const id = await db.insert({ title: 'In a worker' });
    await db.transact(async (tx) => {
      for (let i = 0; i < 20; i++) await tx.insert({ n: i });
    });
    assert.strictEqual((await db.list()).length, 21);
    await db.close();
    const again = await createDatabase({ path: 'threaded', engine, logger: false, defer: 0, lock: false });
    assert.strictEqual((await again.get(id)).title, 'In a worker');
    await again.close();
    await engine.close();
    await worker.terminate();
  });
});
