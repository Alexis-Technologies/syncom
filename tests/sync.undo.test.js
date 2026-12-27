'use strict';

// An op a host refuses is applied nowhere behind it, so it goes at the pusher too: the record as if it had never been,
// on every node the same, data and metadata, whatever kind of field it touched and whatever was written meanwhile. No op
// says so — one that took it back would be applied at the host as well, over a record that never had it.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createDatabase, memoryEngine } = require('../src/all/all.js');
const lean = require('../src/index.js');
const { sync } = require('../src/sync/sync.js');
const { SOURCE } = require('../src/symbols.js');
const { MemoryLink } = require('./utils/memory-link.js');
const { waitUntil } = require('./utils/mesh.js');

const NO = { actor: 'no' };
const URL = 'mem://host';
// The rule under test everywhere: what `no` wrote is refused, and nothing else.
const authorizeWrite = ({ op }) => op.actor !== 'no';

const open = async (t, path, options = {}) => {
  const db = await createDatabase({ engine: memoryEngine(), path, logger: false, defer: 0, ...options });
  t.after(() => db.close().catch(() => {}));
  return db;
};

const dialer = async (t, path, unit, options = {}) => {
  const db = await open(t, path, {
    ...options,
    sync: { autoStart: false, connect: async () => new MemoryLink(unit), ...options.sync },
  });
  const refused = [];
  db.sync.on('error', (error) => refused.push(error));
  await db.sync.addNode({ url: URL });
  await db.sync.start();
  await db.sync.awaitInSync();
  return { db, refused };
};

// The host with a record of every kind of field, and two nodes that hold it.
const mesh = async (t) => {
  const host = await open(t, 'host');
  const unit = host.sync.unit({ access: 'public', authorizeWrite });
  await host.set('k', { title: 'T' });
  await host.inc('k', 'hits', 5);
  await host.add('k', 'tags', ['x']);
  await host.updateText('k', 'body', 'hello');
  await host.push('k', 'list', ['a', 'b']);
  await host.treeMove('k', 'tree', 'root', null);
  const { db: a, refused } = await dialer(t, 'a', unit);
  const { db: b } = await dialer(t, 'b', unit);
  return { host, a, b, refused, nodes: [host, a, b] };
};

// The entry as it stands, the keys of its maps in one order: what "the same" is.
const sorted = (value) => {
  if (Array.isArray(value)) return value.map(sorted);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.keys(value)
      .toSorted()
      .map((key) => [key, sorted(value[key])]),
  );
};
const stateOf = async (db, sid = 'k') => {
  const entry = await db[SOURCE].entry(sid);
  return entry === null ? null : sorted(JSON.parse(JSON.stringify({ data: entry.data, meta: entry.meta })));
};
const calm = async ({ host, a, b }) => {
  const same = async () => {
    for (const db of [a, b]) await db.sync.awaitInSync();
    const [first, ...rest] = await Promise.all([host, a, b].map((db) => stateOf(db)));
    return rest.every((state) => JSON.stringify(state) === JSON.stringify(first));
  };
  await waitUntil(same, { timeout: 2000 }).catch(() => {});
};
const assertSame = async ({ nodes }, message) => {
  const [first, ...rest] = await Promise.all(nodes.map((db) => stateOf(db)));
  for (const state of rest) assert.deepStrictEqual(state, first, message);
  return first;
};

