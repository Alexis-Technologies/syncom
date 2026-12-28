'use strict';

// An op a host refuses is applied nowhere behind it, so it goes at the pusher too: the record as if it had never been,
// on every node the same, data and metadata, whatever kind of field it touched and whatever was written meanwhile. No op
// says so — one that took it back would be applied at the host as well, over a record that never had it.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createDatabase, memoryEngine } = require('../src/all/all.js');
const lean = require('../src/index.js');
const { sync } = require('../src/sync/sync.js');
const { host: hosting } = require('../src/host/host.js');
const { SOURCE } = require('../src/symbols.js');
const { packOps } = require('../src/sync/wire.js');
const { MemoryLink } = require('./utils/memory-link.js');
const { waitUntil, prng } = require('./utils/mesh.js');
const { createMemorySharedLog } = require('./utils/shared-log.js');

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
const seeded = async (host) => {
  await host.set('k', { title: 'T' });
  await host.inc('k', 'hits', 5);
  await host.add('k', 'tags', ['x']);
  await host.updateText('k', 'body', 'hello');
  await host.push('k', 'list', ['a', 'b']);
  await host.treeMove('k', 'tree', 'root', null);
};
const mesh = async (t) => {
  const host = await open(t, 'host');
  const unit = host.sync.unit({ access: 'public', authorizeWrite });
  await seeded(host);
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
const calm = async ({ nodes }) => {
  const same = async () => {
    for (const db of nodes.slice(1)) await db.sync.awaitInSync();
    const [first, ...rest] = await Promise.all(nodes.map((db) => stateOf(db)));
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
    const host = await lean.createDatabase({
      engine: memoryEngine(),
      path: 'lean',
      logger: false,
      plugins: [sync, hosting],
    });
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

// A center with the rule, a hub that dials it, and the hub's own clients: what the hub took it has handed on before the
// center said no.
const chain = async (t, options = {}) => {
  const center = await open(t, 'center');
  await seeded(center);
  const centerUnit = center.sync.unit({ access: 'public', authorizeWrite });
  const hub = await dialer(t, 'hub', centerUnit, options);
  const hubUnit = hub.db.sync.unit({ access: 'public' });
  const phone = await dialer(t, 'phone', hubUnit);
  const tablet = await dialer(t, 'tablet', hubUnit);
  return { center, hub, hubUnit, phone, tablet, nodes: [center, hub.db, phone.db, tablet.db] };
};

describe('An op a host refused, at the nodes that had it from another', () => {
  it('should go at the clients of a hub whose own it was, who hear of no error', async (t) => {
    await Promise.all(
      Object.entries(KINDS).map(async ([kind, [refuse, write]]) => {
        const nodes = await chain(t);
        const before = await stateOf(nodes.center);
        await refuse(nodes.hub.db);
        await waitUntil(() => nodes.hub.refused.length > 0);
        await calm(nodes);
        assert.deepStrictEqual(await assertSame(nodes, kind), before, kind);
        await write(nodes.phone.db);
        await calm(nodes);
        await assertSame(nodes, `${kind}, written over`);
        assert.deepStrictEqual([nodes.phone.refused, nodes.tablet.refused], [[], []], kind);
      }),
    );
  });

  it('should go at the client that wrote it, told as if it had pushed it there itself, and at the hub and its others', async (t) => {
    await Promise.all(
      Object.entries(KINDS).map(async ([kind, [refuse, write]]) => {
        const nodes = await chain(t);
        const before = await stateOf(nodes.center);
        await refuse(nodes.phone.db);
        await waitUntil(() => nodes.phone.refused.length > 0);
        await calm(nodes);
        assert.deepStrictEqual(await assertSame(nodes, kind), before, kind);
        const [error] = nodes.phone.refused;
        assert.deepStrictEqual(
          [error.code, error.reason, error.own, error.undone],
          ['ALX_ERR_WRITE_REFUSED', 'rule', true, true],
        );
        assert.strictEqual(error.op.actor, 'no');
        const [relayed] = nodes.hub.refused;
        assert.deepStrictEqual([relayed.code, relayed.own, relayed.undone], ['ALX_ERR_WRITE_REFUSED', false, true]);
        await write(nodes.phone.db);
        await write(nodes.tablet.db);
        await calm(nodes);
        await assertSame(nodes, `${kind}, written over`);
        assert.deepStrictEqual([nodes.phone.refused.length, nodes.tablet.refused.length], [1, 0], kind);
      }),
    );
  });

  it('should go at a client that was away as it was undone, the hub opened again since, and be told once', async (t) => {
    const engine = memoryEngine();
    const { center, hub, phone, tablet } = await chain(t, { engine });
    await hub.db.sync.enableNode(URL, false);
    await phone.db.inc('k', 'hits', 1, NO);
    await waitUntil(async () => (await tablet.db.get('k')).hits === 6);
    // Neither client hears the center's word: they are away before the hub does, and the hub is another process after.
    await phone.db.sync.stop();
    await tablet.db.sync.stop();
    await hub.db.sync.enableNode(URL, true);
    await waitUntil(() => hub.refused.length === 1);
    await hub.db.close();
    const again = await open(t, 'hub', { engine });
    const unit = again.sync.unit({ access: 'public' });
    const returning = async (name, { db }) => {
      const back = await open(t, name, {
        engine: db.engine,
        sync: { autoStart: false, connect: async () => new MemoryLink(unit) },
      });
      const errors = [];
      back.sync.on('error', (error) => errors.push(error));
      await back.sync.start();
      await waitUntil(async () => (await back.get('k')).hits === 5);
      return { back, errors };
    };
    await phone.db.close();
    await tablet.db.close();
    const first = await returning('phone', phone);
    const second = await returning('tablet', tablet);
    assert.deepStrictEqual(
      first.errors.map(({ code, own, undone }) => [code, own, undone]),
      [['ALX_ERR_WRITE_REFUSED', true, true]],
    );
    // Told again where the feed resumes from no further on, and heard as what it is: nothing new.
    await first.back.sync.enableNode(URL, false);
    await first.back.sync.enableNode(URL, true);
    await first.back.sync.awaitInSync();
    await again.inc('k', 'hits', 10);
    await waitUntil(async () => (await first.back.get('k')).hits === 15);
    await waitUntil(async () => (await second.back.get('k')).hits === 15);
    assert.deepStrictEqual([first.errors.length, second.errors.length], [1, 0]);
    assert.strictEqual((await center.get('k')).hits, 5);
  });

  it('should be told to a peer in its scopes alone, with no record it may not read', async (t) => {
    const scope = (sid, data) => data.team ?? '*';
    const center = await open(t, 'center', { sync: { scope } });
    const unit = center.sync.unit({ access: 'public', scopes: '*', authorizeWrite });
    const hub = await dialer(t, 'hub', unit, { sync: { scope } });
    const hubUnit = hub.db.sync.unit({ access: 'public', scopes: '*' });
    const pages = [];
    const listen = async (node, scopes) => {
      const link = new MemoryLink(hubUnit);
      await link.call('syncom/hello', { node, version: 1, scopes, scoped: true });
      const onData = ({ refused, records }) => refused !== undefined && pages.push([node, refused, records]);
      link.subscribe('syncom/changes', {}, { onData, onError() {} });
    };
    await listen('design', ['design']);
    await listen('ops', ['ops']);
    await hub.db.set('mine', { team: 'design', n: 1 });
    await hub.db.sync.awaitInSync();
    await hub.db.update('mine', { n: 2 }, NO);
    await waitUntil(() => hub.refused.length === 1);
    await waitUntil(() => pages.length > 0);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepStrictEqual(
      pages.map(([node, refused, records]) => [node, refused.length, refused[0].scope, records[0].data]),
      [['design', 1, 'design', { team: 'design', n: 1 }]],
    );
  });

  it('should go at a client of a hub that cannot write: the writer behind it says no, and the client hears', async (t) => {
    const engine = memoryEngine();
    const log = createMemorySharedLog();
    const writer = await open(t, 'shared', { engine, sync: { sharedLog: log, authorizeWrite } });
    await seeded(writer);
    const follower = await open(t, 'shared', { engine, readOnly: true, sync: { sharedLog: log } });
    // Joined at the writer; from here on a balancer sends it to the follower.
    let unit = writer.sync.unit({ access: 'public' });
    const connect = async () => new MemoryLink(unit);
    const { db: phone, refused: errors } = await dialer(t, 'phone', null, { sync: { connect } });
    await phone.sync.enableNode(URL, false);
    unit = follower.sync.unit({ access: 'public' });
    await phone.sync.enableNode(URL, true);
    await phone.sync.awaitInSync();
    await phone.inc('k', 'hits', 1, NO);
    await phone.update('k', { mine: 1 });
    await waitUntil(() => errors.length === 1);
    assert.deepStrictEqual([errors[0].code, errors[0].own, errors[0].undone], ['ALX_ERR_WRITE_REFUSED', true, true]);
    await waitUntil(async () => (await writer.get('k')).mine === 1);
    await calm({ nodes: [writer, phone] });
    const { data } = await assertSame({ nodes: [writer, phone] });
    assert.deepStrictEqual([data.hits, data.mine], [5, 1], 'what it wrote since stands');
    assert.strictEqual(errors.length, 1);
  });

  it('should go at every hub of a shared log once one of them was refused it, and at their clients', async (t) => {
    const log = createMemorySharedLog();
    const center = await open(t, 'center');
    await seeded(center);
    const unit = center.sync.unit({ access: 'public', authorizeWrite });
    const one = await dialer(t, 'one', unit, { sync: { sharedLog: { log, inbox: false } } });
    const two = await open(t, 'two', { sync: { sharedLog: { log, inbox: false } } });
    const errors = [];
    two.sync.on('error', (error) => errors.push(error));
    await waitUntil(() => two.hasRecord('k'));
    const { db: phone, refused } = await dialer(t, 'phone', two.sync.unit({ access: 'public' }));
    // Written at the hub that does not dial the center: it reaches it by the one that does.
    await two.updateText('k', 'body', 'hello!', NO);
    await waitUntil(() => errors.length === 1);
    assert.deepStrictEqual([errors[0].code, errors[0].own, errors[0].undone], ['ALX_ERR_WRITE_REFUSED', true, true]);
    const nodes = [center, one.db, two, phone];
    const same = async () => {
      const [first, ...rest] = await Promise.all(nodes.map((db) => stateOf(db)));
      return rest.every((state) => JSON.stringify(state.data) === JSON.stringify(first.data));
    };
    await waitUntil(same);
    assert.strictEqual((await phone.get('k')).body, 'hello');
    await phone.updateText('k', 'body', 'hello?');
    await waitUntil(async () => (await center.get('k')).body === 'hello?');
    await waitUntil(same);
    assert.deepStrictEqual(refused, []);
  });

  it('should go at the pusher whose answer was lost with the link, told by its feed as it comes back', async (t) => {
    const host = await open(t, 'host');
    const unit = host.sync.unit({ access: 'public', authorizeWrite });
    let isLosing = false;
    const connect = async () => {
      const link = new MemoryLink(unit);
      const { call } = link;
      link.call = async (method, ...args) => {
        const answer = await call.call(link, method, ...args);
        if (method !== 'syncom/push' || !isLosing) return answer;
        isLosing = false;
        throw new Error('the link went as it answered');
      };
      return link;
    };
    const { db, refused } = await dialer(t, 'a', null, { sync: { connect } });
    await db.set('k', { title: 'T' });
    await db.sync.awaitInSync();
    isLosing = true;
    await db.update('k', { title: 'X' }, NO);
    const refusals = () => refused.filter((error) => error.code === 'ALX_ERR_WRITE_REFUSED');
    await waitUntil(() => refusals().length === 1);
    assert.deepStrictEqual([refusals()[0].own, refusals()[0].undone], [true, true]);
    assert.deepStrictEqual(await db.get('k'), { title: 'T' });
    await db.sync.enableNode(URL, false);
    await db.sync.enableNode(URL, true);
    await db.sync.awaitInSync();
    assert.strictEqual(refusals().length, 1, 'told once');
  });

  it('should leave one state on every node after random writes, a third of them refused, the links dropped at random (seeded)', async (t) => {
    // Every kind of field but a counter beside a write of the whole record: that pair is a limit of its own (SYNC-1).
    const writes = [
      (db, sid, n, o) => db.update(sid, { n }, o),
      (db, sid, n, o) => db.add(sid, 'tags', [n % 5], o),
      (db, sid, n, o, held) => held.tags?.length > 0 && db.remove(sid, 'tags', [held.tags[n % held.tags.length]], o),
      (db, sid, n, o, held) => db.updateText(sid, 'body', `${held.body ?? ''}${n % 10}`, o),
      (db, sid, n, o, held) => held.body?.length > 1 && db.splice(sid, 'body', n % (held.body.length - 1), 1, '', o),
      (db, sid, n, o) => db.push(sid, 'list', [n], o),
      (db, sid, n, o, held) => held.list?.length > 0 && db.splice(sid, 'list', n % held.list.length, 1, [], o),
      (db, sid, n, o) => db.treeMove(sid, 'tree', `n${n % 5}`, n % 2 === 0 ? `n${(n + 1) % 5}` : null, o),
      (db, sid, n, o) => db.set(sid, { n, whole: true }, o),
      (db, sid, n, o) => db.unset(sid, ['tags', 'n'][n % 2], o),
      (db, sid, n, o) => db.delete(sid, o),
    ];
    const run = async (seed) => {
      let state = (seed * 2654435761) >>> 0;
      const random = (below) => {
        state = (state ^ (state << 13)) >>> 0;
        state ^= state >>> 17;
        state = (state ^ (state << 5)) >>> 0;
        return state % below;
      };
      const { nodes } = await chain(t);
      const links = nodes.slice(1).map((db) => ({ db, isUp: true }));
      for (let step = 0; step < 40; step++) {
        const at = random(4);
        const isRefused = random(3) === 0 && at > 0;
        const write = writes[random(writes.length)];
        const held = (await nodes[at].get('k')) ?? {};
        try {
          await write(nodes[at], 'k', random(100), isRefused ? NO : {}, held);
        } catch (error) {
          assert.match(error.code, /^ALX_ERR_(NOT_FOUND|CYCLE|OUT_OF_RANGE)$/, `seed ${seed}: ${error.message}`);
        }
        if (random(6) === 0) {
          const link = links[random(3)];
          link.isUp = !link.isUp;
          await link.db.sync.enableNode(URL, link.isUp);
        }
        if (random(4) === 0) await new Promise((resolve) => setTimeout(resolve, random(4)));
      }
      for (const { db } of links) await db.sync.enableNode(URL, true);
      await calm({ nodes });
      await assertSame({ nodes }, `seed ${seed}`);
    };
    await Promise.all([11, 16, 205, 303, 422, 519, 624, 724].map(run));
  });
});

describe('A record made again', () => {
  it('should go by the log of who wrote it at a host that hands over no record: what a sink holds is not its pushers’ to read', async (t) => {
    const host = await open(t, 'host');
    await host.set('salary', { amount: 9000 });
    const allow = { snapshot: false, changes: false, blob: false };
    const link = new MemoryLink(host.sync.unit({ access: 'public', authorizeWrite: () => false, allow }));
    await link.call('syncom/hello', { node: 'phone', version: 1 });
    const op = { origin: 'phone', seq: 1, ts: Date.now(), type: 'set', sid: 'salary', data: { x: 1 } };
    const answer = await link.call('syncom/push', { ops: packOps([op]) });
    assert.deepStrictEqual([answer.refused.length, answer.records, answer.left], [1, null, undefined]);
    // A node that only pushes there takes its own back all the same.
    const unit = host.sync.unit({ access: 'public', authorizeWrite, allow });
    const kiosk = await open(t, 'kiosk', { sync: { autoStart: false, connect: async () => new MemoryLink(unit) } });
    const refused = [];
    kiosk.sync.on('error', (error) => refused.push([error.code, error.undone]));
    await kiosk.set('k', { title: 'T' });
    await kiosk.inc('k', 'hits', 1, NO);
    await kiosk.inc('k', 'hits', 10);
    await kiosk.sync.addNode({ url: URL, direction: 'push' });
    await kiosk.sync.start();
    await waitUntil(() => refused.length === 1);
    assert.deepStrictEqual(refused, [['ALX_ERR_WRITE_REFUSED', true]]);
    assert.strictEqual((await kiosk.get('k')).hits, 10);
    assert.strictEqual((await host.get('k')).hits, 10);
  });

  it('should come with its record in pages the host bounds, whatever the records weigh, over a shared log too', async (t) => {
    const log = createMemorySharedLog();
    for (const sharedLog of [undefined, { log, inbox: false }]) {
      const host = await open(t, `host-${sharedLog === undefined}`, { sync: { sharedLog } });
      const big = 'x'.repeat(sharedLog === undefined ? 10_000 : 300_000);
      for (let i = 0; i < 6; i++) await host.set(`r${i}`, { big, n: 0 });
      const pageBytes = big.length * 2.5;
      const answers = [];
      const unit = host.sync.unit({ access: 'public', authorizeWrite, pageBytes });
      const push = { ...unit.push, handler: async (...args) => note(await unit.push.handler(...args)) };
      const note = (answer) => {
        if (answer.refused !== undefined) answers.push(answer);
        return answer;
      };
      const pages = [];
      const changes = async function* (...args) {
        for await (const page of unit.changes.handler(...args)) {
          if (page.data?.refused !== undefined) pages.push(page.data);
          yield page;
        }
      };
      const { db, refused } = await dialer(t, `phone-${sharedLog === undefined}`, {
        ...unit,
        push,
        changes: { ...unit.changes, handler: changes },
      });
      await db.transact(async (tx) => {
        for (let i = 0; i < 6; i++) await tx.update(`r${i}`, { n: 1 }, NO);
      });
      await waitUntil(() => refused.length === 6);
      assert.deepStrictEqual(
        refused.map((error) => error.undone),
        Array(6).fill(true),
        'each told once, undone',
      );
      for (let i = 0; i < 6; i++) assert.strictEqual((await db.get(`r${i}`)).n, 0);
      const weights = [...answers, ...pages].map((page) => JSON.stringify(page.records).length);
      assert.ok(answers.some(({ left }) => left?.length > 0) && pages.length > 1);
      assert.ok(Math.max(...weights) < Math.max(pageBytes, 512 * 1024) * 1.2, `${weights}`);
    }
  });

  it('should be looked at by a feed once told, or as it goes past, and not at every page: what it is told is the same (seeded)', async (t) => {
    for (let seed = 1; seed <= 20; seed++) {
      const random = prng(seed);
      const db = await open(t, `log-${seed}`, { sync: { authorizeWrite: ({ op }) => op.data.ok === true } });
      const { log } = db;
      const at = (seq) => log.formatId(seq);
      const nodes = ['x', 'y'];
      const seqs = { x: 0, y: 0 };
      const push = async () => {
        const origin = nodes[Math.floor(random() * 2)];
        const op = { origin, seq: ++seqs[origin], ts: Date.now(), type: 'set', sid: `r${Math.floor(random() * 9)}` };
        await db.applyRemote([{ ...op, data: { ok: random() < 0.5 } }], {
          authorize: ({ op: { data } }) => data.ok,
          peer: { url: null, node: origin },
        });
      };
      const undo = async () => {
        const entries = [...log.scan()].filter(({ op, undone }) => undone === undefined && op.data !== undefined);
        if (entries.length === 0) return;
        const { op } = entries[Math.floor(random() * entries.length)];
        const named = new Map([[`${op.origin}:${op.seq}`, 'rule']]);
        await log.withhold(op.sid, named);
        log.tellUndone(op.sid, named);
      };
      const heed = { from: at(0), undoings: -1, sent: null };
      const told = new Map();
      let sent = 0;
      for (let step = 0; step < 60; step++) {
        await (random() < 0.7 ? push() : undo());
        if (random() < 0.4) continue;
        sent += Math.floor(random() * (Number(log.lastEventId.split('.')[1]) - sent + 1));
        for (const { seq, undone } of log.undone(heed, at(sent), 'x')) {
          assert.notStrictEqual(told.get(seq), undone[0], `seed ${seed}, step ${step}: ${seq} told twice`);
          told.set(seq, undone[0]);
        }
        heed.undoings = log.undoings;
        heed.sent = at(sent);
        const whole = log.undone({ ...heed, undoings: -1 }, at(sent), 'x');
        assert.deepStrictEqual(
          new Map([...told].toSorted(([a], [b]) => a - b)),
          new Map(whole.map((entry) => [entry.seq, entry.undone[0]]).toSorted(([a], [b]) => a - b)),
          `seed ${seed}, step ${step}`,
        );
      }
      await db.close();
    }
  });

  it('should be said to a feed once, however often it was told of and whatever the log keeps of that', async (t) => {
    const db = await open(t, 'log');
    const { log } = db;
    for (let i = 0; i < 4; i++) await db.set(`r${i}`, { i });
    const tell = async (sid) => {
      const named = new Map(log.entriesOf(sid).map(({ op }) => [`${op.origin}:${op.seq}`, 'rule']));
      await log.withhold(sid, named);
      log.tellUndone(sid, named);
    };
    for (let i = 0; i < 4; i++) await tell(`r${i}`);
    const { nodeId } = db;
    const sent = log.lastEventId;
    const heed = { from: log.formatId(0), undoings: -1, sent: null };
    const look = (feed) => {
      const seqs = log.undone(feed, sent, nodeId).map(({ seq }) => seq);
      Object.assign(feed, { undoings: log.undoings, sent });
      return seqs.toSorted();
    };
    assert.deepStrictEqual([look(heed), look(heed)], [[1, 2, 3, 4], []]);
    // One of them told of again and again: the list of the tellings is cut meanwhile, and the others are no news.
    for (let i = 0; i < 100; i++) await tell('r2');
    assert.deepStrictEqual([look(heed), look(heed)], [[3], []]);
    assert.deepStrictEqual(look({ from: log.formatId(0), undoings: -1, sent: null }), [1, 2, 3, 4]);
  });

  it('should stand over a read that began before it: repair() hands no reader’s older copy to the next', async (t) => {
    const inner = memoryEngine();
    const reading = { gate: null };
    const engine = {
      ...inner,
      name: inner.name,
      capabilities: inner.capabilities,
      open: async (...args) => {
        const db = await inner.open(...args);
        const { get } = db.records;
        db.records.get = async (sid) => {
          const { gate } = reading;
          if (gate === null) return get.call(db.records, sid);
          await gate.promise;
          return structuredClone(gate.stored);
        };
        return db;
      },
    };
    const first = await open(t, 'repaired', { engine });
    await first.set('k', { n: 1 });
    const raw = await inner.open('repaired');
    const stored = structuredClone(await raw.records.get('k'));
    await first.update('k', { n: 2 });
    await first.close();
    const db = await open(t, 'repaired', { engine });
    reading.gate = { stored, ...Promise.withResolvers() };
    const late = db.get('k');
    await new Promise((resolve) => setImmediate(resolve));
    await db.repair('k');
    reading.gate.resolve();
    await late;
    reading.gate = null;
    assert.deepStrictEqual(await db.get('k'), { n: 2 });
  });
});
