'use strict';

// The attachments of a branch (src/branch/branch.js): the bytes its records
// name are copied at the fork — at the present, at a tag, at a version — and
// handed over by a merge either way, ahead of what names them; what is
// nowhere is named, by the fork in `branchInfo()` and by a merge in its
// answer. Over a store that streams (memory) and one that keeps a blob whole
// (files).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const syncom = require('../src/all/all.js');
const { memory, memoryEngine } = require('../src/memory/memory.js');
const { attachments } = require('../src/attachments/attachments.js');
const { branch, merge, branchInfo, drop } = require('../src/branch/branch.js');
const { SOURCE, DB } = require('../src/symbols.js');
const { INVALID_ARGUMENT } = require('./utils/errors.js');

const schema = { entities: { Post: {} } };
const MEDIA = { memory: () => ({ engine: memoryEngine() }), files: () => ({ fsi: memory() }) };
const loggerOf = () => {
  const warned = [];
  return { warned, logger: { debug() {}, info() {}, warn: (line) => warned.push(line), error() {} } };
};
const openAt = async (t, where = MEDIA.memory(), options = {}) => {
  const plugins = [attachments()];
  const db = await syncom.createDatabase({
    ...where,
    path: 'parent',
    defer: 0,
    logger: false,
    schema,
    plugins,
    ...options,
  });
  t.after(() => db.close().catch(() => {}));
  return db;
};
const forkOf = async (t, parent, options = {}) => {
  const child = await branch(parent, { path: 'draft', schema, defer: 0, logger: false, ...options });
  t.after(() => child.close().catch(() => {}));
  return child;
};
const readOf = async (db, id, name) => {
  const held = await db.attachments.get(id, name, { fetch: false });
  return held === null ? null : Buffer.from(held.bytes).toString();
};
const blobsOf = async (db) => (await db[DB].blobs.list()).length;

const NONE = { count: 0, sample: [] };

