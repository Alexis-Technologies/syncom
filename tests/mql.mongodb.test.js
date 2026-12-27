'use strict';

// The same calls of MongoDB's driver against a real MongoDB and against syncom's collections (@alexify/syncom/mql),
// the answers compared: what the two hold equal — the documents a filter finds (by sid, `_id` aside: MongoDB's is an
// ObjectId, the storage's a counter), a projection, an update, an upsert, a bulk, a pipeline. Runs under
// MONGODB_URL (`serviceSkip`); the cases where the two part on purpose — `$inc` over a number an insert wrote, the
// numeric `$type` aliases, an array as one value of `distinct()` — are the reference's, not here.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const syncom = require('../src/all/all.js');
const { serviceSkip } = require('./utils/services.js');

const PEOPLE = [
  { sid: 'ada', name: 'Ada', age: 36, tags: ['math', 'code'], address: { city: 'London', zip: 'NW1' } },
  { sid: 'bob', name: 'Bob', age: 25, tags: ['art'], scores: [3, 9, 4] },
  {
    sid: 'cy',
    name: 'Cy',
    age: 41,
    address: { city: 'Paris' },
    results: [
      { item: 'A', score: 5 },
      { item: 'B', score: 8 },
    ],
  },
  { sid: 'di', name: 'Di', age: null, tags: [] },
  { sid: 'ed', name: 'Ed', age: 19, tags: ['math'], scores: [7] },
];
// A document without its `_id`: the one field the two name each their own way.
const bare = (doc) => {
  if (doc === null) return null;
  const { _id: id, ...rest } = doc;
  return rest;
};
const bareAll = (docs) => docs.map(bare);

