'use strict';

// Dumps (src/dump/dump.js): export → import as a merge gives a node what the
// source holds, record by record and tombstone by tombstone; insert keeps
// the sids, makes new ops and writes each record as it reads here; a dump of
// an older schema version comes through the lens, one of a newer is refused
// where it could not be read right; migrateStorage moves a database between engines as the same node (copy)
// or into a new one (merge).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const syncom = require('../src/all/all.js');
const { memory, memoryEngine } = require('../src/memory/memory.js');
const lean = require('../src/index.js');
const { schema: schemaPlugin } = require('../src/schema/schema.js');
const { attachments } = require('../src/attachments/attachments.js');
const { exportJSON, exportPages, exportBlobs, importJSON, migrateStorage } = require('../src/dump/dump.js');
const { SOURCE } = require('../src/symbols.js');
const { INVALID_ARGUMENT } = require('./utils/errors.js');

const schema = { entities: { Post: { index: ['kind'] }, Tag: {} } };
const openAt = async (t, path, options = {}) => {
  const db = await syncom.createDatabase({ path, fsi: memory(), defer: 0, logger: false, schema, ...options });
  t.after(() => db.close().catch(() => {}));
  return db;
};

describe('dumps', () => {
  it('should equal the source after export then import (merge) on an empty node, record by record and tombstone by tombstone', async (t2) => {
    const source = await openAt(t2, '/s');
    const ids = [];
    for (let i = 0; i < 12; i++) ids.push((await source.Post.insert({ kind: i % 2 ? 'a' : 'b', n: i })).sid);
    await source.inc(ids[0], 'hits', 3);
    await source.add(ids[1], 'tags', ['x', 'y']);
    await source.push(ids[2], 'body', 'hello');
    await source.treeMove(ids[3], 'outline', 'r');
    await source.Tag.insert({ name: 't' });
    await source.delete(ids[4], { data: { why: 'gone' } });
    await source.purge(ids[5]);
    // Revived above its tombstone by a peer's whole-record write: alive. Another holds a peer's field op above
    // its tombstone: dead all the same (delete wins), the field in its meta.
    await source.delete(ids[6]);
    await source.delete(ids[7]);
    const dead = await source[SOURCE].entry(ids[7]);
    const above = (seq, type, id) => ({
      origin: 'peer',
      seq,
      ts: dead.meta.deleted[0] + seq,
      type,
      sid: id,
      data: { back: true, $type: 'Post' },
    });
    await source.applyRemote([above(1, 'write', ids[6]), above(2, 'set', ids[7])]);
    assert.strictEqual((await source.get(ids[6])).back, true);
    assert.strictEqual(await source.get(ids[7]), null);
    assert.strictEqual((await source[SOURCE].entry(ids[7])).data.back, true, 'held in the tombstone, unseen');
    const dump = await exportJSON(source);
    assert.strictEqual(dump.format, 1);
    assert.strictEqual(dump.node, source.nodeId);
    assert.deepStrictEqual(dump.schema, { version: source.schemaInfo.version, hash: source.schemaInfo.hash });
    assert.deepStrictEqual(dump.kinds, ['text', 'tree']);
    assert.strictEqual(dump.eventId, source.log.lastEventId);
    assert.strictEqual(dump.records.length, 13, 'live records and tombstones, the purged one too');
    assert.ok(dump.records.every((record) => record.meta && typeof record.meta === 'object'));
    const byId = new Map(dump.records.map((record) => [record.sid, record]));
    assert.strictEqual(byId.get(ids[4]).deleted, true, 'a tombstone');
    assert.strictEqual(byId.get(ids[5]).deleted, true, 'a purge');
    assert.strictEqual(byId.get(ids[6]).deleted, false, 'revived: alive');
    assert.strictEqual(byId.get(ids[7]).deleted, true, 'a field op above the tombstone: dead');
    assert.strictEqual(byId.get(ids[0]).deleted, false);
    // JSON through and through.
    const text = JSON.stringify(dump);
    const target = await openAt(t2, '/t');
    assert.deepStrictEqual(await importJSON(target, JSON.parse(text)), {
      mode: 'merge',
      records: 13,
      blobs: 0,
      missing: [],
    });
    for (const id of ids) {
      assert.deepStrictEqual(await target.get(id), await source.get(id), id);
      const [mine, theirs] = [await source[SOURCE].entry(id), await target[SOURCE].entry(id)];
      assert.deepStrictEqual(theirs.data, mine.data, `${id} data`);
      assert.deepStrictEqual(theirs.meta.deleted, mine.meta.deleted, `${id} tombstone`);
      assert.deepStrictEqual(theirs.meta.purged ?? null, mine.meta.purged ?? null, `${id} purge`);
    }
    assert.deepStrictEqual(await target.list(), await source.list());
    assert.strictEqual(await target.Post.count({ kind: 'a' }), await source.Post.count({ kind: 'a' }));
    assert.ok(target.log.length >= 13, 'one merge op per record, this node’s own');
    // Pages, collections, scopes, the live data alone.
    const pages = [];
    for await (const page of exportPages(source, { collections: ['Post'], limit: 5 })) pages.push(page.length);
    // Every Post, the tombstone too; the Tag left out — and the purged one, whose collection is erased with it.
    assert.strictEqual(
      pages.reduce((sum, n) => sum + n, 0),
      11,
    );
    assert.ok(pages.length >= 3 && pages.every((n) => n <= 5), 'pages of five records at most');
    const plain = await exportJSON(source, { meta: false, collections: ['Tag'] });
    assert.strictEqual(plain.meta, false);
    assert.deepStrictEqual(
      plain.records.map((record) => Object.keys(record)),
      [['sid', 'data']],
    );
    assert.deepStrictEqual(plain.records[0].data, { name: 't', $type: 'Tag' });
    // Insert: the sids kept, new ops of this node; a foreign dump the same way; a tombstone deletes.
    const other = await openAt(t2, '/o');
    const logged = other.log.length;
    assert.deepStrictEqual(
      await importJSON(
        other,
        {
          records: [
            { sid: 'x1', data: { kind: 'a', n: 1, $type: 'Post' } },
            { sid: 'x2', data: { n: 2 } },
          ],
        },
        { mode: 'insert' },
      ),
      { mode: 'insert', records: 2, blobs: 0, missing: [] },
    );
    assert.deepStrictEqual(await other.Post.get('x1'), { kind: 'a', n: 1, $type: 'Post' });
    assert.deepStrictEqual(await other.get('x2'), { n: 2 });
    assert.strictEqual(other.log.length - logged, 2, 'new ops');
    assert.ok(other.log.entriesOf('x1')[0].op.origin === other.nodeId);
    await importJSON(other, dump, { mode: 'insert' });
    assert.strictEqual(await other.get(ids[4]), null, 'a tombstone deletes');
    assert.deepStrictEqual(await other.get(ids[0]), await source.get(ids[0]));
    assert.deepStrictEqual(await other.get(ids[6]), await source.get(ids[6]), 'a revived record stays alive');
    assert.strictEqual(await other.get(ids[7]), null, 'a tombstone with a field op above it deletes');
    assert.strictEqual(await other.get(ids[5]), null, 'a purge deletes');
    // A foreign record flagged dead deletes; a dump of another format is refused.
    await importJSON(other, { records: [{ sid: 'x2', data: {}, deleted: true }] }, { mode: 'insert' });
    assert.strictEqual(await other.get('x2'), null);
    await assert.rejects(importJSON(other, { ...dump, format: 2 }), /format 2/);
    // No meta: no merge.
    await assert.rejects(importJSON(target, { records: [{ sid: 'y', data: {} }] }), INVALID_ARGUMENT);
    await assert.rejects(importJSON(target, { records: [{ sid: 'bad id', data: {} }] }), INVALID_ARGUMENT);
    await assert.rejects(importJSON(target, dump, { mode: 'nope' }), INVALID_ARGUMENT);
    await assert.rejects(exportJSON({}), INVALID_ARGUMENT);
  });

  it('should copy a database with migrateStorage as the same node (its id and vector) or merge it into a new one', async (t2) => {
    const from = memoryEngine();
    const to = memoryEngine();
    let db = await syncom.createDatabase({ engine: from, path: 'm', defer: 0, logger: false, schema });
    const ids = [];
    for (let i = 0; i < 20; i++) ids.push((await db.Post.insert({ kind: 'k', n: i })).sid);
    await db.delete(ids[0]);
    const { nodeId, vector } = db;
    const held = JSON.parse(JSON.stringify(vector));
    await db.close();
    const counts = await migrateStorage({ from, to, path: 'm', batch: 7 });
    assert.strictEqual(counts.records, 20);
    db = await syncom.createDatabase({ engine: to, path: 'm', defer: 0, logger: false, schema });
    assert.strictEqual(db.nodeId, nodeId, 'the same node');
    assert.deepStrictEqual(JSON.parse(JSON.stringify(db.vector)), held, 'the same vector');
    assert.strictEqual(await db.Post.count(), 19);
    await db.update(ids[1], { n: 100 });
    assert.strictEqual((await db.Post.get(ids[1])).n, 100);
    // Merge: a new node holding the same records.
    const fresh = await openAt(t2, '/fresh');
    assert.deepStrictEqual(await migrateStorage({ from: db, to: fresh, mode: 'merge', batch: 6 }), {
      mode: 'merge',
      records: 20,
      blobs: 0,
      missing: [],
    });
    assert.notStrictEqual(fresh.nodeId, nodeId);
    assert.strictEqual(await fresh.Post.count(), 19);
    assert.deepStrictEqual(await fresh.get(ids[1]), await db.get(ids[1]));
    assert.strictEqual(await fresh.get(ids[0]), null);
    await db.close();
    await assert.rejects(migrateStorage({ from: db, to: fresh, mode: 'nope' }), INVALID_ARGUMENT);
    await assert.rejects(migrateStorage({ from: {}, to: fresh, mode: 'merge' }), INVALID_ARGUMENT);
  });
});

