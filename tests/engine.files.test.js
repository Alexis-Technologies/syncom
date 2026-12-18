'use strict';

// The files engine over every fsi that ships: memory, node:fs, the IndexedDB
// file store (fake-indexeddb), `atRest` and `layered` — the engine contract
// suite over each, plus what the files engine alone promises: nothing on disk
// changes (its layout is the one every database had).

const { describe, it } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { IDBFactory } = require('fake-indexeddb');
const nodeFsi = require('../src/fsi.js');
const { filesEngine, DIRS } = require('../src/files/files.js');
const { isEngine, isFsi } = require('../src/index.js');
const { memory } = require('../src/memory/memory.js');
const { layered } = require('../src/layered/layered.js');
const { atRest } = require('../src/encryption/encryption.js');
const { createIdbFsi } = require('../src/idb/idb.js');
const { runEngineTests } = require('./suites/engine.js');
const { createTemp, cleanupTemp } = require('./utils/temp.js');
const { INVALID_ARGUMENT } = require('./utils/errors.js');

const KEY = new Uint8Array(32).fill(7);
let n = 0;
const vroot = async () => `/engine-${Date.now()}-${++n}`;

describe('files engine over memory()', () => {
  runEngineTests({ create: () => filesEngine(memory()), root: vroot });
  it('should follow the backend in its capabilities: memory has create and append', () => {
    const engine = filesEngine(memory());
    assert.strictEqual(engine.name, 'files');
    assert.strictEqual(engine.capabilities.exclusiveCreate, true);
    assert.strictEqual(engine.capabilities.append, true);
    assert.strictEqual(engine.capabilities.atomicBatch, false);
    assert.strictEqual(engine.capabilities.indexes, false);
    assert.strictEqual(isFsi(engine.fsi), true);
  });
  it('should make a database the directory, the files where they always were', async () => {
    const fsi = memory();
    const db = await filesEngine(fsi).open('app', { logger: null });
    await db.kv.put('', 'node.json', '{"id":"n"}');
    await db.kv.put('index', 'catalog.json', '{}');
    await db.write({
      records: [{ sid: 'r', text: '{"data":{}}', pieces: { put: [['r~1.json', '{}']] } }],
      kv: { put: [['blockchain', 'h.json', '{}', undefined]] },
      copies: { put: [['v1', 'r', '{}']] },
    });
    assert.deepStrictEqual(Object.keys(fsi.dump()).sort(), [
      'app/blockchain/h.json',
      'app/data/r.json',
      'app/data/r~1.json',
      'app/index/catalog.json',
      'app/node.json',
      'app/tags/v1/data/r.json',
    ]);
    assert.deepStrictEqual(DIRS.slice(0, 3), ['', 'keys', 'blockchain']);
  });
  it('should refuse what is no fsi in filesEngine()', () => {
    assert.throws(() => filesEngine({ read() {} }), { name: 'ArgumentError', message: /adapter has no write\(\)/ });
    assert.strictEqual(isEngine(filesEngine(memory())), true);
  });
});

describe('files engine over node:fs', () => {
  runEngineTests({ create: () => filesEngine(nodeFsi), root: createTemp, afterEach: cleanupTemp });
});

describe('files engine over the IndexedDB file store', () => {
  runEngineTests({
    create: () => filesEngine(createIdbFsi({ indexedDB: new IDBFactory(), name: 'app' })),
    root: vroot,
  });
  it('should report the capabilities an exclusive create and no append', () => {
    const engine = filesEngine(createIdbFsi({ indexedDB: new IDBFactory(), name: 'app' }));
    assert.strictEqual(engine.capabilities.exclusiveCreate, true);
    assert.strictEqual(engine.capabilities.append, false);
  });
});

describe('files engine over atRest(memory())', () => {
  runEngineTests({ create: () => filesEngine(atRest(memory(), { key: KEY })), root: vroot });
});

describe('files engine over layered([memory(), memory()])', () => {
  runEngineTests({ create: () => filesEngine(layered([memory(), memory()])), root: vroot });
});

