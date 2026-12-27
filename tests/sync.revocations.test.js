'use strict';

// What a host takes back from a node for good (`sync.revoke`): on the medium before it says so, read at every hello, one
// row a node — and of a grant of everything, everything but what was taken.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createDatabase, memoryEngine } = require('../src/all/all.js');
const { DB } = require('../src/symbols.js');
const { hashText } = require('../src/crypto/digest.js');
const { packOps, unpackOps } = require('../src/ops.js');
const { isInScope } = require('../src/scope.js');
const { isEverything, lessOf } = require('../src/grants.js');
const { scopedVector } = require('../src/sync/protocol.js');
const { createServer } = require('../src/testing/mesh.js');
const { MemoryLink } = require('./utils/memory-link.js');
const { createMemorySharedLog } = require('./utils/shared-log.js');
const { waitUntil } = require('./utils/mesh.js');
const { isRefusal } = require('./utils/refusal.js');

const scope = (id, data) => data.team ?? '*';

const open = async (t, options = {}) => {
  const db = await createDatabase({
    engine: memoryEngine(),
    path: 'host',
    logger: false,
    defer: 0,
    ...options,
    sync: { scope, ...options.sync },
  });
  t.after(() => db.close().catch(() => {}));
  return db;
};
const mount = (host, options) => host.sync.unit({ access: 'public', scopes: '*', ...options });
const greet = (unit, scopes = ['a', 'b'], node = 'phone') => {
  const link = new MemoryLink(unit, { server: createServer() });
  const hello = link.call('syncom/hello', { node, version: 1, scopes, scoped: true });
  return hello.then((answer) => ({ link, ...answer }));
};
const quiet = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));
const undecided = (error) => isRefusal(error, 503, 'UNDECIDED');

// A node that dials the host for `scopes`, its errors kept.
const dialer = async (t, unit, scopes, options = {}) => {
  const links = [];
  const connect = () => {
    links.push(new MemoryLink(unit, { server: createServer() }));
    return links.at(-1);
  };
  const db = await open(t, { path: 'phone', ...options, sync: { autoStart: false, connect } });
  const errors = [];
  db.sync.on('error', (error) => errors.push(error));
  if (db.sync.listNodes().length === 0) await db.sync.addNode({ url: 'mem://host', scopes });
  await db.sync.start();
  await db.sync.awaitInitialReplication();
  return { db, errors, links };
};

