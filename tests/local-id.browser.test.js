'use strict';

// A record's storage-local `_id` over the BROWSER halves: the ids the media hand out and the core lays on rows, with
// the hashes Web Crypto's and the files of the files engine a backend's in memory.

const { before, after } = require('node:test');
const { installBrowserGlobals, requireBrowserAll, prime } = require('./utils/browser-env.js');
// Before the suite and everything it loads: the shared modules resolve to the browser halves, and `src/all/all.js`
// stands on the browser barrel.
prime();
requireBrowserAll();
const { runLocalIdTests } = require('./suites/local-id.js');

let env = null;
before(() => {
  env = installBrowserGlobals();
});
after(() => env.uninstall());

runLocalIdTests();