// What the files engine alone must get right: a name is a file, so the order
// is the sids' (not the backend's listing) and a name stays inside the directory.
describe('files engine: names that become files', () => {
  const stored = (data) => ({
    data,
    meta: { clock: {}, base: 0, deleted: 0 },
    encrypted: false,
    timestamp: 1,
    block: null,
  });

  it('should answer ids and a tag’s copies in id order whatever order the backend lists in', async () => {
    const base = memory();
    const fsi = {
      ...base,
      async list(dir) {
        return (await base.list(dir)).reverse();
      },
    };
    const db = await filesEngine(fsi).open('/order', { logger: null });
    const ids = ['a', 'a-b', 'b', 'a.b', 'Z', 'z', 'a_1'];
    const rows = [];
    for (const id of ids) rows.push({ sid: id, stored: stored({ id }) });
    await db.write({ records: rows });
    const sorted = ids.slice().sort();
    assert.deepStrictEqual(await db.records.sids(), sorted);
    const paged = [];
    let after = null;
    for (;;) {
      const page = await db.records.sids({ after, limit: 2 });
      if (page.length === 0) break;
      for (const id of page) paged.push(id);
      after = page[page.length - 1];
    }
    assert.deepStrictEqual(paged, sorted, 'paging by the last sid skips none');
    for (const id of ids) await db.copies.put('v1', id, '{}');
    assert.deepStrictEqual(await db.copies.sids('v1'), sorted);
    await db.close();
  });

  it('should write a blob whole: the files engine asks the backend for an atomic write', async () => {
    const base = memory();
    const asked = [];
    const fsi = {
      ...base,
      write: async (dir, name, content, options) => {
        if (dir.endsWith('/blobs')) asked.push(options);
        return base.write(dir, name, content, options);
      },
    };
    const db = await filesEngine(fsi).open('/blobs', { logger: null });
    await db.blobs.put('a'.repeat(64), new Uint8Array([1, 2, 3]));
    assert.deepStrictEqual(asked, [{ atomic: true }]);
    assert.deepStrictEqual(await db.blobs.get('a'.repeat(64)), new Uint8Array([1, 2, 3]));
    await db.close();
  });

  it('should refuse a name that would leave the directory before it reaches the backend', async () => {
    const db = await filesEngine(memory()).open('/names', { logger: null });
    await assert.rejects(() => db.kv.get('..', 'x'), INVALID_ARGUMENT);
    await assert.rejects(() => db.kv.put('', '../x', 'v'), INVALID_ARGUMENT);
    await assert.rejects(() => db.kv.put('', 'a/b', 'v'), INVALID_ARGUMENT);
    await assert.rejects(() => db.kv.list('a\\b'), INVALID_ARGUMENT);
    await assert.rejects(() => db.kv.has('', ''), INVALID_ARGUMENT);
    await assert.rejects(() => db.pieces.get('id', '../x'), INVALID_ARGUMENT);
    await assert.rejects(() => db.copies.get('../t', 'id'), INVALID_ARGUMENT);
    await assert.rejects(() => db.write({ kv: { put: [['', 'a/b', 'v', undefined]] } }), INVALID_ARGUMENT);
    await assert.rejects(() => db.write({ records: [{ sid: '../x', text: '{}' }] }), INVALID_ARGUMENT);
    await assert.rejects(() => db.write({ copies: { put: [['..', 'r', '{}']] } }), INVALID_ARGUMENT);
    await db.kv.put('tags/v1/index', 'catalog.json', '{}');
    assert.strictEqual(await db.kv.get('tags/v1/index', 'catalog.json'), '{}', 'a namespace is a path of keys');
    await db.close();
  });
});

