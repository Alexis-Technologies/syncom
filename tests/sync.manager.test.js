'use strict';

// Files land at once here (`defer: 0`): what these tests read of the disk is the engine's, not the window's — the window has tests of its own (storage.defer, storage.group).

// The dialing side's edges: registry toggles, manual sync, refusals from the
// link factory, a host that already dials us, a link that cannot stream, and
// failures on the way out.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const syncom = require('../src/all/all.js');
const { createTemp, cleanupTemp } = require('./utils/temp.js');
const { MemoryLink } = require('./utils/memory-link.js');
const { waitUntil, settle } = require('./utils/mesh.js');
const { INVALID_ARGUMENT } = require('./utils/errors.js');

const openTemp = async (t, options = {}) => {
  const dir = await createTemp();
  t.after(() => cleanupTemp(dir));
  const storage = await syncom.createDatabase({ defer: 0, path: dir, logger: false, ...options });
  t.after(() => storage.close().catch(() => {}));
  return storage;
};

describe('SyncManager edges', () => {
  it('should disconnect and reconnect with enableNode, and push on demand with sync(url)', async (t2) => {
    const host = await openTemp(t2);
    const unit = host.sync.unit({ access: 'public', scopes: '*' });
    const links = [];
    const dialer = await openTemp(t2, {
      sync: {
        autoStart: false,
        connect: () => {
          const link = new MemoryLink(unit);
          links.push(link);
          return link;
        },
      },
    });
    assert.strictEqual(dialer.sync.storage, dialer);
    await dialer.sync.addNode({ url: 'mem://host' });
    await dialer.sync.start();
    await waitUntil(() => dialer.sync.peers()[0]?.subscribed);

    await dialer.sync.enableNode('mem://host', false);
    assert.strictEqual(dialer.sync.peers().length, 0);
    assert.strictEqual(dialer.sync.listNodes()[0].enabled, false);
    const id = await dialer.insert({ offline: true });
    assert.strictEqual(await host.get(id), null);

    await dialer.sync.enableNode('mem://host');
    await settle([host, dialer]);
    assert.deepStrictEqual(await host.get(id), { offline: true });
    assert.strictEqual(links.length, 2, 'a fresh link per connect');
    await assert.rejects(() => dialer.sync.enableNode('mem://nope'), /not found/);

    const results = await dialer.sync.sync('mem://host');
    assert.deepStrictEqual(results, [{ url: 'mem://host', pushed: 0 }]);
    assert.deepStrictEqual(await dialer.sync.sync('mem://unknown'), []);
    assert.strictEqual((await dialer.sync.sync()).length, 1);
    // start() twice is a no-op; removing a connected node drops its link.
    await dialer.sync.start();
    await dialer.sync.removeNode('mem://host');
    assert.strictEqual(dialer.sync.peers().length, 0);
  });

  it('should end the feeds a node hosts when it closes, never leave a dialer parked on a closed database', async (t2) => {
    const host = await openTemp(t2);
    const unit = host.sync.unit({ access: 'public', scopes: '*' });
    const dialer = await openTemp(t2, { sync: { autoStart: false, connect: () => new MemoryLink(unit) } });
    await dialer.sync.addNode({ url: 'mem://host' });
    await dialer.sync.start();
    await waitUntil(() => dialer.sync.peers()[0]?.subscribed && dialer.sync.peers()[0]?.caughtUp);
    assert.strictEqual(host.sync.hosted().length, 1);
    await host.close();
    await waitUntil(() => host.sync.hosted().length === 0, { timeout: 3000 });
    // stop() alone leaves the hosting as it is: only a close ends it.
    const other = await openTemp(t2);
    const served = other.sync.unit({ access: 'public', scopes: '*' });
    const again = await openTemp(t2, { sync: { autoStart: false, connect: () => new MemoryLink(served) } });
    await again.sync.addNode({ url: 'mem://other' });
    await again.sync.start();
    await waitUntil(() => other.sync.hosted().length === 1);
    await other.sync.stop();
    assert.strictEqual(other.sync.hosted().length, 1);
  });

  it('should keep replicating after the application takes its listeners off with a bare off() or clear()', async (t2) => {
    const host = await openTemp(t2);
    const unit = host.sync.unit({ access: 'public', scopes: '*' });
    const dialer = await openTemp(t2, { sync: { autoStart: false, connect: () => new MemoryLink(unit) } });
    await dialer.sync.addNode({ url: 'mem://host' });
    await dialer.sync.start();
    await waitUntil(() => dialer.sync.peers()[0]?.subscribed);
    dialer.on('change', () => {});
    dialer.off('change');
    dialer.clear();
    host.clear('change');
    const id = await dialer.insert({ after: 'off' });
    await settle([host, dialer]);
    assert.deepStrictEqual(await host.get(id), { after: 'off' }, 'the relay was syncom’s own, left by off()');
    const back = await host.insert({ from: 'host' });
    await settle([host, dialer]);
    assert.deepStrictEqual(await dialer.get(back), { from: 'host' });
  });

  it('should report a connect() that rejects with no Error as SYNC_FAILED, the value its cause, never a throw in the catch', async (t2) => {
    const errors = [];
    const frozen = Object.freeze(new Error('frozen'));
    const reasons = ['a string', undefined, frozen];
    let n = 0;
    const dialer = await openTemp(t2, {
      sync: { autoStart: false, connect: async () => Promise.reject(reasons[n++ % reasons.length]) },
    });
    dialer.sync.on('error', (error) => errors.push(error));
    await dialer.sync.addNode({ url: 'mem://a' });
    await dialer.sync.addNode({ url: 'mem://b' });
    await dialer.sync.addNode({ url: 'mem://c' });
    await dialer.sync.start();
    await waitUntil(() => errors.length >= 3);
    for (const error of errors) {
      assert.strictEqual(error.code, 'ALX_ERR_SYNC_FAILED');
      assert.ok(['mem://a', 'mem://b', 'mem://c'].includes(error.url));
    }
    const causes = new Set(errors.map((error) => error.cause));
    assert.ok(causes.has('a string') && causes.has(undefined) && causes.has(frozen));
    assert.strictEqual(Object.hasOwn(frozen, 'url'), false, 'a frozen error is never touched');
  });

  it('should report a connect() that does not yield a link, not throw', async (t2) => {
    const errors = [];
    const dialer = await openTemp(t2, { sync: { autoStart: false, connect: () => ({ call() {} }) } });
    dialer.sync.on('error', (error) => errors.push(error));
    await dialer.sync.addNode({ url: 'mem://bad' });
    await dialer.sync.start();
    await waitUntil(() => errors.length > 0);
    assert.match(errors[0].message, /must return a SyncLink/);
    assert.strictEqual(errors[0].url, 'mem://bad');
    // Without an error listener the failure goes to the logger only.
    const quiet = await openTemp(t2, {
      sync: {
        autoStart: false,
        connect: () => {
          throw new Error('boom');
        },
      },
    });
    await quiet.sync.addNode({ url: 'mem://bad' });
    await quiet.sync.start();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.strictEqual(quiet.sync.peers()[0].connected, false);
  });

  it('should dial again at the next sync() after a dial that failed', async (t2) => {
    const host = await openTemp(t2);
    const unit = host.sync.unit({ access: 'public', scopes: '*' });
    let down = true;
    const dialer = await openTemp(t2, {
      sync: {
        autoStart: false,
        connect: () => {
          if (down) throw new Error('host down');
          return new MemoryLink(unit);
        },
      },
    });
    const errors = [];
    dialer.sync.on('error', (error) => errors.push(error));
    const id = await dialer.insert({ n: 1 });
    await dialer.sync.addNode({ url: 'mem://host' });
    await dialer.sync.start();
    await waitUntil(() => errors.length > 0);
    assert.deepStrictEqual(
      dialer.sync.peers().map((peer) => [peer.url, peer.connected, peer.lastError?.message]),
      [['mem://host', false, 'host down']],
    );
    down = false;
    await dialer.sync.sync();
    await waitUntil(async () => (await host.get(id)) !== null);
    assert.strictEqual(dialer.sync.peers()[0].connected, true);
  });

  it('should hang up when a host that already dials us answers duplicate', async (t2) => {
    const host = await openTemp(t2);
    const unit = host.sync.unit({ access: 'public', scopes: '*' });
    class Duplicate extends MemoryLink {
      async call(method, args) {
        if (method === 'syncom/hello') return { node: 'other', duplicate: true };
        return super.call(method, args);
      }

      close() {
        super.close();
        throw new Error('already closed');
      }
    }
    const dialer = await openTemp(t2, { sync: { autoStart: false, connect: () => new Duplicate(unit) } });
    await dialer.sync.addNode({ url: 'mem://host' });
    await dialer.sync.start();
    await waitUntil(() => dialer.sync.peers().length === 0);
    // The throwing close() was swallowed; a bad hello is an error event.
    const errors = [];
    class Bad extends MemoryLink {
      async call() {
        return { nope: true };
      }
    }
    const other = await openTemp(t2, { sync: { autoStart: false, connect: () => new Bad(unit) } });
    other.sync.on('error', (error) => errors.push(error));
    await other.sync.addNode({ url: 'mem://host' });
    await other.sync.start();
    await waitUntil(() => errors.length > 0);
    assert.match(errors[0].message, /Bad hello/);
    assert.strictEqual(errors[0].code, 'ALX_ERR_BAD_HELLO');
  });

  it('should need a link that can read streams for a streamed snapshot', async (t2) => {
    const host = await openTemp(t2, { sync: { log: { rollAfter: 2 }, retention: { ops: 4 } } });
    for (let i = 0; i < 8; i++) await host.insert({ i });
    const unit = host.sync.unit({ access: 'public', scopes: '*' });
    // A link whose "client" claims binary support but that cannot stream.
    class Binary extends MemoryLink {
      constructor(u) {
        super(u);
        this.client.binary = true;
        this.client.createStream = (name, size) => ({ id: 's1', size, writeAll: async () => true, end() {} });
      }
    }
    const errors = [];
    const dialer = await openTemp(t2, { sync: { autoStart: false, connect: () => new Binary(unit) } });
    dialer.sync.on('error', (error) => errors.push(error));
    await dialer.sync.addNode({ url: 'mem://host' });
    await dialer.sync.start();
    await waitUntil(() => errors.length > 0);
    assert.match(errors[0].message, /cannot read streams/);
    assert.strictEqual(errors[0].code, 'ALX_ERR_STREAMS_UNSUPPORTED');
  });

  it('should stop a bootstrap with BAD_PAGE on a page without records, a cursor that does not move on, a stream past maxPageBytes', async (t2) => {
    const host = await openTemp(t2, { sync: { log: { rollAfter: 2 }, retention: { ops: 4 } } });
    for (let i = 0; i < 8; i++) await host.insert({ i });
    const unit = host.sync.unit({ access: 'public', scopes: '*', pageSize: 2 });
    const reasons = async (Link, sync = {}) => {
      const errors = [];
      const dialer = await openTemp(t2, { sync: { autoStart: false, connect: () => new Link(unit), ...sync } });
      dialer.sync.on('error', (error) => errors.push(error));
      await dialer.sync.addNode({ url: 'mem://host' });
      await dialer.sync.start();
      await waitUntil(() => errors.some((error) => error.code === 'ALX_ERR_BAD_PAGE'));
      const bad = errors.find((error) => error.code === 'ALX_ERR_BAD_PAGE');
      assert.strictEqual(bad.url, 'mem://host');
      return bad.reason;
    };
    // The host's second page comes back with the cursor it was asked from: it would page for ever.
    class Loop extends MemoryLink {
      async call(method, args) {
        const answer = await super.call(method, args);
        return method === 'syncom/snapshot' && args.cursor !== null ? { ...answer, cursor: args.cursor } : answer;
      }
    }
    assert.strictEqual(await reasons(Loop), 'cursor');
    class Bare extends MemoryLink {
      async call(method, args) {
        const answer = await super.call(method, args);
        if (method !== 'syncom/snapshot') return answer;
        const { records, ...rest } = answer;
        void records;
        return rest;
      }
    }
    assert.strictEqual(await reasons(Bare), 'shape');
    // A streamed page that never ends.
    class Endless extends MemoryLink {
      async call(method, args) {
        const answer = await super.call(method, args);
        return method === 'syncom/snapshot'
          ? { id: 's1', eventId: answer.eventId, vector: answer.vector, cursor: null }
          : answer;
      }

      async *stream() {
        for (;;) yield `${JSON.stringify({ sid: 'x', data: { pad: 'p'.repeat(1000) }, meta: {} })}\n`;
      }
    }
    assert.strictEqual(await reasons(Endless, { maxPageBytes: 64 * 1024 }), 'bytes');
    await assert.rejects(() => openTemp(t2, { sync: { autoStart: false, maxPageBytes: 0 } }), INVALID_ARGUMENT);
  });

  it('should report a push that fails mid-flight and recompute it from the vector', async (t2) => {
    const host = await openTemp(t2);
    const unit = host.sync.unit({ access: 'public', scopes: '*' });
    let failing = false;
    class Flaky extends MemoryLink {
      async call(method, args) {
        if (failing && method === 'syncom/push') throw Object.assign(new Error('flaky'), { code: 503 });
        return super.call(method, args);
      }
    }
    const link = new Flaky(unit);
    const errors = [];
    const dialer = await openTemp(t2, { sync: { autoStart: false, connect: () => link } });
    dialer.sync.on('error', (error) => errors.push(error));
    await dialer.sync.addNode({ url: 'mem://host' });
    await dialer.sync.start();
    await waitUntil(() => dialer.sync.peers()[0]?.subscribed);

    failing = true;
    const id = await dialer.insert({ n: 1 });
    await waitUntil(() => errors.length > 0);
    assert.match(errors[0].message, /flaky/);
    assert.strictEqual(await host.get(id), null);
    failing = false;
    // The next handshake (a reconnect) pushes what the host still lacks.
    link.disconnect();
    await link.reconnect();
    await settle([host, dialer]);
    assert.deepStrictEqual(await host.get(id), { n: 1 });
  });

  it('should adopt only the vector keys of its scopes in a scoped late joiner', async (t2) => {
    const scope = (id, data) => data.$type ?? '*';
    const host = await openTemp(t2, { sync: { scope, log: { rollAfter: 2 }, retention: { ops: 4 } } });
    const doc = await host.insert({ $type: 'Doc', n: 1 });
    for (let i = 0; i < 8; i++) await host.insert({ $type: 'Other', i });
    const unit = host.sync.unit({ access: 'public', scopes: '*' });
    const dialer = await openTemp(t2, { sync: { scope, autoStart: false, connect: () => new MemoryLink(unit) } });
    await dialer.sync.addNode({ url: 'mem://host', scopes: ['Doc'] });
    const bootstraps = [];
    dialer.sync.on('bootstrap', (event) => bootstraps.push(event));
    await dialer.sync.start();
    await waitUntil(() => bootstraps.length > 0);
    await waitUntil(() => dialer.sync.peers()[0]?.subscribed);
    assert.deepStrictEqual(await dialer.get(doc), { $type: 'Doc', n: 1 });
    assert.strictEqual((await dialer.list()).length, 1, 'Other records were not in the snapshot');
    const keys = Object.keys(dialer.vector);
    assert.ok(keys.includes(`${host.nodeId}@Doc`));
    assert.ok(!keys.includes(`${host.nodeId}@Other`), 'a scope we did not ask for is not claimed');
  });

  it('should report a peer bootstrapping while its snapshot is joined, and not once the bootstrap is told', async (t2) => {
    const host = await openTemp(t2, { sync: { log: { rollAfter: 2 }, retention: { ops: 4 } } });
    for (let i = 0; i < 8; i++) await host.insert({ i });
    const unit = host.sync.unit({ access: 'public', scopes: '*' });
    const during = [];
    const dialer = await openTemp(t2, {
      sync: {
        autoStart: false,
        connect: () => new MemoryLink(unit),
        hooks: { beforeBootstrap: () => void during.push(dialer.sync.peers()[0].bootstrapping) },
      },
    });
    const after = [];
    dialer.sync.on('bootstrap', () => after.push(dialer.sync.peers()[0].bootstrapping));
    await dialer.sync.addNode({ url: 'mem://host' });
    await dialer.sync.start();
    await settle([host, dialer]);
    assert.deepStrictEqual(during, [true]);
    assert.deepStrictEqual(after, [true], 'told before the join returns');
    assert.strictEqual(dialer.sync.peers()[0].bootstrapping, false);
  });

  it('should report a subscription error that is not "hello first"', async (t2) => {
    const host = await openTemp(t2);
    const unit = host.sync.unit({ access: 'public', scopes: '*' });
    const link = new MemoryLink(unit);
    const errors = [];
    const dialer = await openTemp(t2, { sync: { autoStart: false, connect: () => link } });
    dialer.sync.on('error', (error) => errors.push(error));
    await dialer.sync.addNode({ url: 'mem://host' });
    await dialer.sync.start();
    await waitUntil(() => dialer.sync.peers()[0]?.subscribed);
    // Break the feed from the host side: the generator throws on its next pull.
    const original = unit.changes.handler;
    // oxlint-disable-next-line require-yield -- a feed that fails before its first page
    unit.changes.handler = async function* () {
      throw new Error('feed broke');
    };
    link.disconnect();
    await link.reconnect({ freshClient: false });
    await waitUntil(() => errors.some((error) => error.code === 500));
    unit.changes.handler = original;
  });
});

