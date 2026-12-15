'use strict';

// The proofs of the streams the log holds no op of (src/proofs.js): shards of the `proofs` kv namespace, the later op of
// a stream kept, one write after another.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { ProofStore } = require('../src/proofs.js');
const { kvNamespace } = require('../src/engine.js');
const { memoryEngine } = require('../src/memory/memory.js');

const proof = (origin, seq) => [
  [1, origin, seq, 1, 'write', 'r', null, null, null, null, null, null, null],
  `sig-${seq}`,
];
const opened = async () => {
  const warned = [];
  const db = await memoryEngine().open('P', { logger: null });
  const kv = kvNamespace(db.kv, 'proofs');
  const open = () => new ProofStore(kv, { warn: (line) => warned.push(line) });
  return { kv, warned, open };
};

describe('ProofStore', () => {
  it('should hand back the proofs it kept, to a store opened after it too, and leave out what it has none of', async () => {
    const { kv, open } = await opened();
    const given = new Map();
    for (let i = 0; i < 600; i++) given.set(`n${i}@s`, proof(`n${i}`, i + 1));
    await open().keep(given);
    assert.ok((await kv.list()).length > 100, 'in shards');
    const found = await open().read([...given.keys(), 'nobody']);
    assert.deepStrictEqual(found, given);
  });

  it('should keep the later op of a stream, whichever came last, through writes at once', async () => {
    const { open } = await opened();
    const store = open();
    const writes = [];
    for (const seq of [3, 9, 5, 1]) writes.push(store.keep(new Map([['n', proof('n', seq)]])));
    await Promise.all(writes);
    assert.deepStrictEqual((await store.read(['n'])).get('n'), proof('n', 9));
  });

  it('should take a shard that does not read as holding nothing, say so, and write it anew', async () => {
    const { kv, warned, open } = await opened();
    await open().keep(new Map([['n', proof('n', 4)]]));
    const [name] = await kv.list();
    for (const text of ['{', '{"format":2,"proofs":{}}', '[]']) {
      await kv.put(name, text);
      assert.strictEqual((await open().read(['n'])).size, 0, text);
    }
    assert.deepStrictEqual(
      warned.map(({ event, shard }) => [event, shard]),
      [['proofs.unreadable', name]],
    );
    await open().keep(new Map([['n', proof('n', 5)]]));
    assert.strictEqual((await open().read(['n'])).size, 1);
  });

  it('should reject what was not written, and go on with what comes after', async () => {
    const { kv } = await opened();
    let isFull = true;
    const put = (...args) => (isFull ? Promise.reject(new Error('full')) : kv.put(...args));
    const store = new ProofStore({ ...kv, put }, { warn: () => {} });
    await assert.rejects(store.keep(new Map([['n', proof('n', 1)]])), /full/);
    isFull = false;
    await store.keep(new Map([['n', proof('n', 2)]]));
    assert.strictEqual((await store.read(['n'])).size, 1);
  });
});
