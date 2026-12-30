'use strict';

// Several units on one wrpc server — two databases, or one mounted under a name of its own — and what each says to the
// peers it greeted: presence, a scope taken back, a word to greet again. The rooms and the events are named by wrpc's
// router, so it takes the real one; what a unit grants is in tests/sync.sessions.test.js.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createDatabase, memoryEngine } = require('../src/all/all.js');
const { createPresence } = require('../src/presence/presence.js');
const { createWrpcLink } = require('../src/wrpc/wrpc.js');
const { waitUntil } = require('./utils/mesh.js');

let wrpc = null;
try {
  wrpc = require('@alexify/wrpc');
} catch (error) {
  if (error?.code !== 'MODULE_NOT_FOUND') throw error;
}

const scope = (sid, data) => data.team ?? '*';
const LONG = { timeout: 10_000 };

describe('Units beside each other on a wrpc server', { skip: wrpc ? false : '@alexify/wrpc unavailable' }, () => {
  const open = async (t, path, sync = {}) => {
    const db = await createDatabase({ engine: memoryEngine(), path, logger: false, sync: { scope, ...sync } });
    t.after(() => db.close().catch(() => {}));
    return db;
  };

  // A server with a database under each name — or with `units` as they are —, and `connect()` to it.
  const serving = async (t, names, { units = {}, ...options } = {}) => {
    const hosts = {};
    for (const name of names) {
      hosts[name] = await open(t, `host-${name}`);
      units[name] = hosts[name].sync.unit({ access: 'public', scopes: '*' });
    }
    const router = wrpc.defineRouter(units);
    const listening = { host: '127.0.0.1', port: 0, protocol: 'http', logger: false };
    const server = new wrpc.Server({ router, ...listening, ...options });
    await server.listen();
    t.after(() => server.close().catch(() => {}));
    const url = `ws://127.0.0.1:${server.address().port}${server.rpc.basePath}`;
    const connect = async () => {
      const client = await wrpc.WrpcClient.connect(url, { logger: false, heartbeat: false });
      t.after(() => client.close());
      return client;
    };
    return { hosts, server, connect };
  };

  // A database that dials `unit` over `client`, in the scope 'design', with its presence and its errors.
  const dialing = async (t, client, unit, path) => {
    const link = () => createWrpcLink(client, { unit, keepOpen: true });
    const db = await open(t, path, { autoStart: false, connect: link });
    const errors = [];
    db.sync.on('error', (error) => errors.push(error));
    const presence = createPresence(db, { scope: 'design' });
    t.after(() => presence.destroy());
    db.sync.presence(presence);
    await db.sync.addNode({ url: `unit://${unit}`, scopes: ['design'] });
    await db.sync.start();
    await db.sync.awaitInSync();
    return { db, presence, errors };
  };
  const seen = (peer, other) => peer.presence.get(other.db.nodeId);

  it('should let a peer hear the presence of the unit it dials, whatever name that is mounted under', async (t) => {
    const { connect } = await serving(t, ['board']);
    const ada = await dialing(t, await connect(), 'board', 'ada');
    const bob = await dialing(t, await connect(), 'board', 'bob');
    ada.presence.set({ at: 1 });
    await waitUntil(() => seen(bob, ada) !== undefined, LONG);
    assert.deepStrictEqual(seen(bob, ada), { at: 1 });
    // Its room and the newcomer's hand alike.
    const eve = await dialing(t, await connect(), 'board', 'eve');
    await waitUntil(() => seen(eve, ada) !== undefined, LONG);
  });

  it('should keep the presence of a unit to the peers it greeted: a database beside it on the server hears none', async (t) => {
    const { connect } = await serving(t, ['syncom', 'archive']);
    const ada = await dialing(t, await connect(), 'syncom', 'ada');
    const bob = await dialing(t, await connect(), 'syncom', 'bob');
    // Greeted by the other alone: whatever the server sends it is heard here.
    const outside = await connect();
    const heard = [];
    outside.use({ syncom: {}, archive: {} });
    for (const name of ['syncom', 'archive']) {
      outside.api[name].on('presence', (update) => heard.push([name, update.s]));
    }
    await outside.call('archive/hello', { node: 'outside', version: 1, scopes: ['design'], scoped: true });
    ada.presence.set({ editing: 'the payroll' });
    await waitUntil(() => seen(bob, ada) !== undefined, LONG);
    await outside.call('archive/snapshot', {});
    assert.deepStrictEqual(heard, []);
  });

  it('should leave a peer in the room of one unit as another takes its scope back', async (t) => {
    const { hosts, connect } = await serving(t, ['syncom', 'archive']);
    const client = await connect();
    const heard = [];
    client.use({ syncom: {}, archive: {} });
    for (const name of ['syncom', 'archive']) {
      client.api[name].on('presence', (update) => heard.push([name, update.s]));
    }
    const hello = { node: 'both', version: 1, scopes: ['design'], scoped: true };
    await client.call('syncom/hello', hello);
    await client.call('archive/hello', hello);
    await hosts.syncom.sync.revoke('both', ['design']);
    const ada = await dialing(t, await connect(), 'archive', 'ada');
    ada.presence.set({ at: 1 });
    await waitUntil(() => heard.length > 0, LONG);
    assert.strictEqual(heard[0][0], 'archive', 'said under the name of the unit it is of');
  });

  it('should tell a node what the host it dials took back, and nothing to a node of another unit on the connection', async (t) => {
    const { hosts, connect } = await serving(t, ['syncom', 'archive']);
    const client = await connect();
    const board = await dialing(t, client, 'syncom', 'board');
    const archive = await dialing(t, client, 'archive', 'archive');
    const kept = await hosts.syncom.insert({ team: 'design', n: 1 });
    const taken = await hosts.archive.insert({ team: 'design', n: 2 });
    await waitUntil(() => board.db.hasRecord(kept) && archive.db.hasRecord(taken), LONG);
    await hosts.archive.sync.revoke(archive.db.nodeId, ['design']);
    await waitUntil(() => !archive.db.hasRecord(taken), LONG);
    assert.deepStrictEqual(
      archive.errors.map((error) => [error.code, error.scopes]),
      [['ALX_ERR_REVOKED', ['design']]],
    );
    // The other goes on as it was: its scope, its records and its feed.
    const later = await hosts.syncom.insert({ team: 'design', n: 3 });
    await waitUntil(() => board.db.hasRecord(later), LONG);
    assert.deepStrictEqual([board.db.hasRecord(kept), board.errors], [true, []]);
  });

  it('should keep two units of one database apart: who is at one is told to nobody at the other', async (t) => {
    const host = await open(t, 'host');
    const units = {
      syncom: host.sync.unit({ access: 'public', scopes: '*' }),
      mirror: host.sync.unit({ access: 'public', scopes: '*', allow: { push: false } }),
    };
    const { connect } = await serving(t, [], { units });
    const ada = await dialing(t, await connect(), 'syncom', 'ada');
    const bob = await dialing(t, await connect(), 'syncom', 'bob');
    const reader = await connect();
    const heard = [];
    reader.use({ mirror: {} });
    reader.api.mirror.on('presence', (update) => heard.push(update));
    await reader.call('mirror/hello', { node: 'reader', version: 1, scopes: ['design'], direction: 'pull' });
    ada.presence.set({ at: 1 });
    await waitUntil(() => seen(bob, ada) !== undefined, LONG);
    await reader.call('mirror/snapshot', {});
    assert.deepStrictEqual(heard, []);
    // A node at both, its session at one over: gone for those beside it there, whatever it is at the other.
    const both = await connect();
    const hello = { node: 'both', version: 1, scopes: ['design'], scoped: true };
    await both.call('syncom/hello', hello);
    await both.call('mirror/hello', { ...hello, direction: 'pull' });
    both.sendEvent('syncom/presence', { p: 1, scope: 'design', s: [['both', 1, Date.now(), { at: 2 }]] });
    await waitUntil(() => bob.presence.get('both') !== undefined, LONG);
    await both.call('syncom/bye', { node: 'both' });
    await waitUntil(() => bob.presence.get('both') === undefined, LONG);
  });

  it('should carry the presence of a unit between the servers of a cluster under the name both mount it by', async (t) => {
    const { MemoryBroker } = require('@alexify/wrpc/broker');
    const broker = new MemoryBroker({ logger: false });
    t.after(() => broker.close());
    const cluster = { backplane: broker.backplane };
    const one = await serving(t, ['board'], cluster);
    const two = await serving(t, ['board', 'archive'], cluster);
    const ada = await dialing(t, await one.connect(), 'board', 'ada');
    const bob = await dialing(t, await two.connect(), 'board', 'bob');
    const eve = await dialing(t, await two.connect(), 'archive', 'eve');
    ada.presence.set({ at: 1 });
    await waitUntil(() => seen(bob, ada) !== undefined, LONG);
    assert.strictEqual(seen(eve, ada), undefined);
  });
});
