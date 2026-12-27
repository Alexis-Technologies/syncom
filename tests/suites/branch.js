'use strict';

// Branches, against whichever half the caller builds: a fork stands at the
// parent (or at a tag of it) under a new identity, edits on either side
// merge both ways and reach the parent's peers, a compacted parent joins as
// state, signatures are required and met, a branch is dropped.

const { it } = require('node:test');
const { createMesh, settle } = require('../utils/mesh.js');
const { branch, merge, branchInfo, drop } = require('../../src/branch/branch.js');
const { prng } = require('../utils/mesh.js');
const { INVALID_ARGUMENT } = require('../utils/errors.js');
const { bare } = require('../utils/rows.js');

const dump = async (storage) => {
  const out = {};
  for (const id of await storage.list()) out[id] = await storage.get(id);
  return out;
};

const runBranchTests = (assert, createStorage, branchPath) => {
  it('should fork at the parent under a new identity and merge both ways', async (t2) => {
    const parent = await createStorage(t2, 'A', { schema: { entities: { Post: { index: ['n'] } } } });
    const post = await parent.Post.insert({ n: 1, title: 'a' });
    await parent.inc(post.sid, 'hits', 2);
    await parent.add(post.sid, 'tags', ['x']);
    await parent.splice(post.sid, 'body', 0, 0, 'hello');
    await parent.treeMove(post.sid, 'outline', 'r');
    const other = await parent.insert({ plain: true });
    const gone = await parent.insert({ doomed: true });
    await parent.delete(gone);
    const child = await branch(parent, {
      path: branchPath(t2, 'child'),
      schema: { entities: { Post: { index: ['n'] } } },
    });
    t2.after(() => child.close().catch(() => {}));
    assert.notStrictEqual(child.nodeId, parent.nodeId, 'a new identity');
    assert.deepStrictEqual(await dump(child), await dump(parent), 'the same records');
    assert.strictEqual(await child.get(gone), null);
    assert.deepStrictEqual(
      bare(await child.Post.select({ n: 1 }).fetch()),
      bare(await parent.Post.select({ n: 1 }).fetch()),
    );
    const info = await branchInfo(child);
    assert.strictEqual(info.parent, parent.nodeId);
    assert.deepStrictEqual(info.forkedAt.vector, parent.vector);
    assert.strictEqual(info.forkedAt.eventId, parent.log.lastEventId);
    assert.strictEqual(info.forkedAt.tag, null);
    assert.strictEqual(await branchInfo(parent), null);
    await assert.rejects(() => branch(parent, { path: child.path }), {
      code: 'ALX_ERR_BRANCH_EXISTS',
      path: child.path,
    });
    // Edits apart, merged both ways; a second merge has nothing to hand over.
    await child.Post.update(post.sid, { title: 'from the branch' });
    await child.inc(post.sid, 'hits', 1);
    await child.insert({ born: 'on the branch' });
    await parent.Post.update(post.sid, { n: 2 });
    await parent.push(post.sid, 'body', '!');
    await parent.delete(other);
    const up = await merge(child, { into: parent });
    assert.ok(up.ops >= 3 && up.joined === false, JSON.stringify(up));
    const down = await merge(parent, { into: child });
    assert.ok(down.ops >= 3 && down.joined === false, JSON.stringify(down));
    assert.deepStrictEqual(await dump(child), await dump(parent));
    assert.deepStrictEqual((await parent.get(post.sid)).hits, 3);
    assert.deepStrictEqual((await parent.get(post.sid)).title, 'from the branch');
    assert.strictEqual(await child.get(other), null);
    assert.deepStrictEqual(await merge(child, { into: parent }), {
      ops: 0,
      pages: 0,
      joined: false,
      blobs: 0,
      missing: [],
    });
    assert.deepStrictEqual(await merge(parent, { into: child }), {
      ops: 0,
      pages: 0,
      joined: false,
      blobs: 0,
      missing: [],
    });
    // A branch has a history and tags of its own.
    assert.ok((await child.history(post.sid)).versions.length > 0);
    await child.tag('on-branch');
    assert.strictEqual(await child.at('on-branch').has(post.sid), true);
    await assert.rejects(() => merge(parent, { into: parent }), INVALID_ARGUMENT);
    await assert.rejects(() => merge(parent, {}), INVALID_ARGUMENT);
    await assert.rejects(() => branch(parent, {}), INVALID_ARGUMENT);
    await assert.rejects(() => branch(parent, { path: 'x', from: 'v1' }), INVALID_ARGUMENT);
    await assert.rejects(() => branch({}, { path: 'x' }), INVALID_ARGUMENT);
    await assert.rejects(() => branchInfo({}), INVALID_ARGUMENT);
  });

  it('should fork from a tag at the tag, and deliver to the parent’s peers what the branch merges back', async (t2) => {
    const mesh = await createMesh(t2, ['A', 'B'], [['A', 'B']], createStorage);
    const parent = mesh.get('A');
    const peer = mesh.get('B');
    const id = await parent.insert({ n: 1 });
    const tag = await parent.tag('v1');
    await parent.update(id, { n: 2 });
    const late = await parent.insert({ late: true });
    await settle([parent, peer]);
    const child = await branch(parent, { path: branchPath(t2, 'tagged'), from: { tag: 'v1' } });
    t2.after(() => child.close().catch(() => {}));
    assert.deepStrictEqual(await child.get(id), { n: 1 }, 'as at the tag');
    assert.strictEqual(await child.get(late), null);
    const info = await branchInfo(child);
    assert.deepStrictEqual(
      [info.forkedAt.tag, info.forkedAt.eventId, info.forkedAt.vector],
      ['v1', tag.eventId, tag.vector],
    );
    // What the branch writes reaches the parent's peers through the parent.
    await child.update(id, { fromBranch: true });
    await merge(child, { into: parent });
    await settle([parent, peer]);
    assert.deepStrictEqual(await peer.get(id), { n: 2, fromBranch: true });
    // And the parent's present reaches the branch.
    await merge(parent, { into: child });
    assert.deepStrictEqual(await child.get(late), { late: true });
    assert.deepStrictEqual(await child.get(id), { n: 2, fromBranch: true });
  });

  it('should join a parent that compacted past the fork as state, signatures required and met', async (t2) => {
    const parent = await createStorage(t2, 'A', {
      sync: { log: { rollAfter: 1 }, retention: { ops: 4 }, signatures: 'require' },
    });
    const id = await parent.insert({ n: 0 });
    const child = await branch(parent, { path: branchPath(t2, 'compacted'), sync: { signatures: 'require' } });
    t2.after(() => child.close().catch(() => {}));
    for (let i = 1; i <= 8; i++) await parent.update(id, { n: i });
    assert.ok(parent.log.floor > 1, 'compacted');
    await child.update(id, { fromBranch: true });
    const result = await merge(parent, { into: child });
    assert.deepStrictEqual([result.joined, result.ops], [true, 0]);
    assert.ok(result.pages >= 1);
    assert.deepStrictEqual(
      await child.get(id),
      { n: 8, fromBranch: true },
      'the parent’s state joined, the branch’s edit kept',
    );
    // Back up: the branch's own ops are signed by its own key, and taken.
    const up = await merge(child, { into: parent });
    assert.ok(up.ops >= 1 && !up.joined);
    assert.deepStrictEqual(await parent.get(id), { n: 8, fromBranch: true });
    assert.deepStrictEqual(await merge(child, { into: parent }), {
      ops: 0,
      pages: 0,
      joined: false,
      blobs: 0,
      missing: [],
    });
  });

  it('should fork at a version where the parent stood, and refuse the fork once compaction passed it', async (t2) => {
    const parent = await createStorage(t2, 'A');
    const id = await parent.insert({ title: 'a', n: 1 });
    await parent.inc(id, 'hits', 2);
    await parent.splice(id, 'body', 0, 0, 'hello');
    await parent.treeMove(id, 'outline', 'r');
    const other = await parent.insert({ x: 1 });
    const mid = parent.log.lastEventId;
    const then = await parent.get(id);
    await parent.update(id, { title: 'b' });
    await parent.delete(other);
    await parent.push(id, 'body', '!');
    const later = await parent.insert({ born: 'later' });
    // The view: what was live then, as it read then.
    const view = parent.atVersion(mid);
    assert.strictEqual(view.eventId, mid);
    assert.deepStrictEqual(await view.list(), [id, other].sort());
    assert.deepStrictEqual(await view.get(id), then);
    assert.deepStrictEqual([await view.has(other), await view.has(later)], [true, false]);
    // The fork: the parent's state at the version, under a new identity; merges go both ways after.
    const child = await branch(parent, { path: branchPath(t2, 'at'), from: { at: mid } });
    t2.after(() => child.close().catch(() => {}));
    assert.deepStrictEqual(await child.get(id), then);
    assert.deepStrictEqual(await child.get(other), { x: 1 });
    assert.strictEqual(await child.get(later), null);
    const info = await branchInfo(child);
    assert.deepStrictEqual([info.forkedAt.eventId, info.forkedAt.tag, info.forkedAt.at], [mid, null, mid]);
    assert.deepStrictEqual(info.forkedAt.vector, view.vector);
    await child.update(id, { n: 2 });
    const up = await merge(child, { into: parent });
    assert.strictEqual(up.ops, 1);
    assert.deepStrictEqual(await parent.get(id), {
      title: 'b',
      n: 2,
      hits: 2,
      body: 'hello!',
      outline: [{ id: 'r', children: [] }],
    });
    const down = await merge(parent, { into: child });
    assert.ok(down.ops >= 3);
    assert.deepStrictEqual(await child.get(id), await parent.get(id));
    assert.strictEqual(await child.get(other), null, 'the delete reached the branch');
    // A stamp and a vector name a version too; a wrong `from` is a TypeError.
    const byStamp = await branch(parent, {
      path: branchPath(t2, 'stamp'),
      from: { at: then.hits === 2 ? Date.now() + 1000 : 0 },
    });
    t2.after(() => byStamp.close().catch(() => {}));
    assert.deepStrictEqual(await byStamp.get(id), await parent.get(id));
    await assert.rejects(() => branch(parent, { path: branchPath(t2, 'bad'), from: { nope: 1 } }), INVALID_ARGUMENT);
    await assert.rejects(() => branch(parent, { path: branchPath(t2, 'bad2'), from: { at: 'not an id' } }), {
      code: 'ALX_ERR_INVALID_VERSION',
    });
    // Compacted past the version: the fork is refused, nothing is left behind.
    const short = await createStorage(t2, 'S', { sync: { log: { rollAfter: 1 }, retention: { ops: 4 } } });
    const r = await short.insert({ n: 0 });
    const early = short.log.lastEventId;
    for (let i = 1; i <= 30; i++) await short.update(r, { n: i });
    await short.log.flush();
    assert.ok(short.log.floor > 1, 'compacted');
    await assert.rejects(() => branch(short, { path: branchPath(t2, 'gone'), from: { at: early } }), {
      code: 'ALX_ERR_HISTORY_GONE',
    });
    assert.strictEqual(await branchInfo(short), null);
  });

  it('should converge edits on both sides merged in random order, and remove the branch on drop()', async (t2) => {
    const parent = await createStorage(t2, 'A');
    const ids = [];
    for (let i = 0; i < 3; i++) ids.push(await parent.insert({ n: i }));
    const child = await branch(parent, { path: branchPath(t2, 'fuzz') });
    const random = prng(20261024);
    for (let step = 0; step < 40; step++) {
      const storage = random() < 0.5 ? parent : child;
      const id = ids[Math.floor(random() * ids.length)];
      const roll = random();
      try {
        if (roll < 0.3) await storage.update(id, { [`f${step % 3}`]: step });
        else if (roll < 0.5) await storage.inc(id, 'hits', 1);
        else if (roll < 0.65) await storage.add(id, 'tags', [`t${step % 4}`]);
        else if (roll < 0.75) await storage.remove(id, 'tags', [`t${step % 4}`]);
        else if (roll < 0.9) await storage.push(id, 'body', storage === parent ? 'p' : 'c');
        else await storage.delete(id);
      } catch (error) {
        if (!/not found/.test(error.message)) throw error;
      }
      if (step % 10 === 9) {
        if (random() < 0.5) await merge(child, { into: parent });
        else await merge(parent, { into: child });
      }
    }
    await merge(child, { into: parent });
    await merge(parent, { into: child });
    assert.deepStrictEqual(await dump(child), await dump(parent));
    // The blocks agree, not only what they read as.
    const metas = async (storage) =>
      (await storage.snapshot()).records.map((r) => [r.sid, r.meta.blocks ?? {}, r.meta.counters]);
    assert.deepStrictEqual(await metas(child), await metas(parent));
    const path = child.path;
    const { fsi } = child;
    await child.tag('kept');
    await drop(child);
    for (const dir of [
      '',
      'data',
      'log',
      'log/open',
      'index',
      'keys',
      'blockchain',
      'tags/kept/data',
      'tags/kept/index',
    ]) {
      const names = await fsi.list(dir === '' ? path : `${path}/${dir}`).catch(() => []);
      assert.deepStrictEqual(names, [], dir || 'root');
    }
    await assert.rejects(() => child.insert({ x: 1 }), { code: 'ALX_ERR_CLOSED' });
    await assert.rejects(() => drop({}), INVALID_ARGUMENT);
  });

  it('should take a branch alone in drop(): a storage with no branch.json is refused and keeps its files', async (t2) => {
    const parent = await createStorage(t2, 'A');
    const id = await parent.insert({ keep: true });
    await assert.rejects(() => drop(parent), { name: 'ArgumentError', message: /takes a branch/ });
    assert.deepStrictEqual(await parent.get(id), { keep: true }, 'still open, nothing removed');
    assert.ok((await parent.fsi.list(parent.path)).includes('node.json'));
  });

  it('should open a new directory in branch(): a path that holds files — another storage — is refused', async (t2) => {
    const parent = await createStorage(t2, 'A');
    await parent.insert({ p: 1 });
    const other = await createStorage(t2, 'B');
    const kept = await other.insert({ o: 1 });
    await other.close();
    await assert.rejects(() => branch(parent, { path: other.path }), {
      code: 'ALX_ERR_BRANCH_EXISTS',
      path: other.path,
    });
    const again = await createStorage(t2, 'B');
    assert.deepStrictEqual(await again.list(), [kept], 'the other storage is as it was');
    assert.strictEqual(again.nodeId, other.nodeId);
  });

  it('should leave nothing behind after a failed branch(): the next attempt starts clean', async (t2) => {
    const parent = await createStorage(t2, 'A');
    await parent.insert({ p: 1 });
    const path = branchPath(t2, 'aborted');
    await assert.rejects(() => branch(parent, { path, from: { tag: 'nope' } }), { code: 'ALX_ERR_TAG_NOT_FOUND' });
    let names = [];
    try {
      names = await parent.fsi.list(path);
    } catch {
      names = [];
    }
    assert.deepStrictEqual(names, [], 'no node.json, no lock, no log left');
    const child = await branch(parent, { path });
    t2.after(() => child.close().catch(() => {}));
    assert.notStrictEqual(child.nodeId, parent.nodeId);
    assert.deepStrictEqual(await child.list(), await parent.list());
  });

  it('should hand over every stream on a merge or join as state: a third node’s ops the parent compacted are never skipped', async (t2) => {
    const parent = await createStorage(t2, 'A', { sync: { log: { rollAfter: 1 }, retention: { ops: 2 } } });
    const third = await createStorage(t2, 'T');
    // The third node's ops reach the parent one page per op, as a feed
    // would deliver them, so the parent rolls and compacts as it goes.
    let sent = 0;
    const feed = async () => {
      const entries = third.log.since(undefined) ?? [];
      const page = JSON.parse(JSON.stringify(entries.slice(sent).map((entry) => entry.op)));
      sent = entries.length;
      await parent.applyRemote(page, { via: { url: null, node: third.nodeId } });
    };
    for (let i = 1; i <= 3; i++) {
      await third.set(`t${i}`, { v: i });
      await feed();
    }
    const child = await branch(parent, { path: branchPath(t2, 'third') });
    t2.after(() => child.close().catch(() => {}));
    for (let i = 4; i <= 14; i++) {
      await third.set(`t${i}`, { v: i });
      await feed();
    }
    assert.ok(parent.log.floor > 4, 'the parent compacted past what the branch holds of the third node');
    const result = await merge(parent, { into: child });
    assert.strictEqual(result.joined, true, 'joined as state, not fed gaps');
    assert.deepStrictEqual(await dump(child), await dump(parent));
    assert.deepStrictEqual(await merge(parent, { into: child }), {
      ops: 0,
      pages: 0,
      joined: false,
      blobs: 0,
      missing: [],
    });
  });
};

module.exports = { runBranchTests };
