'use strict';

// Users, not only nodes: syncom hosted by a wrpc server that authenticates — sessions in a store, `auth` at every
// call — and what a user's identity decides of the replication: what ends with it, what it may read and write. The
// real wrpc end to end; the in-process link's identities are tests/sync.sessions.test.js.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createDatabase, memoryEngine } = require('../src/all/all.js');
const { createWrpcLink } = require('../src/wrpc/wrpc.js');
const { createPresence } = require('../src/presence/presence.js');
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
const { bearerTransport } = (wrpc && optional('@alexify/wrpc/auth')) ?? {};
const { MemoryBackplane } = (wrpc && optional('@alexify/wrpc/scaling')) ?? {};

const scope = (id, data) => data.team ?? '*';

const open = async (t, path, sync = {}, options = {}) => {
  const db = await createDatabase({
    engine: memoryEngine(),
    path,
    logger: false,
    ...options,
    sync: { scope, ...sync },
  });
  t.after(() => db.close().catch(() => {}));
  return db;
};

// Servers of one application: one session store, one backplane; a token is a user's name with a number (`ann-1`),
// its session `{ id: 'ann' }`.
const application = async (t, tokens) => {
  const store = new wrpc.MemorySessionStore();
  for (const token of tokens) {
    const id = token.split('-')[0];
    await store.set(token, { id }, { subject: id });
  }
  const backplane = new MemoryBackplane({ logger: false });
  const serve = async (hub, { unit = {}, auth = { revalidate: 0 }, wrap = (mounted) => mounted } = {}) => {
    const server = new wrpc.Server({
      router: wrpc.defineRouter({ syncom: wrap(hub.sync.unit(unit)) }),
      host: '127.0.0.1',
      port: 0,
      protocol: 'http',
      logger: false,
      backplane,
      sessions: { store, transport: bearerTransport() },
      auth,
    });
    await server.listen();
    t.after(() => server.close().catch(() => {}));
    return { server, rpc: server.rpc, url: `ws://127.0.0.1:${server.address().port}${server.rpc.basePath}` };
  };
  return { store, serve };
};

// A client signed in with what `credential` holds at the time (`{ token }`): a test changes it, and `refresh` counts.
const connect = async (t, url, credential, options = {}) => {
  const client = await wrpc.WrpcClient.connect(url, {
    logger: false,
    heartbeat: false,
    reconnect: { minDelay: 20, maxDelay: 50, jitter: false },
    headers: () => ({ authorization: `Bearer ${credential.token}` }),
    credential: () => credential.token,
    ...options,
  });
  t.after(() => client.close());
  return client;
};

// A node that dials `url` as whoever `credential` says.
const dialer = async (t, path, url, credential, { scopes, options, ...sync } = {}) => {
  const clients = [];
  const db = await open(t, path, {
    autoStart: false,
    connect: async () => {
      const client = await connect(t, url, credential, options);
      clients.push(client);
      return createWrpcLink(client);
    },
    ...sync,
  });
  const errors = [];
  db.sync.on('error', (error) => errors.push(error));
  await db.sync.addNode({ url, ...(scopes === undefined ? {} : { scopes }) });
  await db.sync.start();
  return { db, clients, errors };
};

const inRoom = (t, db, name) => {
  const presence = createPresence(db, { scope: name });
  t.after(() => presence.destroy());
  db.sync.presence(presence);
  return presence;
};

