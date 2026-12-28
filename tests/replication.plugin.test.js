'use strict';

// What takes another node's state as a block: a database of its own carries none of it, and one that registered the
// plugin — or the sync one, which brings it — takes a peer's ops, a snapshot, a branch and a dump. Reading a
// database's own state asks for no plugin.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const core = require('../index.js');
const { memoryEngine } = require('../src/memory/memory.js');
const { outbound, replication } = require('../src/replication/replication.js');
const { sync } = require('../src/sync/sync.js');
const { merge, branch } = require('../src/branch/branch.js');
const { exportJSON, importJSON, migrateStorage } = require('../src/dump/dump.js');

const needs = (what) => ({
  name: 'DataError',
  code: 'ALX_ERR_PLUGIN_MISSING',
  message: `${what} needs the replication plugin: createDatabase({ plugins: [replication] }) from '@alexify/syncom/replication'`,
});

describe('replication as a plugin', () => {
  let n = 0;
  const open = async (t, ...plugins) => {
    const db = await core.createDatabase({ engine: memoryEngine(), path: `db-${n++}`, logger: false, plugins });
    t.after(() => db.close());
    return db;
  };

  it('should refuse the paths of a peer without the plugin, a promise either way, and lose nothing', async (t) => {
    const db = await open(t);
    const id = await db.insert({ title: 'mine' });
    await assert.rejects(db.applyRemote([]), needs('applyRemote()'));
    await assert.rejects(db.mergeSnapshot([]), needs('mergeSnapshot()'));
    await assert.rejects(db.adoptVector({ a: 1 }), needs('adoptVector()'));
    await db.update(id, { title: 'mine still' });
    assert.deepStrictEqual(await db.get(id), { title: 'mine still' });
  });

  it('should carry the ops of two nodes by hand, through outbound and applyRemote', async (t) => {
    const a = await open(t, replication);
    const b = await open(t, replication);
    const id = await a.insert({ title: 'x' });
    await a.inc(id, 'hits', 2);
    const other = await b.insert({ from: 'b' });
    // The selection a push makes, by hand: what a has that b lacks.
    const toB = outbound(a.log, { exclude: b.nodeId, vector: b.vector, own: a.nodeId });
    assert.strictEqual(toB.ops.length, 2);
    assert.deepStrictEqual(Object.values(toB.first), [1], 'the first seq retained of the own stream');
    assert.strictEqual((await b.applyRemote(toB.ops)).applied, 2);
    const toA = outbound(b.log, { exclude: a.nodeId, vector: a.vector, own: b.nodeId });
    assert.strictEqual((await a.applyRemote(toA.ops)).applied, 1);
    assert.deepStrictEqual([await b.get(id), await a.get(other)], [{ title: 'x', hits: 2 }, { from: 'b' }]);
    // Nothing more to send either way.
    assert.deepStrictEqual(outbound(a.log, { exclude: b.nodeId, vector: b.vector, own: a.nodeId }).ops, []);
    assert.deepStrictEqual(outbound(b.log, { exclude: a.nodeId, vector: a.vector, own: b.nodeId }).ops, []);
    assert.deepStrictEqual(a.vector, b.vector);
  });

  it('should be brought by the sync plugin, and registered beside it too', async (t) => {
    const source = await open(t);
    const id = await source.insert({ title: 'x' });
    for (const plugins of [[sync], [replication, sync], [sync, replication]]) {
      const db = await open(t, ...plugins);
      const { ops } = outbound(source.log, { exclude: db.nodeId, vector: db.vector, own: source.nodeId });
      assert.strictEqual((await db.applyRemote(ops)).applied, 1);
      assert.deepStrictEqual(await db.get(id), { title: 'x' });
    }
  });

  it('should serve a snapshot and write a dump without it, and read a dump as inserts; joining one asks for it', async (t) => {
    const source = await open(t);
    const id = await source.insert({ title: 'x' });
    const page = await source.snapshot();
    assert.deepStrictEqual(
      page.records.map(({ sid }) => sid),
      [id],
    );
    const dump = await exportJSON(source);
    const lean = await open(t);
    await importJSON(lean, dump, { mode: 'insert' });
    assert.deepStrictEqual(await lean.get(id), { title: 'x' });
    const other = await open(t);
    await assert.rejects(importJSON(other, dump, { mode: 'merge' }), needs('mergeSnapshot()'));
    await assert.rejects(migrateStorage({ from: source, to: other, mode: 'merge' }), needs('mergeSnapshot()'));
    assert.deepStrictEqual(await other.list(), []);
    const taking = await open(t, replication);
    await importJSON(taking, dump, { mode: 'merge' });
    assert.deepStrictEqual(await taking.get(id), { title: 'x' });
  });

  it('should fork and merge back with the plugin; without it a fork is refused and leaves nothing at its path', async (t) => {
    const lean = await open(t);
    await lean.insert({ title: 'x' });
    await assert.rejects(branch(lean, { path: 'fork', logger: false }), needs('mergeSnapshot()'));
    const probe = await lean.engine.open('fork', { logger: null });
    assert.deepStrictEqual(await probe.kv.list(''), []);
    assert.deepStrictEqual(await probe.records.sids({ limit: 1 }), []);
    await probe.close();
    const parent = await open(t, replication);
    const id = await parent.insert({ title: 'x' });
    const fork = await branch(parent, { path: 'fork', logger: false });
    t.after(() => fork.close());
    await fork.update(id, { title: 'y' });
    await merge(fork, { into: parent });
    assert.deepStrictEqual(await parent.get(id), { title: 'y' });
  });
});
