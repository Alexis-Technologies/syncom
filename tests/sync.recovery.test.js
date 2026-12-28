'use strict';

// What a dialer does after a push fails: it falls behind, and is caught up
// from the vector at the next sign of life on the link — never by a timer,
// never by a page silently dropped. Plus the things that keep a push honest:
// one at a time per peer, a bounded outbox, a vector learned from the feed.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const syncom = require('../src/all/all.js');
const { packOps } = require('../src/sync/wire.js');
const { createTemp, cleanupTemp } = require('./utils/temp.js');
const { MemoryLink } = require('./utils/memory-link.js');
const { waitUntil } = require('./utils/mesh.js');
const { INVALID_ARGUMENT } = require('./utils/errors.js');

const openTemp = async (t, options = {}) => {
  const dir = await createTemp();
  t.after(() => cleanupTemp(dir));
  const storage = await syncom.createDatabase({ path: dir, logger: false, ...options });
  t.after(() => storage.close().catch(() => {}));
  return storage;
};

const remoteOp = (origin, seq, type, id, extra = {}) => ({
  origin,
  seq,
  ts: Date.now() + seq,
  type,
  sid: id,
  ...extra,
});

// A link whose `syncom/push` calls the test can fail, hang or slow down.
const flaky = (unit, control) => {
  const link = new MemoryLink(unit, { latency: control.latency });
  const call = link.call.bind(link);
  link.call = async (method, args) => {
    if (method === 'syncom/push') {
      control.inflight = (control.inflight ?? 0) + 1;
      control.calls = (control.calls ?? 0) + 1;
      control.maxInflight = Math.max(control.maxInflight ?? 0, control.inflight);
      try {
        if (control.hang) return await new Promise(() => {});
        if (control.failNext) {
          control.failNext = false;
          throw Object.assign(new Error('flaky link'), { code: 503 });
        }
        const answer = await call(method, args);
        if (control.gate) await control.gate;
        return answer;
      } finally {
        control.inflight--;
      }
    }
    return call(method, args);
  };
  control.reconnect = () => link.reconnect();
  return link;
};

