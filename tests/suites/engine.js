'use strict';

// The engine contract as a test (src/engine.js): run against every engine —
// the files engine over each fsi, and every native one. `create()` answers a
// fresh engine; `root()` a path no other test uses; `afterEach(path)` cleans
// up where the medium outlives the test.

const { it } = require('node:test');
const assert = require('node:assert/strict');
const { isEngine, checkEngineDb } = require('../../src/engine.js');
const { MAX_STORED_BYTES } = require('../../src/blobs/door.js');

const stored = (data, meta = { clock: {}, base: 0, deleted: 0 }, extra = {}) => ({
  data,
  meta,
  encrypted: false,
  timestamp: 1,
  block: null,
  ...extra,
});

// A record as read, its `_id` and `rev` (the medium's own name and count of it, where it answers them) left out: what
// was handed in.
const withoutId = (record) => {
  const rest = {};
  for (const key of Object.keys(record)) {
    if (key !== '_id' && key !== 'rev') rest[key] = record[key];
  }
  return rest;
};
// A record's `_id`: a positive integer (a counter, a rowid) or an ObjectId's 24 hex digits.
const isLocalId = (value) => (Number.isSafeInteger(value) && value > 0) || /^[0-9a-f]{24}$/.test(value);

const runEngineTests = ({ create, root, afterEach = null }) => {
  const open = async () => {
    const engine = create();
    const path = await root();
    const db = checkEngineDb(await engine.open(path, { logger: null }), 'engine suite');
    const done = async () => {
      await db.close();
      if (afterEach !== null) await afterEach(path);
    };
    return { engine, path, db, done };
  };

  it('should give an engine a name, capabilities, open() and remove(), and a database every store', async () => {
    const engine = create();
    assert.strictEqual(isEngine(engine), true);
    assert.strictEqual(typeof engine.name, 'string');
    assert.strictEqual(typeof engine.capabilities.atomicBatch, 'boolean');
    assert.strictEqual(typeof engine.capabilities.indexes, 'boolean');
    assert.strictEqual(typeof engine.capabilities.exclusiveCreate, 'boolean');
    assert.strictEqual(isEngine({ open() {} }), false);
    const { db, path, done } = await open();
    assert.strictEqual(db.path, path);
    assert.deepStrictEqual(db.capabilities, engine.capabilities);
    // The op log's medium: what src/log.js writes its groups, segments and index through.
    for (const name of ['load', 'append', 'seal', 'sealed', 'drop', 'saveIndex', 'scrub']) {
      assert.strictEqual(typeof db.log[name], 'function', `log.${name}`);
    }
    assert.strictEqual(typeof db.log.journaled, 'boolean');
    assert.ok(Array.isArray(db.log.segments));
    await done();
  });

  it('should get, has, list, put and remove kv entries by namespace, a key its namespace’s alone', async () => {
    const { db, done } = await open();
    try {
      assert.strictEqual(await db.kv.get('', 'node.json'), null);
      assert.strictEqual(await db.kv.has('', 'node.json'), false);
      await db.kv.put('', 'node.json', '{"id":"n"}');
      await db.kv.put('keys', 'public.pem', 'PUB', { mode: 0o600 });
      await db.kv.put('keys', 'private.pem', 'PRIV', { atomic: true });
      assert.strictEqual(await db.kv.get('', 'node.json'), '{"id":"n"}');
      assert.strictEqual(await db.kv.has('keys', 'public.pem'), true);
      assert.strictEqual(await db.kv.get('keys', 'node.json'), null, 'another namespace');
      assert.deepStrictEqual(await db.kv.list('keys'), ['private.pem', 'public.pem'], 'sorted');
      assert.deepStrictEqual(await db.kv.list('never'), []);
      await db.kv.remove('keys', 'public.pem');
      await db.kv.remove('keys', 'missing.pem');
      assert.deepStrictEqual(await db.kv.list('keys'), ['private.pem']);
      // The keys a prefix begins, a range of the medium's: a name's tickets among every name's.
      const tickets = ['job~0002~b', 'jobs~0001~c', 'job~0001~a', 'other~0001~d'];
      for (const ticket of tickets) await db.kv.put('waits', ticket, '{}');
      assert.deepStrictEqual(await db.kv.list('waits', { prefix: 'job~' }), ['job~0001~a', 'job~0002~b']);
      assert.deepStrictEqual(await db.kv.list('waits', { prefix: 'nobody~' }), []);
      assert.deepStrictEqual((await db.kv.list('waits', { prefix: '' })).length, 4, 'an empty prefix is every key');
      await db.kv.put('', 'node.json', '{"id":"m"}');
      assert.strictEqual(await db.kv.get('', 'node.json'), '{"id":"m"}', 'a put replaces');
    } finally {
      await done();
    }
  });

  it('should make kv.create exclusive where the engine says so', async () => {
    const { engine, db, done } = await open();
    try {
      if (!engine.capabilities.exclusiveCreate) {
        assert.strictEqual(db.kv.create, undefined);
        return;
      }
      await db.kv.create('', 'lock.json', '{"pid":1}');
      await assert.rejects(() => db.kv.create('', 'lock.json', '{"pid":2}'), { code: 'EEXIST' });
      assert.strictEqual(await db.kv.get('', 'lock.json'), '{"pid":1}');
      await db.kv.remove('', 'lock.json');
      await db.kv.create('', 'lock.json', '{"pid":3}');
      assert.strictEqual(await db.kv.get('', 'lock.json'), '{"pid":3}');
    } finally {
      await done();
    }
  });

  it('should land records with a write set and read them back with get, raw, has, getMany and ids in id order', async () => {
    const { db, done } = await open();
    try {
      assert.strictEqual(await db.records.get('a'), null);
      assert.strictEqual(await db.records.raw('a'), null);
      assert.strictEqual(await db.records.has('a'), false);
      const b = stored({ title: 'b' });
      const a = stored({ title: 'a' }, { clock: {}, base: 0, deleted: 5 });
      await db.write({
        records: [
          { sid: 'b', stored: b },
          { sid: 'a', stored: a },
        ],
      });
      assert.deepStrictEqual(withoutId(await db.records.get('a')), a);
      assert.deepStrictEqual(JSON.parse(await db.records.raw('b')), b);
      assert.strictEqual(await db.records.has('b'), true);
      const many = await db.records.getMany(['b', 'missing', 'a']);
      assert.deepStrictEqual([...many.keys()], ['b', 'a']);
      assert.deepStrictEqual(withoutId(many.get('b')), b);
      assert.deepStrictEqual(await db.records.sids(), ['a', 'b'], 'sid order, tombstones included');
      assert.deepStrictEqual(await db.records.sids({ after: 'a' }), ['b']);
      assert.deepStrictEqual(await db.records.sids({ limit: 1 }), ['a']);
      assert.deepStrictEqual(await db.records.sids({ after: 'b' }), []);
      // A record written again is replaced; a text given as `text` is stored as given.
      await db.write({ records: [{ sid: 'a', text: JSON.stringify(stored({ title: 'a2' })) }] });
      assert.deepStrictEqual((await db.records.get('a')).data, { title: 'a2' });
      // A removal takes the record (a sealed record removed).
      await db.write({ remove: ['a'] });
      assert.strictEqual(await db.records.get('a'), null);
      assert.deepStrictEqual(await db.records.sids(), ['b']);
    } finally {
      await done();
    }
  });

  it('should answer every record read with its _id, the medium’s own and of one kind, and raw() without it', async () => {
    const { db, done } = await open();
    try {
      assert.strictEqual(db.capabilities.localId, true);
      const a = stored({ title: 'a' });
      const b = stored({ title: 'b' });
      const written = await db.write({
        records: [
          { sid: 'a', stored: a },
          { sid: 'b', stored: b },
        ],
      });
      assert.ok(written.assigned instanceof Map, 'write() answers { assigned }');
      assert.deepStrictEqual([...written.assigned.keys()].sort(), ['a', 'b']);
      const idA = written.assigned.get('a');
      const idB = written.assigned.get('b');
      assert.ok(isLocalId(idA) && isLocalId(idB), `${idA}, ${idB}: a positive integer or 24 hex digits`);
      assert.strictEqual(typeof idA, typeof idB, 'one kind per database');
      assert.notStrictEqual(idA, idB);
      const got = await db.records.get('a');
      assert.strictEqual(got._id, idA);
      assert.deepStrictEqual(withoutId(got), a, 'the record as it was handed, the _id beside');
      const many = await db.records.getMany(['b', 'a']);
      assert.strictEqual(many.get('a')._id, idA);
      assert.strictEqual(many.get('b')._id, idB);
      assert.deepStrictEqual(JSON.parse(await db.records.raw('a')), a, 'raw() is the text handed in: no _id in it');
      assert.strictEqual(a._id, undefined, 'the object handed in is left as it was');
      // A text row is a record like any other.
      const texted = await db.write({ records: [{ sid: 't', text: JSON.stringify(stored({ title: 't' })) }] });
      const idT = texted.assigned.get('t');
      assert.ok(isLocalId(idT) && typeof idT === typeof idA);
      assert.strictEqual((await db.records.get('t'))._id, idT);
      assert.deepStrictEqual(JSON.parse(await db.records.raw('t')), stored({ title: 't' }));
    } finally {
      await done();
    }
  });

  it('should answer assigned for the records a write set made new alone, an update keeping the _id', async () => {
    const { db, done } = await open();
    try {
      const first = await db.write({ records: [{ sid: 'a', stored: stored({ n: 1 }) }] });
      const idA = first.assigned.get('a');
      // Written again without the _id, beside a new one: the new one alone is assigned.
      const second = await db.write({
        records: [
          { sid: 'a', stored: stored({ n: 2 }) },
          { sid: 'b', stored: stored({ n: 1 }) },
        ],
      });
      assert.deepStrictEqual([...second.assigned.keys()], ['b']);
      assert.strictEqual((await db.records.get('a'))._id, idA, 'an update keeps the _id');
      assert.deepStrictEqual((await db.records.get('a')).data, { n: 2 });
      // Written with the _id the core read: nothing assigned, the _id kept.
      const third = await db.write({ records: [{ sid: 'a', stored: stored({ n: 3 }), _id: idA }] });
      assert.deepStrictEqual([...third.assigned], []);
      assert.strictEqual((await db.records.get('a'))._id, idA);
      assert.deepStrictEqual((await db.records.get('a')).data, { n: 3 });
      // A text row over a record keeps its _id too.
      const fourth = await db.write({ records: [{ sid: 'a', text: JSON.stringify(stored({ n: 4 })) }] });
      assert.deepStrictEqual([...fourth.assigned], []);
      assert.strictEqual((await db.records.get('a'))._id, idA);
      // A set that makes no record answers an empty Map, never undefined.
      for (const set of [
        {},
        { kv: { put: [['', 'k.json', '1', undefined]] } },
        { copies: { put: [['v1', 'a', '{}']] } },
      ]) {
        const answer = await db.write(set);
        assert.ok(answer.assigned instanceof Map, JSON.stringify(set));
        assert.strictEqual(answer.assigned.size, 0);
      }
      const removal = await db.write({ remove: ['b'] });
      assert.strictEqual(removal.assigned.size, 0);
    } finally {
      await done();
    }
  });

  it('should give a record removed and made again another _id, never one handed out before', async () => {
    const { db, done } = await open();
    try {
      const made = await db.write({
        records: [
          { sid: 'a', stored: stored({ n: 1 }) },
          { sid: 'b', stored: stored({ n: 1 }) },
          { sid: 'c', stored: stored({ n: 1 }) },
        ],
      });
      const seen = new Set(made.assigned.values());
      assert.strictEqual(seen.size, 3);
      // The newest removed with another: a medium that counts from its highest would hand the newest's out again.
      await db.write({ remove: ['c', 'a'] });
      assert.strictEqual(await db.records.get('c'), null);
      const again = await db.write({
        records: [
          { sid: 'c', stored: stored({ n: 2 }) },
          { sid: 'a', stored: stored({ n: 2 }) },
          { sid: 'd', stored: stored({ n: 2 }) },
        ],
      });
      assert.deepStrictEqual([...again.assigned.keys()].sort(), ['a', 'c', 'd']);
      for (const sid of ['c', 'a', 'd']) {
        const id = again.assigned.get(sid);
        assert.ok(isLocalId(id), sid);
        assert.strictEqual(seen.has(id), false, `${sid}: ${id} was handed out before`);
        seen.add(id);
        assert.strictEqual((await db.records.get(sid))._id, id);
      }
      assert.strictEqual(
        (await db.records.get('b'))._id,
        made.assigned.get('b'),
        'the record left alone keeps its _id',
      );
    } finally {
      await done();
    }
  });

  it('should read the same _ids after a reopen through the same engine and count on past them', async () => {
    const engine = create();
    const path = await root();
    const db = checkEngineDb(await engine.open(path, { logger: null }), 'engine suite');
    let again = null;
    try {
      const made = await db.write({
        records: [
          { sid: 'a', stored: stored({ n: 1 }) },
          { sid: 'b', stored: stored({ n: 1 }) },
        ],
      });
      await db.write({ remove: ['b'] });
      await db.close();
      again = checkEngineDb(await engine.open(path, { logger: null }), 'engine suite');
      assert.strictEqual((await again.records.get('a'))._id, made.assigned.get('a'), 'the same _id, read again');
      const next = await again.write({
        records: [
          { sid: 'b', stored: stored({ n: 2 }) },
          { sid: 'c', stored: stored({ n: 2 }) },
        ],
      });
      const before = [...made.assigned.values()];
      for (const sid of ['b', 'c']) {
        const id = next.assigned.get(sid);
        assert.ok(isLocalId(id), sid);
        assert.strictEqual(before.includes(id), false, `${sid}: ${id} was handed out before the reopen`);
        if (typeof id === 'number') {
          for (const old of before) assert.ok(id > old, `${sid}: ${id} counts on past ${old}`);
        }
      }
    } finally {
      await (again ?? db).close();
      if (afterEach !== null) await afterEach(path);
    }
  });

  it('should write pieces with their record, made before it and dropped after it, and read them by name', async () => {
    const { db, done } = await open();
    try {
      const meta = {
        clock: {},
        base: 0,
        deleted: 0,
        blocks: { body: { k: 't', parts: ['r~1.json', null, 'r~2.json'] } },
      };
      await db.write({
        records: [
          {
            sid: 'r',
            stored: stored({}, meta, { gen: 2 }),
            pieces: {
              put: [
                ['r~1.json', '{"x":1}'],
                ['r~2.json', '{"y":2}'],
              ],
            },
          },
        ],
      });
      assert.strictEqual(await db.pieces.get('r', 'r~1.json'), '{"x":1}');
      assert.strictEqual(await db.pieces.get('r', 'r~2.json'), '{"y":2}');
      assert.strictEqual(await db.pieces.get('r', 'r~3.json'), null);
      assert.deepStrictEqual(await db.records.sids(), ['r'], 'a piece is no record');
      await db.write({
        records: [
          {
            sid: 'r',
            stored: stored({}, meta, { gen: 3 }),
            pieces: { put: [['r~3.json', '{"z":3}']], remove: ['r~1.json'] },
          },
        ],
      });
      assert.strictEqual(await db.pieces.get('r', 'r~1.json'), null);
      assert.strictEqual(await db.pieces.get('r', 'r~3.json'), '{"z":3}');
    } finally {
      await done();
    }
  });

  it('should answer the pieces named in one pieces.getMany call, the absent left out', async () => {
    const { db, done } = await open();
    try {
      const made = [];
      for (let i = 1; i <= 5; i++) made.push([`r~${i}.json`, `{"n":${i}}`]);
      await db.write({ records: [{ sid: 'r', stored: stored({ n: 1 }), pieces: { put: made } }] });
      const found = await db.pieces.getMany('r', ['r~2.json', 'r~5.json', 'r~9.json']);
      assert.deepStrictEqual(
        [...found],
        [
          ['r~2.json', '{"n":2}'],
          ['r~5.json', '{"n":5}'],
        ],
      );
      assert.deepStrictEqual([...(await db.pieces.getMany('r', []))], []);
      assert.deepStrictEqual([...(await db.pieces.getMany('none', ['none~1.json']))], []);
    } finally {
      await done();
    }
  });

  it('should keep blobs as bytes by digest — put, get as a copy, has, list in digest order, remove — a put again the same', async () => {
    const { db, done } = await open();
    try {
      if (db.capabilities.blobs !== true) {
        assert.strictEqual(db.blobs, undefined, 'no blobs store where the capability says none');
        return;
      }
      const a = 'a'.repeat(64);
      const b = 'b'.repeat(64);
      assert.strictEqual(await db.blobs.get(a), null);
      assert.strictEqual(await db.blobs.has(a), false);
      assert.deepStrictEqual(await db.blobs.list(), []);
      const bytes = new Uint8Array([1, 2, 3, 250, 0, 7]);
      await db.blobs.put(b, bytes);
      await db.blobs.put(a, new Uint8Array(70_000).fill(9));
      bytes[0] = 99;
      const got = await db.blobs.get(b);
      assert.ok(got instanceof Uint8Array);
      assert.deepStrictEqual([...got], [1, 2, 3, 250, 0, 7], 'a copy: the caller’s later change is not in the store');
      got[1] = 42;
      assert.deepStrictEqual([...(await db.blobs.get(b))], [1, 2, 3, 250, 0, 7], 'a copy out too');
      assert.strictEqual((await db.blobs.get(a)).length, 70_000);
      assert.strictEqual(await db.blobs.has(a), true);
      assert.deepStrictEqual(await db.blobs.list(), [a, b]);
      await db.blobs.put(b, new Uint8Array([1, 2, 3, 250, 0, 7]));
      assert.deepStrictEqual(await db.blobs.list(), [a, b], 'the same digest once');
      await db.blobs.remove(a);
      await db.blobs.remove('c'.repeat(64));
      assert.deepStrictEqual(await db.blobs.list(), [b]);
      assert.strictEqual(await db.blobs.get(a), null);
    } finally {
      await done();
    }
  });

  it('should throw a TypeError for a blobs key that is no digest before the medium sees it', async () => {
    const { db, done } = await open();
    try {
      if (db.capabilities.blobs !== true) return;
      const keys = ['../../../../etc/hosts', 'x', 'A'.repeat(64), 'f'.repeat(63), `${'f'.repeat(63)}/`, 7, null];
      for (const key of keys) {
        await assert.rejects(() => db.blobs.get(key), { name: 'ArgumentError', message: /digest/ }, `get ${key}`);
        await assert.rejects(() => db.blobs.has(key), { name: 'ArgumentError', message: /digest/ }, `has ${key}`);
        await assert.rejects(() => db.blobs.put(key, new Uint8Array([1])), { name: 'ArgumentError' }, `put ${key}`);
        await assert.rejects(() => db.blobs.remove(key), { name: 'ArgumentError', message: /digest/ }, `remove ${key}`);
      }
      const d = 'd'.repeat(64);
      await assert.rejects(() => db.blobs.put(d, 'text'), { name: 'ArgumentError', message: /Uint8Array/ });
      await assert.rejects(() => db.blobs.put(d, [1, 2]), { name: 'ArgumentError', message: /Uint8Array/ });
      // The one cap, as a store holds it: a blob past MAX_STORED_BYTES (the plain cap and the at-rest seal's 28 bytes) is
      // ALX_ERR_BLOB_TOO_LARGE (a TypeError with the code: the size is data).
      await assert.rejects(() => db.blobs.put(d, new Uint8Array(MAX_STORED_BYTES + 1)), {
        name: 'DataError',
        code: 'ALX_ERR_BLOB_TOO_LARGE',
      });
      assert.deepStrictEqual(await db.blobs.list(), [], 'nothing reached the medium');
    } finally {
      await done();
    }
  });

  it('should keep a tag’s copies by id, list them in id order and drop them whole', async () => {
    const { db, done } = await open();
    try {
      assert.strictEqual(await db.copies.get('v1', 'a'), null);
      assert.strictEqual(await db.copies.has('v1', 'a'), false);
      assert.deepStrictEqual(await db.copies.sids('v1'), []);
      await db.copies.put('v1', 'b', '{"data":{"n":1}}');
      await db.copies.put('v1', 'a', '{"data":{"n":2}}');
      await db.write({
        copies: {
          put: [
            ['v1', 'c', '{"data":{"n":3}}'],
            ['.pending', 'a', '{}'],
          ],
        },
      });
      assert.strictEqual(await db.copies.get('v1', 'a'), '{"data":{"n":2}}');
      assert.strictEqual(await db.copies.has('v1', 'c'), true);
      assert.deepStrictEqual(await db.copies.sids('v1'), ['a', 'b', 'c']);
      assert.deepStrictEqual(await db.copies.sids('.pending'), ['a']);
      assert.strictEqual(await db.copies.get('v2', 'a'), null, 'another tag');
      await db.copies.remove('v1', 'b');
      await db.copies.remove('v1', 'missing');
      assert.deepStrictEqual(await db.copies.sids('v1'), ['a', 'c']);
      await db.copies.drop('v1');
      assert.deepStrictEqual(await db.copies.sids('v1'), []);
      assert.deepStrictEqual(await db.copies.sids('.pending'), ['a'], 'another tag keeps its copies');
    } finally {
      await done();
    }
  });

  it('should carry kv puts and removals with the records in a write set', async () => {
    const { db, done } = await open();
    try {
      await db.kv.put('', 'gone.json', '1');
      await db.write({
        kv: {
          put: [
            ['blockchain', 'h1.json', '{"prev":"0"}', undefined],
            ['blockchain', '.blockchain.json', '{"tailHash":"h1"}', { atomic: true }],
          ],
          remove: [['', 'gone.json']],
        },
        records: [{ sid: 'x', stored: stored({ n: 1 }) }],
      });
      assert.strictEqual(await db.kv.get('blockchain', 'h1.json'), '{"prev":"0"}');
      assert.strictEqual(await db.kv.get('blockchain', '.blockchain.json'), '{"tailHash":"h1"}');
      assert.strictEqual(await db.kv.get('', 'gone.json'), null);
      assert.deepStrictEqual((await db.records.get('x')).data, { n: 1 });
      // A tombstone folded: its kv entry put and its record removed, in one set.
      const tombstone = '{"type":null,"data":{},"meta":{}}';
      await db.write({ kv: { put: [['tombstones', 'x', tombstone, undefined]] }, remove: ['x'] });
      assert.strictEqual(await db.records.get('x'), null);
      assert.strictEqual(await db.kv.get('tombstones', 'x'), tombstone);
    } finally {
      await done();
    }
  });

  it('should reject a record that does not parse with INTEGRITY, unreadable', async () => {
    const { db, done } = await open();
    try {
      await db.write({ records: [{ sid: 'torn', text: '{"data":' }] });
      await assert.rejects(() => db.records.get('torn'), {
        code: 'ALX_ERR_INTEGRITY',
        sid: 'torn',
        reason: 'unreadable',
      });
      assert.strictEqual(await db.records.raw('torn'), '{"data":');
    } finally {
      await done();
    }
  });

  it('should page ids in id order, none skipped and none twice', async () => {
    const { db, done } = await open();
    try {
      // Ids a listing by file name would misorder (`a-b.json` before `a.json`).
      const ids = [];
      for (let i = 0; i < 400; i++) {
        const k = `p${String(i).padStart(3, '0')}`;
        ids.push(k, `${k}-x`, `${k}.y`);
      }
      for (let i = 0; i < ids.length; i += 300) {
        const rows = [];
        for (let k = i; k < Math.min(i + 300, ids.length); k++) rows.push({ sid: ids[k], stored: stored({ n: k }) });
        await db.write({ records: rows });
      }
      const sorted = ids.slice().sort();
      assert.deepStrictEqual(await db.records.sids(), sorted);
      const paged = [];
      let after = null;
      for (;;) {
        const page = await db.records.sids({ after, limit: 250 });
        if (page.length === 0) break;
        for (const id of page) paged.push(id);
        after = page[page.length - 1];
      }
      assert.deepStrictEqual(paged, sorted);
    } finally {
      await done();
    }
  });

  it('should never share a record between two databases of one engine, remove(path) taking one and leaving the other', async () => {
    const engine = create();
    const one = await root();
    const two = await root();
    const a = await engine.open(one, { logger: null });
    const b = await engine.open(two, { logger: null });
    try {
      await a.write({
        records: [{ sid: 'r', stored: stored({ of: 'a' }) }],
        kv: { put: [['', 'node.json', '{"id":"a"}', undefined]] },
      });
      await b.write({
        records: [{ sid: 'r', stored: stored({ of: 'b' }) }],
        kv: { put: [['', 'node.json', '{"id":"b"}', undefined]] },
      });
      await a.copies.put('v1', 'r', '{}');
      await a.kv.put('', 'tags.json', JSON.stringify({ format: 1, tags: [{ name: 'v1' }] }));
      await a.kv.put('', 'branch.json', '{"format":1}');
      await a.kv.put('tags/v1/index', 'catalog.json', '{}');
      assert.deepStrictEqual((await a.records.get('r')).data, { of: 'a' });
      assert.deepStrictEqual((await b.records.get('r')).data, { of: 'b' });
      await a.close();
      await engine.remove(one);
      const again = await engine.open(one, { logger: null });
      assert.strictEqual(await again.records.get('r'), null);
      assert.strictEqual(await again.kv.get('', 'node.json'), null);
      assert.strictEqual(await again.kv.get('', 'branch.json'), null, 'branch.json goes last, but goes');
      assert.strictEqual(await again.copies.get('v1', 'r'), null, 'the tags’ copies go too');
      assert.deepStrictEqual(await again.kv.list('tags/v1/index'), []);
      assert.deepStrictEqual(await again.records.sids(), []);
      await again.close();
      assert.deepStrictEqual((await b.records.get('r')).data, { of: 'b' }, 'the other database is whole');
    } finally {
      await b.close();
      if (afterEach !== null) {
        await afterEach(one);
        await afterEach(two);
      }
    }
  });

  // A unique key's reservations (`capabilities.uniques`): `(entity, key, value)` → the sid that holds it, written by
  // the write set alone. The values below are ASCII where an order is asserted: every medium orders those alike.
  it('should keep a unique key’s reservations where the engine says so: put, get, list in value order, remove, drop', async () => {
    const { engine, db, done } = await open();
    try {
      assert.strictEqual(typeof engine.capabilities.uniques, 'boolean');
      if (!engine.capabilities.uniques) {
        assert.strictEqual(db.uniques, undefined, 'no store where the engine keeps none');
        return;
      }
      assert.strictEqual(await db.uniques.get('Task', 'email', '"a@x"'), null);
      assert.deepStrictEqual(await db.uniques.list('Task', 'email'), []);
      // The core's own keys of the namespace (the marker of the keys reserved) are no reservation.
      await db.kv.put('uniques', 'keys.json', '[["Task","email"]]');
      assert.strictEqual(await db.uniques.count(), 0, 'none yet, the marker counted as none');
      await db.write({
        uniques: {
          put: [
            ['Task', 'email', '"c@x"', 'r3'],
            ['Task', 'email', '"a@x"', 'r1'],
            ['Task', 'email', '"b@x"', 'r2'],
            ['Task', 'title', '"a@x"', 'r9'],
            ['User', 'email', '"a@x"', 'u1'],
            ['Task', 'first,last', '["Ann","Lee"]', 'r4'],
          ],
        },
      });
      assert.strictEqual(await db.uniques.count(), 6, 'every key’s, of every collection');
      assert.strictEqual(await db.uniques.get('Task', 'email', '"a@x"'), 'r1');
      assert.strictEqual(await db.uniques.get('Task', 'title', '"a@x"'), 'r9', 'a key’s values are its own');
      assert.strictEqual(await db.uniques.get('User', 'email', '"a@x"'), 'u1', 'an entity’s keys are its own');
      assert.strictEqual(await db.uniques.get('Task', 'first,last', '["Ann","Lee"]'), 'r4');
      assert.strictEqual(await db.uniques.get('Task', 'email', '"d@x"'), null);
      assert.deepStrictEqual(await db.uniques.list('Task', 'email'), [
        ['"a@x"', 'r1'],
        ['"b@x"', 'r2'],
        ['"c@x"', 'r3'],
      ]);
      assert.deepStrictEqual(await db.uniques.list('Task', 'email', { after: '"a@x"' }), [
        ['"b@x"', 'r2'],
        ['"c@x"', 'r3'],
      ]);
      assert.deepStrictEqual(await db.uniques.list('Task', 'email', { limit: 1 }), [['"a@x"', 'r1']]);
      assert.deepStrictEqual(await db.uniques.list('Task', 'email', { after: '"c@x"' }), []);
      assert.deepStrictEqual(await db.uniques.list('Task', 'never'), []);
      // A put over a value held is the new holder; a removal takes the value's row, an absent one is nothing.
      await db.write({ uniques: { put: [['Task', 'email', '"a@x"', 'r0']], remove: [['Task', 'email', '"z@x"']] } });
      assert.strictEqual(await db.uniques.get('Task', 'email', '"a@x"'), 'r0', 'an upsert of the holder');
      assert.strictEqual(await db.uniques.count(), 6, 'a holder put over a value held is no row more');
      await db.write({ uniques: { remove: [['Task', 'email', '"b@x"']] } });
      assert.strictEqual(await db.uniques.get('Task', 'email', '"b@x"'), null);
      assert.deepStrictEqual(await db.uniques.list('Task', 'email'), [
        ['"a@x"', 'r0'],
        ['"c@x"', 'r3'],
      ]);
      // A removal that names the holder it judged takes the value only where the row still names that sid.
      await db.write({ uniques: { remove: [['Task', 'email', '"c@x"', 'r9']] } });
      assert.strictEqual(await db.uniques.get('Task', 'email', '"c@x"'), 'r3', "another holder's: left");
      await db.write({
        uniques: {
          remove: [
            ['Task', 'email', '"c@x"', 'r3'],
            ['Task', 'email', '"none"', 'r3'],
          ],
        },
      });
      assert.strictEqual(await db.uniques.get('Task', 'email', '"c@x"'), null);
      await db.write({ uniques: { put: [['Task', 'email', '"c@x"', 'r3']] } });
      // A drop takes every row of the key and nothing else.
      await db.write({ uniques: { drop: [['Task', 'email']] } });
      assert.deepStrictEqual(await db.uniques.list('Task', 'email'), []);
      assert.strictEqual(await db.uniques.get('Task', 'email', '"c@x"'), null);
      assert.strictEqual(await db.uniques.get('Task', 'title', '"a@x"'), 'r9');
      assert.strictEqual(await db.uniques.get('User', 'email', '"a@x"'), 'u1');
      assert.strictEqual(await db.kv.get('uniques', 'keys.json'), '[["Task","email"]]', 'the core’s keys stay');
      assert.strictEqual(await db.uniques.count(), 3, 'what the removals and the drop left');
      await db.write({ uniques: { drop: [['Task', 'never']] } });
    } finally {
      await done();
    }
  });

  it('should land a set’s reservations in its order — drop, remove, put — beside its records and kv texts', async () => {
    const { engine, db, done } = await open();
    try {
      if (!engine.capabilities.uniques) return;
      await db.write({
        uniques: {
          put: [
            ['Task', 'email', '"a@x"', 'r1'],
            ['Task', 'email', '"b@x"', 'r2'],
          ],
        },
      });
      // A drop of the key and a put into it in one set: the put comes after, and stays; a removal before a put of
      // the same value, the same.
      await db.write({
        records: [{ sid: 'r3', stored: stored({ email: 'c@x' }) }],
        kv: { put: [['uniques', 'keys.json', '[["Task","email"]]', undefined]] },
        uniques: {
          drop: [['Task', 'email']],
          remove: [['Task', 'email', '"c@x"']],
          put: [['Task', 'email', '"c@x"', 'r3']],
        },
      });
      assert.deepStrictEqual(await db.uniques.list('Task', 'email'), [['"c@x"', 'r3']]);
      assert.deepStrictEqual((await db.records.get('r3')).data, { email: 'c@x' });
      assert.strictEqual(await db.kv.get('uniques', 'keys.json'), '[["Task","email"]]');
      // A value handed from one holder to the next and another let go of, in one set.
      await db.write({
        uniques: {
          remove: [['Task', 'email', '"c@x"']],
          put: [
            ['Task', 'email', '"d@x"', 'r3'],
            ['Task', 'email', '"c@x"', 'r4'],
          ],
        },
      });
      assert.deepStrictEqual(await db.uniques.list('Task', 'email'), [
        ['"c@x"', 'r4'],
        ['"d@x"', 'r3'],
      ]);
      // A set of reservations alone makes no record.
      const answer = await db.write({ uniques: { put: [['Task', 'email', '"e@x"', 'r5']] } });
      assert.ok(answer.assigned instanceof Map);
      assert.strictEqual(answer.assigned.size, 0);
    } finally {
      await done();
    }
  });

  it('should land no reservation of a set that fails, where the engine lands a set whole', async () => {
    const { engine, db, done } = await open();
    try {
      if (!engine.capabilities.uniques || !engine.capabilities.atomicBatch) return;
      await db.write({ uniques: { put: [['Task', 'email', '"a@x"', 'r1']] } });
      // A kv value that will not become a text fails the set — after its reservations were laid, in some engines.
      const untextable = {
        toString() {
          throw new Error('no text');
        },
      };
      await assert.rejects(() =>
        db.write({
          uniques: {
            drop: [['Task', 'email']],
            put: [['Task', 'email', '"b@x"', 'r2']],
          },
          records: [{ sid: 'r2', stored: stored({ email: 'b@x' }) }],
          kv: { put: [['', 'x.json', untextable, undefined]] },
        }),
      );
      assert.deepStrictEqual(await db.uniques.list('Task', 'email'), [['"a@x"', 'r1']], 'nothing of the set');
      assert.strictEqual(await db.records.get('r2'), null);
    } finally {
      await done();
    }
  });

  it('should reserve a value of any length and text, and page a key’s values in order, none skipped and none twice', async () => {
    const { engine, db, done } = await open();
    try {
      if (!engine.capabilities.uniques) return;
      // A value is the catalog's key of it: JSON, of any length, any character a JSON text holds.
      const long = JSON.stringify(['x'.repeat(20_000), 'a/b\\c', '..', 'é中😀']);
      const odd = JSON.stringify({ path: '../../etc', quote: '"', star: '*?<>|:' });
      await db.write({
        uniques: {
          put: [
            ['Task', 'body', long, 'r1'],
            ['Task', 'body', odd, 'r2'],
            ['Task/x', 'a,b', '""', 'r3'],
          ],
        },
      });
      assert.strictEqual(await db.uniques.get('Task', 'body', long), 'r1');
      assert.strictEqual(await db.uniques.get('Task', 'body', odd), 'r2');
      assert.strictEqual(await db.uniques.get('Task', 'body', long.slice(0, -2)), null, 'the value whole, no prefix');
      assert.strictEqual(await db.uniques.get('Task/x', 'a,b', '""'), 'r3', 'an entity and a key are texts');
      const held = new Set();
      for (const [value] of await db.uniques.list('Task', 'body')) held.add(value);
      assert.deepStrictEqual(held, new Set([long, odd]));
      // Pages by the last value: every value once, in order.
      const values = [];
      for (let i = 0; i < 23; i++) values.push(JSON.stringify(`v${String((i * 7919) % 23).padStart(2, '0')}`));
      const puts = [];
      for (let i = 0; i < values.length; i++) puts.push(['Page', 'n', values[i], `s${i}`]);
      await db.write({ uniques: { put: puts } });
      const order = [...values].sort();
      const paged = [];
      let after = null;
      for (;;) {
        const page = await db.uniques.list('Page', 'n', { after, limit: 5 });
        if (page.length === 0) break;
        assert.ok(page.length <= 5);
        for (const [value] of page) paged.push(value);
        after = page[page.length - 1][0];
      }
      assert.deepStrictEqual(paged, order);
      assert.strictEqual(await db.uniques.get('Page', 'n', values[7]), 's7');
    } finally {
      await done();
    }
  });

  it('should keep the reservations of two databases of one engine apart, remove(path) taking one’s alone', async () => {
    const engine = create();
    if (!engine.capabilities.uniques) return;
    const one = await root();
    const two = await root();
    const a = await engine.open(one, { logger: null });
    const b = await engine.open(two, { logger: null });
    try {
      await a.write({ uniques: { put: [['Task', 'email', '"a@x"', 'ra']] } });
      await b.write({ uniques: { put: [['Task', 'email', '"a@x"', 'rb']] } });
      assert.strictEqual(await a.uniques.get('Task', 'email', '"a@x"'), 'ra');
      assert.strictEqual(await b.uniques.get('Task', 'email', '"a@x"'), 'rb');
      await a.write({ uniques: { drop: [['Task', 'email']] } });
      assert.strictEqual(await b.uniques.get('Task', 'email', '"a@x"'), 'rb', 'a drop is its database’s');
      await a.write({ uniques: { put: [['Task', 'email', '"b@x"', 'ra']] } });
      await a.close();
      await engine.remove(one);
      const again = await engine.open(one, { logger: null });
      assert.deepStrictEqual(await again.uniques.list('Task', 'email'), [], 'remove(path) takes the reservations');
      await again.close();
      assert.deepStrictEqual(await b.uniques.list('Task', 'email'), [['"a@x"', 'rb']], 'the other database’s stay');
    } finally {
      await b.close();
      if (afterEach !== null) {
        await afterEach(one);
        await afterEach(two);
      }
    }
  });

  // The catalog's rows in a write set (`capabilities.catalogRows`): what several writers keep in step with the
  // records, and an instance opens from.
  it('should land the catalog’s rows with a set where the engine says so: put with the record, laid at a rev, removed, listed', async () => {
    const { engine, db, done } = await open();
    try {
      assert.strictEqual(typeof engine.capabilities.catalogRows, 'boolean');
      if (!engine.capabilities.catalogRows) return;
      const row = (title) => ({ type: 'Task', v: null, encrypted: false, fields: { title }, h: 'k' });
      const listed = async () => (await db.catalog.rows()).rows.toSorted((one, other) => (one[0] < other[0] ? -1 : 1));
      assert.deepStrictEqual(await listed(), []);
      // A row rides with the record its set makes, and takes the `_id` the engine gives the record.
      const made = await db.write({
        records: [{ sid: 'a', stored: stored({ title: 'a' }) }],
        catalog: { put: [['a', row('a')]] },
      });
      const id = made.assigned.get('a');
      assert.ok(isLocalId(id));
      assert.deepStrictEqual(await listed(), [['a', { ...row('a'), _id: id }]]);
      // A row that names its `_id` keeps it; one of a record the set does not make is put as it is.
      await db.write({
        records: [{ sid: 'a', stored: stored({ title: 'a2' }), _id: id }],
        catalog: { put: [['a', { ...row('a2'), _id: id }]] },
      });
      assert.deepStrictEqual(await listed(), [['a', { ...row('a2'), _id: id }]]);
      // Laid at a rev: only where the record is at it now — skipped otherwise, and no failure of the set.
      const { rev } = await db.records.get('a');
      if (typeof rev === 'number') {
        await db.write({ catalog: { put: [['a', { ...row('stale'), _id: id }, rev + 5]] } });
        assert.deepStrictEqual(await listed(), [['a', { ...row('a2'), _id: id }]], 'another rev: not laid');
        await db.write({ catalog: { put: [['a', { ...row('laid'), _id: id }, rev]] } });
        assert.deepStrictEqual(await listed(), [['a', { ...row('laid'), _id: id }]]);
        await db.write({ catalog: { put: [['never', row('none'), 1]] } });
        assert.strictEqual((await listed()).length, 1, 'no record: no row');
      }
      // Removed with the record, in one set; a set of rows alone moves no record.
      await db.write({ records: [{ sid: 'b', stored: stored({ title: 'b' }) }], catalog: { put: [['b', row('b')]] } });
      await db.write({ remove: ['a'], catalog: { remove: ['a'] } });
      const rows = await listed();
      assert.deepStrictEqual(
        rows.map((pair) => [pair[0], pair[1].fields.title]),
        [['b', 'b']],
      );
      assert.strictEqual(await db.records.has('b'), true);
    } finally {
      await done();
    }
  });

  it('should list the catalog’s rows a page at a time by sid, saying where the next page goes on', async () => {
    const { engine, db, done } = await open();
    try {
      if (!engine.capabilities.catalogRows) return;
      const row = (title) => ({ type: 'Task', v: null, encrypted: false, fields: { title }, h: 'k' });
      const sids = ['e', 'a', 'd', 'b', 'c'];
      await db.write({
        records: sids.map((sid) => ({ sid, stored: stored({ title: sid }) })),
        catalog: { put: sids.map((sid) => [sid, row(sid)]) },
      });
      const page = async (options) => {
        const answer = await db.catalog.rows(options);
        return [answer.rows.map((pair) => pair[0]), answer.next ?? null];
      };
      assert.deepStrictEqual(await page({ limit: 2 }), [['a', 'b'], 'b']);
      assert.deepStrictEqual(await page({ after: 'b', limit: 2 }), [['c', 'd'], 'd']);
      assert.deepStrictEqual(await page({ after: 'd', limit: 2 }), [['e'], null]);
      const [all, next] = await page();
      assert.deepStrictEqual([all.toSorted(), next], [['a', 'b', 'c', 'd', 'e'], null], 'no limit: every row');
    } finally {
      await done();
    }
  });
};

module.exports = { runEngineTests, stored, withoutId };
