'use strict';

// The files engine over every fsi that ships: memory, node:fs, the IndexedDB
// file store (fake-indexeddb), `atRest` and `layered` — the engine contract
// suite over each, plus what the files engine alone promises: nothing on disk
// changes (its layout is the one every database had).

const { describe, it } = require('node:test');
const crypto = require('node:crypto');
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
const { withSync } = require('../src/backend.js');
const { waitUntil: waitFor } = require('./utils/mesh.js');

const turn = () => new Promise((resolve) => setImmediate(resolve));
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
  it('should read a record whose file is being written whole, once it is; one cut short and written by nobody is INTEGRITY', async () => {
    // A write in place, as a file system's is: emptied, a part of the text, the rest, a step of the test each.
    const inner = memory();
    const steps = [];
    const step = () => new Promise((resolve) => steps.push(resolve));
    let isSlow = false;
    const write = async (dir, name, text, options) => {
      if (isSlow && name === 'r.json') {
        await inner.write(dir, name, '');
        await step();
        await inner.write(dir, name, text.slice(0, 9));
        await step();
      }
      return inner.write(dir, name, text, options);
    };
    const db = await filesEngine({ ...inner, write }).open('app', { logger: null });
    const set = (value) => db.write({ records: [{ sid: 'r', stored: { data: { value }, meta: {} } }] });
    await set(1);
    isSlow = true;
    const landing = set(2);
    await waitFor(() => steps.length === 1);
    const reads = [db.records.get('r'), db.records.getMany(['r'])];
    await turn();
    steps[0]();
    await waitFor(() => steps.length === 2);
    reads.push(db.records.get('r'));
    await turn();
    steps[1]();
    await landing;
    const [first, many, third] = await Promise.all(reads);
    assert.deepStrictEqual([first.data, many.get('r').data, third.data], [{ value: 2 }, { value: 2 }, { value: 2 }]);
    // A read begun before the write and answered after it, with what it read in the middle.
    const { read } = inner;
    let isCut = true;
    const cut = filesEngine({
      ...inner,
      read: async (dir, name) => {
        const text = await read(dir, name);
        if (name !== 'r.json' || !isCut) return text;
        isCut = false;
        return text.slice(0, 5);
      },
    });
    const other = await cut.open('app', { logger: null });
    assert.deepStrictEqual((await other.records.get('r')).data, { value: 2 });
    await inner.write('app/data', 'r.json', '{"data":');
    await assert.rejects(() => other.records.get('r'), { code: 'ALX_ERR_INTEGRITY', sid: 'r', reason: 'unreadable' });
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
      'app/^ids.json',
      'app/blockchain/h.json',
      'app/data/r.json',
      'app/data/r~1.json',
      'app/index/catalog.json',
      'app/node.json',
      'app/tags/v1/data/r.json',
    ]);
    assert.deepStrictEqual(DIRS.slice(0, 3), ['', 'keys', 'blockchain']);
  });
  it('should read a record an insert makes once, a transaction of a whole batch and a bulk’s page too', async (t) => {
    const { createDatabase } = require('../src/all/all.js');
    const fsi = memory();
    // The reads of a record's file, counted: an insert reads its record to see it absent, and its landing — told so
    // (`fresh`) — reads it no more. Past 4 096 notes every note went, and each insert after paid a second read.
    let reads = 0;
    const counted = {
      ...fsi,
      read: (dir, file, ...rest) => {
        if (dir.endsWith('/data')) reads++;
        return fsi.read(dir, file, ...rest);
      },
    };
    const schema = { entities: { Item: {} } };
    const db = await createDatabase({ path: 'reads', engine: filesEngine(counted), logger: false, schema });
    t.after(() => db.close().catch(() => {}));
    const count = 10_000;
    await db.transact(async (tx) => {
      for (let i = 0; i < count; i++) await tx.insert({ sid: `t${i}`, $type: 'Item', n: i });
    });
    await db.flush();
    assert.strictEqual(reads, count, 'a read an insert, in one transaction of 10 000');
    reads = 0;
    const rows = [];
    for (let i = 0; i < count; i++) rows.push({ sid: `b${i}`, n: i });
    await db.Item.insertMany(rows);
    await db.flush();
    assert.strictEqual(reads, count, 'a bulk’s page read in one read, each record of it once');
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

// A record's `_id` under the files engine: laid in the record's file as its last member, counted by a file of the
// root no key is, written ahead of the records whose `_id`s it covers.
describe('files engine: a record’s _id', () => {
  const stored = (data) => ({
    data,
    meta: { clock: {}, base: 0, deleted: 0 },
    encrypted: false,
    timestamp: 1,
    block: null,
  });
  const COUNTER = '^ids.json';

  it('should lay the _id in the record’s file as its last member and take it out again for raw()', async () => {
    const fsi = memory();
    const db = await filesEngine(fsi).open('/laid', { logger: null });
    const record = stored({ title: 'x' });
    const { assigned } = await db.write({
      records: [
        { sid: 'r', stored: record },
        { sid: 'e', text: '{ }' },
        { sid: 'torn', text: '{"data":' },
      ],
    });
    assert.deepStrictEqual([...assigned.keys()], ['r', 'e'], 'a text that is no record gets no _id');
    const file = await fsi.read('/laid/data', 'r.json');
    assert.strictEqual(file, `${JSON.stringify(record).slice(0, -1)},"_id":${assigned.get('r')}}`);
    assert.strictEqual(await db.records.raw('r'), JSON.stringify(record), 'raw() is the text as it was handed in');
    assert.strictEqual(await fsi.read('/laid/data', 'e.json'), `{"_id":${assigned.get('e')}}`);
    assert.strictEqual(await db.records.raw('e'), '{}', 'a text row that is a record, stringified again');
    assert.strictEqual(await db.records.raw('torn'), '{"data":', 'a torn text stays as it was');
    // A stored object's own `_id` is not the medium's: the engine's is laid in last, and read back.
    await db.write({ records: [{ sid: 'r', stored: { ...record, _id: 999 } }] });
    assert.strictEqual((await db.records.get('r'))._id, assigned.get('r'));
    // The counter is no key: the root lists nothing of it, and a copy would carry nothing of it.
    assert.deepStrictEqual(await db.kv.list(''), []);
    assert.ok((await fsi.list('/laid')).includes(COUNTER));
    await db.close();
  });

  it('should write the counter ahead of the records, a block at a time, and read no file where the row names its _id', async () => {
    const base = memory();
    const order = [];
    let reads = 0;
    const fsi = {
      ...base,
      write: async (dir, name, content, options) => {
        order.push(`${dir}/${name}`);
        return base.write(dir, name, content, options);
      },
      read: async (dir, name) => {
        if (dir === '/order/data') reads++;
        return base.read(dir, name);
      },
    };
    const db = await filesEngine(fsi).open('/order', { logger: null });
    const first = await db.write({ records: [{ sid: 'a', stored: stored({ n: 1 }) }] });
    assert.deepStrictEqual(order, ['/order/^ids.json', '/order/data/a.json']);
    order.length = 0;
    // Within the block, a new record writes its file alone; past it, the counter goes first again.
    const rows = [];
    for (let i = 0; i < 300; i++) rows.push({ sid: `r${i}`, stored: stored({ i }) });
    await db.write({ records: rows });
    assert.strictEqual(order[0], '/order/^ids.json', 'the counter before any record past the block');
    assert.strictEqual(order.filter((name) => name === '/order/^ids.json').length, 1);
    order.length = 0;
    // An update that names its _id reads nothing: the row says it.
    reads = 0;
    await db.write({ records: [{ sid: 'a', stored: stored({ n: 2 }), _id: first.assigned.get('a') }] });
    assert.strictEqual(reads, 0);
    assert.deepStrictEqual(order, ['/order/data/a.json']);
    // One that names none reads the file it rewrites, once, and keeps the _id it carries.
    await db.write({ records: [{ sid: 'a', stored: stored({ n: 3 }) }] });
    assert.strictEqual(reads, 1);
    assert.strictEqual((await db.records.get('a'))._id, first.assigned.get('a'));
    await db.close();
  });

  it('should count on past the counter after a restart and past the records where the counter is gone', async () => {
    const fsi = memory();
    const one = await filesEngine(fsi).open('/restart', { logger: null });
    const made = await one.write({
      records: [
        { sid: 'a', stored: stored({}) },
        { sid: 'b', stored: stored({}) },
      ],
    });
    await one.close();
    const { to } = JSON.parse(await fsi.read('/restart', COUNTER));
    assert.ok(to >= 2);
    // Another process: a new engine over the same backend counts past the block the last one took.
    const two = await filesEngine(fsi).open('/restart', { logger: null });
    assert.strictEqual((await two.records.get('a'))._id, made.assigned.get('a'));
    const next = await two.write({ records: [{ sid: 'c', stored: stored({}) }] });
    assert.strictEqual(next.assigned.get('c'), to + 1);
    await two.close();
    // The counter lost: the records say how far the count went.
    await fsi.remove('/restart', COUNTER);
    const three = await filesEngine(fsi).open('/restart', { logger: null });
    const after = await three.write({ records: [{ sid: 'd', stored: stored({}) }] });
    assert.strictEqual(after.assigned.get('d'), to + 2);
    // One that does not read is none either.
    await fsi.write('/restart', COUNTER, 'torn');
    const four = await filesEngine(fsi).open('/restart', { logger: null });
    const last = await four.write({ records: [{ sid: 'e', stored: stored({}) }] });
    assert.strictEqual(last.assigned.get('e'), to + 3);
    await four.close();
  });

  it('should leave the counter past every _id on disk when a record’s file fails after it', async () => {
    const base = memory();
    let failing = true;
    const fsi = {
      ...base,
      write: async (dir, name, content, options) => {
        if (failing && name === 'b.json') throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
        return base.write(dir, name, content, options);
      },
    };
    const db = await filesEngine(fsi).open('/crash', { logger: null });
    const rows = [
      { sid: 'a', stored: stored({}) },
      { sid: 'b', stored: stored({}) },
    ];
    await assert.rejects(() => db.write({ records: rows }), { code: 'EIO' });
    const written = JSON.parse(await base.read('/crash/data', 'a.json'))._id;
    assert.ok(JSON.parse(await base.read('/crash', COUNTER)).to >= written, 'the counter landed first');
    failing = false;
    const again = await filesEngine(fsi).open('/crash', { logger: null });
    const { assigned } = await again.write({ records: rows });
    assert.strictEqual(assigned.has('a'), false, 'the record whose file landed keeps its _id');
    assert.ok(assigned.get('b') > written);
    assert.strictEqual((await again.records.get('a'))._id, written);
  });

  it('should read a file written by hand without an _id as it is, and give it one at its next write', async () => {
    const fsi = memory();
    await fsi.write('/hand/data', 'h.json', JSON.stringify(stored({ by: 'hand' })));
    const db = await filesEngine(fsi).open('/hand', { logger: null });
    assert.strictEqual((await db.records.get('h'))._id, undefined);
    assert.strictEqual(await db.records.raw('h'), JSON.stringify(stored({ by: 'hand' })));
    const { assigned } = await db.write({ records: [{ sid: 'h', stored: stored({ by: 'engine' }) }] });
    assert.ok(assigned.get('h') > 0);
    assert.strictEqual((await db.records.get('h'))._id, assigned.get('h'));
    await db.close();
  });

  it('should refuse a row whose _id is no local id before the backend sees it', async () => {
    const fsi = memory();
    const db = await filesEngine(fsi).open('/bad', { logger: null });
    for (const _id of [0, -1, 1.5, '7', 'x'.repeat(24), 'A'.repeat(24), null, Number.MAX_SAFE_INTEGER + 1]) {
      await assert.rejects(() => db.write({ records: [{ sid: 'r', stored: stored({}), _id }] }), INVALID_ARGUMENT);
    }
    assert.deepStrictEqual(Object.keys(fsi.dump()), [], 'nothing written');
    await db.write({ records: [{ sid: 'r', stored: stored({}), _id: 'a'.repeat(24) }] });
    assert.strictEqual((await db.records.get('r'))._id > 0, true, 'an ObjectId is a local id, not the counter’s');
    await db.close();
  });
});

describe('files engine: a unique key’s reservations', () => {
  const fileOf = (entity, key, value) => crypto.hash('sha256', JSON.stringify([entity, key, value]), 'hex');

  it('should keep a reservation as a file of the uniques namespace named by the SHA-256 of what it reserves, written whole', async () => {
    const base = memory();
    const asked = [];
    const fsi = {
      ...base,
      write: async (dir, name, content, options) => {
        if (dir.endsWith('/uniques')) asked.push([name, options]);
        return base.write(dir, name, content, options);
      },
    };
    const db = await filesEngine(fsi).open('/u', { logger: null });
    assert.strictEqual(db.capabilities.uniques, true);
    const value = JSON.stringify(['A/b', '..', 'x'.repeat(300)]);
    await db.write({ uniques: { put: [['Task', 'email', value, 'r1']] } });
    const file = fileOf('Task', 'email', value);
    assert.deepStrictEqual(asked, [[file, { atomic: true }]], 'a name of 64 hex digits, whatever the value');
    assert.deepStrictEqual(JSON.parse(base.dump()[`/u/uniques/${file}`]), {
      entity: 'Task',
      key: 'email',
      value,
      sid: 'r1',
    });
    // The core's keys of the namespace and a stray file are no reservation: listed past, never dropped.
    await db.kv.put('uniques', 'keys.json', '[["Task","email"]]');
    await base.write('/u/uniques', 'notes.txt', 'not mine');
    await db.write({ uniques: { put: [['Task', 'title', '"t"', 'r2']] } });
    assert.deepStrictEqual(await db.uniques.list('Task', 'email'), [[value, 'r1']]);
    await db.write({ uniques: { drop: [['Task', 'email']] } });
    assert.deepStrictEqual(Object.keys(base.dump()).sort(), [
      `/u/uniques/${fileOf('Task', 'title', '"t"')}`,
      '/u/uniques/keys.json',
      '/u/uniques/notes.txt',
    ]);
    // remove(path) sweeps the namespace with the rest of the layout.
    await db.close();
    await filesEngine(fsi).remove('/u');
    assert.deepStrictEqual(Object.keys(base.dump()), []);
  });

  it('should refuse a reservation the contract does not shape before the backend sees it', async () => {
    const fsi = memory();
    const db = await filesEngine(fsi).open('/bad', { logger: null });
    const sets = [
      { uniques: [] },
      { uniques: { put: {} } },
      { uniques: { put: [['', 'email', '"a"', 'r1']] } },
      { uniques: { put: [['Task', 7, '"a"', 'r1']] } },
      { uniques: { put: [['Task', 'email', 7, 'r1']] } },
      { uniques: { put: [['Task', 'email', '"a"', '../r']] } },
      { uniques: { remove: [['Task', 'email']] } },
      { uniques: { remove: [['Task']] } },
      { uniques: { drop: [['Task', '']] } },
      { uniques: { drop: 'Task' } },
    ];
    for (const set of sets) await assert.rejects(() => db.write(set), INVALID_ARGUMENT, JSON.stringify(set));
    assert.deepStrictEqual(Object.keys(fsi.dump()), [], 'nothing written');
    await db.close();
  });

  it('should read a reservation file that is none as CORRUPT, not as a value nobody holds', async () => {
    const fsi = memory();
    const db = await filesEngine(fsi).open('/torn', { logger: null });
    await db.write({ uniques: { put: [['Task', 'email', '"a"', 'r1']] } });
    const file = fileOf('Task', 'email', '"a"');
    await fsi.write('/torn/uniques', file, '{"entity":"Task"');
    await assert.rejects(() => db.uniques.get('Task', 'email', '"a"'), { code: 'ALX_ERR_CORRUPT', key: file });
    await assert.rejects(() => db.uniques.list('Task', 'email'), { code: 'ALX_ERR_CORRUPT', key: file });
    await fsi.write('/torn/uniques', file, '{"entity":"Task","key":"email"}');
    await assert.rejects(() => db.uniques.get('Task', 'email', '"a"'), { code: 'ALX_ERR_CORRUPT', key: file });
    // Written again whole, it is the reservation again.
    await db.write({ uniques: { put: [['Task', 'email', '"a"', 'r2']] } });
    assert.strictEqual(await db.uniques.get('Task', 'email', '"a"'), 'r2');
    await db.close();
  });
});

describe('files engine: the temporary files a crash left', () => {
  // A file as an atomic write leaves it when its process dies between the write and the rename.
  const leave = (dir, name) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${name}.zz_crashed-1.tmp~`), 'half a file');
  };
  const leftIn = (dir) => fs.readdirSync(dir).filter((name) => name.endsWith('.tmp~'));

  it('should take the temporary files of a process gone out of a directory, and leave its own', async (t) => {
    const dir = await createTemp();
    t.after(() => cleanupTemp(dir));
    leave(dir, 'node.json');
    leave(dir, 'catalog.json');
    fs.writeFileSync(path.join(dir, 'kept.json'), '{}');
    // What this process names its own temporary files by, read off one on its way to its name.
    const promises = require('node:fs/promises');
    const rename = promises.rename;
    let staged = null;
    promises.rename = (from, to) => {
      staged = path.basename(from);
      return rename(from, to);
    };
    try {
      await nodeFsi.write(dir, 'own.json', '{}', { atomic: true });
    } finally {
      promises.rename = rename;
    }
    assert.match(staged, /^own\.json\.[0-9a-z]+_[0-9a-z]+-\d+\.tmp~$/);
    // One of its own still on its way (the same name, a file again): a sweep meanwhile must not take it.
    fs.writeFileSync(path.join(dir, staged), 'on its way');
    assert.deepStrictEqual(await nodeFsi.list(dir), ['kept.json', 'own.json'], 'a listing shows none of them');
    assert.strictEqual(await nodeFsi.sweep(dir), 2);
    assert.deepStrictEqual(leftIn(dir), [staged], 'its own stays');
    assert.strictEqual(await nodeFsi.sweep(dir), 0);
    assert.strictEqual(
      await nodeFsi.sweep(path.join(dir, 'never-made')),
      0,
      'a directory that is not there holds none',
    );
  });

  it('should sweep a directory as it lists it, and stop at its signal: never the whole listing in hand', async (t) => {
    const dir = await createTemp();
    t.after(() => cleanupTemp(dir));
    for (let i = 0; i < 50; i++) leave(dir, `r${i}.json`);
    const stop = new AbortController();
    stop.abort();
    assert.strictEqual(await nodeFsi.sweep(dir, { signal: stop.signal }), 0, 'stopped before the first');
    assert.strictEqual(leftIn(dir).length, 50);
    assert.strictEqual(await nodeFsi.sweep(dir), 50);
    assert.deepStrictEqual(leftIn(dir), []);
    // The wrappers pass the signal on.
    leave(dir, 'x.json');
    assert.strictEqual(await withSync(nodeFsi).sweep(dir, { signal: stop.signal }), 0);
    assert.strictEqual(await layered([memory(), nodeFsi]).sweep(dir, { signal: stop.signal }), 0);
    assert.strictEqual(await atRest(nodeFsi, { key: KEY }).sweep(dir, { signal: stop.signal }), 0);
    assert.strictEqual(leftIn(dir).length, 1);
  });

  it('should end a sweep before the lock goes at close: a close stops it, and lets go of the lock after', async (t) => {
    const { createDatabase } = require('../src/all/all.js');
    const order = [];
    const backend = memory();
    // A backend that sweeps slowly — a directory a turn — and says when its lock file goes.
    const slow = {
      ...backend,
      sweep: async (dir, { signal } = {}) => {
        order.push('sweep');
        await new Promise((resolve) => setTimeout(resolve, 20));
        return signal?.aborted ? 0 : 0;
      },
      remove: async (dir, name) => {
        if (name === 'lock.json') order.push('lock.json removed');
        return backend.remove(dir, name);
      },
    };
    const db = await createDatabase({ path: '/slow-sweep', fsi: slow, logger: false, defer: 0 });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const startedMs = Date.now();
    await db.close();
    const lastSweep = order.lastIndexOf('sweep');
    assert.ok(lastSweep < order.indexOf('lock.json removed'), order.join(', '));
    // Stopped, not waited for whole: some nineteen directories at 20 ms each would be some 400 ms.
    assert.ok(order.filter((event) => event === 'sweep').length < 19, order.join(', '));
    assert.ok(Date.now() - startedMs < 1000, `closed in ${Date.now() - startedMs} ms`);
  });

  it('should sweep every directory of a database that takes an atomic write, the wrappers passing it on', async (t) => {
    const root = await createTemp();
    t.after(() => cleanupTemp(root));
    const at = path.join(root, 'db');
    const engine = filesEngine(nodeFsi);
    const db = await engine.open(at, { durable: true });
    t.after(() => db.close());
    await db.kv.put('tags/v1/index', 'catalog.json', '{}', { atomic: true });
    await db.kv.put('', 'tags.json', JSON.stringify({ tags: [{ name: 'v1' }] }), { atomic: true });
    for (const dir of ['', 'index', 'uniques', 'blobs', 'log', 'keys', 'tags/v1/index']) leave(path.join(at, dir), 'x');
    // A record's file is written in place: its directory takes no temporary file, and is not read for one.
    leave(path.join(at, 'data'), 'r1.json');
    assert.strictEqual(typeof db.sweep, 'function', 'under durable too: withSync passes it on');
    assert.strictEqual(await db.sweep(), 7);
    assert.deepStrictEqual(leftIn(path.join(at, 'data')), ['r1.json.zz_crashed-1.tmp~']);
    for (const dir of ['', 'index', 'uniques', 'blobs', 'log', 'keys', 'tags/v1/index']) {
      assert.deepStrictEqual(leftIn(path.join(at, dir)), [], dir);
    }
    // A backend that keeps no such files has no sweep, and its engine's database none; a wrapper passes one on.
    assert.strictEqual((await filesEngine(memory()).open('/m')).sweep, undefined);
    assert.strictEqual(typeof atRest(nodeFsi, { key: KEY }).sweep, 'function');
    const stack = layered([memory(), nodeFsi]);
    leave(path.join(root, 'layered'), 'y');
    assert.strictEqual(await stack.sweep(path.join(root, 'layered')), 1);
    assert.strictEqual(
      await layered([memory(), memory()]).sweep('/nowhere'),
      0,
      'no layer keeps such files: none taken',
    );
  });

  it('should sweep at a writer’s open, under its lock, and say how many — never without the lock', async (t) => {
    const { createDatabase } = require('../src/all/all.js');
    const root = await createTemp();
    t.after(() => cleanupTemp(root));
    const records = [];
    const keep = (level) => (record) => void records.push({ level, ...record });
    const logger = { debug: keep('debug'), info: keep('info'), warn: keep('warn'), error: keep('error') };
    const at = path.join(root, 'crashed');
    const first = await createDatabase({ path: at, logger: false });
    await first.insert({ title: 'kept' });
    await first.close();
    leave(at, 'node.json');
    leave(path.join(at, 'index'), 'catalog.json');
    // No lock, no sweep: another process may be writing the directory.
    const unlocked = await createDatabase({ path: at, logger, lock: false });
    await unlocked.close();
    assert.strictEqual(leftIn(at).length + leftIn(path.join(at, 'index')).length, 2, 'left under lock: false');
    assert.deepStrictEqual(
      records.filter((record) => record.event === 'storage.temp.swept'),
      [],
    );
    // The writer that holds the lock sweeps, in the background — a close stops a sweep still on its way, and the next
    // holder sweeps what is left.
    const writer = await createDatabase({ path: at, logger });
    assert.strictEqual((await writer.list()).length, 1, 'the database is as it was');
    await waitFor(() => records.some((record) => record.event === 'storage.temp.swept'));
    await writer.close();
    assert.deepStrictEqual([leftIn(at), leftIn(path.join(at, 'index'))], [[], []]);
    const swept = records.filter((record) => record.event === 'storage.temp.swept');
    assert.deepStrictEqual([swept.length, swept[0].level, swept[0].count, swept[0].path], [1, 'info', 2, at]);
    // Nothing left, nothing said.
    const again = await createDatabase({ path: at, logger });
    await again.close();
    assert.strictEqual(records.filter((record) => record.event === 'storage.temp.swept').length, 1);
  });
});
