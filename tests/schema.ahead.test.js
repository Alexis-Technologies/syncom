'use strict';

// What waits for a newer schema version under `ahead: 'hold'` (src/hold.js), bounded and told: the log keeps it past any
// retention, so a version nobody will ever run — one op of it, from any client — kept the whole log for good, and
// nothing said so.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const syncom = require('../src/all/all.js');
const { memoryEngine } = require('../src/memory/memory.js');
const { packOps } = require('../src/sync/wire.js');
const { MemoryLink } = require('./utils/memory-link.js');
const { createMemorySharedLog } = require('./utils/shared-log.js');
const { waitUntil } = require('./utils/mesh.js');
const { INVALID_ARGUMENT } = require('./utils/errors.js');

const schemaOf = (version, extra = {}) => ({ version, ahead: 'hold', entities: { Task: {} }, ...extra });
const createStorage = async (t2, name, options = {}) => {
  const storage = await syncom.createDatabase({
    engine: memoryEngine(),
    path: name,
    logger: false,
    defer: 0,
    ...options,
  });
  t2.after(() => storage.close().catch(() => {}));
  return storage;
};
const tight = { log: { rollAfter: 10 }, retention: { ops: 50 } };
const greeted = async (host, node) => {
  const link = new MemoryLink(host.sync.unit({ access: 'public' }));
  await link.call('syncom/hello', { node, version: 1 });
  return link;
};
const writeOf = (origin, seq, v, sid = `${origin}-${seq}`) => {
  return { origin, seq, ts: Date.now() + seq, type: 'write', sid, v, data: { $type: 'Task', n: seq } };
};
const mergeOf = (origin, seq, v) => {
  const ts = Date.now() + seq;
  const meta = { base: [ts, origin], clock: {}, v, vs: [ts, origin] };
  return { origin, seq, ts, type: 'merge', sid: `${origin}-${seq}`, from: 'Z', data: { $type: 'Task', n: seq }, meta };
};