describe('SyncManager: events are contained', () => {
  it('should open its feed itself after a reconnect: the one before the drop is let go of, whatever the link restores', async (t2) => {
    const host = await openTemp(t2);
    let link = null;
    const unit = host.sync.unit({ access: 'public', scopes: '*' });
    const connect = async () => (link = new MemoryLink(unit));
    const node = await openTemp(t2, { sync: { autoStart: false, connect } });
    await node.sync.addNode({ url: 'mem://host' });
    await node.sync.start();
    await node.sync.awaitInSync();
    for (let round = 0; round < 3; round++) {
      link.disconnect();
      // The host kept the client: a feed the link restored would be served beside the one opened after the hello.
      await link.reconnect({ freshClient: false });
      await waitUntil(() => node.sync.peers()[0].subscribed);
      await settle([host, node]);
    }
    assert.strictEqual(host.sync.hosted().length, 1);
    const id = await host.insert({ n: 1 });
    await waitUntil(() => node.hasRecord(id));
    assert.strictEqual(node.sync.peers()[0].subscribed, true);
  });

  it('should not break the handshake or the feed when listeners throw', async (t2) => {
    const entries = [];
    const logger = { warn: (entry) => entries.push(entry), info() {}, debug() {}, error() {} };
    const host = await openTemp(t2, { logger });
    const unit = host.sync.unit({ access: 'public', scopes: '*' });
    const dialer = await openTemp(t2, { logger, sync: { autoStart: false, connect: () => new MemoryLink(unit) } });
    for (const event of ['peer', 'sync', 'bootstrap', 'error']) {
      dialer.sync.on(event, () => {
        throw new Error(`${event} boom`);
      });
    }
    await dialer.sync.addNode({ url: 'mem://host' });
    await dialer.sync.start();
    const id = await dialer.insert({ through: true });
    await settle([host, dialer]);
    assert.deepStrictEqual(await host.get(id), { through: true });
    await new Promise((resolve) => setImmediate(resolve));
    const names = new Set(entries.filter((e) => e.event === 'listener.error').map((e) => e.name));
    assert.ok(names.has('peer') && names.has('sync'), `logged: ${[...names].join(', ')}`);
  });
});