describe('branches: the attachments', () => {
  it('should copy at the fork the bytes the branch names — at the present, at a tag, at a version — and no other', async (t) => {
    for (const name of Object.keys(MEDIA)) {
      const parent = await openAt(t, MEDIA[name]());
      const { sid: id } = await parent.Post.insert({ n: 1 });
      await parent.attachments.put(id, 'a.txt', 'AAA');
      const two = await parent.Post.insert({ n: 2 });
      await parent.attachments.put(two.sid, 'same.txt', 'AAA');
      await parent.tag('v1');
      const at = parent.log.lastEventId;
      await parent.attachments.put(id, 'a.txt', 'newer');
      await parent.attachments.put(id, 'gone.txt', 'gone');
      await parent.attachments.remove(id, 'gone.txt');
      const present = await forkOf(t, parent);
      assert.strictEqual(await readOf(present, id, 'a.txt'), 'newer', name);
      assert.strictEqual(await readOf(present, two.sid, 'same.txt'), 'AAA');
      assert.strictEqual(await blobsOf(present), 2, 'what no record names stays the parent’s');
      const tagged = await forkOf(t, parent, { path: 'tagged', from: { tag: 'v1' } });
      const past = await forkOf(t, parent, { path: 'past', from: { at } });
      for (const child of [tagged, past]) {
        assert.strictEqual(await readOf(child, id, 'a.txt'), 'AAA');
        assert.strictEqual(await blobsOf(child), 1);
      }
      for (const child of [present, tagged, past]) assert.deepStrictEqual((await branchInfo(child)).missing, NONE);
      // Its own: the parent drops them, sweeps and closes.
      await parent.delete(id);
      await parent.delete(two.sid);
      await parent.attachments.sweep({ tags: false });
      await parent.close();
      assert.strictEqual(await readOf(present, id, 'a.txt'), 'newer');
      assert.strictEqual(await readOf(tagged, id, 'a.txt'), 'AAA');
    }
  });

  it('should hand the bytes over with a merge, either way, and only those the other side lacks', async (t) => {
    for (const name of Object.keys(MEDIA)) {
      const parent = await openAt(t, MEDIA[name]());
      const { sid: id } = await parent.Post.insert({ n: 1 });
      await parent.attachments.put(id, 'a.txt', 'AAA');
      const child = await forkOf(t, parent);
      await child.attachments.put(id, 'b.txt', 'BBB');
      await child.attachments.put(id, 'copy.txt', 'AAA');
      assert.deepStrictEqual(await merge(child, { into: parent }), {
        ops: 2,
        pages: 1,
        joined: false,
        blobs: 1,
        missing: [],
      });
      assert.strictEqual(await readOf(parent, id, 'b.txt'), 'BBB', name);
      await parent.attachments.put(id, 'c.txt', 'CCC');
      const back = await merge(parent, { into: child });
      assert.deepStrictEqual([back.blobs, back.missing], [1, []]);
      assert.strictEqual(await readOf(child, id, 'c.txt'), 'CCC');
      const again = await merge(child, { into: parent });
      assert.deepStrictEqual(again, { ops: 0, pages: 0, joined: false, blobs: 0, missing: [] });
    }
  });

  it('should bring the bytes where a compacted source is joined as state', async (t) => {
    const compacting = { sync: { log: { rollAfter: 1 }, retention: { ops: 2 } } };
    const parent = await openAt(t, MEDIA.memory(), compacting);
    const { sid: id } = await parent.Post.insert({ n: 1 });
    const child = await forkOf(t, parent);
    await parent.attachments.put(id, 'a.txt', 'AAA');
    for (let i = 0; i < 6; i++) await parent.Post.update(id, { n: i });
    const result = await merge(parent, { into: child });
    assert.deepStrictEqual([result.joined, result.blobs, result.missing], [true, 1, []]);
    assert.strictEqual(await readOf(child, id, 'a.txt'), 'AAA');
  });

  it('should name what is nowhere, by what the records name in the end and not by every op on the way', async (t) => {
    const { warned, logger } = loggerOf();
    const parent = await openAt(t, MEDIA.memory(), { logger });
    const { sid: id } = await parent.Post.insert({ n: 1 });
    const lost = await parent.attachments.put(id, 'lost.txt', 'lost');
    await parent.attachments.put(id, 'kept.txt', 'kept');
    await parent[DB].blobs.remove(lost.digest);
    const child = await forkOf(t, parent, { logger });
    assert.deepStrictEqual((await branchInfo(child)).missing, { count: 1, sample: [lost.digest] });
    assert.strictEqual(await readOf(child, id, 'kept.txt'), 'kept');
    const told = () => warned.filter((line) => line.event === 'branch.blobs.missing').map((line) => line.blobs);
    assert.deepStrictEqual(told(), [1]);
    // Put, removed and swept on the branch: an op names it, no record does.
    await child.attachments.put(id, 'passing.txt', 'passing');
    await child.attachments.remove(id, 'passing.txt');
    await child.attachments.sweep();
    assert.deepStrictEqual((await merge(child, { into: parent })).missing, []);
    // Written on the branch, its bytes lost there.
    const torn = await child.attachments.put(id, 'torn.txt', 'torn');
    await child[DB].blobs.remove(torn.digest);
    assert.deepStrictEqual((await merge(child, { into: parent })).missing, [torn.digest]);
    assert.deepStrictEqual(told(), [1, 1]);
  });

  it('should copy no bytes at the fork with attachments: false, say which it lacks, and hand new ones over all the same', async (t) => {
    const { warned, logger } = loggerOf();
    const parent = await openAt(t, MEDIA.memory(), { logger });
    const { sid: id } = await parent.Post.insert({ n: 1 });
    const a = await parent.attachments.put(id, 'a.txt', 'AAA');
    const child = await forkOf(t, parent, { logger, attachments: false });
    assert.strictEqual(await blobsOf(child), 0);
    assert.deepStrictEqual((await branchInfo(child)).missing, { count: 1, sample: [a.digest] });
    assert.deepStrictEqual(warned, [], 'asked for: no warning');
    await assert.rejects(readOf(child, id, 'a.txt'), { code: 'ALX_ERR_BLOB_NOT_FOUND' });
    await child.attachments.put(id, 'b.txt', 'BBB');
    await child.Post.update(id, { n: 2 });
    const result = await merge(child, { into: parent });
    assert.deepStrictEqual([result.blobs, result.missing], [1, []]);
    assert.strictEqual(await readOf(parent, id, 'a.txt'), 'AAA');
    assert.strictEqual(await readOf(parent, id, 'b.txt'), 'BBB');
    await assert.rejects(branch(parent, { path: 'x', attachments: 'no' }), INVALID_ARGUMENT);
  });

  it('should leave nothing of a fork whose bytes could not be copied, and land no page of a merge behind wrong ones', async (t) => {
    const engine = memoryEngine();
    const parent = await openAt(t, { engine });
    const { sid: id } = await parent.Post.insert({ n: 1 });
    await parent.attachments.put(id, 'a.txt', 'AAA');
    const lent = parent.attachments[SOURCE];
    const forged = { ...lent, read: async () => ({ size: 1, chunks: [Buffer.from('x')] }) };
    Object.defineProperty(parent.attachments, SOURCE, { value: forged, configurable: true });
    await assert.rejects(branch(parent, { path: 'draft', schema, logger: false }), { code: 'ALX_ERR_BLOB_MISMATCH' });
    delete parent.attachments[SOURCE];
    const child = await forkOf(t, parent);
    assert.strictEqual(await readOf(child, id, 'a.txt'), 'AAA', 'the path was free again');
    await child.attachments.put(id, 'b.txt', 'BBB');
    Object.defineProperty(child.attachments, SOURCE, {
      value: { ...child.attachments[SOURCE], read: forged.read },
      configurable: true,
    });
    await assert.rejects(merge(child, { into: parent }), { code: 'ALX_ERR_BLOB_MISMATCH' });
    assert.deepStrictEqual(
      (await parent.attachments.list(id)).map((entry) => entry.name),
      ['a.txt'],
    );
    delete child.attachments[SOURCE];
    assert.strictEqual((await merge(child, { into: parent })).blobs, 1, 'the same merge again goes through');
  });

  it('should keep the bytes it copies from a sweep of either side while the fork runs', async (t) => {
    const parent = await openAt(t);
    const { sid: id } = await parent.Post.insert({ n: 1 });
    await parent.attachments.put(id, 'old.txt', 'one');
    const at = parent.log.lastEventId;
    await parent.attachments.put(id, 'old.txt', 'two');
    // The fork of the past reads a blob no live record names: a sweep that comes as it is read leaves it.
    const lent = parent.attachments[SOURCE];
    const swept = [];
    const read = async (digest) => {
      const reading = await lent.read(digest);
      swept.push((await parent.attachments.sweep()).removed);
      return reading;
    };
    Object.defineProperty(parent.attachments, SOURCE, { value: { ...lent, read }, configurable: true });
    const child = await forkOf(t, parent, { from: { at } });
    assert.deepStrictEqual(swept, [0]);
    assert.strictEqual(await readOf(child, id, 'old.txt'), 'one');
  });

  it('should take its blobs away with the branch, and make one without the plugin on either side', async (t) => {
    const engine = memoryEngine();
    const parent = await openAt(t, { engine });
    const { sid: id } = await parent.Post.insert({ n: 1 });
    const a = await parent.attachments.put(id, 'a.txt', 'AAA');
    const child = await forkOf(t, parent);
    await drop(child);
    const left = await engine.open('draft', { logger: null });
    assert.deepStrictEqual(await left.blobs.list(), []);
    await left.close();
    assert.strictEqual(await readOf(parent, id, 'a.txt'), 'AAA');
    const bare = await forkOf(t, parent, { path: 'bare', plugins: [] });
    assert.deepStrictEqual((await branchInfo(bare)).missing, { count: 1, sample: [a.digest] });
    assert.strictEqual((await bare.Post.get(id)).n, 1);
    const plain = await openAt(t, MEDIA.memory(), { plugins: [] });
    await plain.Post.set('p', { n: 1 });
    const fork = await forkOf(t, plain, { path: 'plain' });
    assert.deepStrictEqual((await branchInfo(fork)).missing, NONE);
    assert.deepStrictEqual(await merge(fork, { into: plain }), {
      ops: 0,
      pages: 0,
      joined: false,
      blobs: 0,
      missing: [],
    });
  });
});
