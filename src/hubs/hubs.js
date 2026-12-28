'use strict';

// Several hosts over one shared log as a plugin (@alexify/syncom/hubs): `createDatabase({ plugins: [sync, host, hubs],
// sync: { sharedLog } })` makes a host one of the hubs of a broker's log (./shared.js) — what one of them accepts every
// other one serves, and a client moved between them keeps its place. The host plugin's half (src/host/hosting.js) is
// handed this one by its `[HUBS]`; `sync.sharedLog` without it is ALX_ERR_PLUGIN_MISSING, and so is `sync.shared()`.

const { SharedHub, normalizeShared } = require('./shared.js');
const { isSharedLog } = require('./shared-log.js');
const { HUBS } = require('../sync/halves.js');

const hubs = Object.freeze({
  name: 'hubs',
  requires: ['host'],
  // Nothing of its own to open: the hub is made and started with the hosting side it belongs to.
  open: async () => ({}),
  [HUBS]: Object.freeze({ normalizeShared, SharedHub }),
});

module.exports = { isSharedLog, hubs };