describe('A grant of everything but some', () => {
  it('should be every scope but the ones left out, whatever else is said of it', () => {
    const but = ['*', '@a'];
    assert.deepStrictEqual(
      ['*', 'a', 'b'].map((name) => isInScope(name, but)),
      [true, false, true],
    );
    assert.deepStrictEqual([null, ['*'], ['*', 'b'], but, ['b'], []].map(isEverything), [
      true,
      true,
      true,
      false,
      false,
      false,
    ]);
    const cases = [
      [['*'], ['a'], ['*', '@a'], ['a']],
      [['*', '@a'], ['a'], ['*', '@a'], []],
      [['*', '@a'], ['a', 'b'], ['*', '@a', '@b'], ['b']],
      [['*', 'a'], ['a'], ['*', '@a'], ['a']],
      [['*', '@a'], ['*'], [], ['*']],
      [['a', 'b'], ['a', 'c'], ['b'], ['a']],
      [[], ['a'], [], []],
    ];
    for (const [scopes, taken, kept, gone] of cases) {
      assert.deepStrictEqual(lessOf(scopes, new Set(taken)), { kept, gone }, JSON.stringify([scopes, taken]));
    }
    const vector = { me: 1, 'me@a': 2, 'you@a': 3, 'you@b': 4, 'you@~@h@a': 5 };
    assert.deepStrictEqual(scopedVector(vector, but, 'me'), { me: 1, 'me@a': 2, 'you@b': 4 });
  });

  it('should be what is left of everything after a revoke: at every door of the host, at the hello after it, across a restart', async (t) => {
    const engine = memoryEngine();
    let host = await open(t, { engine });
    let unit = mount(host, { query: true });
    await host.set('a1', { team: 'a', $type: 'Task' });
    await host.set('b1', { team: 'b', $type: 'Task' });
    const { link, eventId } = await greet(unit, ['*']);
    const told = [];
    link.on('syncom/revoke', (event) => told.push(event));
    await host.sync.revoke('phone', ['a']);
    assert.deepStrictEqual(told, [{ scopes: ['a'] }]);
    await host.sync.revoke('phone', ['a']);
    assert.strictEqual(told.length, 1, 'nothing more was taken');
    const held = async (peer) => {
      const { records, vector } = await peer.call('syncom/snapshot', {});
      const { rows } = await peer.call('syncom/query', { entity: 'Task' });
      const sent = [];
      const feed = peer.subscribe(
        'syncom/changes',
        { scopes: ['*'] },
        { lastEventId: eventId, onData: (page) => sent.push(page) },
      );
      await waitUntil(() => sent.some((page) => page.idle));
      feed.unsubscribe();
      const fed = sent.flatMap((page) => unpackOps(page.ops)).map((op) => op.sid);
      assert.strictEqual(JSON.stringify([vector, sent]).includes('@a"'), false, 'the scope’s name is told nowhere');
      return [records.map((record) => record.sid), rows.map((row) => row.sid), fed];
    };
    assert.deepStrictEqual(await held(link), [['b1'], ['b1'], ['b1']]);
    const write = {
      origin: 'phone',
      seq: 1,
      ts: Date.now(),
      type: 'write',
      sid: 'a2',
      data: { team: 'a' },
      scope: 'a',
    };
    const { outOfScope } = await link.call('syncom/push', { ops: packOps([write]) });
    assert.deepStrictEqual([outOfScope, host.hasRecord('a2')], [1, false]);
    await host.close();
    host = await open(t, { engine });
    unit = mount(host, { query: true });
    const again = await greet(unit, ['*']);
    assert.deepStrictEqual([again.granted, again.revoked], [['*', '@a'], ['a']]);
    assert.deepStrictEqual(await held(again.link), [['b1'], ['b1'], ['b1']]);
  });

  it('should be lived by at the node: what was taken back is forgotten once, comes no more, and is neither sent nor waited for', async (t) => {
    const host = await open(t);
    const unit = mount(host);
    await host.set('a1', { team: 'a' });
    await host.set('b1', { team: 'b' });
    const engine = memoryEngine();
    const { db: phone, errors } = await dialer(t, unit, undefined, { engine });
    assert.deepStrictEqual(await phone.list(), ['a1', 'b1']);
    await host.sync.revoke(phone.nodeId, ['a']);
    await waitUntil(() => !phone.hasRecord('a1'));
    await host.set('a2', { team: 'a' });
    await host.set('b2', { team: 'b' });
    await phone.set('mine', { team: 'a' });
    await waitUntil(() => phone.hasRecord('b2'));
    await phone.sync.awaitInSync();
    await phone.sync.awaitDocumentPushed('mine');
    assert.deepStrictEqual([phone.hasRecord('a2'), host.hasRecord('mine')], [false, false]);
    const [node] = phone.sync.listNodes();
    assert.deepStrictEqual([node.scopes, phone.sync.peers()[0].granted], [['*'], ['*', '@a']]);
    await phone.close();
    // Opened again, it is told again what was taken back, and forgets nothing it wrote since.
    const { db: again, errors: later } = await dialer(t, unit, undefined, { engine });
    await quiet();
    assert.deepStrictEqual(await again.list(), ['b1', 'b2', 'mine']);
    const revoked = [...errors, ...later].filter((error) => error.code === 'ALX_ERR_REVOKED');
    assert.deepStrictEqual(
      revoked.map((error) => [error.scopes, error.durable]),
      [[['a'], true]],
    );
  });

  it('should be asked again as it is: a user who may have everything still has what was taken from the node no more', async (t) => {
    const host = await open(t);
    let answer = ['*'];
    const unit = mount(host, { scopes: () => answer });
    const { link } = await greet(unit, ['*']);
    await host.sync.revoke('phone', ['a']);
    const { scopes } = link.client.data.syncom;
    assert.strictEqual(host.sync.reauthorize(), 1);
    await quiet(5);
    assert.deepStrictEqual(link.client.data.syncom.scopes, scopes);
    answer = ['a', 'b'];
    host.sync.reauthorize();
    await waitUntil(() => link.client.data.syncom.scopes.length === 1);
    assert.deepStrictEqual(link.client.data.syncom.scopes, ['b']);
  });
});

