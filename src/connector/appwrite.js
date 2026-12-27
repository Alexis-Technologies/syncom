'use strict';

// The Appwrite adapter (@alexify/syncom/connector/appwrite): the handlers
// `replicate()` takes, over one collection through the injected SDK —
// `databases` (its `Databases` service), `Query` (its query builder) and, for
// the stream, `client` (its `subscribe`). A document's `$updatedAt` is the
// position: a pull is the documents updated after the checkpoint
// `{ updatedAt, sid }` — those at the same instant by `$id` — ordered so,
// `batchSize` at a time (a checkpoint of any other shape is no checkpoint:
// the pull starts from the beginning); a tombstone is a boolean attribute of the
// collection's (`deletedField`, `deleted`), so a pull sees a deletion. A push
// reads the rows' documents in one query and compares each with what its row
// assumed: a row never there is `createDocument` (a 409 the conflict, the
// document read back), a row the same is `updateDocument`, a row that differs
// a conflict answered as the document stands; a probe (`assumed` undefined)
// is the document as it stands, nothing written; a 400 (a sid Appwrite cannot
// carry — past 36 letters, a `.`; an attribute the collection lacks) is that
// row's `{ sid, error }`. Appwrite has no compare-and-set write, so a write
// landing between the read and the update is overwritten — said in the docs,
// as RxDB says it. The stream is Realtime's channel of the collection's
// documents, every event a `RESYNC`. With `lookback` ms a pull run starts
// that far before its checkpoint — a document that became visible behind it
// is pulled after all (lookback.js). Requires same.js, lookback.js and
// argument-errors.js only.

const { isSame } = require('./same.js');
const { checkLookback, lookbackPull } = require('./lookback.js');
const { ArgumentError } = require('../argument-errors.js');

const CALLS = ['listDocuments', 'createDocument', 'updateDocument', 'getDocument'];
const BUILDERS = ['equal', 'greaterThan', 'orderAsc', 'limit', 'or', 'and'];

const text = (name, value) => {
  if (typeof value !== 'string' || value.length === 0) throw new ArgumentError(`appwrite(): ${name} is required`);
};

// A checkpoint's position, `{ updatedAt, sid }` as this adapter writes it. Anything else is no checkpoint: the start.
const parse = (value) =>
  value !== null && typeof value === 'object' && typeof value.updatedAt === 'string' && typeof value.sid === 'string'
    ? { updatedAt: value.updatedAt, sid: value.sid }
    : null;

const positionOf = (doc) => ({ updatedAt: doc.$updatedAt, sid: doc.$id });

/**
 * `{ pull, push }` for `replicate()`. `databases` and `Query` are the SDK's,
 * `databaseId`/`collectionId` the collection's; `deletedField` (`deleted`)
 * the boolean attribute of a tombstone; `client` the SDK's client for the
 * stream (`stream: false`, or no client, for none); `lookback` the
 * milliseconds a pull run starts before its checkpoint (0: none).
 */
