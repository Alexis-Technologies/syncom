'use strict';

// The catalog in isolation: rows, posting lists, unique keys, what it says
// a query can only match, and the file it persists to.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { Catalog, valueOf } = require('../src/catalog.js');
const { memory } = require('../src/memory/memory.js');
const { fsiNamespace } = require('../src/engine.js');
const { normalizeSchema } = require('../src/schema/define.js');

const entitiesOf = (schema) => normalizeSchema(schema).entities;
const catalogOf = (schema, fsi = memory()) =>
  new Catalog({ store: fsiNamespace(fsi, 'store/index'), entities: entitiesOf(schema) });

describe('Catalog', () => {
  const schema = {
    entities: {
      Post: { index: ['orgId', 'meta.kind'], unique: ['slug', ['orgId', 'name']] },
      Tag: {},
    },
  };

  it('should count a row put for a held record at its landing, once, and nothing in a catalog nobody saves', () => {
    const view = (n) => ({ type: 'Tag', v: null, data: { name: `t${n}` } });
    const catalog = catalogOf(schema);
    catalog.put('a', view(1), true);
    assert.strictEqual(catalog.dirty, 0, 'held: not counted');
    assert.deepStrictEqual(catalog.sids('Tag'), ['a'], 'but kept, and read');
    // Its landing: the same row put again, or the `_id` the landing gave it — counted there, once.
    catalog.put('a', view(1));
    catalog.adoptLocalId('a', undefined);
    assert.strictEqual(catalog.dirty, 1);
    catalog.put('b', view(2), true);
    catalog.adoptLocalId('b', 7);
    assert.strictEqual(catalog.dirty, 2, 'an `_id` given at the landing: counted once');
    catalog.adoptLocalId('b', 7);
    assert.strictEqual(catalog.dirty, 2, 'no landing twice');
    // A follower's catalog and several writers' are never saved: they count nothing.
    const unsaved = new Catalog({
      store: fsiNamespace(memory(), 'store/index'),
      entities: entitiesOf(schema),
      saved: false,
    });
    for (let i = 0; i < 10; i++) unsaved.put(`s${i}`, view(i));
    unsaved.put('s0', null);
    unsaved.put('h', view(9), true);
    unsaved.adoptLocalId('h', 3);
    assert.strictEqual(unsaved.dirty, 0);
    assert.strictEqual(unsaved.size, 10);
  });

  it('should keep nothing of what changed for a text store, which writes every row: a row put and taken away costs nothing', async () => {
    // gc through the flag set at run time, as tests/storage.test.js does.
    require('node:v8').setFlagsFromString('--expose-gc');
    const gc = require('node:vm').runInNewContext('gc');
    const catalog = catalogOf(schema);
    gc();
    const before = process.memoryUsage().heapUsed;
    for (let i = 0; i < 100_000; i++) {
      catalog.put(`s${i}`, { type: 'Tag', v: null, data: { name: `t${i}` } });
      catalog.put(`s${i}`, null);
    }
    await catalog.save('e.1');
    gc();
    const grown = process.memoryUsage().heapUsed - before;
    // Kept for good it was 6 MB of 100 000 sids, every one of them a record no more.
    assert.ok(grown < 2_000_000, `${grown} bytes kept`);
    assert.strictEqual(catalog.size, 0);
  });

  it('should keep rows by id and by type, a put replacing and null removing', () => {
    const catalog = catalogOf(schema);
    catalog.put('p1', { type: 'Post', v: 1, data: { orgId: 'o1', slug: 'a', name: 'A', meta: { kind: 'k' } } });
    catalog.put('p2', { type: 'Post', v: 2, data: { orgId: 'o1', slug: 'b', name: 'B' } });
    catalog.put('t1', { type: 'Tag', v: null, data: { name: 't' } });
    catalog.put('x1', { v: null, data: { loose: true } });
    catalog.put('e1', { type: 'Post', encrypted: true });
    assert.strictEqual(catalog.size, 5);
    assert.deepStrictEqual(catalog.sids(), ['e1', 'p1', 'p2', 't1', 'x1']);
    assert.deepStrictEqual(catalog.sids('Post'), ['e1', 'p1', 'p2']);
    assert.deepStrictEqual(catalog.sids('Nope'), []);
    assert.deepStrictEqual(catalog.row('p1'), {
      type: 'Post',
      v: 1,
      encrypted: false,
      fields: { orgId: 'o1', 'meta.kind': 'k', slug: 'a', name: 'A' },
    });
    assert.deepStrictEqual(catalog.row('e1'), { type: 'Post', v: null, encrypted: true, fields: {} });
    assert.deepStrictEqual(catalog.row('x1').type, null);
    assert.strictEqual(catalog.row('nope'), null);
    assert.strictEqual(catalog.dirty, 5);
    catalog.put('p1', { type: 'Post', v: 2, data: { orgId: 'o2', slug: 'a' } });
    assert.deepStrictEqual(catalog.row('p1').fields, { orgId: 'o2', slug: 'a' });
    catalog.put('p2', null);
    catalog.put('never', null);
    assert.strictEqual(catalog.has('p2'), false);
    assert.deepStrictEqual(catalog.sids('Post'), ['e1', 'p1']);
    assert.deepStrictEqual(catalog.candidates('Post', { orgId: 'o1' }), new Set());
  });

  it('should post an indexed array under each element, a scalar narrowing to the arrays holding it', () => {
    const tagged = catalogOf({ entities: { Issue: { index: ['tags'] } } });
    tagged.put('i1', { type: 'Issue', data: { tags: ['bug', 'ui'] } });
    tagged.put('i2', { type: 'Issue', data: { tags: ['ui'] } });
    tagged.put('i3', { type: 'Issue', data: { tags: 'bug' } });
    tagged.put('i4', { type: 'Issue', data: { tags: [['bug']] } });
    assert.deepStrictEqual(tagged.candidates('Issue', { tags: 'bug' }), new Set(['i1', 'i3']));
    assert.deepStrictEqual(tagged.candidates('Issue', { tags: 'ui' }), new Set(['i1', 'i2']));
    assert.deepStrictEqual(
      tagged.candidates('Issue', { tags: ['ui'] }),
      new Set(['i2']),
      'an array value: the whole array',
    );
    // A superset: the nested array's element shares the key with the value;
    // the predicate, not the catalog, decides.
    assert.deepStrictEqual(tagged.candidates('Issue', { tags: ['bug'] }), new Set(['i4']));
    assert.deepStrictEqual(tagged.candidates('Issue', { tags: { $in: ['bug', 'nope'] } }), new Set(['i1', 'i3']));
    tagged.put('i1', { type: 'Issue', data: { tags: ['ui'] } });
    assert.deepStrictEqual(
      tagged.candidates('Issue', { tags: 'bug' }),
      new Set(['i3']),
      'the old element posting is gone',
    );
    tagged.put('i3', null);
    assert.deepStrictEqual(tagged.candidates('Issue', { tags: 'bug' }), new Set());
    assert.deepStrictEqual(tagged.candidates('Issue', { tags: 'ui' }), new Set(['i1', 'i2']));
  });

  it('should answer candidates as the intersection of the indexed equalities a query names', () => {
    const catalog = catalogOf(schema);
    catalog.put('a', { type: 'Post', data: { orgId: 'o1', slug: 'a', meta: { kind: 'x' }, tags: ['t'] } });
    catalog.put('b', { type: 'Post', data: { orgId: 'o1', slug: 'b', meta: { kind: 'y' } } });
    catalog.put('c', { type: 'Post', data: { orgId: 'o2', slug: 'c', meta: { kind: 'x' } } });
    assert.deepStrictEqual(catalog.candidates('Post', { orgId: 'o1' }), new Set(['a', 'b']));
    assert.deepStrictEqual(catalog.candidates('Post', { orgId: { $eq: 'o2' } }), new Set(['c']));
    assert.deepStrictEqual(
      catalog.candidates('Post', { orgId: { $in: ['o1', 'o2', 'o9'] } }),
      new Set(['a', 'b', 'c']),
    );
    assert.deepStrictEqual(catalog.candidates('Post', { orgId: 'o1', 'meta.kind': 'x' }), new Set(['a']));
    assert.deepStrictEqual(catalog.candidates('Post', { slug: 'c' }), new Set(['c']), 'a unique field is indexed too');
    assert.deepStrictEqual(catalog.candidates('Post', { orgId: 'o1', slug: 'zzz' }), new Set());
    assert.strictEqual(catalog.candidates('Post', { title: 'x' }), null, 'no indexed field named');
    assert.strictEqual(catalog.candidates('Post', { orgId: { $gt: 'o' } }), null, 'not an equality');
    assert.strictEqual(catalog.candidates('Post', {}), null);
    // Down the branches: every $and term narrows, an $or narrows when each
    // of its branches does, a $not never does.
    assert.deepStrictEqual(
      catalog.candidates('Post', { $and: [{ orgId: 'o1' }, { 'meta.kind': 'x' }] }),
      new Set(['a']),
      '$and intersects its branches',
    );
    assert.deepStrictEqual(
      catalog.candidates('Post', { $and: [{ orgId: 'o1' }, { title: 'x' }] }),
      new Set(['a', 'b']),
      'a branch that cannot narrow is left to the predicate',
    );
    assert.deepStrictEqual(
      catalog.candidates('Post', { $or: [{ orgId: 'o2' }, { slug: 'a' }] }),
      new Set(['c', 'a']),
      '$or unions its branches',
    );
    assert.strictEqual(catalog.candidates('Post', { $or: [{ orgId: 'o2' }, { title: 'x' }] }), null, 'one open branch');
    assert.deepStrictEqual(
      catalog.candidates('Post', { 'meta.kind': 'x', $or: [{ orgId: 'o1' }, { orgId: 'o3' }] }),
      new Set(['a']),
      'top-level equalities and an $or meet',
    );
    assert.strictEqual(catalog.candidates('Post', { $not: { orgId: 'o1' } }), null);
    assert.strictEqual(
      catalog.candidates('Post', { $and: 'nope', $or: [] }),
      null,
      'malformed branches narrow nothing',
    );
    assert.deepStrictEqual(
      catalog.candidates('Post', { $and: [{ $or: [{ slug: 'b' }, { slug: 'c' }] }, { orgId: 'o1' }] }),
      new Set(['b']),
    );
    // sids() is cached until the collection changes.
    const before = catalog.sids('Post');
    assert.strictEqual(catalog.sids('Post'), before, 'the same array while nothing changed');
    assert.strictEqual(catalog.sids(), catalog.sids(), 'the whole list too');
    catalog.put('d', { type: 'Post', data: { orgId: 'o3', slug: 'd' } });
    assert.notStrictEqual(catalog.sids('Post'), before);
    assert.deepStrictEqual(catalog.sids('Post'), ['a', 'b', 'c', 'd']);
    assert.ok(catalog.indexed('Post').has('orgId'));
    assert.strictEqual(catalog.indexed('Post'), catalog.indexed('Post'), 'one set per collection');
    assert.strictEqual(catalog.indexed('Nope').size, 0);
    assert.strictEqual(catalog.candidates('Tag', { name: 't' }), null, 'no indexes on the collection');
    assert.strictEqual(catalog.candidates('Nope', { name: 't' }), null);
    assert.strictEqual(catalog.candidates('Post', 'orgId'), null);
    assert.deepStrictEqual(catalog.candidates('Post', { orgId: { $eq: 'o1', $in: ['o2'] } }), new Set(['a', 'b']));
    // Arrays and objects match as whole values.
    assert.deepStrictEqual(catalog.candidates('Post', { orgId: ['o1'] }), new Set());
    assert.deepStrictEqual(valueOf({ a: { b: 1 } }, 'a.b'), 1);
    assert.strictEqual(valueOf({ a: null }, 'a.b'), undefined);
    assert.strictEqual(valueOf({ a: 'x' }, 'a.b'), undefined);
  });

  it('should keep the search text as a cell on the row, hand it to the injected index when a $text query asks, and replay it from the file', async () => {
    const calls = [];
    const fake = () => ({
      put: (id, text) => void calls.push(['put', id, text]),
      remove: (id) => void calls.push(['remove', id]),
      query: () => [{ sid: 'p2', score: 2 }, { sid: 'p1', score: 1 }, { sid: 'nope', score: 0 }, 'junk'],
    });
    const fsi = memory();
    const searchable = { entities: { Post: { index: ['orgId'], search: ['title', 'tags'] }, Tag: {} } };
    const text = new Map([['Post', fake()]]);
    const catalog = new Catalog({ store: fsiNamespace(fsi, 'store/index'), entities: entitiesOf(searchable), text });
    assert.strictEqual(catalog.searches('Post'), true);
    assert.strictEqual(catalog.searches('Tag'), false);
    catalog.put('p1', { type: 'Post', v: 1, data: { orgId: 'o1', title: 'Hello', tags: ['x', 2, 'y'], n: 1 } });
    catalog.put('p2', { type: 'Post', v: 1, data: { orgId: 'o2', title: 'World' } });
    catalog.put('p3', { type: 'Post', v: 1, data: { orgId: 'o1', title: 42 } });
    catalog.put('t1', { type: 'Tag', v: null, data: { title: 'not searched' } });
    assert.strictEqual(catalog.row('p1').text, 'Hello x y', 'strings and string elements, joined');
    assert.strictEqual('text' in catalog.row('p3'), false, 'no searchable string: no cell');
    assert.strictEqual('text' in catalog.row('t1'), false);
    assert.deepStrictEqual(calls, [], 'the index follows lazily: nothing until a $text query');
    catalog.candidates('Post', { $text: 'w' });
    assert.deepStrictEqual(calls, [
      ['put', 'p1', 'Hello x y'],
      ['put', 'p2', 'World'],
    ]);
    // $text seeds the candidates in the index's order — a superset the
    // cursor filters (an id the index still names is not the catalog's to
    // drop); an equality narrows it.
    assert.deepStrictEqual([...catalog.candidates('Post', { $text: 'w' })], ['p2', 'p1', 'nope']);
    assert.deepStrictEqual([...catalog.candidates('Post', { orgId: 'o1', $text: 'w' })], ['p1']);
    assert.deepStrictEqual([...catalog.candidates('Post', { $text: 'w', orgId: 'o1' })], ['p1']);
    assert.strictEqual(catalog.candidates('Post', { orgId: 'o1' }).size, 2, 'no $text: as before');
    assert.strictEqual(catalog.candidates('Tag', { $text: 'w' }), null, 'no index: nothing to seed with');
    const fresh = catalog.candidates('Post', { $text: 'w' });
    fresh.clear();
    assert.strictEqual(catalog.candidates('Post', { $text: 'w' }).size, 3, 'a fresh Set every time');
    // A replacement, a tombstone, an encrypted put and a removal all leave the index.
    calls.length = 0;
    catalog.put('p1', { type: 'Post', v: 2, data: { orgId: 'o1', title: 'Again' } });
    catalog.put('p2', { type: 'Post', v: 1, gone: true });
    catalog.put('p3', { type: 'Post', encrypted: true });
    catalog.put('p1', null);
    assert.deepStrictEqual(calls, []);
    catalog.candidates('Post', { $text: 'w' });
    // The last word per id: p1 replaced then removed is one removal.
    assert.deepStrictEqual(calls, [
      ['remove', 'p1'],
      ['remove', 'p2'],
    ]);
    // A put that leaves the row as it was is nothing for the index.
    catalog.put('p4', { type: 'Post', v: 1, data: { orgId: 'o4', title: 'Same', n: 1 } });
    catalog.candidates('Post', { $text: 'w' });
    calls.length = 0;
    const dirty = catalog.dirty;
    catalog.put('p4', { type: 'Post', v: 1, data: { orgId: 'o4', title: 'Same', n: 2 } });
    catalog.candidates('Post', { $text: 'w' });
    assert.deepStrictEqual(calls, [], 'a field the catalog does not hold changed: the row stayed');
    assert.strictEqual(catalog.dirty, dirty, 'nothing to save either');
    catalog.put('p4', null);
    // The file: the sixth cell the record's `_id` (null where the row holds none and goes on), the seventh `false`
    // and the text as the eighth; a tombstone's seventh is `true`, then the stamp of its delete where the row holds
    // one — and a tombstone's view without a type keeps the row's.
    catalog.put('p1', { type: 'Post', v: 2, data: { orgId: 'o1', title: 'Again' } });
    catalog.put('p5', { type: 'Post', v: 1, data: { orgId: 'o2' } });
    catalog.put('p5', { v: 1, gone: true, deleted: [1_700_000_000_000, 'A'] });
    await catalog.save('e.9');
    const file = JSON.parse(await fsi.read('store/index', 'catalog.json'));
    assert.strictEqual(file.format, 1);
    const rowsById = Object.fromEntries(file.rows.map((row) => [row[0], row]));
    assert.deepStrictEqual(rowsById.p1, ['p1', 'Post', 2, false, { orgId: 'o1' }, null, false, 'Again']);
    assert.deepStrictEqual(rowsById.p2, ['p2', 'Post', 1, false, {}, null, true]);
    assert.deepStrictEqual(rowsById.p5, ['p5', 'Post', 1, false, {}, null, true, [1_700_000_000_000, 'A']]);
    assert.deepStrictEqual(rowsById.p3, ['p3', 'Post', null, true, {}]);
    assert.deepStrictEqual(rowsById.t1, ['t1', 'Tag', null, false, {}]);
    // A load replays the text into a fresh index, in row order.
    const replayed = [];
    const again = new Catalog({
      store: fsiNamespace(fsi, 'store/index'),
      entities: entitiesOf(searchable),
      text: new Map([['Post', { put: (id, t) => void replayed.push([id, t]), remove() {}, query: () => [] }]]),
    });
    assert.deepStrictEqual(await again.load(), { stamp: 'e.9' });
    again.candidates('Post', { $text: 'a' });
    assert.deepStrictEqual(replayed, [['p1', 'Again']]);
    assert.strictEqual(again.row('p1').text, 'Again');
    assert.deepStrictEqual(again.row('p5'), {
      type: 'Post',
      v: 1,
      encrypted: false,
      fields: {},
      gone: true,
      deleted: [1_700_000_000_000, 'A'],
    });
    // Other search fields make the file unusable: a rebuild.
    const other = { entities: { Post: { index: ['orgId'], search: ['title'] }, Tag: {} } };
    assert.strictEqual(
      await new Catalog({ store: fsiNamespace(fsi, 'store/index'), entities: entitiesOf(other) }).load(),
      null,
    );
    // An index that throws is logged, and the row is there all the same.
    const warnings = [];
    const throwing = new Map([
      [
        'Post',
        {
          put: () => {
            throw new Error('boom');
          },
          remove() {},
          query: () => [],
        },
      ],
    ]);
    const logger = { warn: (entry) => warnings.push(entry) };
    const guarded = new Catalog({
      store: fsiNamespace(fsi, 'guarded/index'),
      entities: entitiesOf(searchable),
      text: throwing,
      logger,
    });
    guarded.put('p9', { type: 'Post', v: 1, data: { title: 'x' } });
    assert.strictEqual(guarded.has('p9'), true);
    guarded.candidates('Post', { $text: 'x' });
    assert.deepStrictEqual(
      warnings.map((entry) => [entry.event, entry.sid, entry.err.message]),
      [['catalog.search', 'p9', 'boom']],
    );
    const quiet = new Catalog({
      store: fsiNamespace(fsi, 'quiet/index'),
      entities: entitiesOf(searchable),
      text: throwing,
    });
    quiet.put('p9', { type: 'Post', v: 1, data: { title: 'x' } });
    quiet.candidates('Post', { $text: 'x' });
    assert.strictEqual(quiet.has('p9'), true, 'without a logger there is nowhere to say it');
  });

  it('should answer in uniqueConflicts the keys another id already holds', () => {
    const catalog = catalogOf(schema);
    catalog.put('a', { type: 'Post', data: { orgId: 'o1', slug: 'a', name: 'A' } });
    catalog.put('b', { type: 'Post', data: { orgId: 'o1', slug: 'b', name: 'B' } });
    catalog.put('t', { type: 'Tag', data: { slug: 'a' } });
    assert.deepStrictEqual(catalog.uniqueConflicts('Post', 'new', { slug: 'a' }), [{ fields: ['slug'], other: 'a' }]);
    assert.deepStrictEqual(catalog.uniqueConflicts('Post', 'a', { slug: 'a' }), [], 'its own key');
    assert.deepStrictEqual(catalog.uniqueConflicts('Post', 'new', { orgId: 'o1', name: 'B' }), [
      { fields: ['orgId', 'name'], other: 'b' },
    ]);
    assert.deepStrictEqual(catalog.uniqueConflicts('Post', 'new', { orgId: 'o1' }), [], 'a partial composite key');
    assert.deepStrictEqual(catalog.uniqueConflicts('Post', 'new', { slug: 'a', orgId: 'o1', name: 'B' }).length, 2);
    assert.deepStrictEqual(catalog.uniqueConflicts('Tag', 'new', { slug: 'a' }), []);
    assert.deepStrictEqual(catalog.uniqueConflicts('Nope', 'new', { slug: 'a' }), []);
    // Two records already on one key (a peer's doing): both are reported.
    catalog.put('c', { type: 'Post', data: { slug: 'a' } });
    assert.deepStrictEqual(
      catalog.uniqueConflicts('Post', 'new', { slug: 'a' }).map((c) => c.other),
      ['a', 'c'],
    );
    catalog.put('a', null);
    assert.deepStrictEqual(catalog.uniqueConflicts('Post', 'new', { slug: 'a' }), [{ fields: ['slug'], other: 'c' }]);
  });

  it('should save and load the stamp and the rows, and tell what makes a file unusable', async () => {
    const fsi = memory();
    const catalog = catalogOf(schema, fsi);
    catalog.put('a', { type: 'Post', v: 1, data: { orgId: 'o1', slug: 'a' } });
    catalog.put('e', { type: 'Tag', encrypted: true });
    catalog.put('x', { data: { loose: 1 } });
    await catalog.save('epoch.7');
    assert.strictEqual(catalog.dirty, 0);
    const file = JSON.parse(await fsi.read('store/index', 'catalog.json'));
    assert.strictEqual(file.format, 1);
    assert.strictEqual(file.stamp, 'epoch.7');
    assert.deepStrictEqual(file.rows, [
      ['a', 'Post', 1, false, { orgId: 'o1', slug: 'a' }],
      ['e', 'Tag', null, true, {}],
      ['x', null, null, false, {}],
    ]);
    const loaded = catalogOf(schema, fsi);
    assert.deepStrictEqual(await loaded.load(), { stamp: 'epoch.7' });
    assert.deepStrictEqual(loaded.sids(), ['a', 'e', 'x']);
    assert.deepStrictEqual(loaded.candidates('Post', { orgId: 'o1' }), new Set(['a']));
    assert.deepStrictEqual(loaded.uniqueConflicts('Post', 'n', { slug: 'a' }), [{ fields: ['slug'], other: 'a' }]);
    assert.strictEqual(loaded.dirty, 0);
    // Other indexes: not reusable.
    const other = catalogOf({ entities: { Post: { index: ['title'] } } }, fsi);
    assert.strictEqual(await other.load(), null);
    assert.strictEqual(other.size, 0);
    // A file of another format is not read — a tag's catalog (`strict: false`) no more than the live one: nothing
    // is published, so there is no older format to read.
    await fsi.write('store/index', 'catalog.json', JSON.stringify({ ...file, format: 2 }));
    assert.strictEqual(await catalogOf(schema, fsi).load(), null, 'another format under strict');
    assert.strictEqual(await catalogOf(schema, fsi).load({ strict: false }), null, 'another format for a tag');
    await fsi.write('store/index', 'catalog.json', JSON.stringify(file));
    assert.deepStrictEqual(await catalogOf(schema, fsi).load({ strict: false }), { stamp: 'epoch.7' });
    // Absent, unreadable, or of another shape.
    assert.strictEqual(await catalogOf(schema, memory()).load(), null);
    for (const text of [
      'not json',
      '{"format":1}',
      '{"format":3,"indexes":"x"}',
      '{"format":2,"indexes":"x","stamp":"s","rows":[]}',
      '[]',
      'null',
    ]) {
      await fsi.write('store/index', 'catalog.json', text);
      assert.strictEqual(await catalogOf(schema, fsi).load(), null, text);
    }
    await fsi.write(
      'store/index',
      'catalog.json',
      JSON.stringify({ ...file, rows: [['ok', 'Post', 1, false, {}], 'junk', [7]] }),
    );
    const tolerant = catalogOf(schema, fsi);
    assert.deepStrictEqual(await tolerant.load(), { stamp: 'epoch.7' });
    assert.deepStrictEqual(tolerant.sids(), ['ok']);
  });

  it('should take the rows of a save at the start, puts that land during the write staying dirty', async () => {
    const base = memory();
    let release = null;
    const fsi = {
      ...base,
      write: async (dir, name, content) => {
        await new Promise((resolve) => {
          release = resolve;
        });
        return base.write(dir, name, content);
      },
    };
    const { entities } = normalizeSchema({ entities: { Post: { index: ['slug'] } } });
    const catalog = new Catalog({ store: fsiNamespace(fsi, 'store/index'), entities });
    catalog.put('a', { type: 'Post', v: null, data: { slug: 'a' } });
    const saving = catalog.save('e.1');
    catalog.put('b', { type: 'Post', v: null, data: { slug: 'b' } });
    assert.strictEqual(catalog.dirty, 2);
    release();
    await saving;
    assert.strictEqual(catalog.dirty, 1, 'the put during the write is still dirty');
    const file = JSON.parse(await base.read('store/index', 'catalog.json'));
    assert.deepStrictEqual(
      file.rows.map((row) => row[0]),
      ['a'],
      'the rows are as of the start',
    );
  });

  it('should keep a tombstone as a row that is there but not listed, all() paging over every entry', async () => {
    const fsi = memory();
    const { entities } = normalizeSchema({ entities: { Post: { index: ['slug'], unique: ['slug'] } } });
    const catalog = new Catalog({ store: fsiNamespace(fsi, 'store/index'), entities });
    const woken = [];
    catalog.subscribe('Post', () => woken.push('Post'));
    catalog.put('b', { type: 'Post', v: 1, data: { slug: 'b' } });
    catalog.put('a', { type: 'Post', v: 1, data: { slug: 'a' } });
    catalog.put('e', { type: 'Post', encrypted: true });
    assert.deepStrictEqual(catalog.all(), ['a', 'b', 'e']);
    assert.strictEqual(catalog.all(), catalog.all(), 'cached until the next put');
    catalog.put('b', { type: 'Post', v: 1, gone: true });
    assert.strictEqual(catalog.has('b'), false);
    assert.deepStrictEqual(catalog.sids(), ['a', 'e']);
    assert.deepStrictEqual(catalog.sids('Post'), ['a', 'e']);
    assert.deepStrictEqual(catalog.all(), ['a', 'b', 'e'], 'the tombstone is still an entry');
    assert.strictEqual(catalog.size, 3);
    assert.deepStrictEqual(catalog.row('b'), { type: 'Post', v: 1, encrypted: false, gone: true, fields: {} });
    assert.deepStrictEqual(catalog.candidates('Post', { slug: 'b' }), new Set(), 'not matched');
    assert.deepStrictEqual(catalog.uniqueConflicts('Post', 'n', { slug: 'b' }), [], 'a tombstone holds no key');
    assert.deepStrictEqual(woken, ['Post', 'Post', 'Post', 'Post'], 'watchers hear a record go');
    await catalog.save('e.3');
    const loaded = new Catalog({ store: fsiNamespace(fsi, 'store/index'), entities });
    await loaded.load();
    assert.deepStrictEqual(loaded.all(), ['a', 'b', 'e']);
    assert.deepStrictEqual(loaded.sids(), ['a', 'e']);
    assert.strictEqual(loaded.has('b'), false);
    // A revival turns the tombstone back into a row of its type.
    loaded.put('b', { type: 'Post', v: 2, data: { slug: 'b2' } });
    assert.deepStrictEqual(loaded.sids('Post'), ['a', 'b', 'e']);
    loaded.put('e', null);
    assert.deepStrictEqual(loaded.all(), ['a', 'b'], 'no file, no entry');
  });

  // A scan pulled whole: `{ ids, sorted }` as the eager scan once answered.
  const scanOf = (catalog, type, plan) => {
    const scanned = catalog.scan(type, plan);
    const ids = [];
    for (let id = scanned.next(); id !== null; id = scanned.next()) ids.push(id);
    return { ids, sorted: scanned.sorted };
  };
  const scanIds = (catalog, type, plan) => scanOf(catalog, type, plan).ids;

  it('should key an array past the cap whole, every scan still yielding it', () => {
    const catalog = catalogOf({ entities: { Post: { index: ['tags'] } } });
    const many = [];
    for (let i = 0; i < 71; i++) many.push(`t${i}`);
    many.push('x');
    catalog.put('big', { type: 'Post', v: 1, data: { tags: many } });
    catalog.put('two', { type: 'Post', v: 1, data: { tags: ['x', 'y'] } });
    catalog.put('one', { type: 'Post', v: 1, data: { tags: ['y'] } });
    const plan = { index: ['tags'], prefix: ['x'], range: null, desc: false };
    const { ids, sorted } = scanOf(catalog, 'Post', plan);
    assert.deepStrictEqual(ids.slice().sort(), ['big', 'two'], 'the row keyed whole comes along, once');
    assert.strictEqual(sorted, false);
    // Every scan: a range too, and the whole collection.
    const whole = scanOf(catalog, 'Post', { index: ['tags'], prefix: [], range: null, desc: false });
    assert.deepStrictEqual(whole.ids.slice().sort(), ['big', 'one', 'two']);
    assert.strictEqual(whole.ids.filter((id) => id === 'big').length, 1, 'once');
    // Under the cap again: out of the overflow, in the index.
    catalog.put('big', { type: 'Post', v: 2, data: { tags: ['z'] } });
    assert.deepStrictEqual(scanIds(catalog, 'Post', plan), ['two']);
    assert.deepStrictEqual(scanIds(catalog, 'Post', { index: ['tags'], prefix: ['z'], range: null, desc: false }), [
      'big',
    ]);
  });

  it('should count multi, so a scan is sorted again once the last array-valued row leaves', () => {
    const catalog = catalogOf({ entities: { Post: { index: ['n'] } } });
    const plan = { index: ['n'], prefix: [], range: null, desc: false };
    catalog.put('a', { type: 'Post', v: 1, data: { n: [3, 1] } });
    catalog.put('b', { type: 'Post', v: 1, data: { n: 2 } });
    assert.deepStrictEqual(scanOf(catalog, 'Post', plan), { ids: ['a', 'b'], sorted: false });
    catalog.put('a', { type: 'Post', v: 2, data: { n: 4 } });
    assert.deepStrictEqual(scanOf(catalog, 'Post', plan), { ids: ['b', 'a'], sorted: true });
    catalog.put('c', { type: 'Post', v: 1, data: { n: [0] } });
    assert.strictEqual(scanOf(catalog, 'Post', plan).sorted, false);
    catalog.put('c', null);
    assert.deepStrictEqual(scanOf(catalog, 'Post', plan), { ids: ['b', 'a'], sorted: true });
    assert.deepStrictEqual(scanOf(catalog, 'Post', { ...plan, desc: true }), { ids: ['a', 'b'], sorted: true });
  });

  it('should re-key on a put only the indexes a changed field belongs to, the sorted id lists staying', () => {
    const catalog = catalogOf({ entities: { Post: { index: ['a', 'b'], unique: ['slug'] } } });
    catalog.put('p', { type: 'Post', v: 1, data: { a: 1, b: 1, slug: 's1' } });
    catalog.put('q', { type: 'Post', v: 1, data: { a: 2, b: 2, slug: 's2' } });
    const ids = catalog.sids('Post');
    const all = catalog.all();
    const byA = { index: ['a'], prefix: [], range: null, desc: false };
    const byB = { index: ['b'], prefix: [], range: null, desc: false };
    catalog.put('p', { type: 'Post', v: 2, data: { a: 5, b: 1, slug: 's1' } });
    assert.strictEqual(catalog.sids('Post'), ids, 'the id set did not move: the list stays');
    assert.strictEqual(catalog.all(), all);
    assert.deepStrictEqual(scanIds(catalog, 'Post', byA), ['q', 'p']);
    assert.deepStrictEqual(scanIds(catalog, 'Post', byB), ['p', 'q']);
    assert.deepStrictEqual(catalog.candidates('Post', { a: 5 }), new Set(['p']));
    assert.deepStrictEqual(catalog.candidates('Post', { a: 1 }), new Set());
    // The unique key moves with its field.
    catalog.put('p', { type: 'Post', v: 3, data: { a: 5, b: 1, slug: 's9' } });
    assert.deepStrictEqual(catalog.uniqueConflicts('Post', 'n', { slug: 's9' }), [{ fields: ['slug'], other: 'p' }]);
    assert.deepStrictEqual(catalog.uniqueConflicts('Post', 'n', { slug: 's1' }), []);
    // A field gone, a field new, both indexes right.
    catalog.put('p', { type: 'Post', v: 4, data: { b: 7, slug: 's9' } });
    assert.deepStrictEqual(catalog.candidates('Post', { a: 5 }), new Set());
    assert.deepStrictEqual(scanIds(catalog, 'Post', byA), ['p', 'q'], 'p keyed under nothing sorts first');
    assert.deepStrictEqual(scanIds(catalog, 'Post', byB), ['q', 'p']);
    assert.strictEqual(catalog.sids('Post'), ids);
    // Of another collection now, or gone: the lists move.
    catalog.put('p', { type: 'Post', v: 5, gone: true });
    assert.notStrictEqual(catalog.sids('Post'), ids);
    assert.deepStrictEqual(scanIds(catalog, 'Post', byB), ['q']);
  });

  it('should build the sorted indexes once on load, define and adopt, and read the same', async () => {
    const fsi = memory();
    const byN = { entities: { Post: { index: ['n'] } } };
    const catalog = catalogOf(byN, fsi);
    for (let i = 0; i < 1200; i++) {
      catalog.put(`p${String(i).padStart(4, '0')}`, { type: 'Post', v: 1, data: { n: (i * 7) % 100 } });
    }
    const range = { lower: { value: 10, inclusive: true }, upper: { value: 20, inclusive: false } };
    const plan = { index: ['n'], prefix: [], range, desc: false };
    const expected = scanIds(catalog, 'Post', plan);
    assert.ok(expected.length > 100);
    await catalog.save('s.1');
    const loaded = catalogOf(byN, fsi);
    await loaded.load();
    assert.deepStrictEqual(scanIds(loaded, 'Post', plan), expected);
    assert.deepStrictEqual(
      scanIds(loaded, 'Post', { ...plan, desc: true }),
      scanIds(catalog, 'Post', { ...plan, desc: true }),
    );
    const adopted = catalogOf(byN);
    adopted.adopt(catalog.rows());
    assert.deepStrictEqual(scanIds(adopted, 'Post', plan), expected);
    // Defined again under another key: the rows are bare until indexed again — then the same.
    const def = entitiesOf({ entities: { Post: { index: [['n', 'm']] } } }).get('Post');
    loaded.define('Post', def);
    const compound = { index: ['n', 'm'], prefix: [10], range: null, desc: false };
    assert.deepStrictEqual(scanIds(loaded, 'Post', compound), [], 'bare until indexed again');
    for (const id of loaded.sids('Post').slice()) {
      loaded.put(id, { type: 'Post', v: 1, data: { n: catalog.row(id).fields.n, m: 1 } });
    }
    assert.deepStrictEqual(scanIds(loaded, 'Post', { index: ['n', 'm'], prefix: [], range, desc: false }), expected);
  });

  it('should keep the sealed listing as the catalog’s set: a plain write leaves it the same array, a sealed write rebuilds it once, and a collection without sealed records answers the shared empty one', () => {
    const catalog = catalogOf({ entities: { Post: { index: ['orgId'] }, Tag: {} } });
    const none = catalog.sealed('Post');
    assert.deepStrictEqual(none, []);
    assert.ok(Object.isFrozen(none), 'the empty listing is shared, so frozen');
    assert.strictEqual(catalog.sealed('Tag'), none, 'one empty listing for every collection without sealed records');
    catalog.put('p1', { type: 'Post', v: 1, data: { orgId: 'o1' } });
    assert.strictEqual(catalog.sealed('Post'), none, 'a plain write makes no sealed record');
    catalog.put('e2', { type: 'Post', encrypted: true });
    catalog.put('e1', { type: 'Post', encrypted: true });
    const sealed = catalog.sealed('Post');
    assert.deepStrictEqual(sealed, ['e1', 'e2']);
    assert.strictEqual(catalog.sealed('Post'), sealed, 'read again: the same array');
    // Plain writes of the collection — an insert, an update, a delete — leave the sealed listing as it was.
    catalog.put('p2', { type: 'Post', v: 1, data: { orgId: 'o1' } });
    catalog.put('p1', { type: 'Post', v: 2, data: { orgId: 'o2' } });
    catalog.put('p2', null);
    assert.strictEqual(catalog.sealed('Post'), sealed, 'plain writes leave the listing the same array');
    // A sealed record gone: the listing is built again, once, from the set.
    catalog.put('e1', null);
    const rest = catalog.sealed('Post');
    assert.deepStrictEqual(rest, ['e2']);
    assert.strictEqual(catalog.sealed('Post'), rest);
    // A sealed record of another collection now: it leaves one listing and joins the other.
    catalog.put('e2', { type: 'Tag', encrypted: true });
    assert.strictEqual(catalog.sealed('Post'), none, 'the last sealed record gone: the shared empty one');
    assert.deepStrictEqual(catalog.sealed('Tag'), ['e2']);
    // A load rebuilds the set with the rows.
    catalog.put('e3', { type: 'Post', encrypted: true });
    assert.deepStrictEqual(catalog.sealed('Post'), ['e3']);
  });
});
