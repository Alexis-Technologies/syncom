// The Leader election page (docs/guide/leader-election.md) shows the regions of this file in "Lead across
// servers": three servers in one Node.js process over one memory engine (on machines, mongoEngine({ client }) on
// each), electing over a BroadcastChannel that stands in for a pub/sub they share, the leader serving its writers
// over wrpc on 127.0.0.1 (ports 8231 to 8233) and its address kept in a Map that stands in for a service registry.
// tests/package/docs-examples.test.js runs it from an empty temporary directory.
import assert from 'node:assert/strict';
import { waitUntil } from '@alexify/syncom/testing';

const log = [];
const say = console.log;
console.log = (...args) => {
  log.push(args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '));
  say(...args);
};

// #region registry
// Where the leader's address is kept: a stand-in for your service registry (Consul, etcd), the DNS name of a
// headless service, or a record of your own.
const registry = new Map();
// #endregion registry

// #region serve
import { Server, defineRouter } from '@alexify/wrpc';

// Every server runs this: while it leads, it serves the leader's writers and says where; it unsays it when it stops.
const serveWhileLeading = (shared, port) => {
  const url = `ws://127.0.0.1:${port}/api`;
  let http = null;
  const lead = async () => {
    const router = defineRouter({ 'syncom-db': shared.serve({ access: 'public' }) }); // 'session' behind your auth
    http = new Server({ router, host: '127.0.0.1', port, protocol: 'http' });
    await http.listen();
    registry.set(shared.path, url);
  };
  const stop = async () => {
    if (registry.get(shared.path) === url) registry.delete(shared.path);
    await http?.close();
    http = null;
  };
  const leadOrSay = () => lead().catch((error) => console.error('cannot serve the followers', error));
  shared.on('leader', leadOrSay);
  shared.on('follower', () => void stop());
  if (shared.isLeader()) leadOrSay(); // the first lead came before these listeners
  return stop;
};
// #endregion serve

// #region dial
import { WrpcClient } from '@alexify/wrpc';
import { createSharedChannel } from '@alexify/syncom/wrpc';

// openShared() asks for a channel at the first forwarded write and again after every failure: read the address
// each time, and dial the leader it names.
const dialLeader = async ({ path }) => {
  const url = registry.get(path);
  if (url === undefined) throw new Error(`no leader of ${path} yet`); // a dial that failed sent nothing
  const client = await WrpcClient.connect(url, { reconnect: false }); // a lost leader is dialed anew, not retried
  let isOpen = true;
  client.on('close', () => {
    isOpen = false;
  });
  const channel = createSharedChannel(client);
  const hungUp = () => Promise.reject(Object.assign(new Error('the leader hung up'), { sent: false }));
  return {
    // A call on a connection already closed never left: `sent: false` lets the next leader run it.
    call: (method, payload) => (isOpen ? channel.call(method, payload) : hungUp()),
    close: () => channel.close(),
  };
};
// #endregion dial

// #region open
import { createDatabase, memoryEngine } from '@alexify/syncom/all';
import { openShared } from '@alexify/syncom/shared';

const engine = memoryEngine(); // on each machine: mongoEngine({ client }) over the same MongoDB database

const openServer = async (port) => {
  const bus = new BroadcastChannel('board-election'); // a stand-in for a pub/sub every server reaches
  const shared = await openShared({
    createDatabase,
    engine,
    path: 'board',
    schema: { entities: { Task: {} } },
    election: { channel: bus, heartbeat: 250 }, // the leader says so every 250 ms; three beats missed, another leads
    channel: dialLeader,
  });
  const stop = serveWhileLeading(shared, port);
  const close = async () => {
    await stop();
    await shared.close();
    bus.close();
  };
  return { shared, close };
};

const a = await openServer(8231);
const b = await openServer(8232);
const c = await openServer(8233);
console.log(a.shared.isLeader(), b.shared.isLeader(), c.shared.isLeader()); // true false false
// #endregion open
await waitUntil(() => registry.get('board') === 'ws://127.0.0.1:8231/api', { timeout: 5000 });
assert.deepEqual(log, ['true false false']);
log.length = 0;

// #region write
const id = await c.shared.insert({ $type: 'Task', title: 'Written on server C' }); // carried to A, written there
console.log(await a.shared.get(id)); // { $type: 'Task', title: 'Written on server C' }
// #endregion write
assert.deepEqual(log, [JSON.stringify({ $type: 'Task', title: 'Written on server C' })]);
log.length = 0;

// #region failover
await a.close(); // the leader goes away: a deploy, a crash

// Waits for the next leader and dials it by the address it registered.
const markDone = () => c.shared.update(id, { done: true });
await markDone().catch((error) => {
  // The call was on its way as A went and may have landed there; this write is safe to make twice.
  if (error.code === 'ALX_ERR_LEADER_LOST' && error.maybeApplied) return markDone();
  throw error;
});
// #endregion failover
assert.ok(b.shared.isLeader() !== c.shared.isLeader(), 'one of the two leads');
const leader = b.shared.isLeader() ? b : c;
assert.deepEqual(await leader.shared.get(id), { $type: 'Task', title: 'Written on server C', done: true });
assert.equal(registry.get('board'), leader === b ? 'ws://127.0.0.1:8232/api' : 'ws://127.0.0.1:8233/api');
const follower = leader === b ? c : b;
await waitUntil(async () => (await follower.shared.get(id))?.done === true, { timeout: 5000 });
assert.ok(leader.shared.generation >= 1);

await b.close();
await c.close();
assert.equal(registry.size, 0);
console.log = say;
