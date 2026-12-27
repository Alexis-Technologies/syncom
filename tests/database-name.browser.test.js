'use strict';

// A database's name and the writers of a process over the BROWSER halves: the name kept through OPFS (the mock) or a
// backend in memory, the lock Web Locks', no async context to tell a write from inside a hook by.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { installBrowserGlobals, requireBrowserAll, prime } = require('./utils/browser-env.js');
// Before the suite and everything it loads: the shared modules resolve to the browser halves, and `src/all/all.js`
// stands on the browser barrel.
prime();
requireBrowserAll();
const { runDatabaseNameTests } = require('./suites/database-name.js');

let env = null;
before(() => {
  env = installBrowserGlobals();
});
after(() => env.uninstall());

runDatabaseNameTests({ browser: true });

describe('the path of a database in a browser', () => {
  it('should hold a path for the whole origin: a database at the same path over another medium is refused', async () => {
    const { createDatabase, memoryEngine } = requireBrowserAll();
    const first = await createDatabase({ path: 'shared-path', engine: memoryEngine(), logger: false });
    // Elsewhere the lock is a key of the medium, and two media hold one path each. A Web Lock is named by the path.
    await assert.rejects(createDatabase({ path: 'shared-path', engine: memoryEngine(), logger: false }), {
      code: 'ALX_ERR_LOCKED',
      path: 'shared-path',
    });
    await first.close();
    const second = await createDatabase({ path: 'shared-path', engine: memoryEngine(), logger: false });
    await second.close();
  });
});
