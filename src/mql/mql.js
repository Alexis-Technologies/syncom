'use strict';

// MongoDB driver syntax over syncom's collections (@alexify/syncom/mql): `createDatabase({ plugins: [query, mql] })`
// puts the driver's methods on every collection through the `collection` hook (src/writes.js, the table bound to
// each Collection at its making) — the readers `find` (a FindCursor), `findOne`, `countDocuments`,
// `estimatedDocumentCount` and `aggregate` (an AggregationCursor), ./reads.js; the writers `insertOne`,
// `insertMany`, `updateOne`, `updateMany`, `replaceOne`, `deleteOne`, `deleteMany`, `findOneAndUpdate`,
// `findOneAndReplace`, `findOneAndDelete` and `bulkWrite`, ./writes.js — what a follower of /shared forwards to its
// leader, the readers run over its own instance. A document is `{ _id, sid, ...data }`; a filter, an update and a
// pipeline are translated by ./filter.js, ./update.js and ./aggregate.js. `distinct()` stays the collection's own
// (src/collection.js): a plugin's method never shadows a Collection's. What a caller may hand the methods is
// narrowed by `createDatabase({ mql: { regex, limits } })` (./settings.js): nothing by default. Requires reads.js,
// writes.js and settings.js only.

const { findOf, countOf, aggregateOf, optionsOf } = require('./reads.js');
const { writersOf } = require('./writes.js');
const { settingsOf, narrowed } = require('./settings.js');

// The writers among the methods: what a follower of /shared forwards to its leader.
const WRITERS = Object.freeze([
  'insertOne',
  'insertMany',
  'updateOne',
  'updateMany',
  'replaceOne',
  'deleteOne',
  'deleteMany',
  'findOneAndUpdate',
  'findOneAndReplace',
  'findOneAndDelete',
  'bulkWrite',
]);

/** The readers of the plugin, `this` the collection (a SharedCollection's the current instance's). */
const readersOf = (storage, settings) => ({
  /** A FindCursor over the documents `filter` matches: `{ sort, skip, limit, projection }`. */
  find(filter = {}, options = {}) {
    return findOf(this, storage, filter, options, settings);
  },
  /** The first document `filter` matches (in `sort`'s order), or null. */
  async findOne(filter = {}, options = {}) {
    return findOf(this, storage, filter, options, settings).limit(1).next();
  },
  /** How many documents `filter` matches, `skip` and `limit` applied. */
  async countDocuments(filter = {}, options = {}) {
    return countOf(this, filter, options);
  },
  /** How many documents the collection holds. */
  async estimatedDocumentCount(options = {}) {
    optionsOf('estimatedDocumentCount', options, []);
    return this.select({}).count();
  },
  /** An AggregationCursor over what `pipeline` makes of the collection's documents. */
  aggregate(pipeline = [], options = {}) {
    return aggregateOf(this, storage, pipeline, options, settings);
  },
});

/** The plugin: MongoDB's driver methods on every collection — over the `query` plugin's cursors. */
const mql = Object.freeze({
  name: 'mql',
  requires: ['query'],
  setup: ({ storage, options }) => {
    // What this database lets a caller hand the methods (`createDatabase({ mql })`): checked here, at the open.
    const settings = settingsOf(options.mql);
    const methods = narrowed({ ...readersOf(storage, settings), ...writersOf(storage) }, settings);
    return { collection: { methods, writers: WRITERS } };
  },
});

module.exports = { WRITERS, mql };
