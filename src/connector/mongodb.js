'use strict';

// The MongoDB adapter (@alexify/syncom/connector/mongodb): the handlers
// `replicate()` takes, over one collection of the driver's (injected, as the
// engine takes its client). A document of the collection is the record's data
// with three fields of the adapter's: `_rev` (a count of its writes — the
// compare-and-set a push checks against), `_deleted` (a tombstone, so a pull
// sees a deletion) and `_updated` (the position: a pull is the documents
// after the checkpoint `{ at, sid }` — stamped later, or stamped the same with
// a greater `_id` — in that order; a checkpoint of any other shape is no
// checkpoint, and the pull starts from the beginning). The stream is a
// change stream on the collection, every change a `RESYNC`, its error or
// close an `END` (a replica set; `changes: false` without one). A push is a
// `replaceOne` per
// row matched on the `_rev` this adapter last saw — none matched, nothing
// upserted, is a conflict, answered as the document stands; a server refusing
// the document (a validator, a key too large) is that row's `{ sid, error }`;
// a probe (`assumed` undefined) is the document read back, nothing written.
// With `lookback` ms a pull run starts that far before its checkpoint — a
// document a writer with a slower clock stamped behind it is pulled after
// all (lookback.js). Requires lookback.js, errors.js and argument-errors.js
// only.

const { checkLookback, lookbackPull } = require('./lookback.js');
const { ArgumentError } = require('../argument-errors.js');

const FIELDS = new Set(['_id', '_rev', '_deleted', '_updated']);

const strip = (doc) => {
  const data = {};
  for (const key of Object.keys(doc)) {
    if (!FIELDS.has(key)) data[key] = doc[key];
  }
  return data;
};

const documentOf = (doc) => {
  const sid = `${doc._id}`;
  return doc._deleted === true ? { sid, deleted: true } : { sid, data: strip(doc) };
};

// A checkpoint's position, `{ at, sid }` as this adapter writes it. Anything else is no checkpoint: the start.
const parse = (value) =>
  value !== null && typeof value === 'object' && typeof value.at === 'number' && typeof value.sid === 'string'
    ? { at: value.at, sid: value.sid }
    : null;

const positionOf = (doc) => (typeof doc._updated === 'number' ? { at: doc._updated, sid: `${doc._id}` } : null);

/** `{ pull, push }` for `replicate()`, over the driver's `collection`; `lookback` ms before the checkpoint (0: none). */
const mongodb = ({ collection, changes = true, lookback = 0, now = Date.now } = {}) => {
  const isDriver =
    collection !== null &&
    typeof collection === 'object' &&
    typeof collection.replaceOne === 'function' &&
    typeof collection.findOne === 'function';
  if (!isDriver) {
    throw new ArgumentError("mongodb(): collection must be the driver's collection (find, replaceOne, findOne)");
  }
  if (typeof changes !== 'boolean') throw new ArgumentError('mongodb(): changes must be a boolean');
  checkLookback('mongodb', lookback);
  const revs = new Map();

  // The document as the collection holds it now, the revision remembered: a deletion for none.
  const current = async (sid) => {
    const doc = await collection.findOne({ _id: sid });
    if (doc === null) {
      revs.delete(sid);
      return { sid, deleted: true };
    }
    if (typeof doc._rev === 'number') revs.set(sid, doc._rev);
    return documentOf(doc);
  };

  // The documents after a position, in the cursor's order. The cursor is (stamp, sid): the documents stamped after
  // the position's, and those stamped the same with a greater sid — a batch written within one millisecond is never
  // skipped at a page's edge; a position with no sid (a lookback's start) is the stamp alone, and none is the start.
  const read = (after, limit) => {
    let filter = {};
    if (after !== null && after.sid === null) filter = { _updated: { $gt: after.at } };
    else if (after !== null) {
      filter = { $or: [{ _updated: { $gt: after.at } }, { _updated: after.at, _id: { $gt: after.sid } }] };
    }
    // oxlint-disable-next-line no-restricted-properties -- the driver's find, not an array's
    return collection.find(filter, { sort: { _updated: 1, _id: 1 }, limit }).toArray();
  };
  // A document handed over, its revision remembered.
  const pulled = (doc) => {
    if (typeof doc._rev === 'number') revs.set(`${doc._id}`, doc._rev);
    return documentOf(doc);
  };

  return {
    pull: {
      handler:
        lookback > 0
          ? lookbackPull({
              lookback,
              parse,
              millis: (position) => position.at,
              since: (ms) => ({ at: ms, sid: null }),
              read,
              positionOf,
              documentOf: pulled,
            })
          : async (checkpoint, batchSize) => {
              let last = parse(checkpoint);
              const docs = await read(last, batchSize);
              const documents = [];
              for (let i = 0; i < docs.length; i++) {
                documents.push(pulled(docs[i]));
                last = positionOf(docs[i]) ?? last;
              }
              return { documents, checkpoint: last };
            },
      ...(changes
        ? {
            stream(emit) {
              const stream = collection.watch();
              let isStopped = false;
              const over = () => {
                if (isStopped) return;
                isStopped = true;
                try {
                  stream.close()?.catch?.(() => {});
                } catch {
                  // Closed already.
                }
              };
              stream.on('change', () => emit('RESYNC'));
              // The stream erring or closing on its own is over: the connector follows again after a backoff.
              const ended = () => {
                if (isStopped) return;
                over();
                emit('END');
              };
              stream.on('error', ended);
              stream.on('close', ended);
              return over;
            },
          }
        : {}),
    },
    push: {
      async handler(rows) {
        const conflicts = [];
        for (let i = 0; i < rows.length; i++) {
          const row = rows[i];
          // A probe: the document as it stands, nothing written.
          if (row.assumed === undefined) {
            conflicts.push(await current(row.sid));
            continue;
          }
          const held = revs.get(row.sid);
          const next = (held ?? 0) + 1;
          // The adapter's fields last, over the record's data without them: a record holding `_rev`, `_updated` or
          // `_deleted` once wrote them as given — a checkpoint pushed past every future write, a live document made a
          // tombstone every puller deletes, the compare-and-set broken.
          const doc = row.deleted ? { _deleted: true } : strip(row.data);
          doc._id = row.sid;
          doc._rev = next;
          doc._updated = now();
          // Matched on the revision last seen; a document never seen is made, and one that is there collides.
          const filter = held === undefined ? { _id: row.sid, _rev: { $exists: false } } : { _id: row.sid, _rev: held };
          let result = null;
          try {
            result = await collection.replaceOne(filter, doc, { upsert: held === undefined });
          } catch (error) {
            // An upsert on an `_id` another holds: the duplicate key is the conflict. Another code of the server's
            // is the document refused by name; anything without one (the network) is the push's failure.
            if (error?.code === 11000) result = { matchedCount: 0, upsertedCount: 0 };
            else if (typeof error?.code === 'number') {
              conflicts.push({ sid: row.sid, error: { code: `${error.code}`, message: error.message ?? '' } });
              continue;
            } else throw error;
          }
          if (result.matchedCount > 0 || result.upsertedCount > 0) {
            revs.set(row.sid, next);
            continue;
          }
          conflicts.push(await current(row.sid));
        }
        return conflicts;
      },
    },
    /** The revision this adapter last saw for a document, or undefined. */
    revisionOf: (sid) => revs.get(sid),
  };
};

module.exports = { mongodb };
