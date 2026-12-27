// The syncom server replication page (docs/guide/replication-server.md) shows the regions of this file: users behind
// the nodes, and a hub that signs them in between them and the center. Its servers listen on ports 8210 and 8211.
// tests/package/docs-examples.test.js runs it from an empty temporary directory.
import assert from 'node:assert/strict';
import { MemorySessionStore, Server, WrpcClient, defineRouter } from '@alexify/wrpc';
import { bearerTransport } from '@alexify/wrpc/auth';
import { createDatabase } from '@alexify/syncom/all';
import { createWrpcLink } from '@alexify/syncom/wrpc';
import { waitUntil } from '@alexify/syncom/testing';

const schema = { entities: { Task: {} } };
const scope = (sid, task) => task.board ?? '*';
// A wrpc server for `unit`, whose callers are the sessions of `accounts`: a token, and whose it is.
const listen = async (port, unit, accounts) => {
  const store = new MemorySessionStore();
  for (const [token, id] of Object.entries(accounts)) await store.set(token, { id }, { subject: id });
  const http = new Server({
    router: defineRouter({ syncom: unit }),
    sessions: { store, transport: bearerTransport() },
    auth: true,
    host: '127.0.0.1',
    port,
    protocol: 'http',
  });
  await http.listen();
  return http;
};
const dial = (tokenOf) => async (node) =>
  createWrpcLink(
    await WrpcClient.connect(node.url, {
      headers: () => ({ authorization: `Bearer ${tokenOf()}` }),
      retry: { attempts: Infinity },
    }),
  );

// #region center
// The office hub signs in to the cloud as a service; the cloud never meets the office's users.
const office = await createDatabase({ path: 'office', schema, sync: { scope, connect: dial(() => 'office-key') } });
const cloud = await createDatabase({ path: 'cloud', schema, sync: { scope } });
const cloudUnit = cloud.sync.unit({
  scopes: (principal) => (principal.id === 'office' ? ['*'] : []),
  prove: true, // a node shows the key its id is before anything is taken from it
  relays: [office.nodeId], // and this one may hand over what other nodes wrote
});
const center = await listen(8210, cloudUnit, { 'office-key': 'office' });
await office.sync.addNode({ url: 'ws://127.0.0.1:8210/api' });
// #endregion center

// #region users
// The office hub knows its users: what each may have, whose each device is, and who wrote what.
const boards = { ada: ['design', 'web'], eve: ['design'] };
const officeUnit = office.sync.unit({ scopes: (principal) => boards[principal.id] });
const edge = await listen(8211, officeUnit, { 'ada-token': 'ada', 'eve-token': 'eve' });

let token = 'ada-token'; // what the sign-in on this laptop left
const laptop = await createDatabase({
  path: 'laptop',
  schema,
  actor: () => 'ada', // the author every write names; the hub holds it to the signed-in user
  sync: { scope, connect: dial(() => token) },
});
await laptop.sync.addNode({ url: 'ws://127.0.0.1:8211/api' });
const logo = await laptop.Task.insert({ title: 'Draw the logo', board: 'design' });
// #endregion users
await waitUntil(async () => (await cloud.Task.get(logo.sid)) !== null);
const [{ op }] = cloud.log.entriesOf(logo.sid);
assert.deepEqual([op.origin, op.actor], [laptop.nodeId, 'ada']);
assert.deepEqual(office.sync.sessions(), [{ node: laptop.nodeId, connections: 1, principals: ['ada'] }]);

// #region reauthorize
// Ada leaves the web team: this hub asks `scopes` about her again now, not within a minute.
boards.ada = ['design'];
office.sync.reauthorize(({ principal }) => principal.id === 'ada');
// #endregion reauthorize
await waitUntil(() => laptop.sync.peers()[0].granted?.length === 1);
assert.deepEqual(laptop.sync.peers()[0].granted, ['design']);

// #region claimed
// Eve signs in on the same laptop, over Ada's database.
laptop.sync.on('error', (error) => {
  if (error.details?.check === 'NODE_CLAIMED') console.log('this database is another user’s');
});
// #endregion claimed
const claimed = [];
laptop.sync.on('error', (error) => claimed.push(error.details?.check));
token = 'eve-token';
await laptop.sync.enableNode('ws://127.0.0.1:8211/api', false);
await laptop.sync.enableNode('ws://127.0.0.1:8211/api', true);
await waitUntil(() => claimed.includes('NODE_CLAIMED'));

// #region release
// On the hub: the laptop, its database with it, is Eve's from now on.
await office.sync.release(laptop.nodeId);
// #endregion release
await laptop.sync.sync();
await waitUntil(() => office.sync.sessions()[0]?.principals?.[0] === 'eve');

await laptop.close();
await office.close();
await cloud.close();
await edge.close();
await center.close();
