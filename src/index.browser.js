'use strict';

// The browser twin of ./index.js: it names the browser variant of every split
// module directly. The requires NESTED inside database.js / sync.js / log.js
// (./fsi.js, ./utils.js) are redirected by
// package.json#browser, so a bundler that ignores that field would still pull
// the Node halves in.
// The exports are spelled out — required modules spread whole, the rest by
// name — never a spread of a local: that is the shape Node.js reads a
// CommonJS module's names from when ESM imports it (cjs-module-lexer), so
// `import { createDatabase } from '@alexify/syncom'` works outside a bundler too.
//
// `verifyAsync` is the engine's (src/signing/ed25519.js), not the API's: it is left
// out by name, and the root keeps one `verify`, synchronous in Node.js and a
// promise in the browser.
//
// No engine and no backend: the files engine over OPFS is @alexify/syncom/fs's, IndexedDB's @alexify/syncom/idb's, and a
// database names the one it stores through (src/default-engine.browser.js). `isFsi` is the check alone.

const { isFsi } = require('./backend.js');
const { isEngine } = require('./engine.js');
const { applyOp, mergeEntry, isAlive } = require('./ops.js');
const { HookError } = require('./hooks.js');
const { isSharedLog } = require('./hubs/shared-log.js');
const { isSyncLink } = require('./sync/link.js');
const { OpLog } = require('./log.js');
const { compareVectors } = require('./vector.js');
const { SyncomError, ArgumentError, ArgumentRangeError, DataError, ValidationError } = require('./errors.js');
const { createPlugins } = require('./plugin.js');

module.exports = {
  ...require('./crdt.js'),
  isFsi,
  isEngine,
  ...require('./database.js'),
  OpLog,
  applyOp,
  mergeEntry,
  isAlive,
  HookError,
  ValidationError,
  isSharedLog,
  isSyncLink,
  compareVectors,
  SyncomError,
  ArgumentError,
  ArgumentRangeError,
  DataError,
  createPlugins,
};
