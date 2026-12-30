'use strict';

// Files land at once here (`defer: 0`): what these tests read of the disk is the engine's, not the window's — the window has tests of its own (storage.defer, storage.group).

// The real thing: syncom nodes hosted by wrpc Servers, dialed through
// WrpcClients over WebSocket. Skips (never fails) when @alexify/wrpc is not
// installed, the way wrpc's own adapter suites treat their frameworks.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const syncom = require('../src/all/all.js');
const { createWrpcLink } = require('../src/wrpc/wrpc.js');
const { createTemp, cleanupTemp } = require('./utils/temp.js');
const { settle, untilAttached, waitUntil } = require('./utils/mesh.js');
const { createPresence } = require('../src/presence/presence.js');
const { attachments } = require('../src/attachments/attachments.js');
const { hashBytes } = require('../src/crypto/digest.js');

// Skip only when the module is not there; a broken one is a failure to see.
const optional = (name) => {
  try {
    return require(name);
  } catch (error) {
    if (error?.code === 'MODULE_NOT_FOUND') return null;
    throw error;
  }
};

const wrpc = optional('@alexify/wrpc');
// A transport of the client's is a class of its subpath (wrpc 5): ClientRtcTransport, ClientSseTransport,
// ClientEventTransport over a worker's port; the broker subpath holds the in-process broker.
const webrtc = wrpc && optional('@alexify/wrpc/webrtc');
const sse = wrpc && optional('@alexify/wrpc/sse');
const workers = wrpc && optional('@alexify/wrpc/worker');
// A router beside the proxy of a browser's worker (wrpc 5.1).
const workerRouter = wrpc && optional('@alexify/wrpc/worker/router');
const brokers = wrpc && optional('@alexify/wrpc/broker');
const gates = wrpc && optional('@alexify/wrpc/auth/gate');
const { PROTOCOL } = require('../src/sync/protocol.js');
const { MessageChannel } = require('node:worker_threads');
const { openShared, PROCEDURES } = require('../src/shared/shared.js');
const { createSharedChannel } = require('../src/wrpc/wrpc.js');
const { createFakeLocks } = require('./utils/fake-locks.js');
const { createChannelPair } = require('./utils/fake-channel.js');
const { blobsEngine } = require('../src/blobs/blobs.js');
const { film, hollowStore } = require('./utils/hollow-store.js');
const { refusalOf } = require('./utils/refusal.js');
const { withoutWebSocket } = require('./utils/no-websocket.js');

const MIB = 1024 * 1024;

const openTemp = async (t, options = {}) => {
  const dir = await createTemp();
  t.after(() => cleanupTemp(dir));
  const storage = await syncom.createDatabase({ defer: 0, path: dir, logger: false, ...options });
  t.after(() => storage.close().catch(() => {}));
  return storage;
};

// wrpc's own boot pattern: port 0, quiet logger, teardown registered at once.
const host = async (t, storage, unitOptions = { access: 'public', scopes: '*' }, port = 0, serverOptions = {}) => {
  const router = wrpc.defineRouter({ syncom: storage.sync.unit(unitOptions) });
  const server = new wrpc.Server({
    router,
    host: '127.0.0.1',
    port,
    protocol: 'http',
    logger: false,
    ...serverOptions,
  });
  await server.listen();
  t.after(() => server.close().catch(() => {}));
  const address = server.address();
  return { server, url: `ws://127.0.0.1:${address.port}${server.rpc.basePath}`, port: address.port };
};

// The rate-limit recipe of docs/guide/server.md: a window per procedure, a count per user in it — or per address
// where nobody signed in. Never per client: over HTTP every request is a client of its own.
const rateLimitRecipe = () => {
  const windows = new Map();
  return (context) => {
    const config = context.procedure.meta?.rateLimit;
    if (!config) return;
    const now = Date.now();
    let open = windows.get(context.procedure);
    if (!open || now - open.start >= config.windowMs) {
      windows.set(context.procedure, (open = { start: now, counts: new Map() }));
    }
    const key = context.session?.state.id ?? context.client.meta.remoteAddress;
    const used = (open.counts.get(key) ?? 0) + 1;
    open.counts.set(key, used);
    if (used > config.limit) {
      const error = new Error('Rate limit exceeded');
      error.code = 429;
      error.expose = true;
      throw error;
    }
  };
};

// A 256 MiB attachment put on a dialer and uploaded to its host over `dial`, both over stores that keep no bytes
// (tests/utils/hollow-store.js) and the host's storing slowly: kept — the host commits a stream only if it is the
// digest's bytes — with the dialer's read held to what the host stored and the process holding a fraction of it.
const LARGE = 256 * MIB;
const carryLarge = async (t, { h, written, dial, url }) => {
  const mine = hollowStore();
  const plugins = [attachments()];
  const a = await openTemp(t, {
    engine: blobsEngine(syncom.memoryEngine(), mine.store),
    plugins,
    sync: { connect: dial, autoStart: false },
  });
  const errors = [];
  a.sync.on('error', (error) => errors.push(error));
  await a.sync.addNode({ url });
  await a.sync.start();
  await a.sync.awaitInitialReplication();
  // What is read on the dialer and not yet stored on the host, and what the process holds in buffers, at their most.
  let lag = 0;
  let buffers = 0;
  const base = process.memoryUsage().arrayBuffers;
  const sample = () => {
    lag = Math.max(lag, mine.stats.read - written.stats.written);
    buffers = Math.max(buffers, process.memoryUsage().arrayBuffers - base);
  };
  mine.stats.onRead = sample;
  written.stats.onWrite = sample;
  const id = await a.insert({ title: 'a film' });
  const entry = await a.attachments.put(id, 'film.bin', film(LARGE, { made: 0 }), { type: 'video/mp4' });
  assert.strictEqual(entry.length, LARGE);
  await waitUntil(() => h.attachments.has(id, 'film.bin'), { timeout: 100_000 });
  assert.deepStrictEqual([mine.stats.read, written.stats.written], [LARGE, LARGE]);
  assert.deepStrictEqual(
    [written.stats.sessions, written.stats.gets, written.stats.puts],
    [1, 0, 0],
    'one session of the host’s store, never a whole put',
  );
  assert.ok(written.stats.largest <= 64 * 1024, `the transport’s pieces (${written.stats.largest})`);
  // Measured with wrpc 3.1.0: 6 MiB in flight over a WebSocket, 4 MiB over a channel that cannot pause; 64 MiB of
  // buffers at the most, garbage not yet collected among them. A blob held whole anywhere is 256 MiB of either.
  assert.ok(lag <= 32 * MIB, `${lag} bytes read and not yet stored: the dialer is held to what the host stores`);
  assert.ok(buffers < 192 * MIB, `${buffers} bytes of buffers at the most for a blob of ${LARGE}`);
  assert.deepStrictEqual(errors, [], 'no upload failed, no link dropped');
  assert.ok(a.sync.peers()[0].connected);
};

// A client whose writes are given a tenth of a second and its other calls their time: a write past its timeout.
const shortOf = (client) => ({
  call: (method, args, options) => client.call(method, args, { ...options, timeout: 100 }),
  close: () => client.close(),
});

const connect =
  (clientOptions = {}) =>
  async (node) =>
    createWrpcLink(
      await wrpc.WrpcClient.connect(node.url, {
        heartbeat: false,
        reconnect: { minDelay: 50, maxDelay: 200, jitter: false },
        logger: false,
        ...clientOptions,
      }),
    );

