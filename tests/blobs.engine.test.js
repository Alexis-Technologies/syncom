'use strict';

// Every path to a blob reaches a store of its own (@alexify/syncom/blobs). The engine contract over the wrapper on
// each native engine; then the attachments plugin, a hub's upload and download, a follower hub, a follower tab, a
// copy between two paths, a drop, a branch, a served engine and the at-rest wrapper in both orders — each over
// blobsEngine(engine, store), and each asked where the bytes are: in the store, and not in the engine.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { IDBFactory, IDBKeyRange } = require('fake-indexeddb');
const syncom = require('../src/all/all.js');
const { blobsEngine, memoryBlobs, isBlobStore } = require('../src/blobs/blobs.js');
const { attachments } = require('../src/attachments/attachments.js');
const { idbEngine } = require('../src/idb/idb.js');
const { mongoEngine } = require('../src/mongodb/mongodb.js');
const { atRest, rotateAtRest } = require('../src/encryption/encryption.js');
const { sealedLength } = require('../src/encryption/sealed-blobs.js');
const { memory } = require('../src/memory/memory.js');
const { filesEngine } = require('../src/fs/files.js');
const { copyEngine, serveEngine, remoteEngine } = require('../src/engines/engines.js');
const { openShared } = require('../src/shared/shared.js');
const { branch, drop } = require('../src/branch/branch.js');
const { dropDatabase } = require('../src/drop.js');
const { DB } = require('../src/symbols.js');
const { hashBytes } = require('../src/crypto/digest.js');
const { createFakeMongo } = require('./utils/fake-mongo.js');
const { createFakeLocks } = require('./utils/fake-locks.js');
const { createLeaderPort } = require('./utils/fake-port.js');
const { MemoryLink } = require('./utils/memory-link.js');
const { createMemorySharedLog } = require('./utils/shared-log.js');
const { createMesh, settle, waitUntil } = require('./utils/mesh.js');
const { runEngineTests } = require('./suites/engine.js');
const { INVALID_ARGUMENT } = require('./utils/errors.js');

require('./utils/quiet-sqlite.js');
const { sqliteEngine } = require('../src/sqlite/sqlite.js');

let n = 0;
const vroot = async () => `/wrapped-${++n}`;
const bytesOf = (text) => new TextEncoder().encode(text);
const same = (a, b) => assert.deepStrictEqual([...a], [...b]);
const KEY = new Uint8Array(32).fill(7);

// A database over `engine` at `path`, with the attachments plugin, closed with the test.
const openOver = async (t, engine, path, options = {}) => {
  const db = await syncom.createDatabase({
    engine,
    path,
    logger: false,
    defer: 0,
    plugins: [attachments()],
    ...options,
  });
  t.after(() => db.close().catch(() => {}));
  return db;
};
// What the engine's own blobs store holds of a path: nothing, under the wrapper.
const ownBlobs = async (inner, path) => (await inner.open(path)).blobs.list();

