'use strict';

// MongoDB driver syntax over the collections (the rules are the header of tests/mql.test.js), as one function a file
// calls: over the Node halves there, over the browser halves in tests/mql.browser.test.js — every module here is
// required after the caller primed its halves.

const { describe, it } = require('node:test');

const assert = require('node:assert/strict');
const syncom = require('../../src/all/all.js');
const { mql, WRITERS } = require('../../src/mql/mql.js');
const { ROW_CODES: MQL_ROW_CODES } = require('../../src/mql/writes.js');
const { MAX_STAGE_ROWS, MAX_STAGES, MAX_ROWS_OUT, planOf, runStages } = require('../../src/mql/aggregate.js');
const { MAX_TEXT } = require('../../src/mql/expressions.js');
const { ROW_CODES } = require('../../src/collection.js');
const { openShared } = require('../../src/shared/shared.js');
const { createSearch } = require('../../src/search/search.js');
const { createFakeLocks } = require('../utils/fake-locks.js');
const { createLeaderPort } = require('../utils/fake-port.js');
const { waitUntil } = require('../utils/mesh.js');
const { INVALID_ARGUMENT } = require('../utils/errors.js');

const runMqlTests = () => {
  let opened = 0;
  const SCHEMA = { entities: { User: {}, Post: {} } };
  const open = async (t, options = {}) => {
    const db = await syncom.createDatabase({
      engine: syncom.memoryEngine(),
      path: `mql-${++opened}`,
      logger: false,
      defer: 0,
      schema: SCHEMA,
      ...options,
    });
    t.after(() => db.close().catch(() => {}));
    return db;
  };
  const names = (docs) => docs.map((doc) => doc.name);
  const PEOPLE = [
    { sid: 'ada', name: 'Ada', age: 36, tags: ['math', 'code'], address: { city: 'London' } },
    { sid: 'bob', name: 'Bob', age: 25, tags: ['art'] },
    { sid: 'cy', name: 'Cy', age: 41, address: { city: 'Paris' } },
    { sid: 'di', name: 'Di', age: null },
    { sid: 'ed', name: 'Ed', age: 19, tags: [] },
  ];
  const people = async (t, options) => {
    const db = await open(t, options);
    await db.User.insertMany(PEOPLE);
    return db;
  };

  describe('mql: the collection hook', () => {
    it('should put a plugin’s collection methods on every collection, bound and hidden, the writers named', async (t) => {
      const calls = [];
      const shout = Object.freeze({
        name: 'shout',
        setup: ({ storage }) => ({
          collection: {
            methods: {
              loud(word) {
                calls.push([this.name, storage.name, word]);
                return word.toUpperCase();
              },
              stamp() {},
            },
            writers: ['stamp'],
          },
        }),
      });
      const db = await open(t, { plugins: [shout] });
      assert.strictEqual(db.User.loud('hi'), 'HI');
      const { loud } = db.Post;
      assert.strictEqual(loud('bye'), 'BYE', 'bound to its collection');
      assert.deepStrictEqual(calls, [
        ['User', db.name, 'hi'],
        ['Post', db.name, 'bye'],
      ]);
      assert.strictEqual(Object.keys(db.User).includes('loud'), false, 'not enumerable');
      await db.addCollections({ Tag: {} });
      assert.strictEqual(db.Tag.loud('x'), 'X', 'a collection added later has them too');
      // `/all`'s mql first, then the caller's plugin.
      const table = db[Symbol.for('syncom.collectionMethods')];
      assert.deepStrictEqual(Object.keys(table.methods).slice(-2), ['loud', 'stamp']);
      assert.deepStrictEqual(table.writers.at(-1), 'stamp');
      assert.strictEqual(table.writers.includes('loud'), false);
    });

    it('should refuse a collection method named like a member of every Collection, claimed twice, or a writer of none', async (t) => {
      const plugin = (name, collection) => Object.freeze({ name, setup: () => ({ collection }) });
      const refused = async (plugins, pattern) =>
        assert.rejects(open(t, { plugins }), { ...INVALID_ARGUMENT, message: pattern });
      await refused([plugin('a', { methods: { distinct() {} } })], /distinct\(\) is a member of every Collection/);
      await refused([plugin('a', { methods: { then() {} } })], /then\(\) is a member/);
      await refused([plugin('a', { methods: { x: 1 } })], /x is not a function/);
      await refused([plugin('a', { methods: { x() {} } }), plugin('b', { methods: { x() {} } })], /x\(\) is a member/);
      await refused([plugin('a', { methods: { x() {} }, writers: ['y'] })], /writer y names none/);
      await refused([plugin('a', { methods: { x() {} }, writers: 'x' })], /writers is an array/);
      await refused([plugin('a', [])], /collection takes \{ methods, writers \}/);
      // An entity's static named like a plugin's collection method is refused too, the plugin named.
      await assert.rejects(open(t, { schema: { entities: { User: { statics: { find() {} } } } } }), {
        ...INVALID_ARGUMENT,
        message: /statics\.find is the collection method find\(\) of the 'mql' plugin/,
      });
    });

    it('should refuse a static named like a plugin’s collection method, naming the plugin, and take it without the plugin', async (t) => {
      const statics = { find: () => 'the application’s own' };
      const schema = { entities: { User: { statics } } };
      const base = { engine: syncom.memoryEngine(), logger: false, defer: 0, schema };
      // /all registers mql: the sixteen names of the driver's methods are every collection's.
      await assert.rejects(syncom.createDatabase({ ...base, path: 'shadow-1' }), {
        ...INVALID_ARGUMENT,
        message: /statics\.find is the collection method find\(\) of the 'mql' plugin — rename the static/,
      });
      const db = await open(t);
      await assert.rejects(db.addCollections({ Post2: { statics: { bulkWrite() {} } } }), {
        ...INVALID_ARGUMENT,
        message: /statics\.bulkWrite is the collection method bulkWrite\(\) of the 'mql' plugin/,
      });
      // A name the core's own Collection answers to says so, as before.
      await assert.rejects(
        db.addCollections({ Post3: { statics: { select() {} } } }),
        /member of every Collection already/,
      );
      // Without the plugin the name is the application's.
      const core = require('../../index.js');
      const { schema: schemaPlugin } = require('../../src/schema/schema.js');
      const plain = { ...base, path: 'shadow-2', engine: syncom.memoryEngine(), plugins: [schemaPlugin] };
      const lean = await core.createDatabase(plain);
      t.after(() => lean.close().catch(() => {}));
      assert.strictEqual(lean.User.find(), 'the application’s own');
    });

    it('should register mql in /all after query, its writers the ones a follower forwards, its verdicts the collection’s', async (t) => {
      assert.strictEqual(syncom.PLUGINS.at(-1), mql);
      assert.strictEqual(syncom.mql, mql);
      assert.deepStrictEqual(mql.requires, ['query']);
      assert.deepStrictEqual([...MQL_ROW_CODES], [...ROW_CODES], 'one list, kept in step');
      const db = await open(t);
      const table = db[Symbol.for('syncom.collectionMethods')];
      assert.deepStrictEqual([...table.writers], [...WRITERS]);
      for (const name of WRITERS) assert.strictEqual(typeof db.User[name], 'function');
      for (const name of ['find', 'findOne', 'countDocuments', 'estimatedDocumentCount', 'aggregate']) {
        assert.strictEqual(typeof db.User[name], 'function');
        assert.strictEqual(table.writers.includes(name), false, `${name} is a reader`);
      }
      // `distinct()` stays the collection's own.
      assert.strictEqual(db.User.distinct, syncom.Database.Collection.prototype.distinct);
    });
  });

  describe('mql: inserts and the ids', () => {
    it('should answer an insert with the _id its landing gave it, the deferred window flushed where it holds one', async (t) => {
      const db = await open(t, { defer: 50 });
      const one = await db.User.insertOne({ sid: 'ada', name: 'Ada' });
      assert.strictEqual(one.acknowledged, true);
      assert.strictEqual(one.insertedSid, 'ada');
      assert.strictEqual(one.insertedId, db.localIdOf('ada'));
      assert.strictEqual(typeof one.insertedId, 'number');
      const minted = await db.User.insertOne({ name: 'Bob' });
      assert.notStrictEqual(minted.insertedId, one.insertedId);
      assert.strictEqual(syncom.Database.generateSid !== undefined, true);
      const many = await db.User.insertMany([{ name: 'Cy' }, { sid: 'di', name: 'Di' }]);
      assert.strictEqual(many.insertedCount, 2);
      assert.strictEqual(many.insertedSids[1], 'di');
      assert.strictEqual(many.insertedIds[1], db.localIdOf('di'));
      // A record the core wrote, still in the deferred window: a read lands it for its `_id`.
      await db.User.insert({ sid: 'late', name: 'Late' });
      const late = await db.User.findOne({ sid: 'late' });
      assert.strictEqual(late._id, db.localIdOf('late'));
      assert.notStrictEqual(late._id, null);
      // The document: `_id`, then `sid`, then the data; `$type` left out.
      assert.deepStrictEqual(Object.keys(late), ['_id', 'sid', 'name']);
    });

    it('should refuse an _id, an operator name or no document on an insert, before anything is written', async (t) => {
      const db = await open(t);
      await assert.rejects(db.User.insertOne({ _id: 7, name: 'x' }), {
        ...INVALID_ARGUMENT,
        message: /_id is the storage's/,
      });
      await assert.rejects(db.User.insertOne({ $type: 'Post' }), {
        ...INVALID_ARGUMENT,
        message: /\$type is an operator/,
      });
      await assert.rejects(db.User.insertOne('ada'), INVALID_ARGUMENT);
      await assert.rejects(db.User.insertMany([{ name: 'a' }, { _id: 1 }]), INVALID_ARGUMENT);
      await assert.rejects(db.User.insertMany([]), INVALID_ARGUMENT);
      await assert.rejects(db.User.insertOne({ a: 1 }, { session: {} }), { ...INVALID_ARGUMENT, message: /session/ });
      await assert.rejects(db.User.insertOne({ a: 1 }, { nope: 1 }), {
        ...INVALID_ARGUMENT,
        message: /unknown option nope/,
      });
      assert.strictEqual(await db.User.countDocuments(), 0);
      // An insert of a sid that is there: the core's refusal, as it is.
      await db.User.insertOne({ sid: 'ada' });
      await assert.rejects(db.User.insertOne({ sid: 'ada' }), { code: 'ALX_ERR_EXISTS' });
      // A Date is the ISO text a record stores.
      const when = new Date('2026-01-02T03:04:05.000Z');
      await db.User.insertOne({ sid: 'dated', when });
      assert.strictEqual((await db.User.findOne({ sid: 'dated' })).when, when.toISOString());
      assert.strictEqual((await db.User.findOne({ when: { $gte: new Date('2026-01-01') } })).sid, 'dated');
    });

    it('should stop an ordered insertMany at its first refusal and run the rest of an unordered one, ALX_ERR_BULK_WRITE saying which', async (t) => {
      const db = await open(t);
      await db.User.insertOne({ sid: 'taken' });
      const ordered = await db.User.insertMany([{ sid: 'a' }, { sid: 'taken' }, { sid: 'b' }]).catch((error) => error);
      assert.strictEqual(ordered.code, 'ALX_ERR_BULK_WRITE');
      assert.ok(ordered instanceof syncom.SyncomError);
      assert.deepStrictEqual(ordered.writeErrors, [
        { index: 1, code: 'ALX_ERR_EXISTS', message: ordered.writeErrors[0].message, sid: 'taken' },
      ]);
      assert.strictEqual(ordered.result.insertedCount, 1);
      assert.deepStrictEqual(ordered.result.insertedSids, { 0: 'a' });
      assert.strictEqual(ordered.result.insertedIds[0], db.localIdOf('a'));
      assert.strictEqual(ordered.cause.code, 'ALX_ERR_EXISTS');
      assert.strictEqual(await db.User.countDocuments({ sid: 'b' }), 0, 'nothing after the refusal');
      const unordered = await db.User.insertMany([{ sid: 'c' }, { sid: 'taken' }, { sid: 'd' }], {
        ordered: false,
      }).catch((error) => error);
      assert.strictEqual(unordered.writeErrors.length, 1);
      assert.deepStrictEqual(unordered.result.insertedSids, { 0: 'c', 2: 'd' });
      assert.strictEqual(JSON.parse(JSON.stringify(unordered.writeErrors))[0].index, 1, 'the verdicts are JSON');
    });
  });

  describe('mql: filters', () => {
    it('should match null and a field that is not there alike, $ne null only a field that holds a value', async (t) => {
      const db = await people(t);
      assert.deepStrictEqual(names(await db.User.find({ age: null }).toArray()), ['Di']);
      assert.deepStrictEqual(names(await db.User.find({ tags: null }, { sort: { name: 1 } }).toArray()), ['Cy', 'Di']);
      assert.deepStrictEqual(names(await db.User.find({ tags: { $eq: null } }, { sort: { name: 1 } }).toArray()), [
        'Cy',
        'Di',
      ]);
      const held = await db.User.find({ tags: { $ne: null } }, { sort: { name: 1 } }).toArray();
      assert.deepStrictEqual(names(held), ['Ada', 'Bob', 'Ed']);
      const inNull = await db.User.find({ age: { $in: [null, 25] } }, { sort: { name: 1 } }).toArray();
      assert.deepStrictEqual(names(inNull), ['Bob', 'Di']);
      const notIn = await db.User.find({ tags: { $nin: [null, 'art'] } }, { sort: { name: 1 } }).toArray();
      assert.deepStrictEqual(names(notIn), ['Ada', 'Ed']);
      assert.strictEqual(await db.User.countDocuments({ tags: { $exists: 1 } }), 3);
      assert.strictEqual(await db.User.countDocuments({ tags: { $exists: 0 } }), 2);
    });

    it('should read $type by BSON alias and number, an array by its elements, a type no JSON value is as none', async (t) => {
      const db = await people(t);
      assert.strictEqual(await db.User.countDocuments({ tags: { $type: 'string' } }), 2, 'an array of strings');
      assert.strictEqual(await db.User.countDocuments({ tags: { $type: 'array' } }), 3);
      assert.strictEqual(await db.User.countDocuments({ tags: { $type: 4 } }), 3);
      assert.strictEqual(await db.User.countDocuments({ age: { $type: 'int' } }), 4);
      assert.strictEqual(await db.User.countDocuments({ age: { $type: ['double', 'null'] } }), 5);
      assert.strictEqual(await db.User.countDocuments({ age: { $type: 10 } }), 1);
      assert.strictEqual(await db.User.countDocuments({ address: { $type: 'object' } }), 2);
      assert.strictEqual(await db.User.countDocuments({ name: { $type: 'bool' } }), 0);
      assert.strictEqual(await db.User.countDocuments({ name: { $type: 'date' } }), 0, 'no JSON value is a date');
      assert.throws(() => db.User.find({ name: { $type: 'boolean' } }), {
        ...INVALID_ARGUMENT,
        message: /no BSON type/,
      });
    });

    it('should take a field-level $not, a RegExp as a value or in $in, $all of $elemMatch, and dotted paths', async (t) => {
      const db = await people(t);
      const young = await db.User.find({ age: { $not: { $gt: 30 } } }, { sort: { name: 1 } }).toArray();
      assert.deepStrictEqual(names(young), ['Bob', 'Di', 'Ed'], 'a field that is not a number is not above 30');
      assert.deepStrictEqual(names(await db.User.find({ name: { $not: /^[AB]/ } }).toArray()).sort(), [
        'Cy',
        'Di',
        'Ed',
      ]);
      assert.deepStrictEqual(names(await db.User.find({ name: /^a/i }).toArray()), ['Ada']);
      assert.deepStrictEqual(names(await db.User.find({ name: { $regex: '^a', $options: 'i' } }).toArray()), ['Ada']);
      const either = await db.User.find({ name: { $in: [/^C/, 'Ed'] } }, { sort: { name: 1 } }).toArray();
      assert.deepStrictEqual(names(either), ['Cy', 'Ed']);
      const neither = await db.User.find({ name: { $nin: [/^[A-C]/, 'Ed'] } }).toArray();
      assert.deepStrictEqual(names(neither), ['Di']);
      assert.deepStrictEqual(names(await db.User.find({ 'address.city': 'Paris' }).toArray()), ['Cy']);
      assert.deepStrictEqual(
        names(await db.User.find({ 'tags.0': 'math' }).toArray()),
        ['Ada'],
        'an array by its index',
      );
      assert.deepStrictEqual(names(await db.User.find({ tags: { $all: ['code', 'math'] } }).toArray()), ['Ada']);
      assert.strictEqual(await db.User.countDocuments({ tags: { $all: [] } }), 0, 'an empty $all matches nothing');
      assert.strictEqual(await db.User.countDocuments({ tags: { $size: 0 } }), 1);
      await db.Post.insertMany([
        {
          sid: 'p1',
          votes: [
            { by: 'ada', up: true },
            { by: 'bob', up: false },
          ],
        },
        { sid: 'p2', votes: [{ by: 'cy', up: true }] },
      ]);
      const byAll = await db.Post.find({
        votes: { $all: [{ $elemMatch: { up: true } }, { $elemMatch: { by: 'bob' } }] },
      }).toArray();
      assert.deepStrictEqual(
        byAll.map((doc) => doc.sid),
        ['p1'],
      );
      const byOr = await db.Post.find({ votes: { $elemMatch: { $or: [{ by: 'cy' }, { by: 'nobody' }] } } }).toArray();
      assert.deepStrictEqual(
        byOr.map((doc) => doc.sid),
        ['p2'],
        'an $elemMatch of logical operators is a filter',
      );
      assert.strictEqual(await db.User.countDocuments({ $comment: 'a note', age: { $gte: 30 } }), 2);
      assert.strictEqual(await db.User.countDocuments({ $nor: [{ age: { $gte: 30 } }, { age: null }] }), 2);
    });

    it('should find by _id and by sid, the records of this collection alone, and sort and project by both', async (t) => {
      const db = await people(t);
      const ada = await db.User.findOne({ sid: 'ada' });
      assert.deepStrictEqual(await db.User.findOne({ _id: ada._id }), ada);
      assert.deepStrictEqual(await db.User.findOne({ _id: { $in: [ada._id] } }), ada);
      await db.Post.insertOne({ sid: 'p' });
      const post = await db.Post.findOne({ sid: 'p' });
      assert.strictEqual(await db.User.findOne({ _id: post._id }), null, 'another collection’s record is none');
      assert.strictEqual(await db.User.findOne({ sid: 'p' }), null);
      assert.strictEqual((await db.User.select({ _id: post._id }).fetch()).length, 0, 'the cursor’s own too');
      const bySid = await db.User.find({}, { sort: { sid: -1 }, projection: { _id: 0 } }).toArray();
      assert.deepStrictEqual(
        bySid.map((doc) => doc.sid),
        ['ed', 'di', 'cy', 'bob', 'ada'],
      );
      const byId = await db.User.find({}, { sort: [['_id', 1]], projection: { sid: 1 } }).toArray();
      assert.deepStrictEqual(Object.keys(byId[0]), ['_id', 'sid']);
      assert.deepStrictEqual(
        byId.map((doc) => doc.sid),
        ['ada', 'bob', 'cy', 'di', 'ed'],
        'by the storage’s counter',
      );
    });

    it('should refuse what has no meaning over JSON records, naming it', async (t) => {
      const db = await people(t);
      const refused = (filter, pattern) =>
        assert.throws(() => db.User.find(filter), { ...INVALID_ARGUMENT, message: pattern });
      refused({ $where: 'this.age > 1' }, /\$where/);
      refused({ $expr: { $gt: ['$a', 1] } }, /\$expr/);
      refused({ $jsonSchema: {} }, /\$jsonSchema/);
      refused({ place: { $near: [0, 0] } }, /\$near is not supported/);
      refused({ place: { $geoWithin: {} } }, /\$geoWithin/);
      refused({ flags: { $bitsAllSet: 1 } }, /\$bitsAllSet/);
      refused({ $not: { age: 1 } }, /unknown top-level operator \$not/);
      refused({ age: { $foo: 1 } }, /unknown operator \$foo/);
      refused({ age: { $gt: 1, x: 1 } }, /operators or a value/);
      refused({ 'tags.$': 'a' }, /positional/);
      refused({ $and: [] }, /non-empty array/);
      refused({ name: { $regex: 'a', $options: 'x' } }, /\$options x/);
      refused({ name: { $options: 'i' } }, /\$options needs \$regex/);
      refused({ $text: { $search: 'a', $caseSensitive: true } }, /\$caseSensitive/);
      refused({ name: { $elemMatch: { $not: { $gt: 1 } } } }, /\$not inside \$elemMatch/);
      assert.throws(() => db.User.find({}, { sort: { score: { $meta: 'textScore' } } }), /\$meta/);
      assert.throws(() => db.User.find({}, { collation: { locale: 'fr' } }), /collation/);
    });
  });

  describe('mql: cursors and projections', () => {
    it('should walk a FindCursor as the driver’s: next, hasNext, tryNext, forEach, map, rewind, close, for await', async (t) => {
      const db = await people(t);
      const cursor = db.User.find({}, { sort: { name: 1 } });
      assert.strictEqual(await cursor.hasNext(), true);
      assert.strictEqual((await cursor.next()).name, 'Ada');
      assert.strictEqual((await cursor.tryNext()).name, 'Bob');
      assert.throws(() => cursor.sort({ age: 1 }), { ...INVALID_ARGUMENT, message: /read already/ });
      assert.throws(() => cursor.map((doc) => doc), INVALID_ARGUMENT);
      assert.deepStrictEqual(names(await cursor.toArray()), ['Cy', 'Di', 'Ed']);
      assert.strictEqual(await cursor.next(), null);
      assert.strictEqual(await cursor.hasNext(), false);
      cursor.rewind();
      const seen = [];
      await cursor.forEach((doc) => {
        seen.push(doc.name);
        return seen.length < 2;
      });
      assert.deepStrictEqual(seen, ['Ada', 'Bob'], 'false back stops it');
      await cursor.close();
      assert.strictEqual(cursor.closed, true);
      assert.strictEqual(await cursor.next(), null);
      const mapped = db.User.find({ age: { $gt: 30 } })
        .sort('age', -1)
        .map((doc) => doc.name)
        .map((name) => name.toUpperCase());
      assert.deepStrictEqual(await mapped.toArray(), ['CY', 'ADA']);
      const iterated = [];
      for await (const doc of db.User.find({}).sort({ age: 1 }).skip(1).limit(2)) iterated.push(doc.name);
      assert.deepStrictEqual(iterated, ['Ed', 'Bob'], 'nothing sorts below a number: Di first, skipped');
      const shaped = db.User.find().sort({ name: -1 }).limit(-2).project({ name: 1, _id: 0 });
      assert.deepStrictEqual(
        await shaped.toArray(),
        [{ name: 'Ed' }, { name: 'Di' }],
        'a negative limit its absolute value',
      );
      assert.deepStrictEqual(await shaped.clone().toArray(), [{ name: 'Ed' }, { name: 'Di' }]);
      assert.strictEqual((await db.User.find({}, { limit: 0 }).toArray()).length, 5, 'a limit of 0 is none');
      assert.throws(() => db.User.find().skip(-1), INVALID_ARGUMENT);
      assert.throws(() => db.User.find().limit(1.5), INVALID_ARGUMENT);
      assert.throws(() => db.User.find({}, { skip: -1 }), INVALID_ARGUMENT);
    });

    it('should page a large result through the cursor’s stream, every document once', async (t) => {
      const db = await open(t);
      const docs = [];
      for (let i = 0; i < 260; i++) docs.push({ sid: `u${String(i).padStart(3, '0')}`, n: i });
      await db.User.insertMany(docs);
      const seen = [];
      for await (const doc of db.User.find({ n: { $gte: 5 } })) seen.push(doc.n);
      assert.strictEqual(seen.length, 255);
      assert.strictEqual(new Set(seen).size, 255);
      const cursor = db.User.find({}, { sort: { n: -1 } });
      await cursor.next();
      assert.strictEqual((await cursor.toArray()).length, 259);
    });

    it('should project as MongoDB does: inclusion in the document’s order, exclusion, nested paths, computed fields, $slice, $elemMatch', async (t) => {
      const db = await people(t);
      const ada = { sid: 'ada' };
      const project = async (projection) => {
        const doc = await db.User.findOne(ada, { projection });
        delete doc._id;
        return doc;
      };
      // `sid` is a field of the document as any other: an inclusion names it to keep it.
      assert.deepStrictEqual(await project({ age: 1, name: 1, sid: 1 }), { sid: 'ada', name: 'Ada', age: 36 });
      assert.deepStrictEqual(await project({ age: 1, name: 1 }), { name: 'Ada', age: 36 });
      assert.deepStrictEqual(await project({ tags: 0, address: 0, sid: 0 }), { name: 'Ada', age: 36 });
      assert.deepStrictEqual(await project({ 'address.city': 1 }), { address: { city: 'London' } });
      assert.deepStrictEqual(await project({ 'address.city': 0, tags: 0, sid: 0 }), {
        name: 'Ada',
        age: 36,
        address: {},
      });
      assert.deepStrictEqual(await project({ name: 1, next: { $add: ['$age', 1] } }), { name: 'Ada', next: 37 });
      assert.deepStrictEqual(await project({ tags: { $slice: 1 }, sid: 0, name: 0, age: 0, address: 0 }), {
        tags: ['math'],
      });
      assert.deepStrictEqual(await project({ tags: { $slice: -1 }, name: 1 }), { name: 'Ada', tags: ['code'] });
      assert.deepStrictEqual(await project({ tags: { $slice: [1, 5] }, sid: 0, name: 0, age: 0, address: 0 }), {
        tags: ['code'],
      });
      assert.deepStrictEqual(await project({ tags: { $elemMatch: { $regex: '^c' } } }), { tags: ['code'] });
      assert.deepStrictEqual(await project({ tags: { $elemMatch: { $eq: 'none' } } }), {});
      assert.throws(() => db.User.find({}, { projection: { name: 1, age: 0 } }), {
        ...INVALID_ARGUMENT,
        message: /not both/,
      });
      assert.throws(() => db.User.find({}, { projection: { 'tags.$': 1 } }), /positional/);
      assert.throws(() => db.User.find({}, { projection: { score: { $meta: 'textScore' } } }), /\$meta/);
      assert.throws(() => db.User.find({}, { projection: { a: 1, 'a.b': 1 } }), /named twice|collides/);
    });

    it('should count with skip and limit, estimate the collection, and keep distinct() the collection’s own', async (t) => {
      const db = await people(t);
      assert.strictEqual(await db.User.countDocuments(), 5);
      assert.strictEqual(await db.User.countDocuments({ age: { $gt: 20 } }, { skip: 1 }), 2);
      assert.strictEqual(await db.User.countDocuments({}, { skip: 1, limit: 2 }), 2);
      assert.strictEqual(await db.User.estimatedDocumentCount(), 5);
      assert.deepStrictEqual(await db.User.distinct('age'), [null, 19, 25, 36, 41]);
    });
  });

  describe('mql: updates', () => {
    it('should update by syncom’s operators over the field’s kind, paths by dots, modifiedCount what it changed', async (t) => {
      const db = await people(t);
      const changed = await db.User.updateOne(
        { sid: 'ada' },
        { $set: { 'address.zip': 'NW1' }, $inc: { visits: 2 }, $push: { tags: 'logic' }, $currentDate: { seen: true } },
      );
      assert.deepStrictEqual(changed, {
        acknowledged: true,
        matchedCount: 1,
        modifiedCount: 1,
        upsertedCount: 0,
        upsertedId: null,
        upsertedSid: null,
      });
      const ada = await db.User.findOne({ sid: 'ada' });
      assert.deepStrictEqual(ada.address, { city: 'London', zip: 'NW1' });
      assert.strictEqual(ada.visits, 2);
      assert.deepStrictEqual(ada.tags, ['math', 'code', 'logic']);
      assert.match(ada.seen, /^\d{4}-\d\d-\d\dT/);
      // The field is a path of the record (`address/zip`), the counter syncom's (`$inc` again adds).
      await db.User.updateOne({ sid: 'ada' }, { $inc: { visits: 1 } });
      assert.strictEqual((await db.User.findOne({ sid: 'ada' })).visits, 3);
      const none = await db.User.updateOne({ sid: 'ada' }, { $set: { name: 'Ada' } });
      assert.strictEqual(none.matchedCount, 1);
      assert.strictEqual(none.modifiedCount, 0, 'nothing changed');
      const many = await db.User.updateMany({ age: { $lt: 30 } }, { $set: { young: true } });
      assert.strictEqual(many.matchedCount, 2);
      assert.strictEqual(many.modifiedCount, 2);
      assert.strictEqual((await db.User.updateMany({ age: 99 }, { $set: { x: 1 } })).matchedCount, 0);
      // `$inc` is a counter's: a number an insert wrote is a register, as syncom's update() says.
      await assert.rejects(db.User.updateOne({ sid: 'ada' }, { $inc: { age: 1 } }), { code: 'ALX_ERR_FIELD_KIND' });
    });

    it('should run an update of a path into a field in memory, as MongoDB walks it, and set the field whole', async (t) => {
      const db = await open(t);
      await db.User.insertOne({
        sid: 'x',
        address: { city: 'London', zip: 'NW1' },
        items: [{ name: 'a' }, { name: 'b' }],
      });
      await db.User.updateOne(
        { sid: 'x' },
        {
          $unset: { 'address.zip': '' },
          $inc: { 'address.visits': 2 },
          $set: { 'items.1.name': 'B', 'items.3.name': 'D' },
        },
      );
      const x = await db.User.findOne({ sid: 'x' });
      assert.deepStrictEqual(x.address, { city: 'London', visits: 2 }, 'the key a register’s object held is gone');
      assert.deepStrictEqual(x.items, [{ name: 'a' }, { name: 'B' }, null, { name: 'D' }], 'an array stays one');
      await db.User.updateOne(
        { sid: 'x' },
        { $rename: { 'address.city': 'town' }, $unset: { 'items.0': '' }, $push: { 'meta.log': { $each: [1, 2] } } },
      );
      const y = await db.User.findOne({ sid: 'x' }, { projection: { _id: 0, sid: 0 } });
      assert.deepStrictEqual(y, {
        address: { visits: 2 },
        items: [null, { name: 'B' }, null, { name: 'D' }],
        town: 'London',
        meta: { log: [1, 2] },
      });
      await assert.rejects(db.User.updateOne({ sid: 'x' }, { $set: { 'town.name': 'x' } }), {
        ...INVALID_ARGUMENT,
        message: /town holds no fields/,
      });
      await assert.rejects(db.User.updateOne({ sid: 'x' }, { $set: { 'items.first': 'x' } }), /names no element/);
      await assert.rejects(db.User.updateOne({ sid: 'x' }, { $inc: { 'address.visits': 'x' } }), /finite number/);
      await assert.rejects(db.User.updateOne({ sid: 'x' }, { $push: { 'address.visits': 1 } }), /holds an array/);
      await assert.rejects(db.User.updateOne({ sid: 'x' }, { $inc: { 'meta.log': 1 } }), /holds a number/);
      await assert.rejects(
        db.User.updateOne({ sid: 'x' }, { $addToSet: { tags: { $each: [1], $slice: 1 } } }),
        /takes \$each/,
      );
      // A field renamed into a path of another: the one it left unset, the other set whole.
      await db.User.updateOne({ sid: 'x' }, { $rename: { town: 'place.name' } });
      const z = await db.User.findOne({ sid: 'x' });
      assert.strictEqual(z.town, undefined);
      assert.deepStrictEqual(z.place, { name: 'London' });
    });

    it('should lay $mul, $min, $max, $rename, $unset, $addToSet, $pull by a condition, $pullAll and $pop', async (t) => {
      const db = await open(t);
      await db.User.insertOne({
        sid: 'x',
        n: 4,
        low: 5,
        high: 5,
        old: 'v',
        gone: 1,
        tags: ['a', 'b', 'c', 'b'],
        nums: [1, 5, 9],
      });
      await db.User.updateOne(
        { sid: 'x' },
        {
          $mul: { n: 2.5, fresh: 3 },
          $min: { low: 2 },
          $max: { high: 3 },
          $rename: { old: 'renamed' },
          $unset: { gone: '' },
          $addToSet: { tags: { $each: ['a', 'd'] } },
          $pull: { nums: { $gte: 5 } },
          $pop: { pairs: 1 },
        },
      );
      const x = await db.User.findOne({ sid: 'x' }, { projection: { _id: 0, sid: 0 } });
      assert.deepStrictEqual(x, {
        n: 10,
        low: 2,
        high: 5,
        tags: ['a', 'b', 'c', 'b', 'd'],
        nums: [1],
        fresh: 0,
        renamed: 'v',
      });
      await db.User.updateOne({ sid: 'x' }, { $pullAll: { tags: ['b', 'z'] }, $pop: { nums: -1 } });
      const after = await db.User.findOne({ sid: 'x' });
      assert.deepStrictEqual(after.tags, ['a', 'c', 'd']);
      assert.deepStrictEqual(after.nums, []);
      await db.User.updateOne({ sid: 'x' }, { $pull: { tags: /^[ac]$/ } });
      assert.deepStrictEqual((await db.User.findOne({ sid: 'x' })).tags, ['d']);
      await db.Post.insertOne({
        sid: 'p',
        results: [
          { item: 'A', score: 5 },
          { item: 'B', score: 8 },
        ],
      });
      await db.Post.updateOne({ sid: 'p' }, { $pull: { results: { score: 8, item: 'B' } } });
      assert.deepStrictEqual((await db.Post.findOne({ sid: 'p' })).results, [{ item: 'A', score: 5 }]);
    });

    it('should lay $push with $each, $position, $slice and $sort, on a register’s array and on a list', async (t) => {
      const db = await open(t);
      await db.User.insertOne({ sid: 'x', scores: [3, 1], docs: [{ s: 2 }] });
      await db.User.updateOne(
        { sid: 'x' },
        { $push: { scores: { $each: [9, 0], $position: 1, $sort: -1, $slice: 3 } } },
      );
      await db.User.updateOne(
        { sid: 'x' },
        { $push: { docs: { $each: [{ s: 3 }, { s: 1 }], $sort: { s: 1 }, $slice: -2 } } },
      );
      const x = await db.User.findOne({ sid: 'x' });
      assert.deepStrictEqual(x.scores, [9, 3, 1]);
      assert.deepStrictEqual(x.docs, [{ s: 2 }, { s: 3 }]);
      // A list (the text plugin's kind): put at its position, then cut by its slice — a list keeps its order.
      await db.push('x', 'queue', ['a', 'b', 'c']);
      await db.User.updateOne({ sid: 'x' }, { $push: { queue: { $each: ['z'], $position: -1, $slice: -3 } } });
      assert.deepStrictEqual((await db.User.findOne({ sid: 'x' })).queue, ['b', 'z', 'c']);
      await assert.rejects(db.User.updateOne({ sid: 'x' }, { $push: { queue: { $each: ['y'], $sort: 1 } } }), {
        ...INVALID_ARGUMENT,
        message: /\$sort takes a register's array/,
      });
      await assert.rejects(db.User.updateOne({ sid: 'x' }, { $push: { scores: { $slice: 1 } } }), /needs \$each/);
      // syncom's own update() takes them as well.
      await db.User.update('x', { $mul: { n: 2 }, $push: { scores: { $each: [5], $sort: 1 } } });
      const again = await db.User.get('x');
      assert.strictEqual(again.n, 0);
      assert.deepStrictEqual(again.scores, [1, 3, 5, 9]);
    });

    it('should refuse a replacement, a pipeline, a positional path, _id or sid, and two operators over one path', async (t) => {
      const db = await people(t);
      const refused = (update, pattern) =>
        assert.rejects(db.User.updateOne({ sid: 'ada' }, update), { ...INVALID_ARGUMENT, message: pattern });
      await refused({ name: 'x' }, /replaceOne\(\) replaces/);
      await refused([{ $set: { a: 1 } }], /pipeline/);
      await refused({}, /not an empty one/);
      await refused({ $set: { 'tags.$': 'x' } }, /positional/);
      await refused({ $set: { 'tags.$[]': 'x' } }, /positional/);
      await refused({ $set: { 'tags.$[i]': 'x' } }, /positional/);
      await refused({ $set: { _id: 1 } }, /_id is the storage's/);
      await refused({ $set: { sid: 'x' } }, /sid names the record/);
      await refused({ $set: { a: 1 }, $inc: { a: 1 } }, /conflict/);
      await refused({ $set: { a: 1, 'a.b': 1 } }, /conflict/);
      await refused({ $bit: { a: { and: 1 } } }, /\$bit/);
      await refused({ $foo: { a: 1 } }, /unknown update operator/);
      await refused({ $inc: { a: 'x' } }, /finite number/);
      await refused({ $currentDate: { a: { $type: 'timestamp' } } }, /timestamp/);
      await assert.rejects(db.User.updateOne({}, { $set: { a: 1 } }, { arrayFilters: [] }), /positional/);
      assert.strictEqual((await db.User.findOne({ sid: 'ada' })).a, undefined, 'nothing written');
    });

    it('should upsert the filter’s equalities with the update laid, $setOnInsert on an insert alone, a counter the next $inc adds to', async (t) => {
      const db = await open(t, { defer: 30 });
      const made = await db.User.updateOne(
        { sid: 'page', kind: 'home', 'meta.lang': 'en', views: { $gt: 0 } },
        { $set: { title: 'Home' }, $setOnInsert: { created: 1 }, $inc: { views: 1 } },
        { upsert: true },
      );
      assert.strictEqual(made.upsertedCount, 1);
      assert.strictEqual(made.upsertedSid, 'page');
      assert.strictEqual(made.upsertedId, db.localIdOf('page'));
      const again = await db.User.updateOne(
        { sid: 'page' },
        { $setOnInsert: { created: 2 }, $inc: { views: 1 } },
        { upsert: true },
      );
      assert.strictEqual(again.upsertedCount, 0);
      assert.strictEqual(again.modifiedCount, 1);
      const page = await db.User.findOne({ sid: 'page' }, { projection: { _id: 0 } });
      assert.deepStrictEqual(page, {
        sid: 'page',
        kind: 'home',
        meta: { lang: 'en' },
        title: 'Home',
        created: 1,
        views: 2,
      });
      // An operator over a field of the filter's equalities runs on the new record as MongoDB runs it.
      await db.User.updateOne({ sid: 'n', n: 5 }, { $inc: { n: 1 }, $push: { list: 'a' } }, { upsert: true });
      assert.strictEqual((await db.User.findOne({ sid: 'n' })).n, 6);
      await assert.rejects(db.User.updateOne({ _id: 9 }, { $set: { a: 1 } }, { upsert: true }), {
        ...INVALID_ARGUMENT,
        message: /names _id/,
      });
      const replaced = await db.User.replaceOne({ sid: 'r' }, { name: 'R' }, { upsert: true });
      assert.strictEqual(replaced.upsertedSid, 'r', 'the filter’s sid names the record a replacement makes');
      assert.deepStrictEqual(await db.User.findOne({ sid: 'r' }, { projection: { _id: 0 } }), { sid: 'r', name: 'R' });
    });

    it('should replace whole, its own _id and sid allowed and another refused, and delete one or many', async (t) => {
      const db = await people(t);
      const ada = await db.User.findOne({ sid: 'ada' });
      const replaced = await db.User.replaceOne({ sid: 'ada' }, { _id: ada._id, sid: 'ada', name: 'Ada L.' });
      assert.strictEqual(replaced.modifiedCount, 1);
      assert.deepStrictEqual(await db.User.findOne({ sid: 'ada' }), { _id: ada._id, sid: 'ada', name: 'Ada L.' });
      await assert.rejects(db.User.replaceOne({ sid: 'ada' }, { sid: 'other' }), {
        ...INVALID_ARGUMENT,
        message: /sid/,
      });
      await assert.rejects(db.User.replaceOne({ sid: 'ada' }, { _id: 12345 }), { ...INVALID_ARGUMENT, message: /_id/ });
      await assert.rejects(db.User.replaceOne({ sid: 'ada' }, { $set: { a: 1 } }), /operator/);
      assert.deepStrictEqual(await db.User.deleteOne({ age: { $gt: 30 } }, {}), {
        acknowledged: true,
        deletedCount: 1,
      });
      assert.deepStrictEqual(await db.User.deleteMany({ age: { $lt: 30 } }), { acknowledged: true, deletedCount: 2 });
      assert.strictEqual((await db.User.deleteMany({ name: 'nobody' })).deletedCount, 0);
      assert.strictEqual(await db.User.countDocuments(), 2);
      // A delete is syncom's: a tombstone that replicates.
      assert.strictEqual(await db.has('bob'), false);
    });

    it('should answer findOneAndUpdate, -Replace and -Delete before or after, projected, with the metadata where asked', async (t) => {
      const db = await people(t);
      const before = await db.User.findOneAndUpdate(
        { sid: 'bob' },
        { $set: { age: 26 } },
        { projection: { sid: 1, age: 1, _id: 0 } },
      );
      assert.deepStrictEqual(before, { sid: 'bob', age: 25 });
      const after = await db.User.findOneAndUpdate(
        { age: { $gte: 26 } },
        { $set: { checked: true } },
        { sort: { age: -1 }, returnDocument: 'after', projection: { name: 1, checked: 1, _id: 0 } },
      );
      assert.deepStrictEqual(after, { name: 'Cy', checked: true }, 'the first in the sort’s order');
      assert.strictEqual(await db.User.findOneAndUpdate({ sid: 'none' }, { $set: { a: 1 } }), null);
      const upserted = await db.User.findOneAndUpdate(
        { sid: 'new' },
        { $set: { name: 'New' } },
        { upsert: true, returnDocument: 'after', includeResultMetadata: true },
      );
      assert.strictEqual(upserted.ok, 1);
      assert.strictEqual(upserted.value.name, 'New');
      assert.deepStrictEqual(upserted.lastErrorObject, { n: 1, updatedExisting: false, upserted: upserted.value._id });
      const replaced = await db.User.findOneAndReplace({ sid: 'new' }, { name: 'Newer' }, { returnDocument: 'after' });
      assert.strictEqual(replaced.name, 'Newer');
      const deleted = await db.User.findOneAndDelete({ name: 'Newer' }, { includeResultMetadata: true });
      assert.strictEqual(deleted.value.sid, 'new');
      assert.deepStrictEqual(deleted.lastErrorObject, { n: 1 });
      assert.strictEqual(await db.User.findOneAndDelete({ name: 'Newer' }), null);
      await assert.rejects(
        db.User.findOneAndUpdate({}, { $set: { a: 1 } }, { returnDocument: 'later' }),
        INVALID_ARGUMENT,
      );
    });

    it('should run a bulkWrite in order, the inserts in a row together, ALX_ERR_BULK_WRITE with the verdicts and the result', async (t) => {
      const db = await people(t);
      const result = await db.User.bulkWrite([
        { insertOne: { document: { sid: 'f', n: 1 } } },
        { insertOne: { document: { sid: 'g', n: 2 } } },
        { updateOne: { filter: { sid: 'f' }, update: { $mul: { n: 10 } } } },
        { updateMany: { filter: { n: { $exists: true } }, update: { $set: { bulk: true } } } },
        { replaceOne: { filter: { sid: 'h' }, replacement: { n: 3 }, upsert: true } },
        { deleteOne: { filter: { sid: 'ada' } } },
        { deleteMany: { filter: { age: { $lt: 30 } } } },
      ]);
      assert.strictEqual(result.insertedCount, 2);
      assert.deepStrictEqual(result.insertedSids, { 0: 'f', 1: 'g' });
      assert.strictEqual(result.matchedCount, 3);
      assert.strictEqual(result.modifiedCount, 3);
      assert.strictEqual(result.upsertedCount, 1);
      assert.deepStrictEqual(result.upsertedSids, { 4: 'h' });
      assert.strictEqual(result.upsertedIds[4], db.localIdOf('h'));
      assert.strictEqual(result.deletedCount, 3);
      assert.strictEqual((await db.User.findOne({ sid: 'f' })).n, 10);
      const failed = await db.User.bulkWrite(
        [
          { insertOne: { document: { sid: 'f' } } },
          { updateOne: { filter: { sid: 'g' }, update: { $inc: { n: 1 } } } },
          { deleteOne: { filter: { sid: 'g' } } },
        ],
        { ordered: false },
      ).catch((error) => error);
      assert.strictEqual(failed.code, 'ALX_ERR_BULK_WRITE');
      assert.deepStrictEqual(
        failed.writeErrors.map((entry) => [entry.index, entry.code]),
        [
          [0, 'ALX_ERR_EXISTS'],
          [1, 'ALX_ERR_FIELD_KIND'],
        ],
      );
      assert.strictEqual(failed.result.deletedCount, 1, 'unordered: the rest ran');
      await assert.rejects(db.User.bulkWrite([{ upsertOne: {} }]), { ...INVALID_ARGUMENT, message: /operation 0/ });
      await assert.rejects(db.User.bulkWrite([{ updateOne: { filter: {}, update: { a: 1 } } }]), INVALID_ARGUMENT);
      await assert.rejects(db.User.bulkWrite([]), INVALID_ARGUMENT);
    });

    it('should page a write of many over more records than a transaction takes, every match written once', async (t) => {
      const db = await open(t);
      const docs = [];
      for (let i = 0; i < 1200; i++) docs.push({ sid: `r${i}`, n: i, even: i % 2 === 0 });
      const inserted = await db.User.insertMany(docs);
      assert.strictEqual(inserted.insertedCount, 1200);
      assert.strictEqual(Object.keys(inserted.insertedIds).length, 1200);
      const updated = await db.User.updateMany({ even: true }, { $set: { tagged: 1 } });
      assert.strictEqual(updated.modifiedCount, 600);
      assert.strictEqual(await db.User.countDocuments({ tagged: 1 }), 600);
      assert.strictEqual((await db.User.deleteMany({ n: { $gte: 100 } })).deletedCount, 1100);
      assert.strictEqual(await db.User.estimatedDocumentCount(), 100);
    });
  });

  describe('mql: aggregate', () => {
    it('should hand a leading $match, $sort, $skip and $limit to the cursor and run the rest in memory', async (t) => {
      const db = await people(t);
      const top = await db.User.aggregate([
        { $match: { age: { $gt: 18 } } },
        { $sort: { age: -1 } },
        { $skip: 1 },
        { $limit: 2 },
        { $project: { _id: 0, name: 1, decade: { $subtract: ['$age', { $mod: ['$age', 10] }] } } },
      ]).toArray();
      assert.deepStrictEqual(top, [
        { name: 'Ada', decade: 30 },
        { name: 'Bob', decade: 20 },
      ]);
      const plain = await db.User.aggregate([{ $match: { sid: 'ada' } }]).toArray();
      assert.deepStrictEqual(plain, [await db.User.findOne({ sid: 'ada' })]);
      assert.deepStrictEqual(
        await db.User.aggregate()
          .toArray()
          .then((docs) => docs.length),
        5,
      );
    });

    it('should group with every accumulator, unwind arrays, count, and sort by a $limit after it', async (t) => {
      const db = await people(t);
      const [all] = await db.User.aggregate([
        {
          $group: {
            _id: null,
            total: { $sum: '$age' },
            ones: { $sum: 1 },
            avg: { $avg: '$age' },
            youngest: { $min: '$age' },
            oldest: { $max: '$age' },
            first: { $first: '$name' },
            last: { $last: '$name' },
            ages: { $push: '$age' },
            cities: { $addToSet: '$address.city' },
            n: { $count: {} },
          },
        },
      ]).toArray();
      assert.deepStrictEqual(all, {
        _id: null,
        total: 121,
        ones: 5,
        avg: 30.25,
        youngest: 19,
        oldest: 41,
        first: 'Ada',
        last: 'Ed',
        ages: [36, 25, 41, null, 19],
        cities: ['London', 'Paris'],
        n: 5,
      });
      const tags = await db.User.aggregate([
        { $unwind: { path: '$tags', includeArrayIndex: 'at' } },
        { $group: { _id: '$tags', people: { $push: '$name' }, at: { $max: '$at' } } },
        { $sort: { _id: 1 } },
        { $limit: 2 },
      ]).toArray();
      assert.deepStrictEqual(tags, [
        { _id: 'art', people: ['Bob'], at: 0 },
        { _id: 'code', people: ['Ada'], at: 1 },
      ]);
      const kept = await db.User.aggregate([
        { $unwind: { path: '$tags', preserveNullAndEmptyArrays: true } },
        { $match: { tags: { $exists: false } } },
        { $sort: { name: 1 } },
        { $project: { name: 1, _id: 0 } },
      ]).toArray();
      assert.deepStrictEqual(kept, [{ name: 'Cy' }, { name: 'Di' }, { name: 'Ed' }]);
      assert.deepStrictEqual(await db.User.aggregate([{ $match: { age: { $gte: 30 } } }, { $count: 'n' }]).toArray(), [
        { n: 2 },
      ]);
      assert.deepStrictEqual(await db.User.aggregate([{ $match: { age: 99 } }, { $count: 'n' }]).toArray(), []);
      const byDecade = await db.User.aggregate([
        { $match: { age: { $ne: null } } },
        { $group: { _id: { $subtract: ['$age', { $mod: ['$age', 10] }] }, n: { $sum: 1 } } },
        { $sort: { n: -1, _id: 1 } },
      ]).toArray();
      assert.deepStrictEqual(byDecade, [
        { _id: 10, n: 1 },
        { _id: 20, n: 1 },
        { _id: 30, n: 1 },
        { _id: 40, n: 1 },
      ]);
    });

    it('should evaluate the expressions it names and refuse the rest, naming them', async (t) => {
      const db = await people(t);
      const [ada] = await db.User.aggregate([
        { $match: { sid: 'ada' } },
        {
          $set: {
            sum: { $add: ['$age', 4, 1] },
            product: { $multiply: ['$age', 2] },
            half: { $divide: ['$age', 2] },
            isOld: { $gte: ['$age', 30] },
            order: { $cmp: ['$name', 'Bob'] },
            same: { $eq: ['$name', 'Ada'] },
            other: { $ne: ['$name', 'Ada'] },
            both: { $and: [true, { $lt: ['$age', 40] }] },
            any: { $or: [false, 0, null] },
            none: { $not: ['$missing'] },
            label: { $cond: { if: { $gt: ['$age', 30] }, then: 'senior', else: 'junior' } },
            label2: { $cond: [false, 'a', 'b'] },
            city: { $ifNull: ['$missing', '$address.city'] },
            greeting: { $concat: ['Hi ', { $toUpper: '$name' }, ' / ', { $toLower: '$name' }] },
            nothing: { $concat: ['a', '$missing'] },
            count: { $size: '$tags' },
            firstTag: { $arrayElemAt: ['$tags', 0] },
            lastTag: { $arrayElemAt: ['$tags', -1] },
            hasMath: { $in: ['math', '$tags'] },
            dollar: { $literal: '$age' },
            gt: { $gt: ['$age', 40] },
            lte: { $lte: ['$age', 36] },
            root: '$$ROOT.name',
            gone: '$$REMOVE',
          },
        },
        { $unset: ['tags', 'address'] },
        { $addFields: { 'nested.copy': '$sum' } },
      ]).toArray();
      assert.deepStrictEqual(ada, {
        _id: ada._id,
        sid: 'ada',
        name: 'Ada',
        age: 36,
        sum: 41,
        product: 72,
        half: 18,
        isOld: true,
        order: -1,
        same: true,
        other: false,
        both: true,
        any: false,
        none: true,
        label: 'senior',
        label2: 'b',
        city: 'London',
        greeting: 'Hi ADA / ada',
        nothing: null,
        count: 2,
        firstTag: 'math',
        lastTag: 'code',
        hasMath: true,
        dollar: '$age',
        gt: false,
        lte: true,
        root: 'Ada',
        nested: { copy: 41 },
      });
      const stage = (pipeline, pattern) =>
        assert.throws(() => db.User.aggregate(pipeline), { ...INVALID_ARGUMENT, message: pattern });
      stage([{ $out: 'x' }], /stage \$out is not supported/);
      stage([{ $merge: { into: 'x' } }], /\$merge/);
      stage([{ $lookup: {} }], /\$lookup/);
      stage([{ $group: { _id: null, x: { $stdDevPop: '$age' } } }], /accumulator \$stdDevPop/);
      stage([{ $group: { x: { $sum: 1 } } }], /\$group takes/);
      stage([{ $limit: 0 }], /positive/);
      stage([{ $match: {}, $sort: {} }], /one stage/);
      stage('nope', /array of stages/);
      stage([{ $unwind: 'tags' }], /\$unwind takes/);
      stage([{ $count: '$n' }], /field name/);
      await assert.rejects(
        db.User.aggregate([{ $project: { x: { $sqrt: '$age' } } }]).toArray(),
        /\$sqrt is not supported/,
      );
      await assert.rejects(db.User.aggregate([{ $project: { x: { $add: ['$name', 1] } } }]).toArray(), /takes numbers/);
      await assert.rejects(db.User.aggregate([{ $project: { x: { $divide: ['$age', 0] } } }]).toArray(), /by zero/);
      await assert.rejects(db.User.aggregate([{ $project: { x: '$$NOW' } }]).toArray(), /\$\$NOW is not supported/);
      await assert.rejects(
        db.User.aggregate([{ $set: {} }, { $match: { $text: { $search: 'a' } } }]).toArray(),
        /\$text/,
      );
    });

    it('should hold at most MAX_STAGE_ROWS rows in a stage, ALX_ERR_STAGE_LIMIT past it', async (t) => {
      const db = await open(t);
      const many = [];
      for (let i = 0; i <= MAX_STAGE_ROWS; i++) many.push(i);
      await db.User.insertOne({ sid: 'big', many });
      const sorted = db.User.aggregate([{ $unwind: '$many' }, { $sort: { many: -1 } }]);
      await assert.rejects(sorted.toArray(), { code: 'ALX_ERR_STAGE_LIMIT', stage: '$sort', max: MAX_STAGE_ROWS });
      const grouped = db.User.aggregate([{ $unwind: '$many' }, { $group: { _id: '$many' } }]);
      await assert.rejects(grouped.toArray(), { code: 'ALX_ERR_STAGE_LIMIT', stage: '$group' });
      const pushed = db.User.aggregate([{ $unwind: '$many' }, { $group: { _id: null, all: { $push: '$many' } } }]);
      await assert.rejects(pushed.toArray(), { code: 'ALX_ERR_STAGE_LIMIT', stage: '$group' });
      // A $sort with a $limit after it holds the limit alone.
      const [first] = await db.User.aggregate([{ $unwind: '$many' }, { $sort: { many: -1 } }, { $limit: 1 }]).toArray();
      assert.strictEqual(first.many, MAX_STAGE_ROWS);
      // What the pipeline hands out is bounded too: an $unwind makes as many rows as the array holds.
      await assert.rejects(db.User.aggregate([{ $unwind: '$many' }]).toArray(), {
        code: 'ALX_ERR_STAGE_LIMIT',
        stage: null,
        limit: 'rowsOut',
        max: MAX_ROWS_OUT,
      });
      // A large limit too — the worst of the rows kept on top of a heap, never the stage's bound of rows held — and
      // the same rows in the same order as a small one keeps: ties in the order they came.
      const keyed = [{ $unwind: '$many' }, { $addFields: { half: { $subtract: ['$many', { $mod: ['$many', 2] }] } } }];
      const top = async (limit) => {
        const rows = await db.User.aggregate([...keyed, { $sort: { half: -1 } }, { $limit: limit }]).toArray();
        return rows.map((row) => row.many);
      };
      const large = await top(3000);
      assert.strictEqual(large.length, 3000);
      assert.deepStrictEqual(large.slice(0, 4), [
        MAX_STAGE_ROWS,
        MAX_STAGE_ROWS - 2,
        MAX_STAGE_ROWS - 1,
        MAX_STAGE_ROWS - 4,
      ]);
      assert.deepStrictEqual(large.slice(0, 1000), await top(1000), 'as the small limit keeps them');
    });

    it('should keep the best rows of a $sort before a $limit in a heap: sorted once, each key read once a row', async (t) => {
      // A limit as large as the stage's bound once sorted every row held again at each better row past it: rows twice
      // the limit that came worst first, 20 000 of them, took 37 s; 100 000 never finished.
      const limit = 2000;
      const count = 2 * limit;
      let reads = 0;
      const rows = async function* () {
        for (let i = 0; i < count; i++) {
          const row = { n: i };
          Object.defineProperty(row, 'rank', {
            enumerable: true,
            get: () => {
              reads++;
              return i;
            },
          });
          yield row;
        }
      };
      const plan = planOf([{ $set: {} }, { $sort: { rank: -1 } }, { $limit: limit }]);
      const limits = { stageRows: limit, text: MAX_TEXT, rowsOut: limit };
      const out = [];
      // Every sort of an array while the stage runs, counted.
      const native = Array.prototype.sort;
      let sorted = 0;
      // oxlint-disable-next-line no-extend-native
      Array.prototype.sort = function counted(order) {
        sorted++;
        return Reflect.apply(native, this, [order]);
      };
      try {
        for await (const row of runStages(rows(), plan.stages, () => () => true, limits)) out.push(row.n);
      } finally {
        // oxlint-disable-next-line no-extend-native
        Array.prototype.sort = native;
      }
      assert.strictEqual(sorted, 1, 'one sort, at the end');
      assert.strictEqual(reads, count, 'a row’s key is read once');
      assert.strictEqual(out.length, limit);
      assert.deepStrictEqual([out[0], out[1], out.at(-1)], [count - 1, count - 2, count - limit]);
      // So through a database whose stage holds the limit: once, not once a better row.
      const bounded = await open(t, { mql: { limits: { stageRows: limit } } });
      const ranked = [];
      for (let i = 0; i < count; i++) ranked.push({ sid: `r${i}`, rank: i });
      await bounded.User.insertMany(ranked);
      sorted = 0;
      // oxlint-disable-next-line no-extend-native
      Array.prototype.sort = function counted(order) {
        sorted++;
        return Reflect.apply(native, this, [order]);
      };
      let best = [];
      try {
        best = await bounded.User.aggregate([{ $set: {} }, { $sort: { rank: -1 } }, { $limit: limit }]).toArray();
      } finally {
        // oxlint-disable-next-line no-extend-native
        Array.prototype.sort = native;
      }
      assert.ok(sorted <= 2, `${sorted} sorts`);
      assert.deepStrictEqual([best.length, best[0].rank, best.at(-1).rank], [limit, count - 1, count - limit]);
      // And past the limit, the best rows: ties in the order they came.
      const db = await open(t);
      await db.User.insertMany([
        { sid: 'a', k: 1 },
        { sid: 'b', k: 2 },
        { sid: 'c', k: 1 },
        { sid: 'd', k: 3 },
        { sid: 'e', k: 2 },
      ]);
      const pipeline = [{ $set: {} }, { $sort: { k: -1 } }, { $limit: 3 }];
      assert.deepStrictEqual(
        (await db.User.aggregate(pipeline).toArray()).map((doc) => doc.sid),
        ['d', 'b', 'e'],
      );
    });
  });

  describe('mql: a shared database', () => {
    it('should read through a follower’s own instance and land its writes through the leader, answered the same', async (t) => {
      const engine = syncom.memoryEngine();
      const locks = createFakeLocks();
      const port = createLeaderPort();
      const tab = async () => {
        const shared = await openShared({
          createDatabase: syncom.createDatabase,
          engine,
          path: 'mql-shared',
          logger: false,
          defer: 0,
          schema: SCHEMA,
          channel: port.dial,
          election: { locks },
          grace: 20,
          failover: 3000,
        });
        if (shared.leader) port.mount(shared.serve());
        t.after(() => shared.close().catch(() => {}));
        return shared;
      };
      const leader = await tab();
      const follower = await tab();
      assert.strictEqual(follower.leader, false);
      const users = follower.collection('User');
      assert.strictEqual(Object.keys(users).includes('find'), false, 'hidden, as a Collection’s');
      const inserted = await users.insertOne({ sid: 'ada', name: 'Ada', age: 36 });
      assert.strictEqual(inserted.insertedSid, 'ada');
      assert.strictEqual(inserted.insertedId, leader.db.localIdOf('ada'), 'the leader’s landing names it');
      await users.insertMany([{ sid: 'bob', name: 'Bob', age: 25 }]);
      await waitUntil(() => follower.hasRecord('ada') && follower.hasRecord('bob'));
      const found = await users.find({ name: /^a/i }).toArray();
      assert.deepStrictEqual(found, [{ _id: inserted.insertedId, sid: 'ada', name: 'Ada', age: 36 }]);
      assert.strictEqual(await users.countDocuments({ age: { $gt: 20 } }), 2);
      // A forwarded filter crosses as JSON: its RegExp as `{ $regex, $options }`.
      const updated = await users.updateOne({ name: /^B/ }, { $set: { checked: true } });
      assert.strictEqual(updated.modifiedCount, 1);
      assert.strictEqual((await leader.db.User.findOne({ sid: 'bob' })).checked, true);
      // A bulk's refusal crosses with its verdicts.
      const failed = await users.insertMany([{ sid: 'ada' }]).catch((error) => error);
      assert.strictEqual(failed.code, 'ALX_ERR_BULK_WRITE');
      assert.strictEqual(failed.writeErrors[0].code, 'ALX_ERR_EXISTS');
      assert.strictEqual(failed.result.insertedCount, 0);
      // The leader's facade answers the same.
      const own = await leader.collection('User').insertOne({ sid: 'cy', name: 'Cy' });
      assert.strictEqual(own.insertedSid, 'cy');
      await waitUntil(() => follower.hasRecord('cy'));
      const grouped = await users.aggregate([{ $group: { _id: null, n: { $sum: 1 } } }]).toArray();
      assert.deepStrictEqual(grouped, [{ _id: null, n: 3 }]);
      const served = leader.serve();
      const refused = await served.collection.handler({}, { id: 'p:1', args: ['User', 'find', [{}]] });
      assert.strictEqual(refused.error.name, 'ArgumentError', 'a reader is no writer the leader runs');
      // A filter's own `__proto__` key (a JSON body's) crosses as one: the leader refuses it as the follower's own
      // instance would, never runs the filter less it.
      const polluted = JSON.parse('{"__proto__": {"x": 1}, "name": "Ada"}');
      await assert.rejects(users.updateMany(polluted, { $set: { seen: true } }), { name: 'ArgumentError' });
      await assert.rejects(leader.db.User.updateMany(polluted, { $set: { seen: true } }), { name: 'ArgumentError' });
      assert.strictEqual((await leader.db.User.findOne({ sid: 'ada' })).seen, undefined, 'nothing written');
    });
  });

  describe('mql: the corners', () => {
    it('should walk a field path through an array’s documents, and project through them', async (t) => {
      const db = await open(t);
      await db.Post.insertOne({ sid: 'p', items: [{ name: 'a', n: 1 }, { name: 'b', n: 2 }, 3], meta: { x: 1 } });
      const [walked] = await db.Post.aggregate([
        {
          $project: {
            _id: 0,
            names: '$items.name',
            nested: { copy: '$meta.x', gone: '$$REMOVE', also: '$missing' },
            'deep.sum': { $add: ['$meta.x', 1] },
            count: { $size: '$items' },
          },
        },
      ]).toArray();
      assert.deepStrictEqual(walked, { names: ['a', 'b'], nested: { copy: 1 }, deep: { sum: 2 }, count: 3 });
      const project = async (projection) => {
        const doc = await db.Post.findOne({ sid: 'p' }, { projection });
        delete doc._id;
        return doc;
      };
      assert.deepStrictEqual(await project({ 'items.name': 1 }), { items: [{ name: 'a' }, { name: 'b' }] });
      assert.deepStrictEqual(await project({ 'items.name': 0, meta: 0, sid: 0 }), { items: [{ n: 1 }, { n: 2 }, 3] });
      assert.deepStrictEqual(await project({ items: { $slice: 1 } }), {
        sid: 'p',
        items: [{ name: 'a', n: 1 }],
        meta: { x: 1 },
      });
      assert.deepStrictEqual(await project({}), {
        sid: 'p',
        items: [{ name: 'a', n: 1 }, { name: 'b', n: 2 }, 3],
        meta: { x: 1 },
      });
      assert.deepStrictEqual(await project({ meta: { $elemMatch: { x: 1 } } }), {}, 'no array, no element');
      assert.deepStrictEqual(await project({ 'meta.y.z': { $literal: 5 } }), { meta: { y: { z: 5 } } });
      assert.deepStrictEqual(await project({ _id: 1 }), {});
      assert.deepStrictEqual(await project({ items: { $slice: [-2, 1] }, sid: 0, meta: 0 }), {
        items: [{ name: 'b', n: 2 }],
      });
      assert.throws(() => db.Post.find({}, { projection: { items: { $slice: [1, 0] } } }), /\$slice takes/);
      assert.throws(() => db.Post.find({}, { projection: 'name' }), /a projection is an object/);
    });

    it('should answer the expressions’ edge cases as MongoDB does, and refuse a value of another type', async (t) => {
      const db = await open(t);
      await db.Post.insertOne({ sid: 'p', n: 5, s: 'Ab', list: [1, 2], o: { a: 1 } });
      const evaluate = async (expression) => {
        const docs = await db.Post.aggregate([{ $project: { _id: 0, v: expression } }]).toArray();
        return docs[0].v;
      };
      assert.strictEqual(await evaluate({ $toLower: '$missing' }), '');
      assert.strictEqual(await evaluate({ $toUpper: '$n' }), '5');
      assert.strictEqual(await evaluate({ $arrayElemAt: ['$list', 5] }), undefined);
      assert.strictEqual(await evaluate({ $arrayElemAt: ['$missing', 0] }), null);
      assert.strictEqual(await evaluate({ $subtract: ['$missing', 1] }), null);
      assert.strictEqual(await evaluate({ $multiply: [2, '$n', 3] }), 30);
      assert.strictEqual(await evaluate({ $gt: ['$o', { a: 1 }] }), false);
      assert.strictEqual(await evaluate({ $lte: ['$s', 'Ab'] }), true);
      assert.strictEqual(await evaluate({ $ifNull: [null, '$missing', 'last'] }), 'last');
      assert.strictEqual(await evaluate({ $in: [3, '$list'] }), false);
      assert.strictEqual(await evaluate({ $not: 0 }), true);
      assert.deepStrictEqual(await evaluate(['$n', 'text', 7]), [5, 'text', 7]);
      const refused = (expression, pattern) =>
        assert.rejects(db.Post.aggregate([{ $project: { v: expression } }]).toArray(), {
          ...INVALID_ARGUMENT,
          message: pattern,
        });
      await refused({ $cond: [true, 1] }, /\$cond takes/);
      await refused({ $subtract: [1, 2, 3] }, /takes 2 arguments/);
      await refused({ $toUpper: '$o' }, /takes a string/);
      await refused({ $size: '$n' }, /\$size takes an array/);
      await refused({ $in: [1, '$n'] }, /second argument/);
      await refused({ $arrayElemAt: ['$n', 0] }, /\$arrayElemAt takes an array/);
      await refused({ $arrayElemAt: ['$list', 0.5] }, /integer index/);
      await refused({ $concat: ['a', 1] }, /\$concat takes strings/);
      await refused({ $mod: [5, 0] }, /by zero/);
      await refused({ a: 1, $b: 2 }, /names one operator, or fields/);
    });

    it('should run the stages in memory past what the cursor takes, and check every stage first', async (t) => {
      const db = await open(t);
      await db.Post.insertMany([
        { sid: 'a', g: 'x', v: 3, tags: 'one' },
        { sid: 'b', g: 'x', v: null, tags: [] },
        { sid: 'c', g: 'y', v: 1 },
      ]);
      const run = (pipeline) => db.Post.aggregate(pipeline).toArray();
      assert.deepStrictEqual(
        await run([
          { $set: { k: 1 } },
          { $sort: { v: -1 } },
          { $skip: 1 },
          { $limit: 1 },
          { $project: { sid: 1, _id: 0 } },
        ]),
        [{ sid: 'c' }],
      );
      assert.deepStrictEqual(
        await run([
          {
            $group: { _id: { group: '$g' }, first: { $first: '$missing' }, last: { $last: '$v' }, low: { $min: '$v' } },
          },
          { $sort: { '_id.group': 1 } },
        ]),
        [
          { _id: { group: 'x' }, first: null, last: null, low: 3 },
          { _id: { group: 'y' }, first: null, last: 1, low: 1 },
        ],
      );
      assert.deepStrictEqual(await run([{ $match: { v: 99 } }, { $group: { _id: null, avg: { $avg: '$v' } } }]), []);
      assert.deepStrictEqual(
        await run([{ $match: { sid: 'b' } }, { $group: { _id: null, avg: { $avg: '$v' }, all: { $push: '$v' } } }]),
        [{ _id: null, avg: null, all: [null] }],
      );
      // A value that is no array unwinds as itself; preserved, a missing one and an empty one say their index null.
      const unwound = await run([
        { $unwind: { path: '$tags', includeArrayIndex: 'at', preserveNullAndEmptyArrays: true } },
        { $project: { sid: 1, tags: 1, at: 1, _id: 0 } },
        { $sort: { sid: 1 } },
      ]);
      assert.deepStrictEqual(unwound, [
        { sid: 'a', tags: 'one', at: null },
        { sid: 'b', at: null },
        { sid: 'c', at: null },
      ]);
      assert.deepStrictEqual(await run([{ $unwind: '$tags' }, { $project: { sid: 1, _id: 0 } }]), [{ sid: 'a' }]);
      assert.deepStrictEqual(await run([{ $match: { v: { $gt: 1 } } }, { $unset: 'tags' }, { $project: { _id: 0 } }]), [
        { sid: 'a', g: 'x', v: 3 },
      ]);
      const refused = (pipeline, pattern) =>
        assert.throws(() => db.Post.aggregate(pipeline), { ...INVALID_ARGUMENT, message: pattern });
      refused([{ $sort: {} }], /\$sort takes/);
      refused([{ $set: { a: 1 } }, { $sort: { a: 2 } }], /direction/);
      refused([{ $unset: [1] }], /\$unset takes/);
      refused([{ $addFields: 1 }], /object of fields/);
      refused([{ $unwind: { path: '$a', includeArrayIndex: '$i' } }], /includeArrayIndex/);
      refused([{ $group: { _id: null, 'a.b': { $sum: 1 } } }], /no field name/);
      refused([{ $group: { _id: null, a: 1 } }], /takes \{ \$accumulator/);
      refused([{ $skip: -1 }], /non-negative/);
      refused([{ $set: { a: 1 } }, { $limit: 1.5 }], /positive/);
      assert.throws(() => db.Post.aggregate([], { session: {} }), /session/);
    });

    it('should translate the filter’s remaining shapes: sorts, $text, Dates, patterns, and refuse a malformed one', async (t) => {
      const db = await open(t, { schema: { entities: { Post: { search: ['body'] } } }, search: createSearch() });
      await db.Post.insertMany([
        { sid: 'a', body: 'the quick brown fox', at: '2026-01-01T00:00:00.000Z', n: 2 },
        { sid: 'b', body: 'lazy dogs sleep', at: '2026-06-01T00:00:00.000Z', n: 1 },
      ]);
      const sids = (docs) => docs.map((doc) => doc.sid);
      assert.deepStrictEqual(
        sids(await db.Post.find({ $text: { $search: 'fox', $language: 'en', $caseSensitive: false } }).toArray()),
        ['a'],
      );
      assert.deepStrictEqual(sids(await db.Post.find({}, { sort: 'n' }).toArray()), ['b', 'a']);
      assert.deepStrictEqual(sids(await db.Post.find({}, { sort: ['n', -1] }).toArray()), ['a', 'b']);
      assert.deepStrictEqual(sids(await db.Post.find({}, { sort: ['n'] }).toArray()), ['b', 'a']);
      assert.deepStrictEqual(sids(await db.Post.find({}, { sort: { n: 'desc' } }).toArray()), ['a', 'b']);
      assert.deepStrictEqual(sids(await db.Post.find({}).sort('n', 'ascending').toArray()), ['b', 'a']);
      assert.deepStrictEqual(sids(await db.Post.find({ at: { $lt: new Date('2026-03-01') } }).toArray()), ['a']);
      assert.deepStrictEqual(
        sids(await db.Post.find({ at: { $in: [new Date('2026-06-01T00:00:00.000Z')] } }).toArray()),
        ['b'],
      );
      assert.deepStrictEqual(sids(await db.Post.find({ body: { $regex: /QUICK/, $options: 'i' } }).toArray()), ['a']);
      assert.deepStrictEqual(sids(await db.Post.find({ body: { $not: { $regex: 'fox' } } }).toArray()), ['b']);
      assert.deepStrictEqual(sids(await db.Post.find({ $and: [{ n: { $gt: 0 } }, { n: { $lt: 2 } }] }).toArray()), [
        'b',
      ]);
      const refused = (filter, pattern) =>
        assert.throws(() => db.Post.find(filter), { ...INVALID_ARGUMENT, message: pattern });
      refused('a', /a filter is an object/);
      refused({ n: { $in: 1 } }, /\$in takes an array/);
      refused({ n: { $all: 1 } }, /\$all takes an array/);
      refused({ n: { $elemMatch: 1 } }, /\$elemMatch takes/);
      refused({ n: { $regex: 5 } }, /\$regex takes/);
      refused({ n: { $options: 1, $regex: 'a' } }, /\$options takes a string/);
      refused({ n: { $type: [] } }, /\$type takes/);
      refused({ n: { $not: 5 } }, /\$not takes/);
      refused({ at: new Date('nope') }, /invalid Date/);
      refused({ $text: 'fox' }, /\$text takes/);
      refused({ '': 1 }, /not empty/);
      refused({ n: { $elemMatch: { $in: [/a/] } } }, /no pattern/);
      refused({ n: { $elemMatch: { $nin: [/a/] } } }, /no pattern/);
      assert.throws(() => db.Post.find({}, { sort: 5 }), /a sort is/);
      assert.throws(() => db.Post.find({}, { sort: [[5, 1]] }), /names fields/);
      assert.throws(() => db.Post.find({}, { sort: { n: 2 } }), /direction is 1 or -1/);
      // Inside $elemMatch over values, a $type is syncom's own and null is a value.
      await db.Post.insertOne({ sid: 'c', list: [null, 'x', 3] });
      assert.deepStrictEqual(sids(await db.Post.find({ list: { $elemMatch: { $type: 'number' } } }).toArray()), ['c']);
      assert.deepStrictEqual(sids(await db.Post.find({ list: { $elemMatch: { $eq: null } } }).toArray()), ['c']);
      assert.deepStrictEqual(sids(await db.Post.find({ list: { $elemMatch: { $in: [null] } } }).toArray()), ['c']);
      assert.deepStrictEqual(sids(await db.Post.find({ list: { $elemMatch: { $type: 'date' } } }).toArray()), []);
    });

    it('should upsert with every operator over the new record’s own fields in memory, and the rest as an update of it', async (t) => {
      const db = await open(t);
      await db.User.updateOne(
        { sid: 'u', n: 5, low: 5, high: 5, list: [3, 1, 2], tags: ['a'], gone: 1, old: 'v', nest: { a: 1 } },
        {
          $inc: { n: 1 },
          $mul: { 'nest.a': 4 },
          $min: { low: 2 },
          $max: { high: 3 },
          $push: { list: { $each: [0], $sort: 1, $slice: 3 } },
          $addToSet: { tags: { $each: ['a', 'b'] } },
          $unset: { gone: '' },
          $rename: { old: 'renamed' },
          $pop: { nothing: 1 },
          $set: { fresh: { $literal: 1 } },
        },
        { upsert: true },
      );
      assert.deepStrictEqual(await db.User.findOne({ sid: 'u' }, { projection: { _id: 0, sid: 0 } }), {
        n: 6,
        low: 2,
        high: 5,
        list: [0, 1, 2],
        tags: ['a', 'b'],
        nest: { a: 4 },
        renamed: 'v',
        fresh: { $literal: 1 },
      });
      await db.User.updateOne(
        { $and: [{ sid: 'ps' }, { k: { $eq: 1 } }], name: /x/, docs: [{ k: 2 }] },
        { $push: { docs: { $each: [{ k: 1 }, { k: 3 }], $position: 0, $sort: { k: -1 }, $slice: 2 } } },
        { upsert: true },
      );
      assert.deepStrictEqual(await db.User.findOne({ sid: 'ps' }, { projection: { _id: 0 } }), {
        sid: 'ps',
        k: 1,
        docs: [{ k: 3 }, { k: 2 }],
      });
      await db.User.deleteOne({ sid: 'ps' });
      await db.User.updateOne(
        { sid: 'v', list: [1, 2, 3, 2], docs: [{ k: 1 }, { k: 2 }] },
        { $pull: { docs: { k: 2 } }, $pullAll: { list: [2] } },
        { upsert: true },
      );
      const v = await db.User.findOne({ sid: 'v' });
      assert.deepStrictEqual(v.list, [1, 3]);
      assert.deepStrictEqual(v.docs, [{ k: 1 }]);
      await db.User.updateOne(
        { sid: 'w', list: [1, 2] },
        { $pull: { list: 2 }, $pop: { list: -1 } },
        { upsert: true },
      ).catch((error) => {
        assert.match(error.message, /conflict/);
      });
      await db.User.updateOne({ sid: 'w', list: [1, 2] }, { $pop: { list: -1 } }, { upsert: true });
      assert.deepStrictEqual((await db.User.findOne({ sid: 'w' })).list, [2]);
      // updateMany upserts one, findOneAndReplace upserts and answers nothing before.
      assert.strictEqual(
        (await db.User.updateMany({ sid: 'm' }, { $set: { a: 1 } }, { upsert: true })).upsertedSid,
        'm',
      );
      assert.strictEqual(await db.User.findOneAndReplace({ sid: 'fr' }, { a: 1 }, { upsert: true }), null);
      assert.strictEqual((await db.User.findOne({ sid: 'fr' })).a, 1);
      assert.deepStrictEqual(await db.User.findOneAndDelete({ sid: 'none' }, { includeResultMetadata: true }), {
        value: null,
        ok: 1,
        lastErrorObject: { n: 0 },
      });
      assert.strictEqual((await db.User.deleteOne({ sid: 'm' }, { comment: 'ignored' })).deletedCount, 1);
      await assert.rejects(db.User.deleteOne({}, 'options'), /object of options/);
      await assert.rejects(db.User.countDocuments({}, { skip: -1 }), /skip takes/);
      assert.strictEqual(await db.User.countDocuments({}, null), 4);
    });

    it('should throw a failure of the batch as it is, never as a verdict', async (t) => {
      const failing = new Error('the disk is full');
      const db = await open(t, {
        hooks: {
          beforeWrite: (ctx) => {
            if (ctx.data?.boom === true) throw failing;
          },
        },
      });
      await db.User.insertOne({ sid: 'ok' });
      const caught = await db.User.insertMany([{ sid: 'a' }, { sid: 'b', boom: true }]).catch((error) => error);
      assert.strictEqual(caught.code, 'ALX_ERR_BULK_WRITE', 'a hook’s refusal is the row’s own verdict');
      assert.strictEqual(caught.writeErrors[0].code, 'ALX_ERR_HOOK_FAILED');
      const broken = Object.freeze({
        name: 'broken',
        setup: () => ({}),
      });
      const other = await open(t, { plugins: [broken] });
      await other.User.insertOne({ sid: 'x' });
      // A write the engine fails is the batch's: thrown as it is, once the bulk stopped.
      other.User.select = () => {
        throw new RangeError('the cursor broke');
      };
      await assert.rejects(other.User.bulkWrite([{ deleteOne: { filter: { sid: 'x' } } }]), RangeError);
    });
  });

  describe('mql: what a caller may hand in, narrowed by the database', () => {
    it('should run a pattern and hold the zone’s own bounds where nothing is set', async (t) => {
      const db = await people(t);
      assert.deepStrictEqual(names(await db.User.find({ name: /^A/ }).toArray()), ['Ada']);
      assert.strictEqual(await db.User.countDocuments({ name: { $regex: '^B', $options: 'i' } }), 1);
      const docs = [];
      for (let i = 0; i < 20; i++) docs.push({ n: i });
      assert.strictEqual((await db.User.insertMany(docs)).insertedCount, 20, 'no batch bound of its own');
    });

    it('should refuse a pattern anywhere in what a method is handed with regex: false, and one past the limit', async (t) => {
      const db = await people(t, { mql: { regex: false } });
      const { User } = db;
      const refused = {
        name: 'ArgumentError',
        message: /\$regex is not allowed here: createDatabase\({ mql: { regex: true } }\)/,
      };
      // The methods that answer a cursor throw; the others reject.
      assert.throws(() => User.find({ name: /^A/ }), refused);
      assert.throws(() => User.find({ name: { $regex: '^A' } }), refused);
      assert.throws(
        () => User.find({ $or: [{ age: 1 }, { tags: { $in: ['x', /^m/] } }] }),
        refused,
        'nested, in a list',
      );
      assert.throws(
        () => User.find({}, { projection: { tags: { $elemMatch: { $regex: 'm' } } } }),
        refused,
        'a projection',
      );
      assert.throws(
        () => User.aggregate([{ $match: { name: { $regex: '^A', $options: 'i' } } }]),
        refused,
        'a pipeline',
      );
      await assert.rejects(User.findOne({ name: /^A/ }), refused);
      await assert.rejects(User.countDocuments({ name: /^A/ }), refused);
      await assert.rejects(User.updateMany({ name: /^A/ }, { $set: { seen: true } }), refused);
      await assert.rejects(User.updateOne({}, { $pull: { tags: { $regex: 'm' } } }), refused, 'an update’s condition');
      await assert.rejects(User.deleteMany({ name: /^A/ }), refused);
      await assert.rejects(User.findOneAndUpdate({ name: /^A/ }, { $set: { seen: true } }), refused);
      await assert.rejects(User.findOneAndDelete({ name: /^A/ }), refused);
      await assert.rejects(User.replaceOne({ name: /^A/ }, { name: 'x' }), refused);
      await assert.rejects(User.bulkWrite([{ deleteOne: { filter: { name: /^A/ } } }]), refused, 'a bulk’s operation');
      // Nothing was changed by a refusal, and what holds no pattern runs as ever.
      assert.strictEqual(await User.countDocuments({}), 5);
      assert.deepStrictEqual(names(await User.find({ name: 'Ada' }).toArray()), ['Ada']);
      assert.strictEqual((await User.updateMany({ age: { $gt: 30 } }, { $set: { senior: true } })).modifiedCount, 2);
      // A pattern is let through and held to a length where the database says so.
      const short = await people(t, { mql: { limits: { pattern: 4 } } });
      assert.deepStrictEqual(names(await short.User.find({ name: /^A/ }).toArray()), ['Ada']);
      const long = { name: 'ArgumentError', message: /\$regex is longer than 4 characters \(mql\.limits\.pattern\)/ };
      assert.throws(() => short.User.find({ name: /^Adaaa/ }), long);
      await assert.rejects(short.User.countDocuments({ name: { $regex: '^Adaaa' } }), long);
    });

    it('should hold a stage and a batch to the limits the database sets, and refuse a setting that widens', async (t) => {
      // Five at most in one call: what the five people come in with.
      const db = await people(t, { mql: { limits: { stageRows: 3, batch: 5 } } });
      const { User } = db;
      await assert.rejects(User.aggregate([{ $group: { _id: '$name' } }]).toArray(), (error) => {
        assert.deepStrictEqual([error.code, error.stage, error.max], ['ALX_ERR_STAGE_LIMIT', '$group', 3]);
        return true;
      });
      const older = [{ $match: { age: { $gt: 30 } } }, { $group: { _id: '$name' } }];
      assert.strictEqual((await User.aggregate(older).toArray()).length, 2, 'a stage within the limit runs');
      const six = [];
      for (let i = 0; i < 6; i++) six.push({ n: i });
      const batch = { name: 'ArgumentError', message: /takes 5 at most in one call \(mql\.limits\.batch\): 6 given/ };
      await assert.rejects(User.insertMany(six), batch);
      const operations = [];
      for (let i = 0; i < 6; i++) operations.push({ insertOne: { document: { n: i } } });
      await assert.rejects(User.bulkWrite(operations), batch);
      assert.strictEqual((await User.insertMany(six.slice(0, 2))).insertedCount, 2);
      assert.strictEqual(await User.countDocuments({}), 7, 'nothing of a batch refused landed');
      // A setting narrows: an unknown one, one of another type, a limit past the zone's own bound are refused at the open.
      const bad = [
        [{ regex: 'no' }, /regex is a boolean/],
        [{ limits: { stageRows: 100_001 } }, /stageRows is a positive integer, 100000 at most/],
        [{ limits: { pattern: 1001 } }, /pattern is a positive integer, 1000 at most/],
        [{ limits: { batch: 0 } }, /batch is a positive integer$/],
        [{ limits: { batch: 1.5 } }, /batch is a positive integer$/],
        [{ limits: { rows: 5 } }, /unknown limit 'rows'/],
        [{ regexp: false }, /unknown option 'regexp'/],
        [[], /mql is an object/],
        [{ limits: 5 }, /limits is an object/],
      ];
      for (const [given, message] of bad) {
        await assert.rejects(open(t, { mql: given }), { name: 'ArgumentError', message }, JSON.stringify(given));
      }
    });

    it('should walk every level a translation takes for a pattern, a cursor builder’s spec too, and say which setting refused', async (t) => {
      const db = await people(t, { mql: { regex: false } });
      const { User } = db;
      const nestedAnd = (depth, leaf) => {
        let filter = leaf;
        for (let i = 0; i < depth; i++) filter = { $and: [filter] };
        return filter;
      };
      const byRegex = { ...INVALID_ARGUMENT, details: { setting: 'regex' } };
      // A filter of 32 `$and`s is one the translation takes: walked to 64 levels alone, its pattern ran.
      assert.throws(() => User.find(nestedAnd(32, { name: /^A/ })), byRegex);
      await assert.rejects(User.countDocuments(nestedAnd(32, { name: { $regex: '^A' } })), byRegex);
      await assert.rejects(User.deleteMany(nestedAnd(32, { name: /^A/ })), byRegex);
      assert.strictEqual(await User.countDocuments({}), 5, 'nothing deleted');
      // What holds no pattern runs as ever, however deep the translation takes it.
      assert.deepStrictEqual(names(await User.find(nestedAnd(32, { name: 'Ada' })).toArray()), ['Ada']);
      // Deeper than every level is walked, a call is refused rather than left unwalked.
      const deep = { tags: { $elemMatch: { $eq: nestedAnd(80, 1) } } };
      assert.throws(() => User.find(deep), { ...byRegex, message: /levels walked for a pattern/ });
      // A builder's spec comes after the door: held there.
      assert.throws(() => User.find({}).project({ tags: { $elemMatch: { $regex: 'm' } } }), byRegex);
      assert.throws(() => User.find({}).project({ tags: { $elemMatch: { $in: [/m/] } } }), byRegex);
      assert.deepStrictEqual(names(await User.find({ sid: 'ada' }).project({ name: 1 }).sort({ name: 1 }).toArray()), [
        'Ada',
      ]);
      // Each refusal by a setting names it; an argument refused on its own names none.
      const narrow = await people(t, { mql: { limits: { pattern: 2, batch: 5, stages: 1 } } });
      assert.throws(() => narrow.User.find({ name: /^Ada/ }), { ...INVALID_ARGUMENT, details: { setting: 'pattern' } });
      const six = [{}, {}, {}, {}, {}, {}];
      await assert.rejects(narrow.User.insertMany(six), { ...INVALID_ARGUMENT, details: { setting: 'batch' } });
      assert.throws(() => narrow.User.aggregate([{ $match: {} }, { $set: { a: 1 } }]), {
        ...INVALID_ARGUMENT,
        details: { setting: 'stages' },
      });
      assert.throws(() => narrow.User.find({ $where: 'x' }), { ...INVALID_ARGUMENT, details: null });
    });

    it('should hold the cursor’s own $sort to the rows a stage holds where the database lowers them', async (t) => {
      const db = await people(t, { mql: { limits: { stageRows: 3 } } });
      const { User } = db;
      const sortLimit = { code: 'ALX_ERR_STAGE_LIMIT', stage: '$sort', limit: 'stageRows', max: 3 };
      await assert.rejects(User.aggregate([{ $sort: { name: 1 } }]).toArray(), sortLimit, 'all at once');
      const iterated = async () => {
        const out = [];
        for await (const doc of User.aggregate([{ $sort: { name: 1 } }, { $set: { seen: true } }])) out.push(doc);
        return out;
      };
      await assert.rejects(iterated(), sortLimit, 'row by row');
      await assert.rejects(User.aggregate([{ $sort: { name: 1 } }, { $limit: 4 }]).toArray(), sortLimit);
      const three = await User.aggregate([{ $sort: { name: 1 } }, { $limit: 3 }]).toArray();
      assert.deepStrictEqual(names(three), ['Ada', 'Bob', 'Cy']);
      // Where nothing is lowered the cursor sorts every match, as ever.
      const unbound = await people(t);
      assert.strictEqual((await unbound.User.aggregate([{ $sort: { name: 1 } }]).toArray()).length, 5);
    });
  });

  describe('mql: what an update changed', () => {
    it('should count as modified the records whose reading an update moved, whatever the operator laid', async (t) => {
      const db = await people(t);
      const { User } = db;
      // `[matched, modified]` of an `updateMany`: a field laid as it was, a counter moved by nothing, a field unset
      // that was not there, an element a set holds, a pull of nothing — none of them moved a reading.
      const counts = async (filter, update) => {
        const done = await User.updateMany(filter, update);
        return [done.matchedCount, done.modifiedCount];
      };
      const steps = [
        [{}, { $set: { name: 'Ada' } }, [5, 4]],
        [{}, { $set: { name: 'Ada' } }, [5, 0]],
        [{}, { $inc: { visits: 0 } }, [5, 5]],
        [{}, { $inc: { visits: 0 } }, [5, 0]],
        [{}, { $inc: { visits: 2 } }, [5, 5]],
        [{}, { $unset: { never: '' } }, [5, 0]],
        [{}, { $unset: { visits: '' } }, [5, 5]],
        [{}, { $set: { 'address.city': 'London' } }, [5, 4]],
        [{}, { $set: { 'address.city': 'London' } }, [5, 0]],
        [{}, { $addToSet: { tags: 'math' } }, [5, 4]],
        [{}, { $addToSet: { tags: 'math' } }, [5, 0]],
        [{ sid: 'bob' }, { $push: { tags: 'x' } }, [1, 1]],
        [{}, { $pull: { tags: 'never' } }, [5, 0]],
        [{}, { $min: { age: 30 } }, [5, 3]],
        [{}, { $min: { age: 30 } }, [5, 0]],
        [{}, { $rename: { name: 'title' } }, [5, 5]],
        [{}, { $rename: { name: 'title' } }, [5, 0]],
        [{}, { $mul: { age: 1 } }, [5, 0]],
        [{}, { $set: { address: { city: 'London' } } }, [5, 0]],
        [{}, { $set: { name: 'x' }, $inc: { n: 0 } }, [5, 5]],
        [{}, { $set: { name: 'x' }, $inc: { n: 0 } }, [5, 0]],
      ];
      for (let i = 0; i < steps.length; i++) {
        const got = await counts(steps[i][0], steps[i][1]);
        assert.deepStrictEqual(got, steps[i][2], `step ${i}: ${JSON.stringify(steps[i][1])}`);
      }
      // The record changed last is answered as it reads after, where the update moved nothing too.
      const same = await User.findOneAndUpdate({ sid: 'ada' }, { $set: { title: 'Ada' } }, { returnDocument: 'after' });
      assert.deepStrictEqual([same.sid, same.title, same.age, same.address], ['ada', 'Ada', 30, { city: 'London' }]);
      const moved = await User.findOneAndUpdate({ sid: 'ada' }, { $inc: { n: 3 } }, { returnDocument: 'after' });
      assert.strictEqual(moved.n, 3);
      assert.strictEqual((await User.findOneAndUpdate({ sid: 'ada' }, { $inc: { n: 1 } })).n, 3, 'before, by default');
    });
  });

  describe('mql: a page of records in one read', () => {
    it('should read the records its documents name in one read of the engine a page, and none a document', async (t) => {
      // The engine's point reads of a record, and its reads of a page of them, counted.
      const inner = syncom.memoryEngine();
      const asked = { one: 0, page: 0 };
      const engine = {
        ...inner,
        open: async (path, options) => {
          const db = await inner.open(path, options);
          const get = (sid) => {
            asked.one++;
            return db.records.get(sid);
          };
          const getMany = (sids) => {
            asked.page++;
            return db.records.getMany(sids);
          };
          return { ...db, records: { ...db.records, get, getMany } };
        },
      };
      const db = await open(t, { engine });
      const docs = [];
      for (let i = 0; i < 60; i++) docs.push({ sid: `u${i}`, n: i });
      const { insertedCount } = await db.User.insertMany(docs);
      assert.deepStrictEqual([insertedCount, asked.one, asked.page], [60, 0, 1]);
      // A document that names a record that is there is still refused, the others of an unordered insert landed.
      await assert.rejects(db.User.insertMany([{ sid: 'u1' }, { sid: 'fresh' }], { ordered: false }), {
        code: 'ALX_ERR_BULK_WRITE',
      });
      assert.strictEqual(await db.User.countDocuments({ sid: 'fresh' }), 1);
      assert.strictEqual(asked.one, 0, 'no point read for a document that names its sid');
      // The documents that name none: their sids minted ahead and read in the page's one read, not a read each.
      const unnamed = [];
      for (let i = 0; i < 500; i++) unnamed.push({ n: i });
      asked.page = 0;
      const many = await db.User.insertMany(unnamed);
      assert.strictEqual(many.insertedCount, 500);
      assert.deepStrictEqual([asked.one, asked.page], [0, 1], 'one read of the minted sids');
      assert.strictEqual(new Set(Object.values(many.insertedSids)).size, 500, 'each its own sid');
      assert.strictEqual(await db.User.countDocuments({ n: { $gte: 0 } }), 560);
      // Some named and some not: one read a page all the same, the named ones' and the minted ones' together.
      asked.page = 0;
      await db.User.insertMany([{ sid: 'named', n: -1 }, { n: -2 }, { n: -3 }]);
      assert.deepStrictEqual([asked.one, asked.page <= 2], [0, true]);
    });
  });

  describe('mql: one bound, one list', () => {
    it('should take its bounds from the modules that own them, and walk every method that takes a filter', () => {
      const { MAX_PATTERN, WALKED } = require('../../src/mql/settings.js');
      const { MAX_REGEX } = require('../../src/query/cursor.js');
      const { MAX_JSON_DEPTH } = require('../../src/shape.js');
      const { MAX_VALUE_DEPTH } = require('../../src/mql/base.js');
      assert.strictEqual(MAX_PATTERN, MAX_REGEX, 'a pattern is no longer than the cursor takes');
      assert.strictEqual(MAX_VALUE_DEPTH, MAX_JSON_DEPTH, 'a value nests as deep as a local write');
      // Every method of the plugin that takes a filter, an update, a projection or a pipeline is walked at its door;
      // the inserts take documents alone, the estimate nothing.
      const db = { select: () => null };
      const methods = Object.keys(mql.setup({ storage: db, options: {} }).collection.methods);
      const unwalked = methods.filter((name) => !Object.hasOwn(WALKED, name));
      assert.deepStrictEqual(unwalked.sort(), ['estimatedDocumentCount', 'insertMany', 'insertOne']);
      for (const name of Object.keys(WALKED)) assert.ok(methods.includes(name), `${name} is a method`);
    });
  });

  describe('mql: one implementation', () => {
    it('should give an update operator one verdict, over a field and over a path into one', async (t) => {
      const db = await open(t);
      const { User } = db;
      // The same value under a field (`n`, `list`) and under a path into one (`o.n`, `o.list`), and the same operator
      // over each: refused alike, or laid alike.
      const fresh = async () => {
        await User.deleteMany({});
        const held = { n: 5, word: 'm', list: [3, 1, 2], rows: [{ k: 2 }, { k: 1 }] };
        await User.insertOne({ sid: 'u', ...held, o: { ...held } });
      };
      const verdicts = async (operator, field, value) => {
        const out = [];
        for (const path of [field, `o.${field}`]) {
          await fresh();
          try {
            await User.updateOne({ sid: 'u' }, { [operator]: { [path]: value } });
            const doc = await User.findOne({ sid: 'u' });
            out.push(JSON.stringify(path === field ? doc[field] : doc.o[field]));
          } catch (error) {
            out.push(error.code);
          }
        }
        return out;
      };
      const refusedAlike = [
        ['$min', 'word', 3],
        ['$max', 'n', 'x'],
        ['$min', 'n', { a: 1 }],
        ['$push', 'list', { $each: [4], $sort: 'asc' }],
        ['$push', 'list', { $each: [4], $slice: 1.5 }],
        ['$push', 'list', { $each: [4], $position: 'x' }],
        ['$push', 'list', { $each: [4], $sort: { k: 'up' } }],
        ['$push', 'list', { $sort: 1 }],
      ];
      for (const [operator, field, value] of refusedAlike) {
        const what = `${operator} ${field} ${JSON.stringify(value)}`;
        assert.deepStrictEqual(
          await verdicts(operator, field, value),
          [INVALID_ARGUMENT.code, INVALID_ARGUMENT.code],
          what,
        );
      }
      const laidAlike = [
        ['$min', 'n', 3, '3'],
        ['$min', 'n', 9, '5'],
        ['$max', 'word', 'z', '"z"'],
        ['$max', 'missing', 1, '1'],
        ['$push', 'list', 4, '[3,1,2,4]'],
        ['$push', 'list', { $each: [0, 9], $position: 1 }, '[3,0,9,1,2]'],
        ['$push', 'list', { $each: [0], $sort: 1 }, '[0,1,2,3]'],
        ['$push', 'list', { $each: [0], $sort: -1, $slice: 2 }, '[3,2]'],
        ['$push', 'list', { $each: [9], $slice: -2 }, '[2,9]'],
        ['$push', 'rows', { $each: [{ k: 0 }], $sort: { k: 1 } }, '[{"k":0},{"k":1},{"k":2}]'],
      ];
      for (const [operator, field, value, expected] of laidAlike) {
        const what = `${operator} ${field} ${JSON.stringify(value)}`;
        assert.deepStrictEqual(await verdicts(operator, field, value), [expected, expected], what);
      }
    });

    it('should read a Date in an expression as the text it is stored as, never as an object of no fields', async (t) => {
      const db = await open(t);
      const { User } = db;
      const since = new Date('2026-06-01T00:00:00.000Z');
      await User.insertMany([
        { sid: 'early', at: new Date('2026-01-15T00:00:00.000Z') },
        { sid: 'late', at: new Date('2026-09-15T00:00:00.000Z') },
      ]);
      const projection = { sid: 1, late: { $gte: ['$at', since] }, since: { $literal: 1 }, mark: since };
      const rows = await User.find({}, { projection, sort: { sid: 1 } }).toArray();
      assert.deepStrictEqual(
        rows.map((row) => [row.sid, row.late, row.mark]),
        [
          ['early', false, since.toISOString()],
          ['late', true, since.toISOString()],
        ],
      );
      const pipeline = [
        { $project: { sid: 1, when: { $cond: [{ $lt: ['$at', since] }, 'before', since] } } },
        { $sort: { sid: 1 } },
      ];
      assert.deepStrictEqual(
        (await User.aggregate(pipeline).toArray()).map((row) => row.when),
        ['before', since.toISOString()],
      );
    });
  });

  // A filter, an update, a projection and a pipeline come from a request's caller as often as from code: a name is
  // held to one rule before it is a property's, and nothing of it sizes what the process holds.
  describe('mql: what comes from outside', () => {
    // A body as a request brings it: JSON.parse makes `__proto__` an own key.
    const body = (text) => JSON.parse(text);
    const KEYS = ['polluted', 'pp2', 'pp3', 'pp4', 'pp5', 'pp6'];

    it('should refuse __proto__ as a field name wherever a name is taken, and leave Object.prototype as it was', async (t) => {
      const db = await people(t);
      const { User } = db;
      const calls = {
        'a find projection': () =>
          User.find({}, { projection: body('{"__proto__.polluted": {"$literal": "yes"}}') }).toArray(),
        'a findOne projection': () =>
          User.findOne({ sid: 'ada' }, { projection: body('{"name":1,"__proto__.polluted":"$name"}') }),
        'a $project stage': () => User.aggregate([{ $project: body('{"__proto__.pp2": {"$literal": 1}}') }]).toArray(),
        'an $addFields stage': () =>
          User.aggregate([{ $addFields: body('{"__proto__.pp3": {"$literal": 1}}') }]).toArray(),
        'a $set stage': () => User.aggregate([{ $set: body('{"a.__proto__.pp3": 1}') }]).toArray(),
        'an $unset stage': () => User.aggregate([{ $unset: '__proto__.pp3' }]).toArray(),
        'a $group field': () => User.aggregate([{ $group: body('{"_id": null, "__proto__": {"$sum": 1}}') }]).toArray(),
        'a $count name': () => User.aggregate([{ $count: '__proto__' }]).toArray(),
        'an $unwind path': () => User.aggregate([{ $unwind: '$__proto__.pp6' }]).toArray(),
        'an $unwind index': () =>
          User.aggregate([{ $unwind: { path: '$tags', includeArrayIndex: '__proto__.pp6' } }]).toArray(),
        'an expression object': () =>
          User.aggregate([{ $project: { made: body('{"__proto__": {"pp2": 1}}') } }]).toArray(),
        'an upsert filter': () =>
          User.updateOne(body('{"__proto__.pp4": "yes", "sid": "zed"}'), { $set: { name: 'Z' } }, { upsert: true }),
        'an upsert filter $eq': () =>
          User.updateOne(body('{"__proto__.pp4": {"$eq": "yes"}}'), { $set: { name: 'Z' } }, { upsert: true }),
        'an upsert filter under $and': () =>
          User.findOneAndUpdate(body('{"$and":[{"__proto__.pp4": 7}]}'), { $set: { name: 'Z' } }, { upsert: true }),
        'a bulkWrite upsert': () =>
          User.bulkWrite([
            { updateOne: { filter: body('{"__proto__.pp4": 1}'), update: { $set: { n: 1 } }, upsert: true } },
          ]),
        'a $set path': () => User.updateOne({ sid: 'ada' }, { $set: body('{"address.__proto__.pp5": 1}') }),
        'a $rename target': () => User.updateOne({ sid: 'ada' }, { $rename: { name: '__proto__.pp6' } }),
        'a sort key': () => User.find({}, { sort: body('{"__proto__.pp6": 1}') }).toArray(),
        'a filter path': () => User.find(body('{"__proto__.pp6": 1}')).toArray(),
        'a document key': () => User.insertOne(body('{"sid":"h1","__proto__":{"pp6":1}}')),
        'a value key': () => User.updateOne({ sid: 'ada' }, { $set: { address: body('{"__proto__":{"pp6":1}}') } }),
        'a findOneAndUpdate projection': () =>
          User.findOneAndUpdate(
            { sid: 'ada' },
            { $set: { name: 'Ada2' } },
            { projection: body('{"__proto__.polluted": true}') },
          ),
      };
      for (const name of Object.keys(calls)) {
        await assert.rejects(async () => calls[name](), INVALID_ARGUMENT, name);
        for (const key of KEYS) assert.strictEqual({}[key], undefined, `${name} wrote Object.prototype.${key}`);
      }
      // A control character is no name either; `constructor` and `prototype` are plain names of own keys.
      await assert.rejects(async () => User.find({}, { projection: { 'a\u0000b': 1 } }).toArray(), INVALID_ARGUMENT);
      await User.updateOne({ sid: 'ada' }, { $set: { 'constructor.prototype.pp6': 1 } });
      assert.strictEqual({}.pp6, undefined);
      assert.deepStrictEqual((await User.findOne({ sid: 'ada' })).constructor, { prototype: { pp6: 1 } });
      // The record the refused calls named is as it was but for that.
      assert.strictEqual((await User.findOne({ sid: 'ada' })).name, 'Ada');
      assert.strictEqual(await User.findOne({ sid: 'zed' }), null);
    });

    it('should bound what a pipeline makes: the letters of a value, its stages and the rows it hands out', async (t) => {
      const db = await people(t);
      const { User } = db;
      const ada = { $match: { sid: 'ada' } };
      const repeat = (stage, times) => {
        const out = [ada];
        for (let i = 0; i < times; i++) out.push(stage);
        return out;
      };
      const textLimit = (stage, max = MAX_TEXT) => ({ code: 'ALX_ERR_STAGE_LIMIT', stage, limit: 'text', max });
      // A text doubled a stage: 23 stages of `$concat` made 80 million letters of ten, and a process ended on them.
      const doubled = repeat({ $set: { name: { $concat: ['$name', '$name'] } } }, 30);
      await assert.rejects(User.aggregate(doubled).toArray(), textLimit('$set'));
      // An array doubled a stage held one copy and named it twice: 2^30 elements, never made, are refused all the same.
      const lists = repeat({ $set: { tags: ['$tags', '$tags'] } }, 40);
      await assert.rejects(User.aggregate(lists).toArray(), textLimit('$set'));
      // So is the row named twice in itself, a stage after a stage.
      const rooted = repeat({ $set: { left: '$$ROOT', right: '$$ROOT' } }, 60);
      await assert.rejects(User.aggregate(rooted).toArray(), textLimit('$set'));
      // Under the bound a stage makes what it makes.
      const [twice] = await User.aggregate(repeat({ $set: { name: { $concat: ['$name', '$name'] } } }, 3)).toArray();
      assert.strictEqual(twice.name, 'Ada'.repeat(8));
      // A database lowers the letters: a projection of find() as a stage's, a group's array as it grows.
      const small = await people(t, { mql: { limits: { text: 5 } } });
      const fiveLetters = textLimit('$project', 5);
      await assert.rejects(
        small.User.find({}, { projection: { x: { $concat: ['$name', '$name', '$name'] } } }).toArray(),
        fiveLetters,
      );
      await assert.rejects(
        small.User.aggregate([{ $project: { x: { $toUpper: { $concat: ['$name', '$name'] } } } }]).toArray(),
        fiveLetters,
      );
      await assert.rejects(
        small.User.aggregate([{ $group: { _id: null, all: { $push: '$name' } } }]).toArray(),
        textLimit('$group', 5),
      );
      assert.deepStrictEqual(
        (
          await small.User.find({ sid: 'bob' }, { projection: { _id: 0, x: { $concat: ['$name', 'b'] } } }).toArray()
        )[0],
        { x: 'Bobb' },
      );
      // A pipeline has MAX_STAGES stages at most, or the database's fewer.
      const many = [];
      for (let i = 0; i <= MAX_STAGES; i++) many.push({ $set: { n: i } });
      assert.throws(() => User.aggregate(many), {
        ...INVALID_ARGUMENT,
        message: /takes 100 stages at most \(mql\.limits\.stages\): 101 given/,
      });
      assert.strictEqual((await User.aggregate(many.slice(1)).toArray()).length, 5);
      const few = await people(t, { mql: { limits: { stages: 3, rowsOut: 3 } } });
      const four = [{ $set: { a: 1 } }, { $set: { b: 1 } }, { $set: { c: 1 } }, { $set: { d: 1 } }];
      assert.throws(() => few.User.aggregate(four), { ...INVALID_ARGUMENT, message: /takes 3 stages at most/ });
      // The rows a pipeline hands out: an $unwind of an array a stage made makes many rows of one record.
      const rowsLimit = { code: 'ALX_ERR_STAGE_LIMIT', stage: null, limit: 'rowsOut', max: 3 };
      const unwound = [ada, { $set: { tags: [1, 2, 3, 4] } }, { $unwind: '$tags' }];
      await assert.rejects(few.User.aggregate(unwound).toArray(), rowsLimit);
      await assert.rejects(few.User.aggregate([{ $match: {} }]).toArray(), rowsLimit, 'the cursor’s own rows');
      const iterated = async () => {
        const out = [];
        for await (const doc of few.User.aggregate([])) out.push(doc);
        return out;
      };
      await assert.rejects(iterated(), rowsLimit, 'row by row');
      assert.strictEqual((await few.User.aggregate([{ $limit: 3 }]).toArray()).length, 3);
      assert.deepStrictEqual(await few.User.aggregate([{ $count: 'n' }]).toArray(), [{ n: 5 }]);
      // The bounds are lowered, never raised.
      for (const [limits, message] of [
        [{ text: MAX_TEXT + 1 }, /text is a positive integer, 16777216 at most/],
        [{ stages: MAX_STAGES + 1 }, /stages is a positive integer, 100 at most/],
        [{ rowsOut: MAX_ROWS_OUT + 1 }, /rowsOut is a positive integer, 100000 at most/],
        [{ text: 0 }, /text is a positive integer/],
      ]) {
        await assert.rejects(open(t, { mql: { limits } }), { name: 'ArgumentError', message });
      }
    });

    it('should keep a stored value’s own __proto__ key out of what a projection or a stage hands out', async (t) => {
      const db = await people(t);
      const { User } = db;
      // A body as a request brings it — or a peer's record: the core keeps the key as data.
      await User.insert(body('{"sid":"p","profile":{"city":"Kyiv","__proto__":{"admin":true}}}'));
      const plain = (value) => Object.getPrototypeOf(value) === Object.prototype && value.admin === undefined;
      const excluded = await User.findOne({ sid: 'p' }, { projection: { 'profile.city': 0 } });
      assert.ok(plain(excluded.profile), 'an exclusion');
      const included = await User.findOne({ sid: 'p' }, { projection: { 'profile.city': 1 } });
      assert.deepStrictEqual(included.profile, { city: 'Kyiv' });
      const [unset] = await User.aggregate([{ $match: { sid: 'p' } }, { $unset: 'profile.city' }]).toArray();
      assert.ok(plain(unset.profile), 'an $unset stage');
      const [kept] = await User.aggregate([{ $match: { sid: 'p' } }, { $project: { 'profile.city': 1 } }]).toArray();
      assert.ok(plain(kept.profile), 'a $project stage');
      assert.strictEqual({}.admin, undefined);
    });

    it('should refuse a filter nested past its levels through $not and $elemMatch, and a path past its segments, as arguments', async (t) => {
      const db = await people(t);
      const { User } = db;
      const wrapped = (depth, leaf, wrap) => {
        let value = leaf;
        for (let i = 0; i < depth; i++) value = wrap(value);
        return value;
      };
      // Neither went through the filter's own count of levels: nested by the thousand, each ended the stack.
      const nots = { age: wrapped(20_000, { $gt: 1 }, (inner) => ({ $not: inner })) };
      const matches = { tags: wrapped(20_000, { $gt: 1 }, (inner) => ({ $elemMatch: inner })) };
      for (const filter of [nots, matches]) {
        assert.throws(() => User.find(filter), { ...INVALID_ARGUMENT, message: /nests deeper than 32 levels/ });
      }
      assert.deepStrictEqual(names(await User.find({ age: { $not: { $not: { $gt: 40 } } } }).toArray()), ['Cy']);
      // A path reaches no deeper than a value nests: one of 20 001 segments ended an upsert's and a projection's walks.
      const long = wrapped(20_000, 'a', (inner) => `${inner}.a`);
      const segments = { ...INVALID_ARGUMENT, message: /a path has 64 segments at most|is no field path/ };
      await assert.rejects(User.updateOne({ [long]: 1 }, { $set: { n: 1 } }, { upsert: true }), segments);
      await assert.rejects(User.updateOne({ sid: 'ada' }, { $set: { [long]: 1 } }), segments);
      await assert.rejects(async () => User.find({}, { projection: { [long]: 1 } }).toArray(), segments);
      await assert.rejects(async () => User.aggregate([{ $set: { [long]: 1 } }]).toArray(), segments);
      const sixtyFour = wrapped(63, 'a', (inner) => `${inner}.a`);
      await User.updateOne({ sid: 'ed' }, { $set: { [sixtyFour]: 1 } });
      assert.strictEqual((await User.findOne({ [sixtyFour]: 1 })).sid, 'ed', '64 segments, as a value nests');
    });

    it('should refuse an array index far past the end, and a value or an expression nested past its bound, as arguments', async (t) => {
      const db = await people(t);
      const { User } = db;
      // An update pads an array with nulls up to the index it names — every one stored and replicated.
      for (const index of [1_000_000, 16_000_000]) {
        const update = body(`{"$set": {"tags.${index}": "x"}}`);
        await assert.rejects(User.updateOne({ sid: 'ed' }, update), {
          ...INVALID_ARGUMENT,
          message: /past the array's end/,
        });
      }
      await assert.rejects(User.updateOne({ sid: 'ed' }, { $set: { 'tags.1001': 'x' } }), INVALID_ARGUMENT);
      assert.deepStrictEqual((await User.findOne({ sid: 'ed' })).tags, [], 'nothing written');
      // Where no array is there, a number names a key of an object made on the way: nothing is padded.
      await User.updateOne({ sid: 'ed' }, { $inc: { 'grid.5000.n': 1 } });
      assert.deepStrictEqual((await User.findOne({ sid: 'ed' })).grid, { 5000: { n: 1 } });
      await User.updateOne({ sid: 'ed' }, { $set: { 'tags.3': 'x' } });
      assert.deepStrictEqual((await User.findOne({ sid: 'ed' })).tags, [null, null, null, 'x']);
      await User.updateOne({ sid: 'ed' }, { $set: { 'tags.1003': 'far' } });
      assert.strictEqual((await User.findOne({ sid: 'ed' })).tags.length, 1004, 'a thousand past the end is the bound');
      // The thousand nulls are ONE budget of the update, its paths together: a ladder of paths, each a thousand past
      // the end the one before it left, made an array of a million elements of 16 KB of paths.
      const ladder = {};
      for (let i = 1; i <= 1000; i++) ladder[`rungs.${i * 1000}`] = 1;
      await User.updateOne({ sid: 'bob' }, { $set: { rungs: [] } });
      await assert.rejects(User.updateOne({ sid: 'bob' }, { $set: ladder }), {
        ...INVALID_ARGUMENT,
        message: /past the array's end by more nulls than the update has left \(0\)/,
      });
      await assert.rejects(
        User.updateOne({ sid: 'bob' }, { $set: { 'rungs.600': 1 }, $inc: { 'rungs.1200': 1 } }),
        INVALID_ARGUMENT,
      );
      assert.deepStrictEqual((await User.findOne({ sid: 'bob' })).rungs, [], 'nothing written');
      await User.updateOne({ sid: 'bob' }, { $set: { 'rungs.500': 1, 'rungs.1000': 2 } });
      assert.strictEqual((await User.findOne({ sid: 'bob' })).rungs.length, 1001, 'within the budget, both laid');
      // An upsert's record and the rest run over it after its insert spend one budget too.
      const upsert = { $set: { 'list.600': 1 }, $inc: { 'list.1200': 1 } };
      await assert.rejects(User.updateOne({ sid: 'new', list: [] }, upsert, { upsert: true }), {
        ...INVALID_ARGUMENT,
        message: /has left \(400\)/,
      });
      assert.strictEqual(await User.findOne({ sid: 'new' }), null);
      // A value and an expression are walked by recursion: nested by the thousand, each is an argument refused —
      // never a RangeError of the stack, which has no code.
      const nested = (depth, leaf, wrap) => {
        let value = leaf;
        for (let i = 0; i < depth; i++) value = wrap(value);
        return value;
      };
      const deep = nested(20_000, 1, (inner) => ({ a: inner }));
      const lists = nested(20_000, 1, (inner) => [inner]);
      const expression = nested(20_000, '$age', (inner) => ({ $add: [inner, 1] }));
      const refusedDeep = (call, what) =>
        assert.rejects(async () => call(), { ...INVALID_ARGUMENT, message: /nests past/ }, what);
      await refusedDeep(() => User.updateOne({ sid: 'ada' }, { $set: { deep } }), 'a value of an update');
      await refusedDeep(() => User.updateOne({ sid: 'ada' }, { $set: { 'address.deep': lists } }), 'a value at a path');
      await refusedDeep(() => User.find({ deep }).toArray(), 'a value of a filter');
      await refusedDeep(() => User.insertOne({ sid: 'deep', deep }), 'a document');
      await refusedDeep(() => User.find({}, { projection: { sum: expression } }).toArray(), 'a projection');
      await refusedDeep(() => User.aggregate([{ $addFields: { sum: expression } }]).toArray(), 'a stage');
      await refusedDeep(() => User.aggregate([{ $group: { _id: expression } }]).toArray(), 'a group key');
      await refusedDeep(
        () => User.aggregate([{ $group: { _id: null, n: { $sum: expression } } }]).toArray(),
        'an accumulator',
      );
      // Under the bound it is taken as ever.
      const shallow = nested(40, 1, (inner) => ({ a: inner }));
      await User.updateOne({ sid: 'ada' }, { $set: { shallow } });
      assert.deepStrictEqual((await User.findOne({ sid: 'ada' })).shallow, shallow);
      const sum = nested(30, '$age', (inner) => ({ $add: [inner, 1] }));
      assert.strictEqual((await User.findOne({ sid: 'ada' }, { projection: { sum } })).sum, 66);
    });
  });
};

module.exports = { runMqlTests };
