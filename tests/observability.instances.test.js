'use strict';

// What an operator can read of the instances over one medium: who holds a lock that refuses an open, whose stale
// lock was taken over, a lease that fenced itself and went on, the slot an instance holds, how long a named lock
// was waited for and held, where the maintenance runs, how far behind the others an instance is, and what a
// backfill of a unique key found. The signals of a write's conflicts are in tests/suites/many-writers.js.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
require('./utils/quiet-sqlite.js');
const { createDatabase, memoryEngine } = require('../src/all/all.js');
const { memory } = require('../src/memory/memory.js');
const { sqliteEngine } = require('../src/sqlite/sqlite.js');
const { createTelemetry } = require('../src/telemetry/telemetry.js');
const { LOCK_FILE } = require('../src/lock.js');
const { processInfo } = require('../src/runtime.js');
const { waitUntil } = require('./utils/mesh.js');

// A logger that keeps its records by event.
const logging = () => {
  const records = [];
  const keep = (level) => (record) => void records.push({ level, ...record });
  const logger = { debug: keep('debug'), info: keep('info'), warn: keep('warn'), error: keep('error') };
  return { logger, of: (event) => records.filter((record) => record.event === event) };
};
// A telemetry writer of the application's own that keeps what it is told.
const recording = () => {
  const told = { locks: [], maintenance: [], follow: 0, lockWait: [], conflicts: [] };
  const telemetry = {
    enabled: true,
    withSpan: (name, attributes, fn) => fn(null),
    recordLock: (...args) => told.locks.push(args),
    recordMaintenance: (isLeader) => told.maintenance.push(isLeader),
    recordFollow: (count) => void (told.follow += count),
    recordLockWait: (ms) => told.lockWait.push(ms),
    recordConflict: (kind) => told.conflicts.push(kind),
  };
  return { telemetry, told };
};
// A tracer that keeps its spans: the name, the attributes a span began and ended with, whether it failed and ended.
const tracing = () => {
  const spans = [];
  const tracer = {
    startSpan: (name, options) => {
      const span = { name, attributes: { ...options?.attributes }, isFailed: false, isEnded: false };
      spans.push(span);
      return {
        setAttribute: (key, value) => void (span.attributes[key] = value),
        setStatus: () => void (span.isFailed = true),
        recordException() {},
        end: () => void (span.isEnded = true),
      };
    },
  };
  return { tracer, named: (name) => spans.filter((span) => span.name === name) };
};

