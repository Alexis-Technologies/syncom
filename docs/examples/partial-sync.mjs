// The Partial sync page (docs/guide/partial-sync.md) shows the regions of this file. Its server listens on port 8218.
// tests/package/docs-examples.test.js runs it from an empty temporary directory.
import assert from 'node:assert/strict';
import { waitUntil } from '@alexify/syncom/testing';

// #region scope
const schema = { entities: { Task: { index: ['board'] } } };

// A record's scope, read from its data. Every node uses the same function.
const scope = (sid, data) => data.board ?? '*';
// #endregion scope

// #region authorize
// Which boards each user may read AND write: here a table, in your app a query of its members.
const boards = { ada: ['design', 'web'], bob: ['mobile'], reports: ['*'] };

// Asked with the signed-in user at every hello, and again while the node stays connected.
const scopes = (user) => boards[user.id];
// #endregion authorize

// #region nodes
import { createDatabase } from '@alexify/syncom/all';
import { createWrpcLink } from '@alexify/syncom/wrpc';
import { MemorySessionStore, Server, WrpcClient, defineRouter } from '@alexify/wrpc';
import { bearerTransport } from '@alexify/wrpc/auth';

// Your sign-in writes a session per device; here each token is the user's name.
const store = new MemorySessionStore();
for (const id of Object.keys(boards)) await store.set(id, { id });

// The server hosts its unit on a wrpc server that knows its users, with the scopes above.
const server = await createDatabase({ path: 'server', schema, sync: { scope } });
const router = defineRouter({ syncom: server.sync.unit({ scopes }) });
const sessions = { store, transport: bearerTransport() };
const http = new Server({ router, sessions, auth: true, host: '127.0.0.1', port: 8218, protocol: 'http' });
await http.listen();

// Every node scopes records with the same function, and dials as its signed-in user.
const open = (name, token) => {
  const signedIn = { headers: { authorization: `Bearer ${token}` }, retry: { attempts: Infinity } };
  const connect = async (node) => createWrpcLink(await WrpcClient.connect(node.url, signedIn));
  return createDatabase({ path: name, schema, sync: { scope, connect } });
};
const laptop = await open('laptop', 'ada');
const phone = await open('phone', 'bob');
const reports = await open('reports', 'reports');
const tablet = await open('tablet', 'bob');
const url = 'ws://127.0.0.1:8218/api'; // the server's endpoint, as the nodes dial it
// #endregion nodes

// #region dial
await laptop.sync.addNode({ url }); // everything Ada may have
await phone.sync.addNode({ url, scopes: ['mobile'] }); // this board alone, whatever else Bob may have
await laptop.sync.awaitInitialReplication();
await phone.sync.awaitInitialReplication();
// #endregion dial

// #region boards
const logo = await server.Task.insert({ title: 'Draw the logo', board: 'design', done: false });
const landing = await server.Task.insert({ title: 'Ship the landing page', board: 'web', done: false });
const login = await server.Task.insert({ title: 'Fix the login screen', board: 'mobile', done: false });
const retro = await server.Task.insert({ title: 'Book the retro', done: false }); // no board: global
// #endregion boards
await waitUntil(async () => (await laptop.Task.get(retro.sid)) !== null && (await phone.Task.get(retro.sid)) !== null);

// #region read
console.log((await laptop.Task.select({}).order('title').fetch()).map((task) => task.title));
// [ 'Book the retro', 'Draw the logo', 'Ship the landing page' ]
console.log((await phone.Task.select({}).order('title').fetch()).map((task) => task.title));
// [ 'Book the retro', 'Fix the login screen' ]
// #endregion read
assert.deepEqual(
  (await laptop.Task.select({}).order('title').fetch()).map((task) => task.title),
  ['Book the retro', 'Draw the logo', 'Ship the landing page'],
);
assert.deepEqual(
  (await phone.Task.select({}).order('title').fetch()).map((task) => task.title),
  ['Book the retro', 'Fix the login screen'],
);
assert.equal(await laptop.Task.get(login.sid), null);