describe('syncom over wrpc', { skip: wrpc ? false : '@alexify/wrpc unavailable' }, () => {
  it('should replicate transitively over WebSocket with two servers and a dialer', async (t2) => {
    const a = await openTemp(t2);
    const b = await openTemp(t2);
    const c = await openTemp(t2, { sync: { connect: connect(), autoStart: false } });
    const hostA = await host(t2, a);
    const hostB = await host(t2, b);
    await c.sync.addNode({ url: hostA.url });
    await c.sync.addNode({ url: hostB.url });
    await c.sync.start();

    const fromA = await a.insert({ from: 'A' });
    const fromB = await b.insert({ from: 'B' });
    const fromC = await c.insert({ from: 'C' });
    await settle([a, b, c], { timeout: 10_000 });
    for (const storage of [a, b, c]) {
      assert.deepStrictEqual(await storage.get(fromA), { from: 'A' });
      assert.deepStrictEqual(await storage.get(fromB), { from: 'B' });
      assert.deepStrictEqual(await storage.get(fromC), { from: 'C' });
    }
    // The dialer sits in the scope room on both hosts.
    assert.strictEqual(hostA.server.rooms.count('syncom:*'), 1);
    assert.strictEqual(hostB.server.rooms.count('syncom:*'), 1);
    const peers = c.sync.peers();
    assert.deepStrictEqual(peers.map((peer) => peer.node).sort(), [a.nodeId, b.nodeId].sort());
    assert.ok(peers.every((peer) => peer.subscribed));
  });

  it('should carry presence over wrpc: the unit’s inbound event, relayed through the room, handed at hello', async (t2) => {
    const a = await openTemp(t2);
    const b = await openTemp(t2, { sync: { connect: connect(), autoStart: false } });
    const c = await openTemp(t2, { sync: { connect: connect(), autoStart: false } });
    const hostA = await host(t2, a, { access: 'public', scopes: '*', presence: { timeout: 2000 } });
    const make = (storage) => {
      const presence = createPresence(storage, { timeout: 2000 });
      t2.after(() => presence.destroy());
      storage.sync.presence(presence);
      return presence;
    };
    const [pa, pb] = [a, b].map(make);
    await b.sync.addNode({ url: hostA.url });
    await b.sync.start();
    await settle([a, b], { timeout: 10_000 });
    await pb.set({ name: 'bob', cursor: 2 });
    await waitUntil(() => pa.get(b.nodeId) !== undefined, { timeout: 5000 });
    assert.deepStrictEqual(pa.get(b.nodeId), { name: 'bob', cursor: 2 });
    // A newcomer is handed the room at hello; a state then travels to it through the room.
    const pc = make(c);
    await c.sync.addNode({ url: hostA.url });
    await c.sync.start();
    await waitUntil(() => pc.get(b.nodeId) !== undefined, { timeout: 5000 });
    await pb.set({ name: 'bob', cursor: 3 });
    await waitUntil(() => pc.get(b.nodeId)?.cursor === 3, { timeout: 5000 });
    await pc.set({ name: 'cy' });
    await waitUntil(() => pb.get(c.nodeId) !== undefined && pa.get(c.nodeId) !== undefined, { timeout: 5000 });
    assert.strictEqual(a.log.length + b.log.length + c.log.length, 0, 'nothing of it is logged');
  });

  it('should survive a server restart on the same port: wrpc reconnects, the feed resumes, offline ops flow', async (t2) => {
    const a = await openTemp(t2);
    const c = await openTemp(t2, { sync: { connect: connect(), autoStart: false } });
    let hostA = await host(t2, a);
    await c.sync.addNode({ url: hostA.url });
    await c.sync.start();
    const id = await a.insert({ n: 0 });
    await settle([a, c], { timeout: 10_000 });

    const events = [];
    c.sync.on('peer', (event) => events.push(event));
    c.sync.on('bootstrap', (event) => events.push({ bootstrap: true, ...event }));
    await hostA.server.close();
    await waitUntil(() => c.sync.peers()[0].connected === false, { timeout: 5000 });
    await a.update(id, { whileDown: 'a' });
    await c.update(id, { whileDown: 'c' });

    hostA = await host(t2, a, { access: 'public', scopes: '*' }, hostA.port);
    await settle([a, c], { timeout: 15_000 });
    assert.deepStrictEqual(await a.get(id), await c.get(id));
    assert.ok(
      events.some((event) => event.reconnected),
      'the link announced its reconnect',
    );
    assert.ok(!events.some((event) => event.bootstrap), 'resumed from the cursor, no snapshot needed');
    assert.strictEqual(c.sync.peers().length, 1);
    assert.strictEqual(c.sync.peers()[0].subscribed, true);
  });

  it('should keep one feed at the host through reconnects whose feed is refused for a while: an update comes once', async (t2) => {
    const h = await openTemp(t2);
    const unit = h.sync.unit({ access: 'public', scopes: '*' });
    const { handler } = unit.changes;
    // A host away for a moment as each connection comes back: the feed refused with 503, which wrpc's `retry` — for
    // subscriptions too — asks again. The feed it held before the drop once came back beside the one syncom opened.
    let isAway = false;
    let live = 0;
    let pages = 0;
    unit.changes.handler = async function* (context, args, subscription) {
      if (isAway) throw Object.assign(new Error('Away'), { code: 503, expose: true });
      live++;
      try {
        for await (const page of handler(context, args, subscription)) {
          if (page.data.ops.length > 0) pages++;
          yield page;
        }
      } finally {
        live--;
      }
    };
    const server = new wrpc.Server({
      router: wrpc.defineRouter({ syncom: unit }),
      host: '127.0.0.1',
      port: 0,
      protocol: 'http',
      logger: false,
    });
    await server.listen();
    t2.after(() => server.close().catch(() => {}));
    const url = `ws://127.0.0.1:${server.address().port}${server.rpc.basePath}`;
    const retry = { attempts: Infinity, minDelay: 20, maxDelay: 40 };
    const c = await openTemp(t2, { sync: { connect: connect({ retry }) } });
    await c.sync.addNode({ url });
    await c.sync.awaitInSync();
    for (let round = 0; round < 3; round++) {
      isAway = true;
      const greeted = h.sync.toPromise('hello');
      for (const client of server.rpc.clients) client.close();
      await greeted;
      await new Promise((resolve) => setTimeout(resolve, 100));
      isAway = false;
      await waitUntil(() => live > 0);
    }
    // What a feed too many would take to come back.
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.strictEqual(live, 1);
    assert.strictEqual(h.sync.hosted().length, 1);
    pages = 0;
    const id = await h.insert({ n: 1 });
    await waitUntil(() => c.hasRecord(id));
    await c.sync.awaitInSync();
    assert.strictEqual(pages, 1, 'sent once');
  });

  it('should bootstrap a late joiner through a binary stream', async (t2) => {
    const a = await openTemp(t2, { sync: { log: { rollAfter: 2 }, retention: { ops: 4 } } });
    const id = await a.insert({ n: 0 });
    for (let i = 0; i < 10; i++) await a.inc(id, 'hits', 1);
    for (let i = 0; i < 30; i++) await a.insert({ i, padding: 'x'.repeat(200) });
    assert.ok(a.log.floor > 1);
    const hostA = await host(t2, a);

    const c = await openTemp(t2, { sync: { connect: connect(), autoStart: false } });
    const bootstraps = [];
    c.sync.on('bootstrap', (event) => bootstraps.push(event));
    await c.sync.addNode({ url: hostA.url });
    await c.sync.start();
    await settle([a, c], { timeout: 15_000 });
    assert.strictEqual(bootstraps.length, 1);
    assert.strictEqual(bootstraps[0].records, 31);
    assert.deepStrictEqual((await c.list()).sort(), (await a.list()).sort());
    assert.strictEqual((await c.get(id)).hits, 10);
    await a.inc(id, 'hits', 1);
    await settle([a, c], { timeout: 10_000 });
    assert.strictEqual((await c.get(id)).hits, 11);
  });

  it('should cross a hub with an attachment larger than one wrpc message as bytes: uploaded and downloaded as a stream in chunks; an empty one a stream of no bytes', async (t2) => {
    const plugins = [attachments()];
    const h = await openTemp(t2, { plugins });
    // A host whose engine takes no message past 2 MiB — what a uWebSockets.js engine, permessage-deflate or a
    // WebTransport session do at 16 MiB: the bytes must cross in pieces, whichever way they are encoded.
    const limit = 2 * 1024 * 1024;
    const hostH = await host(t2, h, { access: 'public', scopes: '*' }, 0, { ws: { maxBuffer: limit } });
    // What the dialers read of the host's streams, chunk by chunk.
    const chunks = [];
    const spying = async (node) => {
      const link = await connect()(node);
      const read = link.stream;
      link.stream = (id) =>
        (async function* spy() {
          for await (const chunk of read(id)) {
            chunks.push(chunk.length);
            yield chunk;
          }
        })();
      return link;
    };
    const a = await openTemp(t2, { plugins, sync: { connect: spying, autoStart: false } });
    const b = await openTemp(t2, { plugins, sync: { connect: spying, autoStart: false } });
    const errors = [];
    for (const node of [a, b]) {
      node.sync.on('error', (error) => errors.push(error));
      await node.sync.addNode({ url: hostH.url });
      await node.sync.start();
    }
    await settle([h, a, b], { timeout: 10_000 });
    // 6 MiB: three of the host's messages as bytes, four as base64.
    const bytes = new Uint8Array(6 * 1024 * 1024);
    for (let i = 0; i < bytes.length; i += 4093) bytes[i] = i % 251;
    const id = await a.insert({ title: 'a film' });
    const entry = await a.attachments.put(id, 'film.bin', bytes, { type: 'application/octet-stream' });
    await a.attachments.put(id, 'empty.bin', new Uint8Array(0), { type: 'application/octet-stream' });
    await waitUntil(() => h.attachments.has(id, 'film.bin'), { timeout: 10_000 });
    await waitUntil(() => h.attachments.has(id, 'empty.bin'), { timeout: 10_000 });
    assert.strictEqual(await hashBytes((await h.attachments.get(id, 'film.bin')).bytes), entry.digest);
    await untilAttached(b, id, 'film.bin', { timeout: 10_000 });
    chunks.length = 0;
    const got = await b.attachments.get(id, 'film.bin');
    assert.strictEqual(got.bytes.length, bytes.length);
    assert.strictEqual(await hashBytes(got.bytes), entry.digest);
    let largest = 0;
    for (const size of chunks) if (size > largest) largest = size;
    assert.ok(chunks.length >= 96, `the bytes come down in pieces (${chunks.length})`);
    assert.ok(largest <= 64 * 1024, `no piece past 64 KiB (${largest})`);
    await untilAttached(b, id, 'empty.bin', { timeout: 10_000 });
    assert.strictEqual((await b.attachments.get(id, 'empty.bin')).bytes.length, 0);
    assert.deepStrictEqual(errors, [], 'no upload failed, no link dropped');
    assert.ok(a.sync.peers()[0].connected && b.sync.peers()[0].connected);
  });

  it('should carry a 256 MiB attachment over a WebSocket into a store that stores slowly: kept, the dialer held to what the host stores, the process holding a fraction of it', async (t2) => {
    const written = hollowStore({ slow: true });
    const plugins = [attachments()];
    const h = await openTemp(t2, { engine: blobsEngine(syncom.memoryEngine(), written.store), plugins });
    const hostH = await host(t2, h, { access: 'public', scopes: '*', limits: { bytesPerBlob: Infinity } });
    await carryLarge(t2, { h, written, dial: connect({ reconnect: false }), url: hostH.url });
  });

  it('should keep an upload that takes longer than the client’s callTimeout: the call that names the stream waits as long as its bytes move', async (t2) => {
    // The call that names an upload's stream is answered once the host kept the last byte. It was bounded by the
    // client's callTimeout (7 s by default): a 256 MiB upload that took 8 s under coverage failed with 408 and went
    // up again whole. Here the call may wait 800 ms and the host's store stands for two seconds in the middle —
    // far inside wrpc's stream timeouts (30 s idle), far past the call's.
    let stalls = 0;
    const written = hollowStore({
      stall: (bytes) => {
        if (stalls > 0 || bytes < MIB) return undefined;
        stalls++;
        return new Promise((resolve) => setTimeout(resolve, 2000));
      },
    });
    const plugins = [attachments()];
    const h = await openTemp(t2, { engine: blobsEngine(syncom.memoryEngine(), written.store), plugins });
    const hostH = await host(t2, h, { access: 'public', scopes: '*' });
    const mine = hollowStore();
    const a = await openTemp(t2, {
      engine: blobsEngine(syncom.memoryEngine(), mine.store),
      plugins,
      sync: { connect: connect({ reconnect: false, callTimeout: 800 }), autoStart: false },
    });
    const errors = [];
    a.sync.on('error', (error) => errors.push(error));
    await a.sync.addNode({ url: hostH.url });
    await a.sync.start();
    await a.sync.awaitInitialReplication();
    const id = await a.insert({ title: 'a film' });
    const size = 8 * MIB;
    await a.attachments.put(id, 'film.bin', film(size, { made: 0 }));
    await waitUntil(() => h.attachments.has(id, 'film.bin'), { timeout: 20_000 });
    assert.strictEqual(stalls, 1, 'the store stood once, in the middle of the stream');
    assert.deepStrictEqual([written.stats.sessions, written.stats.written], [1, size], 'one stream, sent once');
    assert.deepStrictEqual(errors, [], 'no upload failed');
  });

  it('should renew no credential at a refusal of syncom’s: a scope that is not granted is no expired token', async (t2) => {
    const h = await openTemp(t2);
    const { url } = await host(t2, h);
    let renewed = 0;
    const refresh = { on: [401, 403], handler: async () => void renewed++ };
    const client = await wrpc.WrpcClient.connect(url, { logger: false, reconnect: false, refresh });
    t2.after(() => client.close());
    await client.call('syncom/hello', { node: 'tenant', version: 1, scopes: ['A'] });
    const refused = refusalOf(403, 'SCOPES');
    await assert.rejects(() => client.call('syncom/snapshot', { scopes: ['B'] }), refused);
    const ended = await new Promise((resolve) => {
      createWrpcLink(client).subscribe('syncom/changes', { scopes: ['B'] }, { onData() {}, onError: resolve });
    });
    assert.deepStrictEqual([ended.code, ended.details], [refused.code, refused.details], 'a feed the same');
    assert.strictEqual(renewed, 0);
  });

  it('should send every attachment to a host that takes one at a time: told busy, one after another, none a failure', async (t2) => {
    const h = await openTemp(t2, { plugins: [attachments()] });
    const { url } = await host(t2, h, { access: 'public', scopes: '*', limits: { blobsAtOnce: 1 } });
    const c = await openTemp(t2, { plugins: [attachments()], sync: { connect: connect(), autoStart: false } });
    const errors = [];
    c.sync.on('error', (error) => errors.push(error));
    const id = await c.insert({ title: 'six' });
    const names = [];
    for (let i = 0; i < 6; i++) {
      names.push(`${i}.bin`);
      await c.attachments.put(id, `${i}.bin`, new Uint8Array(64 * 1024).fill(i + 1), { type: 'image/png' });
    }
    await c.sync.addNode({ url });
    await c.sync.start();
    await waitUntil(async () => {
      for (const name of names) if (!(await h.attachments.has(id, name))) return false;
      return true;
    });
    assert.deepStrictEqual(errors, []);
  });

  it('should leave an upload to be sent again where the host’s store stands still past the stream’s idle timeout: wrpc ends the stream, the host answers that it stalled, and the bytes arrive when they are next tried', async (t2) => {
    // The first write of the first session stands for a second and a half; every other is taken at once.
    let stalls = 0;
    const written = hollowStore({
      stall: (bytes) => {
        if (stalls > 0 || bytes > 0) return undefined;
        stalls++;
        return new Promise((resolve) => setTimeout(resolve, 1500));
      },
    });
    const logs = [];
    const logger = { info: () => {}, debug: () => {}, error: () => {}, warn: (event) => logs.push(event) };
    const plugins = [attachments()];
    const h = await openTemp(t2, { engine: blobsEngine(syncom.memoryEngine(), written.store), plugins, logger });
    // A connection that holds 2 MiB of streams: the dialer is held back while the store stands, and a stream whose
    // reader takes nothing while its sender is held is ended at the second sweep (two fifths of a second).
    const hostH = await host(t2, h, { access: 'public', scopes: '*', limits: { bytesPerBlob: Infinity } }, 0, {
      streamIdleTimeout: 200,
      maxStreamBuffer: 2 * MIB,
    });
    const mine = hollowStore();
    const a = await openTemp(t2, {
      engine: blobsEngine(syncom.memoryEngine(), mine.store),
      plugins,
      sync: { connect: connect({ reconnect: false }), autoStart: false },
    });
    const failures = [];
    a.sync.on('error', (error) => failures.push(error));
    await a.sync.addNode({ url: hostH.url });
    await a.sync.start();
    await a.sync.awaitInitialReplication();
    const id = await a.insert({ title: 'a film' });
    const size = 32 * MIB;
    await a.attachments.put(id, 'film.bin', film(size, { made: 0 }));
    await waitUntil(() => failures.length > 0, { timeout: 20_000 });
    // No word on the bytes: the host's reader was ended by the transport, so the upload is kept and tried again.
    assert.deepStrictEqual(
      failures.map((error) => [error.code, error.retry, error.attachment]),
      [['ALX_ERR_BLOB_UPLOAD_FAILED', true, 'film.bin']],
    );
    assert.deepStrictEqual(
      logs.filter((event) => event.event === 'sync.blobPut.failed').map((event) => event.reason),
      ['STREAM_STALLED'],
    );
    assert.strictEqual(await h.attachments.has(id, 'film.bin'), false);
    assert.ok(written.stats.written < size, 'the first stream was cut');
    assert.ok(a.sync.peers()[0].connected, 'a stream that failed is no link that dropped');
    // Owed: tried again in its time or when asked for, into a session of its own.
    await a.sync.sync();
    await waitUntil(() => h.attachments.has(id, 'film.bin'), { timeout: 20_000 });
    assert.strictEqual(written.stats.sessions, 2);
    assert.strictEqual(failures.length, 1);
  });

  it(
    'should run the protocol over Server-Sent Events: a dialer on transport sse bootstraps from a plain page, pushes and hears a live update',
    { skip: sse ? false : '@alexify/wrpc/sse unavailable' },
    async (t2) => {
      const a = await openTemp(t2);
      const before = await a.insert({ from: 'A', n: 1 });
      const hostA = await host(t2, a);
      // The same server, its HTTP side: `GET <basePath>/events` is the stream, `POST <basePath>` the way up.
      const url = hostA.url.replace(/^ws:/, 'http:');
      const c = await openTemp(t2, {
        sync: { connect: connect({ transport: sse.ClientSseTransport }), autoStart: false },
      });
      await c.sync.addNode({ url });
      await c.sync.start();
      await waitUntil(() => c.sync.peers()[0]?.subscribed, { timeout: 10_000 });
      // SSE carries text alone: the host answers the snapshot page itself, not a binary stream, and the dialer joins it.
      await waitUntil(() => c.hasRecord(before), { timeout: 10_000 });
      assert.deepStrictEqual(await c.get(before), { from: 'A', n: 1 });
      const fromC = await c.insert({ from: 'C' });
      await waitUntil(() => a.hasRecord(fromC), { timeout: 10_000 });
      assert.deepStrictEqual(await a.get(fromC), { from: 'C' });
      // A live update comes down the event stream.
      await a.update(before, { n: 2 });
      await waitUntil(async () => (await c.get(before))?.n === 2, { timeout: 10_000 });
      await settle([a, c], { timeout: 10_000 });
      const [peer] = c.sync.peers();
      assert.strictEqual(peer.node, a.nodeId);
      assert.strictEqual(peer.subscribed, true);
      assert.strictEqual(hostA.server.rooms.count('syncom:*'), 1, 'the dialer sits in the scope room over SSE too');
    },
  );

  it(
    'should fall back to Server-Sent Events where the network kills a WebSocket: bootstrapped, pushed and live over the next of the list',
    { skip: sse ? false : '@alexify/wrpc/sse unavailable' },
    async (t2) => {
      const a = await openTemp(t2);
      const before = await a.insert({ from: 'A', n: 1 });
      const hostA = await host(t2, a);
      const transport = [wrpc.ClientWsTransport, sse.ClientSseTransport];
      // One url for the whole list: wrpc spells it for each.
      const dial = async (port) => {
        const db = await openTemp(t2, { sync: { connect: connect({ transport }), autoStart: false } });
        await db.sync.addNode({ url: `ws://127.0.0.1:${port}${hostA.server.rpc.basePath}` });
        await db.sync.start();
        await waitUntil(() => db.hasRecord(before) && db.sync.peers()[0]?.subscribed, { timeout: 10_000 });
        return db;
      };
      const kinds = () => [...hostA.server.rpc.clients].map((client) => client.transportKind).sort();
      await dial(hostA.port);
      assert.deepStrictEqual(kinds(), ['ws'], 'the first of the list where the network lets it through');
      const network = await withoutWebSocket(t2, hostA.port);
      const c = await dial(network.port);
      assert.ok(network.upgrades() > 0);
      assert.deepStrictEqual(kinds(), ['sse', 'ws']);
      const fromC = await c.insert({ from: 'C' });
      await waitUntil(() => a.hasRecord(fromC), { timeout: 10_000 });
      await a.update(before, { n: 2 });
      await waitUntil(async () => (await c.get(before))?.n === 2, { timeout: 10_000 });
    },
  );

  it('should serve a thin client over plain HTTP: query and count against unit({ query: true }) with the hello carried in the call — no log, no node of its own', async (t2) => {
    const schema = { entities: { Task: { index: ['done'] } } };
    const a = await openTemp(t2, { schema });
    await a.insert({ $type: 'Task', title: 'write the recipe', done: false });
    await a.insert({ $type: 'Task', title: 'test it', done: false });
    await a.insert({ $type: 'Task', title: 'ship it', done: true });
    const hostA = await host(t2, a, { access: 'public', scopes: '*', query: true, limits: { rowsPerQuery: 100 } });
    const client = await wrpc.WrpcClient.connect(hostA.url.replace(/^ws:/, 'http:'), { logger: false });
    t2.after(() => client.close());
    // One request is one client over plain HTTP, so no hello can come first: the call carries it. The host greets the
    // caller as it would (authorize, the scopes) and keeps nothing of it — no room, no session.
    const hello = { node: 'thin-client', version: PROTOCOL };
    await assert.rejects(() => client.call('syncom/query', { entity: 'Task' }), /hello/i);
    const { rows } = await client.call('syncom/query', {
      hello,
      entity: 'Task',
      query: { done: false },
      order: ['title'],
      limit: 10,
    });
    assert.deepStrictEqual(
      rows.map((row) => row.title ?? row.data?.title),
      ['test it', 'write the recipe'],
    );
    const { count } = await client.call('syncom/count', { hello, entity: 'Task', query: { done: true } });
    assert.strictEqual(hostA.server.rooms.count('syncom:*'), 0, 'a thin client joins no room');
    assert.strictEqual(count, 1);
    // A host without `query` mounts no such procedure: wrpc answers Not Found.
    const closed = await host(t2, a, { access: 'public', scopes: '*' });
    const other = await wrpc.WrpcClient.connect(closed.url.replace(/^ws:/, 'http:'), { logger: false });
    t2.after(() => other.close());
    await assert.rejects(
      () => other.call('syncom/query', { hello, entity: 'Task' }),
      (error) => {
        assert.match(String(error.message ?? error), /Not Found|queries/);
        return true;
      },
    );
  });

  it(
    'should cross ops through a wrpc broker’s log between two hubs, and resume a client moved between the hubs without a bootstrap',
    { skip: brokers ? false : '@alexify/wrpc/broker unavailable' },
    async (t2) => {
      const broker = new brokers.MemoryBroker({ logger: false });
      t2.after(() => broker.close());
      const h1 = await openTemp(t2, { sync: { sharedLog: broker.log } });
      const h2 = await openTemp(t2, { sync: { sharedLog: broker.log } });
      const hostH1 = await host(t2, h1);
      const hostH2 = await host(t2, h2);
      // A load balancer in front of the hubs: one url, whichever hub answers.
      let target = hostH1.url;
      const c = await openTemp(t2, {
        sync: {
          connect: async () =>
            createWrpcLink(
              await wrpc.WrpcClient.connect(target, {
                heartbeat: false,
                reconnect: { minDelay: 50, maxDelay: 200, jitter: false },
                logger: false,
              }),
            ),
          autoStart: false,
        },
      });
      const lb = 'ws://hubs.example/api';
      await c.sync.addNode({ url: lb });
      await c.sync.start();
      await waitUntil(() => c.sync.peers()[0]?.subscribed, { timeout: 10_000 });
      const fromC = await c.insert({ from: 'C' });
      const fromH2 = await h2.insert({ from: 'H2' });
      await waitUntil(() => h2.hasRecord(fromC) && c.hasRecord(fromH2), { timeout: 10_000 });
      assert.deepStrictEqual(await h2.get(fromC), { from: 'C' }, 'C → H1 → the broker’s log → H2');
      assert.deepStrictEqual(await c.get(fromH2), { from: 'H2' }, 'H2 → the log → H1 → C');
      const [node] = c.sync.listNodes();
      assert.strictEqual(node.remote.epoch, 'shared:syncom', 'the hubs’ epoch is the log’s');
      const cursor = node.cursor;
      // The balancer now answers with H2: the same url, another hub, the cursor still a position in the one log.
      const bootstraps = [];
      c.sync.on('bootstrap', (event) => bootstraps.push(event));
      target = hostH2.url;
      await c.sync.enableNode(lb, false);
      await c.sync.enableNode(lb, true);
      await waitUntil(() => c.sync.peers()[0]?.subscribed && c.sync.peers()[0].node === h2.nodeId, { timeout: 10_000 });
      const later = await h1.insert({ from: 'H1', n: 3 });
      const fromCagain = await c.insert({ from: 'C', n: 4 });
      await waitUntil(() => c.hasRecord(later) && h1.hasRecord(fromCagain), { timeout: 10_000 });
      assert.deepStrictEqual(await c.get(later), { from: 'H1', n: 3 });
      assert.deepStrictEqual(await h1.get(fromCagain), { from: 'C', n: 4 }, 'C → H2 → the log → H1');
      assert.deepStrictEqual(bootstraps, [], 'resumed from the cursor, not bootstrapped');
      assert.notStrictEqual(c.sync.listNodes()[0].cursor, cursor);
      const stats = h1.sync.shared();
      assert.ok(stats.relayed >= 1 && stats.applied >= 1, JSON.stringify(stats));
    },
  );

  it(
    'should serve several tabs over one database through wrpc on a worker port: the leader serves its writers, a follower writes through them, a failover keeps the port',
    { skip: workers ? false : '@alexify/wrpc/worker unavailable' },
    async (t2) => {
      // The leader's writers behind one router, whichever instance leads now (the SharedWorker's server stays up
      // while the tabs come and go).
      const tabs = new Set();
      let served = null;
      const leading = () => {
        for (const tab of tabs) if (tab.leader) return tab;
        return null;
      };
      const procedure = (name) => ({
        access: 'public',
        async handler(context, args) {
          if (served === null) served = leading()?.serve() ?? null;
          if (served === null) throw new Error('no leader yet');
          return served[name].handler(context, args);
        },
      });
      const procedures = {};
      // Every procedure a follower forwards — the writers, a transaction, a collection's, a local document's, a blob's.
      for (const name of PROCEDURES) procedures[name] = procedure(name);
      const router = wrpc.defineRouter({ 'syncom-db': procedures });
      const server = new wrpc.Server({ router, host: '127.0.0.1', port: 0, protocol: 'http', logger: false });
      await server.listen();
      t2.after(() => server.close().catch(() => {}));
      // The worker's end of every tab's channel: a `wrpc:connect` brings the port the page speaks on; attached.
      const worker = () => {
        const { port1, port2 } = new MessageChannel();
        port1.addEventListener('message', (event) => {
          if (event.data?.type === 'wrpc:connect' && event.ports?.[0]) server.rpc.attachPort(event.ports[0]);
        });
        port1.start();
        t2.after(() => {
          port1.close();
          port2.close();
        });
        return port2;
      };
      const engine = syncom.memoryEngine();
      const locks = createFakeLocks();
      const open = async () => {
        const tab = await openShared({
          createDatabase: syncom.createDatabase,
          engine,
          path: 'tabs',
          logger: false,
          defer: 0,
          schema: { entities: { Task: {} } },
          election: { locks },
          grace: 20,
          failover: 5000,
          channel: async () =>
            createSharedChannel(
              await wrpc.WrpcClient.connect('worker://leader', {
                transport: workers.ClientEventTransport,
                worker: worker(),
                logger: false,
                heartbeat: false,
              }),
            ),
        });
        tab.on('leader', () => {
          served = null;
        });
        tabs.add(tab);
        t2.after(() => tab.close().catch(() => {}));
        return tab;
      };
      const a = await open();
      const b = await open();
      const c = await open();
      assert.strictEqual(a.leader, true);
      assert.strictEqual(b.leader, false);
      const id = await b.insert({ $type: 'Task', title: 'from a tab' });
      assert.deepStrictEqual(await a.get(id), { $type: 'Task', title: 'from a tab' });
      await waitUntil(() => c.hasRecord(id), { timeout: 10_000 });
      await c.transact(async (tx) => {
        await tx.update(id, { done: true });
        await tx.inc(id, 'edits', 1);
      });
      await waitUntil(async () => (await b.get(id))?.done === true, { timeout: 10_000 });
      assert.strictEqual((await a.get(id)).edits, 1);
      await assert.rejects(() => b.update('missing', { x: 1 }), { code: 'ALX_ERR_NOT_FOUND' });
      // The leader's tab closes: the next takes the lock; the follower's channel still reaches the worker's server.
      const leadership = b.waitForLeadership();
      tabs.delete(a);
      await a.close();
      served = null;
      await leadership;
      assert.strictEqual(b.leader, true);
      const later = await c.insert({ $type: 'Task', title: 'after the failover' });
      assert.deepStrictEqual(await b.get(later), { $type: 'Task', title: 'after the failover' });
      await waitUntil(() => c.hasRecord(later), { timeout: 10_000 });
    },
  );

  it(
    'should tell a write made over a dead wrpc transport as never sent: tried again, never "may have landed"',
    { skip: workers ? false : '@alexify/wrpc/worker unavailable' },
    async (t2) => {
      const router = wrpc.defineRouter({
        'syncom-db': { set: { access: 'public', handler: async () => ({ ok: true, value: null }) } },
      });
      const server = new wrpc.Server({ router, host: '127.0.0.1', port: 0, protocol: 'http', logger: false });
      await server.listen();
      t2.after(() => server.close().catch(() => {}));
      const { port1, port2 } = new MessageChannel();
      port1.addEventListener('message', (event) => {
        if (event.data?.type === 'wrpc:connect' && event.ports?.[0]) server.rpc.attachPort(event.ports[0]);
      });
      port1.start();
      t2.after(() => {
        port1.close();
        port2.close();
      });
      const options = {
        transport: workers.ClientEventTransport,
        worker: port2,
        logger: false,
        heartbeat: false,
        reconnect: false,
      };
      const client = await wrpc.WrpcClient.connect('worker://leader', options);
      const channel = createSharedChannel(client);
      assert.deepStrictEqual(await channel.call('set', { id: 'a:1', args: ['x', {}], retry: false }), {
        ok: true,
        value: null,
      });
      // The transport gone: wrpc refuses the packet at once, and the channel says so.
      await client.close();
      await assert.rejects(channel.call('set', { id: 'a:2', args: ['x', {}], retry: false }), (error) => {
        assert.strictEqual(error.code, 503);
        assert.strictEqual(error.sent, false, 'nothing left this side');
        return true;
      });
    },
  );

  it('should leave the client an application calls through as the nodes over it come and go: keepOpen, a goodbye in place of the end of the connection', async (t2) => {
    const h = await openTemp(t2);
    const router = wrpc.defineRouter({
      syncom: h.sync.unit({ access: 'public', scopes: '*' }),
      orders: { list: { access: 'public', handler: async () => ['one'] } },
    });
    const server = new wrpc.Server({ router, host: '127.0.0.1', port: 0, protocol: 'http', logger: false });
    await server.listen();
    t2.after(() => server.close().catch(() => {}));
    const url = `ws://127.0.0.1:${server.address().port}${server.rpc.basePath}`;
    const client = await wrpc.WrpcClient.connect(url, {
      logger: false,
      heartbeat: false,
      retry: { attempts: Infinity },
    });
    t2.after(() => client.close());
    await client.load('orders');
    const dial = async () => createWrpcLink(client, { keepOpen: true });
    const hears = async (db) => {
      const id = await h.insert({ n: 1 });
      await waitUntil(() => db.hasRecord(id), { timeout: 10_000 });
    };
    const a = await openTemp(t2, { sync: { connect: dial, autoStart: false } });
    await a.sync.addNode({ url });
    await a.sync.start();
    await hears(a);
    // A second node beside it is told, and the first is served as before.
    const b = await openTemp(t2, { sync: { connect: dial, autoStart: false } });
    const errors = [];
    b.sync.on('error', (error) => errors.push(error));
    await b.sync.addNode({ url });
    await b.sync.start();
    await waitUntil(() => errors.length > 0, { timeout: 10_000 });
    assert.deepStrictEqual([errors[0].code, errors[0].details?.check], [409, 'CONNECTION_TAKEN']);
    await hears(a);
    // Off: the application calls on, and nobody is hosted. On: over the same client.
    await a.sync.enableNode(url, false);
    await waitUntil(() => h.sync.hosted().length === 0, { timeout: 10_000 });
    assert.deepStrictEqual(await client.api.orders.list(), ['one']);
    await a.sync.enableNode(url, true);
    await hears(a);
    // Its database closed, the place is free: the node that was refused greets again, and stands there.
    await a.close();
    assert.deepStrictEqual(await client.api.orders.list(), ['one']);
    await b.sync.sync(url);
    await hears(b);
    const mine = await b.insert({ from: 'b' });
    await waitUntil(() => h.hasRecord(mine), { timeout: 10_000 });
    assert.strictEqual(server.rpc.clients.size, 1, 'one connection all along');
  });

  it(
    'should try a write past its timeout again on the client that carries it, once, and leave that client to the application',
    { skip: workers ? false : '@alexify/wrpc/worker unavailable' },
    async (t2) => {
      const engine = syncom.memoryEngine();
      const options = { createDatabase: syncom.createDatabase, engine, path: 'kept', logger: false, defer: 0 };
      const leader = await openShared(options);
      t2.after(() => leader.close().catch(() => {}));
      // The leader's first answer to an insert comes once the call was tried again: past its timeout, on any machine.
      const served = leader.serve({ access: 'public' });
      let retried = null;
      const again = new Promise((resolve) => (retried = resolve));
      const calls = [];
      const insert = {
        access: 'public',
        handler: async (context, call) => {
          calls.push(call.retry);
          const answer = served.insert.handler(context, call);
          if (call.retry) retried();
          else await again;
          return answer;
        },
      };
      const orders = { list: { access: 'public', handler: async () => ['one'] } };
      const router = wrpc.defineRouter({ 'syncom-db': { ...served, insert }, orders });
      const server = new wrpc.Server({ router, host: '127.0.0.1', port: 0, protocol: 'http', logger: false });
      await server.listen();
      t2.after(() => server.close().catch(() => {}));
      const dial = async () => {
        const { port1, port2 } = new MessageChannel();
        port1.addEventListener('message', (event) => {
          if (event.data?.type === 'wrpc:connect' && event.ports?.[0]) server.rpc.attachPort(event.ports[0]);
        });
        port1.start();
        t2.after(() => {
          port1.close();
          port2.close();
        });
        const transport = workers.ClientEventTransport;
        return wrpc.WrpcClient.connect('worker://leader', {
          transport,
          worker: port2,
          logger: false,
          heartbeat: false,
        });
      };
      const client = await dial();
      t2.after(() => client.close());
      await client.load('orders');
      const tab = await openShared({
        ...options,
        election: { follower: true },
        channel: () => createSharedChannel(shortOf(client), { keepOpen: true }),
      });
      const id = await tab.insert({ title: 'slow' });
      assert.deepStrictEqual(calls, [false, true], 'tried again, and told so');
      assert.strictEqual((await leader.list()).length, 1, 'landed once');
      assert.deepStrictEqual(await leader.get(id), { title: 'slow' });
      assert.deepStrictEqual(await client.api.orders.list(), ['one'], 'the client that failed a write calls on');
      await tab.close();
      assert.deepStrictEqual(await client.api.orders.list(), ['one'], 'and after the tab closed its database');
      // Without the option the client is the channel's, and goes with it.
      const own = await dial();
      createSharedChannel(own).close();
      await assert.rejects(() => own.call('orders/list'), { code: 503 });
    },
  );

  it(
    'should hold a node in a worker and its tabs on one connection: their writes through the worker, their calls to the server, past a write that failed and a tab that closed',
    { skip: workerRouter ? false : '@alexify/wrpc/worker/router unavailable' },
    async (t2) => {
      const schema = { entities: { Task: {} } };
      const h = await openTemp(t2, { schema });
      const early = await h.insert({ $type: 'Task', title: 'before the worker' });
      const router = wrpc.defineRouter({
        syncom: h.sync.unit({ access: 'public', scopes: '*' }),
        orders: { list: { access: 'public', handler: async () => ['one'] } },
      });
      const server = new wrpc.Server({ router, host: '127.0.0.1', port: 0, protocol: 'http', logger: false });
      await server.listen();
      t2.after(() => server.close().catch(() => {}));
      const url = `ws://127.0.0.1:${server.address().port}${server.rpc.basePath}`;
      // The scope of a worker, a global: what the proxy listens on, and what a page's `worker` posts to.
      const listeners = [];
      const before = Object.getOwnPropertyDescriptor(globalThis, 'self');
      globalThis.self = {
        addEventListener: (type, listener) => type === 'message' && listeners.push(listener),
        location: { protocol: 'http:', host: '127.0.0.1' },
      };
      t2.after(() => {
        if (before === undefined) delete globalThis.self;
        else Object.defineProperty(globalThis, 'self', before);
      });
      const worker = {
        postMessage: (data, ports) => {
          for (const listener of listeners) listener({ data, ports });
        },
      };
      // The worker: a client it starts without waiting for the server, the database over it, the leader's writers.
      const client = wrpc.WrpcClient.start(url, { logger: false, heartbeat: false, retry: { attempts: Infinity } });
      t2.after(() => client.close());
      const options = { createDatabase: syncom.createDatabase, engine: syncom.memoryEngine(), path: 'board', schema };
      const quiet = { logger: false, defer: 0 };
      const dial = () => createWrpcLink(client, { keepOpen: true });
      const opening = openShared({ ...options, ...quiet, sync: { connect: dial } });
      const serving = opening.then((shared) => shared.serve());
      const writers = {};
      for (const name of PROCEDURES) {
        writers[name] = { handler: async (context, call) => (await serving)[name].handler(context, call) };
      }
      const proxy = new workers.WrpcClientProxy({
        client,
        router: workerRouter.createRouterHost(wrpc.defineRouter({ 'syncom-db': writers }), {
          trust: 'port',
          logger: false,
        }),
        logger: false,
      });
      t2.after(() => proxy.close());
      const shared = await opening;
      t2.after(() => shared.close().catch(() => {}));
      await shared.sync.addNode({ url });
      await waitUntil(() => shared.sync.peers()[0]?.subscribed, { timeout: 10_000 });

      const openTab = async (clientOptions = {}) => {
        const page = await wrpc.WrpcClient.connect('worker://board', {
          transport: workers.ClientEventTransport,
          worker,
          logger: false,
          heartbeat: false,
          ...clientOptions,
        });
        t2.after(() => page.close());
        await page.load('orders');
        const channel = () => createSharedChannel(page, { keepOpen: true });
        const tab = await openShared({ ...options, ...quiet, election: { follower: true }, channel });
        t2.after(() => tab.close().catch(() => {}));
        return { page, tab };
      };
      const one = await openTab();
      const two = await openTab({ callTimeout: 200 });
      await waitUntil(() => one.tab.hasRecord(early), { timeout: 10_000 });
      const written = await one.tab.insert({ $type: 'Task', title: 'from a tab' });
      await waitUntil(() => h.hasRecord(written) && two.tab.hasRecord(written), { timeout: 10_000 });
      const live = await h.insert({ $type: 'Task', title: 'from the server' });
      await waitUntil(() => one.tab.hasRecord(live) && two.tab.hasRecord(live), { timeout: 10_000 });
      assert.deepStrictEqual(await one.page.api.orders.list(), ['one']);
      // A write that waits past the timeout of its call: tried again, landed once, and the client calls on.
      let release = null;
      const busy = shared.transact(() => new Promise((resolve) => (release = resolve)));
      await waitUntil(() => release !== null);
      const writing = two.tab.insert({ $type: 'Task', title: 'late' });
      await waitUntil(() => two.tab.stats().retried > 0, { timeout: 10_000 });
      release();
      await busy;
      const late = await writing;
      assert.deepStrictEqual(await two.page.api.orders.list(), ['one'], 'after a write that failed');
      await waitUntil(() => h.hasRecord(late), { timeout: 10_000 });
      assert.strictEqual((await shared.list()).length, 4, 'and landed once');
      await two.tab.close();
      assert.deepStrictEqual(await two.page.api.orders.list(), ['one'], 'after its database is closed');
      // A tab is no node of its own over this client: the worker's stands on the connection, and is served on.
      const third = await openTemp(t2, { sync: { connect: () => createWrpcLink(one.page, { keepOpen: true }) } });
      const errors = [];
      third.sync.on('error', (error) => errors.push(error));
      await third.sync.addNode({ url });
      await waitUntil(() => errors.length > 0, { timeout: 10_000 });
      assert.deepStrictEqual([errors[0].code, errors[0].details?.check], [409, 'CONNECTION_TAKEN']);
      const after = await h.insert({ $type: 'Task', title: 'after' });
      await waitUntil(() => one.tab.hasRecord(after), { timeout: 10_000 });
      assert.strictEqual(server.rpc.clients.size, 1, 'one connection to the server');
      assert.strictEqual(proxy.pages, 2);
    },
  );

  it('should read unit({ meta }) in a wrpc onRequest hook: the per-procedure rate-limit recipe', async (t2) => {
    // wrpc ships no limiter. The recipe in docs/guide/server.md is one
    // router-level `onRequest` hook that reads `context.procedure.meta.rateLimit`
    // — what `unit({ meta })` put on every syncom procedure — and answers 429;
    // a window per procedure, so hello and changes keep their own.
    const rateLimitFromMeta = rateLimitRecipe();
    const hub = await openTemp(t2);
    // A window no machine is too slow to send six pushes in, passed below by the clock and not by waiting: of one of
    // 500 ms a slow one saw the next begin, and no push was refused.
    const windowMs = 5000;
    const router = wrpc.defineRouter(
      { syncom: hub.sync.unit({ access: 'public', scopes: '*', meta: { rateLimit: { limit: 5, windowMs } } }) },
      { hooks: { onRequest: rateLimitFromMeta } },
    );
    const server = new wrpc.Server({ router, host: '127.0.0.1', port: 0, protocol: 'http', logger: false });
    await server.listen();
    t2.after(() => server.close().catch(() => {}));
    const url = `ws://127.0.0.1:${server.address().port}${server.rpc.basePath}`;
    // Seven ops, one per page: the sixth push of the window is refused.
    const c = await openTemp(t2, { sync: { connect: connect(), autoStart: false, pageSize: 1 } });
    const errors = [];
    c.sync.on('error', (error) => errors.push(error));
    const ids = [];
    for (let i = 0; i < 7; i++) ids.push(await c.insert({ i }));
    await c.sync.addNode({ url });
    await c.sync.start();
    await waitUntil(() => errors.length > 0, { timeout: 5000 });
    assert.strictEqual(errors[0].code, 429);
    assert.match(errors[0].message, /Rate limit exceeded/);
    assert.strictEqual(errors[0].url, url);
    // Five pages got through before the refusal — hello was not counted
    // against push — and the hub keeps them; the dialer keeps its cursor.
    assert.strictEqual((await hub.list()).length, 5);
    assert.deepStrictEqual(await hub.get(ids[4]), { i: 4 });
    assert.strictEqual(await hub.get(ids[5]), null);
    // The push stopped; the feed did not wait for it.
    await waitUntil(() => c.sync.peers()[0].subscribed, { timeout: 5000 });
    // The window passes; the next push — a sync(), a relay, a page that comes
    // in — sends what the hub's vector says it lacks: two pages, not seven.
    const now = Date.now.bind(Date);
    t2.mock.method(Date, 'now', () => now() + windowMs);
    await c.sync.sync(url);
    await settle([hub, c], { timeout: 10_000 });
    assert.strictEqual((await hub.list()).length, 7);
    assert.strictEqual(errors.length, 1, 'the resend fit the window');
  });

  it('should hold plain HTTP calls to the rate limit too, each of them a client of its own', async (t2) => {
    const hub = await openTemp(t2);
    await hub.insert({ $type: 'Task', n: 1 });
    const meta = { rateLimit: { limit: 5, windowMs: 60_000 } };
    const router = wrpc.defineRouter(
      { syncom: hub.sync.unit({ access: 'public', scopes: '*', query: true, meta }) },
      { hooks: { onRequest: rateLimitRecipe() } },
    );
    const server = new wrpc.Server({ router, host: '127.0.0.1', port: 0, protocol: 'http', logger: false });
    await server.listen();
    t2.after(() => server.close().catch(() => {}));
    const url = `http://127.0.0.1:${server.address().port}${server.rpc.basePath}`;
    const client = await wrpc.WrpcClient.connect(url, { logger: false });
    t2.after(() => client.close());
    const codes = [];
    for (let i = 0; i < 8; i++) {
      try {
        const { count } = await client.call('syncom/count', { hello: { node: 'reports' }, entity: 'Task' });
        codes.push(count);
      } catch (error) {
        codes.push(error.code);
      }
    }
    assert.deepStrictEqual(codes, [1, 1, 1, 1, 1, 429, 429, 429]);
  });
});

