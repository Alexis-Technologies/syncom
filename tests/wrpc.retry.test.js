'use strict';

// A host that refuses for a while — its database of users down, a hub of a cluster on its way out — over the real
// wrpc: what the client's `retry` asks again (a hello, a feed, a snapshot), and what it is kept out of because syncom
// asks again itself (a push, a blob's bytes, a write forwarded between tabs).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createDatabase, memoryEngine } = require('../src/all/all.js');
const { createWrpcLink, createSharedChannel } = require('../src/wrpc/wrpc.js');
const { openShared, PROCEDURES } = require('../src/shared/shared.js');
const { createFakeLocks } = require('./utils/fake-locks.js');
const { waitUntil } = require('./utils/mesh.js');

const optional = (name) => {
  try {
    return require(name);
  } catch (error) {
    if (error?.code === 'MODULE_NOT_FOUND') return null;
    throw error;
  }
};

const wrpc = optional('@alexify/wrpc');
const RETRY = { attempts: Infinity, minDelay: 20, maxDelay: 60 };
const quiet = { logger: false, heartbeat: false, reconnect: { minDelay: 20, maxDelay: 50, jitter: false } };

const open = async (t, path, options = {}) => {
  const db = await createDatabase({ engine: memoryEngine(), path, logger: false, defer: 0, ...options });
  t.after(() => db.close().catch(() => {}));
  return db;
};

const serve = async (t, units) => {
  const router = wrpc.defineRouter(units);
  const server = new wrpc.Server({ router, host: '127.0.0.1', port: 0, protocol: 'http', logger: false });
  await server.listen();
  t.after(() => server.close().catch(() => {}));
  return { server, url: `ws://127.0.0.1:${server.address().port}${server.rpc.basePath}` };
};

const away = () => Object.assign(new Error('The database of users is down'), { code: 503, expose: true });

// A hub whose procedure `name` answers 503 while `state.isDown`, counted, and a node that dials it.
const outage = async (t, name, { retry, state = { isDown: false }, sync = {} } = {}) => {
  const hub = await open(t, 'hub', { sync });
  const unit = hub.sync.unit({ access: 'public' });
  const { handler } = unit[name];
  state.calls = 0;
  const refusing = async (context, args, ...rest) => {
    state.calls++;
    if (state.isDown) throw away();
    return handler(context, args, ...rest);
  };
  const feeding = async function* (context, args, ...rest) {
    state.calls++;
    if (state.isDown) throw away();
    yield* handler(context, args, ...rest);
  };
  const mounted = { ...unit, [name]: { ...unit[name], handler: name === 'changes' ? feeding : refusing } };
  const { server, url } = await serve(t, { syncom: mounted });
  const connect = async () => createWrpcLink(await wrpc.WrpcClient.connect(url, { ...quiet, retry }));
  const node = await open(t, 'node', { sync: { autoStart: false, connect } });
  const errors = [];
  node.sync.on('error', (error) => errors.push(error));
  await node.sync.addNode({ url });
  const drop = () => {
    for (const client of server.rpc.clients) client.close();
  };
  return { hub, node, state, errors, drop, url };
};

const settled = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The feed or the hello refused as the connection comes back, by a client that retries…
const goesOn = async (t, name) => {
  const { hub, node, state, drop } = await outage(t, name, { retry: RETRY });
  await node.sync.start();
  await node.sync.awaitInSync();
  state.isDown = true;
  state.calls = 0;
  drop();
  await waitUntil(() => state.calls > 2);
  const id = await hub.insert({ written: 'meanwhile' });
  state.isDown = false;
  await waitUntil(() => node.hasRecord(id));
  assert.strictEqual(hub.sync.hosted().length, 1);
};

// …and by one that does not.
const isTold = async (t, name) => {
  const { hub, node, state, errors, drop, url } = await outage(t, name);
  await node.sync.start();
  await node.sync.awaitInSync();
  state.isDown = true;
  drop();
  await waitUntil(() => errors.length > 0);
  assert.deepStrictEqual([errors[0].code, errors[0].url], [503, url]);
  const id = await hub.insert({ written: 'meanwhile' });
  const mine = await node.insert({ written: 'here' });
  state.isDown = false;
  await settled(150);
  assert.strictEqual(node.hasRecord(id), false, 'nothing opens it by itself');
  assert.strictEqual(node.sync.peers()[0].subscribed, false);
  const [{ pushed }] = await node.sync.sync(url);
  // A write goes to a host whose feed is closed as ever; one no hello was taken for goes with the next.
  assert.strictEqual(pushed, name === 'hello' ? 1 : 0);
  await waitUntil(() => node.hasRecord(id));
  assert.strictEqual(hub.hasRecord(mine), true);
  assert.strictEqual(hub.sync.hosted().length, 1);
  // Open, it is opened no second time.
  await node.sync.sync(url);
  assert.strictEqual(hub.sync.hosted().length, 1);
};

