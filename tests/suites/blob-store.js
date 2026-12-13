'use strict';

// The contract of a blobs store of its own as a test (src/blobs/store.js): run against every store — the one in
// memory, the one over S3 through the fake SDK, and over a real S3 API where one is named. `create()` answers a
// fresh store over an empty medium; `root()` a path no other test uses. A store is asked as the wrapper asks it:
// every key a digest, every blob a Uint8Array — the door is the wrapper's, not the store's.

const { it } = require('node:test');
const assert = require('node:assert/strict');
const { isBlobStore } = require('../../src/blobs/blobs.js');

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const C = 'c'.repeat(64);
const sorted = (list) => [...list].sort();

const runBlobStoreTests = ({ create, root }) => {
  it('should be a blobs store: a name, open and remove, and no capabilities', async () => {
    const store = create();
    assert.strictEqual(isBlobStore(store), true);
    assert.strictEqual(typeof store.name, 'string');
    assert.strictEqual(store.capabilities, undefined);
    const blobs = await store.open(await root());
    for (const name of ['get', 'has', 'list', 'put', 'remove']) assert.strictEqual(typeof blobs[name], 'function');
  });

  it('should keep a blob by its digest: none at first, then the bytes as a copy in and a copy out, has, list, a put again the same, remove twice', async () => {
    const blobs = await create().open(await root());
    assert.strictEqual(await blobs.get(A), null);
    assert.strictEqual(await blobs.has(A), false);
    assert.deepStrictEqual(await blobs.list(), []);
    const bytes = new Uint8Array([1, 2, 3, 250, 0, 7]);
    await blobs.put(B, bytes);
    await blobs.put(A, new Uint8Array(70_000).fill(9));
    bytes[0] = 99;
    const read = await blobs.get(B);
    assert.ok(read instanceof Uint8Array);
    assert.deepStrictEqual([...read], [1, 2, 3, 250, 0, 7], 'a copy in: the caller’s later change is not stored');
    read[1] = 42;
    assert.deepStrictEqual([...(await blobs.get(B))], [1, 2, 3, 250, 0, 7], 'a copy out');
    const large = await blobs.get(A);
    assert.strictEqual(large.length, 70_000);
    assert.strictEqual(large[69_999], 9);
    assert.strictEqual(await blobs.has(A), true);
    assert.deepStrictEqual(sorted(await blobs.list()), [A, B]);
    await blobs.put(B, new Uint8Array([1, 2, 3, 250, 0, 7]));
    assert.deepStrictEqual(sorted(await blobs.list()), [A, B], 'the same digest once');
    await blobs.remove(A);
    await blobs.remove(A);
    await blobs.remove(C);
    assert.deepStrictEqual(await blobs.list(), [B]);
    assert.strictEqual(await blobs.get(A), null);
    assert.strictEqual(await blobs.has(A), false);
  });

  it('should remove many blobs at once where the keyspace has a way, as a removal of each would: no failure for one that is not there, nothing for none', async (t) => {
    const blobs = await create().open(await root());
    // Optional (src/blobs/store.js): a keyspace without it is swept a blob at a time.
    if (blobs.removeMany === undefined) return void t.skip('the keyspace removes one blob at a time');
    for (const digest of [A, B, C]) await blobs.put(digest, new Uint8Array([digest.charCodeAt(0)]));
    await blobs.removeMany([]);
    assert.deepStrictEqual(sorted(await blobs.list()), [A, B, C]);
    await blobs.removeMany([A, C, 'd'.repeat(64)]);
    assert.deepStrictEqual(await blobs.list(), [B]);
    assert.deepStrictEqual([await blobs.has(A), await blobs.get(C), (await blobs.get(B))[0]], [false, null, 98]);
    await blobs.removeMany([A, B]);
    assert.deepStrictEqual(await blobs.list(), []);
  });

  it('should keep a blob of no bytes, and read back every byte value', async () => {
    const blobs = await create().open(await root());
    await blobs.put(A, new Uint8Array(0));
    const empty = await blobs.get(A);
    assert.ok(empty instanceof Uint8Array);
    assert.strictEqual(empty.length, 0);
    assert.strictEqual(await blobs.has(A), true);
    const every = new Uint8Array(256);
    for (let i = 0; i < every.length; i++) every[i] = i;
    await blobs.put(B, every);
    assert.deepStrictEqual([...(await blobs.get(B))], [...every]);
  });

  it('should keep a keyspace a path: what one path put no other lists, reads or removes — nor a path that begins with it', async () => {
    const store = create();
    const base = await root();
    const one = await store.open(base);
    const nested = await store.open(`${base}/nested`);
    const sibling = await store.open(`${base}-sibling`);
    await one.put(A, new Uint8Array([1]));
    await nested.put(A, new Uint8Array([2, 2]));
    await nested.put(B, new Uint8Array([3]));
    await sibling.put(C, new Uint8Array([4]));
    assert.deepStrictEqual(await one.list(), [A], 'a path lists its own blobs, not those of a path under it');
    assert.deepStrictEqual(sorted(await nested.list()), [A, B]);
    assert.deepStrictEqual(await sibling.list(), [C]);
    assert.deepStrictEqual([...(await one.get(A))], [1], 'the same digest under another path is another blob');
    assert.deepStrictEqual([...(await nested.get(A))], [2, 2]);
    assert.strictEqual(await one.has(B), false);
    await one.remove(A);
    assert.strictEqual(await nested.has(A), true, 'a removal is its path’s alone');
    // A handle opened again reads what the first one put.
    assert.deepStrictEqual(sorted(await (await store.open(`${base}/nested`)).list()), [A, B]);
  });

  it('should take every blob of a path away with remove(path), and no other path’s; a path that holds nothing is removed already', async () => {
    const store = create();
    const base = await root();
    const one = await store.open(base);
    const nested = await store.open(`${base}/nested`);
    for (const digest of [A, B, C]) await one.put(digest, new Uint8Array([7]));
    await nested.put(A, new Uint8Array([8]));
    await store.remove(base);
    assert.deepStrictEqual(await one.list(), []);
    assert.strictEqual(await one.get(A), null);
    assert.deepStrictEqual(await nested.list(), [A], 'the path under it is another database');
    await store.remove(base);
    await store.remove(`${base}/never-opened`);
    // The keyspace is there again for what is put next.
    await one.put(B, new Uint8Array([9]));
    assert.deepStrictEqual(await one.list(), [B]);
  });

  it('should take any path a database may have: separators, dots, spaces, an underscore, letters of other scripts', async () => {
    const store = create();
    const base = await root();
    const paths = [
      `${base}/a b`,
      `${base}/./x`,
      `${base}/../x`,
      `${base}/x_y`,
      `${base}/x-y`,
      `${base}/x.y`,
      `${base}/шлях`,
      `${base}/路径`,
      `${base}\\back`,
      `${base}/%2F`,
    ];
    const handles = [];
    for (let i = 0; i < paths.length; i++) {
      const blobs = await store.open(paths[i]);
      await blobs.put(A, new Uint8Array([i]));
      handles.push(blobs);
    }
    // Each path is a keyspace of its own: none folded onto another.
    for (let i = 0; i < paths.length; i++) {
      assert.deepStrictEqual([...(await handles[i].get(A))], [i], paths[i]);
      assert.deepStrictEqual(await handles[i].list(), [A], paths[i]);
    }
    assert.deepStrictEqual(await (await store.open(base)).list(), [], 'and none of them is the path above');
  });
};

module.exports = { runBlobStoreTests };
