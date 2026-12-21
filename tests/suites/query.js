'use strict';

// Queries through the storage, against whichever half the caller builds:
// cursors against a reference computed the slow way, the covered plan, the
// unique keys on both write paths, and watch().

const { it } = require('node:test');
const { memory } = require('../../src/memory/memory.js');
const { createMesh, settle, waitUntil } = require('../utils/mesh.js');
const { INVALID_ARGUMENT } = require('../utils/errors.js');
const { bare } = require('../utils/rows.js');
const { turn } = require('../utils/clock.js');

const counting = (fsi) => {
  let reads = 0;
  return {
    read: (dir, name) => {
      if (dir.endsWith('/data')) reads++;
      return fsi.read(dir, name);
    },
    write: (dir, name, content) => fsi.write(dir, name, content),
    exists: (dir, name) => fsi.exists(dir, name),
    remove: (dir, name) => fsi.remove(dir, name),
    list: (dir) => fsi.list(dir),
    create: (dir, name, content) => fsi.create(dir, name, content),
    dataReads: () => reads,
    reset: () => void (reads = 0),
  };
};

// -1, 0 or 1 as `a` sorts before, with or after `b`.
const compare = (a, b) => {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
};

const runQueryTests = (assert, createStorage) => {
  const schema = {
    entities: {
      Project: { index: ['orgId', 'kind'], unique: ['slug', ['orgId', 'name']] },
      Tag: {},
    },
  };

  it('should answer through a cursor what list()+get()+sort would, covered or not', async (t2) => {
    const fsi = counting(memory());
    const storage = await createStorage(t2, 'A', { fsi, schema, cache: { max: 50 } });
    const orgs = ['o0', 'o1', 'o2', 'o3', 'o4'];
    const all = [];
    for (let i = 0; i < 120; i++) {
      const data = {
        orgId: orgs[i % 5],
        kind: i % 3 === 0 ? 'lib' : 'app',
        name: `n${(i * 7) % 120}`,
        slug: `s${i}`,
        createdAt: 1000 + ((i * 13) % 50),
        stars: i % 4 === 0 ? [i] : [],
      };
      const { sid } = await storage.Project.insert(data);
      all.push({ sid, ...data, $type: 'Project' });
    }
    await storage.Tag.insert({ orgId: 'o1', name: 'not a project' });
    const reference = all
      .filter((row) => row.orgId === 'o1')
      // The one order a result has: the keys, then the sid.
      .sort((a, b) => compare(a.kind, b.kind) || b.createdAt - a.createdAt || (a.sid < b.sid ? -1 : 1))
      .slice(5, 15);
    const rows = await storage.Project.select({ orgId: 'o1' })
      .order('kind')
      .desc('createdAt')
      .limit(10)
      .offset(5)
      .fetch();
    assert.deepStrictEqual(bare(rows), reference);
    assert.strictEqual(await storage.Project.count({ orgId: 'o1' }), 24);
    assert.strictEqual(await storage.Project.count(), 120);
    assert.strictEqual(await storage.Tag.count({ orgId: 'o1' }), 1);
    // Covered: indexed fields only, with a projection — not one record read.
    fsi.reset();
    const covered = await storage.Project.select({ orgId: 'o1', kind: 'lib' })
      .order('kind')
      .projection(['orgId', 'kind'])
      .fetch();
    assert.strictEqual(covered.length, 8);
    assert.deepStrictEqual(Object.keys(bare(covered[0])), ['sid', 'orgId', 'kind']);
    assert.strictEqual(await storage.Project.select({ orgId: { $in: ['o1', 'o2'] } }).count(), 48);
    assert.strictEqual(fsi.dataReads(), 0, 'answered from the catalog');
    // Not covered: exactly the candidates are read (the cache holds 50).
    fsi.reset();
    const narrowed = await storage.Project.select({ orgId: 'o3', createdAt: { $gte: 1030 } }).fetch();
    assert.ok(narrowed.length > 0 && narrowed.length < 24);
    assert.ok(fsi.dataReads() <= 24, `read ${fsi.dataReads()} candidates, not 120`);
    assert.ok(narrowed.every((row) => row.orgId === 'o3' && row.createdAt >= 1030));
    // Ordered with a limit: only the best offset + limit rows are kept while
    // the candidates are read (in parallel, in candidate order); the page is
    // what a stable sort of every match would give — equal keys in candidate
    // order, which is sid order — for any limit and offset, either way.
    const byKind = (desc) => (a, b) => {
      const order = compare(a.kind, b.kind);
      return (desc ? -order : order) || (a.sid < b.sid ? -1 : 1);
    };
    const byId = [...all].sort((a, b) => (a.sid < b.sid ? -1 : 1));
    for (const [limit, offset, desc] of [
      [0, 0, false],
      [1, 0, false],
      [3, 2, true],
      [7, 0, false],
      [10, 5, true],
      [30, 10, false],
      [200, 0, true],
      [5, 200, false],
    ]) {
      const expected = [...byId]
        .sort(byKind(desc))
        .slice(offset, offset + limit)
        .map((row) => row.sid);
      const cursor = storage.Project.select({});
      const sorted = desc ? cursor.desc('kind') : cursor.order('kind');
      const got = (await sorted.limit(limit).offset(offset).fetch()).map((row) => row.sid);
      assert.deepStrictEqual(got, expected, `limit ${limit} offset ${offset} ${desc ? 'desc' : 'asc'}`);
    }
    // $and narrows to the posting lists of every branch: the candidates
    // read are the eight o1 libs, not the 24 of o1 or the 120 of all.
    fsi.reset();
    const both = await storage.Project.select({ $and: [{ orgId: 'o1' }, { kind: 'lib' }, { createdAt: { $gte: 0 } }] })
      .order('createdAt')
      .fetch();
    assert.strictEqual(both.length, 8);
    assert.ok(fsi.dataReads() <= 8, `read ${fsi.dataReads()} candidates, not 24 or 120`);
    // The operators and the rest of the cursor.
    assert.deepStrictEqual(
      (
        await storage.Project.select({ $or: [{ slug: 's1' }, { slug: 's2' }] })
          .order('slug')
          .fetch()
      ).map((r) => r.slug),
      ['s1', 's2'],
    );
    assert.strictEqual(await storage.Project.count({ stars: { $exists: true }, 'stars.0': { $exists: true } }), 30);
    assert.strictEqual(await storage.Project.count({ name: { $regex: '^n1\\d$' } }), 10);
    assert.strictEqual(await storage.Project.count({ stars: 4 }), 1, 'an array field holds the value');
    const filtered = await storage.Project.select({ orgId: 'o0' })
      .filter((row) => row.createdAt % 2 === 0)
      .fetch();
    assert.ok(filtered.length > 0 && filtered.every((row) => row.createdAt % 2 === 0));
    const one = await storage.Project.select({ slug: 's7' }).one();
    assert.strictEqual(one.sid, all[7].sid);
    assert.strictEqual(await storage.Project.select({ slug: 'nope' }).one(), null);
    const iterated = [];
    for await (const row of storage.Project.select({ orgId: 'o4' }).order('name').limit(3)) iterated.push(row.name);
    assert.strictEqual(iterated.length, 3);
    assert.throws(() => storage.Project.select({ orgId: { $nope: 1 } }), { name: 'ArgumentError' });
    // Deleted records are out, and records outside the collection; a sealed record is read whole at the key
    // holder and counted like the rest, the plain rows answered from the index as before.
    await storage.delete(all[0].sid);
    await storage.insert({ orgId: 'o0', $type: 'Project', sealed: true }, { encrypted: true });
    assert.strictEqual(await storage.Project.count({ orgId: 'o0' }), 24, 'the sealed record counts at the key holder');
    assert.strictEqual(await storage.Project.count({ orgId: 'o1' }), 24, 'and only where it matches');
    assert.strictEqual(await storage.Project.count(), 120);
  });

  it('should narrow an indexed array field by element — a set, or any array', async (t2) => {
    const fsi = counting(memory());
    const storage = await createStorage(t2, 'A', { fsi, schema: { entities: { Issue: { index: ['tags'] } } } });
    const ids = [];
    for (let i = 0; i < 30; i++) {
      const { sid: id } = await storage.Issue.insert({ n: i });
      ids.push(id);
      if (i % 3 === 0) await storage.add(id, 'tags', ['bug', `t${i}`]);
      else if (i % 3 === 1) await storage.update(id, { tags: ['ui'] });
      else await storage.push(id, 'tags', ['list', `t${i}`]);
    }
    fsi.reset();
    assert.strictEqual(await storage.Issue.count({ tags: 'bug' }), 10, 'a set');
    assert.strictEqual(await storage.Issue.count({ tags: 'ui' }), 10, 'a register holding an array');
    assert.strictEqual(await storage.Issue.count({ tags: 'list' }), 10, 'a list');
    assert.strictEqual(fsi.dataReads(), 0, 'covered: the catalog answers');
    assert.strictEqual(await storage.Issue.count({ tags: ['bug', 't0'] }), 1, 'an array value matches whole');
    assert.strictEqual(await storage.Issue.count({ tags: ['bug'] }), 0);
    assert.strictEqual(await storage.Issue.count({ tags: { $in: ['t3', 't6', 'nope'] } }), 2);
    fsi.reset();
    const rows = await storage.Issue.select({ tags: 'bug' }).fetch();
    assert.strictEqual(rows.length, 10);
    assert.ok(fsi.dataReads() <= 10, `read ${fsi.dataReads()} candidates, not 30`);
    // A remove drops the element's posting, and watch() hears it.
    const seen = [];
    const stop = storage.Issue.select({ tags: 't0' }).watch((found) => seen.push(found.length));
    await turn(5);
    await storage.remove(ids[0], 'tags', ['t0']);
    await turn(5);
    stop();
    assert.deepStrictEqual(seen, [1, 0]);
    assert.strictEqual(await storage.Issue.count({ tags: 'bug' }), 10, 'bug is still on it');
    assert.strictEqual(await storage.Issue.count({ tags: 't0' }), 0);
  });

  it('should refuse unique keys locally, and report them when a peer’s op leaves two on one', async (t2) => {
    const mesh = await createMesh(t2, ['A', 'B'], [['A', 'B']], createStorage, {
      nodes: { A: { schema }, B: { schema } },
    });
    const [a, b] = ['A', 'B'].map((name) => mesh.get(name));
    await waitUntil(() => a.sync.peers()[0]?.subscribed);
    const first = await a.Project.insert({ orgId: 'o', name: 'n', slug: 's' });
    const error = await a.Project.insert({ orgId: 'o', name: 'other', slug: 's' }).catch((e) => e);
    assert.strictEqual(error.name, 'ValidationError');
    assert.strictEqual(error.entity, 'Project');
    assert.deepStrictEqual(error.issues, [
      { path: ['slug'], message: `is not unique (held by ${first.sid})`, code: 'unique', conflict: first.sid },
    ]);
    const composite = await a.Project.insert({ orgId: 'o', name: 'n', slug: 'other' }).catch((e) => e);
    assert.deepStrictEqual(composite.issues[0].path, ['orgId', 'name']);
    assert.strictEqual(composite.issues[0].conflict, first.sid);
    const second = await a.Project.insert({ orgId: 'o', name: 'm', slug: 't' });
    await assert.rejects(() => a.Project.update(second.sid, { slug: 's' }), {
      name: 'ValidationError',
      code: 'ALX_ERR_VALIDATION_FAILED',
    });
    await a.Project.update(first.sid, { slug: 's' });
    assert.strictEqual(a.log.length, 3, 'the same key on the same record is fine');
    await a.delete(first.sid);
    await a.Project.update(second.sid, { slug: 's' });
    assert.deepStrictEqual(
      (await a.Project.select({ slug: 's' }).fetch()).map((r) => r.sid),
      [second.sid],
    );
    await settle([a, b]);
    // Two nodes, one key, concurrently: both records exist on both nodes,
    // each node reports the conflict for the op it received.
    const conflicts = { A: [], B: [] };
    a.on('conflict', (event) => conflicts.A.push(event));
    b.on('conflict', (event) => conflicts.B.push(event));
    await a.sync.enableNode('mem://B', false);
    const fromA = await a.Project.insert({ orgId: 'o', name: 'dup', slug: 'u' });
    const fromB = await b.Project.insert({ orgId: 'o', name: 'dup', slug: 'u' });
    await a.sync.enableNode('mem://B', true);
    await settle([a, b]);
    for (const storage of [a, b]) {
      const held = (await storage.Project.select({ slug: 'u' }).fetch()).map((r) => r.sid).sort();
      assert.deepStrictEqual(held, [fromA.sid, fromB.sid].sort(), 'both kept');
    }
    assert.deepStrictEqual(
      conflicts.A.map((e) => [e.kind, e.entity, e.fields, e.sid, e.other, e.op.origin]).sort(),
      [
        ['unique', 'Project', ['orgId', 'name'], fromB.sid, fromA.sid, b.nodeId],
        ['unique', 'Project', ['slug'], fromB.sid, fromA.sid, b.nodeId],
      ].sort(),
    );
    assert.strictEqual(conflicts.B.length, 2);
    // The application resolves it; the catalog follows.
    await b.delete(fromB.sid);
    await settle([a, b]);
    assert.deepStrictEqual(
      (await a.Project.select({ slug: 'u' }).fetch()).map((r) => r.sid),
      [fromA.sid],
    );
    assert.deepStrictEqual(a.sync.peers().length, 1);
    // A reopen restores the keys from the persisted catalog.
    await b.close();
    const reopened = await createStorage(t2, 'B', { schema });
    await assert.rejects(() => reopened.Project.insert({ orgId: 'x', name: 'x', slug: 'u' }), {
      name: 'ValidationError',
    });
  });

  it('should deliver in a live run a row that stayed as the copy it delivered before, and only the changed row anew', async (t2) => {
    const storage = await createStorage(t2, 'I', { schema });
    const made = [];
    for (let i = 0; i < 3; i++) {
      made.push(await storage.Project.insert({ orgId: 'o', name: `n${i}`, slug: `s${i}`, n: i }));
    }
    const calls = [];
    const stop = storage.Project.select({ orgId: 'o' })
      .order('n')
      .projection(['name', 'n'])
      .watch((rows) => calls.push(rows));
    await turn(5);
    assert.strictEqual(calls.length, 1);
    await storage.Project.update(made[1].sid, { name: 'changed' });
    await turn(5);
    assert.strictEqual(calls.length, 2);
    const [before, after] = calls;
    assert.notStrictEqual(before, after, 'a new array');
    assert.strictEqual(after[0], before[0], 'a row that stayed: the very object');
    assert.strictEqual(after[2], before[2]);
    assert.notStrictEqual(after[1], before[1], 'the row that changed: a new copy');
    assert.deepStrictEqual(bare(after[1]), { sid: made[1].sid, name: 'changed', n: 1 });
    // A write that leaves a projected row as it was: no emit; one that moves a row: the same copies, placed again.
    await storage.Project.update(made[0].sid, { note: 'dropped by the projection' });
    await turn(5);
    assert.strictEqual(calls.length, 2);
    await storage.Project.update(made[2].sid, { n: -1 });
    await turn(5);
    const moved = calls[2];
    assert.deepStrictEqual(
      moved.map((row) => row.name),
      ['n2', 'n0', 'changed'],
    );
    assert.strictEqual(moved[1], after[0]);
    assert.strictEqual(moved[2], after[1]);
    // A late subscriber hears the same copies.
    const late = [];
    const stopLate = storage.Project.select({ orgId: 'o' })
      .order('n')
      .projection(['name', 'n'])
      .watch((rows) => late.push(rows));
    await turn(5);
    assert.strictEqual(late[0][0], moved[0]);
    stop();
    stopLate();
  });

  it("should contain an onError that throws and an advisor that throws: logged, never the caller's", async (t2) => {
    const logged = [];
    const logger = {
      warn: (entry) => logged.push([entry.event, entry.name ?? null, entry.err?.message]),
      info() {},
      debug() {},
      error() {},
    };
    const storage = await createStorage(t2, 'A', { schema, logger });
    await storage.Project.insert({ orgId: 'o', name: 'a', slug: 'a', n: 1 });
    const bad = storage.Project.select({ orgId: 'o' }).filter(() => {
      throw new Error('bad filter');
    });
    const stop = bad.watch(() => {}, {
      onError: () => {
        throw new Error('worse');
      },
    });
    await turn(5);
    stop();
    assert.deepStrictEqual(logged, [['watch.error', null, 'worse']]);
    logged.length = 0;
    const { SOURCE } = require('../../src/symbols.js');
    const off = storage[SOURCE].advise(() => {
      throw new Error('advice');
    });
    assert.strictEqual((await storage.Project.select({ orgId: 'o' }).fetch()).length, 1, 'the cursor runs');
    off();
    assert.deepStrictEqual(logged, [['listener.error', 'advise', 'advice']]);
  });

  it('should give the rows now through watch(), and again after each change of the collection, coalesced', async (t2) => {
    const storage = await createStorage(t2, 'A', { schema });
    const first = await storage.Project.insert({ orgId: 'o', name: 'a', slug: 'a', n: 1 });
    const calls = [];
    const stop = storage.Project.select({ orgId: 'o' })
      .order('name')
      .watch((rows) => calls.push(rows.map((r) => r.name)));
    await turn(5);
    assert.deepStrictEqual(calls, [['a']], 'the initial run');
    const second = await storage.Project.insert({ orgId: 'o', name: 'b', slug: 'b' });
    await turn(5);
    assert.deepStrictEqual(calls.at(-1), ['a', 'b']);
    await storage.Project.update(first.sid, { name: 'c' });
    await turn(5);
    assert.deepStrictEqual(calls.at(-1), ['b', 'c']);
    await storage.Tag.insert({ name: 'tag' });
    await storage.insert({ loose: true });
    await turn(5);
    assert.strictEqual(calls.length, 3, 'another collection, or none, does not wake it');
    // A peer's batch of several ops is one run.
    const before = calls.length;
    await storage.applyRemote([
      {
        origin: 'peer',
        seq: 1,
        ts: Date.now() + 10_000,
        type: 'write',
        sid: 'p1',
        data: { orgId: 'o', name: 'd', slug: 'd', $type: 'Project' },
      },
      {
        origin: 'peer',
        seq: 2,
        ts: Date.now() + 10_001,
        type: 'write',
        sid: 'p2',
        data: { orgId: 'o', name: 'e', slug: 'e', $type: 'Project' },
      },
    ]);
    await turn(5);
    assert.deepStrictEqual(calls.at(-1), ['b', 'c', 'd', 'e']);
    assert.ok(calls.length - before <= 2, 'coalesced');
    await storage.delete(second.sid);
    await turn(5);
    assert.deepStrictEqual(calls.at(-1), ['c', 'd', 'e']);
    stop();
    await storage.Project.insert({ orgId: 'o', name: 'z', slug: 'z' });
    await turn(5);
    assert.deepStrictEqual(calls.at(-1), ['c', 'd', 'e'], 'silent after stop');
    // A failing run reaches onError, or the logger.
    const errors = [];
    const debug = [];
    const noisy = await createStorage(t2, 'N', { schema, logger: { warn: (entry) => debug.push(entry.event) } });
    await noisy.Project.insert({ orgId: 'o', name: 'a', slug: 'a' });
    const bad = noisy.Project.select().filter(() => {
      throw new Error('boom');
    });
    const stopBad = bad.watch(() => {}, { onError: (error) => errors.push(error.message) });
    await turn(5);
    assert.deepStrictEqual(errors, ['boom']);
    stopBad();
    const stopQuiet = bad.watch(() => {});
    await turn(5);
    assert.ok(debug.includes('watch.error'));
    stopQuiet();
    const stopThrowing = noisy.Project.select().watch(
      () => {
        throw new Error('listener');
      },
      { onError: (error) => errors.push(error.message) },
    );
    await turn(5);
    assert.deepStrictEqual(errors, ['boom', 'listener']);
    stopThrowing();
  });

  it('should read a live result after a change as a fresh run, and emit only when the rows changed (seeded)', async (t2) => {
    const fsi = counting(memory());
    const storage = await createStorage(t2, 'L', { fsi, schema, cache: { max: 1000 } });
    let seed = 7;
    const random = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
    const ids = [];
    for (let i = 0; i < 30; i++) {
      const { sid: id } = await storage.Project.insert({
        orgId: `o${i % 3}`,
        name: `n${i}`,
        slug: `s${i}`,
        n: i,
        k: i % 4,
      });
      ids.push(id);
    }
    // Covered and not, ordered and not, windowed and not, offset or not.
    const cursors = [
      storage.Project.select({ orgId: 'o1' }).order('n'),
      storage.Project.select({ orgId: 'o1' }).order('n').limit(4),
      storage.Project.select({ k: { $gte: 2 } })
        .desc('n')
        .limit(5)
        .offset(2),
      storage.Project.select({ orgId: 'o2', k: 1 }).projection(['orgId', 'k']),
      storage.Project.select({}).order('k').desc('n').limit(6),
      storage.Project.select({ n: { $lt: 20 } }),
      storage.Project.select({ orgId: { $in: ['o0', 'o2'] } })
        .filter((row) => row.n % 2 === 0)
        .order('n')
        .limit(3),
    ];
    const seen = cursors.map(() => []);
    const stops = cursors.map((cursor, i) => cursor.watch((rows) => seen[i].push(rows)));
    await turn(5);
    for (let step = 0; step < 120; step++) {
      const id = ids[Math.floor(random() * ids.length)];
      const roll = random();
      try {
        if (roll < 0.3) await storage.Project.update(id, { n: Math.floor(random() * 40) });
        else if (roll < 0.45) await storage.Project.update(id, { k: Math.floor(random() * 4) });
        else if (roll < 0.55) await storage.Project.update(id, { orgId: `o${Math.floor(random() * 3)}` });
        else if (roll < 0.65) await storage.Project.update(id, { note: step });
        else if (roll < 0.8) await storage.delete(id);
        else if (roll < 0.9) {
          await storage.set(id, {
            orgId: `o${step % 3}`,
            name: `r${step}`,
            slug: `s${id}`,
            n: step % 40,
            k: step % 4,
            $type: 'Project',
          });
        } else {
          const { sid: made } = await storage.Project.insert({
            orgId: `o${step % 3}`,
            name: `m${step}`,
            slug: `m${step}`,
            n: step % 40,
            k: step % 4,
          });
          ids.push(made);
        }
      } catch (error) {
        if (error.code !== 'ALX_ERR_NOT_FOUND') throw error;
      }
      await turn(5);
      for (let i = 0; i < cursors.length; i++) {
        const fresh = await cursors[i].fetch();
        assert.deepStrictEqual(seen[i].at(-1), fresh, `step ${step}, cursor ${i}`);
      }
    }
    // Distinct: two emissions in a row are never the same rows.
    for (let i = 0; i < cursors.length; i++) {
      for (let k = 1; k < seen[i].length; k++) {
        assert.notDeepStrictEqual(seen[i][k], seen[i][k - 1], `cursor ${i}, emission ${k}`);
      }
    }
    // A change outside the result emits nothing: a record of another collection, one the query does
    // not match — only the cursor over every record (k first, then n descending) hears the far one.
    const before = seen.map((list) => list.length);
    await storage.Tag.insert({ name: 'tag' });
    await storage.Project.insert({ orgId: 'o5', name: 'far', slug: 'far', n: 99, k: 0 });
    await turn(5);
    assert.deepStrictEqual(
      seen.map((list) => list.length),
      before.map((n, i) => (i === 4 ? n + 1 : n)),
    );
    for (const stop of stops) stop();
  });

  it('should move the count of watchCount() by one per change, without counting again', async (t2) => {
    const fsi = counting(memory());
    const storage = await createStorage(t2, 'C', { fsi, schema, cache: { max: 1000 } });
    const ids = [];
    for (let i = 0; i < 12; i++) {
      ids.push((await storage.Project.insert({ orgId: i % 2 ? 'a' : 'b', name: `n${i}`, slug: `s${i}`, n: i })).sid);
    }
    const counts = [];
    const covered = [];
    const stop = storage.Project.select({ orgId: 'a', n: { $gte: 5 } }).watchCount((n) => counts.push(n));
    const stopCovered = storage.Project.select({ orgId: 'a' }).watchCount((n) => covered.push(n));
    // The window does not apply to a count: every match is counted, from the first run on.
    const windowed = [];
    const stopWindowed = storage.Project.select({ orgId: 'a' })
      .order('n')
      .limit(2)
      .watchCount((n) => windowed.push(n));
    await turn(5);
    assert.deepStrictEqual(counts, [4]);
    assert.deepStrictEqual(covered, [6]);
    assert.deepStrictEqual(windowed, [6]);
    fsi.reset();
    await storage.Project.update(ids[1], { n: 50 });
    await turn(5);
    assert.deepStrictEqual(counts, [4, 5]);
    assert.ok(fsi.dataReads() <= 1, 'the record that changed, read once at most');
    await storage.Project.update(ids[1], { note: 'x' });
    await turn(5);
    assert.deepStrictEqual(counts, [4, 5], 'still in: no emission');
    await storage.delete(ids[7]);
    await storage.Project.insert({ orgId: 'a', name: 'new', slug: 'new', n: 9 });
    await turn(5);
    assert.deepStrictEqual(counts, [4, 5, 4, 5]);
    assert.deepStrictEqual(covered, [6, 5, 6]);
    assert.deepStrictEqual(windowed, [6, 5, 6], 'the window aside');
    assert.strictEqual(await storage.Project.count({ orgId: 'a', n: { $gte: 5 } }), 5);
    stop();
    stopCovered();
    stopWindowed();
    await storage.delete(ids[9]);
    await turn(5);
    assert.deepStrictEqual(counts, [4, 5, 4, 5], 'silent after stop');
  });

  it('should tell { f: undefined } from {} in a cached query', async (t2) => {
    const storage = await createStorage(t2, 'U', { fsi: memory(), schema });
    await storage.Project.insert({ orgId: 'o', name: 'owned', slug: 'a', n: 1, owner: 'x' });
    await storage.Project.insert({ orgId: 'o', name: 'loose', slug: 'b', n: 2 });
    // `{}` asks nothing; `{ owner: undefined }` asks for the field missing: two keys, two results — in either order.
    assert.strictEqual((await storage.Project.select({}).fetch()).length, 2);
    assert.deepStrictEqual(
      (await storage.Project.select({ owner: undefined }).fetch()).map((row) => row.name),
      ['loose'],
    );
    assert.deepStrictEqual(
      (await storage.Project.select({ orgId: 'o', owner: undefined }).fetch()).map((row) => row.name),
      ['loose'],
    );
    assert.strictEqual((await storage.Project.select({ orgId: 'o' }).fetch()).length, 2);
  });

  it('should share one live run between equal queries, and read from the cache a result the catalog has not moved since', async (t2) => {
    const fsi = counting(memory());
    // Two records cached at most: a run that reads records shows as reads of data/.
    const storage = await createStorage(t2, 'Q', { fsi, schema, cache: { max: 2 } });
    // Through the database: a Document (a collection's insert hands one out) would pin its entry.
    for (let i = 0; i < 10; i++) {
      await storage.insert({ orgId: 'o', name: `n${i}`, slug: `s${i}`, n: i, $type: 'Project' });
    }
    // A live run delivers in turns of the loop that are not this test's to count — over the browser halves a record
    // read cold is verified through Web Crypto, a turn of its own each, and a loaded machine stretches them — so each
    // step waits for the delivery it means, never for a time.
    const a = [];
    const b = [];
    const stopA = storage.Project.select({ orgId: 'o', n: { $gte: 3 } })
      .order('n')
      .limit(4)
      .watch((rows) => a.push(rows.length));
    await waitUntil(() => a.length === 1);
    fsi.reset();
    // The same query, built again: no run of its own — the rows as they are, at once.
    const stopB = storage.Project.select({ n: { $gte: 3 }, orgId: 'o' })
      .order('n')
      .limit(4)
      .watch((rows) => b.push(rows.length));
    await waitUntil(() => b.length === 1);
    assert.deepStrictEqual([a, b], [[4], [4]]);
    assert.strictEqual(fsi.dataReads(), 0, 'shared: nothing read for the second');
    // A fetch of the same key reads nothing while the run keeps its rows.
    const rows = await storage.Project.select({ orgId: 'o', n: { $gte: 3 } })
      .order('n')
      .limit(4)
      .fetch();
    assert.deepStrictEqual(
      rows.map((row) => row.n),
      [3, 4, 5, 6],
    );
    assert.strictEqual(fsi.dataReads(), 0, 'from the live run');
    await storage.Project.update(rows[0].sid, { n: 30 });
    await waitUntil(() => a.length >= 2 && b.length >= 2);
    assert.deepStrictEqual(
      [a, b],
      [
        [4, 4],
        [4, 4],
      ],
      'both heard it, once',
    );
    stopA();
    await storage.Project.update(rows[1].sid, { n: 31 });
    // One run tells every subscriber in one go: once the one left heard it, the one gone would have.
    await waitUntil(() => b.length >= 3);
    assert.deepStrictEqual([a.length, b.length], [2, 3], 'the run goes on for the one left');
    stopB();
    // Unobserved: the last rows stay in the cache while the catalog does not move.
    fsi.reset();
    const again = await storage.Project.select({ orgId: 'o', n: { $gte: 3 } })
      .order('n')
      .limit(4)
      .fetch();
    assert.deepStrictEqual(
      again.map((row) => row.n),
      [5, 6, 7, 8],
    );
    assert.strictEqual(fsi.dataReads(), 0, 'kept after the run stopped');
    await storage.Project.update(again[0].sid, { note: 'moved' });
    fsi.reset();
    const moved = await storage.Project.select({ orgId: 'o', n: { $gte: 3 } })
      .order('n')
      .limit(4)
      .fetch();
    assert.strictEqual(moved[0].note, 'moved', 'the catalog moved: read again');
    assert.ok(fsi.dataReads() > 0, 'read again');
    // A filter has no key: its own run every time.
    const filtered = storage.Project.select({ orgId: 'o' }).filter((row) => row.n > 3);
    await filtered.fetch();
    fsi.reset();
    await filtered.fetch();
    assert.ok(fsi.dataReads() > 0, 'uncached');
  });

  it('should keep a cached result past a write to another collection, and drop it past one of its own that no index saw', async (t2) => {
    const fsi = counting(memory());
    const storage = await createStorage(t2, 'G', { fsi, schema, cache: { max: 2 } });
    for (let i = 0; i < 6; i++) {
      await storage.insert({ orgId: 'o', name: `n${i}`, slug: `s${i}`, n: i, $type: 'Project' });
    }
    const cursor = storage.Project.select({ orgId: 'o' }).order('n');
    const first = await cursor.fetch();
    assert.strictEqual(first.length, 6);
    // Another collection moved: the result is as current as it was.
    await storage.insert({ label: 't1', $type: 'Tag' });
    await storage.Tag.update((await storage.Tag.select().one()).sid, { label: 't2' });
    fsi.reset();
    const again = await cursor.fetch();
    assert.deepStrictEqual(
      again.map((row) => row.n),
      first.map((row) => row.n),
    );
    assert.strictEqual(fsi.dataReads(), 0, 'another collection moved: the result stands');
    // Its own moved — in a field no index holds, so the row stayed as it was: read again all the same.
    await storage.Project.update(first[0].sid, { note: 'x' });
    fsi.reset();
    const moved = await cursor.fetch();
    assert.strictEqual(moved[0].note, 'x');
    assert.ok(fsi.dataReads() > 0, 'its own collection moved: read again');
    // Redefined: current as of the definition.
    fsi.reset();
    await cursor.fetch();
    assert.strictEqual(fsi.dataReads(), 0);
    storage.removeCollection('Project');
    await storage.addCollections({ Project: { index: ['n'] } });
    fsi.reset();
    assert.strictEqual((await cursor.fetch()).length, 6);
    assert.ok(fsi.dataReads() > 0, 'defined again: read again');
  });
  it('should visit every row once through page() and after() under inserts that land between the pages', async (t2) => {
    const storage = await createStorage(t2, 'P', { schema });
    const ids = [];
    for (let i = 0; i < 23; i++) {
      ids.push((await storage.Project.insert({ orgId: 'o', name: `n${i}`, slug: `s${i}`, n: i % 5, k: i })).sid);
    }
    // Ties on n are broken by the sid: every row once, in one order.
    const cursor = storage.Project.select({ orgId: 'o' }).order('n').limit(4);
    const seen = [];
    let page = await cursor.page();
    let pages = 1;
    while (page.next !== null) {
      seen.push(...page.rows.map((row) => row.sid));
      // A row that sorts before the edge is not seen; one after it is, once.
      if (pages === 2) {
        await storage.Project.insert({ orgId: 'o', name: 'before', slug: 'before', n: 0, k: 100 });
        await storage.Project.insert({ orgId: 'o', name: 'late', slug: 'late', n: 4, k: 101 });
        ids.push('late');
      }
      page = await cursor.after(page.next).page();
      pages++;
    }
    seen.push(...page.rows.map((row) => row.sid));
    assert.strictEqual(new Set(seen).size, seen.length, 'no row twice');
    assert.strictEqual(seen.length, 24, 'every row that was there, and the one that came after the edge');
    assert.ok(pages >= 6);
    const late = await storage.Project.select({ slug: 'late' }).one();
    assert.ok(seen.includes(late.sid));
    // `stream()` walks the result in pages, the window honoured; `for await` is a stream.
    const walked = [];
    for await (const row of storage.Project.select({ orgId: 'o' }).order('n').stream({ batch: 4 })) {
      walked.push(row.sid);
    }
    const whole = (await storage.Project.select({ orgId: 'o' }).order('n').fetch()).map((row) => row.sid);
    assert.deepStrictEqual(walked, whole);
    const four = [];
    for await (const row of cursor) four.push(row.sid);
    assert.deepStrictEqual(four, whole.slice(0, 4), 'the limit holds');
    const windowed = [];
    for await (const row of storage.Project.select({ orgId: 'o' }).order('n').offset(3).limit(7).stream({ batch: 2 })) {
      windowed.push(row.sid);
    }
    assert.deepStrictEqual(windowed, whole.slice(3, 10));
    await assert.rejects(async () => {
      for await (const row of cursor.stream({ batch: 0 })) void row;
    }, TypeError);
    // Without a limit: one page, no next; offset applies to the first page only.
    const only = await storage.Project.select({ orgId: 'o' }).order('n').page();
    assert.strictEqual(only.next, null);
    assert.strictEqual(only.rows.length, 25);
    const offset = await storage.Project.select({ orgId: 'o' }).order('n').limit(3).offset(2).page();
    assert.deepStrictEqual(
      offset.rows.map((row) => row.sid),
      whole.slice(2, 5),
    );
    const following = await storage.Project.select({ orgId: 'o' })
      .order('n')
      .limit(3)
      .offset(2)
      .after(offset.next)
      .page();
    assert.deepStrictEqual(
      following.rows.map((row) => row.sid),
      whole.slice(5, 8),
      'offset does not apply after an edge',
    );
    // Unordered: by sid.
    const byId = await storage.Project.select({ orgId: 'o' }).limit(10).page();
    assert.deepStrictEqual(
      byId.rows.map((row) => row.sid),
      [...whole].sort().slice(0, 10),
    );
    const rest = await storage.Project.select({ orgId: 'o' }).limit(100).after(byId.next).page();
    assert.deepStrictEqual(
      rest.rows.map((row) => row.sid),
      [...whole].sort().slice(10),
    );
    assert.strictEqual(rest.next, null);
    assert.throws(() => cursor.after({ keys: [], sid: 'x' }), INVALID_ARGUMENT);
    assert.throws(() => cursor.after('x'), INVALID_ARGUMENT);
  });

  it('should group the matches by a field through distinct() and countBy(), in the sort order, and rank by distance through nearest()', async (t2) => {
    const fsi = counting(memory());
    const storage = await createStorage(t2, 'D', { fsi, schema, cache: { max: 2 } });
    for (let i = 0; i < 12; i++) {
      await storage.insert({
        orgId: `o${i % 3}`,
        kind: i % 2 ? 'lib' : 'app',
        name: `n${i}`,
        slug: `s${i}`,
        n: i % 4,
        v: [i, 12 - i],
        $type: 'Project',
      });
    }
    await storage.insert({ orgId: 'o0', name: 'none', slug: 'none', $type: 'Project' });
    // An indexed field under a covered query: from the catalog, no record read.
    fsi.reset();
    assert.deepStrictEqual(
      await storage.Project.distinct('kind'),
      [null, 'app', 'lib'],
      'a record without the field: null',
    );
    assert.deepStrictEqual(await storage.Project.distinct('orgId', { kind: 'lib' }), ['o0', 'o1', 'o2']);
    assert.strictEqual(fsi.dataReads(), 0, 'from the catalog');
    assert.deepStrictEqual(await storage.Project.countBy('orgId'), [
      { value: 'o0', count: 5 },
      { value: 'o1', count: 4 },
      { value: 'o2', count: 4 },
    ]);
    // A field the catalog does not hold: the records read; a record without the field groups under null.
    assert.deepStrictEqual(await storage.Project.distinct('n'), [null, 0, 1, 2, 3]);
    assert.deepStrictEqual(await storage.Project.select({ orgId: 'o1' }).countBy('n'), [
      { value: 0, count: 1 },
      { value: 1, count: 1 },
      { value: 2, count: 1 },
      { value: 3, count: 1 },
    ]);
    // An array field groups by the whole array.
    assert.strictEqual((await storage.Project.distinct('v')).length, 13, 'twelve arrays, and null');
    await assert.rejects(storage.Project.select().distinct(''), INVALID_ARGUMENT);
    // Nearest by cosine, by euclidean, by a function; k best, nearest first; a row without a vector is skipped.
    await assert.rejects(storage.Project.select().nearest('v', [1, 11], 1001), /k of at most 1000/);
    await assert.rejects(storage.Project.select().nearest('v', new Array(4097).fill(1), 1), /1 to 4096/);
    const nearest = await storage.Project.select().nearest('v', [1, 11], 3);
    assert.deepStrictEqual(
      nearest.map(({ row }) => row.name),
      ['n1', 'n0', 'n2'],
    );
    assert.ok(nearest[0].distance <= nearest[1].distance && nearest[1].distance <= nearest[2].distance);
    assert.deepStrictEqual(
      (await storage.Project.select({ kind: 'app' }).nearest('v', [4.5, 7.5], 2, { distance: 'euclidean' })).map(
        ({ row }) => row.name,
      ),
      ['n4', 'n6'],
    );
    const farthest = (a, b) => -Math.abs(a[0] - b[0]);
    assert.deepStrictEqual(
      (await storage.Project.select().nearest('v', [0, 0], 1, { distance: farthest }))[0].row.name,
      'n11',
    );
    assert.deepStrictEqual(await storage.Project.select().nearest('v', [1, 2, 3], 2), [], 'no vector of that length');
    assert.deepStrictEqual(
      bare((await storage.Project.select().projection(['name']).nearest('v', [0, 12], 1))[0].row),
      {
        sid: (await storage.Project.select({ name: 'n0' }).one()).sid,
        name: 'n0',
      },
    );
    await assert.rejects(storage.Project.select().nearest('v', [1, 'x'], 1), INVALID_ARGUMENT);
    await assert.rejects(storage.Project.select().nearest('v', [1], 1, { distance: 'nope' }), INVALID_ARGUMENT);
    await assert.rejects(storage.Project.select().nearest('v', [1], -1), INVALID_ARGUMENT);
  });

  it('should read offset + limit records and no more through an ordered, limited cursor over an index; explain() names the index', async (t2) => {
    const fsi = counting(memory());
    const compound = { entities: { Task: { index: ['boardId', ['boardId', 'rank'], ['boardId', 'done', 'rank']] } } };
    const storage = await createStorage(t2, 'X', { fsi, schema: compound, cache: { max: 2 } });
    const all = [];
    for (let i = 0; i < 60; i++) {
      const data = { boardId: `b${i % 3}`, rank: (i * 7) % 60, done: i % 4 === 0, title: `t${i}` };
      const sid = await storage.insert({ ...data, $type: 'Task' });
      all.push({ sid, ...data, $type: 'Task' });
    }
    const byRank = (a, b) => a.rank - b.rank || (a.sid < b.sid ? -1 : 1);
    const reference = all.filter((row) => row.boardId === 'b1' && row.rank >= 10).sort(byRank);
    const cursor = storage.Task.select({ boardId: 'b1', rank: { $gte: 10 } })
      .order('rank')
      .limit(4)
      .offset(3);
    assert.deepStrictEqual(cursor.explain(), {
      scan: 'index',
      index: ['boardId', 'rank'],
      prefix: ['b1'],
      range: { field: 'rank', lower: { value: 10, inclusive: true }, upper: null },
      in: null,
      desc: false,
      sortedByIndex: true,
      covered: false,
      residual: false,
      narrow: [],
      estimate: 7,
      sealed: 0,
      uses: { equalities: ['boardId'], ranges: ['rank'], order: ['rank'] },
    });
    fsi.reset();
    const rows = await cursor.fetch();
    assert.deepStrictEqual(bare(rows), reference.slice(3, 7));
    assert.strictEqual(fsi.dataReads(), 7, 'offset + limit records, not the board');
    // Backwards, a bounded range, a three-field key.
    const back = storage.Task.select({ boardId: 'b1', rank: { $gt: 10, $lte: 40 } })
      .desc('rank')
      .limit(2);
    assert.strictEqual(back.explain().desc, true);
    assert.deepStrictEqual(
      bare(await back.fetch()),
      [...reference]
        .filter((row) => row.rank > 10 && row.rank <= 40)
        .sort(byRank)
        .reverse()
        .slice(0, 2),
    );
    const three = storage.Task.select({ boardId: 'b2', done: true }).order('rank');
    assert.deepStrictEqual(three.explain().index, ['boardId', 'done', 'rank']);
    assert.deepStrictEqual(
      (await three.fetch()).map((row) => row.rank),
      all
        .filter((row) => row.boardId === 'b2' && row.done)
        .sort(byRank)
        .map((row) => row.rank),
    );
    // A sort the index cannot serve: read by the prefix, sorted after — the oracle's order still.
    const resorted = storage.Task.select({ boardId: 'b0' }).order('title').limit(5);
    const made = resorted.explain();
    assert.strictEqual(made.scan, 'index');
    assert.strictEqual(made.sortedByIndex, false);
    assert.deepStrictEqual(
      (await resorted.fetch()).map((row) => row.title),
      all
        .filter((row) => row.boardId === 'b0')
        .map((row) => row.title)
        .sort()
        .slice(0, 5),
    );
    // A field with no index at all: the collection; an equality on an indexed one: the posting lists.
    assert.strictEqual(storage.Task.select({ title: 't1' }).explain().scan, 'collection');
    assert.strictEqual(
      storage.Task.select({ boardId: 'b0', $or: [{ done: true }, { rank: 1 }] }).explain().scan,
      'index',
    );
    // A `$in` on the index's first field: the index, one sub-scan per value.
    const listed = storage.Task.select({ boardId: { $in: ['b0', 'b1'] } }).explain();
    assert.strictEqual(listed.scan, 'index');
    assert.deepStrictEqual(listed.in, { field: 'boardId', values: ['b0', 'b1'] });
    assert.strictEqual(storage.Task.select({ title: { $in: ['t1', 't2'] } }).explain().scan, 'collection');
    // A live query over the index stays a fresh run — waited for by its deliveries, never for a time (above).
    const seen = [];
    const stop = cursor.watch((page) => seen.push(page));
    await waitUntil(() => seen.length === 1);
    await storage.Task.update(reference[4].sid, { rank: 11 });
    await waitUntil(() => seen.length >= 2);
    assert.strictEqual(seen.length, 2, 'once');
    assert.deepStrictEqual(seen.at(-1), await cursor.fetch());
    stop();
    // The plan is a copy.
    const copy = cursor.explain();
    copy.index.push('x');
    assert.deepStrictEqual(cursor.explain().index, ['boardId', 'rank']);
  });

  it('should give the first rows by id for an unordered limit over an index range, as a run of every candidate gives', async (t2) => {
    const compound = { entities: { Task: { index: [['boardId', 'rank']] } } };
    const storage = await createStorage(t2, 'W', { fsi: memory(), schema: compound });
    for (let i = 0; i < 40; i++) await storage.insert({ boardId: `b${i % 2}`, rank: (i * 7) % 40, $type: 'Task' });
    const cursor = storage.Task.select({ boardId: 'b1', rank: { $gte: 10 } });
    assert.strictEqual(cursor.explain().sortedByIndex, false, 'a range: not a whole key, so not in sid order');
    const every = await cursor.fetch();
    const ids = every.map((row) => row.sid);
    assert.deepStrictEqual(ids, ids.slice().sort(), 'the result without keys: by sid');
    assert.deepStrictEqual(await cursor.limit(3).fetch(), every.slice(0, 3));
    assert.deepStrictEqual(await cursor.offset(2).limit(3).fetch(), every.slice(2, 5));
    assert.deepStrictEqual(await cursor.one(), every[0]);
    // A whole-key match comes in sid order already.
    assert.strictEqual(storage.Task.select({ boardId: 'b0', rank: 7 }).explain().sortedByIndex, true);
  });

  it('should seek the index for a page after an edge: the page’s rows are read and no more', async (t2) => {
    const fsi = counting(memory());
    const compound = { entities: { Task: { index: [['boardId', 'rank'], 'title'] } } };
    const storage = await createStorage(t2, 'K', { fsi, schema: compound, cache: { max: 2 } });
    const all = [];
    for (let i = 0; i < 60; i++) {
      const data = { boardId: 'b', rank: (i * 7) % 20, title: `t${String(i).padStart(2, '0')}`, $type: 'Task' };
      all.push({ ...data, sid: await storage.insert(data) });
    }
    const byRank = (a, b) => a.rank - b.rank || (a.sid < b.sid ? -1 : 1);
    // Forward: each page reads its rows, no more — the whole stream reads every row once.
    fsi.reset();
    const walked = [];
    for await (const row of storage.Task.select({ boardId: 'b' }).order('rank').stream({ batch: 7 })) walked.push(row);
    assert.deepStrictEqual(bare(walked), all.slice().sort(byRank));
    // Each row read once over the stream (two of them from the cache, which holds two): never once a page.
    const once = (reads, n) => reads <= n && reads >= n - 2;
    assert.ok(once(fsi.dataReads(), 60), `each row read once over the stream (${fsi.dataReads()})`);
    // Backward too: the rest of the edge's group first, then the groups below.
    fsi.reset();
    const back = [];
    for await (const row of storage.Task.select({ boardId: 'b' }).desc('rank').stream({ batch: 4 })) back.push(row);
    const descending = all.slice().sort((a, b) => b.rank - a.rank || (a.sid < b.sid ? -1 : 1));
    assert.deepStrictEqual(bare(back), descending);
    assert.ok(once(fsi.dataReads(), 60), `backwards too (${fsi.dataReads()})`);
    // One page after an edge: `limit` records read, not the rows before the edge.
    const first = await storage.Task.select({ boardId: 'b' }).order('rank').limit(5).page();
    fsi.reset();
    const second = await storage.Task.select({ boardId: 'b' }).order('rank').limit(5).after(first.next).page();
    assert.deepStrictEqual(bare(second.rows), all.slice().sort(byRank).slice(5, 10));
    assert.ok(once(fsi.dataReads(), 5), `the page's rows, not the rows before the edge (${fsi.dataReads()})`);
    // Unordered: by sid, sought the same way over the index's sids.
    const byId = all.map((row) => row.sid).sort();
    const page = await storage.Task.select({ boardId: 'b', rank: { $gte: 5 } })
      .limit(10)
      .page();
    fsi.reset();
    const rest = await storage.Task.select({ boardId: 'b', rank: { $gte: 5 } })
      .limit(10)
      .after(page.next)
      .page();
    const matching = byId.filter((id) => all.find((row) => row.sid === id).rank >= 5);
    assert.deepStrictEqual(
      rest.rows.map((row) => row.sid),
      matching.slice(10, 20),
    );
    assert.ok(once(fsi.dataReads(), 10), `sought by sid (${fsi.dataReads()})`);
    // An order no index sorts: one run, handed out in batches — every row read once, not once a page.
    fsi.reset();
    const titles = [];
    for await (const row of storage.Task.select({ boardId: 'b' }).order('rank').order('title').stream({ batch: 5 })) {
      titles.push(row.sid);
    }
    assert.deepStrictEqual(
      titles,
      (await storage.Task.select({ boardId: 'b' }).order('rank').order('title').fetch()).map((row) => row.sid),
    );
    // One run for the stream; the fetch of the same key comes from the query cache.
    assert.ok(once(fsi.dataReads(), 60), `one run for the stream (${fsi.dataReads()})`);
  });

  it('should read no record for count() over a sorted index; a one-sided range holds its kind alone', async (t2) => {
    const fsi = counting(memory());
    const compound = { entities: { Task: { index: [['boardId', 'rank']] } } };
    const storage = await createStorage(t2, 'N', { fsi, schema: compound, cache: { max: 2 } });
    for (let i = 0; i < 40; i++) await storage.insert({ boardId: `b${i % 2}`, rank: i, $type: 'Task' });
    // Rows of another kind, and of none, under the same prefix: outside every range of numbers.
    await storage.insert({ boardId: 'b0', rank: 'ten', $type: 'Task' });
    await storage.insert({ boardId: 'b0', rank: true, $type: 'Task' });
    await storage.insert({ boardId: 'b0', $type: 'Task' });
    fsi.reset();
    assert.strictEqual(await storage.Task.select({ boardId: 'b0', rank: { $gte: 10 } }).count(), 15);
    assert.strictEqual(await storage.Task.select({ boardId: 'b0', rank: { $lt: 10 } }).count(), 5);
    assert.strictEqual(await storage.Task.select({ boardId: 'b1' }).count(), 20);
    assert.strictEqual(fsi.dataReads(), 0, 'the index answered');
    // The same rows a run gives — the kinds apart — ordered by the index with an open side too.
    assert.deepStrictEqual(
      (
        await storage.Task.select({ boardId: 'b0', rank: { $lt: 10 } })
          .order('rank')
          .fetch()
      ).map((row) => row.rank),
      [0, 2, 4, 6, 8],
    );
    assert.deepStrictEqual(
      (
        await storage.Task.select({ boardId: 'b0', rank: { $gte: 30 } })
          .desc('rank')
          .limit(3)
          .fetch()
      ).map((row) => row.rank),
      [38, 36, 34],
    );
    assert.strictEqual(
      await storage.Task.select({ boardId: 'b0', rank: { $gte: 'a' } }).count(),
      1,
      'the string alone',
    );
    // A residual conjunct, or a filter: the records are read.
    fsi.reset();
    assert.strictEqual(await storage.Task.select({ boardId: 'b0', rank: { $gte: 10 }, secret: true }).count(), 0);
    assert.ok(fsi.dataReads() > 0);
    // A sealed record under the prefix: the index never saw it, so it alone is read — and counted where it matches,
    // the plain rows from the index as before. Two writes after it leave it out of the cache of two.
    await storage.insert({ boardId: 'b0', rank: 3, secret: true, $type: 'Task' }, { encrypted: true });
    await storage.insert({ boardId: 'b1', rank: 100, $type: 'Task' });
    await storage.insert({ boardId: 'b1', rank: 101, $type: 'Task' });
    fsi.reset();
    assert.strictEqual(await storage.Task.select({ boardId: 'b0', rank: { $lt: 10 } }).count(), 6);
    assert.strictEqual(await storage.Task.select({ boardId: 'b0', rank: { $gte: 10 } }).count(), 15);
    assert.strictEqual(await storage.Task.select({ boardId: 'b1' }).count(), 22);
    const sealedReads = fsi.dataReads();
    assert.ok(sealedReads >= 1 && sealedReads <= 3, `the sealed record alone is read (${sealedReads} reads, not 40)`);
    assert.deepStrictEqual(
      (
        await storage.Task.select({ boardId: 'b0', rank: { $lt: 10 } })
          .order('rank')
          .fetch()
      ).map((row) => row.rank),
      [0, 2, 3, 4, 6, 8],
    );
  });

  it('should serve the prefix from an index with fields beyond the order’s keys, and sort after', async (t2) => {
    const compound = { entities: { Task: { index: [['boardId', 'done', 'rank']] } } };
    const storage = await createStorage(t2, 'Y', { fsi: memory(), schema: compound });
    const all = [];
    for (let i = 0; i < 30; i++) {
      const data = { boardId: 'b', done: i % 3 === 0, rank: (i * 7) % 30, $type: 'Task' };
      all.push({ ...data, sid: await storage.insert(data) });
    }
    const cursor = storage.Task.select({ boardId: 'b' }).order('done');
    const made = cursor.explain();
    assert.deepStrictEqual(made.index, ['boardId', 'done', 'rank']);
    assert.strictEqual(
      made.sortedByIndex,
      false,
      'rank lies beyond the order: equal done would come by rank, not by sid',
    );
    const byDone = (a, b) => {
      if (a.done !== b.done) return a.done ? 1 : -1;
      return a.sid < b.sid ? -1 : 1;
    };
    assert.deepStrictEqual(bare(await cursor.fetch()), all.slice().sort(byDone));
    // With the next key in the order too, the index serves the sort whole.
    const full = storage.Task.select({ boardId: 'b' }).order('done').order('rank');
    assert.strictEqual(full.explain().sortedByIndex, true);
    const byBoth = (a, b) => {
      if (a.done !== b.done) return a.done ? 1 : -1;
      return a.rank - b.rank || (a.sid < b.sid ? -1 : 1);
    };
    assert.deepStrictEqual(bare(await full.fetch()), all.slice().sort(byBoth));
  });

  it('should let the planner pick the index by estimated rows and narrow the rest through the postings, explain() saying the estimate', async (t2) => {
    const fsi = counting(memory());
    const tasks = { entities: { Task: { index: ['status', 'owner'] } } };
    const storage = await createStorage(t2, 'E', { fsi, schema: tasks, cache: { max: 2 } });
    const all = [];
    for (let i = 0; i < 300; i++) {
      const data = { status: i < 280 ? 'open' : 'done', owner: `u${i % 30}`, n: i, $type: 'Task' };
      all.push({ ...data, sid: await storage.insert(data) });
    }
    // Two indexes serve the two equalities: the one expected to read fewer records wins — owner (10) over status
    // (280) — and the other narrows through its posting list before any record is read.
    const cursor = storage.Task.select({ status: 'open', owner: 'u1' });
    const made = cursor.explain();
    assert.deepStrictEqual([made.scan, made.index, made.prefix], ['index', ['owner'], ['u1']]);
    assert.deepStrictEqual(made.narrow, [{ field: 'status', values: ['open'] }]);
    assert.strictEqual(made.estimate, 10);
    assert.strictEqual(made.residual, false, 'both equalities decided: the index and the narrowing');
    fsi.reset();
    const rows = await cursor.fetch();
    // Unordered: by sid — compared as a set of n.
    const byN = (a, b) => a - b;
    assert.deepStrictEqual(
      rows.map((row) => row.n).sort(byN),
      all
        .filter((row) => row.status === 'open' && row.owner === 'u1')
        .map((row) => row.n)
        .sort(byN),
    );
    assert.ok(fsi.dataReads() <= 10, `the narrowed records alone (${fsi.dataReads()})`);
    // The other way round where status is the rarer: done (20) under owner u1 (10) — still owner.
    assert.deepStrictEqual(storage.Task.select({ status: 'done', owner: 'u1' }).explain().index, ['owner']);
    assert.strictEqual(await storage.Task.select({ status: 'done', owner: 'u1' }).count(), 0);
    // One equality alone: its index, the estimate its posting list's size; the collection, its size.
    assert.strictEqual(storage.Task.select({ status: 'done' }).explain().estimate, 20);
    assert.strictEqual(storage.Task.select({ n: 3 }).explain().estimate, 300);
    // A narrowing that leaves nothing reads nothing.
    fsi.reset();
    assert.deepStrictEqual(await storage.Task.select({ status: 'gone', owner: 'u1' }).fetch(), []);
    assert.strictEqual(fsi.dataReads(), 0);
  });

  it('should scan once per value for $in on the key after the prefix', async (t2) => {
    const fsi = counting(memory());
    const compound = { entities: { Task: { index: [['board', 'rank']] } } };
    const storage = await createStorage(t2, 'I', { fsi, schema: compound, cache: { max: 2 } });
    const all = [];
    for (let i = 0; i < 60; i++) {
      const data = { board: 'b', rank: (i * 7) % 30, $type: 'Task' };
      all.push({ ...data, sid: await storage.insert(data) });
    }
    const byRank = (a, b) => a.rank - b.rank || (a.sid < b.sid ? -1 : 1);
    const wanted = all.filter((row) => [3, 11, 7].includes(row.rank));
    const cursor = storage.Task.select({ board: 'b', rank: { $in: [3, 11, 7] } });
    const made = cursor.explain();
    assert.deepStrictEqual([made.scan, made.index, made.prefix], ['index', ['board', 'rank'], ['b']]);
    assert.deepStrictEqual(made.in, { field: 'rank', values: [3, 11, 7] });
    assert.strictEqual(made.residual, false);
    assert.strictEqual(made.sortedByIndex, false, 'no order: value by value is not sid order');
    assert.strictEqual(made.estimate, wanted.length);
    // Unordered: by sid; ordered by the `$in` field: the index's, value by value, a window read as far as it.
    assert.deepStrictEqual(
      bare(await cursor.fetch()),
      wanted.slice().sort((a, b) => (a.sid < b.sid ? -1 : 1)),
    );
    const ordered = cursor.order('rank');
    assert.strictEqual(ordered.explain().sortedByIndex, true);
    assert.deepStrictEqual(bare(await ordered.fetch()), wanted.slice().sort(byRank));
    fsi.reset();
    const two = await cursor.desc('rank').limit(2).fetch();
    assert.deepStrictEqual(
      two.map((row) => row.rank),
      [11, 11],
    );
    assert.ok(fsi.dataReads() <= 2);
    // A page's edge falls in one value's scan: the pages visit every row once, in order.
    const seen = [];
    let page = await ordered.limit(2).page();
    while (page.next !== null) {
      seen.push(...page.rows);
      page = await ordered.limit(2).after(page.next).page();
    }
    seen.push(...page.rows);
    assert.deepStrictEqual(bare(seen), wanted.slice().sort(byRank));
    // The count is the index's: no record read.
    fsi.reset();
    assert.strictEqual(await cursor.count(), wanted.length);
    assert.strictEqual(fsi.dataReads(), 0);
    // Many values, or an unordered kind: the posting lists instead.
    const many = [];
    for (let i = 0; i < 20; i++) many.push(i);
    assert.strictEqual(storage.Task.select({ board: 'b', rank: { $in: many } }).explain().in, null);
    assert.strictEqual(storage.Task.select({ board: 'b', rank: { $in: [{ x: 1 }] } }).explain().in, null);
  });

  it('should hand back a new cursor from a builder, and leave the one it was called on as it was', async (t2) => {
    const storage = await createStorage(t2, 'I', { schema });
    for (let i = 0; i < 6; i++) await storage.Project.insert({ orgId: 'o', name: `n${i}`, slug: `s${i}`, n: i });
    const base = storage.Project.select({ orgId: 'o' });
    const ordered = base.desc('n');
    const limited = ordered.limit(2).offset(1);
    const projected = limited.projection(['n']);
    const filtered = base.filter((row) => row.n % 2 === 0);
    assert.notStrictEqual(ordered, base);
    assert.notStrictEqual(limited, ordered);
    assert.strictEqual((await base.fetch()).length, 6, 'base: no order, no limit');
    assert.deepStrictEqual(
      (await ordered.fetch()).map((row) => row.n),
      [5, 4, 3, 2, 1, 0],
    );
    assert.deepStrictEqual(
      (await limited.fetch()).map((row) => row.n),
      [4, 3],
    );
    assert.deepStrictEqual(bare(await projected.fetch()), [
      { sid: (await limited.fetch())[0].sid, n: 4 },
      { sid: (await limited.fetch())[1].sid, n: 3 },
    ]);
    assert.deepStrictEqual(
      bare(await limited.fetch()).map((row) => Object.keys(row).length),
      [6, 6],
      'no projection on the one before',
    );
    assert.deepStrictEqual((await filtered.fetch()).map((row) => row.n).sort(), [0, 2, 4]);
    assert.strictEqual(await base.count(), 6);
    // Two branches off one cursor are two cursors.
    const asc = ordered.order('name');
    assert.deepStrictEqual(
      (await ordered.limit(1).fetch()).map((row) => row.n),
      [5],
    );
    assert.deepStrictEqual(
      (await asc.fetch()).map((row) => row.n),
      [5, 4, 3, 2, 1, 0],
      'desc n first, then name',
    );
    assert.strictEqual(base.matches({ orgId: 'o', n: 99 }), true);
    assert.strictEqual(base.matches({ orgId: 'x' }), false);
    assert.throws(() => base.matches('x'), INVALID_ARGUMENT);
  });

  it('should match through $type, $size, $mod, $all, $elemMatch and $nor what a reference filter does', async (t2) => {
    const storage = await createStorage(t2, 'OP', { schema });
    const all = [];
    for (let i = 0; i < 40; i++) {
      const data = {
        orgId: 'o',
        name: `n${i}`,
        slug: `s${i}`,
        n: i,
        v: [null, 's', [i], { k: i }][i % 4],
        tags: [['a'], ['a', 'b'], ['b', 'c', 'd']][i % 3],
        items: [
          { k: i, s: 'x' },
          { k: i + 1, s: 'y' },
        ],
      };
      const { sid } = await storage.Project.insert(data);
      all.push({ sid, ...data, $type: 'Project' });
    }
    const typeOf = (value) => {
      if (value === null) return 'null';
      return Array.isArray(value) ? 'array' : typeof value;
    };
    const cases = [
      [{ v: { $type: 'null' } }, (row) => row.v === null],
      [{ v: { $type: 'string' } }, (row) => typeof row.v === 'string'],
      [{ v: { $type: 'array' } }, (row) => Array.isArray(row.v)],
      [{ v: { $type: 'object' } }, (row) => typeOf(row.v) === 'object'],
      [{ missing: { $type: 'null' } }, () => false],
      [{ tags: { $size: 2 } }, (row) => row.tags.length === 2],
      [{ n: { $size: 1 } }, () => false],
      [{ n: { $mod: [3, 1] } }, (row) => row.n % 3 === 1],
      [{ tags: { $all: ['a', 'b'] } }, (row) => row.tags.includes('a') && row.tags.includes('b')],
      [{ tags: { $all: [] } }, () => true],
      [
        { items: { $elemMatch: { k: { $gte: 10 }, s: 'y' } } },
        (row) => row.items.some((item) => item.k >= 10 && item.s === 'y'),
      ],
      [{ tags: { $elemMatch: { $in: ['c', 'z'] } } }, (row) => row.tags.includes('c')],
      [{ items: { $elemMatch: { k: { $mod: [2, 0] } } } }, (row) => row.items.some((item) => item.k % 2 === 0)],
      [{ $nor: [{ n: { $lt: 10 } }, { tags: 'b' }] }, (row) => !(row.n < 10 || row.tags.includes('b'))],
      [{ $and: [{ $nor: [{ v: null }] }, { n: { $mod: [2, 0] } }] }, (row) => row.v !== null && row.n % 2 === 0],
    ];
    for (const [query, reference] of cases) {
      const expected = all
        .filter(reference)
        .map((row) => row.sid)
        .sort();
      const rows = await storage.Project.select(query).fetch();
      assert.deepStrictEqual(rows.map((row) => row.sid).sort(), expected, JSON.stringify(query));
      assert.strictEqual(await storage.Project.count(query), expected.length, JSON.stringify(query));
      const predicate = storage.Project.select(query);
      for (const row of all) {
        assert.strictEqual(predicate.matches(row), reference(row), `${JSON.stringify(query)} on ${row.n}`);
      }
    }
    // Malformed: a TypeError at select().
    for (const bad of [
      { v: { $type: 'date' } },
      { tags: { $size: -1 } },
      { n: { $mod: [0, 1] } },
      { n: { $mod: 3 } },
      { tags: { $all: 'a' } },
      { items: { $elemMatch: 5 } },
      { $nor: {} },
    ]) {
      assert.throws(() => storage.Project.select(bad), TypeError, JSON.stringify(bad));
    }
  });

  it('should leave the cursor as it was after one()', async (t2) => {
    const storage = await createStorage(t2, 'O', { schema });
    for (const name of ['a', 'b', 'c']) await storage.Project.insert({ orgId: 'o', name, slug: name });
    const cursor = storage.Project.select({ orgId: 'o' }).order('name');
    assert.strictEqual((await cursor.one()).name, 'a');
    assert.deepStrictEqual(
      (await cursor.fetch()).map((row) => row.name),
      ['a', 'b', 'c'],
      'no limit(1) left behind',
    );
    const limited = storage.Project.select({ orgId: 'o' }).order('name').limit(0);
    assert.strictEqual(await limited.one(), null, 'a cursor limited to none finds none');
  });

  it('should match an indexed object whatever its key order', async (t2) => {
    const shapes = {
      entities: { Place: { index: ['at'], unique: ['code'] } },
    };
    const storage = await createStorage(t2, 'K', { schema: shapes });
    await storage.Place.insert({ at: { x: 1, y: 2 }, code: { a: 1, b: 2 } });
    const hits = async (query) => (await storage.Place.select(query).fetch()).length;
    assert.strictEqual(await hits({ at: { $eq: { y: 2, x: 1 } } }), 1, '$eq through the index');
    assert.strictEqual(await hits({ at: { $in: [{ y: 2, x: 1 }] } }), 1, '$in through the index');
    assert.strictEqual(await hits({ at: { y: 2, x: 1 } }), 1);
    await assert.rejects(
      () => storage.Place.insert({ at: { x: 3 }, code: { b: 2, a: 1 } }),
      (error) => error.name === 'ValidationError' && error.issues[0].code === 'unique',
      'the same unique value, keys in another order',
    );
  });
};

module.exports = { runQueryTests };
