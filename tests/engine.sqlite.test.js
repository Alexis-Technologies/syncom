'use strict';

// The engine over SQLite (node:sqlite): the contract suite, what a write costs
// the medium, a write set rolled back whole, a driver that answers with
// promises, a file that survives the engine's close, and the log over rows.

// `before`/`after` named apart: the tests below hold locals of those names.
const { describe, it, before: beforeAll, after: afterAll } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createDatabase } = require('../src/all/all.js');
const { runEngineTests, stored } = require('./suites/engine.js');
const { runBlobStreamTests, bytesOf, pattern } = require('./suites/blobs.js');
const { waitUntil } = require('./utils/mesh.js');
const { turn } = require('./utils/clock.js');

require('./utils/quiet-sqlite.js');
const { DatabaseSync } = require('node:sqlite');
const { sqliteEngine } = require('../src/sqlite/sqlite.js');

let n = 0;
const vroot = async () => `/sqlite-${++n}`;

// A driver over node:sqlite that counts the transactions begun and can make one statement fail.
const counting = ({ failing = null } = {}) => {
  let begun = 0;
  const driver = {
    open(file) {
      const conn = new DatabaseSync(file);
      return {
        exec(sql) {
          if (sql.startsWith('BEGIN')) begun++;
          return conn.exec(sql);
        },
        prepare(sql) {
          const prepared = conn.prepare(sql);
          if (failing === null || !sql.startsWith(failing)) return prepared;
          return {
            run() {
              throw new Error(`refused: ${sql}`);
            },
            get: (...params) => prepared.get(...params),
            all: (...params) => prepared.all(...params),
          };
        },
        close: () => conn.close(),
      };
    },
  };
  return { driver, begun: () => begun };
};

// A driver whose every answer is a promise: what a wrapper over an async platform binding looks like.
const asyncDriver = {
  async open(file) {
    const conn = new DatabaseSync(file);
    return {
      exec: async (sql) => conn.exec(sql),
      prepare: async (sql) => {
        const prepared = conn.prepare(sql);
        return {
          run: async (...params) => prepared.run(...params),
          get: async (...params) => prepared.get(...params),
          all: async (...params) => prepared.all(...params),
        };
      },
      close: async () => conn.close(),
    };
  },
};