// WebRTC is wrpc's: a PeerLink's `remote` is a WrpcClient, and so is a
// client over a raw data channel, so `createWrpcLink` takes either as it is.
// What a test can drive without ICE is the raw-channel level — a pair of
// fake channels, one end attached to a server or a PeerHost, the other
// dialled — which is also the level every WrpcPeer link rests on.
describe('syncom over a WebRTC data channel', { skip: webrtc ? false : '@alexify/wrpc/webrtc unavailable' }, () => {
  const dial = async (channel, clientOptions = {}) =>
    createWrpcLink(
      await wrpc.WrpcClient.connect('webrtc:host', {
        transport: webrtc.ClientRtcTransport,
        channel,
        heartbeat: false,
        reconnect: false,
        logger: false,
        ...clientOptions,
      }),
    );

  it('should sync over a raw channel attached to an RpcServer: both directions, a streamed bootstrap, a close', async (t2) => {
    const a = await openTemp(t2, { sync: { log: { rollAfter: 2 }, retention: { ops: 4 } } });
    const id = await a.insert({ n: 0 });
    for (let i = 0; i < 10; i++) await a.inc(id, 'hits', 1);
    for (let i = 0; i < 30; i++) await a.insert({ i, padding: 'x'.repeat(200) });
    assert.ok(a.log.floor > 1, 'the dialer will have to bootstrap');
    const hostA = await host(t2, a);
    const [chC, chA] = createChannelPair();
    // No session over a raw channel: the unit is `access: 'public'` (host()).
    const attached = webrtc.attachChannel(hostA.server.rpc, chA, { peer: 'c' });
    assert.strictEqual(attached.transportKind, 'webrtc');
    const c = await openTemp(t2, { sync: { autoStart: false, connect: () => dial(chC) } });
    const events = [];
    c.sync.on('peer', (event) => events.push(event));
    c.sync.on('bootstrap', (event) => events.push({ bootstrap: true, ...event }));
    await c.sync.addNode({ url: 'webrtc:host' });
    await c.sync.start();
    await settle([a, c], { timeout: 15_000 });
    assert.deepStrictEqual((await c.list()).sort(), (await a.list()).sort());
    assert.strictEqual((await c.get(id)).hits, 10);
    assert.ok(
      events.some((event) => event.bootstrap && event.records === 31),
      'bootstrapped — streamed over the channel',
    );
    assert.strictEqual(attached.binary, true, 'the channel carries binary streams');
    const fromC = await c.insert({ from: 'C' });
    await a.inc(id, 'hits', 1);
    await settle([a, c], { timeout: 10_000 });
    assert.deepStrictEqual(await a.get(fromC), { from: 'C' });
    assert.strictEqual((await c.get(id)).hits, 11);
    assert.strictEqual(hostA.server.rooms.count('syncom:*'), 1, 'in the scope room, like any client');
    // The channel closes: the link is down, and with no factory stays down.
    chC.close();
    await waitUntil(() => c.sync.peers()[0]?.connected === false, { timeout: 5000 });
    assert.ok(events.some((event) => event.connected === false));
  });

  it('should carry a 256 MiB attachment over a channel that cannot pause into a store that stores slowly: kept, the dialer held to the limit its reader says, the process holding a fraction of it', async (t2) => {
    const written = hollowStore({ slow: true });
    const plugins = [attachments()];
    const h = await openTemp(t2, { engine: blobsEngine(syncom.memoryEngine(), written.store), plugins });
    const hostH = await host(t2, h, { access: 'public', scopes: '*', limits: { bytesPerBlob: Infinity } });
    const [chC, chA] = createChannelPair();
    webrtc.attachChannel(hostH.server.rpc, chA, { peer: 'c' });
    await carryLarge(t2, { h, written, dial: () => dial(chC), url: 'webrtc:host' });
  });

  it('should resume through a channel factory: wrpc rebuilds the link, the subscription resumes, syncom greets again', async (t2) => {
    const a = await openTemp(t2);
    const hostA = await host(t2, a);
    const channels = [];
    // Every (re)open asks for the next channel: a new pair, its far end
    // attached to the host — what an application's own signaling does.
    const next = async () => {
      const [mine, theirs] = createChannelPair();
      webrtc.attachChannel(hostA.server.rpc, theirs, { peer: 'c' });
      channels.push(mine);
      return mine;
    };
    const c = await openTemp(t2, {
      sync: {
        autoStart: false,
        connect: () => dial(next, { reconnect: { minDelay: 50, maxDelay: 100, jitter: false } }),
      },
    });
    const events = [];
    c.sync.on('peer', (event) => events.push(event));
    c.sync.on('bootstrap', (event) => events.push({ bootstrap: true, ...event }));
    await c.sync.addNode({ url: 'webrtc:host' });
    await c.sync.start();
    const first = await a.insert({ n: 1 });
    await settle([a, c], { timeout: 10_000 });
    assert.deepStrictEqual(await c.get(first), { n: 1 });
    // The path dies; wrpc asks the factory, restores the subscription from
    // its lastEventId (428: a fresh server-side client), syncom says hello
    // again and pushes what it wrote meanwhile — no snapshot.
    channels[0].close();
    await waitUntil(() => c.sync.peers()[0]?.connected === false, { timeout: 5000 });
    const whileDown = await c.insert({ whileDown: true });
    const second = await a.insert({ n: 2 });
    await settle([a, c], { timeout: 15_000 });
    assert.strictEqual(channels.length, 2, 'one redial');
    assert.deepStrictEqual(await c.get(second), { n: 2 });
    assert.deepStrictEqual(await a.get(whileDown), { whileDown: true });
    assert.ok(
      events.some((event) => event.reconnected),
      'the link announced its reconnect',
    );
    assert.ok(!events.some((event) => event.bootstrap), 'resumed from the cursor');
    assert.strictEqual(c.sync.peers()[0].subscribed, true);
  });

  it('should host in the browser over a raw channel attached to a PeerHost, whose gate tells the unit which peer calls', async (t2) => {
    const b = await openTemp(t2);
    let c = null;
    const greeted = [];
    const unit = b.sync.unit({
      scopes: (principal, hello) => {
        greeted.push([principal?.peer, hello.node]);
        return principal?.peer === 'c' && hello.node === c.nodeId ? ['*'] : null;
      },
      limits: { opsPerPush: 2 },
    });
    // What a browser would run: no RpcServer, no sessions — a PeerHost
    // over the host half of the transport, with `trust: 'link'` handing
    // every client a pseudo-session naming the peer, its principal under a gate.
    const authenticate = (context, { principal }) => principal && { ...principal, id: principal.peer };
    const auth = gates.createAuthGate({ authenticate }, { level: 'host' });
    const peerHost = new webrtc.PeerHost({ router: wrpc.defineRouter({ syncom: unit }), logger: false, auth });
    t2.after(() => peerHost.close());
    const attach = (channel, peer) => peerHost.attach(new webrtc.RtcPeerTransport(channel, { peer }), { peer });
    const [chC, chB] = createChannelPair();
    attach(chB, 'c');
    // A redial takes whatever channel the application negotiated last.
    let current = chC;
    c = await openTemp(t2, { sync: { autoStart: false, pageSize: 5, connect: () => dial(current) } });
    const errors = [];
    c.sync.on('error', (error) => errors.push(error));
    await c.sync.addNode({ url: 'webrtc:host' });
    await c.sync.start();
    const fromB = await b.insert({ from: 'B' });
    const fromC = await c.insert({ from: 'C' });
    await settle([b, c], { timeout: 10_000 });
    assert.deepStrictEqual(await c.get(fromB), { from: 'B' });
    assert.deepStrictEqual(await b.get(fromC), { from: 'C' });
    assert.deepStrictEqual(greeted, [['c', c.nodeId]]);
    assert.strictEqual(peerHost.clients.size, 1);
    assert.strictEqual(peerHost.trust, 'link');
    // The host's limits hold over a PeerHost too: three ops in one page is 413.
    await c.sync.enableNode('webrtc:host', false);
    for (let i = 0; i < 3; i++) await c.insert({ i });
    const [chC2, chB2] = createChannelPair();
    attach(chB2, 'c');
    current = chC2;
    await c.sync.enableNode('webrtc:host', true);
    await waitUntil(() => errors.some((error) => error.code === 413), { timeout: 5000 });
    // Another peer id than the one the unit expects: 403 at hello.
    const [chX, chBx] = createChannelPair();
    attach(chBx, 'x');
    const x = await openTemp(t2, { sync: { autoStart: false, connect: () => dial(chX) } });
    const refused = [];
    x.sync.on('error', (error) => refused.push(error));
    await x.sync.addNode({ url: 'webrtc:host' });
    await x.sync.start();
    await waitUntil(() => refused.length > 0, { timeout: 5000 });
    assert.strictEqual(refused[0].code, 403);
    assert.match(refused[0].message, /Not authorized/);
    assert.deepStrictEqual(greeted.at(-1), ['x', x.nodeId]);
    // `trust: 'none'`: no session at all, so `access: 'session'` is 403 before hello.
    const none = new webrtc.PeerHost({ router: wrpc.defineRouter({ syncom: unit }), logger: false, trust: 'none' });
    t2.after(() => none.close());
    const [chN, chBn] = createChannelPair();
    none.attach(new webrtc.RtcPeerTransport(chBn, { peer: 'n' }), { peer: 'n' });
    const n = await openTemp(t2, { sync: { autoStart: false, connect: () => dial(chN) } });
    const denied = [];
    n.sync.on('error', (error) => denied.push(error));
    await n.sync.addNode({ url: 'webrtc:host' });
    await n.sync.start();
    await waitUntil(() => denied.length > 0, { timeout: 5000 });
    assert.strictEqual(denied[0].code, 403);
    assert.ok(
      !greeted.some(([, node]) => node === n.nodeId),
      'authorize never ran: refused by access before the handler',
    );
  });
});