describe('schema.aheadMax', () => {
  it('should refuse a pushed op of a version further ahead than it, and keep the log within its retention', async (t2) => {
    const host = await createStorage(t2, 'H', { schema: schemaOf(1), sync: tight });
    const link = await greeted(host, 'P');
    const ops = [writeOf('P', 1, Number.MAX_SAFE_INTEGER), writeOf('P', 2, 12), writeOf('P', 3, 1)];
    const answer = await link.call('syncom/push', { ops: packOps(ops) });
    assert.deepStrictEqual(
      answer.refused.map(({ seq, reason, current }) => [seq, reason, current]),
      [
        [1, 'ahead', undefined],
        [2, 'ahead', undefined],
      ],
    );
    assert.deepStrictEqual([answer.vector.P, answer.outOfScope], [3, 0], 'no gap: their headers are logged');
    assert.ok(host.hasRecord('P-3'));
    assert.strictEqual(host.schemaInfo.waiting, null);
    for (let i = 0; i < 300; i++) await host.Task.insert({ n: i });
    assert.ok(host.log.length < 100, `${host.log.length} entries`);
  });

  it('should count a record’s version in a merge, wait for one within it, and say what of', async (t2) => {
    const engine = memoryEngine();
    const host = await createStorage(t2, 'H', { engine, schema: schemaOf(1, { aheadMax: 2 }) });
    const link = await greeted(host, 'P');
    const ops = [mergeOf('P', 1, 4), mergeOf('P', 2, 3)];
    const answer = await link.call('syncom/push', { ops: packOps(ops) });
    assert.deepStrictEqual(
      answer.refused.map(({ seq, reason }) => [seq, reason]),
      [[1, 'ahead']],
    );
    await link.call('syncom/push', { ops: packOps([writeOf('P', 1, 2, 'P-2'), writeOf('P', 2, 3)]) });
    const { waiting } = host.schemaInfo;
    assert.deepStrictEqual([waiting.ops, waiting.records, waiting.versions], [3, 1, { 2: 1, 3: 2 }]);
    assert.strictEqual(waiting.since, ops[1].ts);
    await host.close();
    const upgraded = await createStorage(t2, 'H', { engine, schema: schemaOf(3) });
    assert.strictEqual(upgraded.schemaInfo.waiting, null);
    assert.ok(upgraded.hasRecord('P-2'));
  });

  it('should be told to the pusher, whose record stays as it is', async (t2) => {
    const host = await createStorage(t2, 'H', { schema: schemaOf(1, { aheadMax: 1 }) });
    const connect = () => new MemoryLink(host.sync.unit({ access: 'public' }));
    const ahead = await createStorage(t2, 'P', { schema: schemaOf(5), sync: { connect } });
    const errors = [];
    ahead.sync.on('error', (error) => errors.push(error));
    const { sid: id } = await ahead.Task.insert({ n: 1 });
    await ahead.sync.addNode({ url: 'mem://H' });
    await waitUntil(() => errors.length > 0);
    assert.deepStrictEqual([errors[0].code, errors[0].reason, errors[0].own], ['ALX_ERR_WRITE_REFUSED', 'ahead', true]);
    assert.match(errors[0].message, /schema version/);
    assert.deepStrictEqual((await ahead.Task.get(id)).n, 1);
    assert.strictEqual(host.hasRecord(id), false);
  });

  it('should not bound what the host this node reads sends, nor a snapshot of it', async (t2) => {
    const host = await createStorage(t2, 'H', { schema: schemaOf(50) });
    const connect = () => new MemoryLink(host.sync.unit({ access: 'public' }));
    const { sid: id } = await host.Task.insert({ n: 1 });
    const node = await createStorage(t2, 'P', { schema: schemaOf(1, { aheadMax: 1 }), sync: { connect } });
    await node.sync.addNode({ url: 'mem://H' });
    await waitUntil(() => node.schemaInfo.waiting !== null);
    assert.deepStrictEqual(node.schemaInfo.waiting.versions, { 50: 1 });
    await node.mergeSnapshot([{ ...(await host.snapshot()).records[0], sid: 'other' }]);
    assert.strictEqual(node.schemaInfo.waiting.records, 2);
    assert.ok(id);
  });

  it('should bound what a client pushed to a hub that cannot write', async (t2) => {
    const sharedLog = createMemorySharedLog();
    const engine = memoryEngine();
    const options = { engine, schema: schemaOf(1), sync: { sharedLog } };
    const writer = await createStorage(t2, 'HUB', options);
    const follower = await createStorage(t2, 'HUB', { ...options, readOnly: true });
    const refused = [];
    writer.sync.on('refused', ({ reason, count }) => refused.push([reason, count]));
    const link = await greeted(follower, 'P');
    await link.call('syncom/push', { ops: packOps([writeOf('P', 1, 99), writeOf('P', 2, 1)]) });
    await waitUntil(() => writer.hasRecord('P-2'));
    assert.deepStrictEqual(refused, [['ahead', 1]]);
    assert.strictEqual(writer.schemaInfo.waiting, null);
  });

  it('should be a positive number of versions, for a node that holds', async (t2) => {
    for (const extra of [{ aheadMax: 0 }, { aheadMax: 1.5 }, { aheadMax: '3' }, { ahead: 'apply', aheadMax: 3 }]) {
      await assert.rejects(createStorage(t2, 'X', { schema: schemaOf(1, extra) }), INVALID_ARGUMENT);
    }
    await createStorage(t2, 'Y', { schema: schemaOf(1, { aheadMax: Infinity }) });
  });
});

describe('a log held past its retention', () => {
  it('should be said once while it lasts, and end with a purge of what waits', async (t2) => {
    const lines = [];
    const logger = { ...console, debug() {}, info() {}, error() {}, warn: (line) => lines.push(line) };
    const host = await createStorage(t2, 'H', { logger, schema: schemaOf(1), sync: tight });
    const link = await greeted(host, 'P');
    await link.call('syncom/push', { ops: packOps([writeOf('P', 1, 2)]) });
    for (let i = 0; i < 300; i++) await host.Task.insert({ n: i });
    const pinned = lines.filter(({ event }) => event === 'log.pinned');
    assert.strictEqual(pinned.length, 1);
    assert.ok(pinned[0].length > pinned[0].retention);
    assert.ok(host.log.length > 300);
    await host.purge('P-1');
    assert.strictEqual(host.schemaInfo.waiting, null);
    for (let i = 0; i < 50; i++) await host.Task.insert({ n: i });
    assert.ok(host.log.length < 100, `${host.log.length} entries`);
  });
});
