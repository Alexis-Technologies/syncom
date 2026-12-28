'use strict';

// The engine a browser database stores through is the application's to name: the browser entry has none by default and
// says which there are, /fs brings the files engine over OPFS, and /all stands on it as it always did.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { installBrowserGlobals, requireBrowserBarrel, requireBrowserAll, prime } = require('./utils/browser-env.js');
// Before everything it loads: the shared modules resolve to the browser halves.
prime();
const browser = requireBrowserBarrel();
const { defaultFsi, exists, filesEngine } = require('../src/fs/fs.js');
const { memory, memoryEngine } = require('../src/memory/memory.js');

describe('the engine of a browser database', () => {
  let env = null;
  before(() => {
    env = installBrowserGlobals();
  });
  after(() => env.uninstall());

  it('should refuse a database that names no engine, and say which there are', async () => {
    const named =
      /engine: idbEngine\(\) of '@alexify\/syncom\/idb' for IndexedDB, filesEngine\(\) of '@alexify\/syncom\/fs' for OPFS/;
    const refused = (call) => ({ name: 'ArgumentError', code: 'ALX_ERR_INVALID_ARGUMENT', message: call });
    const none = new RegExp(`^createDatabase\\(\\): no engine is given.*${named.source}`);
    assert.throws(() => browser.createDatabase({ path: 'board' }), refused(none));
    assert.throws(() => browser.createDatabase(), refused(none));
    // A backend is what the files engine stands on, and nothing here builds one over it.
    const backend = new RegExp(`^createDatabase\\(\\): a backend is no engine here.*${named.source}`);
    assert.throws(() => browser.createDatabase({ path: 'board', fsi: memory() }), refused(backend));
    await assert.rejects(browser.dropDatabase('board'), refused(/^dropDatabase\(\): no engine is given/));
  });

  it('should open over OPFS with filesEngine(), over a backend with filesEngine(fsi), and over any other engine', async () => {
    const opened = await browser.createDatabase({ path: 'board', engine: filesEngine(), defer: 0, logger: false });
    const id = await opened.insert({ title: 'in OPFS' });
    assert.strictEqual(await exists('board/data', `${id}.json`), true);
    assert.strictEqual(opened.fsi, defaultFsi);
    assert.deepStrictEqual(Object.keys(defaultFsi), Object.keys(require('../src/fsi.browser.js')));
    assert.strictEqual(defaultFsi.sync, undefined, 'OPFS has none of the optional functions');
    await opened.close();
    await browser.dropDatabase('board', { engine: filesEngine() });
    assert.strictEqual(await exists('board/data', `${id}.json`), false);
    for (const engine of [filesEngine(memory()), memoryEngine()]) {
      const db = await browser.createDatabase({ path: 'other', engine, logger: false });
      const sid = await db.insert({ n: 1 });
      assert.deepStrictEqual(await db.get(sid), { n: 1 });
      await db.close();
    }
  });

  it('should open /all over OPFS with nothing named, and drop it so', async () => {
    const all = requireBrowserAll();
    const db = await all.createDatabase({ path: 'whole', defer: 0, logger: false });
    const id = await db.insert({ title: 'in OPFS' });
    assert.strictEqual(await exists('whole/data', `${id}.json`), true);
    await db.close();
    await all.dropDatabase('whole');
    assert.strictEqual(await exists('whole/data', `${id}.json`), false);
    const over = await all.createDatabase({ path: 'whole', fsi: memory(), logger: false });
    await over.close();
    assert.throws(() => all.createDatabase({ path: 'whole', fsi: {} }), { message: /createDatabase\(\{ fsi \}\)/ });
  });
});
