'use strict';

// Named locks in the browser halves: Web Locks hold a name (`syncom:lock:` and `[path, name]` as JSON) — no lease to
// lapse, let go of with the tab, lost to another context's `steal` alone — the token counted in the `locks` kv namespace, and the suite over the memory engine.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { installBrowserGlobals, requireBrowserAll, prime } = require('./utils/browser-env.js');
// Before the suite and everything it loads: the shared modules resolve to the browser halves.
prime();
const { runLockTests } = require('./suites/locks.js');

let n = 0;

describe('Named locks (browser halves)', () => {
  let env = null;
  const deps = { createDatabase: null, locks: null };
  before(() => {
    env = installBrowserGlobals();
    const browser = requireBrowserAll();
    deps.createDatabase = browser.createDatabase;
    deps.locks = browser.locks;
    deps.memoryEngine = browser.memoryEngine;
  });
  after(() => env.uninstall());

  it('should run over the browser halves', () => {
    assert.strictEqual(require('../src/runtime.js'), require('../src/runtime.browser.js'));
    assert.strictEqual(require('../src/runtime.js').taskScope().inside(), false, 'no async context');
  });

  it('should hold a name through Web Locks, by its path and name, and count its token in the kv', async (t) => {
    const engine = deps.memoryEngine();
    const db = await deps.createDatabase({ engine, path: 'tab', plugins: [deps.locks], logger: false, defer: 0 });
    t.after(() => db.close());
    const name = `syncom:lock:${JSON.stringify(['tab', 'sync'])}`;
    const held = await db.locks.request('sync', (lock) => {
      assert.ok(globalThis.navigator.locks.held().includes(name), 'the Web Lock of the name');
      return lock.token;
    });
    assert.ok(Number.isSafeInteger(held) && held > 0);
    assert.ok(!globalThis.navigator.locks.held().includes(name), 'let go of with fn');
    const raw = await engine.open('tab');
    t.after(() => raw.close());
    const counted = JSON.parse(await raw.kv.get('locks', 'sync~gen'));
    assert.deepStrictEqual([counted.gen, counted.at <= held], [held, true], 'the count, and when it was made');
    assert.deepStrictEqual(await raw.kv.list('locks'), ['sync~gen'], 'no lock key: the Web Lock is the lock');
  });

  describe('the suite over the memory engine', () => {
    // Another context's Web Lock of the name, taken with `steal`: the holder's request rejects after its grant.
    const stealWeb = (path) => async (raw, name) => {
      const id = `syncom:lock:${JSON.stringify([path, name])}`;
      void globalThis.navigator.locks.request(id, { steal: true }, () => new Promise(() => {})).catch(() => {});
    };
    runLockTests(() => {
      const path = `b-${++n}`;
      return { engine: deps.memoryEngine(), path, browser: true, steal: stealWeb(path) };
    }, deps);
  });
});
