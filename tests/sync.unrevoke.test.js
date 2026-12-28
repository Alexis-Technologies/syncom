'use strict';

// What a host gives back to a node (`sync.unrevoke`): on the medium first, heard by the node at once, its records whole
// again — and what its user may have more of, heard the same way. The hubs of a shared log are tests/hub.words.test.js.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createDatabase, memoryEngine } = require('../src/all/all.js');
const { DB } = require('../src/symbols.js');
const { hashText } = require('../src/crypto/digest.js');
const { createServer } = require('../src/testing/mesh.js');
const { MemoryLink } = require('./utils/memory-link.js');
const { createMemorySharedLog } = require('./utils/shared-log.js');
const { waitUntil } = require('./utils/mesh.js');

const URL = 'mem://host';
const scope = (id, data) => data.team ?? '*';
const quiet = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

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
const greet = async (unit, scopes = ['a', 'b'], node = 'phone') => {
  const link = new MemoryLink(unit, { server: createServer() });
  const told = [];
  link.on('syncom/greet', (event) => told.push(event));
  const answer = await link.call('syncom/hello', { node, version: 1, scopes, scoped: true });
  return { link, told, ...answer };
};
// A node that dials whatever `mounted.unit` is at the time, `hellos` how often it greeted.
const dialer = async (t, mounted, scopes) => {
  const links = [];
  const connect = () => {
    links.push(new MemoryLink(mounted.unit, { server: createServer(), principal: { id: 'ann' } }));
    return links.at(-1);
  };
  const db = await open(t, { path: 'phone', sync: { autoStart: false, connect } });
  db.sync.on('error', () => {});
  await db.sync.addNode({ url: URL, scopes });
  await db.sync.start();
  await db.sync.awaitInSync();
  const hellos = () =>
    links.reduce((sum, { calls }) => sum + calls.filter((name) => name === 'syncom/hello').length, 0);
  return { db, hellos };
};
const relink = async (db) => {
  await db.sync.enableNode(URL, false);
  await db.sync.enableNode(URL, true);
};
const listed = async (db) => (await db.list()).toSorted();

