// The README's "Browser usage" (README.md): the region below is the line it shows, held to it by
// tests/package/readme.test.js — the same import under Node. tests/package/docs-examples.test.js runs it from an empty
// temporary directory.
import assert from 'node:assert/strict';

// #region esm
import { createDatabase, diff, merge } from '@alexify/syncom';
// #endregion esm

assert.equal(typeof createDatabase, 'function');
assert.deepEqual(merge({ hits: 1 }, { hits: 1 }), { hits: 2 });
assert.deepEqual(diff({ a: 1 }, { a: 2 }), { a: 2 });
