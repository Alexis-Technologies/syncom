'use strict';

// Exclusive open in the browser: the Web Locks API. OPFS has no exclusive
// create, so without Web Locks a lock file cannot be held there: refused.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { installBrowserGlobals, requireBrowserAll, installMockLocks, prime } = require('./utils/browser-env.js');
// Before the suite and everything it loads: the shared modules resolve to the browser halves.
prime();

describe('Exclusive open (browser halves)', () => {
  let env = null;
  let browser = null;
  before(() => {
    env = installBrowserGlobals({ locks: false });
    browser = requireBrowserAll();
  });
  after(() => env.uninstall());

  it('should refuse a lock over OPFS without Web Locks, OPFS having no exclusive create, and open with lock: false', async () => {
    await assert.rejects(() => browser.createDatabase({ path: 'locked', logger: false }), {
      name: 'DataError',
      code: 'ALX_ERR_LOCK_UNSUPPORTED',
      details: { path: 'locked' },
    });
    assert.strictEqual(await browser.exists('locked', 'lock.json'), false, 'no lock file written');
    const unlocked = await browser.createDatabase({ path: 'locked', logger: false, lock: false });
    await unlocked.close();
  });

  it("should give up 'wait' after its timeout under Web Locks, with LOCKED", async (t2) => {
    const locks = installMockLocks();
    t2.after(() => locks.uninstall());
    const first = await browser.createDatabase({ path: 'timed', logger: false });
    const started = Date.now();
    await assert.rejects(
      () => browser.createDatabase({ path: 'timed', logger: false, lock: { mode: 'wait', timeout: 40 } }),
      { code: 'ALX_ERR_LOCKED', message: /still locked after 40 ms/ },
    );
    assert.ok(Date.now() - started >= 30);
    await first.close();
    assert.deepStrictEqual(globalThis.navigator.locks.held(), []);
  });

  it("should refuse 'fail' at once, make 'wait' wait and release on close(), with Web Locks", async (t2) => {
    const locks = installMockLocks();
    t2.after(() => locks.uninstall());
    const first = await browser.createDatabase({ path: 'web', logger: false });
    assert.deepStrictEqual(globalThis.navigator.locks.held(), ['syncom:web']);
    assert.strictEqual(await browser.exists('web', 'lock.json'), false, 'no lockfile with Web Locks');
    await assert.rejects(() => browser.createDatabase({ path: 'web', logger: false }), { code: 'ALX_ERR_LOCKED' });
    let resolved = false;
    const waiting = browser.createDatabase({ path: 'web', logger: false, lock: 'wait' }).then((s) => {
      resolved = true;
      return s;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.strictEqual(resolved, false);
    await first.close();
    const second = await waiting;
    assert.deepStrictEqual(globalThis.navigator.locks.held(), ['syncom:web']);
    await second.close();
    assert.deepStrictEqual(globalThis.navigator.locks.held(), []);
    // A failing open lets the Web Lock go too.
    const failing = {
      ...browser,
      read: async (d, n) => (n === 'node.json' ? Promise.reject(new Error('nope')) : browser.read(d, n)),
    };
    const fsi = {
      read: failing.read,
      write: browser.write,
      exists: browser.exists,
      remove: browser.remove,
      list: browser.list,
    };
    await assert.rejects(() => browser.createDatabase({ path: 'web', logger: false, fsi }), /nope/);
    assert.deepStrictEqual(globalThis.navigator.locks.held(), []);
  });

  it('should lose its lock, read-only from then on, when another context takes the Web Lock with steal', async (t2) => {
    const locks = installMockLocks();
    t2.after(() => locks.uninstall());
    const db = await browser.createDatabase({ path: 'stolen', logger: false, defer: 0 });
    t2.after(() => db.close());
    const sid = await db.insert({ n: 1 });
    const lost = new Promise((resolve) => db.on('error', resolve));
    void globalThis.navigator.locks.request('syncom:stolen', { steal: true }, () => new Promise(() => {}));
    const error = await lost;
    assert.deepStrictEqual([error.code, error.reason, error.path], ['ALX_ERR_LEASE_LOST', 'taken', 'stolen']);
    await assert.rejects(db.update(sid, { n: 2 }), { code: 'ALX_ERR_READ_ONLY' });
    assert.deepStrictEqual(await db.get(sid), { n: 1 }, 'what it wrote before is read');
  });
});