describe('What was given back to a node', () => {
  it('should come back whole while the node is connected, whatever it was registered with: what was written meanwhile too, on either side', async (t) => {
    for (const asks of [['a', 'b'], ['*']]) {
      const host = await open(t);
      const { db: phone, hellos } = await dialer(t, { unit: mount(host) }, asks);
      const events = [];
      host.sync.on('unrevoke', (event) => events.push(event));
      for (const sid of ['a1', 'b1']) await host.set(sid, { team: sid[0] });
      await waitUntil(() => phone.hasRecord('a1') && phone.hasRecord('b1'));
      await host.sync.revoke(phone.nodeId, ['a']);
      await waitUntil(() => !phone.hasRecord('a1'));
      await phone.sync.awaitInSync();
      const [entry] = phone.sync.listNodes();
      assert.deepStrictEqual([entry.scopes, entry.granted], [asks, asks.length === 2 ? ['b'] : ['*', '@a']]);
      await host.set('a2', { team: 'a' });
      await phone.set('a3', { team: 'a', by: 'phone' });
      await quiet();
      assert.deepStrictEqual([phone.hasRecord('a2'), host.hasRecord('a3')], [false, false]);
      const before = hellos();
      assert.deepStrictEqual(await host.sync.unrevoke(phone.nodeId, ['a']), ['a']);
      await waitUntil(() => phone.hasRecord('a1') && phone.hasRecord('a2') && host.hasRecord('a3'));
      await phone.sync.awaitInSync();
      assert.deepStrictEqual(await listed(phone), ['a1', 'a2', 'a3', 'b1']);
      assert.deepStrictEqual([phone.sync.listNodes()[0].granted, hellos()], [undefined, before + 1]);
      assert.deepStrictEqual(events, [{ node: phone.nodeId, scopes: ['a'] }]);
      // And is taken back again, as often as it takes.
      await host.sync.revoke(phone.nodeId, ['a']);
      await waitUntil(() => !phone.hasRecord('a1'));
      await host.close();
    }
  });

  it('should be everything it lacks for everything, and nothing by name while everything is held back', async (t) => {
    for (const asks of [['a', 'b'], ['*']]) {
      const host = await open(t);
      const { db: phone } = await dialer(t, { unit: mount(host) }, asks);
      for (const sid of ['a1', 'b1', 'c1']) await host.set(sid, { team: sid[0] });
      await waitUntil(() => phone.hasRecord('b1'));
      await host.sync.revoke(phone.nodeId, ['a']);
      await host.sync.revoke(phone.nodeId, ['*']);
      await waitUntil(async () => (await phone.list()).length === 0);
      assert.deepStrictEqual(await host.sync.unrevoke(phone.nodeId, ['a']), []);
      await relink(phone);
      await phone.sync.awaitInSync();
      assert.deepStrictEqual(await listed(phone), []);
      assert.deepStrictEqual((await host.sync.unrevoke(phone.nodeId, ['*'])).toSorted(), ['*', 'a']);
      const whole = asks.length === 2 ? ['a1', 'b1'] : ['a1', 'b1', 'c1'];
      await waitUntil(async () => (await phone.list()).length === whole.length);
      assert.deepStrictEqual(await listed(phone), whole);
      // Nothing was taken from it: nothing to give, and nobody is told.
      assert.deepStrictEqual(await host.sync.unrevoke(phone.nodeId, ['*']), []);
      assert.deepStrictEqual(await host.sync.unrevoke('nobody', ['a']), []);
      await host.close();
    }
  });

  it('should be granted by the next hello of a node that was away, on the host of the next run too', async (t) => {
    const engine = memoryEngine();
    let host = await open(t, { engine });
    const mounted = { unit: mount(host) };
    const { db: phone } = await dialer(t, mounted, ['a', 'b']);
    await host.set('a1', { team: 'a' });
    await waitUntil(() => phone.hasRecord('a1'));
    await host.sync.revoke(phone.nodeId, ['a', 'b']);
    await waitUntil(() => !phone.hasRecord('a1'));
    await phone.sync.enableNode(URL, false);
    assert.deepStrictEqual(await host.sync.unrevoke(phone.nodeId, ['a']), ['a']);
    await host.close();
    host = await open(t, { engine });
    mounted.unit = mount(host);
    await phone.sync.enableNode(URL, true);
    await waitUntil(() => phone.hasRecord('a1'));
    assert.deepStrictEqual(phone.sync.listNodes()[0].granted, ['a'], 'the other is held back still');
  });

  it('should be nothing where the medium did not take it, or what was taken does not read', async (t) => {
    const host = await open(t);
    const unit = mount(host);
    await host.sync.revoke('phone', ['a']);
    const peer = await greet(unit);
    const { kv } = host[DB];
    const put = kv.put;
    kv.put = (space, ...rest) =>
      space === 'revoked' ? Promise.reject(new Error('EIO')) : put.call(kv, space, ...rest);
    const refused = { code: 'ALX_ERR_UNPERSISTED', node: 'phone', scopes: ['a'] };
    await assert.rejects(() => host.sync.unrevoke('phone', ['a']), refused);
    assert.deepStrictEqual([peer.told, (await greet(unit)).revoked], [[], ['a']]);
    kv.put = put;
    await kv.put('revoked', hashText('phone'), '{"v":1,"node":"ph');
    await assert.rejects(() => host.sync.unrevoke('phone', ['a']), refused);
    await assert.rejects(() => greet(unit));
    // Everything is, whatever the row said.
    assert.deepStrictEqual(await host.sync.unrevoke('phone', ['*']), ['a']);
    assert.strictEqual((await greet(unit)).revoked, undefined);
  });

  it('should be taken by a revoke made since, though the clock was set back in between', async (t) => {
    const engine = memoryEngine();
    let host = await open(t, { engine });
    await host.sync.revoke('phone', ['a']);
    await host.sync.unrevoke('phone', ['a']);
    await host.close();
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() - 86_400_000 });
    host = await open(t, { engine });
    const revoking = host.sync.revoke('phone', ['a']);
    assert.deepStrictEqual((await greet(mount(host))).revoked, ['a'], 'at the call');
    await revoking;
    await host.close();
    host = await open(t, { engine });
    assert.deepStrictEqual((await greet(mount(host))).revoked, ['a'], 'and at the next run');
    assert.deepStrictEqual(await host.sync.unrevoke('phone', ['a']), ['a']);
    assert.strictEqual((await greet(mount(host))).revoked, undefined);
  });

  it('should leave nothing of a revoke made while it was under way, whichever was called first', async (t) => {
    const host = await open(t);
    const unit = mount(host);
    await host.sync.revoke('phone', ['a']);
    await Promise.all([host.sync.unrevoke('phone', ['a']), host.sync.revoke('phone', ['a'])]);
    assert.deepStrictEqual((await greet(unit)).revoked, ['a'], 'the revoke was the last word');
    // A row being written already takes the later one with it, ahead of what is given back.
    const { sync } = host;
    await Promise.all([sync.revoke('phone', ['b']), sync.unrevoke('phone', ['*']), sync.revoke('phone', ['a'])]);
    assert.deepStrictEqual((await greet(unit)).revoked, ['a']);
    await Promise.all([host.sync.revoke('phone', ['b']), host.sync.unrevoke('phone', ['*'])]);
    assert.strictEqual((await greet(unit)).revoked, undefined);
  });

  it('should be refused where the call is none, and on a hub that cannot write', async (t) => {
    const log = createMemorySharedLog();
    const engine = memoryEngine();
    const sync = { sharedLog: { log } };
    const writer = await open(t, { engine, sync });
    const follower = await open(t, { engine, readOnly: true, sync });
    for (const args of [[], ['', ['a']], ['phone'], ['phone', []], ['phone', 'a'], ['phone', ['@a']], ['phone', [7]]]) {
      await assert.rejects(() => writer.sync.unrevoke(...args), { name: 'ArgumentError' });
    }
    await writer.sync.revoke('phone', ['a']);
    const peer = await greet(mount(follower));
    assert.deepStrictEqual(peer.revoked, ['a']);
    await assert.rejects(() => follower.sync.unrevoke('phone', ['a']), { code: 'ALX_ERR_READ_ONLY' });
    // Its peers are told as the writer says so.
    assert.deepStrictEqual(await writer.sync.unrevoke('phone', ['a']), ['a']);
    await waitUntil(() => peer.told.length === 1);
    assert.strictEqual((await greet(mount(follower))).revoked, undefined);
  });
});

