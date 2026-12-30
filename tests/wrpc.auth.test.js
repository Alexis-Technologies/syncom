'use strict';

// Users, not only nodes: syncom hosted by a wrpc server that authenticates — sessions in a store, `auth` at every
// call — and what a user's identity decides of the replication: what ends with it, what it may read and write. The
// real wrpc end to end; the in-process link's identities are tests/sync.sessions.test.js.

const { describe, it } = require('node:test');
const { once } = require('node:events');
const net = require('node:net');
const path = require('node:path');
const assert = require('node:assert/strict');
const { createDatabase, memoryEngine } = require('../src/all/all.js');
const { createWrpcLink } = require('../src/wrpc/wrpc.js');
const { attachments } = require('../src/attachments/attachments.js');
const { createPresence } = require('../src/presence/presence.js');
const { waitUntil } = require('./utils/mesh.js');
const { refusalOf, isRefusal } = require('./utils/refusal.js');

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
const { createWorkers } = (wrpc && optional('@alexify/wrpc/worker')) ?? {};

const scope = (id, data) => data.team ?? '*';

const open = async (t, name, sync = {}, options = {}) => {
  const db = await createDatabase({
    engine: memoryEngine(),
    path: name,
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
  const serve = async (hub, options = {}) => {
    const { unit = { scopes: '*' }, units = {}, auth = { revalidate: 0 }, wrap = (mounted) => mounted } = options;
    const server = new wrpc.Server({
      router: wrpc.defineRouter({ ...units, syncom: wrap(hub.sync.unit(unit)) }),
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

// Ports nobody listens on: each thread is told its own.
const freePorts = async (count) => {
  const servers = [];
  for (let i = 0; i < count; i++) {
    const server = net.createServer().listen(0, '127.0.0.1');
    await once(server, 'listening');
    servers.push(server);
  }
  const ports = servers.map((server) => server.address().port);
  for (const server of servers) server.close();
  return ports;
};

// A node that dials `url` as whoever `credential` says.
const dialer = async (t, name, url, credential, { scopes, options, ...sync } = {}) => {
  const clients = [];
  const db = await open(t, name, {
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
    assert.deepStrictEqual(one.sync.sessions(), [{ node: near.db.nodeId, connections: 1, principals: ['bob'] }]);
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
    assert.deepStrictEqual(hub.sync.sessions(), [{ node: 'ann-phone', connections: 1, principals: ['ann'] }]);
  });

  it('should reach every feed of a node with a revoke, the one opened before another hello on the connection too', async (t) => {
    const app = await application(t, ['ann-1']);
    const hub = await open(t, 'hub');
    const { url } = await app.serve(hub, { unit: { scopes: '*', query: true } });
    const client = await connect(t, url, { token: 'ann-1' }, { retry: false });
    const link = createWrpcLink(client);
    const hello = () => link.call('syncom/hello', { node: 'phone', version: 1, scopes: ['design'], scoped: true });
    const follow = () => {
      const feed = { pages: [], ended: null };
      const onData = (page) => feed.pages.push(page);
      link.subscribe('syncom/changes', {}, { onData, onError: (error) => (feed.ended = error), onEnd: () => {} });
      return feed;
    };
    await hello();
    const first = follow();
    await waitUntil(() => first.pages.length === 1);
    await hello();
    await waitUntil(() => first.ended !== null);
    assert.ok(isRefusal(first.ended, 428, 'HELLO_FIRST'));
    const second = follow();
    await waitUntil(() => second.pages.length === 1);
    hub.sync.revoke('phone', ['design']);
    await waitUntil(() => hub.sync.hosted().length === 0);
    await hub.insert({ team: 'design', secret: 1 });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepStrictEqual([first.pages.length, second.pages.length], [1, 1]);
  });

  it('should keep no session of a socket that closed while its hello was answered', async (t) => {
    const app = await application(t, ['ann-1']);
    const hub = await open(t, 'hub');
    let answer = null;
    const { url } = await app.serve(hub, { unit: { scopes: () => new Promise((resolve) => (answer = resolve)) } });
    const client = await connect(t, url, { token: 'ann-1' }, { reconnect: false });
    const hello = { node: 'phone', version: 1, scopes: ['design'], scoped: true };
    const lost = assert.rejects(() => client.call('syncom/hello', hello));
    await waitUntil(() => answer !== null);
    client.close();
    await lost;
    await new Promise((resolve) => setTimeout(resolve, 30));
    answer(['design']);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepStrictEqual(hub.sync.sessions(), []);
  });

  it('should answer nothing of a user’s hello to the next user on the connection', async (t) => {
    const app = await application(t, ['ann-1', 'eve-1']);
    const hub = await open(t, 'hub');
    await hub.insert({ team: 'design', secret: 1 });
    // An application's own sign-in: another user takes the connection over.
    const account = {
      signIn: { access: 'public', handler: (context, { token }) => context.client.restoreSession(token) },
    };
    const { url } = await app.serve(hub, { units: { account } });
    const client = await connect(t, url, { token: 'ann-1' }, { credential: undefined });
    await client.call('syncom/hello', { node: 'phone', version: 1, scopes: ['design'], scoped: true });
    assert.strictEqual((await client.call('syncom/snapshot', { cursor: null })).cursor, null);
    assert.strictEqual(await client.call('account/signIn', { token: 'eve-1' }), true);
    await assert.rejects(() => client.call('syncom/snapshot', { cursor: null }), refusalOf(428, 'HELLO_FIRST'));
    assert.deepStrictEqual(hub.sync.sessions(), []);
  });

  it('should keep the scopes a user has still where it lost one, and end everything only where the server’s own policy says so', async (t) => {
    const app = await application(t, ['ann-1']);
    const hub = await open(t, 'hub');
    const member = new Map([['ann', new Set(['design', 'ops'])]]);
    const unit = { scopes: (principal) => [...member.get(principal.id)] };
    // The policy of the whole server reads `args.scopes` as an organization is named elsewhere; syncom's unit asks the
    // user's scopes itself, and takes the other half of the policy alone.
    const authorize = (context, principal, authz, args) =>
      (args?.scopes ?? []).every((name) => member.get(principal.id).has(name));
    const { url, rpc } = await app.serve(hub, {
      unit,
      auth: { revalidate: 0, authorize },
      wrap: (mounted) => ({ ...mounted, auth: { authorize: false } }),
    });
    const ann = await dialer(t, 'ann', url, { token: 'ann-1' }, { scopes: ['design', 'ops'] });
    await ann.db.sync.awaitInSync();
    member.get('ann').delete('design');
    await rpc.recheck({ subject: 'ann' });
    const lost = await hub.insert({ team: 'design', n: 1 });
    const kept = await hub.insert({ team: 'ops', n: 1 });
    await waitUntil(() => ann.db.hasRecord(kept));
    assert.strictEqual(ann.db.hasRecord(lost), false);
    assert.strictEqual(
      ann.errors.some((error) => error.code === 403),
      false,
    );
  });

  it('should tell a user nothing of a room while nobody can say what it may have, and follow its session in it again after', async (t) => {
    const app = await application(t, ['ann-1', 'bob-1']);
    const hub = await open(t, 'hub');
    let isDown = false;
    const scopes = ({ id }) => (isDown && id === 'ann' ? Promise.reject(new Error('down')) : ['design']);
    const { url, rpc } = await app.serve(hub, { unit: { scopes } });
    const ann = await dialer(t, 'ann', url, { token: 'ann-1' }, { scopes: ['design'] });
    const bob = await dialer(t, 'bob', url, { token: 'bob-1' }, { scopes: ['design'] });
    const [hers, his] = [inRoom(t, ann.db, 'design'), inRoom(t, bob.db, 'design')];
    const { nodeId } = bob.db;
    const undecided = () => hub.sync.sessions().filter((session) => session.undecided === 1).length;
    await his.set({ at: 1 });
    await hers.set({ at: 'ann' });
    await waitUntil(() => hers.get(nodeId)?.at === 1 && his.get(ann.db.nodeId) !== undefined);
    isDown = true;
    await rpc.recheck({ subject: 'ann' });
    await waitUntil(() => undecided() === 1);
    await his.set({ at: 2 });
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.deepStrictEqual([hers.get(nodeId).at, his.get(ann.db.nodeId)], [1, { at: 'ann' }]);
    isDown = false;
    await rpc.recheck({ subject: 'ann' });
    await waitUntil(() => hers.get(nodeId)?.at === 2);
    assert.strictEqual(undecided(), 0);
    // The room is the session's still: it goes with it.
    await rpc.revoke({ subject: 'ann' });
    await waitUntil(() => his.get(ann.db.nodeId) === undefined);
    await waitUntil(() => hers.get(nodeId) === undefined);
  });

  it('should hold over a real connection what is taken as a hello is answered, and end a blob on its way', async (t) => {
    const app = await application(t, ['ann-1']);
    const hub = await open(t, 'hub', {}, { plugins: [attachments()] });
    const { url } = await app.serve(hub, { unit: { scopes: async () => ['design', 'ops'] } });
    const client = await connect(t, url, { token: 'ann-1' });
    const link = createWrpcLink(client);
    const hello = (node) => link.call('syncom/hello', { node, version: 1, scopes: ['design', 'ops'], scoped: true });
    // Fifty nodes one after another, each one's hello and the word about it at once: what it has in the end is what is
    // left. A connection holds one node, so each says goodbye to the next.
    for (let i = 0; i < 50; i++) {
      const node = `phone-${i}`;
      await Promise.all([hello(node), hub.sync.revoke(node, ['design'])]);
      const { granted, revoked } = await hello(node);
      assert.deepStrictEqual([granted, revoked], [['ops'], ['design']]);
      assert.deepStrictEqual(await link.call('syncom/bye', { node }), { left: true });
    }
    const id = await hub.insert({ team: 'design', secret: true });
    const bytes = new Uint8Array(24 * 1024 * 1024).fill(7);
    const { digest } = await hub.attachments.put(id, 'plan', bytes);
    await hello('tablet');
    const { records } = await link.call('syncom/snapshot', {});
    assert.strictEqual(records?.length ?? 1, 1);
    const { id: stream, size } = await link.call('syncom/blob', { digest, sid: id, name: 'plan' });
    let read = 0;
    let revoking = null;
    const reading = async () => {
      for await (const chunk of link.stream(stream)) {
        read += chunk.length;
        revoking ??= hub.sync.revoke('tablet', ['design']);
      }
    };
    await assert.rejects(reading, (error) => Number.isInteger(error.code));
    await revoking;
    assert.ok(read < size / 2, `${read} of ${size} bytes`);
    await assert.rejects(link.call('syncom/blob', { digest, sid: id, name: 'plan' }), { code: 404 });
    // Its socket stands, and it reads what it may have still.
    const kept = await hub.insert({ team: 'ops', n: 1 });
    const page = await link.call('syncom/snapshot', {});
    const sids = [];
    if (page.records === undefined) {
      let text = '';
      for await (const chunk of link.stream(page.id)) text += new TextDecoder().decode(chunk);
      for (const line of text.trim().split('\n')) sids.push(JSON.parse(line).sid);
    } else for (const { sid } of page.records) sids.push(sid);
    assert.deepStrictEqual(sids, [kept]);
  });

  it('should give a node over a real connection what was taken from it, and what its user may have again, without another', async (t) => {
    const app = await application(t, ['ann-1']);
    const hub = await open(t, 'hub');
    let member = ['design', 'ops'];
    const { url, rpc } = await app.serve(hub, { unit: { scopes: () => member } });
    const ann = await dialer(t, 'ann', url, { token: 'ann-1' }, { scopes: ['design', 'ops'] });
    const logo = await hub.insert({ team: 'design', n: 1 });
    await waitUntil(() => ann.db.hasRecord(logo));
    await hub.sync.revoke(ann.db.nodeId, ['design']);
    await waitUntil(() => !ann.db.hasRecord(logo));
    assert.deepStrictEqual(await hub.sync.unrevoke(ann.db.nodeId, ['design']), ['design']);
    await waitUntil(() => ann.db.hasRecord(logo));
    member = ['ops'];
    await rpc.recheck({ subject: 'ann' });
    await waitUntil(() => !ann.db.hasRecord(logo));
    await ann.db.sync.awaitInSync();
    member = ['design', 'ops'];
    await rpc.recheck({ subject: 'ann' });
    await waitUntil(() => ann.db.hasRecord(logo));
    assert.strictEqual(ann.clients.length, 1, 'one connection all along');
  });

  it('should hold a hub in one thread to what is said of a user in another: scopes taken, then signed out', async (t) => {
    const store = new wrpc.MemorySessionStore();
    await store.set('ann-1', { id: 'ann', scopes: ['design', 'ops'] }, { subject: 'ann' });
    await store.set('root-1', { id: 'root', scopes: [] }, { subject: 'root' });
    const ports = await freePorts(2);
    const web = {
      file: path.join(__dirname, 'utils', 'auth-thread.js'),
      size: 2,
      listen: { ports, host: '127.0.0.1' },
    };
    const threads = createWorkers({ web }, { sessions: store, logger: false });
    t.after(() => threads.close());
    await threads.start();
    const [near, far] = ports.map((port) => `ws://127.0.0.1:${port}/api`);
    const here = await connect(t, near, { token: 'root-1' });
    const there = await connect(t, far, { token: 'root-1' });
    const ann = await dialer(t, 'ann', near, { token: 'ann-1' }, { scopes: ['design', 'ops'] });
    const plan = await here.call('admin/insert', { team: 'design', n: 1 });
    await waitUntil(() => ann.db.hasRecord(plan));
    // The team left, said in the other thread: what the node had of it goes, and it is sent no more of it.
    await there.call('admin/change', { token: 'ann-1', state: { id: 'ann', scopes: ['ops'] } });
    await there.call('admin/recheck', { subject: 'ann' });
    await waitUntil(() => !ann.db.hasRecord(plan));
    const lost = await here.call('admin/insert', { team: 'design', n: 2 });
    const kept = await here.call('admin/insert', { team: 'ops', n: 2 });
    await waitUntil(() => ann.db.hasRecord(kept));
    assert.strictEqual(ann.db.hasRecord(lost), false);
    assert.deepStrictEqual(await here.call('admin/hosted', {}), [['ann']]);
    assert.deepStrictEqual(await there.call('admin/hosted', {}), []);
    // Signed out everywhere, there too.
    await there.call('admin/revoke', { subject: 'ann' });
    await waitUntil(async () => (await here.call('admin/hosted', {})).length === 0);
    const after = await here.call('admin/insert', { team: 'ops', n: 3 });
    await assert.rejects(() => waitUntil(() => ann.db.hasRecord(after), { timeout: 200 }));
  });

  it('should refuse at hello a user who may have nothing, and grant another what it may of what it asked for', async (t) => {
    const app = await application(t, ['ann-1', 'eve-1']);
    const hub = await open(t, 'hub');
    const seen = [];
    const scopes = (principal, hello) => {
      seen.push([principal.id, hello.scopes]);
      return principal.id === 'ann' ? ['design'] : null;
    };
    const { url } = await app.serve(hub, { unit: { scopes } });
    const hello = { node: 'phone', version: 1, scopes: ['design', 'ops'], scoped: true };
    const ann = await connect(t, url, { token: 'ann-1' });
    assert.deepStrictEqual((await ann.call('syncom/hello', hello)).granted, ['design']);
    const eve = await connect(t, url, { token: 'eve-1' });
    await assert.rejects(() => eve.call('syncom/hello', hello), refusalOf(403, 'UNAUTHORIZED'));
    assert.deepStrictEqual(seen, [
      ['ann', ['design', 'ops']],
      ['eve', ['design', 'ops']],
    ]);
  });
});