describe('What a node forgets of a scope it lost', () => {
  it('should be every record of it as it is held, whatever a read hook shows of it, a page of them in a turn', async (t) => {
    const host = await open(t);
    const unit = mount(host);
    const afterRead = ({ data }) => {
      const { team, ...rest } = data;
      return rest;
    };
    const { db: phone } = await dialer(t, unit, ['a', 'b'], { hooks: { afterRead } });
    await host.transact(async (tx) => {
      for (let i = 0; i < 1200; i++) await tx.set(`a${i}`, { team: 'a', secret: i });
    });
    await host.set('b1', { team: 'b' });
    await waitUntil(() => phone.hasRecord('b1') && phone.hasRecord('a1199'));
    let scrubs = 0;
    const scrub = phone.log.scrub.bind(phone.log);
    phone.log.scrub = (...args) => {
      scrubs++;
      return scrub(...args);
    };
    await host.sync.revoke(phone.nodeId, ['a']);
    await waitUntil(() => !phone.hasRecord('a1199'));
    await phone.sync.awaitInSync();
    assert.deepStrictEqual(await phone.list(), ['b1']);
    assert.strictEqual(phone.getCachedData('a1'), null);
    assert.strictEqual(scrubs, 3);
  });
});

describe('What a host took back', () => {
  it('should be on the medium once revoke() says so, and be said to be not where the medium refused it', async (t) => {
    const engine = memoryEngine();
    const host = await open(t, { engine });
    const { kv } = host[DB];
    const put = kv.put;
    kv.put = (space, ...rest) =>
      space === 'revoked' ? Promise.reject(new Error('EIO')) : put.call(kv, space, ...rest);
    const revoking = host.sync.revoke('phone', ['a']);
    // At once, whatever the medium says.
    const hello = greet(mount(host));
    await assert.rejects(revoking, (error) => {
      const { code, node, scopes, cause } = error;
      assert.deepStrictEqual([code, node, scopes, cause.message], ['ALX_ERR_UNPERSISTED', 'phone', ['a'], 'EIO']);
      return true;
    });
    assert.deepStrictEqual((await hello).revoked, ['a']);
    kv.put = put;
    await host.sync.revoke('phone', ['a']);
    await host.close();
    const again = await open(t, { engine });
    assert.deepStrictEqual((await greet(mount(again))).revoked, ['a']);
  });

  it('should be nobody’s to tell where its row does not read: the hello waits, no other node’s does, and nothing is lost', async (t) => {
    const host = await open(t);
    const unit = mount(host);
    await host.sync.revoke('phone', ['a']);
    await host.sync.revoke('desk', ['b']);
    await host[DB].kv.put('revoked', hashText('phone'), '{"v":1,"node":"ph');
    await assert.rejects(() => greet(unit), undecided);
    assert.deepStrictEqual((await greet(unit, ['a', 'b'], 'desk')).revoked, ['b']);
    // Said again, it reads.
    await host.sync.revoke('phone', ['a']);
    assert.deepStrictEqual((await greet(unit)).revoked, ['a']);
  });

  it('should be said on a hub that writes: one that cannot refuses, as it refuses to release a node', async (t) => {
    const log = createMemorySharedLog();
    const engine = memoryEngine();
    const sync = { sharedLog: { log } };
    const writer = await open(t, { engine, sync });
    const follower = await open(t, { engine, readOnly: true, sync });
    let told = 0;
    follower.sync.on('revoke', () => told++);
    await assert.rejects(() => follower.sync.revoke('phone', ['a']), { code: 'ALX_ERR_READ_ONLY' });
    assert.strictEqual(told, 0);
    // What the writer took back holds at a hub over its medium by the medium alone.
    await writer.sync.revoke('phone', ['a']);
    assert.deepStrictEqual((await greet(mount(follower))).revoked, ['a']);
  });

  it('should hold for a hello that was being answered as it was taken', async (t) => {
    const host = await open(t);
    let answer = null;
    const unit = mount(host, { scopes: () => new Promise((resolve) => (answer = resolve)) });
    const hello = greet(unit);
    await waitUntil(() => answer !== null);
    const revoking = host.sync.revoke('phone', ['a']);
    answer(['a', 'b']);
    const { link, revoked } = await hello;
    await revoking;
    assert.deepStrictEqual([revoked, link.client.data.syncom.scopes], [['a'], ['b']]);
  });
});
