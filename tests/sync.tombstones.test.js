'use strict';

// A tombstone is told to the peers of the scope its record was in, and to no one else: its data is empty, so no scope
// function can read where it was — the entry keeps it (`scope`, src/ops.js `buried`).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const syncom = require('../src/all/all.js');
const { cleanup } = require('../src/cleanup/cleanup.js');
const { exportJSON, importJSON } = require('../src/dump/dump.js');
const { createTemp, cleanupTemp } = require('./utils/temp.js');
const { MemoryLink } = require('./utils/memory-link.js');
const { settle } = require('./utils/mesh.js');

const scope = (id, data) => data.tenant ?? '*';

const openTemp = async (t, options = {}) => {
  const dir = options.path ?? (await createTemp());
  if (options.path === undefined) t.after(() => cleanupTemp(dir));
  const db = await syncom.createDatabase({ path: dir, logger: false, ...options, sync: { scope, ...options.sync } });
  t.after(() => db.close().catch(() => {}));
  return db;
};

// Two records a tenant and two global ones, one of each deleted; and one of A purged after its delete.
const bury = async (db) => {
  const sids = { live: {}, gone: {} };
  for (const tenant of ['A', 'B', undefined]) {
    const name = tenant ?? 'all';
    sids.live[name] = await db.insert(tenant === undefined ? { n: 1 } : { tenant, n: 1 });
    sids.gone[name] = await db.insert(tenant === undefined ? { n: 2 } : { tenant, n: 2 });
    await db.delete(sids.gone[name]);
  }
  sids.purged = await db.insert({ tenant: 'A', secret: 1 });
  await db.delete(sids.purged);
  await db.purge(sids.purged);
  return sids;
};

const sidsOf = (page) => page.records.map((record) => record.sid).sort();
const forB = (sids) => [sids.live.B, sids.gone.B, sids.live.all, sids.gone.all].sort();
const forA = (sids) => [sids.live.A, sids.gone.A, sids.purged, sids.live.all, sids.gone.all].sort();

describe('A tombstone and its scope', () => {
  it('should leave the tombstones of other scopes out of a snapshot page, and name the scope of those in it', async (t2) => {
    const host = await openTemp(t2);
    const sids = await bury(host);
    const page = await host.snapshot({ scopes: ['B'] });
    assert.deepStrictEqual(sidsOf(page), forB(sids));
    assert.deepStrictEqual(sidsOf(await host.snapshot({ scopes: ['A'] })), forA(sids));
    const named = new Map(page.records.map((record) => [record.sid, record.scope]));
    assert.strictEqual(named.get(sids.gone.B), 'B');
    assert.strictEqual(named.get(sids.gone.all), '*');
    assert.strictEqual(named.get(sids.live.B), undefined, 'a live record says its scope itself');
    assert.strictEqual((await host.snapshot()).records.length, 7, 'a page for every scope has them all');
  });

  it('should purge a deleted record in the scope it was in', async (t2) => {
    const host = await openTemp(t2);
    const sids = await bury(host);
    const ops = host.log.entriesOf(sids.purged).map(({ op }) => [op.type, op.scope]);
    assert.deepStrictEqual(ops.at(-1), ['purge', 'A']);
  });

  it('should keep the scope through a reopen, a replay of the log and a fold of the tombstone', async (t2) => {
    const dir = await createTemp();
    t2.after(() => cleanupTemp(dir));
    const first = await openTemp(t2, { path: dir });
    const sids = await bury(first);
    await first.close();
    const second = await openTemp(t2, { path: dir });
    assert.deepStrictEqual(sidsOf(await second.snapshot({ scopes: ['B'] })), forB(sids));
    const sweeper = cleanup(second, { minimumDeletedTime: 0, awaitSync: false, now: () => Date.now() + 60_000 });
    assert.deepStrictEqual(await sweeper.run(), { folded: 4, dropped: 0, skipped: 0 });
    assert.deepStrictEqual(sidsOf(await second.snapshot({ scopes: ['B'] })), forB(sids), 'folded');
    await second.close();
    const third = await openTemp(t2, { path: dir });
    assert.deepStrictEqual(sidsOf(await third.snapshot({ scopes: ['B'] })), forB(sids), 'folded, and opened again');
    assert.deepStrictEqual(sidsOf(await third.snapshot({ scopes: ['A'] })), forA(sids));
  });

  it("should hand a bootstrapped hub's peers no tombstone of another scope, by its feed or its snapshot", async (t2) => {
    // A log that lets go of its ops: the hub joins by the snapshot, as merges of its own.
    const origin = await openTemp(t2, { defer: 0, sync: { log: { rollAfter: 1 }, retention: { ops: 1 } } });
    const sids = await bury(origin);
    assert.ok(origin.log.floor > 1);
    const upstream = origin.sync.unit({ access: 'public', scopes: '*' });
    const hub = await openTemp(t2, { sync: { autoStart: false, connect: async () => new MemoryLink(upstream) } });
    await hub.sync.addNode({ url: 'mem://origin' });
    await hub.sync.start();
    await settle([origin, hub]);
    assert.strictEqual((await hub.snapshot()).records.length, 7, 'the hub joined them all');
    const merges = hub.log.entriesOf(sids.gone.A).map(({ op }) => [op.type, op.scope]);
    assert.deepStrictEqual(merges, [['merge', 'A']], 'said again in the scope it was in');
    assert.deepStrictEqual(sidsOf(await hub.snapshot({ scopes: ['B'] })), forB(sids));
    const { entries } = hub.log.read(undefined, { scopes: ['B'] }) ?? { entries: [] };
    const told = new Set(entries.map(({ op }) => op.sid));
    assert.strictEqual(told.has(sids.gone.A), false, 'the feed of a B peer names no record of A');
    assert.strictEqual(told.has(sids.purged), false);
    assert.strictEqual(told.has(sids.gone.B), true);
  });

  it('should carry the scope of a tombstone through a dump', async (t2) => {
    const from = await openTemp(t2);
    const sids = await bury(from);
    const dump = JSON.parse(JSON.stringify(await exportJSON(from)));
    const into = await openTemp(t2);
    await importJSON(into, dump, { mode: 'merge' });
    assert.deepStrictEqual(sidsOf(await into.snapshot({ scopes: ['B'] })), forB(sids));
  });

  it('should leave them out of a snapshot of a past version too', async (t2) => {
    const host = await openTemp(t2);
    const sids = await bury(host);
    // Purged since, a record is of no version folded out of the log.
    const at = host.log.lastEventId;
    await host.set(sids.gone.A, { tenant: 'B', n: 3 });
    const past = await host.atVersion(at);
    assert.deepStrictEqual(sidsOf(await past.snapshot({ scopes: ['B'] })), forB(sids));
    assert.ok(sidsOf(await past.snapshot({ scopes: ['A'] })).includes(sids.gone.A));
  });

  it('should forget the scope once the record is written again', async (t2) => {
    const host = await openTemp(t2);
    const sids = await bury(host);
    await host.set(sids.gone.A, { tenant: 'B', n: 3 });
    assert.ok(sidsOf(await host.snapshot({ scopes: ['B'] })).includes(sids.gone.A));
    assert.ok(!sidsOf(await host.snapshot({ scopes: ['A'] })).includes(sids.gone.A));
  });
});
