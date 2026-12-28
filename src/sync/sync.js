'use strict';

// The sync of ops as a plugin (@alexify/syncom/sync): `createDatabase({ plugins: [sync] })`
// gives the storage its `sync` — the SyncManager (./manager.js): the dialing
// side, which pushes what a peer lacks and subscribes to its feed. A node that
// is dialed registers the hosting side beside it (`plugins: [sync, host]`,
// src/host/host.js), and one of several servers over a shared log the hubs too
// (src/hubs/hubs.js): both found here by their symbols among the storage's
// modules, none of them required. The
// transport is injected (`sync.connect`, a SyncLink — `@alexify/syncom/wrpc`
// wraps a WrpcClient into one). Without the plugin `storage.sync` is
// ALX_ERR_PLUGIN_MISSING, and the core still takes a peer's page through
// `applyRemote` and selects what a peer lacks with `outbound` — the updates
// API a transport of the application's own carries. The hook the core
// takes: `sync` — the manager, built once the log is open.

const { replication } = require('../replication/replication.js');
const { SyncManager } = require('./manager.js');
const { isSyncLink } = require('./link.js');
const { HOST, HUBS } = require('./halves.js');
const { PLUGINS } = require('../symbols.js');

// What the module of the storage that brings `key` brings by it, or null.
const halfOf = (storage, key) => {
  const { modules } = storage[PLUGINS];
  for (let i = 0; i < modules.length; i++) if (modules[i][key] !== undefined) return modules[i][key];
  return null;
};

const sync = Object.freeze({
  name: 'sync',
  // The paths a peer's state comes by are its own to bring: nobody who syncs registers the replication plugin too.
  setup: replication.setup,
  async open({ storage, options }) {
    const given = { ...options.sync, maxListeners: options.maxListeners };
    const halves = { host: halfOf(storage, HOST), hubs: halfOf(storage, HUBS) };
    const manager = await new SyncManager(storage, given, halves);
    return { sync: manager };
  },
});

module.exports = { SyncManager, isSyncLink, sync };
