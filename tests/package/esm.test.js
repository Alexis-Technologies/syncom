'use strict';

// The package is CommonJS; Node.js hands an ESM importer the names it can
// read off each entry without running it (cjs-module-lexer). Every entry must
// spell its exports in a shape that lexer reads, or `import { open } from
// '@alexify/syncom'` throws outside a bundler.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.join(__dirname, '..', '..');
const ENTRIES = [
  'index.js',
  'src/wrpc/wrpc.js',
  'src/search/search.js',
  'src/order/order.js',
  'src/undo/undo.js',
  'src/branch/branch.js',
  'src/presence/presence.js',
  'src/inspect/inspect.js',
  'src/editor/editor.js',
  'src/store/store.js',
  'src/prosemirror/prosemirror.js',
  'src/codemirror/codemirror.js',
  'src/quill/quill.js',
  'src/contracts/contracts.js',
  'src/idb/idb.js',
  'src/all/all.js',
  'src/text/text.js',
  'src/tree/tree.js',
  'src/signing/signing.js',
  'src/chain/chain.js',
  'src/encryption/encryption.js',
  'src/memory/memory.js',
  'src/blobs/blobs.js',
  'src/s3/s3.js',
  'src/layered/layered.js',
  'src/sync/sync.js',
  'src/schema/schema.js',
  'src/telemetry/telemetry.js',
  'src/query/query.js',
  'src/versions/versions.js',
  'src/local/local.js',
  'src/state/state.js',
  'src/dump/dump.js',
  'src/pipeline/pipeline.js',
  'src/cleanup/cleanup.js',
];

describe('ESM interop', () => {
  for (const entry of ENTRIES) {
    it(`should let ESM see every export of ${entry}`, async () => {
      const file = path.join(ROOT, entry);
      const required = require(file);
      // A file URL, not the path: Windows reads `D:\\…` as a URL whose scheme is the drive.
      const imported = await import(pathToFileURL(file).href);
      const named = Object.keys(imported).filter((name) => name !== 'default' && name !== 'module.exports');
      assert.deepStrictEqual(named.sort(), Object.keys(required).sort());
      for (const name of named) assert.strictEqual(imported[name], required[name], name);
    });
  }

  // Node reads a `.js` file as CommonJS where no package.json says otherwise; Deno reads it as an ES module unless
  // the closest package.json says "commonjs" — without the field `require` is not defined in a checkout run there
  // (the smoke-deno job of CI, tests/smoke/smoke.js).
  it('should say in package.json that the package is CommonJS', () => {
    assert.strictEqual(require(path.join(ROOT, 'package.json')).type, 'commonjs');
  });

  it('should keep verifyAsync off the root, to the engine', () => {
    assert.strictEqual(require(path.join(ROOT, 'index.js')).verifyAsync, undefined);
  });
});