// The two packages meet in one trace: syncom opens `syncom.push` around the
// call, wrpc's client span nests under it and carries the context across
// the wire, wrpc's server span receives it, and `syncom.apply` runs inside
// that. Nothing in syncom touches a traceparent.
// A client takes the value of `createTelemetry()` alone (wrpc 5); a server and a database take it as well.
const wire = wrpc && optional('@alexify/wrpc/telemetry');
const otel = wire &&
  optional('@opentelemetry/api') && {
    api: require('@opentelemetry/api'),
    ...require('@opentelemetry/sdk-trace-base'),
    ...require('@opentelemetry/context-async-hooks'),
    ...require('@opentelemetry/core'),
  };

describe('tracing over wrpc', () => {
  it(
    'should make one trace from a write to the peer apply for syncom over wrpc',
    { skip: otel ? false : 'wrpc or otel unavailable' },
    async (t) => {
      const manager = new otel.AsyncLocalStorageContextManager().enable();
      otel.api.context.setGlobalContextManager(manager);
      otel.api.propagation.setGlobalPropagator(new otel.W3CTraceContextPropagator());
      t.after(() => {
        otel.api.context.disable();
        otel.api.propagation.disable();
      });
      // Each side exports to its own memory, so a shared trace id proves the
      // context crossed the socket rather than leaking within the process.
      const tracing = (name) => {
        const exporter = new otel.InMemorySpanExporter();
        const provider = new otel.BasicTracerProvider({ spanProcessors: [new otel.SimpleSpanProcessor(exporter)] });
        return { tracer: provider.getTracer(name), spans: () => exporter.getFinishedSpans() };
      };
      const hostSide = tracing('host');
      const dialSide = tracing('dialer');
      const crossing = { propagation: otel.api.propagation, context: otel.api.context };

      // One value for each side: the database, and the wrpc end it speaks through.
      const hosting = wire.createTelemetry({ tracer: hostSide.tracer, ...crossing });
      const dialing = wire.createTelemetry({ tracer: dialSide.tracer, ...crossing });
      const a = await openTemp(t, { telemetry: hosting });
      const router = wrpc.defineRouter({ syncom: a.sync.unit({ access: 'public', scopes: '*' }) });
      const server = new wrpc.Server({
        router,
        host: '127.0.0.1',
        port: 0,
        protocol: 'http',
        logger: false,
        telemetry: hosting,
      });
      await server.listen();
      t.after(() => server.close().catch(() => {}));
      const url = `ws://127.0.0.1:${server.address().port}${server.rpc.basePath}`;

      const c = await openTemp(t, {
        telemetry: dialing,
        sync: { connect: connect({ telemetry: dialing }), autoStart: false },
      });
      await c.sync.addNode({ url });
      await c.sync.start();
      // Greeted and subscribed first: a write that lands mid-handshake rides the
      // handshake push AND a relay, and the chain below wants exactly one push.
      await waitUntil(() => c.sync.peers().some((peer) => peer.subscribed));
      const id = await c.insert({ from: 'C' });
      await settle([a, c], { timeout: 10_000 });
      assert.deepStrictEqual(await a.get(id), { from: 'C' });

      const one = (side, predicate) => {
        const found = side.spans().filter(predicate);
        const label = (span) =>
          `${span.name}(${span.attributes['syncom.push.reason'] ?? span.attributes['syncom.ops.count'] ?? ''})`;
        assert.strictEqual(found.length, 1, `expected one span, got ${found.map(label).join(', ')}`);
        return found[0];
      };
      const commit = one(dialSide, (span) => span.name === 'syncom.commit');
      const push = one(dialSide, (span) => span.name === 'syncom.push');
      const clientCall = one(dialSide, (span) => span.name === 'syncom/push');
      const serverCall = one(hostSide, (span) => span.name === 'syncom/push');
      const apply = one(hostSide, (span) => span.name === 'syncom.apply');
      assert.strictEqual(clientCall.kind, 2, 'CLIENT');
      assert.strictEqual(serverCall.kind, 1, 'SERVER');
      const chain = [commit, push, clientCall, serverCall, apply];
      for (let i = 1; i < chain.length; i++) {
        assert.strictEqual(chain[i].parentSpanContext?.spanId, chain[i - 1].spanContext().spanId, chain[i].name);
        assert.strictEqual(chain[i].spanContext().traceId, commit.spanContext().traceId, chain[i].name);
      }
      assert.strictEqual(apply.attributes['syncom.ops.applied'], 1);
    },
  );
});