describe('a failed push and the recovery at the next sign of life', () => {
  it('should leave nothing queued for a host the link was lost to: the next hello carries it, and the node is in sync', async (t) => {
    const host = await openTemp(t);
    const control = {};
    let link = null;
    const connect = () => (link = flaky(host.sync.unit({ access: 'public' }), control));
    const dialer = await openTemp(t, { defer: 0, sync: { connect, autoStart: false } });
    await dialer.sync.addNode({ url: 'mem://host' });
    await dialer.sync.start();
    await dialer.sync.awaitInSync();
    // One push is answered, the link goes behind its answer, and an op waits for its turn behind that push.
    const gate = Promise.withResolvers();
    control.gate = gate.promise;
    await dialer.set('a', { n: 1 });
    await waitUntil(async () => (await host.get('a')) !== null);
    await dialer.set('b', { n: 2 });
    control.gate = null;
    link.disconnect();
    gate.resolve();
    await waitUntil(() => control.inflight === 0);
    await link.reconnect();
    await waitUntil(async () => (await host.get('b')) !== null);
    // Nobody writes any more: it was in sync with the next write alone.
    await dialer.sync.awaitInSync({ signal: AbortSignal.timeout(5000) });
    assert.strictEqual(dialer.sync.peers()[0].pending, 0);
  });

  it('should trigger the recovery on a page from the host', async (t2) => {
    const host = await openTemp(t2);
    const unit = host.sync.unit({ access: 'public' });
    const control = {};
    const dialer = await openTemp(t2, { sync: { autoStart: false, connect: () => flaky(unit, control) } });
    const errors = [];
    dialer.sync.on('error', (error) => errors.push(error));
    await dialer.sync.addNode({ url: 'mem://host' });
    await dialer.sync.start();
    await waitUntil(() => dialer.sync.peers()[0]?.subscribed);
    control.failNext = true;
    const lost = await dialer.insert({ n: 1 });
    await waitUntil(() => errors.length > 0);
    assert.strictEqual(errors[0].code, 503);
    assert.strictEqual(dialer.sync.peers()[0].behind, true);
    assert.strictEqual(await host.get(lost), null);
    // The host writes: its feed delivers a page, the dialer sees the link is alive and recovers.
    const fromHost = await host.insert({ from: 'host' });
    await waitUntil(async () => (await host.get(lost)) !== null);
    assert.deepStrictEqual(await host.get(lost), { n: 1 }, 'pushed from the vector, not from the dropped outbox');
    assert.deepStrictEqual(await dialer.get(fromHost), { from: 'host' });
    await waitUntil(() => !dialer.sync.peers()[0].behind);
    assert.strictEqual(errors.length, 1, 'no second error: the recovery went through');
  });

  it('should trigger the recovery on an op to relay, carrying what was dropped with it', async (t2) => {
    const host = await openTemp(t2);
    const unit = host.sync.unit({ access: 'public' });
    const control = {};
    const dialer = await openTemp(t2, { sync: { autoStart: false, connect: () => flaky(unit, control) } });
    const errors = [];
    dialer.sync.on('error', (error) => errors.push(error));
    await dialer.sync.addNode({ url: 'mem://host' });
    await dialer.sync.start();
    await waitUntil(() => dialer.sync.peers()[0]?.subscribed);
    control.failNext = true;
    const first = await dialer.insert({ n: 1 });
    await waitUntil(() => dialer.sync.peers()[0].behind);
    const second = await dialer.insert({ n: 2 });
    await waitUntil(async () => (await host.get(second)) !== null);
    assert.deepStrictEqual(await host.get(first), { n: 1 }, 'the dropped op travelled with the recovery');
    // The host holds the ops before its answer is back: `behind` clears with the answer.
    await waitUntil(() => !dialer.sync.peers()[0].behind);
    assert.strictEqual(errors.length, 1);
    // A manual sync() is a recovery too, and clears the flag.
    control.failNext = true;
    const third = await dialer.insert({ n: 3 });
    await waitUntil(() => dialer.sync.peers()[0].behind);
    const [{ pushed }] = await dialer.sync.sync('mem://host');
    assert.strictEqual(pushed, 1);
    assert.deepStrictEqual(await host.get(third), { n: 3 });
    assert.strictEqual(dialer.sync.peers()[0].behind, false);
  });

  it('should push an op written while a peer is caught up, by a recovery, a sync() or a handshake', async (t2) => {
    for (const way of ['recovery', 'sync()', 'handshake']) {
      const host = await openTemp(t2);
      const unit = host.sync.unit({ access: 'public' });
      const control = {};
      const dialer = await openTemp(t2, { sync: { autoStart: false, connect: () => flaky(unit, control) } });
      dialer.sync.on('error', () => {});
      await dialer.sync.addNode({ url: 'mem://host' });
      await dialer.sync.start();
      await waitUntil(() => dialer.sync.peers()[0]?.caughtUp);
      control.failNext = true;
      await dialer.insert({ n: 'lost' });
      await waitUntil(() => dialer.sync.peers()[0].behind);
      // The push that catches the host up stands until it is let go of; a write lands behind its back.
      let release = null;
      control.gate = new Promise((resolve) => void (release = resolve));
      const before = control.calls;
      let caughtUp = null;
      if (way === 'recovery') await host.insert({ n: 'a sign of life' });
      else if (way === 'sync()') caughtUp = dialer.sync.sync('mem://host');
      else caughtUp = control.reconnect();
      await waitUntil(() => control.calls > before);
      const during = await dialer.insert({ n: 'during' });
      control.gate = null;
      release();
      await caughtUp;
      await waitUntil(() => host.hasRecord(during)).catch(() => assert.fail(way));
      await dialer.sync.awaitInSync();
      assert.strictEqual(dialer.sync.peers()[0].behind, false);
    }
  });

  it('should never overlap pushes to one peer: handshake, relay and sync() take turns', async (t2) => {
    const host = await openTemp(t2);
    const unit = host.sync.unit({ access: 'public' });
    const control = { latency: 15 };
    const dialer = await openTemp(t2, { sync: { autoStart: false, connect: () => flaky(unit, control) } });
    await dialer.sync.addNode({ url: 'mem://host' });
    await dialer.sync.start();
    await waitUntil(() => dialer.sync.peers()[0]?.subscribed);
    const ids = [];
    const writes = [];
    for (let i = 0; i < 4; i++) writes.push(dialer.insert({ i }).then((id) => ids.push(id)));
    const manual = dialer.sync.sync();
    await Promise.all([...writes, manual]);
    await waitUntil(async () => (await host.list()).length === 4);
    assert.strictEqual(control.maxInflight, 1, 'one push in flight at a time');
    assert.deepStrictEqual((await host.list()).sort(), ids.sort());
  });

  it('should bound the outbox: beyond maxOutbox the backlog is dropped and the peer is behind', async (t2) => {
    const host = await openTemp(t2);
    const unit = host.sync.unit({ access: 'public' });
    const control = {};
    const warnings = [];
    const logger = { warn: (entry) => warnings.push(entry), debug() {}, info() {}, error() {} };
    const dialer = await openTemp(t2, {
      logger,
      sync: { autoStart: false, maxOutbox: 3, connect: () => flaky(unit, control) },
    });
    await dialer.sync.addNode({ url: 'mem://host' });
    await dialer.sync.start();
    await waitUntil(() => dialer.sync.peers()[0]?.subscribed);
    control.hang = true; // the push in flight never answers; what follows queues
    for (let i = 0; i < 6; i++) await dialer.insert({ i });
    const [peer] = dialer.sync.peers();
    assert.strictEqual(peer.behind, true);
    assert.ok(peer.pending <= 4, `pending ${peer.pending}`);
    const dropped = warnings.find((entry) => entry.event === 'sync.outbox.dropped');
    assert.ok(dropped, 'reported');
    assert.strictEqual(dropped.url, 'mem://host');
    await assert.rejects(() => openTemp(t2, { sync: { maxOutbox: 'lots' } }), INVALID_ARGUMENT);
    await assert.rejects(() => openTemp(t2, { sync: { maxOutbox: 0 } }), INVALID_ARGUMENT);
  });
});

