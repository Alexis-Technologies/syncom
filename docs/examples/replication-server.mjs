// The syncom server replication page (docs/guide/replication-server.md) shows the regions of this file.
// tests/package/docs-examples.test.js runs it from an empty temporary directory.
import assert from 'node:assert/strict';
import { settle, waitUntil } from '@alexify/syncom/testing';

const schema = { entities: { Task: { index: ['done'] } } };

// #region host
// server.mjs
import { MemorySessionStore, Server, defineRouter } from '@alexify/wrpc';
import { bearerTransport } from '@alexify/wrpc/auth';
import { createDatabase } from '@alexify/syncom/all';

const server = await createDatabase({ path: 'server', schema });

const router = defineRouter({
  // Devices may edit tasks but not delete them: the server's own code does that.
  syncom: server.sync.unit({ authorizeWrite: ({ op }) => op.type !== 'delete' }),
});
// Your sign-in writes a session per device. In production keep them in a store every server shares.
const store = new MemorySessionStore();
await store.set('ada-laptop', { id: 'ada' });
const http = new Server({
  router,
  sessions: { store, transport: bearerTransport() },
  auth: true, // no session, no replication: 401 before syncom is asked anything
  host: '127.0.0.1',
  port: 8200,
  protocol: 'http',
});
await http.listen();
// #endregion host

// #region dial
// laptop.mjs
import { WrpcClient } from '@alexify/wrpc';
import { createWrpcLink } from '@alexify/syncom/wrpc';

// A client signed in with `token`, that asks again while the server cannot answer.
const signedIn = (token) => ({ headers: { authorization: `Bearer ${token}` }, retry: { attempts: Infinity } });

const laptop = await createDatabase({
  path: 'laptop',
  schema,
  sync: {
    connect: async (node) => createWrpcLink(await WrpcClient.connect(node.url, signedIn('ada-laptop'))),
  },
});
if (laptop.sync.listNodes().length === 0) {
  await laptop.sync.addNode({ url: 'ws://127.0.0.1:8200/api' });
}
await laptop.sync.awaitInitialReplication();
// #endregion dial

// #region both-ways
const fromLaptop = await laptop.Task.insert({ title: 'Written on the laptop', done: false });
const fromServer = await server.Task.insert({ title: 'Written on the server', done: false });
await laptop.sync.awaitDocumentPushed(fromLaptop.sid);
// #endregion both-ways
await settle([server, laptop], { timeout: 10_000 });
assert.deepEqual(await server.Task.get(fromLaptop.sid), { title: 'Written on the laptop', done: false, $type: 'Task' });
assert.deepEqual(await laptop.Task.get(fromServer.sid), { title: 'Written on the server', done: false, $type: 'Task' });

// #region write-rule
laptop.sync.on('error', (error) => {
  if (error.code === 'ALX_ERR_WRITE_REFUSED') console.log(error.message);
  // ws://127.0.0.1:8200/api refused <op> on <sid>; reverted to what it holds
});
await laptop.Task.delete(fromServer.sid);
// #endregion write-rule
const refusedWrite = await laptop.sync.toPromise('error');
assert.equal(refusedWrite.code, 'ALX_ERR_WRITE_REFUSED');
await waitUntil(async () => (await laptop.Task.get(fromServer.sid)) !== null);
assert.deepEqual(await laptop.Task.get(fromServer.sid), { title: 'Written on the server', done: false, $type: 'Task' });
assert.notEqual(await server.Task.get(fromServer.sid), null);

// #region refused
const stranger = await createDatabase({
  path: 'stranger',
  schema,
  sync: { connect: async (node) => createWrpcLink(await WrpcClient.connect(node.url, signedIn('guess'))) },
});
stranger.sync.on('error', (error) => console.log(error.code, error.message)); // 401 Unauthenticated
await stranger.sync.addNode({ url: 'ws://127.0.0.1:8200/api' });
// #endregion refused
const refused = await stranger.sync.toPromise('error');
assert.equal(refused.code, 401);
assert.match(refused.message, /Unauthenticated/);
await waitUntil(() => stranger.sync.peers()[0]?.lastError?.code === 401);
assert.equal(await stranger.Task.get(fromServer.sid), null);
await stranger.close();

// #region hello-event
server.sync.on('hello', ({ node, principal }) => console.log('greeted', node, 'of', principal.id));
console.log(server.sync.hosted()); // [ { node: <the laptop's id>, scopes: [ '*' ], since: …, cursor: … } ]
// #endregion hello-event
assert.equal(server.sync.hosted().length, 1);
assert.equal(server.sync.hosted()[0].node, laptop.nodeId);

// #region restart
await laptop.close();
const again = await createDatabase({
  path: 'laptop',
  schema,
  sync: { connect: async (node) => createWrpcLink(await WrpcClient.connect(node.url, signedIn('ada-laptop'))) },
});
console.log(again.sync.listNodes().map((node) => node.url)); // [ 'ws://127.0.0.1:8200/api' ]: kept on disk
// #endregion restart
assert.deepEqual(
  again.sync.listNodes().map((node) => node.url),
  ['ws://127.0.0.1:8200/api'],
);
await again.sync.awaitInitialReplication();
assert.notEqual(await again.Task.get(fromServer.sid), null);

await again.close();
await server.close();
await http.close();
