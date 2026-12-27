'use strict';

// MongoDB driver syntax over the BROWSER halves: the same filters, updates, cursors and pipelines over a database
// whose hashes are Web Crypto's and whose lock is a Web Lock — a follower of /shared reading there and writing
// through its leader as well.

const { before, after } = require('node:test');
const { installBrowserGlobals, requireBrowserAll, prime } = require('./utils/browser-env.js');
// Before the suite and everything it loads: the shared modules resolve to the browser halves, and `src/all/all.js`
// stands on the browser barrel.
prime();
requireBrowserAll();
const { runMqlTests } = require('./suites/mql.js');

let env = null;
before(() => {
  env = installBrowserGlobals();
});
after(() => env.uninstall());

runMqlTests();
