// docs-examples: web-locks (the worker leads through navigator.locks)
// The SharedWorker page (docs/guide/storage-shared-worker.md, "Share one connection with the tabs") shows the regions
// of this file: a server, a SharedWorker with the database, and its tabs, run in one Node.js process. fake-indexeddb
// stands in for the browser's IndexedDB, and `self` and `sharedWorker()` below for a worker's scope and for
// `new SharedWorker(url)`; everything else is what a browser runs. The server listens on port 8234.
// tests/package/docs-examples.test.js runs it from an empty temporary directory.
import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { waitUntil } from '@alexify/syncom/testing';

// What a worker's global scope is to wrpc's proxy: somewhere a page's `wrpc:connect` arrives, with the page's port.
const listeners = [];
globalThis.self = {
  addEventListener: (type, listener) => type === 'message' && listeners.push(listener),
  location: { protocol: 'http:', host: '127.0.0.1:8234' },
};
const sharedWorker = () => ({
  postMessage: (data, ports) => {
    for (const listener of listeners) listener({ data, ports });
  },
});

// #region server
import { Server, defineRouter } from '@alexify/wrpc';
import { createDatabase } from '@alexify/syncom/all';

const schema = { entities: { Task: {} } };
const server = await createDatabase({ path: 'server', schema });
const router = defineRouter({
  syncom: server.sync.unit({ access: 'public' }),
  team: { list: { access: 'public', handler: async () => ['ada', 'bob'] } }, // your app's own procedures
});
const http = new Server({ router, host: '127.0.0.1', port: 8234, protocol: 'http' });
await http.listen();
// #endregion server
await server.Task.insert({ title: 'Written on the server' });

// #region worker
// shared-worker.js, with the import of createDatabase and the schema from above
import { WrpcClient } from '@alexify/wrpc';
import { WrpcClientProxy } from '@alexify/wrpc/worker';
import { createRouterHost, defineRouter as defineWorkerRouter } from '@alexify/wrpc/worker/router';
import { idbEngine } from '@alexify/syncom/idb';
import { openShared, PROCEDURES } from '@alexify/syncom/shared';
import { createWrpcLink } from '@alexify/syncom/wrpc';

const SERVER = 'ws://127.0.0.1:8234/api';
// There at once, connected when the server answers: the worker starts offline too.
const client = WrpcClient.start(SERVER, { retry: { attempts: Infinity } });

const store = idbEngine({ name: 'board' });
const opening = openShared({
  createDatabase,
  engine: store,
  path: 'board',
  schema,
  election: { locks: navigator.locks }, // a newer worker waits until this one lets go
  sync: { connect: () => createWrpcLink(client, { keepOpen: true }) }, // the client is the tabs' too
});
const serving = (async () => {
  const shared = await opening;
  await shared.waitForLeadership();
  if (shared.sync.listNodes().length === 0) await shared.sync.addNode({ url: SERVER });
  return shared.serve(); // the leader's writers, by name
})();

// Every procedure a tab may call: one that comes before the database is open waits for it.
const writers = {};
for (const name of PROCEDURES) {
  writers[name] = { handler: async (context, call) => (await serving)[name].handler(context, call) };
}
// No `await` before this line: a tab that connects while nobody listens is not heard.
const proxy = new WrpcClientProxy({
  client,
  router: createRouterHost(defineWorkerRouter({ 'syncom-db': writers }), { trust: 'port' }),
});
// #endregion worker

// #region tab
// app.js, in every tab, with the imports of createDatabase, idbEngine and openShared and the schema from above
import { connect } from '@alexify/wrpc';
import { ClientEventTransport } from '@alexify/wrpc/worker';
import { createSharedChannel } from '@alexify/syncom/wrpc';

const worker = sharedWorker(); // in a browser: new SharedWorker(new URL('./shared-worker.js', import.meta.url), { type: 'module' })
const page = await connect('worker://board', { transport: ClientEventTransport, worker });

const engine = idbEngine({ name: 'board' }); // the tab reads IndexedDB itself
const board = await openShared({
  createDatabase,
  engine,
  path: 'board',
  schema,
  election: { follower: true }, // a tab never leads: the worker does
  channel: () => createSharedChannel(page, { keepOpen: true }), // the client is your app's too
});

const id = await board.collection('Task').insert({ title: 'Written in a tab' }); // the worker writes and syncs it
await page.load('team');
console.log(await page.api.team.list()); // [ 'ada', 'bob' ]   the server's answer, over the worker's connection
// #endregion tab
await waitUntil(() => server.hasRecord(id), { timeout: 10_000 });
assert.deepEqual(await server.get(id), { title: 'Written in a tab', $type: 'Task' });
await waitUntil(async () => (await board.collection('Task').count({})) === 2, { timeout: 10_000 });

// Another tab, whose writes are given a tenth of a second: one that takes longer is tried again, lands once, and the
// client that carried it goes on.
const hasty = await connect('worker://board', {
  transport: ClientEventTransport,
  worker: sharedWorker(),
});
const hurried = {
  call: (method, args, options) => hasty.call(method, args, { ...options, timeout: 100 }),
  close: () => hasty.close(),
};
const otherEngine = idbEngine({ name: 'board' });
const other = await openShared({
  createDatabase,
  engine: otherEngine,
  path: 'board',
  schema,
  election: { follower: true },
  channel: () => createSharedChannel(hurried, { keepOpen: true }),
});
const shared = await opening;
let release = null;
const busy = shared.transact(() => new Promise((resolve) => (release = resolve))); // the leader's queue is held
const writing = other.collection('Task').insert({ title: 'Written past its timeout' });
await waitUntil(() => other.stats().retried > 0, { timeout: 10_000 });
release();
await busy;
const late = await writing;
await hasty.load('team');
assert.deepEqual(await hasty.api.team.list(), ['ada', 'bob'], 'after a write that failed');
assert.deepEqual((await shared.get(late)).title, 'Written past its timeout');
assert.equal(await shared.collection('Task').count({}), 3, 'and landed once');
await other.close();
assert.deepEqual(await hasty.api.team.list(), ['ada', 'bob'], 'after its database is closed');

assert.equal(http.rpc.clients.size, 1, 'the server sees one connection');
assert.equal(proxy.pages, 2);

// #region close
// When a tab is done: its database first, then the engine and the client, which are yours.
await board.close();
await engine.close();
await page.close();
// #endregion close
await otherEngine.close();
await hasty.close();
await shared.close();
await store.close();
proxy.close();
await client.close();
await server.close();
await http.close();
delete globalThis.self;