describe('A host that refuses for a while, over wrpc', { skip: wrpc ? false : '@alexify/wrpc unavailable' }, () => {
  it('should go on by itself where the client retries a hello refused 503 as the connection comes back', (t) =>
    goesOn(t, 'hello'));

  it('should be told of a hello refused 503 where the client does not retry, and open the feed at sync(url)', (t) =>
    isTold(t, 'hello'));

  it('should go on by itself where the client retries a changes refused 503 as the connection comes back', (t) =>
    goesOn(t, 'changes'));

  it('should be told of a changes refused 503 where the client does not retry, and open the feed at sync(url)', (t) =>
    isTold(t, 'changes'));

  it('should take the host’s state once a snapshot refused 503 for a while is answered', async (t) => {
    const state = { isDown: true };
    // Its log no longer reaches back to the start: a newcomer takes the state.
    const sync = { log: { rollAfter: 2 }, retention: { ops: 4 } };
    const { hub, node } = await outage(t, 'snapshot', { retry: RETRY, state, sync });
    const sids = [];
    for (let i = 0; i < 30; i++) sids.push(await hub.insert({ i }));
    assert.ok(hub.log.floor > 1);
    await node.sync.start();
    await waitUntil(() => state.calls > 2);
    assert.strictEqual(node.hasRecord(sids[0]), false);
    state.isDown = false;
    await waitUntil(() => sids.every((sid) => node.hasRecord(sid)));
  });

  it('should tell at once of a push refused 503, and ask again by its own pause alone, however the client retries', async (t) => {
    const { hub, node, state, errors } = await outage(t, 'push', { retry: RETRY });
    await node.sync.start();
    await node.sync.awaitInSync();
    state.isDown = true;
    state.calls = 0;
    const id = await node.insert({ mine: true });
    await waitUntil(() => errors.length > 0);
    await settled(200);
    assert.strictEqual(state.calls, 1, 'the client asked once');
    assert.deepStrictEqual(
      errors.map((error) => error.code),
      [503],
    );
    const [peer] = node.sync.peers();
    assert.deepStrictEqual([peer.behind, peer.subscribed], [true, true]);
    state.isDown = false;
    await node.sync.sync();
    assert.strictEqual(hub.hasRecord(id), true);
  });

  it('should leave what syncom asks again itself out of the client’s retry, a call’s own options kept', async () => {
    const calls = [];
    const client = {
      call: async (method, args, options) => void calls.push([method, options]),
      use() {},
      on() {},
      off() {},
      close() {},
    };
    const link = createWrpcLink(client, { unit: 'replica' });
    for (const name of ['hello', 'prove', 'snapshot', 'push', 'blob', 'bye']) await link.call(`syncom/${name}`, {});
    await link.call('syncom/blobPut', {}, { timeout: 5 });
    await createSharedChannel(client).call('inc', {});
    assert.deepStrictEqual(calls, [
      ['replica/hello', undefined],
      ['replica/prove', undefined],
      ['replica/snapshot', undefined],
      ['replica/push', { retry: false }],
      ['replica/blob', { retry: false }],
      ['replica/bye', { retry: false }],
      ['replica/blobPut', { timeout: 5, retry: false }],
      ['syncom-db/inc', { retry: false }],
    ]);
  });

  it('should apply once an increment whose leader went before it answered, however the client retries, and tell its caller so', async (t) => {
    const tabs = new Set();
    const serves = new Map();
    const runs = [];
    let hasLeft = false;
    const handle = (name) => async (context, args) => {
      const tab = [...tabs].find((candidate) => candidate.leader);
      if (tab === undefined) throw away();
      if (!serves.has(tab)) serves.set(tab, tab.serve());
      const value = await serves.get(tab)[name].handler(context, args);
      if (name !== 'inc') return value;
      runs.push(args.retry);
      // The first leader landed it, and goes with the connection before the answer leaves.
      if (!hasLeft) {
        hasLeft = true;
        tabs.delete(tab);
        context.client.close();
        await tab.close();
      }
      return value;
    };
    const procedures = {};
    for (const name of PROCEDURES) procedures[name] = { access: 'public', handler: handle(name) };
    const { url } = await serve(t, { 'syncom-db': procedures });
    const engine = memoryEngine();
    const locks = createFakeLocks();
    const openTab = async () => {
      const tab = await openShared({
        createDatabase,
        engine,
        path: 'tabs',
        logger: false,
        defer: 0,
        schema: { entities: { Task: {} } },
        election: { locks },
        grace: 20,
        failover: 5000,
        channel: async () => createSharedChannel(await wrpc.WrpcClient.connect(url, { ...quiet, retry: RETRY })),
      });
      tabs.add(tab);
      t.after(() => tab.close().catch(() => {}));
      return tab;
    };
    await openTab();
    const second = await openTab();
    const third = await openTab();
    const sid = await third.insert({ $type: 'Task', title: 'one' });
    await waitUntil(() => third.hasRecord(sid));
    await assert.rejects(() => third.inc(sid, 'edits', 1), { code: 'ALX_ERR_LEADER_LOST', maybeApplied: true });
    await waitUntil(() => second.leader || third.leader);
    const leader = second.leader ? second : third;
    assert.strictEqual((await leader.get(sid)).edits, 1);
    assert.strictEqual(runs[0], false);
    assert.strictEqual(runs.filter((retry) => retry === false).length, 1, 'never a second time as a new write');
  });
});