describe('What a user may have more of', () => {
  it('should be heard by a node that stays connected, once somebody says that rights changed', async (t) => {
    const host = await open(t);
    let rights = ['b'];
    const { db: phone, hellos } = await dialer(t, { unit: mount(host, { scopes: () => rights }) }, ['a', 'b', 'c']);
    for (const sid of ['a1', 'b1', 'c1']) await host.set(sid, { team: sid[0] });
    await waitUntil(() => phone.hasRecord('b1'));
    const before = hellos();
    host.sync.reauthorize();
    await quiet();
    assert.strictEqual(hellos(), before, 'nothing changed');
    rights = ['a', 'b'];
    host.sync.reauthorize();
    await waitUntil(() => phone.hasRecord('a1'));
    await phone.sync.awaitInSync();
    assert.deepStrictEqual([await listed(phone), hellos()], [['a1', 'b1'], before + 1]);
    rights = ['*'];
    host.sync.reauthorize();
    await waitUntil(() => phone.hasRecord('c1'));
  });

  it('should be told once a hello, and never of what was taken back from the node', async (t) => {
    const host = await open(t);
    let rights = ['b'];
    const unit = mount(host, { scopes: () => rights });
    const thin = await greet(unit);
    rights = ['a', 'b'];
    for (let i = 0; i < 3; i++) {
      host.sync.reauthorize();
      await quiet(5);
    }
    assert.deepStrictEqual(thin.told, [{}]);
    await host.sync.revoke('phone', ['a']);
    const held = await greet(unit);
    host.sync.reauthorize();
    await quiet(5);
    assert.deepStrictEqual([held.revoked, held.told], [['a'], []]);
    await host.sync.revoke('phone', ['*']);
    rights = ['*'];
    host.sync.reauthorize();
    await quiet(5);
    assert.deepStrictEqual(held.told, []);
  });
});
