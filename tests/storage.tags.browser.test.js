'use strict';

// Files land at once here (`defer: 0`): what these tests read of the disk is the engine's, not the window's — the window has tests of its own (storage.defer, storage.group).

const { describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { installBrowserGlobals, requireBrowserAll, prime } = require('./utils/browser-env.js');
// Before the suite and everything it loads: the shared modules resolve to the browser halves.
prime();
const { runTagTests } = require('./suites/tags.js');

describe('Tags (browser halves)', () => {
  let env = null;
  let browser = null;
  before(() => {
    env = installBrowserGlobals();
    browser = requireBrowserAll();
  });
  after(() => env.uninstall());

  // One backend for the suite, its functions its own: a test makes a write of a copy fail.
  let fsi = null;
  before(() => {
    fsi = { ...browser.defaultFsi };
  });
  let n = 0;
  const paths = new Map();
  runTagTests(assert, async (t2, name, options = {}) => {
    const key = `${t2.name}:${name}`;
    if (!paths.has(key)) paths.set(key, `tags-${n++}-${name}`);
    const storage = await browser.createDatabase({ defer: 0, path: paths.get(key), fsi, logger: false, ...options });
    t2.after(() => storage.close().catch(() => {}));
    return storage;
  });
});