describe('mql against MongoDB (the driver)', { skip: serviceSkip('MONGODB_URL') }, () => {
  let client = null;
  let mongo = null;
  let opened = 0;
  before(async () => {
    const { MongoClient } = require('mongodb');
    client = await new MongoClient(process.env.MONGODB_URL).connect();
    mongo = client.db(`syncom_mql_${process.pid}_${Date.now()}`);
  });
  after(async () => {
    await mongo?.dropDatabase().catch(() => {});
    await client?.close();
  });

  // A MongoDB collection and a syncom collection, seeded alike: a unique key on sid on both sides, the documents
  // inserted in sid order (MongoDB's natural order is syncom's then).
  const pair = async (t) => {
    const name = `people${++opened}`;
    const theirs = mongo.collection(name);
    await theirs.createIndex({ sid: 1 }, { unique: true });
    const db = await syncom.createDatabase({
      engine: syncom.memoryEngine(),
      path: name,
      logger: false,
      schema: { entities: { People: {} } },
    });
    t.after(() => db.close().catch(() => {}));
    const ours = db.People;
    await theirs.insertMany(structuredClone(PEOPLE));
    await ours.insertMany(structuredClone(PEOPLE));
    return { theirs, ours };
  };
  // Both collections as their documents, by sid.
  const held = async (both) => {
    const theirs = bareAll(await both.theirs.find({}, { sort: { sid: 1 } }).toArray());
    const ours = bareAll(await both.ours.find({}, { sort: { sid: 1 } }).toArray());
    return { theirs, ours };
  };

  it('should find what MongoDB finds for every operator of a filter they share', async (t) => {
    const both = await pair(t);
    const filters = [
      {},
      { name: 'Ada' },
      { age: { $gt: 20 } },
      { age: { $gte: 25, $lt: 40 } },
      { age: { $lte: 19 } },
      { age: { $ne: 25 } },
      { age: null },
      { age: { $eq: null } },
      { age: { $ne: null } },
      { tags: null },
      { age: { $in: [19, 41] } },
      { age: { $in: [null, 25] } },
      { tags: { $nin: ['art', null] } },
      { tags: { $exists: false } },
      { scores: { $exists: true } },
      { tags: { $type: 'string' } },
      { tags: { $type: 'array' } },
      { age: { $type: 'number' } },
      { age: { $type: 'null' } },
      { age: { $type: ['null', 'string'] } },
      { address: { $type: 'object' } },
      { address: { $type: 3 } },
      { name: { $type: 2 } },
      { name: /^a/i },
      { name: { $regex: '^[ab]', $options: 'i' } },
      { name: { $in: [/^C/, 'Ed'] } },
      { name: { $nin: [/^[A-C]/] } },
      { age: { $not: { $gt: 30 } } },
      { name: { $not: /^A/ } },
      { 'address.city': 'Paris' },
      { 'address.zip': { $exists: true } },
      { 'tags.0': 'math' },
      { tags: 'math' },
      { tags: { $all: ['math', 'code'] } },
      { tags: { $size: 0 } },
      { age: { $mod: [2, 1] } },
      { scores: { $elemMatch: { $gt: 5, $lt: 8 } } },
      { results: { $elemMatch: { item: 'B', score: { $gte: 8 } } } },
      { $or: [{ age: { $lt: 20 } }, { name: 'Cy' }] },
      { $and: [{ age: { $gt: 20 } }, { tags: { $exists: true } }] },
      { $nor: [{ age: { $gt: 30 } }, { age: null }] },
      { $comment: 'a note', name: { $in: ['Ada', 'Bob'] } },
      { sid: { $in: ['ada', 'ed'] } },
    ];
    for (const filter of filters) {
      const theirs = bareAll(await both.theirs.find(filter, { sort: { sid: 1 } }).toArray());
      const ours = bareAll(await both.ours.find(filter, { sort: { sid: 1 } }).toArray());
      assert.deepStrictEqual(
        ours,
        theirs,
        JSON.stringify(filter, (key, value) => (value instanceof RegExp ? String(value) : value)),
      );
      assert.strictEqual(await both.ours.countDocuments(filter), await both.theirs.countDocuments(filter));
    }
  });

  it('should sort, skip, limit and project as MongoDB does', async (t) => {
    const both = await pair(t);
    const reads = [
      [{}, { sort: { age: 1 }, projection: { name: 1, _id: 0 } }],
      [{}, { sort: { age: -1 }, skip: 1, limit: 2 }],
      [{ age: { $ne: null } }, { sort: [['age', -1]], projection: { age: 0, tags: 0 } }],
      [{ sid: 'ada' }, { projection: { 'address.city': 1, _id: 0 } }],
      [{ sid: 'ada' }, { projection: { 'address.zip': 0, tags: 0 } }],
      [{ sid: 'bob' }, { projection: { scores: { $slice: 2 }, _id: 0, sid: 1 } }],
      [{ sid: 'bob' }, { projection: { scores: { $slice: -1 }, name: 1 } }],
      [{ sid: 'bob' }, { projection: { scores: { $slice: [1, 1] }, name: 1 } }],
      [{ sid: 'cy' }, { projection: { results: { $elemMatch: { score: { $gt: 6 } } }, sid: 1 } }],
      [{ age: { $gt: 20 } }, { sort: { name: -1 }, projection: { sid: 1, next: { $add: ['$age', 1] } } }],
    ];
    for (const read of reads) {
      const theirs = bareAll(await both.theirs.find(read[0], read[1]).toArray());
      const ours = bareAll(await both.ours.find(read[0], read[1]).toArray());
      assert.deepStrictEqual(ours, theirs, JSON.stringify(read));
    }
    assert.deepStrictEqual(
      bare(await both.ours.findOne({ age: { $gt: 30 } }, { sort: { age: 1 } })),
      bare(await both.theirs.findOne({ age: { $gt: 30 } }, { sort: { age: 1 } })),
    );
    assert.strictEqual(
      await both.ours.countDocuments({}, { skip: 1, limit: 3 }),
      await both.theirs.countDocuments({}, { skip: 1, limit: 3 }),
    );
    assert.strictEqual(await both.ours.estimatedDocumentCount(), await both.theirs.estimatedDocumentCount());
    const names = { theirs: await both.theirs.distinct('name', { age: { $gt: 20 } }) };
    names.ours = await both.ours.distinct('name', { age: { $gt: 20 } });
    assert.deepStrictEqual(names.ours.sort(), names.theirs.sort());
  });

  it('should leave the documents as MongoDB leaves them after the updates they share', async (t) => {
    const both = await pair(t);
    const updates = [
      ['updateOne', { sid: 'ada' }, { $set: { 'address.city': 'Leeds', title: 'Dr' } }],
      ['updateOne', { sid: 'ada' }, { $unset: { 'address.zip': '' }, $rename: { title: 'honorific' } }],
      ['updateOne', { sid: 'bob' }, { $min: { age: 20 }, $max: { score: 3 } }],
      ['updateOne', { sid: 'bob' }, { $mul: { age: 2 } }],
      ['updateOne', { sid: 'bob' }, { $push: { scores: { $each: [1, 8], $position: 1, $sort: -1, $slice: 4 } } }],
      ['updateOne', { sid: 'ed' }, { $push: { tags: 'code' }, $pop: { scores: -1 } }],
      ['updateOne', { sid: 'ed' }, { $addToSet: { tags: { $each: ['math', 'art'] } } }],
      ['updateOne', { sid: 'ada' }, { $pull: { tags: { $in: ['code'] } } }],
      ['updateOne', { sid: 'cy' }, { $pull: { results: { score: { $gt: 6 } } } }],
      ['updateOne', { sid: 'bob' }, { $pullAll: { scores: [9, 1] } }],
      ['updateMany', { age: { $gt: 20 } }, { $set: { adult: true } }],
      ['updateMany', { age: { $gt: 100 } }, { $set: { never: true } }],
      ['updateOne', { sid: 'di' }, { $inc: { visits: 3 } }],
      // A path into a field's value: an object's key, an array's index — MongoDB's walk.
      ['updateOne', { sid: 'ada' }, { $inc: { 'address.visits': 2 }, $push: { 'address.list': 'x' } }],
      ['updateOne', { sid: 'bob' }, { $set: { 'scores.1': 100 }, $unset: { 'scores.0': '' } }],
      ['updateOne', { sid: 'cy' }, { $set: { 'results.0.score': 6, 'results.3.item': 'D' } }],
      ['updateOne', { sid: 'cy' }, { $rename: { 'address.city': 'town' }, $max: { 'address.rank': 4 } }],
      ['updateOne', { sid: 'ada' }, { $set: { name: 'Ada' } }],
      [
        'updateOne',
        { sid: 'zed', kind: 'new', 'meta.lang': 'en' },
        { $set: { name: 'Zed' }, $setOnInsert: { at: 1 } },
        { upsert: true },
      ],
      ['updateOne', { sid: 'zed' }, { $setOnInsert: { at: 2 }, $set: { seen: true } }, { upsert: true }],
      ['updateOne', { sid: 'cnt' }, { $inc: { n: 1 } }, { upsert: true }],
      ['replaceOne', { sid: 'cy' }, { sid: 'cy', name: 'Cy', age: 42 }],
      ['replaceOne', { sid: 'rep', name: 'nobody' }, { sid: 'rep', name: 'Rep' }, { upsert: true }],
    ];
    for (const update of updates) {
      const method = update[0];
      const args = update.slice(1);
      const theirs = await both.theirs[method](...structuredClone(args));
      const ours = await both.ours[method](...structuredClone(args));
      for (const count of ['matchedCount', 'modifiedCount', 'upsertedCount']) {
        assert.strictEqual(ours[count], theirs[count], `${JSON.stringify(update)}: ${count}`);
      }
      const now = await held(both);
      assert.deepStrictEqual(now.ours, now.theirs, JSON.stringify(update));
    }
    const deletes = [
      ['deleteOne', { age: { $lt: 30 } }],
      ['deleteMany', { adult: true }],
      ['deleteMany', { name: 'nobody' }],
    ];
    for (const removal of deletes) {
      const theirs = await both.theirs[removal[0]](removal[1]);
      const ours = await both.ours[removal[0]](removal[1]);
      assert.strictEqual(ours.deletedCount, theirs.deletedCount, JSON.stringify(removal));
      const now = await held(both);
      assert.deepStrictEqual(now.ours, now.theirs, JSON.stringify(removal));
    }
  });

  it('should answer findOneAnd… and a bulk as MongoDB answers them', async (t) => {
    const both = await pair(t);
    const calls = [
      ['findOneAndUpdate', { sid: 'bob' }, { $set: { age: 26 } }],
      [
        'findOneAndUpdate',
        { age: { $gt: 20 } },
        { $set: { checked: true } },
        { sort: { age: -1 }, returnDocument: 'after' },
      ],
      ['findOneAndUpdate', { sid: 'none' }, { $set: { a: 1 } }],
      ['findOneAndUpdate', { sid: 'up' }, { $set: { name: 'Up' } }, { upsert: true, returnDocument: 'after' }],
      [
        'findOneAndReplace',
        { sid: 'up' },
        { sid: 'up', name: 'Upper' },
        { returnDocument: 'after', projection: { name: 1 } },
      ],
      ['findOneAndDelete', { name: 'Upper' }],
      ['findOneAndDelete', { name: 'Upper' }],
    ];
    for (const call of calls) {
      const theirs = await both.theirs[call[0]](...structuredClone(call.slice(1)));
      const ours = await both.ours[call[0]](...structuredClone(call.slice(1)));
      assert.deepStrictEqual(bare(ours), bare(theirs), JSON.stringify(call));
    }
    const operations = [
      { insertOne: { document: { sid: 'f', n: 1 } } },
      { insertOne: { document: { sid: 'g', n: 2 } } },
      { updateOne: { filter: { sid: 'f' }, update: { $mul: { n: 10 } } } },
      { updateMany: { filter: { n: { $exists: true } }, update: { $set: { bulk: true } } } },
      { replaceOne: { filter: { sid: 'h' }, replacement: { sid: 'h', n: 3 }, upsert: true } },
      { deleteOne: { filter: { sid: 'ada' } } },
      { deleteMany: { filter: { age: { $lt: 30 } } } },
    ];
    const theirs = await both.theirs.bulkWrite(structuredClone(operations));
    const ours = await both.ours.bulkWrite(structuredClone(operations));
    for (const count of ['insertedCount', 'matchedCount', 'modifiedCount', 'deletedCount', 'upsertedCount']) {
      assert.strictEqual(ours[count], theirs[count], count);
    }
    const now = await held(both);
    assert.deepStrictEqual(now.ours, now.theirs);
    // An insert of a sid that is there, ordered and not: what landed, and which was refused.
    for (const ordered of [true, false]) {
      const docs = [{ sid: `x${ordered}` }, { sid: 'cy' }, { sid: `y${ordered}` }];
      const theirsError = await both.theirs.insertMany(structuredClone(docs), { ordered }).catch((error) => error);
      const oursError = await both.ours.insertMany(structuredClone(docs), { ordered }).catch((error) => error);
      assert.strictEqual(oursError.code, 'ALX_ERR_BULK_WRITE');
      assert.strictEqual(oursError.result.insertedCount, theirsError.result.insertedCount);
      assert.deepStrictEqual(
        oursError.writeErrors.map((entry) => entry.index),
        theirsError.writeErrors.map((entry) => entry.index),
      );
    }
    const last = await held(both);
    assert.deepStrictEqual(last.ours, last.theirs);
  });

  it('should make of a pipeline what MongoDB makes of it', async (t) => {
    const both = await pair(t);
    const pipelines = [
      [{ $match: { age: { $gt: 20 } } }, { $sort: { age: -1 } }, { $limit: 2 }, { $project: { _id: 0, name: 1 } }],
      [
        { $match: { age: { $ne: null } } },
        { $group: { _id: null, total: { $sum: '$age' }, avg: { $avg: '$age' }, n: { $sum: 1 } } },
      ],
      [
        { $group: { _id: null, youngest: { $min: '$age' }, oldest: { $max: '$age' }, first: { $first: '$name' } } },
        { $project: { _id: 0 } },
      ],
      [{ $group: { _id: null, last: { $last: '$name' }, names: { $push: '$name' }, n: { $count: {} } } }],
      [{ $unwind: '$tags' }, { $group: { _id: '$tags', n: { $sum: 1 } } }, { $sort: { _id: 1 } }],
      [
        { $unwind: { path: '$tags', includeArrayIndex: 'at', preserveNullAndEmptyArrays: true } },
        { $sort: { sid: 1, at: 1 } },
      ],
      [{ $match: { age: { $gte: 30 } } }, { $count: 'n' }],
      [{ $match: { age: 99 } }, { $count: 'n' }],
      [{ $sort: { sid: 1 } }, { $skip: 1 }, { $limit: 2 }, { $project: { name: 1, _id: 0 } }],
      [
        { $match: { sid: 'ada' } },
        {
          $project: {
            _id: 0,
            sum: { $add: ['$age', 4, 1] },
            diff: { $subtract: ['$age', 6] },
            product: { $multiply: ['$age', 2] },
            half: { $divide: ['$age', 4] },
            rest: { $mod: ['$age', 5] },
            order: { $cmp: ['$name', 'Bob'] },
            isOld: { $gte: ['$age', 30] },
            both: { $and: [true, { $lt: ['$age', 40] }] },
            label: { $cond: { if: { $gt: ['$age', 30] }, then: 'senior', else: 'junior' } },
            city: { $ifNull: ['$missing', '$address.city'] },
            greeting: { $concat: ['Hi ', { $toUpper: '$name' }, { $toLower: '!X' }] },
            count: { $size: '$tags' },
            lastTag: { $arrayElemAt: ['$tags', -1] },
            hasMath: { $in: ['math', '$tags'] },
            dollar: { $literal: '$age' },
          },
        },
      ],
      [
        { $addFields: { next: { $add: ['$age', 1] } } },
        { $unset: ['tags', 'address', 'results', 'scores'] },
        { $sort: { sid: 1 } },
      ],
      [
        { $set: { city: '$address.city' } },
        { $match: { city: { $exists: true } } },
        { $project: { _id: 0, sid: 1, city: 1 } },
      ],
    ];
    for (const pipeline of pipelines) {
      const theirs = await both.theirs.aggregate(structuredClone(pipeline)).toArray();
      const ours = await both.ours.aggregate(structuredClone(pipeline)).toArray();
      assert.deepStrictEqual(bareAll(ours), bareAll(theirs), JSON.stringify(pipeline));
    }
    // `$addToSet` holds its values in no order MongoDB promises: compared as sets.
    const sets = [{ $group: { _id: null, cities: { $addToSet: '$address.city' } } }];
    const theirs = (await both.theirs.aggregate(sets).toArray())[0].cities.sort();
    const ours = (await both.ours.aggregate(sets).toArray())[0].cities.sort();
    assert.deepStrictEqual(ours, theirs);
  });
});
