'use strict';

// Files land at once here (`defer: 0`): what these tests read of the disk is the engine's, not the window's — the window has tests of its own (storage.defer, storage.group).

// The chain as a block: without `@alexify/syncom/chain` no block is written
// and nothing is checked on a cold read; with it, as it was — and
// `createDatabase({ chain: false })` keeps it off with the plugin registered.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const core = require('../index.js');
const all = require('../src/all/all.js');
const { chain } = require('../src/chain/chain.js');
const { memory } = require('../src/memory/memory.js');

// A backend that counts the reads of chain blocks beside the one given (the chain's own index is no block).
const countingBlocks = (fsi) => {
  const blockReads = [];
  const counted = {
    read: (dir, name) => {
      if (dir.endsWith('blockchain') && name !== '.blockchain.json') blockReads.push(name);
      return fsi.read(dir, name);
    },
    write: (dir, name, content, options) => fsi.write(dir, name, content, options),
    append: (dir, name, content) => fsi.append(dir, name, content),
    exists: (dir, name) => fsi.exists(dir, name),
    remove: (dir, name) => fsi.remove(dir, name),
    list: (dir) => fsi.list(dir),
    create: (dir, name, content) => fsi.create(dir, name, content),
  };
  return { counted, blockReads };
};

describe('chain as a plugin', () => {
  it('should write no block without the plugin, with stats().chain null and validate() naming the plugin', async (t2) => {
    const fsi = memory();
    const storage = await core.createDatabase({ defer: 0, path: 'bare', fsi, logger: false });
    t2.after(() => storage.close().catch(() => {}));
    const id = await storage.insert({ a: 1 });
    assert.strictEqual(JSON.parse(await fsi.read('bare/data', `${id}.json`)).block, null);
    assert.strictEqual(await fsi.exists('bare/blockchain', '.blockchain.json'), false);
    assert.strictEqual((await storage.stats()).chain, null);
    await assert.rejects(() => storage.validate(), {
      name: 'DataError',
      code: 'ALX_ERR_NO_CHAIN',
      message:
        /the chain plugin is not registered \(createDatabase\(\{ plugins: \[chain\] \}\) from '@alexify\/syncom\/chain'\)/,
    });
    // Asking for the chain in so many words is refused, not ignored.
    await assert.rejects(() => core.createDatabase({ defer: 0, path: 'asked', fsi, logger: false, chain: true }), {
      name: 'DataError',
      code: 'ALX_ERR_PLUGIN_MISSING',
      message:
        "createDatabase({ chain: true }) needs the chain plugin: createDatabase({ plugins: [chain] }) from '@alexify/syncom/chain'",
    });
  });

  it('should verify the records of one batch against their block parsed and hashed once', async (t2) => {
    const fsi = memory();
    const { counted, blockReads } = countingBlocks(fsi);
    const options = {
      defer: 0,
      path: 'batch',
      fsi: counted,
      logger: false,
      schema: { entities: { Post: {} } },
    };
    const storage = await all.createDatabase(options);
    const rows = [];
    for (let i = 0; i < 300; i++) rows.push({ i });
    const { success: ids } = await storage.Post.bulkInsert(rows);
    assert.strictEqual(ids.length, 300);
    await storage.close();
    // Cold: every record of the batch read and verified — the one block they share read once, not 300 times.
    const reopened = await all.createDatabase(options);
    t2.after(() => reopened.close().catch(() => {}));
    blockReads.length = 0;
    for (let i = 0; i < ids.length; i++) assert.strictEqual((await reopened.get(ids[i])).i, i);
    assert.strictEqual(blockReads.length, 1, `the block read ${blockReads.length} times`);
    // A record edited under the block is still ALX_ERR_INTEGRITY, however many of its batch read well.
    await reopened.close();
    const file = JSON.parse(await fsi.read('batch/data', `${ids[7]}.json`));
    file.data.i = -1;
    await fsi.write('batch/data', `${ids[7]}.json`, JSON.stringify(file));
    const again = await all.createDatabase(options);
    t2.after(() => again.close().catch(() => {}));
    assert.strictEqual((await again.get(ids[0])).i, 0);
    await assert.rejects(() => again.get(ids[7]), { code: 'ALX_ERR_INTEGRITY' });
  });

  it('should keep the verified blocks by the records they name, and read a block once a batch where the catalog is rebuilt', async (t2) => {
    const fsi = memory();
    const { counted, blockReads } = countingBlocks(fsi);
    const options = { defer: 0, path: 'blocks', fsi: counted, logger: false, schema: { entities: { Post: {} } } };
    const storage = await all.createDatabase(options);
    // Eighteen batches of a thousand: eighteen blocks, 18 000 records named between them.
    const BLOCKS = 18;
    const picked = [];
    for (let b = 0; b < BLOCKS; b++) {
      const rows = [];
      for (let i = 0; i < 1000; i++) rows.push({ b, i });
      const { success } = await storage.Post.bulkInsert(rows);
      picked.push([success[0], success[1]]);
    }
    await storage.close();
    const reopened = await all.createDatabase(options);
    t2.after(() => reopened.close().catch(() => {}));
    blockReads.length = 0;
    for (let b = 0; b < BLOCKS; b++) assert.strictEqual((await reopened.get(picked[b][0])).b, b);
    assert.strictEqual(blockReads.length, BLOCKS, 'a block read once a batch');
    // The blocks kept name 16 384 records at most: the two used least lately were let go of, the others answer
    // another record of theirs with no read — in any order, where eight blocks kept would miss most.
    blockReads.length = 0;
    for (let b = BLOCKS - 1; b >= 2; b--) assert.strictEqual((await reopened.get(picked[b][1])).b, b);
    assert.strictEqual(blockReads.length, 0, 'sixteen blocks kept');
    assert.strictEqual((await reopened.get(picked[0][1])).b, 0);
    assert.strictEqual(blockReads.length, 1, 'the block let go of read again');
    await reopened.close();
    // No catalog to read back: one writer's rebuild checks every record against its block — read once a batch,
    // though the records come in sid order and the blocks were laid in the order written.
    const small = { ...options, path: 'rebuilt' };
    const seeded = await all.createDatabase(small);
    for (let b = 0; b < 5; b++) {
      const rows = [];
      for (let i = 0; i < 300; i++) rows.push({ b, i });
      await seeded.Post.bulkInsert(rows);
    }
    await seeded.close();
    await fsi.remove('rebuilt/index', 'catalog.json');
    blockReads.length = 0;
    const rebuilt = await all.createDatabase(small);
    t2.after(() => rebuilt.close().catch(() => {}));
    assert.strictEqual(await rebuilt.Post.count({}), 1500);
    assert.strictEqual(blockReads.length, 5, `the rebuild read ${blockReads.length} blocks for five batches`);
  });

  it('should give every write its block with the plugin and walk them in validate(); chain: false keeps it off', async (t2) => {
    const fsi = memory();
    const storage = await core.createDatabase({ defer: 0, path: 'chained', fsi, logger: false, plugins: [chain] });
    t2.after(() => storage.close().catch(() => {}));
    assert.deepStrictEqual([storage.plugins, storage.kinds], [['chain'], []]);
    const id = await storage.insert({ a: 1 });
    await storage.inc(id, 'hits', 2);
    assert.match(JSON.parse(await fsi.read('chained/data', `${id}.json`)).block, /^[0-9a-f]{64}$/);
    assert.strictEqual(await fsi.exists('chained/blockchain', '.blockchain.json'), true);
    assert.strictEqual(await storage.validate(), true);
    assert.match((await storage.stats()).chain.tail, /^[0-9a-f]{64}$/);
    // Verified on a cold read: the file edited under its block is ALX_ERR_INTEGRITY.
    await storage.close();
    const file = JSON.parse(await fsi.read('chained/data', `${id}.json`));
    file.data.a = 2;
    await fsi.write('chained/data', `${id}.json`, JSON.stringify(file));
    const reopened = await core.createDatabase({ defer: 0, path: 'chained', fsi, logger: false, plugins: [chain] });
    t2.after(() => reopened.close().catch(() => {}));
    await assert.rejects(() => reopened.get(id), { code: 'ALX_ERR_INTEGRITY' });
    // /all registers it; chain: false is the opt-out it always was.
    const off = await all.createDatabase({ defer: 0, path: 'off', fsi, logger: false, chain: false });
    t2.after(() => off.close().catch(() => {}));
    const other = await off.insert({ b: 1 });
    assert.strictEqual(JSON.parse(await fsi.read('off/data', `${other}.json`)).block, null);
    assert.strictEqual((await off.stats()).chain, null);
    await assert.rejects(() => off.validate(), {
      code: 'ALX_ERR_NO_CHAIN',
      message: /createDatabase\(\{ chain: false \}\)/,
    });
  });
});