describe('SQLite engine', () => {
  describe('the stream members of its blobs, in parts of a mebibyte', () => {
    runBlobStreamTests({
      open: async () => (await sqliteEngine().open(await vroot(), { logger: null })).blobs,
      ages: 1024 * 1024 + 1,
    });
  });

  it('should keep a blob as a head row and its bytes as rows of blob_parts under the head’s id, a path its own, a session’s rows named by no head', async () => {
    const database = new DatabaseSync(':memory:');
    const engine = sqliteEngine({ database });
    const one = await engine.open('/one', { logger: null });
    const two = await engine.open('/two', { logger: null });
    const a = 'a'.repeat(64);
    const whole = pattern(2_500_000);
    await one.blobs.put(a, whole);
    await two.blobs.put(a, pattern(10, 5));
    const heads = database.prepare('SELECT p, digest, id, size, count FROM blobs ORDER BY p').all();
    assert.deepStrictEqual(
      heads.map((row) => [row.p, row.digest, row.size, row.count]),
      [
        ['/one', a, 2_500_000, 3],
        ['/two', a, 10, 1],
      ],
    );
    assert.notStrictEqual(heads[0].id, a, 'never under the digest');
    const parts = () =>
      database.prepare('SELECT p, id, n, length(bytes) AS size FROM blob_parts ORDER BY p, id, n').all();
    assert.deepStrictEqual(
      parts().map((row) => [row.p, row.id, row.n, row.size]),
      [
        ['/one', heads[0].id, 0, 1024 * 1024],
        ['/one', heads[0].id, 1, 1024 * 1024],
        ['/one', heads[0].id, 2, 2_500_000 - 2 * 1024 * 1024],
        ['/two', heads[1].id, 0, 10],
      ],
    );
    // The parts lie in a table with rowids: a megabyte a row is no row for a key's own tree.
    const made = database.prepare("SELECT sql FROM sqlite_master WHERE name = 'blob_parts'").get().sql;
    assert.doesNotMatch(made, /WITHOUT ROWID/);
    const session = await one.blobs.write();
    await session.write(pattern(1024 * 1024 + 5));
    assert.strictEqual(parts().length, 5);
    assert.deepStrictEqual(await one.blobs.list(), [a]);
    await session.abort();
    assert.strictEqual(parts().length, 4);
    assert.deepStrictEqual(await bytesOf(await one.blobs.read(a, { start: 1024 * 1024 - 2, end: 1024 * 1024 + 2 })), [
      ...whole.subarray(1024 * 1024 - 2, 1024 * 1024 + 2),
    ]);
    await engine.remove('/one');
    assert.deepStrictEqual(
      parts().map((row) => row.p),
      ['/two'],
    );
    assert.deepStrictEqual([...(await two.blobs.get(a))], [...pattern(10, 5)]);
    database.close();
  });

  runEngineTests({ create: () => sqliteEngine(), root: vroot });

  it('should take the blobs with the rest on remove(path), has() reading no bytes', async () => {
    // A driver that records every statement run: what `has` asks the file for.
    const prepared = [];
    const driver = {
      open(file) {
        const conn = new DatabaseSync(file);
        return {
          exec: (sql) => conn.exec(sql),
          prepare(sql) {
            const statement = conn.prepare(sql);
            const recorded =
              (method) =>
              (...params) => {
                prepared.push(sql);
                return statement[method](...params);
              };
            return { run: recorded('run'), get: recorded('get'), all: recorded('all') };
          },
          close: () => conn.close(),
        };
      },
    };
    const engine = sqliteEngine({ driver });
    const db = await engine.open('/blobs', { logger: null });
    const digest = 'e'.repeat(64);
    await db.blobs.put(digest, new Uint8Array(100_000).fill(5));
    await db.blobs.put('f'.repeat(64), new Uint8Array([1]));
    const other = await engine.open('/other', { logger: null });
    await other.blobs.put(digest, new Uint8Array([9]));
    prepared.length = 0;
    assert.strictEqual(await db.blobs.has(digest), true);
    assert.strictEqual(await db.blobs.has('a'.repeat(64)), false);
    const asked = prepared.filter((sql) => /blob/.test(sql));
    assert.strictEqual(asked.length, 2, 'a statement a call');
    assert.ok(
      asked.every((sql) => !/\bbytes\b|blob_parts/.test(sql)),
      `has() reads a head and no part: ${asked.join(' | ')}`,
    );
    // The room: the file's pages, nothing of a volume for :memory:.
    const room = await db.estimate();
    assert.ok(room.usage > 100_000, `${room.usage} bytes of pages hold the blob`);
    assert.strictEqual(room.quota, null);
    // remove(path) takes every row of the path, the blobs among them — and no other path's.
    await engine.remove('/blobs');
    const again = await engine.open('/blobs', { logger: null });
    assert.deepStrictEqual(await again.blobs.list(), []);
    assert.strictEqual(await again.blobs.has(digest), false);
    assert.deepStrictEqual([...(await other.blobs.get(digest))], [9], 'the other path keeps its blob');
    await engine.close();
  });

  it('should report its capabilities and names: atomic write sets, exclusive create, no change stream, the file', async () => {
    const engine = sqliteEngine();
    assert.strictEqual(engine.name, 'sqlite');
    assert.strictEqual(engine.file, ':memory:');
    assert.strictEqual(engine.capabilities.atomicBatch, true);
    assert.strictEqual(engine.capabilities.exclusiveCreate, true);
    assert.strictEqual(engine.capabilities.changeStream, false);
    assert.throws(() => sqliteEngine({ file: '' }), { name: 'ArgumentError', message: /":memory:"/ });
    assert.throws(() => sqliteEngine({ driver: {} }), { name: 'ArgumentError', message: /no open\(\)/ });
    const bare = sqliteEngine({ driver: { open: () => ({}) } });
    const db = await bare.open('/x');
    await assert.rejects(() => db.kv.get('', 'a'), { name: 'ArgumentError', message: /no exec\(\) and prepare\(\)/ });
    await engine.close();
  });

  it('should make a write set ONE SQLite transaction and a database’s write cost two (the log group, the landing), the chain on too', async () => {
    const { driver, begun } = counting();
    const engine = sqliteEngine({ driver });
    const db = await engine.open('/p');
    const before = begun();
    await db.write({
      records: [
        { sid: 'a', stored: stored({ n: 1 }), pieces: { put: [['a~1.json', '{}']] } },
        { sid: 'b', stored: stored({ n: 2 }) },
      ],
      kv: { put: [['blockchain', 'h.json', '{}', undefined]] },
      copies: { put: [['v1', 'a', '{}']] },
    });
    assert.strictEqual(begun() - before, 1);
    await db.write({});
    assert.strictEqual(begun() - before, 1, 'an empty write set is nothing');
    const plain = await createDatabase({ path: '/app', engine, logger: false, defer: 0, lock: false, chain: false });
    await plain.insert({ title: 'warm' });
    let mark = begun();
    await plain.insert({ title: 'x' });
    assert.strictEqual(begun() - mark, 2, 'the log group and the landing');
    mark = begun();
    await plain.transact(async (tx) => {
      for (let i = 0; i < 50; i++) await tx.insert({ n: i });
    });
    assert.strictEqual(begun() - mark, 2, 'fifty records: the same two');
    await plain.close();
    const chained = await createDatabase({ path: '/chained', engine, logger: false, defer: 0, lock: false });
    await chained.insert({ title: 'warm' });
    mark = begun();
    await chained.insert({ title: 'x' });
    assert.strictEqual(begun() - mark, 2, 'the chain block and its tail ride in the landing');
    assert.strictEqual(await chained.validate(), true);
    await chained.close();
    await engine.close();
  });

  it('should say a file another connection holds past busy_timeout with a code, land nothing of the write and serve the next', async () => {
    // What a driver throws where the file's write lock was not had in time: node:sqlite by SQLite's result code,
    // better-sqlite3 by its name. Thrown here on demand — a real one takes busy_timeout, five seconds of the thread.
    const busy = { now: null };
    const driver = {
      open(file) {
        const conn = new DatabaseSync(file);
        return {
          exec(sql) {
            if (sql.startsWith('BEGIN') && busy.now !== null) {
              const error = busy.now;
              busy.now = null;
              throw error;
            }
            return conn.exec(sql);
          },
          prepare: (sql) => conn.prepare(sql),
          close: () => conn.close(),
        };
      },
    };
    const engine = sqliteEngine({ driver });
    const db = await engine.open('/busy');
    const set = (value) => ({ records: [{ sid: 'r', stored: stored({ n: value }) }] });
    for (const thrown of [
      Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 }),
      Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 517 }),
      Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' }),
    ]) {
      busy.now = thrown;
      await assert.rejects(db.write(set(1)), (error) => {
        assert.strictEqual(error.name, 'SyncomError');
        assert.strictEqual(error.code, 'ALX_ERR_ENGINE_UNREACHABLE');
        assert.strictEqual(error.reason, 'busy');
        assert.strictEqual(error.ms, 5000);
        assert.strictEqual(error.cause, thrown);
        return true;
      });
      assert.strictEqual(await db.records.get('r'), null, 'nothing of the set landed');
    }
    // Any other failure of the file is handed on as it is.
    const full = Object.assign(new Error('database or disk is full'), { code: 'ERR_SQLITE_ERROR', errcode: 13 });
    busy.now = full;
    await assert.rejects(db.write(set(1)), (error) => error === full);
    // The connection serves the next set.
    await db.write(set(2));
    assert.strictEqual((await db.records.get('r')).data.n, 2);
    await engine.close();
  });

  it('should roll the write set back whole when a statement throws, the connection serving the next', async () => {
    const { driver } = counting({ failing: 'INSERT OR REPLACE INTO copies' });
    const engine = sqliteEngine({ driver });
    const db = await engine.open('/p');
    await db.kv.put('', 'kept.json', '1');
    await assert.rejects(
      () =>
        db.write({
          kv: { put: [['', 'new.json', '2', undefined]], remove: [['', 'kept.json']] },
          records: [{ sid: 'r', stored: stored({ n: 1 }), pieces: { put: [['r~1.json', '{}']] } }],
          copies: { put: [['v1', 'r', '{}']] },
        }),
      { message: /refused/ },
    );
    assert.strictEqual(await db.records.get('r'), null, 'no record');
    assert.strictEqual(await db.pieces.get('r', 'r~1.json'), null, 'no piece');
    assert.strictEqual(await db.kv.get('', 'new.json'), null, 'no put');
    assert.strictEqual(await db.kv.get('', 'kept.json'), '1', 'no removal');
    await db.write({ records: [{ sid: 'r', stored: stored({ n: 2 }) }] });
    assert.deepStrictEqual((await db.records.get('r')).data, { n: 2 }, 'the next set lands');
    await engine.close();
  });

  it('should keep a unique key’s reservations as rows of their own table, in the set’s transaction, listed in the values’ UTF-8 order', async () => {
    const conn = new DatabaseSync(':memory:');
    const engine = sqliteEngine({ database: conn });
    const db = await engine.open('/u');
    assert.strictEqual(db.capabilities.uniques, true);
    await db.write({ uniques: { put: [['Task', 'email', '"a@x"', 'r1']] } });
    assert.deepStrictEqual(
      conn
        .prepare('SELECT p, entity, key, value, sid FROM uniques')
        .all()
        .map((row) => ({ ...row })),
      [{ p: '/u', entity: 'Task', key: 'email', value: '"a@x"', sid: 'r1' }],
    );
    // BINARY order is the UTF-8 bytes': a character past U+FFFF after one of U+E000–U+FFFF, where code units say before.
    const wide = '"\uFF01"';
    const astral = '"😀"';
    await db.write({
      uniques: {
        put: [
          ['Task', 'mark', astral, 'r2'],
          ['Task', 'mark', wide, 'r3'],
        ],
      },
    });
    assert.deepStrictEqual(await db.uniques.list('Task', 'mark'), [
      [wide, 'r3'],
      [astral, 'r2'],
    ]);
    assert.deepStrictEqual([astral, wide].sort(), [astral, wide], 'JavaScript’s order says the other');
    await engine.close();
    conn.close();
    // A statement of the set that fails rolls its reservations back with it.
    const { driver } = counting({ failing: 'INSERT OR REPLACE INTO copies' });
    const failing = sqliteEngine({ driver });
    const other = await failing.open('/p');
    await other.write({ uniques: { put: [['Task', 'email', '"a@x"', 'r1']] } });
    await assert.rejects(
      () =>
        other.write({
          uniques: { drop: [['Task', 'email']], put: [['Task', 'email', '"b@x"', 'r2']] },
          copies: { put: [['v1', 'r', '{}']] },
        }),
      { message: /refused/ },
    );
    assert.deepStrictEqual(await other.uniques.list('Task', 'email'), [['"a@x"', 'r1']], 'nothing of the set');
    await failing.close();
  });

  it('should serve a database over a driver that answers with promises and a reopen through the same engine', async () => {
    const engine = sqliteEngine({ driver: asyncDriver });
    const options = { path: 'app', engine, logger: false, defer: 0, lock: false };
    const db = await createDatabase(options);
    const id = await db.insert({ title: 'Draft' });
    await db.push(id, 'body', 'x'.repeat(3000));
    await db.tag('v1');
    await db.update(id, { title: 'Final' });
    assert.deepStrictEqual((await db.at('v1').get(id)).title, 'Draft');
    await db.close();
    const again = await createDatabase(options);
    assert.strictEqual(again.nodeId, db.nodeId);
    assert.strictEqual((await again.get(id)).title, 'Final');
    assert.strictEqual((await again.get(id)).body.length, 3000);
    assert.deepStrictEqual(await again.list(), [id]);
    assert.strictEqual(await again.validate(), true);
    await again.close();
    await engine.close();
  });

  it('should keep a database in a file through the engine’s close and another engine over the file, take it with remove(path) and delete the file with destroy()', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'syncom-sqlite-'));
    const file = path.join(dir, 'app.sqlite');
    try {
      const first = sqliteEngine({ file });
      const options = { path: 'store', logger: false, defer: 0, lock: false };
      const db = await createDatabase({ ...options, engine: first });
      const id = await db.insert({ title: 'Draft' });
      await db.push(id, 'body', 'y'.repeat(3000));
      await db.tag('v1');
      await db.update(id, { title: 'Final' });
      await db.close();
      await first.close();
      const second = sqliteEngine({ file });
      const again = await createDatabase({ ...options, engine: second });
      assert.strictEqual(again.nodeId, db.nodeId);
      assert.strictEqual((await again.get(id)).title, 'Final');
      assert.strictEqual((await again.get(id)).body.length, 3000);
      assert.deepStrictEqual((await again.at('v1').get(id)).title, 'Draft');
      assert.strictEqual(await again.validate(), true, 'the chain reads back');
      await again.close();
      await second.remove('store');
      const empty = await createDatabase({ ...options, engine: second });
      assert.deepStrictEqual(await empty.list(), []);
      await empty.close();
      await second.destroy();
      await assert.rejects(() => fs.access(file), { code: 'ENOENT' });
      await assert.rejects(() => fs.access(`${file}-wal`), { code: 'ENOENT' });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('should keep a record’s rowid as its _id — an UPDATE of its row, never a REPLACE — through another engine over the file', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'syncom-sqlite-ids-'));
    const file = path.join(dir, 'ids.sqlite');
    const ran = [];
    const driver = {
      open(at) {
        const conn = new DatabaseSync(at);
        return {
          exec: (sql) => conn.exec(sql),
          prepare(sql) {
            const prepared = conn.prepare(sql);
            const said =
              (fn) =>
              (...params) => {
                if (sql.includes('records')) ran.push(sql.split(' ', 3).join(' '));
                return fn(...params);
              };
            return {
              run: said(prepared.run.bind(prepared)),
              get: said(prepared.get.bind(prepared)),
              all: said(prepared.all.bind(prepared)),
            };
          },
          close: () => conn.close(),
        };
      },
    };
    try {
      const first = sqliteEngine({ file, driver });
      const db = await first.open('/p');
      const made = await db.write({
        records: [
          { sid: 'a', stored: stored({ n: 1 }) },
          { sid: 'b', stored: stored({ n: 1 }) },
        ],
      });
      ran.length = 0;
      // The core names the _id it read: one UPDATE, the rowid kept.
      await db.write({ records: [{ sid: 'a', stored: stored({ n: 2 }), _id: made.assigned.get('a') }] });
      assert.deepStrictEqual(ran, ['UPDATE records SET']);
      ran.length = 0;
      // A new record: one INSERT, its rowid the _id assigned.
      const next = await db.write({ records: [{ sid: 'c', stored: stored({ n: 1 }) }] });
      assert.deepStrictEqual(ran, ['INSERT INTO records']);
      assert.strictEqual(
        ran.some((sql) => sql.includes('REPLACE')),
        false,
      );
      const direct = new DatabaseSync(file);
      const rows = direct.prepare('SELECT id, sid FROM records WHERE p = ? ORDER BY sid').all('/p');
      direct.close();
      assert.deepStrictEqual(
        rows.map((row) => [row.sid, row.id]),
        [
          ['a', made.assigned.get('a')],
          ['b', made.assigned.get('b')],
          ['c', next.assigned.get('c')],
        ],
        'the rowid is the _id',
      );
      // The newest removed: AUTOINCREMENT hands its rowid out never again, through another engine over the file too.
      await db.write({ remove: ['c'] });
      await first.close();
      const second = sqliteEngine({ file });
      const again = await second.open('/p');
      assert.strictEqual((await again.records.get('a'))._id, made.assigned.get('a'));
      const after = await again.write({ records: [{ sid: 'c', stored: stored({ n: 2 }) }] });
      assert.ok(after.assigned.get('c') > next.assigned.get('c'));
      await second.close();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('should answer a rowid a driver reads as a BigInt as a number', async () => {
    const driver = {
      open(file) {
        const conn = new DatabaseSync(file);
        return {
          exec: (sql) => conn.exec(sql),
          prepare(sql) {
            const prepared = conn.prepare(sql);
            if (sql.includes('records')) prepared.setReadBigInts(true);
            return prepared;
          },
          close: () => conn.close(),
        };
      },
    };
    const engine = sqliteEngine({ driver });
    const db = await engine.open('/big');
    const { assigned } = await db.write({ records: [{ sid: 'r', stored: stored({}) }] });
    assert.strictEqual(typeof assigned.get('r'), 'number');
    assert.strictEqual((await db.records.get('r'))._id, assigned.get('r'));
    assert.strictEqual((await db.records.getMany(['r'])).get('r')._id, assigned.get('r'));
    await engine.close();
  });

  it('should roll back a COMMIT that fails: nothing of the set lands, the connection serves the next', async () => {
    let commits = 0;
    const driver = {
      open(file) {
        const conn = new DatabaseSync(file);
        return {
          exec(sql) {
            if (sql === 'COMMIT' && ++commits === 1) throw new Error('SQLITE_FULL: database or disk is full');
            return conn.exec(sql);
          },
          prepare: (sql) => conn.prepare(sql),
          close: () => conn.close(),
        };
      },
    };
    const engine = sqliteEngine({ driver });
    const db = await engine.open('/commit', { logger: null });
    await assert.rejects(db.write({ records: [{ sid: 'a', stored: stored({ a: 1 }) }] }), /SQLITE_FULL/);
    assert.strictEqual(await db.records.has('a'), false, 'rolled back whole');
    await db.write({ records: [{ sid: 'b', stored: stored({ b: 1 }) }] });
    assert.deepStrictEqual((await db.records.get('b')).data, { b: 1 }, 'the next set lands');
    assert.strictEqual(await db.records.has('a'), false);
    await db.close();
    await engine.close();
  });

  it('should count a log row that does not parse corrupt and leave it out, and read a meta row that does not as none', async () => {
    const database = new DatabaseSync(':memory:');
    const engine = sqliteEngine({ database });
    const options = { path: 'rows', engine, logger: false, defer: 0, lock: false, chain: false };
    const db = await createDatabase(options);
    const ids = [];
    for (let i = 0; i < 3; i++) ids.push(await db.insert({ n: i }));
    await db.close();
    database.exec("UPDATE log SET entry = 'garbage' WHERE seq = 2");
    database.exec("UPDATE meta SET value = '{not json' WHERE key = 'index'");
    const warned = [];
    const logger = { warn: (event) => warned.push(event.event), info() {}, error() {}, debug() {} };
    const again = await createDatabase({ ...options, logger });
    const { corrupt, lost } = again.stats().log;
    assert.deepStrictEqual([corrupt, lost], [1, true]);
    assert.ok(warned.includes('log.row.unreadable') && warned.includes('log.meta.unreadable'), warned.join(','));
    for (const id of ids) assert.ok(await again.get(id), 'the records are on their rows still');
    await again.close();
    database.close();
  });

  it('should keep the catalog as rows of its own table: a save writes what changed, a reopen reads them, other indexes replace them', async () => {
    const database = new DatabaseSync(':memory:');
    const engine = sqliteEngine({ database });
    const schema = { entities: { Note: { index: ['kind'] } } };
    const options = { path: 'cat', engine, logger: false, defer: 0, lock: false, chain: false, schema };
    const count = () => database.prepare("SELECT count(*) AS n FROM catalog WHERE p = 'cat'").get().n;
    const rowOf = (id) =>
      JSON.parse(database.prepare("SELECT row FROM catalog WHERE p = 'cat' AND sid = ?").get(id).row);
    const db = await createDatabase(options);
    const ids = [];
    for (let i = 0; i < 5; i++) ids.push(await db.insert({ $type: 'Note', kind: i % 2 ? 'a' : 'b' }));
    await db.close();
    assert.strictEqual(count(), 5, 'a row a record');
    assert.strictEqual(rowOf(ids[1]).fields.kind, 'a');
    const again = await createDatabase(options);
    assert.strictEqual((await again.Note.select({ kind: 'a' }).fetch()).length, 2, 'read from the rows, not rebuilt');
    await again.update(ids[1], { kind: 'b' });
    await again.delete(ids[0]);
    await again.close();
    assert.strictEqual(rowOf(ids[1]).fields.kind, 'b', 'the row that changed was written');
    assert.strictEqual(rowOf(ids[0]).gone, true, 'a tombstone is a row flagged gone');
    assert.strictEqual(count(), 5);
    const other = { ...options, schema: { entities: { Note: { index: ['kind', 'title'] } } } };
    const rebuilt = await createDatabase(other);
    await rebuilt.insert({ $type: 'Note', kind: 'c', title: 't' });
    await rebuilt.close();
    assert.strictEqual(count(), 6, 'other indexes: every row replaced, none left over');
    assert.deepStrictEqual(
      JSON.parse(database.prepare("SELECT value FROM meta WHERE p = 'cat' AND key = 'catalog'").get().value).indexes !==
        undefined,
      true,
    );
    database.close();
  });

  it('should use a connection given as it is, set it durable on request, and never close it', async () => {
    const database = new DatabaseSync(':memory:');
    database.exec('PRAGMA synchronous = NORMAL');
    const engine = sqliteEngine({ database });
    const db = await createDatabase({ path: 'd', engine, logger: false, defer: 0, lock: false, chain: false });
    assert.strictEqual(database.prepare('PRAGMA synchronous').get().synchronous, 1, 'kept as the caller set it');
    await db.insert({ n: 1 });
    await db.close();
    const durable = await createDatabase({ path: 'd', engine, logger: false, defer: 0, lock: false, durable: true });
    assert.strictEqual(database.prepare('PRAGMA synchronous').get().synchronous, 2, 'FULL once a database asked');
    await durable.close();
    await engine.close();
    await engine.destroy();
    assert.strictEqual(database.prepare('SELECT count(*) AS n FROM records').get().n, 1, 'still open, still there');
    database.close();
  });

  it('should keep the log over rows: a reopen replays the unsealed groups, a roll seals a range, compaction drops rows', async () => {
    const engine = sqliteEngine();
    const options = {
      path: '/log',
      engine,
      logger: false,
      defer: 0,
      lock: false,
      sync: { log: { rollAfter: 2 }, retention: { ops: 6 } },
    };
    const db = await createDatabase(options);
    const ids = [];
    for (let i = 0; i < 12; i++) ids.push(await db.insert({ n: i }));
    await db.flush();
    assert.ok(db.stats().log.floor > 1, 'compacted');
    await db.purge(ids[11]);
    const { floor, next, length } = db.stats().log;
    await db.close();
    const again = await createDatabase(options);
    const reopened = again.stats().log;
    assert.deepStrictEqual([reopened.floor, reopened.next, reopened.length], [floor, next, length]);
    assert.deepStrictEqual(await again.get(ids[10]), { n: 10 });
    assert.strictEqual(await again.get(ids[11]), null);
    await again.close();
    await engine.close();
    // A `:memory:` database closed is gone: the next open starts over.
    const fresh = await createDatabase(options);
    assert.deepStrictEqual(await fresh.list(), []);
    await fresh.close();
    await engine.close();
  });
});

