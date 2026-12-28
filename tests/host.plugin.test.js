'use strict';

// The hosting side as a block: a node that dials registers `sync` alone and has none of it — every method of a host is
// ALX_ERR_PLUGIN_MISSING naming the subpath, and an option only a host reads is refused at the open — and the hubs of a
// shared log are a block of their own beside it.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const core = require('../index.js');
const { memoryEngine } = require('../src/memory/memory.js');
const { sync } = require('../src/sync/sync.js');
const { host } = require('../src/host/host.js');
const { hubs, isSharedLog } = require('../src/hubs/hubs.js');
const { MemoryLink } = require('../src/testing/testing.js');
const { createMemorySharedLog } = require('./utils/shared-log.js');
const { waitUntil } = require('./utils/mesh.js');

describe('the hosting side as a plugin', () => {
  const open = async (t, options) => {
    const db = await core.createDatabase({ engine: memoryEngine(), path: 'db', logger: false, ...options });
    t.after(() => db.close());
    return db;
  };
  const needs = (what, name) => ({
    name: 'DataError',
    code: 'ALX_ERR_PLUGIN_MISSING',
    message: `${what} needs the ${name} plugin: createDatabase({ plugins: [${name}] }) from '@alexify/syncom/${name}'`,
  });

  it('should refuse every method of a host on a node that registered the sync plugin alone', async (t) => {
    const db = await open(t, { plugins: [sync] });
    for (const method of ['unit', 'hosted', 'sessions', 'reauthorize']) {
      assert.throws(() => db.sync[method](), needs(`sync.${method}()`, 'host'));
    }
    // A promise either way: what answers one rejects, never throws.
    await assert.rejects(db.sync.revoke('n', ['a']), needs('sync.revoke()', 'host'));
    await assert.rejects(db.sync.unrevoke('n', ['a']), needs('sync.unrevoke()', 'host'));
    await assert.rejects(db.sync.release('n'), needs('sync.release()', 'host'));
    assert.throws(() => db.sync.shared(), needs('sync.shared()', 'hubs'));
    assert.strictEqual(db.sync.authorizeWrite, null, 'no rule where nothing is hosted');
  });

  it('should refuse at the open an option nobody there reads: a rule without the host, a shared log without the hubs', async () => {
    const engine = memoryEngine();
    const opened = (options) => core.createDatabase({ engine, path: 'db', logger: false, ...options });
    const ruled = { authorizeWrite: () => true };
    const shared = { sharedLog: createMemorySharedLog() };
    await assert.rejects(opened({ plugins: [sync], sync: ruled }), needs('sync.authorizeWrite', 'host'));
    await assert.rejects(opened({ plugins: [sync], sync: shared }), needs('sync.sharedLog', 'hubs'));
    await assert.rejects(opened({ plugins: [sync, host], sync: shared }), needs('sync.sharedLog', 'hubs'));
    // None given is none asked for.
    const none = { authorizeWrite: undefined, sharedLog: null };
    await (await opened({ plugins: [sync], sync: none })).close();
  });

  it('should want the plugins it stands on registered before it', () => {
    const opened = (plugins) => core.createDatabase({ engine: memoryEngine(), path: 'db', logger: false, plugins });
    assert.throws(() => opened([host]), { name: 'ArgumentError', message: /plugin 'host' needs 'sync'/ });
    assert.throws(() => opened([host, sync]), { name: 'ArgumentError', message: /plugin 'host' needs 'sync'/ });
    assert.throws(() => opened([sync, hubs]), { name: 'ArgumentError', message: /plugin 'hubs' needs 'host'/ });
  });

  it('should host for a client that carries the dialing side alone, and answer null for the log it does not share', async (t) => {
    const server = await open(t, { plugins: [sync, host] });
    const unit = server.sync.unit({ access: 'public', scopes: '*' });
    const client = await open(t, { plugins: [sync], sync: { connect: () => new MemoryLink(unit) } });
    const id = await server.insert({ title: 'here' });
    await client.sync.addNode({ url: 'mem://server' });
    await client.sync.awaitInSync();
    assert.deepStrictEqual(await client.get(id), { title: 'here' });
    await client.update(id, { title: 'there' });
    await client.sync.awaitInSync();
    assert.deepStrictEqual(await server.get(id), { title: 'there' });
    assert.deepStrictEqual(
      server.sync.sessions().map(({ node }) => node),
      [client.nodeId],
    );
    assert.throws(() => server.sync.shared(), needs('sync.shared()', 'hubs'));
  });

  it('should make a host one of the hubs of a log with the hubs plugin: what one takes the other serves', async (t) => {
    const log = createMemorySharedLog();
    assert.strictEqual(isSharedLog(log), true);
    const options = { plugins: [sync, host, hubs], sync: { sharedLog: log } };
    const one = await open(t, options);
    const other = await open(t, options);
    const id = await one.insert({ n: 1 });
    await waitUntil(async () => (await other.get(id)) !== null);
    assert.strictEqual(one.sync.shared().topic, 'syncom');
    const alone = await open(t, { plugins: [sync, host, hubs] });
    assert.strictEqual(alone.sync.shared(), null, 'the plugin without a log is a host of its own');
  });
});