// One refused op of every kind (`x`), and what a node goes on with after it (`y`).
const type = async (db) => db.updateText('k', 'body', `${(await db.get('k')).body}?`);
const KINDS = {
  'a register': [(db) => db.update('k', { title: 'X' }, NO), (db) => db.update('k', { title: 'Y' })],
  'a register’s unset': [(db) => db.unset('k', 'title', NO), (db) => db.update('k', { note: 'Y' })],
  'an inc': [(db) => db.inc('k', 'hits', 1, NO), (db) => db.inc('k', 'hits', 10)],
  'an inc of the other sign': [(db) => db.inc('k', 'hits', -1, NO), (db) => db.inc('k', 'hits', 10)],
  'a counter’s unset': [(db) => db.unset('k', 'hits', NO), (db) => db.inc('k', 'hits', 10)],
  'a new counter': [(db) => db.inc('k', 'views', 1, NO), (db) => db.inc('k', 'views', 10)],
  'an add': [(db) => db.add('k', 'tags', ['y'], NO), (db) => db.add('k', 'tags', ['z'])],
  'a remove': [(db) => db.remove('k', 'tags', ['x'], NO), (db) => db.add('k', 'tags', ['z'])],
  'typed text': [(db) => db.splice('k', 'body', 5, 0, '!', NO), type],
  'cut text': [(db) => db.splice('k', 'body', 3, 2, '', NO), type],
  'a mark': [(db) => db.mark('k', 'body', 0, 2, 'bold', true, NO), type],
  'a list’s push': [(db) => db.push('k', 'list', ['c'], NO), (db) => db.push('k', 'list', ['d'])],
  'a list’s cut': [(db) => db.splice('k', 'list', 1, 1, [], NO), (db) => db.push('k', 'list', ['d'])],
  'a list’s element': [(db) => db.setAt('k', 'list', 0, 'A', NO), (db) => db.push('k', 'list', ['d'])],
  'a list’s move': [(db) => db.move('k', 'list', 0, 1, NO), (db) => db.push('k', 'list', ['d'])],
  'a tree’s node': [
    (db) => db.treeMove('k', 'tree', 'leaf', 'root', NO),
    (db) => db.treeMove('k', 'tree', `of-${db.nodeId}`, 'root'),
  ],
  'a tree’s removal': [(db) => db.treeRemove('k', 'tree', 'root', NO), (db) => db.update('k', { note: 'Y' })],
  'the whole record': [(db) => db.set('k', { title: 'X' }, NO), (db) => db.inc('k', 'hits', 10)],
  'a delete': [(db) => db.delete('k', NO), async (db) => (await db.get('k')) && db.inc('k', 'hits', 10)],
};

