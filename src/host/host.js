'use strict';

// The hosting side of the sync of ops as a plugin (@alexify/syncom/host): `createDatabase({ plugins: [sync, host] })`
// gives the storage's `sync` what a node that is dialed needs — `unit()`, the router unit a wrpc server mounts, and what
// is done to the nodes greeted here from outside a call (`revoke`, `unrevoke`, `reauthorize`, `release`, `sessions`,
// `hosted`). A node that only dials registers `sync` alone and carries none of it: a browser client, as a rule — a node
// in a browser that hosts for its peers over WebRTC registers both. The sync plugin (src/sync/sync.js) finds this one
// among the modules of the storage by its `[HOST]` and builds the half with its manager; without it those methods are
// ALX_ERR_PLUGIN_MISSING. Several servers over one shared log add the hubs plugin (src/hubs/hubs.js).

const { Hosting } = require('./hosting.js');
const { HOST } = require('../sync/halves.js');

const host = Object.freeze({
  name: 'host',
  requires: ['sync'],
  // Nothing of its own to open: the manager is the sync plugin's, and this half is made with it.
  open: async () => ({}),
  [HOST]: (manager, lent) => new Hosting(manager, lent),
});

module.exports = { host };