// #region refused
await tablet.sync.addNode({ url, scopes: ['mobile', 'design'] }); // Bob is not on the design team
await tablet.sync.awaitInitialReplication();
console.log(tablet.sync.peers()[0].granted); // [ 'mobile' ]
// #endregion refused
assert.deepEqual(tablet.sync.peers()[0].granted, ['mobile']);
assert.equal(await tablet.Task.count({}), 2);
assert.equal(await tablet.Task.get(logo.sid), null);

// #region widen
boards.bob.push('web'); // on the server

await phone.sync.awaitInSync();
await phone.sync.removeNode(url);
await phone.sync.addNode({ url, scopes: ['mobile', 'web'] });
await phone.sync.awaitInSync();
console.log((await phone.Task.get(landing.sid)).title); // Ship the landing page
// #endregion widen
assert.equal((await phone.Task.get(landing.sid)).title, 'Ship the landing page');
assert.equal(await phone.Task.get(logo.sid), null);

// #region pull
await reports.sync.addNode({ url, direction: 'pull' });
await reports.sync.awaitInitialReplication();
console.log(await reports.Task.count({})); // 4: every board, and nothing of its own goes back
// #endregion pull
assert.equal(await reports.Task.count({}), 4);
const local = await reports.Task.insert({ title: 'A note that stays here', done: false });
await reports.sync.awaitInSync();
assert.equal(await server.Task.get(local.sid), null);

// #region revoke
// On the laptop: the host's word arrives as an error event.
laptop.sync.on('error', (error) => {
  if (error.code === 'ALX_ERR_REVOKED') console.log('lost', error.scopes); // lost [ 'design' ]
});

// On the server: Ada left the design team. Her connections, on every server, are asked about again now.
boards.ada = ['web'];
await http.rpc.recheck({ subject: 'ada' });
// #endregion revoke
await waitUntil(async () => (await laptop.Task.get(logo.sid)) === null);

// #region forgotten
console.log(await laptop.Task.get(logo.sid)); // null: forgotten here, still on the server
console.log(laptop.sync.peers()[0].granted); // [ 'web' ]
// #endregion forgotten
assert.equal(await laptop.Task.get(logo.sid), null);
assert.notEqual(await server.Task.get(logo.sid), null);
assert.deepEqual(laptop.sync.peers()[0].granted, ['web']);
assert.equal((await laptop.Task.get(landing.sid)).title, 'Ship the landing page');
// The feed is open again under what is left: a new web task still arrives.
const lateLogo = await server.Task.insert({ title: 'Redraw the logo', board: 'design', done: false });
const later = await server.Task.insert({ title: 'Write the web copy', board: 'web', done: false });
await waitUntil(async () => (await laptop.Task.get(later.sid)) !== null);
assert.equal(await laptop.Task.get(lateLogo.sid), null);
assert.deepEqual(await laptop.Task.get(retro.sid), { title: 'Book the retro', done: false, $type: 'Task' });

// #region last
// Bob's phone is stolen: whoever holds it, and whatever Bob may have, this node gets no board.
await server.sync.revoke(phone.nodeId, ['*']);
// #endregion last
await waitUntil(async () => (await phone.Task.get(login.sid)) === null);
assert.deepEqual(phone.sync.listNodes()[0].granted, []);
// Its feed stays open on the global records: a new global task arrives, a new mobile one does not.
const lateLogin = await server.Task.insert({ title: 'Test the login again', board: 'mobile', done: false });
const standup = await server.Task.insert({ title: 'Move the standup', done: false });
await waitUntil(async () => (await phone.Task.get(standup.sid)) !== null);
assert.equal(await phone.Task.get(lateLogin.sid), null);
assert.equal(phone.sync.peers()[0].terminal, false);

// #region found
// The phone is found: it has again what Bob may have, and fetches it anew.
const back = await server.sync.unrevoke(phone.nodeId, ['*']);
console.log(back); // [ '*' ]
// #endregion found
assert.deepEqual(back, ['*']);
await waitUntil(async () => (await phone.Task.get(lateLogin.sid)) !== null);
assert.equal(phone.sync.listNodes()[0].granted, undefined);

await tablet.close();
await reports.close();
await phone.close();
await laptop.close();
await server.close();
await http.close();