describe('every path to a blob, over a store of its own', () => {
  describe('the engine contract over the wrapper on SQLite', () => {
    runEngineTests({ create: () => blobsEngine(sqliteEngine(), memoryBlobs()), root: vroot });
  });

  describe('the engine contract over the wrapper on IndexedDB', () => {
    const fresh = () => idbEngine({ indexedDB: new IDBFactory(), IDBKeyRange, channel: null });
    runEngineTests({ create: () => blobsEngine(fresh(), memoryBlobs()), root: vroot });
  });

  describe('the engine contract over the wrapper on MongoDB, in order', () => {
    runEngineTests({
      create: () => blobsEngine(mongoEngine({ client: createFakeMongo() }), memoryBlobs()),
      root: vroot,
    });
  });

  describe('the engine contract over the wrapper on MongoDB, in transactions', () => {
    runEngineTests({
      create: () => blobsEngine(mongoEngine({ client: createFakeMongo(), transactions: true }), memoryBlobs()),
      root: vroot,
    });
  });

  it('should keep an attachment’s bytes in the store and none in the engine: put, get, has, list, remove and sweep', async (t2) => {
    const inner = syncom.memoryEngine();
    const store = memoryBlobs();
    const db = await openOver(t2, blobsEngine(inner, store), 'app');
    assert.strictEqual(db.engine.name, 'memory');
    const id = await db.insert({ title: 'with a file' });
    const entry = await db.attachments.put(id, 'a.txt', bytesOf('in the store'), { type: 'text/plain' });
    assert.strictEqual(store.size('app'), 1);
    assert.deepStrictEqual(await ownBlobs(inner, 'app'), []);
    assert.deepStrictEqual(await db[DB].blobs.list(), [entry.digest]);
    same((await db.attachments.get(id, 'a.txt')).bytes, bytesOf('in the store'));
    assert.strictEqual(await db.attachments.has(id, 'a.txt'), true);
    assert.deepStrictEqual(
      (await db.attachments.list(id)).map((listed) => listed.name),
      ['a.txt'],
    );
    await db.attachments.remove(id, 'a.txt');
    assert.strictEqual(store.size('app'), 1, 'a removed name leaves its bytes for the sweep');
    assert.deepStrictEqual(await db.attachments.sweep(), { blobs: 1, marked: 0, removed: 1, pending: 0, sessions: 0 });
    assert.strictEqual(store.size('app'), 0);
    // A reopen reads what the store kept.
    await db.attachments.put(id, 'b.txt', bytesOf('kept across a reopen'));
    await db.close();
    const again = await openOver(t2, blobsEngine(inner, store), 'app');
    same((await again.attachments.get(id, 'b.txt')).bytes, bytesOf('kept across a reopen'));
  });

  it('should take a peer’s upload into the store of a hub and serve a peer’s read from it: A — H — B', async (t2) => {
    const store = memoryBlobs();
    const hubInner = syncom.memoryEngine();
    const hubEngine = blobsEngine(hubInner, store);
    const plain = syncom.memoryEngine();
    const createStorage = (t3, name, options = {}) =>
      openOver(t3, name === 'H' ? hubEngine : plain, `hub/${name}`, options);
    const mesh = await createMesh(
      t2,
      ['H', 'A', 'B'],
      [
        ['A', 'H'],
        ['B', 'H'],
      ],
      createStorage,
    );
    const [h, a, b] = ['H', 'A', 'B'].map((name) => mesh.get(name));
    await a.sync.awaitInitialReplication();
    await b.sync.awaitInitialReplication();
    const id = await a.insert({ title: 'with a file' });
    await a.attachments.put(id, 'notes.txt', bytesOf('from A'), { type: 'text/plain' });
    await settle([h, a, b]);
    await waitUntil(() => h.attachments.has(id, 'notes.txt'));
    assert.strictEqual(store.size('hub/H'), 1, 'the upload landed in the hub’s store');
    assert.deepStrictEqual(await ownBlobs(hubInner, 'hub/H'), [], 'and not in the hub’s engine');
    assert.deepStrictEqual(store.paths, ['hub/H'], 'A and B keep theirs in their own engines');
    // B lacks the bytes: the hub serves them — out of the store, the one place it holds them.
    assert.strictEqual(await b.attachments.has(id, 'notes.txt'), false);
    same((await b.attachments.get(id, 'notes.txt')).bytes, bytesOf('from A'));
    // The other way round: a dialer over a wrapped engine keeps what it fetched in ITS store.
    const far = await h.insert({ title: 'attached at the hub' });
    await h.attachments.put(far, 'hub.txt', bytesOf('from H'));
    const dialerStore = memoryBlobs();
    const dialerInner = syncom.memoryEngine();
    const c = await openOver(t2, blobsEngine(dialerInner, dialerStore), 'hub/C', {
      sync: { connect: () => new MemoryLink(h.sync.unit({ access: 'public' })), autoStart: false },
    });
    await c.sync.addNode({ url: 'mem://H' });
    await c.sync.start();
    await c.sync.awaitInitialReplication();
    await waitUntil(() => c.hasRecord(far));
    same((await c.attachments.get(far, 'hub.txt')).bytes, bytesOf('from H'));
    assert.strictEqual(dialerStore.size('hub/C'), 1, 'a fetched blob is kept in the dialer’s store');
    assert.deepStrictEqual(await ownBlobs(dialerInner, 'hub/C'), []);
  });

  it('should let a follower hub over a wrapped engine keep a peer’s upload in the store its writer reads', async (t2) => {
    const log = createMemorySharedLog();
    const store = memoryBlobs();
    const inner = syncom.memoryEngine();
    const shared = blobsEngine(inner, store);
    const plain = syncom.memoryEngine();
    // W and F are one database over one engine — the writer and a follower beside it — sharing a log.
    const w = await openOver(t2, shared, 'fh/HUB', { sync: { sharedLog: log } });
    const f = await openOver(t2, shared, 'fh/HUB', { readOnly: true, sync: { sharedLog: log } });
    assert.strictEqual(f.readOnly, true);
    const units = new Map([
      ['W', w.sync.unit({ access: 'public' })],
      ['F', f.sync.unit({ access: 'public' })],
    ]);
    // A fresh client is handed to the writer (a follower serves no snapshot), then to the follower.
    units.set('LB', units.get('W'));
    const connect = (node) => new MemoryLink(units.get(node.url.slice('mem://'.length)));
    const a = await openOver(t2, plain, 'fh/A', { sync: { connect, autoStart: false } });
    await a.sync.addNode({ url: 'mem://LB' });
    await a.sync.start();
    await a.sync.awaitInitialReplication();
    await a.sync.stop();
    units.set('LB', units.get('F'));
    await a.sync.start();
    await waitUntil(() => a.sync.peers()[0]?.subscribed && f.sync.hosted().length === 1);
    const id = await a.insert({ title: 'through a follower' });
    const bytes = new Uint8Array(3000).fill(9);
    const entry = await a.attachments.put(id, 'photo.bin', bytes, { type: 'image/x-test' });
    // The follower's own database refuses a write; the host's door goes past it, into the store.
    await waitUntil(() => f[DB].blobs.has(entry.digest));
    assert.strictEqual(store.size('fh/HUB'), 1);
    assert.deepStrictEqual(await ownBlobs(inner, 'fh/HUB'), []);
    assert.strictEqual(await w.attachments.has(id, 'photo.bin'), true, 'one store: the writer reads them');
    same((await w.attachments.get(id, 'photo.bin')).bytes, bytes);
    await assert.rejects(() => f[DB].blobs.put(entry.digest, bytes), { code: 'ALX_ERR_READ_ONLY' });
  });

  it('should write a follower tab’s blob into the store through the handle it opens on the engine, and read it there', async (t2) => {
    const store = memoryBlobs();
    const inner = syncom.memoryEngine();
    const engine = blobsEngine(inner, store);
    const locks = createFakeLocks();
    const port = createLeaderPort();
    const open = async () => {
      const tab = await openShared({
        createDatabase: syncom.createDatabase,
        engine,
        path: 'tabs',
        logger: false,
        defer: 0,
        schema: { entities: { Task: {} } },
        plugins: [attachments()],
        channel: port.dial,
        election: { locks },
        grace: 20,
        failover: 3000,
      });
      const mount = () => port.mount(tab.serve());
      if (tab.leader) mount();
      tab.on('leader', mount);
      t2.after(() => tab.close().catch(() => {}));
      return tab;
    };
    const leader = await open();
    const follower = await open();
    assert.strictEqual(leader.leader, true);
    assert.strictEqual(follower.leader, false);
    const id = await leader.insert({ $type: 'Task', title: 'with a file' });
    await waitUntil(() => follower.hasRecord(id));
    const bytes = bytesOf('from the follower');
    const entry = await follower.attachments.put(id, 'notes.txt', bytes, { type: 'text/plain' });
    assert.strictEqual(store.size('tabs'), 1, 'the follower’s own handle is the wrapped engine’s');
    assert.deepStrictEqual(await ownBlobs(inner, 'tabs'), []);
    assert.deepStrictEqual((await leader.get(id))._attachments, { 'notes.txt': entry });
    same((await leader.attachments.get(id, 'notes.txt')).bytes, bytes);
    await waitUntil(async () => (await follower.get(id))?._attachments !== undefined);
    same((await follower.attachments.get(id, 'notes.txt')).bytes, bytes);
  });

  it('should open one handle for a follower tab’s puts however many come together, and close it with the tab', async (t2) => {
    // The follower's engine: the same medium, its opens and closes counted (IndexedDB: a connection each), an open
    // a round trip — so two puts that come together both find no handle yet.
    const inner = syncom.memoryEngine();
    const handles = { opened: 0, closed: 0, isCounting: false };
    const counted = {
      ...inner,
      async open(path, options) {
        const db = await inner.open(path, options);
        if (!handles.isCounting) return db;
        handles.opened++;
        await new Promise((resolve) => setTimeout(resolve, 5));
        const close = async () => {
          handles.closed++;
          return db.close();
        };
        return { ...db, close };
      },
    };
    const locks = createFakeLocks();
    const port = createLeaderPort();
    const open = async (engine) => {
      const tab = await openShared({
        createDatabase: syncom.createDatabase,
        engine,
        path: 'raw',
        logger: false,
        defer: 0,
        schema: { entities: { Task: {} } },
        plugins: [attachments()],
        channel: port.dial,
        election: { locks },
        grace: 20,
        failover: 3000,
      });
      if (tab.leader) port.mount(tab.serve());
      t2.after(() => tab.close().catch(() => {}));
      return tab;
    };
    const leader = await open(inner);
    const follower = await open(counted);
    assert.deepStrictEqual([leader.leader, follower.leader], [true, false]);
    const id = await leader.insert({ $type: 'Task', title: 'with files' });
    await waitUntil(() => follower.hasRecord(id));
    handles.isCounting = true;
    const entries = await Promise.all([
      follower.attachments.put(id, 'a.txt', bytesOf('one')),
      follower.attachments.put(id, 'b.txt', bytesOf('two')),
      follower.attachments.put(id, 'c.txt', bytesOf('three')),
    ]);
    assert.strictEqual(entries.length, 3);
    await follower.attachments.put(id, 'd.txt', bytesOf('four'));
    assert.deepStrictEqual([handles.opened, handles.closed], [1, 0], 'one handle, whoever came first');
    await follower.close();
    assert.deepStrictEqual([handles.opened, handles.closed], [1, 1], 'and none left open behind the tab');
    assert.strictEqual(Object.keys((await leader.get(id))._attachments).length, 4);
  });

  it('should copy the blobs between two paths of one wrapped engine, a keyspace each, and take a failed copy’s blobs away alone', async (t2) => {
    const store = memoryBlobs();
    const engine = blobsEngine(syncom.memoryEngine(), store);
    const db = await openOver(t2, engine, 'src');
    const id = await db.insert({ title: 'copied' });
    await db.attachments.put(id, 'a.txt', bytesOf('carried by the copy'));
    await db.close();
    const counts = await copyEngine(engine, engine, { path: 'src', targetPath: 'dst' });
    assert.strictEqual(counts.blobs, 1);
    assert.deepStrictEqual(store.paths, ['dst', 'src']);
    assert.strictEqual(store.size('dst'), 1);
    const copy = await openOver(t2, engine, 'dst');
    same((await copy.attachments.get(id, 'a.txt')).bytes, bytesOf('carried by the copy'));
    await copy.close();
    // A copy that fails once its blobs landed: the target's keyspace is taken away, the source's is not.
    const targetInner = syncom.memoryEngine();
    const failing = blobsEngine(
      Object.freeze({
        name: 'memory',
        capabilities: targetInner.capabilities,
        open: async (path) => {
          const opened = await targetInner.open(path);
          const write = async (batch) => {
            if (batch.records !== undefined) throw new Error('disk gone');
            return opened.write(batch);
          };
          return { ...opened, write };
        },
        remove: (path) => targetInner.remove(path),
      }),
      store,
    );
    await assert.rejects(() => copyEngine(engine, failing, { path: 'src', targetPath: 'bad' }), /disk gone/);
    assert.strictEqual(store.size('bad'), 0, 'the failed copy’s blobs went with the rest of it');
    assert.strictEqual(store.size('src'), 1);
    assert.strictEqual(store.size('dst'), 1);
  });

  it('should take a dropped database’s blobs and a dropped branch’s away, and no other path’s', async (t2) => {
    const store = memoryBlobs();
    const engine = blobsEngine(syncom.memoryEngine(), store);
    const kept = await openOver(t2, engine, 'kept');
    const keptId = await kept.insert({ title: 'stays' });
    await kept.attachments.put(keptId, 'a.txt', bytesOf('stays'));
    const gone = await openOver(t2, engine, 'gone');
    const goneId = await gone.insert({ title: 'goes' });
    await gone.attachments.put(goneId, 'b.txt', bytesOf('goes'));
    await gone.close();
    assert.deepStrictEqual(store.paths, ['gone', 'kept']);
    await dropDatabase('gone', { engine });
    assert.deepStrictEqual(store.paths, ['kept']);
    // A branch is a database at a path of its own: its attachments' bytes are its keyspace's, and go with it.
    const child = await branch(kept, { path: 'kept-branch', logger: false, defer: 0 });
    assert.strictEqual(store.size('kept-branch'), 1, 'copied at the fork, into a keyspace of its own');
    const branchId = await child.insert({ title: 'on the branch' });
    await child.attachments.put(branchId, 'c.txt', bytesOf('the branch’s own'));
    assert.strictEqual(store.size('kept-branch'), 2);
    await drop(child);
    assert.deepStrictEqual(store.paths, ['kept']);
    assert.strictEqual(store.size('kept'), 1);
    same((await kept.attachments.get(keptId, 'a.txt')).bytes, bytesOf('stays'));
  });

  it('should carry the blobs of a served wrapped engine over the port into the store, and keep a store beside a remote engine off the port', async (t2) => {
    // The wrapper on the served side: the blobs cross the port and land in the store.
    const store = memoryBlobs();
    const inner = syncom.memoryEngine();
    const wrapped = blobsEngine(inner, store);
    const channel = new MessageChannel();
    const server = serveEngine(wrapped, channel.port1, { logger: false });
    const remote = remoteEngine(channel.port2, { name: wrapped.name, capabilities: wrapped.capabilities });
    t2.after(async () => {
      await remote.close();
      await server.close();
    });
    const db = await openOver(t2, remote, 'served', { lock: false });
    const id = await db.insert({ title: 'over a port' });
    await db.attachments.put(id, 'a.txt', bytesOf('crossed the port'));
    assert.strictEqual(store.size('served'), 1);
    assert.deepStrictEqual(await ownBlobs(inner, 'served'), []);
    same((await db.attachments.get(id, 'a.txt')).bytes, bytesOf('crossed the port'));
    await db.close();
    // The wrapper on this side of the port: the records cross it, the blobs never do.
    const beside = memoryBlobs();
    const servedInner = syncom.memoryEngine();
    const second = new MessageChannel();
    const plainServer = serveEngine(servedInner, second.port1, { logger: false });
    const plainRemote = remoteEngine(second.port2, { name: 'memory', capabilities: servedInner.capabilities });
    t2.after(async () => {
      await plainRemote.close();
      await plainServer.close();
    });
    const local = await openOver(t2, blobsEngine(plainRemote, beside), 'beside', { lock: false });
    const localId = await local.insert({ title: 'beside a port' });
    const stray = bytesOf('straight to the store');
    const before = plainRemote.stats().calls;
    await local[DB].blobs.put(await hashBytes(stray), stray);
    assert.strictEqual(plainRemote.stats().calls, before, 'a blob’s put made no call over the port');
    await local.attachments.put(localId, 'b.txt', stray);
    assert.strictEqual(beside.size('beside'), 1);
    assert.deepStrictEqual(await ownBlobs(servedInner, 'beside'), []);
  });

  it('should seal the blobs in the store under atRest over the wrapper, and leave them plain under the wrapper over atRest', async (t2) => {
    const plain = bytesOf('sealed or not');
    const digest = await hashBytes(plain);
    // atRest(blobsEngine(E, S)): what reaches the store is the sealed bytes — a segment's tag and the blob's key
    // more — under the plain digest.
    const sealedStore = memoryBlobs();
    const sealing = atRest(blobsEngine(syncom.memoryEngine(), sealedStore), { key: KEY });
    const sealed = await openOver(t2, sealing, 'vault');
    const id = await sealed.insert({ title: 'sealed' });
    const entry = await sealed.attachments.put(id, 'a.txt', plain);
    assert.strictEqual(entry.digest, digest);
    const stored = await (await sealedStore.open('vault')).get(digest);
    assert.strictEqual(stored.length, sealedLength(plain.length));
    assert.notDeepStrictEqual([...stored.subarray(0, plain.length)], [...plain]);
    same((await sealed.attachments.get(id, 'a.txt')).bytes, plain);
    // blobsEngine(atRest(E), S): the records are sealed where the engine keeps them, the blobs are the store's, plain.
    const openStore = memoryBlobs();
    const inner = syncom.memoryEngine();
    const halfSealed = await openOver(t2, blobsEngine(atRest(inner, { key: KEY }), openStore), 'half');
    const other = await halfSealed.insert({ title: 'a sealed record, a plain blob' });
    await halfSealed.attachments.put(other, 'a.txt', plain);
    same(await (await openStore.open('half')).get(digest), plain);
    assert.strictEqual((await (await inner.open('half')).records.raw(other)).includes('a sealed record'), false);
    same((await halfSealed.attachments.get(other, 'a.txt')).bytes, plain);
  });

  it('should seal a store’s blobs under atRest(store), at the place the engine wrapper seals them: the files engine beside a store keeps no blob in the clear', async (t2) => {
    const plain = bytesOf('sealed in the store');
    const digest = await hashBytes(plain);
    // The files engine is sealed at its backend, and its backend is not the store: its blobs lie there in the clear.
    const clear = memoryBlobs();
    const bare = await openOver(t2, blobsEngine(filesEngine(atRest(memory(), { key: KEY })), clear), 'files');
    const bareId = await bare.insert({ title: 'files beside a store' });
    await bare.attachments.put(bareId, 'a.txt', plain);
    same(await (await clear.open('files')).get(digest), plain);
    await bare.close();
    // atRest(store) seals them: iv ‖ ciphertext, 28 more, under the plain digest.
    const held = memoryBlobs();
    const sealing = atRest(held, { key: KEY });
    assert.strictEqual(sealing.name, 'at-rest:memory');
    assert.strictEqual(isBlobStore(sealing), true);
    assert.strictEqual(Object.isFrozen(sealing), true);
    const db = await openOver(t2, blobsEngine(filesEngine(atRest(memory(), { key: KEY })), sealing), 'files');
    const id = await db.insert({ title: 'files beside a sealed store' });
    await db.attachments.put(id, 'a.txt', plain);
    const stored = await (await held.open('files')).get(digest);
    assert.strictEqual(stored.length, sealedLength(plain.length));
    same((await db.attachments.get(id, 'a.txt')).bytes, plain);
    assert.deepStrictEqual(await db[DB].blobs.list(), [digest]);
    assert.strictEqual(await db[DB].blobs.has(digest), true);
    // The place is the engine wrapper's: what atRest(blobsEngine(E, S)) sealed, atRest(S) opens at the same path.
    const shared = memoryBlobs();
    const outer = await openOver(t2, atRest(blobsEngine(syncom.memoryEngine(), shared), { key: KEY }), 'same');
    const outerId = await outer.insert({ title: 'sealed by the engine wrapper' });
    await outer.attachments.put(outerId, 'a.txt', plain);
    await outer.close();
    same(await (await atRest(shared, { key: KEY }).open('same')).get(digest), plain);
    assert.strictEqual(await (await atRest(shared, { key: KEY }).open('same')).get('f'.repeat(64)), null);
    // Another key, or the same bytes moved to another path's keyspace, do not open.
    const otherKey = atRest(shared, { key: new Uint8Array(32).fill(8) });
    await assert.rejects(async () => (await otherKey.open('same')).get(digest), { code: 'ALX_ERR_DECRYPT_FAILED' });
    await (await shared.open('moved')).put(digest, await (await shared.open('same')).get(digest));
    await assert.rejects(async () => (await atRest(shared, { key: KEY }).open('moved')).get(digest), {
      code: 'ALX_ERR_DECRYPT_FAILED',
    });
    // A key that is no digest and a blob past the plain cap stop at the sealed store's own door.
    const sealedBlobs = await atRest(shared, { key: KEY }).open('same');
    await assert.rejects(() => sealedBlobs.put('x', plain), INVALID_ARGUMENT);
    await assert.rejects(() => sealedBlobs.get('x'), INVALID_ARGUMENT);
    await assert.rejects(() => sealedBlobs.has('x'), INVALID_ARGUMENT);
    await assert.rejects(() => sealedBlobs.remove('x'), INVALID_ARGUMENT);
    await sealedBlobs.remove(digest);
    assert.strictEqual(shared.size('same'), 0);
    // The rest of the store is the store's: its removal, its close, its destroy and a keyspace's close.
    const closed = [];
    const closing = {
      name: 'closing',
      open: async (path) => ({ ...(await shared.open(path)), close: async () => void closed.push('blobs') }),
      remove: async (path) => void closed.push(`remove ${path}`),
      close: async () => void closed.push('store'),
      destroy: async () => void closed.push('destroy'),
    };
    const wrapped = atRest(closing, { key: KEY });
    await (await wrapped.open('same')).close();
    await wrapped.remove('same');
    await wrapped.close();
    await wrapped.destroy();
    assert.deepStrictEqual(closed, ['blobs', 'remove same', 'store', 'destroy']);
    assert.strictEqual(typeof atRest(memoryBlobs(), { key: KEY }).close, 'undefined');
    // What has `open` is taken for a store, and held to the rest of one.
    assert.throws(() => atRest({ open: async () => ({}) }, { key: KEY }), INVALID_ARGUMENT);
    assert.throws(() => atRest({ name: '', open() {}, remove() {} }, { key: KEY }), INVALID_ARGUMENT);
    assert.throws(() => atRest({ name: 'half', open() {} }, { key: KEY }), INVALID_ARGUMENT);
    assert.strictEqual(typeof (await atRest(memoryBlobs(), { key: KEY }).open('p')).close, 'undefined');
  });

  it('should carry a store’s blobs to the new path when the at-rest key is rotated with wrap, sealed under the new key', async (t2) => {
    const plain = bytesOf('rotated with its store');
    const digest = await hashBytes(plain);
    const from = { key: KEY };
    const to = { key: new Uint8Array(32).fill(9) };
    const store = memoryBlobs();
    const inner = syncom.memoryEngine();
    // A database sealed at rest whose blobs lie, sealed, in a store of their own.
    const engineOf = (options) => blobsEngine(atRest(inner, options), atRest(store, options));
    const db = await openOver(t2, engineOf(from), 'old');
    const id = await db.insert({ title: 'rotated' });
    await db.attachments.put(id, 'a.txt', plain);
    await db.close();
    const sides = [];
    const counts = await rotateAtRest(inner, {
      path: 'old',
      from,
      to,
      into: { path: 'new' },
      wrap: (engine, side) => {
        sides.push(side);
        return blobsEngine(engine, atRest(store, side === 'from' ? from : to));
      },
    });
    assert.deepStrictEqual(sides, ['from', 'to']);
    assert.strictEqual(counts.blobs, 1);
    assert.strictEqual(store.size('new'), 1);
    const rotated = await openOver(t2, engineOf(to), 'new');
    same((await rotated.attachments.get(id, 'a.txt')).bytes, plain);
    // Sealed under the new key at the new place: the old key opens nothing there.
    await assert.rejects(async () => (await atRest(store, from).open('new')).get(digest), {
      code: 'ALX_ERR_DECRYPT_FAILED',
    });
    // The source is fenced, as after any rotation, and its blobs are still its keyspace's until it is dropped.
    await assert.rejects(() => openOver(t2, engineOf(from), 'old'), { code: 'ALX_ERR_MOVED' });
    assert.strictEqual(store.size('old'), 1);
    // Without wrap the copy knows of no store: nothing of it reaches the new path.
    const alone = memoryBlobs();
    const aloneInner = syncom.memoryEngine();
    const first = await openOver(t2, blobsEngine(atRest(aloneInner, from), atRest(alone, from)), 'old');
    const firstId = await first.insert({ title: 'rotated without its store' });
    await first.attachments.put(firstId, 'a.txt', plain);
    await first.close();
    const without = await rotateAtRest(aloneInner, { path: 'old', from, to, into: { path: 'new' } });
    assert.strictEqual(without.blobs, 0);
    assert.strictEqual(alone.size('new'), 0);
    await assert.rejects(
      () => rotateAtRest(inner, { path: 'new', from: to, to: from, into: { path: 'next' }, wrap: 'a store' }),
      INVALID_ARGUMENT,
    );
  });
});
