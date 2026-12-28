'use strict';

// Smart contracts are deliberately not here: `@alexify/syncom/contracts` is
// the subpath, so a process that never imports it never runs a block's code.
// The exports are spelled out — required modules spread whole, the rest by
// name — never a spread of a local: that is the shape Node.js reads a
// CommonJS module's names from when ESM imports it (cjs-module-lexer), so
// `import { createDatabase } from '@alexify/syncom'` works outside a bundler too.
//
// `verifyAsync` is the engine's (src/signing/ed25519.js), not the API's: it is left
// out by name, and the root keeps one `verify`, synchronous in Node.js and a
// promise in the browser.
//
// The files engine and the platform's backend are @alexify/syncom/fs's (src/fs/fs.js), here too: in Node.js they are
// what `createDatabase({ path })` opens through. The browser twin has neither.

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
  ...require('./fs/fs.js'),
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
