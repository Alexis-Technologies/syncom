'use strict';

// How the halves of the sync of ops find each other, plugins of their own that never require one another: `host[HOST]`
// makes the hosting side of a manager (src/host/hosting.js), and `manager[HOST]` is what a manager has of it, null
// without the plugin — its `hub` the shared log a pipeline of several writers follows; `hubs[HUBS]` is the hub's half
// (src/hubs/shared.js), which the hosting side is made with. Apart from src/symbols.js, which every block bundles. No
// requires.

const HOST = Symbol('syncom.host');
const HUBS = Symbol('syncom.hubs');

module.exports = { HOST, HUBS };
