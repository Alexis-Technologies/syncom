'use strict';

// The engine over SQLite (node:sqlite): the contract suite, what a write costs
// the medium, a write set rolled back whole, a driver that answers with
// promises, a file that survives the engine's close, and the log over rows.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createDatabase } = require('../src/all/all.js');
const { runEngineTests, stored } = require('./suites/engine.js');
const { runBlobStreamTests, bytesOf, pattern } = require('./suites/blobs.js');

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
