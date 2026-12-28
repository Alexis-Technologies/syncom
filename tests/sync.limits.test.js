'use strict';

// A hosted unit's limits — ops and bytes per push, ops per second — the
// codes they answer with, what the dialer makes of them, the `meta` every
// procedure carries, and the reserved shared-log contract.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const syncom = require('../src/all/all.js');
const { packOps } = require('../src/sync/wire.js');
const { isSharedLog } = require('../src/sync/hubs/shared-log.js');
const { createTemp, cleanupTemp } = require('./utils/temp.js');
const { MemoryLink } = require('./utils/memory-link.js');
const { waitUntil } = require('./utils/mesh.js');
const { INVALID_ARGUMENT } = require('./utils/errors.js');
const { refusalOf } = require('./utils/refusal.js');

const openTemp = async (t, options = {}) => {
  const dir = await createTemp();
  t.after(() => cleanupTemp(dir));
  const storage = await syncom.createDatabase({ path: dir, logger: false, ...options });
  t.after(() => storage.close().catch(() => {}));
  return storage;
};

const remoteOp = (origin, seq, type, id, extra = {}) => ({
  origin,
  seq,
  ts: Date.now() + seq,
  type,
  sid: id,
  ...extra,
});
const ops = (origin, from, n, data = {}) =>
  Array.from({ length: n }, (_, i) => remoteOp(origin, from + i, 'write', `r${from + i}`, { data }));