describe('what the instances say of themselves', () => {
  it('should name who holds the lock that refuses an open, and whose stale lock an open took over', async () => {
    const fsi = memory();
    const holder = await createDatabase({ path: 'held', fsi, logger: false });
    // Another opener over the same directory (a view of the backend of its own: this process's registry aside).
    await assert.rejects(createDatabase({ path: 'held', fsi: { ...fsi }, logger: false }), (error) => {
      assert.strictEqual(error.code, 'ALX_ERR_LOCKED');
      assert.deepStrictEqual(Object.keys(error.holder).sort(), ['host', 'pid', 'since', 'ttl']);
      assert.deepStrictEqual(
        [error.holder.pid, error.holder.host, error.holder.ttl],
        [process.pid, os.hostname(), 30_000],
      );
      assert.ok(Date.now() - error.holder.since < 5000);
      return true;
    });
    await holder.close();
    // A lock a process that is gone left: taken over, and said whose it was.
    const gone = {
      id: 'gone',
      pid: 2 ** 31 - 1,
      host: os.hostname(),
      space: processInfo().space,
      since: 1_700_000_000_000,
      ttl: 30_000,
    };
    await fsi.write('held', LOCK_FILE, JSON.stringify(gone));
    const { logger, of } = logging();
    const next = await createDatabase({ path: 'held', fsi, logger });
    assert.deepStrictEqual(
      of('storage.lock.takeover').map((record) => record.holder),
      [{ pid: gone.pid, host: gone.host, since: gone.since, ttl: gone.ttl }],
    );
    await next.close();
    // A lock that was free says nothing.
    const quiet = logging();
    const free = await createDatabase({ path: 'held', fsi, logger: quiet.logger });
    assert.deepStrictEqual(quiet.of('storage.lock.takeover'), []);
    await free.close();
  });

  it('should say a lease that fenced itself and went on, in the log and never as a state of the lease event', async () => {
    const { logger, of } = logging();
    const db = await createDatabase({ path: 'fenced', fsi: memory(), logger, defer: 0, lock: { staleAfter: 300 } });
    const states = [];
    db.on('lease', (event) => states.push(event.state));
    await db.insert({ n: 1 });
    const real = Date.now;
    Date.now = () => real() + 31_000;
    try {
      await db.insert({ n: 2 });
    } finally {
      Date.now = real;
    }
    assert.strictEqual(of('storage.lease.fenced').length, 1);
    assert.strictEqual(of('storage.lease.fenced')[0].level, 'info');
    assert.ok(!states.includes('fenced'), states.join(','));
    await db.close();
  });

  it('should say the slot an instance holds, its wait, where the maintenance runs and how far behind the others it is', async () => {
    const engine = sqliteEngine({ file: ':memory:', poll: 10 });
    const first = { ...logging(), ...recording() };
    const second = { ...logging(), ...recording() };
    const open = (one) =>
      createDatabase({ engine, path: 'app', writers: 'many', logger: one.logger, telemetry: one.telemetry });
    const a = await open(first);
    const b = await open(second);
    const [held] = first.of('storage.slot.held');
    assert.deepStrictEqual([held.level, held.slot, held.path], ['info', a.stats().writers.slot, 'app']);
    assert.ok(Number.isInteger(held.waitMs) && held.waitMs >= 0 && Number.isSafeInteger(held.token));
    assert.notStrictEqual(second.of('storage.slot.held')[0].slot, held.slot);
    // The slot is on every record of the instance's log from there on, and the wait is the open's lock wait.
    assert.ok(first.of('maintenance.leader').every((record) => record.slot === held.slot));
    assert.strictEqual(first.told.lockWait.length, 1);
    // The maintenance: one leads, and both say every change of the lock.
    a.maintenance.live(() => null);
    b.maintenance.live(() => null);
    await waitUntil(() => a.maintenance.isLeader() !== b.maintenance.isLeader());
    const [leader, leading, other] = a.maintenance.isLeader() ? [a, first, second] : [b, second, first];
    assert.deepStrictEqual([leading.told.maintenance, other.told.maintenance], [[true], []]);
    // What the others wrote, heard and read again: counted, and nothing waits once it is read.
    const writer = leader === a ? b : a;
    const reader = leader;
    const before = leading.told.follow;
    for (let i = 0; i < 5; i++) await writer.set(`r${i}`, { n: i });
    await waitUntil(async () => (await reader.get('r4'))?.n === 4);
    await waitUntil(() => leading.told.follow - before >= 5 && reader.stats().follow.waiting === 0);
    assert.ok(reader.stats().follow.heard >= 5);
    assert.strictEqual(typeof reader.stats().follow.lost, 'number');
    await leader.close();
    await waitUntil(() => other.told.maintenance.length === 1, { timeout: 5000 });
    assert.deepStrictEqual(other.told.maintenance, [true]);
    await (leader === a ? b : a).close();
    // One writer follows nobody.
    const lone = await createDatabase({ engine: memoryEngine(), path: 'lone', logger: false });
    assert.strictEqual(lone.stats().follow, null);
    await lone.close();
  });

  it('should time a named lock: how long its request waited and how long it was held, by how each ended', async () => {
    const engine = memoryEngine();
    const { telemetry, told } = recording();
    const db = await createDatabase({ engine, path: 'timed', logger: false, telemetry, lock: { poll: 10 } });
    const other = await createDatabase({ engine, path: 'timed', logger: false, readOnly: true });
    await db.locks.request('job', () => new Promise((resolve) => setTimeout(resolve, 30)));
    assert.deepStrictEqual(
      told.locks.map((call) => [call[0], call[2]]),
      [
        ['wait', 'granted'],
        ['held', 'released'],
      ],
    );
    assert.ok(told.locks[1][1] >= 25, `held ${told.locks[1][1]} ms`);
    // Held by another instance: `ifAvailable` is told unavailable, a wait past its timeout a timeout.
    told.locks.length = 0;
    const gate = Promise.withResolvers();
    const holding = other.locks.request('job', () => gate.promise);
    await waitUntil(() => other.locks.query().held.length === 1);
    assert.strictEqual(await db.locks.request('job', { ifAvailable: true }, (lock) => lock), null);
    await assert.rejects(
      db.locks.request('job', { timeout: 40 }, () => 1),
      { code: 'ALX_ERR_LOCKED' },
    );
    assert.deepStrictEqual(
      told.locks.map((call) => [call[0], call[2]]),
      [
        ['wait', 'unavailable'],
        ['wait', 'timeout'],
      ],
    );
    assert.ok(told.locks[1][1] >= 35);
    gate.resolve();
    await holding;
    await other.close();
    await db.close();
  });

  it('should say what the backfill of a unique key found — in the log and the count, where no listener can be yet', async () => {
    const engine = memoryEngine();
    const plain = await createDatabase({ engine, path: 'dup', logger: false, schema: { entities: { User: {} } } });
    await plain.set('u1', { $type: 'User', email: 'ann@x' });
    await plain.set('u2', { $type: 'User', email: 'ann@x' });
    await plain.set('u3', { $type: 'User', email: 'bob@x' });
    await plain.close();
    const { logger, of } = logging();
    const { telemetry, told } = recording();
    const schema = { entities: { User: { unique: ['email'] } } };
    const db = await createDatabase({ engine, path: 'dup', logger, telemetry, schema, unique: 'storage' });
    const [backfill] = of('uniques.backfill');
    assert.deepStrictEqual(
      [backfill.level, backfill.entity, backfill.values, backfill.duplicates],
      ['info', 'User', 2, 1],
    );
    const [duplicate] = of('uniques.duplicate');
    assert.deepStrictEqual([duplicate.level, duplicate.sid, duplicate.other], ['warn', 'u2', 'u1']);
    assert.ok(!JSON.stringify(duplicate).includes('ann@x'), 'never the value');
    assert.deepStrictEqual(told.conflicts, ['unique']);
    await db.close();
    // The marker of the keys reserved, unreadable: a code, the key named — it was a bare SyntaxError.
    const raw = await engine.open('dup');
    await raw.kv.put('uniques', 'keys.json', 'not json {');
    await raw.close();
    await assert.rejects(createDatabase({ engine, path: 'dup', logger: false, schema, unique: 'storage' }), {
      code: 'ALX_ERR_CORRUPT',
      key: 'uniques/keys.json',
    });
  });

  it('should say a duplicate it closed and a name that does not read', async () => {
    const engine = memoryEngine();
    const first = await createDatabase({ engine, path: 'twice', logger: false });
    const { logger, of } = logging();
    const second = await createDatabase({ engine, path: 'twice', logger, closeDuplicates: true });
    assert.strictEqual(first.stats().closed, true);
    assert.deepStrictEqual(
      of('open.duplicate.closed').map((record) => [record.level, record.path]),
      [['info', 'twice']],
    );
    await second.close();
    const raw = await engine.open('twice');
    await raw.kv.put('', 'name.json', '{ torn');
    await raw.close();
    const again = logging();
    const db = await createDatabase({ engine, path: 'twice', logger: again.logger });
    assert.deepStrictEqual(
      again.of('name.unreadable').map((record) => record.level),
      ['warn'],
    );
    assert.strictEqual(db.name, 'twice', 'read as no name: the path stands for it, and is written again');
    await db.close();
  });

  it('should leave the database’s name off every span and metric under includeIdentity: false', async () => {
    const seen = [];
    const instrument = () => ({
      add: (value, attributes) => seen.push(attributes),
      record: (value, attributes) => seen.push(attributes),
    });
    const meter = { createCounter: instrument, createHistogram: instrument };
    const spans = [];
    const tracer = {
      startSpan: (name, options) => {
        spans.push(options?.attributes ?? {});
        return { setAttribute() {}, setAttributes() {}, setStatus() {}, recordException() {}, end() {} };
      },
    };
    for (const includeIdentity of [true, false]) {
      seen.length = 0;
      spans.length = 0;
      const writer = createTelemetry({ tracer, meter, includeIdentity }, { name: 'tenant-7' });
      writer.recordLockWait(3);
      writer.recordWriteConflict('exhausted', 'write', 3, 'retries');
      await writer.withSpan('syncom.commit', { 'syncom.op.type': 'set' }, async () => null);
      const named = seen.concat(spans).filter((attributes) => attributes?.['syncom.db'] === 'tenant-7').length;
      assert.strictEqual(named > 0, includeIdentity, `includeIdentity ${includeIdentity}: ${named} named`);
    }
  });

  it('should span a named lock while it is held: its name an identity key, how it ended its result, the writes under it its children', async () => {
    for (const includeIdentity of [true, false]) {
      const { tracer, named } = tracing();
      const engine = memoryEngine();
      const options = { engine, path: 'spanned', logger: false, telemetry: { tracer, includeIdentity } };
      const db = await createDatabase({ ...options, lock: { poll: 10 } });
      const token = await db.locks.request('order-41', async (lock) => {
        await db.insert({ title: 'under the lock' });
        return lock.token;
      });
      const [held] = named('syncom.lock');
      assert.deepStrictEqual([held.isEnded, held.isFailed], [true, false]);
      assert.strictEqual(held.attributes['syncom.result'], 'released');
      assert.strictEqual(held.attributes['syncom.lock.token'], token);
      // The name is the application's — an order's id here: on the span, and off it where identity is left out.
      assert.strictEqual(held.attributes['syncom.lock.name'], includeIdentity ? 'order-41' : undefined);
      assert.strictEqual(named('syncom.commit').length, 1, 'the write made under the lock is spanned as any');
      // What fn throws fails the span, and the lock is still let go of.
      await assert.rejects(
        db.locks.request('order-42', () => Promise.reject(new Error('the job failed'))),
        { message: 'the job failed' },
      );
      const failed = named('syncom.lock')[1];
      assert.deepStrictEqual(
        [failed.isEnded, failed.isFailed, failed.attributes['syncom.result']],
        [true, true, 'released'],
      );
      // A request that never held the name has no span: its wait is the histogram's.
      assert.strictEqual(await db.locks.request('order-41', { ifAvailable: true }, (lock) => lock?.name), 'order-41');
      assert.strictEqual(named('syncom.lock').length, 3);
      await db.close();
    }
  });

  it('should say on every span which of several writers made it, and nothing of a slot with one writer', async () => {
    require('./utils/quiet-sqlite.js');
    const several = tracing();
    const engine = sqliteEngine({ poll: 10 });
    const options = { engine, path: 'slots', logger: false, writers: 'many' };
    const a = await createDatabase({ ...options, telemetry: { tracer: several.tracer } });
    const b = await createDatabase({ ...options, telemetry: { tracer: several.tracer } });
    await a.insert({ by: 'a' });
    await b.insert({ by: 'b' });
    const slots = several.named('syncom.commit').map((span) => span.attributes['syncom.slot']);
    assert.deepStrictEqual(slots.sort(), [a.stats().writers.slot, b.stats().writers.slot].sort());
    assert.notStrictEqual(slots[0], slots[1], 'a slot each');
    await a.close();
    await b.close();
    await engine.close();
    const one = tracing();
    const alone = await createDatabase({
      engine: memoryEngine(),
      path: 'one',
      logger: false,
      telemetry: { tracer: one.tracer },
    });
    await alone.insert({ by: 'one' });
    assert.strictEqual('syncom.slot' in one.named('syncom.commit')[0].attributes, false);
    await alone.close();
  });
});
