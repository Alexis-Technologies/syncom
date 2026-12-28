'use strict';

// Everything in one import (@alexify/syncom/all): the core with every plugin
// the package ships registered — the lists, the texts and the trees, both
// sides of the sync and the hubs, the local documents, the named locks and
// MongoDB's driver syntax — and the files engine by default in a browser too,
// the way the package worked before it was taken apart into blocks. `createDatabase()`
// here is `createDatabase()` of the core with those plugins ahead of the caller's
// (a plugin given twice is given once); `applyOp` and `mergeEntry` fold
// under the same registry. The exports are spelled out — the core spread
// whole, the rest by name — the shape cjs-module-lexer reads for an ESM
// importer.

const core = require('../index.js');
const { createPlugins } = require('../plugin.js');
const { ENGINE_OVER } = require('../engine-over.js');
const { engineOver } = require('../fs/over.js');
const { text } = require('../text/text.js');
const { tree } = require('../tree/tree.js');
const { signing } = require('../signing/signing.js');
const { chain } = require('../chain/chain.js');
const { encryption } = require('../encryption/encryption.js');
const { memory, memoryEngine } = require('../memory/memory.js');
const { layered } = require('../layered/layered.js');
const { sync } = require('../sync/sync.js');
const { host } = require('../host/host.js');
const { hubs } = require('../hubs/hubs.js');
const { schema } = require('../schema/schema.js');
const { telemetry, createTelemetry } = require('../telemetry/telemetry.js');
const { query } = require('../query/query.js');
const { versions } = require('../versions/versions.js');
const { local } = require('../local/local.js');
const { locks } = require('../locks/locks.js');
const { mql } = require('../mql/mql.js');

/** The plugins the package ships, in registration order. */
const PLUGINS = Object.freeze([
  text,
  tree,
  signing,
  chain,
  encryption,
  sync,
  host,
  hubs,
  schema,
  telemetry,
  query,
  versions,
  local,
  locks,
  mql,
]);
const registry = createPlugins(PLUGINS);

const withAll = (given = []) => {
  if (!Array.isArray(given)) return given;
  const plugins = [...PLUGINS];
  const seen = new Set(PLUGINS);
  for (const plugin of given) {
    if (seen.has(plugin)) continue;
    seen.add(plugin);
    plugins.push(plugin);
  }
  return plugins;
};

// The files engine by default in a browser too, where the core alone has none (src/default-engine.browser.js).
const withEngine = (options) => ({ ...options, [ENGINE_OVER]: engineOver });

const createDatabase = (options) => new Database(options);

const dropDatabase = (path, options = {}) => core.dropDatabase(path, withEngine(options));

const applyOp = (entry, op, limits = null) =>
  core.applyOp(entry, op, { ...limits, plugins: limits?.plugins ?? registry });

const mergeEntry = (a, b, limits = null) => core.mergeEntry(a, b, { ...limits, plugins: limits?.plugins ?? registry });

class Database extends core.Database {
  constructor(options = {}) {
    super(
      options === null || typeof options !== 'object'
        ? options
        : withEngine({ ...options, plugins: withAll(options.plugins) }),
    );
  }
}

module.exports = {
  ...require('../index.js'),
  ...require('../fs/fs.js'),
  ...require('../signing/signing.js'),
  ...require('../chain/chain.js'),
  ...require('../encryption/encryption.js'),
  ...require('../sync/sync.js'),
  ...require('../replication/replication.js'),
  memory,
  memoryEngine,
  layered,
  Database,
  createDatabase,
  dropDatabase,
  applyOp,
  mergeEntry,
  text,
  tree,
  signing,
  chain,
  encryption,
  sync,
  host,
  hubs,
  schema,
  telemetry,
  createTelemetry,
  query,
  versions,
  local,
  locks,
  mql,
  PLUGINS,
};