// `title` of version 1 is `name` from version 2 on.
const renamed = { 2: { Post: { up: ({ title, ...rest }) => ({ ...rest, name: title }) } } };
const first = { version: 1, entities: { Post: {} } };
const second = { version: 2, entities: { Post: {} }, migrations: renamed };
const memoryAt = async (t, options = {}) => {
  const db = await syncom.createDatabase({ engine: memoryEngine(), path: 'd', defer: 0, logger: false, ...options });
  t.after(() => db.close().catch(() => {}));
  return db;
};
// A dump as a file carries it.
const carried = (dump) => JSON.parse(JSON.stringify(dump));

describe('dumps: an insert writes a record as it reads', () => {
  it('should bring the records of an older version to this one, with their meta or without it, whether or not the schemas have a snapshot', async (t) => {
    for (const hasSnapshot of [false, true]) {
      const of = (schemaOf, fields) => (hasSnapshot ? { ...schemaOf, snapshot: { Post: fields } } : schemaOf);
      const source = await memoryAt(t, { schema: of(first, ['title']) });
      const { sid: id } = await source.Post.insert({ title: 'one', n: 1 });
      for (const meta of [true, false]) {
        const dump = carried(await exportJSON(source, { meta }));
        const target = await memoryAt(t, { schema: of(second, ['name']) });
        await importJSON(target, dump, { mode: 'insert' });
        const label = `snapshot ${hasSnapshot}, meta ${meta}`;
        assert.deepStrictEqual(await target.Post.get(id), { n: 1, name: 'one', $type: 'Post' }, label);
        const entry = await target[SOURCE].entry(id);
        assert.strictEqual(entry.meta.v, 2, `${label}: written as this version`);
        assert.strictEqual('title' in entry.data, false, `${label}: nothing of the old shape is stored`);
        assert.strictEqual((await target.migrate()).migrated, 0, `${label}: nothing is left to migrate`);
      }
    }
  });

  it('should read a dump without meta as the version of the node that made it, whatever version its records were stored at', async (t) => {
    const source = await memoryAt(t, { schema: first });
    const { sid: id } = await source.Post.insert({ title: 'one' });
    const upgraded = await memoryAt(t, { schema: second });
    await importJSON(upgraded, carried(await exportJSON(source)));
    assert.strictEqual((await upgraded[SOURCE].entry(id)).meta.v, 1, 'joined as it was: the lens reads it');
    const plain = carried(await exportJSON(upgraded, { meta: false }));
    assert.deepStrictEqual(plain.records[0].data, { name: 'one', $type: 'Post' });
    const target = await memoryAt(t, { schema: second });
    await importJSON(target, plain, { mode: 'insert' });
    assert.deepStrictEqual(await target.Post.get(id), { name: 'one', $type: 'Post' }, 'migrated once, not twice');
  });

  it('should take records that name no version as this one, and as the version the caller names', async (t) => {
    const target = await memoryAt(t, { schema: second });
    await importJSON(target, { records: [{ sid: 'now', data: { name: 'n', $type: 'Post' } }] }, { mode: 'insert' });
    assert.deepStrictEqual(await target.Post.get('now'), { name: 'n', $type: 'Post' });
    // A `meta` of somebody else's making is no meta: the record is its data all the same.
    const meta = { revision: '3-abc' };
    await importJSON(target, { records: [{ sid: 'own', data: { name: 'm' }, meta }] }, { mode: 'insert' });
    assert.deepStrictEqual(await target.get('own'), { name: 'm' });
    const old = { schema: { version: 1 }, records: [{ sid: 'old', data: { title: 'o', $type: 'Post' } }] };
    await importJSON(target, old, { mode: 'insert' });
    assert.deepStrictEqual(await target.Post.get('old'), { name: 'o', $type: 'Post' });
    assert.deepStrictEqual(old.records[0].data, { title: 'o', $type: 'Post' }, 'the dump is the caller’s still');
  });

  it('should keep a tree whose nodes carry fields, and a list whose elements do, as they read', async (t) => {
    const source = await memoryAt(t, { schema: first });
    const { sid: id } = await source.Post.insert({ title: 'one', profile: { zip: 1 } });
    await source.treeMove(id, 'outline', 'r');
    await source.update(id, { 'outline/r/title': 'root', 'profile/city': 'Kyiv' });
    await source.push(id, 'items', [{ t: 'x' }, { t: 'y' }]);
    const [element] = await source.elements(id, 'items');
    await source.update(id, { [`items/${element}/note`]: 'seen' });
    const read = await source.Post.get(id);
    assert.ok(Array.isArray(read.outline) && Array.isArray(read.items));
    for (const meta of [true, false]) {
      const target = await memoryAt(t, { schema: first });
      await importJSON(target, carried(await exportJSON(source, { meta })), { mode: 'insert' });
      assert.deepStrictEqual(await target.Post.get(id), read, `meta ${meta}`);
    }
  });

  it('should keep the value of a field whose kind no plugin here knows', async (t) => {
    const source = await memoryAt(t, { schema: first });
    const { sid: id } = await source.Post.insert({ title: 'one' });
    await source.push(id, 'body', 'hello');
    await source.treeMove(id, 'outline', 'r');
    await source.update(id, { 'outline/r/title': 'root' });
    const target = await lean.createDatabase({
      engine: memoryEngine(),
      path: 'lean',
      defer: 0,
      logger: false,
      schema: first,
      plugins: [schemaPlugin],
    });
    t.after(() => target.close());
    await importJSON(target, carried(await exportJSON(source)), { mode: 'insert' });
    const read = await target.get(id);
    assert.strictEqual(read.body, 'hello');
    assert.deepStrictEqual(read.outline, [{ id: 'r', children: [] }], 'the tree as it was rendered, its fields apart');
  });

  it('should lay an attachment as a field of its own, whichever shape the dump holds it in', async (t) => {
    const options = { schema: first, plugins: [attachments()] };
    const source = await memoryAt(t, options);
    const { sid: id } = await source.Post.insert({ title: 'one' });
    const entry = await source.attachments.put(id, 'a.txt', 'AAA', { type: 'text/plain' });
    for (const meta of [true, false]) {
      const target = await memoryAt(t, options);
      await importJSON(target, carried(await exportJSON(source, { meta })), { mode: 'insert' });
      assert.deepStrictEqual((await target[SOURCE].entry(id)).data['_attachments/a.txt'], entry, `meta ${meta}`);
      assert.deepStrictEqual(await target.attachments.list(id), [{ name: 'a.txt', ...entry }]);
      await target.attachments.remove(id, 'a.txt');
      assert.deepStrictEqual(await target.attachments.list(id), [], `meta ${meta}: removed`);
    }
    // What is no register under the name stays as it was given: another database's stubs.
    const target = await memoryAt(t, options);
    const stubs = { 'b.txt': { stub: true, revpos: 2 } };
    await importJSON(target, { records: [{ sid: 'x', data: { _attachments: stubs } }] }, { mode: 'insert' });
    assert.deepStrictEqual((await target.get('x'))._attachments, stubs);
  });
});

