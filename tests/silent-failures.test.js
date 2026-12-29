'use strict';

// What fails where no promise of the application's rejects is said to the logger, each by a line of its own: a facade's
// instance that would not close, a leader that could not step down, a refusal another hub reports, a row that says whose
// a node is and does not read, a hub's cursor that does not, an evidence copy a purge could not look for, telemetry that
// was asked for and records nothing, an engine left open behind an open that failed.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const core = require('../src/index.js');
const { createDatabase, memoryEngine, filesEngine } = require('../src/all/all.js');
const { memory } = require('../src/memory/memory.js');
const { blobsEngine, memoryBlobs } = require('../src/blobs/blobs.js');
const { openShared } = require('../src/shared/shared.js');
const { telemetry, createTelemetry } = require('../src/telemetry/telemetry.js');
const { DISABLED } = require('../src/telemetry/writer.js');
const { HOST } = require('../src/sync/halves.js');
const { DB } = require('../src/symbols.js');
const { MemoryLink } = require('./utils/memory-link.js');
const { createMemorySharedLog } = require('./utils/shared-log.js');
const { createFakeLocks } = require('./utils/fake-locks.js');
const { waitUntil } = require('./utils/mesh.js');
const { openLog } = require('./utils/log.js');

const AWAY = Object.assign(new Error('the medium is away'), { code: 'EIO' });

// A logger that keeps its lines: `of(event)` answers them with the level, without the database's name.
const listening = () => {
  const lines = [];
  const keep = (level) => (line) => void lines.push({ level, ...line });
  const of = (event) => {
    const found = [];
    for (const { db, ...line } of lines) {
      assert.ok(db === undefined || db === null || typeof db === 'string');
      if (line.event === event) found.push(line);
    }
    return found;
  };
  return { of, logger: { debug: keep('debug'), info: keep('info'), warn: keep('warn'), error: keep('error') } };
};
const openAt = async (t, options = {}) => {
  const db = await createDatabase({ engine: memoryEngine(), path: 'app', logger: false, defer: 0, ...options });
  t.after(() => db.close().catch(() => {}));
  return db;
};
// An engine whose databases fail to close, each in turn as `fails(path, options)` says at its open.
const stuck = (inner, fails) => ({
  ...inner,
  open: async (path, options) => {
    const db = await inner.open(path, options);
    if (!fails(path, options)) return db;
    return {
      ...db,
      close: async () => {
        await db.close();
        throw AWAY;
      },
    };
  },
});