const appwrite = ({
  client = null,
  databases,
  Query,
  databaseId,
  collectionId,
  deletedField = 'deleted',
  stream = true,
  lookback = 0,
} = {}) => {
  if (databases === null || typeof databases !== 'object') {
    throw new ArgumentError('appwrite(): databases must be the Databases service');
  }
  for (let i = 0; i < CALLS.length; i++) {
    if (typeof databases[CALLS[i]] !== 'function') {
      throw new ArgumentError(`appwrite(): databases.${CALLS[i]} must be a function`);
    }
  }
  if (Query === null || Query === undefined) throw new ArgumentError('appwrite(): Query is required');
  for (let i = 0; i < BUILDERS.length; i++) {
    if (typeof Query[BUILDERS[i]] !== 'function') {
      throw new ArgumentError(`appwrite(): Query.${BUILDERS[i]} must be a function`);
    }
  }
  text('databaseId', databaseId);
  text('collectionId', collectionId);
  text('deletedField', deletedField);
  if (typeof stream !== 'boolean') throw new ArgumentError('appwrite(): stream must be a boolean');
  checkLookback('appwrite', lookback);
  if (client !== null && typeof client?.subscribe !== 'function') {
    throw new ArgumentError('appwrite(): client.subscribe must be a function');
  }

  const strip = (doc) => {
    const data = {};
    for (const key of Object.keys(doc)) {
      if (key[0] !== '$' && key !== deletedField) data[key] = doc[key];
    }
    return data;
  };
  const documentOf = (doc) =>
    doc[deletedField] === true ? { sid: doc.$id, deleted: true } : { sid: doc.$id, data: strip(doc) };
  const list = (queries) => databases.listDocuments(databaseId, collectionId, queries);

  // The documents after a position, in the cursor's order: updated after it, or at the same instant with a greater
  // `$id`; a position with no sid (a lookback's start) is the instant alone.
  const read = async (after, limit) => {
    const queries = [Query.orderAsc('$updatedAt'), Query.orderAsc('$id'), Query.limit(limit)];
    if (after !== null) {
      const later = Query.greaterThan('$updatedAt', after.updatedAt);
      if (after.sid === null) queries.push(later);
      else {
        const ties = Query.and([Query.equal('$updatedAt', after.updatedAt), Query.greaterThan('$id', after.sid)]);
        queries.push(Query.or([later, ties]));
      }
    }
    const result = await list(queries);
    return Array.isArray(result?.documents) ? result.documents : [];
  };

  return {
    pull: {
      handler:
        lookback > 0
          ? lookbackPull({
              lookback,
              parse,
              millis: (position) => Date.parse(position.updatedAt),
              since: (ms) => ({ updatedAt: new Date(Math.max(ms, 0)).toISOString(), sid: null }),
              read,
              positionOf,
              documentOf,
            })
          : async (checkpoint, batchSize) => {
              let last = parse(checkpoint);
              const docs = await read(last, batchSize);
              const documents = [];
              for (let i = 0; i < docs.length; i++) {
                documents.push(documentOf(docs[i]));
                last = positionOf(docs[i]);
              }
              return { documents, checkpoint: last };
            },
      ...(stream && client !== null
        ? {
            stream(emit) {
              const unsubscribe = client.subscribe(
                `databases.${databaseId}.collections.${collectionId}.documents`,
                () => emit('RESYNC'),
              );
              return () => unsubscribe();
            },
          }
        : {}),
    },
    push: {
      async handler(rows) {
        const sids = [];
        for (let i = 0; i < rows.length; i++) sids.push(rows[i].sid);
        const found = await list([Query.equal('$id', sids), Query.limit(Math.max(sids.length, 1))]);
        const current = new Map();
        const docs = Array.isArray(found?.documents) ? found.documents : [];
        for (let i = 0; i < docs.length; i++) current.set(docs[i].$id, docs[i]);
        const conflicts = [];
        for (let i = 0; i < rows.length; i++) {
          const row = rows[i];
          const doc = current.get(row.sid);
          const data = doc === undefined || doc[deletedField] === true ? null : strip(doc);
          // A probe is the document as it stands; a row that assumed another state the same, a conflict.
          if (row.assumed === undefined || !isSame(data, row.assumed)) {
            conflicts.push(doc === undefined ? { sid: row.sid, deleted: true } : documentOf(doc));
            continue;
          }
          const body = row.deleted ? {} : { ...row.data };
          body[deletedField] = row.deleted === true;
          try {
            if (doc === undefined) await databases.createDocument(databaseId, collectionId, row.sid, body);
            else await databases.updateDocument(databaseId, collectionId, row.sid, body);
          } catch (error) {
            // Made meanwhile (409), or taken away meanwhile (404): the document as it stands is the conflict. A 400
            // (a sid Appwrite cannot carry, an attribute the collection lacks) is the row refused by name.
            if (error?.code === 409) {
              conflicts.push(documentOf(await databases.getDocument(databaseId, collectionId, row.sid)));
            } else if (error?.code === 404) conflicts.push({ sid: row.sid, deleted: true });
            else if (error?.code === 400) {
              conflicts.push({ sid: row.sid, error: { code: '400', message: error.message ?? '' } });
            } else throw error;
          }
        }
        return conflicts;
      },
    },
  };
};

module.exports = { appwrite };