describe('dumps: the version a dump is of', () => {
  const isEmpty = async (db, label) => {
    assert.deepStrictEqual(await db.list(), [], `${label}: nothing landed`);
    assert.strictEqual(db.log.length, 0, `${label}: nothing was logged`);
  };

  it('should merge a dump of an older version as it is and read it through the lens, with a snapshot or without one', async (t) => {
    for (const snapshots of [null, [{ Post: ['title'] }, { Post: ['name'] }]]) {
      const of = (schemaOf, at) => (snapshots === null ? schemaOf : { ...schemaOf, snapshot: snapshots[at] });
      const source = await memoryAt(t, { schema: of(first, 0) });
      const { sid: id } = await source.Post.insert({ title: 'one' });
      const target = await memoryAt(t, { schema: of(second, 1) });
      assert.strictEqual((await importJSON(target, carried(await exportJSON(source)))).records, 1);
      assert.deepStrictEqual(await target.Post.get(id), { name: 'one', $type: 'Post' });
      assert.strictEqual((await target.migrate()).migrated, 1, 'of its own version until it is migrated');
    }
  });

  it('should merge a dump of a newer version, each record of its own version', async (t) => {
    const source = await memoryAt(t, { schema: second });
    const { sid: id } = await source.Post.insert({ name: 'new' });
    const dump = carried(await exportJSON(source));
    const target = await memoryAt(t, { schema: first });
    await importJSON(target, dump);
    assert.deepStrictEqual(await target.Post.get(id), { name: 'new', $type: 'Post' });
    assert.strictEqual((await target[SOURCE].entry(id)).meta.v, 2, 'of its own version: an upgrade lenses it no more');
  });

  it('should hold the newer records of a merged dump where newer versions are held, and dump them on', async (t) => {
    const source = await memoryAt(t, { schema: second });
    const { sid: id } = await source.Post.insert({ name: 'new' });
    const engine = memoryEngine();
    const options = { engine, path: 'held', schema: { ...first, ahead: 'hold' } };
    const holding = await memoryAt(t, options);
    const own = await holding.Post.insert({ title: 'old' });
    const dump = carried(await exportJSON(source));
    assert.strictEqual((await importJSON(holding, dump)).records, 1);
    assert.strictEqual(await holding.get(id), null);
    assert.strictEqual(holding.log.held().length, 1);
    // Its own dump holds both, and comes back to a node of the same version.
    const again = carried(await exportJSON(holding));
    assert.deepStrictEqual(again.records.map((record) => record.sid).sort(), [id, own.sid].sort());
    assert.deepStrictEqual(
      (await exportJSON(holding, { meta: false })).records.map((record) => record.sid),
      [own.sid],
      'what reads here alone',
    );
    const restored = await memoryAt(t, { schema: { ...first, ahead: 'hold' } });
    await importJSON(restored, again);
    assert.deepStrictEqual(await restored.list(), [own.sid]);
    assert.strictEqual(restored.log.held().length, 1);
    await holding.close();
    const upgraded = await memoryAt(t, { engine, path: 'held', schema: second });
    assert.deepStrictEqual(await upgraded.Post.get(id), { name: 'new', $type: 'Post' });
    assert.deepStrictEqual(await upgraded.Post.get(own.sid), { name: 'old', $type: 'Post' });
  });

  it('should refuse to insert a dump of a newer version, whole and whatever the caller forces: it would be stamped as this one', async (t) => {
    const source = await memoryAt(t, { schema: second });
    const { sid: id } = await source.Post.insert({ name: 'new' });
    const refusal = { code: 'ALX_ERR_SCHEMA_MISMATCH', reason: 'version', expected: 1, given: 2 };
    for (const meta of [true, false]) {
      const dump = carried(await exportJSON(source, { meta }));
      dump.records.unshift({
        sid: 'aa',
        data: { title: 'first', $type: 'Post' },
        ...(meta ? { meta: { clock: {} } } : {}),
      });
      const target = await memoryAt(t, { schema: first });
      for (const force of [false, true]) {
        await assert.rejects(importJSON(target, dump, { mode: 'insert', force }), refusal);
      }
      await isEmpty(target, `meta ${meta}`);
    }
    await source.delete(id);
    const target = await memoryAt(t, { schema: first });
    await importJSON(target, carried(await exportJSON(source)), { mode: 'insert' });
    assert.deepStrictEqual(await target.list(), [], 'a tombstone deletes: it is in no shape');
  });

  it('should refuse a dump of this version under another schema hash in either mode, unless forced', async (t) => {
    const source = await memoryAt(t, { schema: { ...first, snapshot: { Post: ['title'] } } });
    const { sid: id } = await source.Post.insert({ title: 'one' });
    const schemaOf = { ...first, snapshot: { Post: ['title', 'due'] } };
    for (const mode of ['merge', 'insert']) {
      const target = await memoryAt(t, { schema: schemaOf });
      const dump = carried(await exportJSON(source));
      await assert.rejects(importJSON(target, dump, { mode }), {
        code: 'ALX_ERR_SCHEMA_MISMATCH',
        reason: 'hash',
        expected: target.schemaInfo.hash,
        given: source.schemaInfo.hash,
      });
      await isEmpty(target, mode);
      await importJSON(target, dump, { mode, force: true });
      assert.deepStrictEqual(await target.Post.get(id), { title: 'one', $type: 'Post' });
      // One of the two has no hash to disagree by.
      const unnamed = await memoryAt(t, { schema: first });
      await importJSON(unnamed, dump, { mode });
      assert.strictEqual((await unnamed.Post.get(id)).title, 'one');
    }
  });

  it('should ask nothing of a dump where this database has no schema', async (t) => {
    const source = await memoryAt(t, { schema: { ...second, snapshot: { Post: ['name'] } } });
    const { sid: id } = await source.Post.insert({ name: 'new' });
    for (const mode of ['merge', 'insert']) {
      const target = await memoryAt(t);
      await importJSON(target, carried(await exportJSON(source)), { mode });
      assert.deepStrictEqual(await target.get(id), { name: 'new', $type: 'Post' });
    }
  });

  it('should refuse what is no dump as a wrong argument, before anything else of it is read', async (t) => {
    const db = await syncom.createDatabase({ engine: syncom.memoryEngine(), path: 'none', logger: false });
    t.after(() => db.close());
    for (const dump of [undefined, null, 7, 'a dump', [], {}, { format: 1, records: {} }]) {
      await assert.rejects(importJSON(db, dump), { name: 'ArgumentError', code: 'ALX_ERR_INVALID_ARGUMENT' });
      await assert.rejects(exportBlobs(db, dump).next(), { name: 'ArgumentError', code: 'ALX_ERR_INVALID_ARGUMENT' });
    }
  });
});