describe('the vector a push and a page carry', () => {
  it("should teach the dialer the host's vector from a received page: nothing is relayed back", async (t2) => {
    const host = await openTemp(t2);
    const unit = host.sync.unit({ access: 'public' });
    const dialer = await openTemp(t2, { sync: { autoStart: false, connect: () => new MemoryLink(unit) } });
    await dialer.sync.addNode({ url: 'mem://host' });
    await dialer.sync.start();
    await waitUntil(() => dialer.sync.peers()[0]?.subscribed);
    // A third party's op lands on the host after the hello: the dialer learns
    // of it from the feed, and must not offer it back at the next push.
    await host.applyRemote([remoteOp('third', 1, 'write', 'x', { data: { n: 1 } })]);
    await waitUntil(async () => (await dialer.get('x')) !== null);
    const [{ pushed }] = await dialer.sync.sync('mem://host');
    assert.strictEqual(pushed, 0, 'the feed said the host has it');
  });

  it('should answer a push with the keys it touched, and carry no vector on a second snapshot page', async (t2) => {
    const host = await openTemp(t2);
    for (let i = 0; i < 3; i++) await host.insert({ i });
    const unit = host.sync.unit({ access: 'public', pageSize: 2 });
    const link = new MemoryLink(unit);
    await link.call('syncom/hello', { node: 'peer', version: 1 });
    const answer = await link.call('syncom/push', {
      ops: packOps([remoteOp('a', 1, 'write', 'a1', { data: {} }), remoteOp('b', 1, 'write', 'b1', { data: {} })]),
    });
    assert.deepStrictEqual(answer.vector, { a: 1, b: 1 }, "the host's own key is not repeated");
    // At rest: the position of a snapshot is before what waits for the deferred window.
    await host.flush();
    const first = await link.call('syncom/snapshot', {});
    assert.deepStrictEqual(first.vector, host.vector);
    assert.ok(first.cursor);
    const second = await link.call('syncom/snapshot', { cursor: first.cursor });
    assert.strictEqual(second.vector, undefined);
    const third = await link.call('syncom/snapshot', { cursor: second.cursor });
    assert.strictEqual(third.vector, undefined);
    assert.strictEqual(third.cursor, null);
    assert.deepStrictEqual(
      [first, second, third].map((page) => page.records.length),
      [2, 2, 1],
    );
  });

  it('should report a host that keeps answering 428 as a loop, not greet it forever', async (t2) => {
    const host = await openTemp(t2);
    const unit = host.sync.unit({ access: 'public' });
    const connect = () => {
      const link = new MemoryLink(unit);
      const call = link.call.bind(link);
      // The host forgets us right after every hello.
      link.call = async (method, args) => {
        const result = await call(method, args);
        if (method === 'syncom/hello') delete link.client.data.syncom;
        return result;
      };
      return link;
    };
    const dialer = await openTemp(t2, { sync: { autoStart: false, connect } });
    const errors = [];
    dialer.sync.on('error', (error) => errors.push(error));
    await dialer.sync.addNode({ url: 'mem://host' });
    await dialer.sync.start();
    await waitUntil(() => errors.some((error) => error.code === 'ALX_ERR_HANDSHAKE_LOOP'));
    const [peer] = dialer.sync.peers();
    assert.strictEqual(peer.subscribed, false);
    assert.strictEqual(peer.connected, true, 'the link is up; the host is the problem');
  });

  it('should move the cursor on a page of nothing but echoes and announce nothing', async (t2) => {
    const host = await openTemp(t2);
    const unit = host.sync.unit({ access: 'public' });
    const dialer = await openTemp(t2, { sync: { autoStart: false, connect: () => new MemoryLink(unit) } });
    const events = [];
    dialer.sync.on('sync', (event) => events.push(event));
    await dialer.sync.addNode({ url: 'mem://host' });
    await dialer.sync.start();
    await waitUntil(() => dialer.sync.peers()[0]?.subscribed);
    const id = await dialer.insert({ n: 1 });
    await waitUntil(async () => (await host.get(id)) !== null);
    await waitUntil(() => dialer.sync.peers()[0].cursor === host.log.lastEventId);
    assert.ok(
      events.every((event) => event.received === undefined || event.received > 0),
      JSON.stringify(events),
    );
  });
});

describe('close()', () => {
  it('should refuse writes from the moment close() is called', async (t) => {
    const storage = await openTemp(t);
    await storage.insert({ n: 1 });
    const closing = storage.close();
    await assert.rejects(() => storage.insert({ n: 2 }), /closed/);
    await closing;
    await assert.rejects(() => storage.insert({ n: 3 }), /closed/);
  });
});