describe('Hosting limits', () => {
  it('should refuse a page past opsPerPush or bytesPerPush with 413, before anything is applied', async (t2) => {
    const host = await openTemp(t2);
    const unit = host.sync.unit({ access: 'public', limits: { opsPerPush: 3, bytesPerPush: 400 } });
    const link = new MemoryLink(unit);
    await link.call('syncom/hello', { node: 'peer', version: 1 });
    await assert.rejects(
      () => link.call('syncom/push', { ops: packOps(ops('peer', 1, 4)) }),
      refusalOf(413, 'OPS_PER_PUSH', { message: 'Push of 4 ops exceeds opsPerPush 3' }),
    );
    assert.deepStrictEqual(host.vector, {}, 'nothing applied');
    // Counted at its rows, before one is unpacked: rows that are no op count too.
    await assert.rejects(() => link.call('syncom/push', { ops: [1, 2, 3, 4] }), refusalOf(413, 'OPS_PER_PUSH'));
    const answer = await link.call('syncom/push', { ops: packOps(ops('peer', 1, 3)) });
    assert.strictEqual(answer.applied, 3);
    const big = packOps(ops('peer', 4, 1, { text: 'x'.repeat(500) }));
    await assert.rejects(
      () => link.call('syncom/push', { ops: big }),
      refusalOf(413, 'BYTES_PER_PUSH', { message: /bytes exceeds bytesPerPush 400/ }),
    );
    assert.strictEqual((await link.call('syncom/push', {})).applied, 0, 'no ops: nothing to limit');
  });

  it('should keep opsPerSecond a token bucket per peer: 429 when empty, refilled at the rate', async (t2) => {
    const host = await openTemp(t2);
    const unit = host.sync.unit({ access: 'public', limits: { opsPerSecond: 10 } });
    const link = new MemoryLink(unit);
    // The bucket is filled by the mock's clock: by the wall's, a first push of 100 ms (a loaded Windows) had one op back
    // in it before the second was sent.
    t2.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    await link.call('syncom/hello', { node: 'peer', version: 1 });
    assert.strictEqual((await link.call('syncom/push', { ops: packOps(ops('peer', 1, 10)) })).applied, 10);
    await assert.rejects(
      () => link.call('syncom/push', { ops: packOps(ops('peer', 11, 1)) }),
      refusalOf(429, 'OPS_PER_SECOND', { message: 'Rate limited: 1 ops over opsPerSecond 10' }),
    );
    t2.mock.timers.tick(90);
    await assert.rejects(
      () => link.call('syncom/push', { ops: packOps(ops('peer', 11, 1)) }),
      refusalOf(429, 'OPS_PER_SECOND'),
    );
    t2.mock.timers.tick(20);
    assert.strictEqual((await link.call('syncom/push', { ops: packOps(ops('peer', 11, 1)) })).applied, 1, 'refilled');
    // Another peer has its own bucket.
    const other = new MemoryLink(unit);
    await other.call('syncom/hello', { node: 'other', version: 1 });
    assert.strictEqual((await other.call('syncom/push', { ops: packOps(ops('other', 1, 10)) })).applied, 10);
  });

  it('should still refuse a push past 10 000 ops on a host that sets no limits; Infinity lifts it', async (t2) => {
    const host = await openTemp(t2);
    const unit = host.sync.unit({ access: 'public' });
    const link = new MemoryLink(unit);
    await link.call('syncom/hello', { node: 'peer', version: 1 });
    await assert.rejects(
      () => link.call('syncom/push', { ops: packOps(ops('peer', 1, 10_001)) }),
      refusalOf(413, 'OPS_PER_PUSH'),
    );
    assert.deepStrictEqual(host.vector, {}, 'refused at the length, nothing applied');
    const open = new MemoryLink(host.sync.unit({ access: 'public', limits: { opsPerPush: Infinity } }));
    await open.call('syncom/hello', { node: 'wide', version: 1 });
    assert.strictEqual((await open.call('syncom/push', { ops: packOps(ops('wide', 1, 10_001)) })).applied, 10_001);
  });

  it('should report a refused page on the dialer and recover at the next handshake', async (t2) => {
    const host = await openTemp(t2);
    const unit = host.sync.unit({ access: 'public', limits: { opsPerPush: 2 } });
    const dialer = await openTemp(t2, { sync: { autoStart: false, pageSize: 5, connect: () => new MemoryLink(unit) } });
    const errors = [];
    dialer.sync.on('error', (error) => errors.push(error));
    const ids = [];
    for (let i = 0; i < 3; i++) ids.push(await dialer.insert({ i }));
    await dialer.sync.addNode({ url: 'mem://host' });
    await dialer.sync.start();
    await waitUntil(() => errors.length > 0);
    assert.strictEqual(errors[0].code, 413);
    assert.strictEqual(errors[0].url, 'mem://host');
    assert.strictEqual(await host.get(ids[0]), null);
    // A dialer paging within the limit gets through.
    const polite = await openTemp(t2, { sync: { autoStart: false, pageSize: 2, connect: () => new MemoryLink(unit) } });
    for (let i = 0; i < 3; i++) await polite.insert({ i });
    await polite.sync.addNode({ url: 'mem://host' });
    await polite.sync.start();
    await waitUntil(async () => (await host.list()).length === 3);
  });

  it('should check the options and carry meta on every procedure', async (t2) => {
    const host = await openTemp(t2);
    for (const limits of [
      'many',
      { opsPerPush: 0 },
      { opsPerSecond: -1 },
      { bytesPerPush: 'big' },
      { opsPerMinute: 1 },
    ]) {
      assert.throws(() => host.sync.unit({ limits }), TypeError, JSON.stringify(limits));
    }
    assert.throws(() => host.sync.unit({ meta: 'x' }), {
      name: 'ArgumentError',
      message: 'unit({ meta }): meta must be an object',
    });
    assert.throws(() => host.sync.unit({ meta: [] }), INVALID_ARGUMENT);
    const meta = { rateLimit: { limit: 5 } };
    const unit = host.sync.unit({ access: 'public', meta, limits: { opsPerPush: undefined } });
    for (const name of ['hello', 'push', 'snapshot', 'changes']) {
      assert.strictEqual(unit[name].meta, meta, name);
      assert.strictEqual(unit[name].access, 'public');
    }
    assert.strictEqual('meta' in host.sync.unit().push, false, 'absent when not given');
    assert.strictEqual('bucket' in host.sync.unit({ limits: null }).push, false);
  });

  it('should check the shared-log contract, and the option with it', async (t2) => {
    const log = { append: async () => '1.1', read: () => ({}), parseId: () => null };
    assert.strictEqual(isSharedLog(log), true);
    assert.strictEqual(syncom.isSharedLog(log), true);
    for (const value of [null, 'log', {}, { append() {}, read() {} }, { ...log, parseId: 'nope' }]) {
      assert.strictEqual(isSharedLog(value), false, String(value));
    }
    const message = /a shared log \(append, read, parseId\), or \{ log, topic, inbox, stopWait \}/;
    for (const sharedLog of ['log', {}, { log: {} }, { topic: 'x' }]) {
      await assert.rejects(async () => openTemp(t2, { sync: { sharedLog } }), { name: 'ArgumentError', message });
    }
    await assert.rejects(async () => openTemp(t2, { sync: { sharedLog: { log, topic: '' } } }), {
      name: 'ArgumentError',
      message: /topic must be a non-empty string/,
    });
    for (const inbox of ['', 7, 'ops']) {
      await assert.rejects(async () => openTemp(t2, { sync: { sharedLog: { log, topic: 'ops', inbox } } }), {
        name: 'ArgumentError',
        message: /inbox must be a non-empty string other than the topic, or false/,
      });
    }
    for (const stopWait of [-1, 1.5, 'soon']) {
      await assert.rejects(async () => openTemp(t2, { sync: { sharedLog: { log, stopWait } } }), {
        name: 'ArgumentError',
        message: /stopWait must be a non-negative integer/,
      });
    }
  });
});
