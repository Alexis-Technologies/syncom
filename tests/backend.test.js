'use strict';

// The backend contract in isolation: the memory adapter passes the same
// suite as node:fs and OPFS, `isFsi` reads the shape, `withSync` is what
// `durable` wraps a backend in.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { isFsi, checkFsi, withSync } = require('../src/backend.js');
const { runFsiTests } = require('./suites/fsi.js');
const { memory } = require('../src/memory/memory.js');

describe('memory()', () => {
  let n = 0;
  runFsiTests(memory(), {
    getRoot: async () => `mem-${n++}`,
    joinPath: (root, ...parts) => [root, ...parts].join('/'),
  });

  it('should report size and dump, content kept as text', async () => {
    const fsi = memory();
    await fsi.write('a', 'x.json', '{"n":1}');
    await fsi.write('a/b', 'y.txt', 'y');
    await fsi.write('a', 'x.json', 42);
    assert.strictEqual(fsi.size, 2);
    assert.deepStrictEqual(fsi.dump(), { 'a/x.json': '42', 'a/b/y.txt': 'y' });
    assert.deepStrictEqual(await fsi.list('a'), ['x.json']);
    const error = await fsi.read('a', 'nope').catch((e) => e);
    assert.strictEqual(error.code, 'ENOENT');
    assert.match(error.message, /a\/nope/);
  });
});

describe('isFsi and checkFsi', () => {
  it('should read the five functions, by name', () => {
    const fsi = memory();
    assert.strictEqual(isFsi(fsi), true);
    assert.strictEqual(isFsi(withSync({ ...fsi, sync: async () => {} })), true);
    for (const value of [null, undefined, 'fs', 42, {}, []]) assert.strictEqual(isFsi(value), false, String(value));
    for (const name of ['read', 'write', 'exists', 'remove', 'list']) {
      const broken = { read() {}, write() {}, exists() {}, remove() {}, list() {}, [name]: 'nope' };
      assert.strictEqual(isFsi(broken), false);
      assert.throws(() => checkFsi(broken, 'createDatabase({ fsi })'), {
        name: 'ArgumentError',
        message: `createDatabase({ fsi }): adapter has no ${name}()`,
      });
    }
    assert.throws(() => checkFsi(null, 'Blockchain'), { message: 'Blockchain: adapter has no read()' });
    assert.strictEqual(checkFsi(fsi, 'x'), fsi);
  });
});

describe('withSync', () => {
  it('should follow every write with sync and pass the rest through', async () => {
    const calls = [];
    const inner = memory();
    const spied = {
      read: (...args) => inner.read(...args),
      write: (...args) => inner.write(...args),
      exists: (...args) => inner.exists(...args),
      remove: (...args) => inner.remove(...args),
      list: (...args) => inner.list(...args),
      sync: async (dir, name) => void calls.push(['sync', dir, name]),
    };
    const durable = withSync(spied);
    await durable.write('d', 'f', 'content');
    assert.deepStrictEqual(calls, [['sync', 'd', 'f']]);
    assert.strictEqual(await durable.read('d', 'f'), 'content');
    assert.strictEqual(await durable.exists('d', 'f'), true);
    assert.deepStrictEqual(await durable.list('d'), ['f']);
    await durable.sync('d', 'f');
    await durable.remove('d', 'f');
    assert.strictEqual(await durable.exists('d', 'f'), false);
    assert.strictEqual(calls.length, 2);
    // A failing sync fails the write.
    spied.sync = async () => {
      throw new Error('disk full');
    };
    await assert.rejects(() => durable.write('d', 'g', 'x'), /disk full/);
  });

  it('should follow an append with sync too, a backend without append getting none', async () => {
    const calls = [];
    const inner = memory();
    const durable = withSync({ ...inner, sync: async (dir, name) => void calls.push([dir, name]) });
    await durable.append('d', 'j.jsonl', 'a\n');
    await durable.append('d', 'j.jsonl', 'b\n');
    assert.strictEqual(await durable.read('d', 'j.jsonl'), 'a\nb\n');
    assert.deepStrictEqual(calls, [
      ['d', 'j.jsonl'],
      ['d', 'j.jsonl'],
    ]);
    const { append, ...withoutAppend } = inner;
    assert.strictEqual(withSync({ ...withoutAppend, sync: async () => {} }).append, undefined);
  });

  it('should tell an atomic write it is durable, and pass forget through where the backend has it', async () => {
    const options = [];
    const forgotten = [];
    const inner = memory();
    const spied = {
      ...inner,
      write: async (dir, name, content, given) => {
        options.push(given);
        return inner.write(dir, name, content, given);
      },
      sync: async () => {},
      forget: async (dir) => void forgotten.push(dir),
    };
    const durable = withSync(spied);
    await durable.write('d', 'plain', 'x');
    await durable.write('d', 'index.json', 'x', { atomic: true, mode: 0o600 });
    assert.deepStrictEqual(options, [undefined, { atomic: true, mode: 0o600, durable: true }]);
    await durable.forget('d');
    assert.deepStrictEqual(forgotten, ['d']);
    assert.strictEqual(withSync({ ...inner, sync: async () => {} }).forget, undefined);
  });
});