describe('what a dump says of itself', () => {
  // A database with its lines kept: `of(event)` answers them as `{ level, … }`, the time taken checked and left out.
  const heardAt = async (t, path, options = {}) => {
    const lines = [];
    const keep = (level) => (line) => void lines.push({ level, ...line });
    const logger = { debug: keep('debug'), info: keep('info'), warn: keep('warn'), error: keep('error') };
    const db = await openAt(t, path, { logger, ...options });
    const of = (event) => {
      const found = [];
      for (const { ms, db: name, ...line } of lines) {
        if (line.event !== event) continue;
        assert.ok(Number.isInteger(ms) && ms >= 0 && typeof name === 'string');
        found.push(line);
      }
      return found;
    };
    const dumped = () => lines.filter((line) => line.event.startsWith('dump.')).length;
    return { db, of, dumped };
  };
  const filled = async (t, count, options) => {
    const source = await heardAt(t, '/s', options);
    for (let i = 0; i < count; i++) await source.db.set(`r${String(i).padStart(4, '0')}`, { $type: 'Post', n: i });
    return source;
  };

  it('should say an export and an import in a line each, however many pages they went in', async (t) => {
    const { db, of, dumped } = await filled(t, 1200);
    const dump = await exportJSON(db);
    const out = { level: 'info', event: 'dump.export', records: 1200, pages: 3, meta: true, whole: true };
    assert.deepStrictEqual([of('dump.export'), dumped()], [[out], 1]);
    const target = await heardAt(t, '/t');
    await importJSON(target.db, dump);
    const came = { level: 'info', event: 'dump.import', from: db.nodeId, blobs: 0, missing: 0, forced: false };
    assert.deepStrictEqual(
      [target.of('dump.import'), target.dumped()],
      [[{ ...came, mode: 'merge', records: 1200 }], 1],
    );
    // Data alone, inserted: a dump that names no node.
    const plain = { records: [{ sid: 'x', data: { $type: 'Post', n: 1 } }] };
    await importJSON(target.db, plain, { mode: 'insert' });
    assert.deepStrictEqual(target.of('dump.import')[1], { ...came, mode: 'insert', from: null, records: 1 });
  });

  it('should say of an export that was left before its end that it is not whole', async (t) => {
    const { db, of } = await filled(t, 25);
    for await (const page of exportPages(db, { limit: 10, meta: false })) {
      assert.strictEqual(page.length, 10);
      break;
    }
    const line = { level: 'info', event: 'dump.export', meta: false, whole: false };
    assert.deepStrictEqual(of('dump.export'), [{ ...line, records: 10, pages: 1 }]);
    // Or that failed on its way: the error is the caller's, how far it came is said.
    const { snapshot } = db;
    db.snapshot = (options) =>
      options.cursor === null ? snapshot.call(db, options) : Promise.reject(new Error('the disk is away'));
    await assert.rejects(exportJSON(db, { limit: 10, meta: false }), /the disk is away/);
    assert.deepStrictEqual(of('dump.export')[1], { ...line, records: 10, pages: 1 });
  });

  it('should say how far an import that failed or was stopped had come, and nothing of one refused before it began', async (t) => {
    const { db } = await filled(t, 25);
    const dump = await exportJSON(db);
    const target = await heardAt(t, '/t');
    const controller = new AbortController();
    const { mergeSnapshot } = target.db;
    let pages = 0;
    target.db.mergeSnapshot = async (...args) => {
      const result = await mergeSnapshot.apply(target.db, args);
      if (++pages === 2) controller.abort(new Error('enough'));
      return result;
    };
    await assert.rejects(importJSON(target.db, dump, { batch: 10, signal: controller.signal }), /enough/);
    const [line] = target.of('dump.import.failed');
    const { err, ...rest } = line;
    assert.deepStrictEqual(rest, {
      level: 'warn',
      event: 'dump.import.failed',
      mode: 'merge',
      from: db.nodeId,
      records: 20,
      of: 25,
      blobs: 0,
    });
    assert.strictEqual(err.message, 'enough');
    assert.strictEqual((await target.db.list()).length, 20, 'what landed stays');
    // Refused whole, before anything lands: the caller hears it, and nobody else.
    await assert.rejects(importJSON(target.db, { records: 'none' }), INVALID_ARGUMENT);
    const newer = { schema: { version: 9 }, records: [{ sid: 'x', data: { $type: 'Post' } }] };
    await assert.rejects(importJSON(target.db, newer, { mode: 'insert' }), { code: 'ALX_ERR_SCHEMA_MISMATCH' });
    assert.strictEqual(target.dumped(), 1);
  });

  it('should say that a dump of another schema was taken at the caller’s word', async (t) => {
    const under = (hash) => ({ schema: { version: 1, snapshot: { hash }, entities: schema.entities } });
    const source = await heardAt(t, '/s', under('one'));
    await source.db.set('a', { $type: 'Post', n: 1 });
    const dump = await exportJSON(source.db);
    const target = await heardAt(t, '/t', under('two'));
    await assert.rejects(importJSON(target.db, dump), { code: 'ALX_ERR_SCHEMA_MISMATCH', reason: 'hash' });
    await importJSON(target.db, dump, { force: true });
    assert.deepStrictEqual(
      target.of('dump.import').map((line) => line.forced),
      [true],
    );
    // Forced where nothing had to be is not.
    await importJSON(source.db, dump, { force: true });
    assert.deepStrictEqual(
      source.of('dump.import').map((line) => line.forced),
      [false],
    );
  });

  it('should say a move between two open databases on both: what went out of one, what came into the other', async (t) => {
    const source = await filled(t, 25);
    const target = await heardAt(t, '/t');
    await migrateStorage({ from: source.db, to: target.db, mode: 'merge', batch: 10 });
    assert.deepStrictEqual(
      source.of('dump.export').map((line) => [line.records, line.pages, line.whole]),
      [[25, 3, true]],
    );
    assert.deepStrictEqual(
      target.of('dump.import').map((line) => [line.mode, line.from, line.records, line.forced]),
      [['merge', source.db.nodeId, 25, false]],
    );
    // One that falls halfway: the total is nobody's to say, the source being read a page at a time.
    const half = await heardAt(t, '/h');
    const { mergeSnapshot } = half.db;
    let pages = 0;
    half.db.mergeSnapshot = (...args) =>
      ++pages > 1 ? Promise.reject(new Error('the disk is full')) : mergeSnapshot.apply(half.db, args);
    const moving = migrateStorage({ from: source.db, to: half.db, mode: 'merge', batch: 10 });
    await assert.rejects(moving, /the disk is full/);
    assert.deepStrictEqual(
      half.of('dump.import.failed').map((line) => [line.level, line.records, line.of, line.err.message]),
      [['warn', 10, null, 'the disk is full']],
    );
    assert.strictEqual(source.of('dump.export')[1].whole, false);
  });
});
