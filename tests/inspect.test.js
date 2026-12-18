'use strict';

// The inspector (src/inspect/inspect.js): a record's anatomy, raw, and an
// anonymized copy that keeps the shape and loses the words.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const syncom = require('../src/all/all.js');
const { memory } = require('../src/memory/memory.js');
const { inspect, anonymize } = require('../src/inspect/inspect.js');
const { INVALID_ARGUMENT } = require('./utils/errors.js');

describe('inspect', () => {
  it('should lay a record out by field and kind with its log in inspect(), and keep the shape and hash every string in anonymize()', async (t) => {
    const storage = await syncom.createDatabase({ path: '/i', fsi: memory(), logger: false, defer: 0 });
    t.after(() => storage.close().catch(() => {}));
    const id = await storage.insert({ title: 'a', n: 1, profile: { city: 'Kyiv' } });
    await storage.inc(id, 'hits', 2);
    await storage.add(id, 'tags', ['x', 'y']);
    await storage.remove(id, 'tags', ['x']);
    await storage.splice(id, 'body', 0, 0, 'hello');
    await storage.mark(id, 'body', 0, 2, 'bold', true);
    await storage.push(id, 'items', [1, 2]);
    await storage.treeMove(id, 'outline', 'r');
    const [first] = await storage.elements(id, 'items');
    await storage.update(id, { [`items/${first}/note`]: 'n' });
    await storage.splice(id, 'items', 0, 1);
    const report = await inspect(storage, id);
    assert.deepStrictEqual([report.sid, report.present, report.encrypted, report.alive], [id, true, false, true]);
    assert.deepStrictEqual(report.reading, {
      title: 'a',
      n: 1,
      profile: { city: 'Kyiv' },
      hits: 2,
      tags: ['y'],
      body: 'hello',
      items: [2],
      outline: [{ id: 'r', children: [] }],
    });
    assert.deepStrictEqual(Object.keys(report.data).sort(), [
      'body',
      'hits',
      'items',
      `items/${first}/note`,
      'n',
      'outline',
      'profile',
      'tags',
      'title',
    ]);
    const byField = Object.fromEntries(report.fields.map((field) => [field.field, field]));
    assert.deepStrictEqual(
      report.fields.map((field) => [field.field, field.kind, field.reachable]),
      [
        ['body', 'text', true],
        ['hits', 'counter', true],
        ['items', 'list', true],
        [`items/${first}/note`, 'register', false],
        ['n', 'register', true],
        ['outline', 'tree', true],
        ['profile', 'register', true],
        ['tags', 'set', true],
        ['title', 'register', true],
      ],
    );
    assert.deepStrictEqual(byField.title.stamp[1], storage.nodeId);
    assert.deepStrictEqual(Object.keys(byField.hits.sums), [storage.nodeId]);
    assert.deepStrictEqual([byField.tags.elements, byField.tags.live], [2, 1]);
    assert.deepStrictEqual([byField.body.k, byField.body.runs, byField.body.marks], ['t', 1, 1]);
    assert.deepStrictEqual(
      [byField.items.k, byField.items.runs, byField.items.cuts],
      ['l', 1, undefined],
      'a cut of an own run lands in the run',
    );
    assert.deepStrictEqual([byField.outline.nodes, byField.outline.moves], [1, 1]);
    assert.deepStrictEqual([report.base?.[1], report.deleted, report.purged], [storage.nodeId, null, null]);
    // The log: every retained entry of the record, by seq.
    assert.deepStrictEqual(
      report.log.map((entry) => entry.type),
      ['write', 'inc', 'add', 'remove', 'splice', 'mark', 'splice', 'tree', 'set', 'splice'],
    );
    assert.deepStrictEqual(
      report.log.map((entry) => entry.seq),
      report.log.map((entry) => entry.seq).sort((a, b) => a - b),
    );
    assert.ok(report.log.every((entry) => entry.origin === storage.nodeId && entry.signed && !entry.skipped));
    assert.strictEqual(report.log[1].field, 'hits');
    assert.strictEqual(report.log[0].eventId, storage.log.formatId(report.log[0].seq));
    // A deleted record, an absent one, an encrypted one.
    await storage.delete(id);
    const gone = await inspect(storage, id);
    assert.deepStrictEqual([gone.present, gone.alive, gone.reading, gone.fields.length], [true, false, null, 0]);
    assert.strictEqual(gone.log.at(-1).type, 'delete');
    const absent = await inspect(storage, 'absent');
    assert.deepStrictEqual([absent.present, absent.data, absent.fields, absent.log], [false, null, [], []]);
    const sealed = await storage.insert({ secret: 1 }, { encrypted: true });
    const hidden = await inspect(storage, sealed);
    assert.deepStrictEqual([hidden.encrypted, hidden.alive, hidden.data, hidden.log], [true, true, { secret: 1 }, []]);
    await assert.rejects(() => inspect(storage, 'bad id!'), { code: 'ALX_ERR_INVALID_SID' });
    await assert.rejects(() => inspect({}, id), INVALID_ARGUMENT);
    // anonymize: the shape stays, every string and every key is a stable hash, nothing else touched.
    const page = await storage.snapshot();
    const copy = anonymize(page, { salt: 'bug-42', keys: false });
    assert.strictEqual(copy.records.length, page.records.length);
    assert.notStrictEqual(copy.records[0].sid, page.records[0].sid);
    assert.match(copy.records[0].sid, /^~[0-9a-f]{16}$/);
    assert.strictEqual(
      copy.records[0].sid,
      anonymize(page.records[0].sid, { salt: 'bug-42' }),
      'stable under one salt',
    );
    assert.notStrictEqual(copy.records[0].sid, anonymize(page.records[0].sid, { salt: 'other' }));
    assert.strictEqual(JSON.stringify(copy).includes('Kyiv'), false);
    const plain = { n: 1, ok: true, nothing: null, list: [1, 'x'] };
    assert.deepStrictEqual(anonymize(plain, { salt: 's', keys: false }), {
      n: 1,
      ok: true,
      nothing: null,
      list: [1, anonymize('x', { salt: 's' })],
    });
    // Keys by default: a set's element, an origin in a clock, a vector's streams are keys.
    const keyed = anonymize({ title: 'a', sets: { tags: { 'ada@example.com': {} } } }, { salt: 's' });
    assert.deepStrictEqual(Object.keys(keyed), [anonymize('title', { salt: 's' }), anonymize('sets', { salt: 's' })]);
    assert.strictEqual(JSON.stringify(keyed).includes('example.com'), false);
    // No salt given: a fresh one each call, so two copies cannot be lined up.
    assert.notStrictEqual(anonymize('ada'), anonymize('ada'));
    assert.throws(() => anonymize({ f: () => 1 }), INVALID_ARGUMENT);
    assert.throws(() => anonymize('x', { salt: 7 }), INVALID_ARGUMENT);
  });

  it('should suggest through indexAdvisor() the indexes the queries asked for and no index served', async (t) => {
    const { indexAdvisor } = require('../src/inspect/inspect.js');
    const schema = { entities: { Task: { index: ['boardId'] } } };
    const storage = await syncom.createDatabase({ path: '/a', fsi: memory(), logger: false, defer: 0, schema });
    t.after(() => storage.close().catch(() => {}));
    for (let i = 0; i < 5; i++) {
      await storage.Task.insert({ boardId: `b${i % 2}`, rank: i, done: i % 2 === 0, title: `t${i}` });
    }
    const advisor = indexAdvisor(storage);
    // Served by the index: nothing to suggest.
    await storage.Task.select({ boardId: 'b0' }).fetch();
    await storage.Task.select({ boardId: 'b0' }).fetch();
    // Not served: a sort the index has not, an equality on a field with none, a range, twice one of them.
    await storage.Task.select({ boardId: 'b0' }).order('rank').fetch();
    await storage.Task.select({ boardId: 'b0' }).order('rank').limit(2).fetch();
    await storage.Task.select({ done: true }).fetch();
    await storage.Task.select({ boardId: 'b1', rank: { $gte: 2 } })
      .desc('rank')
      .fetch();
    await storage.Task.select({ title: { $regex: /t/ } }).count();
    await storage.Task.select({}).fetch();
    assert.deepStrictEqual(advisor.suggest(), [
      { entity: 'Task', index: ['boardId', 'rank'], queries: 3 },
      { entity: 'Task', index: ['done'], queries: 1 },
    ]);
    // The suggestion is a copy; stopped, nothing more is heard.
    advisor.suggest()[0].index.push('x');
    assert.deepStrictEqual(advisor.suggest()[0].index, ['boardId', 'rank']);
    advisor.stop();
    await storage.Task.select({ done: false }).fetch();
    assert.strictEqual(advisor.suggest().length, 2);
    assert.throws(() => indexAdvisor({}), INVALID_ARGUMENT);
    // Defined as suggested, the plan is served.
    await storage.addCollections({ Note: { index: [['boardId', 'rank']] } });
    assert.strictEqual(storage.Note.select({ boardId: 'b0' }).order('rank').explain().sortedByIndex, true);
  });
});