// Several writers over one SQLite file: a directory of the describe's own, every engine made over it closed at its end
// — `fileEngine()` a file of its own, `sameFile(engine)` another engine over that one's. None is made by hand: a
// connection left open keeps its `-shm` mapped, and Windows does not remove such a file (EBUSY). The last test holds it.
describe('SQLite engine: several writers, each through a slot', () => {
  let dir = null;
  const engines = [];
  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'syncom-sqlite-slots-'));
  });
  afterAll(async () => {
    for (const engine of engines) await engine.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const opened = (options) => {
    const engine = sqliteEngine(options);
    engines.push(engine);
    return engine;
  };
  const fileEngine = (options = {}) => opened({ file: path.join(dir, `slots-${++n}.sqlite`), poll: 10, ...options });
  const sameFile = (engine, options = {}) => opened({ file: engine.file, ...options });
  // Every row of the path in every table but `changes` (what a set notes for the others), sorted: what a set that
  // lands nothing leaves as it was.
  const dump = (file, at) => {
    const direct = new DatabaseSync(file);
    try {
      const tables = ['kv', 'records', 'pieces', 'copies', 'log', 'meta', 'catalog', 'uniques'];
      const out = {};
      for (const table of tables) {
        out[table] = direct
          .prepare(`SELECT * FROM ${table} WHERE p = ?`)
          .all(at)
          .map((row) => JSON.stringify(row))
          .sort();
      }
      return out;
    } finally {
      direct.close();
    }
  };
  const conflict = (sids, uniques = []) => ({ code: 'ALX_ERR_WRITE_CONFLICT', sids, uniques });
  const noFailure = (error) => assert.fail(error);
  const opsOf = (entries) => entries.map((entry) => entry.op?.n);

  it('should say concurrent, whatever its file, and open a slot of a record sid’s class alone', async () => {
    assert.strictEqual(sqliteEngine().capabilities.concurrent, true, ':memory: — the handles of this engine');
    assert.strictEqual(fileEngine().capabilities.concurrent, true);
    assert.throws(() => sqliteEngine({ poll: 0 }), { name: 'ArgumentError', message: /poll/ });
    assert.throws(() => sqliteEngine({ poll: '10' }), { name: 'ArgumentError', message: /poll/ });
    const engine = sqliteEngine();
    for (const slot of ['', 'a/b', '.hidden', 7, {}]) {
      await assert.rejects(() => engine.open('/p', { slot }), { name: 'ArgumentError', message: /slot/ }, `${slot}`);
    }
    // A handle without a slot notes nothing and hears every slot's sets: a follower of several writers subscribes there.
    const slot = await engine.open('/p', { slot: 'a' });
    const plain = await engine.open('/p');
    const heard = [];
    const stop = plain.changes.subscribe((message) => heard.push(message));
    await slot.write({ records: [{ sid: 'r1', stored: { data: {}, meta: {}, timestamp: 1 } }] });
    await waitUntil(() => heard.length > 0, { timeout: 3000 });
    assert.deepStrictEqual(heard[0].records, ['r1']);
    stop();
    await engine.close();
  });

  it('should keep two slots’ logs apart over one path — rows, index and segments — and share every other store', async () => {
    const a = fileEngine();
    const b = sameFile(a);
    const west = await a.open('/slots', { slot: '0' });
    const east = await b.open('/slots', { slot: 'east' });
    const none = await a.open('/slots');
    const group = (first, last) => ({ first, last, onFail: noFailure });
    assert.strictEqual(await west.log.append([{ seq: 1, op: { n: 'w1' } }], null, group(1, 1)), true);
    const two = [
      { seq: 1, op: { n: 'e1' } },
      { seq: 2, op: { n: 'e2' } },
    ];
    assert.strictEqual(await east.log.append(two, null, group(1, 2)), true, 'seq 1 again: another slot’s');
    assert.strictEqual(await none.log.append([{ seq: 1, op: { n: 'n1' } }], null, group(1, 1)), true);
    await west.log.saveIndex({ floor: 1, n: 'west' });
    await east.log.saveIndex({ floor: 1, n: 'east' });
    await east.log.seal(two, 1, 2);
    const direct = new DatabaseSync(a.file);
    const rows = direct.prepare('SELECT s, seq FROM log WHERE p = ? ORDER BY s, seq').all('/slots');
    const keys = direct.prepare('SELECT key FROM meta WHERE p = ? ORDER BY key').all('/slots');
    direct.close();
    assert.deepStrictEqual(
      rows.map((row) => [row.s, row.seq]),
      [
        ['', 1],
        ['0', 1],
        ['east', 1],
        ['east', 2],
      ],
    );
    assert.deepStrictEqual(
      keys.map((row) => row.key),
      ['index:0', 'index:east', 'segments:east'],
    );
    // Opened again — through the other engine — each slot loads its own log alone.
    const loadedWest = await (await b.open('/slots', { slot: '0' })).log.load();
    assert.deepStrictEqual([opsOf(loadedWest.entries), loadedWest.index], [['w1'], { floor: 1, n: 'west' }]);
    const eastAgain = await a.open('/slots', { slot: 'east' });
    const loadedEast = await eastAgain.log.load();
    assert.deepStrictEqual([opsOf(loadedEast.entries), loadedEast.index], [['e1', 'e2'], { floor: 1, n: 'east' }]);
    assert.deepStrictEqual(eastAgain.log.segments, [{ from: 1, to: 2, count: 2 }]);
    const loadedNone = await (await b.open('/slots')).log.load();
    assert.deepStrictEqual([opsOf(loadedNone.entries), loadedNone.index], [['n1'], null]);
    // A drop and a scrub are the slot's own.
    await eastAgain.log.scrub([2], { entriesBetween: () => [{ seq: 2, op: { n: 'scrubbed' } }] });
    await eastAgain.log.drop(eastAgain.log.segments[0]);
    assert.deepStrictEqual(opsOf((await a.open('/slots', { slot: 'east' }).then((db) => db.log.load())).entries), []);
    assert.deepStrictEqual(opsOf((await a.open('/slots', { slot: '0' }).then((db) => db.log.load())).entries), ['w1']);
    // Every other store is the path's: one slot writes, the other reads.
    await west.write({ records: [{ sid: 'r', stored: stored({ n: 1 }) }], kv: { put: [['index', 'x.json', '1']] } });
    assert.deepStrictEqual((await east.records.get('r')).data, { n: 1 });
    assert.strictEqual(await east.kv.get('index', 'x.json'), '1');
    await a.remove('/slots');
    const left = dump(a.file, '/slots');
    assert.deepStrictEqual([left.log, left.meta, left.records], [[], [], []], 'every slot’s log, and the rest');
  });

  it('should count a record’s writes as its rev, answer it on get and getMany and never in its text', async () => {
    const engine = fileEngine();
    const db = await engine.open('/revs');
    const first = await db.write({ records: [{ sid: 'a', stored: stored({ n: 1 }) }] });
    assert.deepStrictEqual([...first.revs], [['a', 1]], 'every record written answers its rev');
    assert.strictEqual((await db.records.get('a')).rev, 1);
    await db.write({
      records: [
        { sid: 'a', stored: stored({ n: 2 }) },
        { sid: 'b', text: JSON.stringify(stored({})) },
      ],
    });
    const both = await db.records.getMany(['b', 'a']);
    assert.deepStrictEqual([both.get('a').rev, both.get('b').rev], [2, 1]);
    // A record read back and written again: neither its `_id` nor its `rev` lands in the text.
    const again = await db.write({ records: [{ sid: 'a', stored: await db.records.get('a') }] });
    assert.deepStrictEqual([...again.revs], [['a', 3]]);
    assert.deepStrictEqual(JSON.parse(await db.records.raw('a')), stored({ n: 2 }));
    // Removed and made again: another row, counted from 1; a record made and removed in one set answers neither.
    await db.write({ remove: ['b'] });
    await db.write({ records: [{ sid: 'b', stored: stored({}) }] });
    assert.strictEqual((await db.records.get('b')).rev, 1);
    const answer = await db.write({
      records: [
        { sid: 'a', stored: stored({ n: 4 }), rev: 3 },
        { sid: 'c', stored: stored({}), rev: 0 },
        { sid: 'b', stored: stored({ n: 5 }) },
        { sid: 'd', stored: stored({}), rev: 0 },
      ],
      remove: ['d'],
    });
    assert.deepStrictEqual(
      [...answer.revs].sort(),
      [
        ['a', 4],
        ['b', 2],
        ['c', 1],
      ],
      'every record written, the one removed none',
    );
    assert.deepStrictEqual([...answer.assigned.keys()], ['c']);
    assert.strictEqual(await db.records.get('d'), null);
  });

  it('should write nothing of a set whose rev moved — through write() or with a log group — and fail it ALX_ERR_WRITE_CONFLICT with every sid that moved', async () => {
    const engine = fileEngine();
    const mine = await engine.open('/conflict', { slot: '0' });
    const theirs = await sameFile(engine).open('/conflict', { slot: '1' });
    await mine.write({
      records: [
        { sid: 'a', stored: stored({ n: 1 }), rev: 0 },
        { sid: 'b', stored: stored({ n: 1 }), rev: 0 },
      ],
    });
    // Another writer moves b.
    await theirs.write({ records: [{ sid: 'b', stored: stored({ n: 2 }), rev: 1 }] });
    const set = {
      records: [
        { sid: 'a', stored: stored({ n: 9 }), rev: 1, pieces: { put: [['a~1.json', '{}']] } },
        { sid: 'b', stored: stored({ n: 9 }), rev: 1 },
        { sid: 'c', stored: stored({}), rev: 0 },
      ],
      kv: { put: [['index', 'x.json', '1']], remove: [['index', 'kept.json']] },
      copies: { put: [['v1', 'a', '{}']] },
      uniques: { put: [['Task', 'k', '"v"', 'a']], claim: [['Task', 'k', '"w"', 'c']] },
    };
    await mine.kv.put('index', 'kept.json', '1');
    const snapshot = dump(engine.file, '/conflict');
    await assert.rejects(() => mine.write(set), conflict(['b']));
    assert.deepStrictEqual(dump(engine.file, '/conflict'), snapshot, 'nothing of the set');
    // Rev 0 is "the record must not exist": every one that does is named.
    const made = [
      { sid: 'a', stored: stored({}), rev: 0 },
      { sid: 'new', stored: stored({}), rev: 0 },
      { sid: 'b', stored: stored({}), rev: 0 },
    ];
    await assert.rejects(() => mine.write({ records: made }), conflict(['a', 'b']));
    // With a log group: `onFail` hears the conflict, and neither the group nor the set landed.
    const failures = [];
    const options = { first: 1, last: 1, onFail: (error) => failures.push(error), with: set };
    assert.strictEqual(await mine.log.append([{ seq: 1, op: { n: 1 } }], null, options), false);
    assert.deepStrictEqual(
      [failures.length, failures[0].code, failures[0].sids, failures[0].uniques],
      [1, 'ALX_ERR_WRITE_CONFLICT', ['b'], []],
    );
    assert.deepStrictEqual(dump(engine.file, '/conflict'), snapshot, 'nothing of the group nor of the set');
    // Based on what b holds now, the set lands with its group.
    set.records[1].rev = 2;
    const answer = await mine.log.append([{ seq: 1, op: { n: 1 } }], null, { ...options, onFail: noFailure });
    assert.deepStrictEqual([...answer.revs].sort(), [
      ['a', 2],
      ['b', 3],
      ['c', 1],
    ]);
    assert.deepStrictEqual([...answer.assigned.keys()], ['c']);
    assert.deepStrictEqual((await theirs.records.get('b')).data, { n: 9 });
    assert.strictEqual(await theirs.kv.get('index', 'kept.json'), null);
    assert.deepStrictEqual(dump(engine.file, '/conflict').log.length, 1);
    await assert.rejects(() => mine.write({ records: [{ sid: 'r', stored: stored({}), rev: -1 }] }), {
      name: 'ArgumentError',
      message: /rev/,
    });
  });

  it('should grant a claim where nobody or the same sid holds the value and refuse the set whole where another does', async () => {
    const engine = fileEngine();
    const db = await engine.open('/claims', { slot: '0' });
    await db.write({
      records: [{ sid: 'r1', stored: stored({}), rev: 0 }],
      uniques: { claim: [['Task', 'email', '"a"', 'r1']] },
    });
    assert.strictEqual(await db.uniques.get('Task', 'email', '"a"'), 'r1');
    // Its own sid claims it again: granted, with the rest of the set.
    await db.write({
      records: [{ sid: 'r1', stored: stored({ n: 2 }), rev: 1 }],
      uniques: {
        claim: [
          ['Task', 'email', '"a"', 'r1'],
          ['Task', 'email', '"b"', 'r1'],
        ],
      },
    });
    assert.deepStrictEqual(await db.uniques.list('Task', 'email'), [
      ['"a"', 'r1'],
      ['"b"', 'r1'],
    ]);
    const snapshot = dump(engine.file, '/claims');
    // Another holder: refused, nothing of the set — a value of another key, or not held, would have been granted.
    const claimed = {
      records: [{ sid: 'r2', stored: stored({}), rev: 0 }],
      uniques: {
        claim: [
          ['Task', 'email', '"a"', 'r2'],
          ['Task', 'email', '"c"', 'r2'],
          ['Task', 'name', '"a"', 'r2'],
        ],
      },
    };
    await assert.rejects(() => db.write(claimed), conflict([], [['Task', 'email', '"a"', 'r1']]));
    assert.deepStrictEqual(dump(engine.file, '/claims'), snapshot, 'nothing of the set');
    // A rev that moved and a value held: both named.
    await assert.rejects(
      () =>
        db.write({
          records: [{ sid: 'r1', stored: stored({}), rev: 1 }],
          uniques: { claim: [['Task', 'email', '"b"', 'r2']] },
        }),
      conflict(['r1'], [['Task', 'email', '"b"', 'r1']]),
    );
  });

  it('should land the write set of `with` in the group’s transaction, answer it from append(), and leave neither where a log row fails', async () => {
    let refusing = false;
    const driver = {
      open(file) {
        const conn = new DatabaseSync(file);
        return {
          exec: (sql) => conn.exec(sql),
          prepare(sql) {
            const prepared = conn.prepare(sql);
            if (!sql.startsWith('INSERT OR REPLACE INTO log')) return prepared;
            return {
              run(...params) {
                if (refusing) throw new Error('refused: log');
                return prepared.run(...params);
              },
              get: (...params) => prepared.get(...params),
              all: (...params) => prepared.all(...params),
            };
          },
          close: () => conn.close(),
        };
      },
    };
    const engine = fileEngine({ driver });
    const db = await engine.open('/with', { slot: '0' });
    const set = {
      records: [{ sid: 'r', stored: stored({ n: 1 }), rev: 0, pieces: { put: [['r~1.json', '{}']] } }],
      kv: { put: [['blockchain', 'h.json', '{}']] },
      uniques: { claim: [['Task', 'n', '1', 'r']] },
    };
    const answer = await db.log.append([{ seq: 1, op: { n: 1 } }], null, {
      first: 1,
      last: 1,
      onFail: noFailure,
      with: set,
    });
    assert.deepStrictEqual([...answer.revs], [['r', 1]]);
    assert.deepStrictEqual([...answer.assigned.keys()], ['r']);
    assert.deepStrictEqual((await db.records.get('r')).data, { n: 1 });
    assert.strictEqual(await db.pieces.get('r', 'r~1.json'), '{}');
    assert.strictEqual(await db.kv.get('blockchain', 'h.json'), '{}');
    assert.strictEqual(await db.uniques.get('Task', 'n', '1'), 'r');
    const snapshot = dump(engine.file, '/with');
    refusing = true;
    const failures = [];
    const next = {
      records: [
        { sid: 'r', stored: stored({ n: 2 }), rev: 1, pieces: { remove: ['r~1.json'] } },
        { sid: 's', stored: stored({}), rev: 0 },
      ],
      kv: { put: [['blockchain', 'i.json', '{}']] },
      uniques: { claim: [['Task', 'n', '2', 's']] },
      copies: { put: [['v1', 'r', '{}']] },
    };
    const failed = await db.log.append([{ seq: 2, op: { n: 2 } }], null, {
      first: 2,
      last: 2,
      onFail: (error) => failures.push(error),
      with: next,
    });
    assert.deepStrictEqual([failed, failures.length], [false, 1]);
    assert.match(failures[0].message, /refused: log/);
    assert.deepStrictEqual(dump(engine.file, '/with'), snapshot, 'neither the group nor the set');
    // The same group lands next, and without `with` (or with none: a group of a peer's ops) an append answers true.
    refusing = false;
    const landed = await db.log.append([{ seq: 2, op: { n: 2 } }], null, {
      first: 2,
      last: 2,
      onFail: noFailure,
      with: next,
    });
    assert.strictEqual(landed.revs.size, 2);
    assert.strictEqual(
      await db.log.append([{ seq: 3, op: { n: 3 } }], null, { first: 3, last: 3, onFail: noFailure }),
      true,
    );
    const plain = { first: 4, last: 4, onFail: noFailure, with: undefined };
    assert.strictEqual(await db.log.append([{ seq: 4, op: { n: 4 } }], null, plain), true);
    const loaded = await (await sameFile(engine).open('/with', { slot: '0' })).log.load();
    assert.deepStrictEqual(opsOf(loaded.entries), [1, 2, 3, 4]);
  });

  it('should tell a slot’s handle the sets of the others — another handle of the engine, another connection — never its own', async () => {
    const engine = fileEngine();
    const other = sameFile(engine, { poll: 10 });
    const me = await engine.open('/heard', { slot: 'me' });
    const sibling = await engine.open('/heard', { slot: 'sibling' });
    const far = await other.open('/heard', { slot: 'far' });
    const heard = [];
    const stop = me.changes.subscribe((message) => heard.push(message));
    // Subscribed before anything lands: the cursor is taken on the lane at once.
    await me.write({ records: [{ sid: 'own', stored: stored({}), rev: 0 }] });
    await sibling.write({ records: [{ sid: 'near', stored: stored({}), rev: 0 }] });
    await waitUntil(() => heard.length > 0);
    await far.write({ records: [{ sid: 'x', stored: stored({}), rev: 0 }], remove: ['near'] });
    await far.write({ records: [{ sid: 'x', stored: stored({ n: 2 }), rev: 1 }] });
    await waitUntil(() => heard.flatMap((message) => message.records).includes('x'));
    // A set that writes no record notes nothing.
    await far.write({ kv: { put: [['index', 'k.json', '1']] } });
    await turn(40);
    const sids = heard.flatMap((message) => message.records);
    assert.ok(
      heard.every((message) => message.p === '/heard' && message.error === undefined),
      JSON.stringify(heard),
    );
    assert.deepStrictEqual([...new Set(sids)].sort(), ['near', 'x'], 'the others’ records and removals, not its own');
    stop();
    const count = heard.length;
    await far.write({ records: [{ sid: 'y', stored: stored({}), rev: 0 }] });
    await turn(40);
    assert.strictEqual(heard.length, count, 'nothing after the unsubscribe');
    // A handle's close ends its subscriptions; so does the engine's.
    const late = [];
    sibling.changes.subscribe((message) => late.push(message));
    await sibling.close();
    await far.write({ records: [{ sid: 'z', stored: stored({}), rev: 0 }] });
    await turn(40);
    assert.deepStrictEqual(late, []);
    me.changes.subscribe((message) => late.push(message));
    await engine.close();
    await far.write({ records: [{ sid: 'w', stored: stored({}), rev: 0 }] });
    await turn(40);
    assert.deepStrictEqual(late, [], 'the engine closed: nothing polls, nothing opens the file again');
  });

  it('should keep a listener’s throw its own, and poll once more for a set that landed while a poll ran', async () => {
    const engine = fileEngine();
    const me = await engine.open('/busy', { slot: 'me' });
    const sibling = await engine.open('/busy', { slot: 'sibling' });
    const heard = [];
    me.changes.subscribe(() => {
      throw new Error('a listener’s own');
    });
    me.changes.subscribe((message) => heard.push(...message.records));
    // Two sets on the lane at once: the second lands while the poll the first asked for waits behind it.
    await Promise.all([
      sibling.write({ records: [{ sid: 'one', stored: stored({}) }] }),
      sibling.write({ records: [{ sid: 'two', stored: stored({}) }] }),
    ]);
    await sibling.write({ records: [{ sid: 'three', stored: stored({}) }] });
    await waitUntil(() => heard.includes('three'));
    assert.deepStrictEqual([...new Set(heard)].sort(), ['one', 'three', 'two']);
  });

  it('should end a reader its next change row was trimmed before with ALX_ERR_FOLLOW_LOST, and trim what is past the window but the last row', async () => {
    const engine = fileEngine();
    const writer = await engine.open('/trim', { slot: 'w' });
    await writer.write({ records: [{ sid: 'a', stored: stored({}) }] });
    await writer.write({ records: [{ sid: 'b', stored: stored({}) }] });
    const rowsOf = () => {
      const direct = new DatabaseSync(engine.file);
      const rows = direct.prepare('SELECT n FROM changes WHERE p = ? ORDER BY n').all('/trim');
      direct.close();
      return rows.map((row) => row.n);
    };
    assert.deepStrictEqual(rowsOf(), [1, 2], 'one up from the path’s last');
    // Past the window: a handle's first note trims them — all but the last, which the next is counted from.
    const direct = new DatabaseSync(engine.file);
    direct.prepare('UPDATE changes SET at = 0 WHERE p = ?').run('/trim');
    direct.close();
    const next = await engine.open('/trim', { slot: 'n' });
    await next.write({ records: [{ sid: 'c', stored: stored({}) }] });
    assert.deepStrictEqual(rowsOf(), [2, 3]);
    // A reader whose next row is gone: a row past it written by another connection, the one before it missing.
    const reader = await sameFile(engine, { poll: 10 }).open('/trim', { slot: 'r' });
    const heard = [];
    reader.changes.subscribe((message) => heard.push(message));
    await turn(30);
    const writing = new DatabaseSync(engine.file);
    writing.prepare("INSERT INTO changes (p, n, w, sids, at) VALUES (?, 5, 'x', '[\"q\"]', 0)").run('/trim');
    writing.close();
    await waitUntil(() => heard.length > 0);
    await turn(30);
    assert.strictEqual(heard.length, 1, 'once, and the subscription is over');
    assert.deepStrictEqual(
      [heard[0].p, heard[0].error.code, heard[0].error.reason],
      ['/trim', 'ALX_ERR_FOLLOW_LOST', 'trimmed'],
    );
    // A row that does not read is the same loss.
    const garbled = [];
    reader.changes.subscribe((message) => garbled.push(message));
    await turn(30);
    const again = new DatabaseSync(engine.file);
    again.prepare("INSERT INTO changes (p, n, w, sids, at) VALUES (?, 6, 'x', '{not', 0)").run('/trim');
    again.close();
    await waitUntil(() => garbled.length > 0);
    assert.strictEqual(garbled[0].error.code, 'ALX_ERR_FOLLOW_LOST');
  });

  it('should end every subscription with the error where a poll fails, and hear again once subscribed again', async () => {
    let failing = 0;
    const driver = {
      open(file) {
        const conn = new DatabaseSync(file);
        return {
          exec: (sql) => conn.exec(sql),
          prepare(sql) {
            const prepared = conn.prepare(sql);
            if (sql !== 'PRAGMA data_version') return prepared;
            return {
              run: (...params) => prepared.run(...params),
              get(...params) {
                if (failing > 0 && failing--) throw new Error('refused: data_version');
                return prepared.get(...params);
              },
              all: (...params) => prepared.all(...params),
            };
          },
          close: () => conn.close(),
        };
      },
    };
    const engine = fileEngine({ driver });
    const db = await engine.open('/poll', { slot: 'a' });
    const writer = await sameFile(engine).open('/poll', { slot: 'b' });
    const first = [];
    const second = [];
    db.changes.subscribe((message) => first.push(message));
    db.changes.subscribe((message) => second.push(message));
    await turn(30);
    failing = 1;
    await waitUntil(() => first.length > 0 && second.length > 0);
    assert.deepStrictEqual(
      [first[0].error.message, second[0].error.message],
      ['refused: data_version', 'refused: data_version'],
    );
    const heard = [];
    db.changes.subscribe((message) => heard.push(message));
    await turn(30);
    await writer.write({ records: [{ sid: 'r', stored: stored({}) }] });
    await waitUntil(() => heard.length > 0);
    assert.deepStrictEqual(heard, [{ p: '/poll', records: ['r'] }]);
  });

  it('should rest an idle poll — twice as far apart each time, to ten polls — and ask at once again at the first news', async () => {
    let polls = 0;
    let reads = 0;
    const driver = {
      open(file) {
        const conn = new DatabaseSync(file);
        return {
          exec: (sql) => conn.exec(sql),
          prepare(sql) {
            const prepared = conn.prepare(sql);
            const isPoll = sql === 'PRAGMA data_version';
            const isRead = /FROM changes WHERE p = \? AND n > \?/.test(sql);
            if (!isPoll && !isRead) return prepared;
            const counted = (run) => {
              if (isPoll) polls++;
              else reads++;
              return run();
            };
            return {
              run: (...params) => prepared.run(...params),
              get: (...params) => counted(() => prepared.get(...params)),
              all: (...params) => counted(() => prepared.all(...params)),
            };
          },
          close: () => conn.close(),
        };
      },
    };
    const engine = fileEngine({ driver, poll: 10 });
    const db = await engine.open('/rest', { slot: 'a' });
    const heard = [];
    db.changes.subscribe((message) => heard.push(message));
    // 10, 20, 40, 80 ms apart, then every 100: a dozen looks at the file where sixty were made. Counted against the
    // time that really went by — a loaded machine stretches a pause, and its polls with it — never against 600 ms.
    await waitUntil(() => polls >= 4);
    const resting = { polls, at: Date.now() };
    await turn(600);
    const restMs = Date.now() - resting.at;
    assert.ok(
      polls - resting.polls <= Math.ceil(restMs / 100) + 1,
      `${polls - resting.polls} polls in ${restMs} ms of rest`,
    );
    // Its own writes are no news to it: alone on its connection, a writer reads no row back and asks no sooner.
    const before = { polls, reads };
    for (let i = 0; i < 20; i++) await db.write({ records: [{ sid: `own-${i}`, stored: stored({}) }] });
    assert.strictEqual(reads, before.reads, 'no row of its own read back');
    assert.ok(polls - before.polls <= 2, `${polls - before.polls} polls for twenty writes of its own`);
    assert.deepStrictEqual(heard, []);
    // Another connection writes: heard within the rest (100 ms), and asked every poll again while there is news.
    const other = await sameFile(engine).open('/rest', { slot: 'b' });
    const asking = polls;
    await other.write({ records: [{ sid: 'theirs', stored: stored({}) }] });
    await waitUntil(() => heard.length === 1);
    // Heard by the first poll after it landed (or the one in flight), whatever the time a loaded machine took.
    assert.ok(polls - asking <= 2, `heard ${polls - asking} polls after it landed`);
    const busy = polls;
    for (let i = 0; i < 5; i++) {
      await other.write({ records: [{ sid: `theirs-${i}`, stored: stored({}) }] });
      await turn(12);
    }
    await waitUntil(() => heard.length >= 2);
    assert.ok(polls - busy >= 3, `${polls - busy} polls in 60 ms of news: back to every poll`);
    // Everything the other connection wrote is heard first: its last row read with the next set's would be one
    // message of two sids (it was, once, on a loaded machine).
    await waitUntil(() => heard.some((message) => message.records?.includes('theirs-4')));
    // Another handle of the SAME connection is news to it at once: no data_version moves for it, the set kicks.
    const beside = await engine.open('/rest', { slot: 'c' });
    const count = heard.length;
    await beside.write({ records: [{ sid: 'beside', stored: stored({}) }] });
    await waitUntil(() => heard.length > count);
    assert.deepStrictEqual(heard[heard.length - 1], { p: '/rest', records: ['beside'] });
  });

  it('should lose no write of two engines over one file writing one record by its rev', async () => {
    const engine = fileEngine();
    const a = await engine.open('/race', { slot: '0' });
    const b = await sameFile(engine).open('/race', { slot: '1' });
    let conflicts = 0;
    const bump = async (db, times) => {
      for (let i = 0; i < times; i++) {
        for (;;) {
          const held = await db.records.get('counter');
          const count = held === null ? 0 : held.data.n;
          // A turn of the loop between the read and the write: the other engine may land first.
          await new Promise((resolve) => setImmediate(resolve));
          try {
            await db.write({ records: [{ sid: 'counter', stored: stored({ n: count + 1 }), rev: held?.rev ?? 0 }] });
            break;
          } catch (error) {
            if (error.code !== 'ALX_ERR_WRITE_CONFLICT') throw error;
            conflicts++;
          }
        }
      }
    };
    await Promise.all([bump(a, 15), bump(b, 15)]);
    const final = await b.records.get('counter');
    assert.deepStrictEqual([final.data.n, final.rev], [30, 30], 'thirty writes, none lost');
    assert.ok(conflicts > 0, 'the two raced');
  });

  // The last of the describe, and a test: node:test tells of an `after` that fails and exits 0 all the same.
  it('should leave no connection to a file open once every engine over it closed', async () => {
    for (const engine of engines) await engine.close();
    // SQLite takes `-wal` and `-shm` away with a file's last connection, on every platform.
    const left = (await fs.readdir(dir)).filter((name) => !name.endsWith('.sqlite'));
    assert.deepStrictEqual(left, []);
  });
});
