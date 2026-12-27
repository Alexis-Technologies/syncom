// The Hosting a node page (docs/guide/server.md) shows the regions of this file.
// tests/package/docs-examples.test.js runs it from an empty temporary directory.
import assert from 'node:assert/strict';
import { MemorySessionStore, Server, WrpcClient, defineRouter } from '@alexify/wrpc';
import { bearerTransport } from '@alexify/wrpc/auth';
import { createWrpcLink } from '@alexify/syncom/wrpc';

const wait = async (check) => {
  for (let i = 0; i < 250 && !(await check()); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(await check());
};

// #region open
import { createDatabase } from '@alexify/syncom/all';

const server = await createDatabase({
  path: 'server',
  schema: { entities: { Task: { index: ['done'] } } },
});
// #endregion open

// #region sessions
// One session per device, written by your own sign-in flow; every server of yours shares the store.
const store = new MemorySessionStore();
await store.set('laptop-secret', { id: 'ada' });
await store.set('reports-secret', { id: 'reports' });
const sessions = { store, transport: bearerTransport() }; // `Authorization: Bearer laptop-secret`
// #endregion sessions

// #region rules
// Clients add and edit tasks; only the server deletes them.
const authorizeWrite = ({ op }) => op.type !== 'delete';
// #endregion rules

// #region limits
const limits = { opsPerPush: 500, bytesPerPush: 1 << 20, opsPerSecond: 200 };
// #endregion limits

// #region mount
const router = defineRouter({
  syncom: server.sync.unit({ authorizeWrite, limits, query: true }),
});
// `auth`: every call is a signed-in user's, or refused with 401 before syncom is asked anything.
const http = new Server({ router, sessions, auth: true, host: '127.0.0.1', port: 8300, protocol: 'http' });
await http.listen();
// #endregion mount

const hellos = [];
const refusals = [];
// #region observe
server.sync.on('hello', ({ node, principal, scopes }) => hellos.push({ node, user: principal.id, scopes }));
server.sync.on('refused', ({ node, reason, count }) => refusals.push({ node, reason, count }));
// #endregion observe

// #region dial
const signedIn = (token) => ({ headers: { authorization: `Bearer ${token}` }, retry: { attempts: Infinity } });

const laptop = await createDatabase({
  path: 'laptop',
  schema: { entities: { Task: { index: ['done'] } } },
  sync: {
    connect: async (node) => createWrpcLink(await WrpcClient.connect(node.url, signedIn('laptop-secret'))),
  },
});
await laptop.sync.addNode({ url: 'ws://127.0.0.1:8300/api' });
await laptop.sync.awaitInSync();
// #endregion dial
assert.equal(hellos.length, 1);
assert.equal(hellos[0].node, laptop.nodeId);
assert.deepEqual(hellos[0].scopes, ['*']);
assert.equal(hellos[0].user, 'ada');

// A device without a session is refused at hello.
const stranger = await createDatabase({
  path: 'stranger',
  sync: { connect: async (node) => createWrpcLink(await WrpcClient.connect(node.url, signedIn('guess'))) },
});
const strangerErrors = [];
stranger.sync.on('error', (error) => strangerErrors.push(error));
await stranger.sync.addNode({ url: 'ws://127.0.0.1:8300/api' });
await wait(() => strangerErrors.length > 0);
assert.equal(strangerErrors[0].code, 401);
assert.equal(stranger.sync.peers()[0].lastError.code, 401);
await stranger.close();

const task = await server.Task.insert({ title: 'Review the release notes', done: false });
await wait(async () => (await laptop.Task.get(task.sid)) !== null);
assert.equal((await laptop.Task.get(task.sid)).title, 'Review the release notes');

// #region refused
laptop.sync.on('error', (error) => {
  if (error.code === 'ALX_ERR_WRITE_REFUSED') console.log(`${error.sid}: the server kept it`);
});
await laptop.Task.delete(task.sid);
// ...a moment later, once the server answered the push:
// <sid>: the server kept it
// #endregion refused
const refused = await laptop.sync.toPromise('error');
assert.equal(refused.code, 'ALX_ERR_WRITE_REFUSED');
assert.equal(refused.sid, task.sid);
await wait(async () => (await laptop.Task.get(task.sid)) !== null);
assert.equal((await laptop.Task.get(task.sid)).title, 'Review the release notes');
assert.equal((await server.Task.get(task.sid)).title, 'Review the release notes');
assert.ok(refusals.some((event) => event.reason === 'rule' && event.node === laptop.nodeId));

// An update passes the rule and lands on the server.
await laptop.Task.update(task.sid, { done: true });
await laptop.sync.awaitInSync();
await wait(async () => (await server.Task.get(task.sid)).done === true);
assert.equal((await server.Task.get(task.sid)).done, true);

await server.Task.insert({ title: 'Plan the sprint', done: false });

// #region thin
// reports.mjs: a script that keeps no database of its own
const client = await WrpcClient.connect('http://127.0.0.1:8300/api', {
  transport: 'http',
  headers: { authorization: 'Bearer reports-secret' },
});
const hello = { node: 'reports-1' };
const { rows } = await client.call('syncom/query', {
  hello,
  entity: 'Task',
  query: { done: false },
  order: ['title'],
  limit: 50,
});
const { count } = await client.call('syncom/count', { hello, entity: 'Task', query: { done: true } });
console.log(
  rows.map((row) => row.title),
  count,
); // [ 'Plan the sprint' ] 1
// #endregion thin
assert.deepEqual(
  rows.map((row) => row.title),
  ['Plan the sprint'],
);
assert.equal(count, 1);
const nobody = await WrpcClient.connect('http://127.0.0.1:8300/api', { transport: 'http' });
await assert.rejects(
  () => nobody.call('syncom/query', { hello: { node: 'x' }, entity: 'Task' }),
  (error) => error.code === 401,
);
nobody.close();
await assert.rejects(
  () => client.call('syncom/query', { hello, entity: 'Task', query: { title: { $regex: '^Plan' } } }),
  (error) => error.code === 400,
);
client.close();

// #region mirror
// A read-only mirror: peers read its feed and snapshots, and every push is refused (403).
const mirror = server.sync.unit({ allow: { push: false } });
// #endregion mirror
assert.equal(typeof mirror.push.handler, 'function');

// #region hook
// A window per procedure, a count per user in it; the limit rides on the unit's procedures. Over HTTP every
// request is a client of its own, so the count is the user's, or the address's where nobody signed in.
const windows = new Map();
const rateLimit = (context) => {
  const config = context.procedure.meta?.rateLimit;
  if (!config) return;
  const now = Date.now();
  let open = windows.get(context.procedure);
  if (!open || now - open.start >= config.windowMs) {
    // A new window drops the old counts, so the table never outgrows one window.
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

const limited = defineRouter(
  {
    syncom: server.sync.unit({ meta: { rateLimit: { limit: 200, windowMs: 1000 } } }),
  },
  { hooks: { onRequest: rateLimit } },
);
// #endregion hook
assert.ok(limited);
const fakeProcedure = { meta: { rateLimit: { limit: 2, windowMs: 1000 } } };
// Two requests of one address, each a client of its own, as HTTP makes them; then another address.
const request = (remoteAddress) => ({ client: { meta: { remoteAddress } }, procedure: fakeProcedure });
rateLimit(request('10.0.0.1'));
rateLimit(request('10.0.0.1'));
assert.throws(() => rateLimit(request('10.0.0.1')), { code: 429 });
rateLimit(request('10.0.0.2'));

const hosted = server.sync.hosted();
assert.equal(hosted.length, 1);
assert.equal(hosted[0].node, laptop.nodeId);

await laptop.close();
await http.close();
await server.close();