describe('SyncManager: the registry on disk', () => {
  it('should report and skip a torn registry file, not fatal to the open', async (t) => {
    const fs = require('node:fs/promises');
    const path = require('node:path');
    const dir = await createTemp();
    t.after(() => cleanupTemp(dir));
    const warnings = [];
    const logger = { warn: (entry) => warnings.push(entry), debug() {}, info() {}, error() {} };
    const first = await syncom.createDatabase({ defer: 0, path: dir, logger });
    await first.sync.addNode({ url: 'mem://a' });
    await first.sync.addNode({ url: 'mem://b' });
    await first.close();
    // The file of mem://a as the files engine laid it down: `%3A` holds capitals, so its name is marked (`^…`).
    const names = await fs.readdir(path.join(dir, 'remote'));
    const torn = names.find((name) => name.startsWith(encodeURIComponent('mem://a').toLowerCase()));
    await fs.writeFile(path.join(dir, 'remote', torn), '{torn');
    const second = await syncom.createDatabase({ defer: 0, path: dir, logger });
    t.after(() => second.close());
    assert.deepStrictEqual(
      second.sync.listNodes().map((node) => node.url),
      ['mem://b'],
    );
    assert.ok(warnings.some((entry) => entry.event === 'sync.node.unreadable'));
  });
});