describe('A user behind a node, over wrpc', { skip: wrpc ? false : '@alexify/wrpc unavailable' }, () => {
  it('should end what a hello was given with the user’s session, on every server: the feed, the rooms, the state others see', async (t) => {
    const app = await application(t, ['ann-1', 'bob-1']);
    const one = await open(t, 'one');
    const two = await open(t, 'two');
    const first = await app.serve(one);
    const second = await app.serve(two);
    const ann = await dialer(t, 'ann', first.url, { token: 'ann-1' }, { scopes: ['design'] });
    const near = await dialer(t, 'near', first.url, { token: 'bob-1' }, { scopes: ['design'] });
    const far = await dialer(t, 'far', second.url, { token: 'bob-1' }, { scopes: ['design'] });
    const rooms = [ann, near, far].map(({ db }) => inRoom(t, db, 'design'));
    for (const { db } of [ann, near, far]) await db.sync.awaitInSync();
    await rooms[0].set({ name: 'Ann' });
    await rooms[1].set({ name: 'Bob' });
    await waitUntil(() => rooms[2].get(ann.db.nodeId) !== undefined && rooms[1].get(ann.db.nodeId) !== undefined);
    await waitUntil(() => rooms[0].get(near.db.nodeId) !== undefined);
    // Signed out everywhere, from the other server.
    await second.rpc.revoke({ subject: 'ann' });
    await waitUntil(() => rooms[1].get(ann.db.nodeId) === undefined && rooms[2].get(ann.db.nodeId) === undefined);
    await waitUntil(() => rooms[0].get(near.db.nodeId) === undefined, { timeout: 5000 });
    assert.deepStrictEqual(rooms[0].local, { name: 'Ann' });
    assert.deepStrictEqual(one.sync.sessions(), [{ node: near.db.nodeId, connections: 1 }]);
    await waitUntil(() => one.sync.hosted().length === 1);
    const id = await one.insert({ team: 'design', after: true });
    await waitUntil(() => near.db.hasRecord(id));
    assert.strictEqual(ann.db.hasRecord(id), false, 'written after the logout');
  });

  it('should leave the rooms of scopes taken back, on one server and for the peers of another', async (t) => {
    const app = await application(t, ['ann-1', 'bob-1']);
    const one = await open(t, 'one');
    const two = await open(t, 'two');
    const first = await app.serve(one);
    const second = await app.serve(two);
    const ann = await dialer(t, 'ann', first.url, { token: 'ann-1' }, { scopes: ['design', 'ops'] });
    const bob = await dialer(t, 'bob', second.url, { token: 'bob-1' }, { scopes: ['design', 'ops'] });
    const design = [ann, bob].map(({ db }) => inRoom(t, db, 'design'));
    const ops = [ann, bob].map(({ db }) => inRoom(t, db, 'ops'));
    for (const { db } of [ann, bob]) await db.sync.awaitInSync();
    await design[0].set({ at: 1 });
    await ops[0].set({ at: 1 });
    await waitUntil(() => design[1].get(ann.db.nodeId) !== undefined && ops[1].get(ann.db.nodeId) !== undefined);
    one.sync.revoke(ann.db.nodeId, ['design']);
    await waitUntil(() => design[1].get(ann.db.nodeId) === undefined);
    await design[1].set({ at: 2 });
    await ops[1].set({ at: 2 });
    await waitUntil(() => ops[0].get(bob.db.nodeId) !== undefined);
    assert.strictEqual(design[0].get(bob.db.nodeId), undefined, 'nothing of the room it left');
    assert.notStrictEqual(ops[1].get(ann.db.nodeId), undefined);
  });

  it('should join the rooms again and go on with the feed once a token that ran out is renewed', async (t) => {
    const app = await application(t, []);
    const hub = await open(t, 'hub');
    // Tokens the store knows nothing of, judged by a function, as a JWT is: `ann-1` runs out in a moment.
    const until = { 'ann-1': Date.now() + 700, 'ann-2': Date.now() + 60_000, 'bob-1': Date.now() + 60_000 };
    const authenticate = (context, { credential }) => {
      const expiresAt = until[credential];
      return expiresAt > Date.now() ? { id: credential.split('-')[0], expiresAt } : null;
    };
    const { url } = await app.serve(hub, { auth: { authenticate } });
    const credential = { token: 'ann-1' };
    let renewed = 0;
    const refresh = {
      on: [401],
      handler: async () => {
        renewed++;
        credential.token = 'ann-2';
      },
    };
    const ann = await dialer(t, 'ann', url, credential, { scopes: ['design'], options: { refresh } });
    const bob = await dialer(t, 'bob', url, { token: 'bob-1' }, { scopes: ['design'] });
    const [mine, theirs] = [ann, bob].map(({ db }) => inRoom(t, db, 'design'));
    for (const { db } of [ann, bob]) await db.sync.awaitInSync();
    await mine.set({ name: 'Ann' });
    await waitUntil(() => theirs.get(ann.db.nodeId) !== undefined);
    await waitUntil(() => renewed === 1);
    const after = await hub.insert({ team: 'design', n: 2 });
    await waitUntil(() => ann.db.hasRecord(after));
    await theirs.set({ name: 'Bob' });
    await waitUntil(() => mine.get(bob.db.nodeId) !== undefined);
    assert.strictEqual(hub.sync.hosted().filter((feed) => feed.node === ann.db.nodeId).length, 1);
    assert.strictEqual(renewed, 1);
  });

  it('should hold hellos said again and again on one connection to one watch', async (t) => {
    const app = await application(t, ['ann-1']);
    const hub = await open(t, 'hub');
    const { url } = await app.serve(hub);
    const client = await connect(t, url, { token: 'ann-1' });
    const hello = { node: 'ann-phone', version: 1, scopes: ['design'], scoped: true };
    for (let i = 0; i < 300; i++) await client.call('syncom/hello', hello);
    assert.deepStrictEqual(hub.sync.sessions(), [{ node: 'ann-phone', connections: 1 }]);
  });
});