describe('An op a host refused', () => {
  it('should leave every node with the record as if it had never been, whatever kind of field it touched', async (t) => {
    await Promise.all(
      Object.entries(KINDS).map(async ([kind, [refuse]]) => {
        const nodes = await mesh(t);
        const before = await stateOf(nodes.host);
        await refuse(nodes.a);
        await waitUntil(() => nodes.refused.length > 0);
        await calm(nodes);
        assert.deepStrictEqual(await assertSame(nodes, kind), before, `${kind}: the host never moved`);
        assert.strictEqual(nodes.refused.length, 1, kind);
      }),
    );
  });

  it('should leave what either node writes next to land on all of them: nothing hangs on what is not there', async (t) => {
    await Promise.all(
      Object.entries(KINDS).map(async ([kind, [refuse, write]]) => {
        const nodes = await mesh(t);
        await refuse(nodes.a);
        await waitUntil(() => nodes.refused.length > 0);
        await calm(nodes);
        await write(nodes.a);
        await calm(nodes);
        await write(nodes.b);
        await calm(nodes);
        const { data } = await assertSame(nodes, kind);
        if (kind === 'an inc') assert.strictEqual(data.hits, 25);
        if (kind === 'typed text') assert.strictEqual(data.body, 'hello??');
        if (kind === 'a list’s push') assert.deepStrictEqual(data.list, ['a', 'b', 'd', 'd']);
        if (kind === 'the whole record') assert.deepStrictEqual([data.hits, data.body], [25, 'hello']);
      }),
    );
  });

  it('should go alone where it was made away from the host, beside others of its own and over what another wrote there', async (t) => {
    await Promise.all(
      Object.entries(KINDS).map(async ([kind, [refuse, write]]) => {
        const nodes = await mesh(t);
        await nodes.a.sync.enableNode(URL, false);
        await write(nodes.b);
        await nodes.b.sync.awaitInSync();
        await nodes.a.update('k', { mine: 1 });
        await refuse(nodes.a);
        await write(nodes.a);
        await nodes.a.sync.enableNode(URL, true);
        await waitUntil(() => nodes.refused.length > 0);
        await calm(nodes);
        const { data } = await assertSame(nodes, kind);
        assert.strictEqual(data.mine, 1, kind);
        if (kind === 'an inc') assert.strictEqual(data.hits, 25);
      }),
    );
  });

  it('should be told once with the op as it was, and stay in the log as its header alone, across a reopen', async (t) => {
    const host = await open(t, 'host');
    const unit = host.sync.unit({ access: 'public', authorizeWrite });
    const engine = memoryEngine();
    const { db, refused } = await dialer(t, 'a', unit, { engine });
    await db.set('k', { title: 'T' });
    await db.inc('k', 'hits', 5);
    const turns = [];
    db.on('transaction', (event) => turns.push([event.ops.length, event.changes]));
    const seen = [];
    const stop = db.observe('k', 'hits', () => seen.push(true));
    await db.transact(async (tx) => {
      await tx.inc('k', 'hits', 1);
      await tx.update('k', { title: 'X' });
    }, NO);
    await waitUntil(() => refused.length === 2);
    assert.deepStrictEqual(
      refused.map(({ code, reason, own, undone, op, current, touched }) => {
        return [code, reason, own, undone, op.type, op.value ?? op.data, current, touched];
      }),
      [
        ['ALX_ERR_WRITE_REFUSED', 'rule', true, true, 'inc', 1, { title: 'T', hits: 5 }, ['hits']],
        ['ALX_ERR_WRITE_REFUSED', 'rule', true, true, 'set', { title: 'X' }, { title: 'T', hits: 5 }, ['title']],
      ],
    );
    // Whoever follows the record by its changes hears it go, with no op behind it (the two pushed as one page or two).
    const changes = turns.filter(([count]) => count === 0).flatMap((turn) => turn[1]);
    assert.deepStrictEqual(changes.map(({ sid, action, field, value }) => [sid, action, field, value]).toSorted(), [
      ['k', 'reset', 'hits', 5],
      ['k', 'reset', 'title', 'T'],
    ]);
    assert.ok(seen.length >= 2, 'observed as it came and as it went');
    stop();
    await db.close();
    const again = await open(t, 'a', { engine });
    assert.deepStrictEqual(await again.get('k'), { title: 'T', hits: 5 });
    const taken = again.log.entriesOf('k').slice(-2);
    for (const { op, skipped } of taken) {
      assert.deepStrictEqual([op.withheld, skipped, op.data, op.value], [true, true, undefined, undefined]);
    }
    // Rebuilt from the log, the record is the same.
    await again.repair('k');
    assert.deepStrictEqual(await again.get('k'), { title: 'T', hits: 5 });
  });

  it('should leave nothing of a record the host holds nothing of, and what was written over it since', async (t) => {
    const nodes = await mesh(t);
    await nodes.a.set('new', { title: 'X' }, NO);
    await waitUntil(() => nodes.refused.length === 1);
    assert.strictEqual(await nodes.a.get('new'), null);
    assert.strictEqual(nodes.a.hasRecord('new'), false);
    assert.match(nodes.refused[0].message, /forgotten here/);
    await nodes.a.sync.enableNode(URL, false);
    await nodes.a.set('part', { title: 'X' }, NO);
    await nodes.a.update('part', { done: true });
    await nodes.a.sync.enableNode(URL, true);
    await waitUntil(() => nodes.refused.length === 2);
    await waitUntil(() => nodes.host.hasRecord('part'));
    for (const db of [nodes.host, nodes.a]) assert.deepStrictEqual(await db.get('part'), { done: true });
  });

  it('should be undone from the log alone at a host that holds fewer kinds, and stand where the log does not reach', async (t) => {
    const host = await lean.createDatabase({ engine: memoryEngine(), path: 'lean', logger: false, plugins: [sync] });
    t.after(() => host.close());
    const unit = host.sync.unit({ access: 'public', authorizeWrite });
    const { db, refused } = await dialer(t, 'a', unit);
    await db.set('k', { title: 'T' });
    await db.updateText('k', 'body', 'hello');
    await db.update('k', { title: 'X' }, NO);
    await waitUntil(() => refused.length === 1);
    // The host's record has no text: gone by, it would have taken this node's away.
    assert.deepStrictEqual(await db.get('k'), { title: 'T', body: 'hello' });
    assert.strictEqual(refused[0].undone, true);
    // A record no whole write of began: nothing in the log says what it was without the op.
    await db.sync.enableNode(URL, false);
    await db.inc('loose', 'hits', 1);
    await db.inc('loose', 'hits', 1, NO);
    await db.sync.enableNode(URL, true);
    await waitUntil(() => refused.length === 2);
    assert.strictEqual(refused[1].undone, false);
    assert.match(refused[1].message, /it stands here/);
    assert.deepStrictEqual(await db.get('loose'), { hits: 2 });
  });
});
