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
// The platform's backend: its five functions by name, and `defaultFsi`, the whole of it — OPFS has no `sync`, `create`
// or `append`.
const fsi = require('./fsi.browser.js');

const { isFsi } = require('./backend.js');
const { isEngine } = require('./engine.js');
const { filesEngine } = require('./files/files.js');
const { applyOp, mergeEntry, isAlive } = require('./ops.js');
const { HookError } = require('./hooks.js');
const { isSharedLog } = require('./sync/hubs/shared-log.js');
const { isSyncLink } = require('./sync/link.js');
const { OpLog } = require('./log.js');
const { outbound } = require('./sync/outbound.js');
const { compareVectors } = require('./vector.js');
const { SyncomError, ArgumentError, ArgumentRangeError, DataError, ValidationError } = require('./errors.js');
const { createPlugins } = require('./plugin.js');

const { read, write, exists, remove, list } = fsi;
const defaultFsi = Object.freeze({ ...fsi });

module.exports = {
  ...require('./crdt.js'),
  read,
  write,
  exists,
  remove,
  list,
  defaultFsi,
  isFsi,
  isEngine,
  filesEngine,
  ...require('./database.js'),
  OpLog,
  applyOp,
  mergeEntry,
  isAlive,
  HookError,
  ValidationError,
  isSharedLog,
  isSyncLink,
  outbound,
  compareVectors,
  SyncomError,
  ArgumentError,
  ArgumentRangeError,
  DataError,
  createPlugins,
};