describe('What fails where nobody’s promise rejects', () => {
  it('should say of a shared facade the instance that would not close behind a promotion, and the leader that could not step down', async (t) => {
    const heard = listening();
    const locks = createFakeLocks();
    let isStuck = false;
    let isRefused = false;
    const engine = stuck(memoryEngine(), () => isStuck);
    const make = (options) => (isRefused ? Promise.reject(AWAY) : createDatabase(options));
    const base = { createDatabase: make, engine, path: 'tabs', defer: 0, grace: 20, failover: 3000 };
    const first = await openShared({ ...base, logger: false, channel: () => ({}), election: { locks } });
    isStuck = true;
    const second = await openShared({
      ...base,
      logger: heard.logger,
      channel: () => ({ call: async () => ({}), close() {} }),
      election: { locks },
    });
    t.after(() => second.close().catch(() => {}));
    isStuck = false;
    // Promoted: the follower it was does not close.
    await first.close();
    await waitUntil(() => heard.of('tabs.close.failed').length === 1);
    const line = { level: 'warn', event: 'tabs.close.failed', path: 'tabs', err: AWAY };
    assert.deepStrictEqual(heard.of('tabs.close.failed'), [{ ...line, what: 'the follower' }]);
    // The lock stolen from it, and no follower opens in the leader's place.
    const errors = [];
    second.on('error', (error) => errors.push(error));
    isRefused = true;
    const { held } = await locks.query();
    const [{ name }] = held.filter((lock) => lock.name.startsWith('syncom:leader:'));
    const stolen = Promise.withResolvers();
    void locks.request(name, { mode: 'exclusive', steal: true }, () => stolen.promise);
    await waitUntil(() => heard.of('tabs.demote.failed').length === 1);
    assert.deepStrictEqual(heard.of('tabs.demote.failed'), [
      { level: 'error', event: 'tabs.demote.failed', path: 'tabs', err: AWAY },
    ]);
    assert.deepStrictEqual(errors, [AWAY]);
    isRefused = false;
    stolen.resolve();
  });

  it('should say a write of this node’s that another hub reports refused, as a host’s own refusal is', async (t) => {
    const heard = listening();
    const db = await openAt(t, { logger: heard.logger });
    await db.set('a', { n: 1 });
    const refusal = { stream: db.nodeId, origin: db.nodeId, seq: 1, sid: 'a', scope: '*', reason: 'rule' };
    await db.sync.adoptRefused({ node: 'hub-2', refused: [refusal], records: [] });
    const [{ err, ...line }] = heard.of('sync.error');
    assert.deepStrictEqual(line, { level: 'warn', event: 'sync.error', url: null, node: 'hub-2' });
    assert.deepStrictEqual([err.code, err.sid], ['ALX_ERR_WRITE_REFUSED', 'a']);
    // Another node's is no news of this one.
    await db.sync.adoptRefused({ node: 'hub-2', refused: [{ ...refusal, stream: 'x', origin: 'x' }], records: [] });
    assert.strictEqual(heard.of('sync.error').length, 1);
  });

  it('should say why nobody may greet as a node whose row is torn', async (t) => {
    const heard = listening();
    const host = await openAt(t, { logger: heard.logger });
    const unit = host.sync.unit({ access: 'public', scopes: '*' });
    const greet = () =>
      new MemoryLink(unit, { principal: { id: 'ann' } }).call('syncom/hello', { node: 'phone', version: 1 });
    await greet();
    const [key] = await host[DB].kv.list('nodes');
    await host[DB].kv.put('nodes', key, '{"v":1,"no');
    assert.deepStrictEqual(heard.of('sync.node.unread'), []);
    await assert.rejects(greet);
    assert.deepStrictEqual(heard.of('sync.node.unread'), [
      { level: 'warn', event: 'sync.node.unread', node: 'phone', err: null },
    ]);
  });

  it('should say that the cursor of a slot nobody holds does not read, and relay all its log retains', async (t) => {
    const heard = listening();
    const hub = await openAt(t, { logger: heard.logger, sync: { sharedLog: createMemorySharedLog() } });
    const gone = await openAt(t);
    await gone.set('a', { n: 1 });
    const { kv } = gone[DB];
    await kv.put('shared', 'cursor.json', '{torn');
    const relayed = await hub.sync[HOST].hub.relayOf({ node: gone.nodeId, log: gone.log, kv });
    assert.strictEqual(relayed, 1);
    const [{ err, ...line }] = heard.of('shared.cursor.unreadable');
    const where = { topic: 'syncom', node: gone.nodeId };
    assert.deepStrictEqual(line, { level: 'warn', event: 'shared.cursor.unreadable', ...where });
    assert.ok(err instanceof SyntaxError);
  });

  it('should say that a purge could not look through the evidence copies, where what was purged may lie still', async () => {
    const heard = listening();
    const fsi = memory();
    let failure = null;
    const list = (dir) => (failure !== null && dir.endsWith('/corrupt') ? Promise.reject(failure) : fsi.list(dir));
    const log = await openLog('app', { fsi: { ...fsi, list }, rollAfter: 100, logger: heard.logger });
    const op = (seq, sid) => ({ origin: 'a', scope: '*', seq, ts: seq, type: 'write', sid, data: { n: seq } });
    await log.append([op(1, 'x'), op(2, 'y'), op(3, 'z')]);
    failure = AWAY;
    assert.strictEqual(await log.scrub(['x', 'y']), 2, 'the purge stands');
    assert.deepStrictEqual(heard.of('log.corrupt.unscrubbed'), [
      { level: 'warn', event: 'log.corrupt.unscrubbed', count: 2, err: AWAY },
    ]);
    // A backend that calls an absent directory an error has no copy to look for.
    failure = Object.assign(new Error('no such directory'), { code: 'ENOENT' });
    assert.strictEqual(await log.scrub(['z']), 1);
    assert.strictEqual(heard.of('log.corrupt.unscrubbed').length, 1);
    await log.close();
  });

  it('should say that telemetry was given and records nothing, what of it, and open all the same', async (t) => {
    const instrument = { add() {}, record() {} };
    const meter = { createCounter: () => instrument, createHistogram: () => instrument };
    const tracer = { startSpan: () => ({ end() {} }) };
    const broken = {
      createCounter: () => {
        throw AWAY;
      },
      createHistogram: () => instrument,
    };
    const throwing = {
      trace: {
        getTracer: () => {
          throw AWAY;
        },
      },
    };
    const cases = [
      [{ api: throwing }, [['api', AWAY]]],
      [{ api: {} }, [['api', null]]],
      [{ tracer, meter: broken }, [['meter', AWAY]]],
      [{ tracer, meter: {} }, [['meter', null]]],
      [{ tracer: {}, meter }, [['tracer', null]]],
      [{ tracer, meter }, []],
      [{ meter }, []],
      [DISABLED, []],
      [undefined, []],
    ];
    for (const [given, expected] of cases) {
      const heard = listening();
      const options = { path: 'app', engine: memoryEngine(), logger: heard.logger, plugins: [telemetry] };
      const db = await core.createDatabase({ ...options, telemetry: given });
      await db.close();
      assert.deepStrictEqual(
        heard.of('telemetry.unusable').map(({ level, what, err }) => [level, what, err]),
        expected.map(([what, err]) => ['warn', what, err]),
      );
    }
    // Built by hand, by the one rule of a logger.
    const told = [];
    t.mock.method(console, 'warn', (line) => void told.push([line.event, line.what]));
    createTelemetry({ api: {} });
    createTelemetry({ api: {} }, { logger: false });
    createTelemetry(null);
    assert.deepStrictEqual(told, [['telemetry.unusable', 'api']]);
  });

  it('should say an engine left open behind an open that failed', async () => {
    const line = { level: 'warn', event: 'open.close.failed', err: AWAY };
    // Its blobs store refuses to open, and its engine to close.
    const refusing = { ...memoryBlobs(), name: 'refusing', open: () => Promise.reject(new Error('no such bucket')) };
    const heard = listening();
    const wrapped = blobsEngine(
      stuck(memoryEngine(), () => true),
      refusing,
    );
    await assert.rejects(createDatabase({ path: 'app', engine: wrapped, logger: heard.logger }), /no such bucket/);
    assert.deepStrictEqual(heard.of('open.close.failed'), [line]);
    // Nobody to tell: an engine opened with no logger.
    await assert.rejects(wrapped.open('app', {}), /no such bucket/);
    // A follower over an engine several instances may write and none may follow alone.
    const inner = filesEngine(memory());
    const concurrent = { ...inner, capabilities: { ...inner.capabilities, shared: false, concurrent: true } };
    const second = listening();
    const following = createDatabase({
      path: 'app',
      engine: stuck(concurrent, () => true),
      logger: second.logger,
      readOnly: true,
    });
    await assert.rejects(following, /is not shared/);
    assert.deepStrictEqual(second.of('open.close.failed'), [line]);
  });
});