// macOS and Windows fold case by default and keep device names: a name is laid down so that two names are two files.
describe('files engine: a name is a file of its own on every file system', () => {
  const stored = (data) => ({
    data,
    meta: { clock: {}, base: 0, deleted: 0 },
    encrypted: false,
    timestamp: 1,
    block: null,
  });
  const IDS = ['Abc', 'abc', 'ABC', 'con', 'CON', 'nul.x', 'com1', 'a.', 'x@Y-z_9', 'A'.repeat(128)];

  const roundTrip = async (fsi, at) => {
    const db = await filesEngine(fsi).open(at, { logger: null });
    const rows = [];
    for (const id of IDS) rows.push({ sid: id, stored: stored({ id }) });
    await db.write({
      records: rows,
      kv: {
        put: [
          ['tombstones', 'Abc', 'upper'],
          ['tombstones', 'abc', 'lower'],
        ],
      },
    });
    for (const id of IDS) assert.deepStrictEqual((await db.records.get(id)).data, { id }, id);
    assert.deepStrictEqual(await db.records.sids(), IDS.slice().sort());
    assert.strictEqual(await db.kv.get('tombstones', 'Abc'), 'upper');
    assert.strictEqual(await db.kv.get('tombstones', 'abc'), 'lower');
    await db.kv.put('local', 'Draft:One', '1');
    await db.kv.put('local', 'draft:one', '2');
    await db.kv.put('local', 'a^b', '3');
    assert.deepStrictEqual((await db.kv.list('local')).sort(), ['Draft:One', 'a^b', 'draft:one']);
    await db.write({
      copies: {
        put: [
          ['Tag1', 'Abc', 'T'],
          ['tag1', 'Abc', 't'],
        ],
      },
    });
    assert.strictEqual(await db.copies.get('Tag1', 'Abc'), 'T');
    assert.strictEqual(await db.copies.get('tag1', 'Abc'), 't');
    await db.write({ records: [{ sid: 'Big', stored: stored({}), pieces: { put: [['Big~1.json', 'P']] } }] });
    assert.strictEqual(await db.pieces.get('Big', 'Big~1.json'), 'P');
    assert.strictEqual(await db.pieces.get('big', 'big~1.json'), null);
    await db.close();
  };

  it('should keep ids that differ by case, device names and a trailing dot apart over memory()', async () => {
    const fsi = memory();
    await roundTrip(fsi, '/case');
    const files = await fsi.list('/case/data');
    assert.ok(files.includes('abc.json') && files.includes('abc^1.json') && files.includes('con^.json'), files.join());
    assert.ok(
      files.every((name) => name.length <= 160),
      'a 128-character id of capitals stays a short name',
    );
    assert.deepStrictEqual(await fsi.list('/case/local'), ['a^^b', 'draft^%3aone', 'draft^%3aone^12']);
  });

  it('should keep them apart over node:fs, where the file system may fold case', async () => {
    const root = await createTemp();
    try {
      await roundTrip(nodeFsi, root);
    } finally {
      await cleanupTemp(root);
    }
  });

  it('should leave a plain lowercase name as it is and read back only a canonical spelling', async () => {
    const fsi = memory();
    const db = await filesEngine(fsi).open('/plain', { logger: null });
    await db.kv.put('', 'catalog.json', '{}');
    assert.deepStrictEqual(await fsi.list('/plain'), ['catalog.json']);
    // Files no name lays down (a stray capital, a bitmap without one, an unknown escape) are not listed.
    for (const name of ['Abc.json', 'abc^.json', 'abc^1z.json', 'a^%41.json', 'abc^v.json']) {
      await fsi.write('/plain/data', name, '{}');
    }
    await fsi.write('/plain/data', 'abc^1.json', '{}');
    assert.deepStrictEqual(await db.records.sids(), ['Abc']);
    await db.close();
  });
});

describe('files engine: remove(path) says what it could not sweep', () => {
  it('should fail remove(path) rather than leave files behind when a directory cannot be listed', async () => {
    const base = memory();
    const fsi = {
      ...base,
      async list(dir) {
        if (dir === '/sweep/data') throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
        return base.list(dir);
      },
    };
    const engine = filesEngine(fsi);
    const db = await engine.open('/sweep', { logger: null });
    await db.kv.put('', 'node.json', '{}');
    await db.close();
    await assert.rejects(engine.remove('/sweep'), { code: 'EIO' });
    const gone = await filesEngine(base).open('/missing', { logger: null });
    await gone.close();
    await filesEngine(base).remove('/missing');
  });

  it('should sweep a tag’s two directories by its name alone in remove(path), ignoring a name that leaves the path', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'syncom-tags-'));
    try {
      const dbPath = path.join(root, 'db');
      const victim = path.join(root, 'victim');
      await nodeFsi.write(dbPath, 'node.json', '{"id":"n"}');
      await nodeFsi.write(dbPath, 'tags.json', JSON.stringify({ tags: [{ name: '../victim' }, { name: 'ok' }] }));
      await nodeFsi.write(`${dbPath}/tags/ok/data`, 'r.json', '{}');
      await nodeFsi.write(`${victim}/data`, 'r.json', '{}');
      await filesEngine(nodeFsi).remove(dbPath);
      assert.strictEqual(await nodeFsi.exists(`${victim}/data`, 'r.json'), true, 'a neighbour is not swept');
      assert.strictEqual(await nodeFsi.exists(`${dbPath}/tags/ok/data`, 'r.json'), false, 'the tag named is');
      assert.strictEqual(await nodeFsi.exists(dbPath, 'node.json'), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
