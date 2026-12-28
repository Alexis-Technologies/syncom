'use strict';

// What takes another node's state and hands over this one's, as a plugin (@alexify/syncom/replication): a peer's ops
// (`db.applyRemote()`, ./apply.js), a joined snapshot and the word that comes with it (`mergeSnapshot()`,
// `adoptVector()`, ./join.js and ./word.js), an op a host refused undone (./undo.js), the records and the proofs a host
// hands along — and `outbound()`, what a push picks of a log (./outbound.js). The sync plugin brings all of it
// (src/sync/sync.js): this one is for a database without a manager that takes another's writes all the same — a branch
// merged back (/branch), a dump merged in (/dump), a transport of the application's own. A database that does neither
// carries none of it; without it those methods are ALX_ERR_PLUGIN_MISSING. Reading this node's state (`snapshot()`) is
// the core's. The hook the core takes: `replication` — the paths, run over what Database lends (Database#lend).

const { applyBatch, checkPage } = require('./apply.js');
const { recordsOf, readableOf } = require('./handed.js');
const { mergeBatch, adopt } = require('./join.js');
const { outbound } = require('./outbound.js');
const { undo } = require('./undo.js');
const { takenOf, proofsOf } = require('./word.js');

const PATHS = Object.freeze({
  applyBatch,
  checkPage,
  recordsOf,
  readableOf,
  mergeBatch,
  adopt,
  undo,
  takenOf,
  proofsOf,
});

const replication = Object.freeze({
  name: 'replication',
  setup: async () => ({ replication: PATHS }),
});

module.exports = { outbound, replication };
