// The `@alexify/syncom/mql` subpath: MongoDB driver syntax over syncom's collections. `createDatabase({ plugins:
// [query, mql] })` puts the driver's methods on every collection (`db.User.find(...)`), and on a collection of
// `@alexify/syncom/shared` (`shared.collection('User')`) — the readers over this instance, the writers the leader's.
// A document is `{ _id, sid, ...data }`: `_id` the storage's own id of the record, `sid` the one every node knows.

import type { Plugin, RecordData, LocalId, MqlOptions } from '../../index.js';

export type { Plugin, RecordData, LocalId, MqlOptions };

/** A record as the driver's calls answer it: its storage `_id` (null where the engine keeps none), its sid, its data. */
export type MqlDocument<R = RecordData> = { _id: LocalId | null; sid: string } & Omit<R, '_id' | 'sid'>;

/** A MongoDB filter: fields (dotted paths), `_id`, `sid`, the query operators and `$and`/`$or`/`$nor`. */
export type MqlFilter = Record<string, unknown>;
/** An update of MongoDB's operators: `$set`, `$unset`, `$inc`, `$mul`, `$min`, `$max`, `$rename`, `$setOnInsert`, `$currentDate`, `$push`, `$addToSet`, `$pull`, `$pullAll`, `$pop`. */
export type MqlUpdate = { [operator: `$${string}`]: Record<string, unknown> };
/** A sort: `{ field: 1 | -1 }`, `[[field, 1]]`, or a field. */
export type MqlSort =
  | string
  | Record<string, 1 | -1 | 'asc' | 'desc' | 'ascending' | 'descending'>
  | [string, 1 | -1][];
/** A projection: inclusion (`{ a: 1 }`), exclusion (`{ a: 0 }`), computed fields, `$slice`, `$elemMatch`. */
export type MqlProjection = Record<string, unknown>;
/** One stage of an aggregation pipeline. */
export type MqlStage = Record<string, unknown>;

/**
 * What a syncom write carries through: who wrote it, the transaction's message, and with several writers how often
 * and for how long the method's transaction is made again after a conflict (`RetryOptions` of the database's).
 */
export interface MqlWriteOptions {
  actor?: string;
  message?: string;
  retries?: number;
  retryFor?: number;
  comment?: unknown;
  writeConcern?: unknown;
}

export interface MqlFindOptions {
  sort?: MqlSort;
  skip?: number;
  /** At most this many: 0 is no limit, a negative one its absolute value. */
  limit?: number;
  projection?: MqlProjection;
  comment?: unknown;
  batchSize?: number;
  maxTimeMS?: number;
  hint?: unknown;
}

export interface MqlUpdateOptions extends MqlWriteOptions {
  /** Insert the filter's equalities with the update laid where nothing matches. */
  upsert?: boolean;
  /** The order the first match is picked in. */
  sort?: MqlSort;
  hint?: unknown;
}

export interface MqlFindOneAndOptions extends MqlUpdateOptions {
  projection?: MqlProjection;
  /** The document as it was (the default) or as the write left it. */
  returnDocument?: 'before' | 'after';
  /** `{ value, ok, lastErrorObject }` in place of the document. */
  includeResultMetadata?: boolean;
}

export interface MqlBulkOptions extends MqlWriteOptions {
  /** Stop at the first refused write (the default); `false` runs the rest. */
  ordered?: boolean;
}

export interface InsertOneResult {
  acknowledged: true;
  insertedId: LocalId | null;
  insertedSid: string;
}

export interface InsertManyResult {
  acknowledged: true;
  insertedCount: number;
  insertedIds: { [index: number]: LocalId | null };
  insertedSids: { [index: number]: string };
}

export interface UpdateResult {
  acknowledged: true;
  matchedCount: number;
  modifiedCount: number;
  upsertedCount: number;
  upsertedId: LocalId | null;
  upsertedSid: string | null;
}

export interface DeleteResult {
  acknowledged: true;
  deletedCount: number;
}

export interface BulkWriteResult {
  acknowledged: true;
  insertedCount: number;
  matchedCount: number;
  modifiedCount: number;
  deletedCount: number;
  upsertedCount: number;
  insertedIds: { [index: number]: LocalId | null };
  insertedSids: { [index: number]: string };
  upsertedIds: { [index: number]: LocalId | null };
  upsertedSids: { [index: number]: string };
}

/** One write of a bulk refused (`ALX_ERR_BULK_WRITE`'s `writeErrors`): its index, its code, its message, its sid. */
export interface MqlWriteError {
  index: number;
  code: string;
  message: string;
  sid?: string;
}

/** What `findOneAndUpdate` and the others answer under `includeResultMetadata`. */
export interface ModifyResult<T> {
  value: T | null;
  ok: 1;
  lastErrorObject: { n: number; updatedExisting?: boolean; upserted?: LocalId | null };
}

export type AnyBulkWriteOperation =
  | { insertOne: { document: RecordData } }
  | { updateOne: { filter: MqlFilter; update: MqlUpdate; upsert?: boolean; sort?: MqlSort } }
  | { updateMany: { filter: MqlFilter; update: MqlUpdate; upsert?: boolean } }
  | { replaceOne: { filter: MqlFilter; replacement: RecordData; upsert?: boolean; sort?: MqlSort } }
  | { deleteOne: { filter: MqlFilter } }
  | { deleteMany: { filter: MqlFilter } };

/** One iteration over documents: the driver's cursor. */
export interface MqlCursor<T> extends AsyncIterable<T> {
  readonly closed: boolean;
  hasNext(): Promise<boolean>;
  next(): Promise<T | null>;
  tryNext(): Promise<T | null>;
  toArray(): Promise<T[]>;
  /** `fn` for every document left; one that answers `false` stops there. */
  forEach(fn: (doc: T) => unknown): Promise<void>;
  /** The documents through `fn` from here (before the first read). */
  map<U>(fn: (doc: T) => U): MqlCursor<U>;
  rewind(): void;
  close(): Promise<void>;
}

/** What `find()` answers: shaped until its first read. */
export interface FindCursor<T> extends MqlCursor<T> {
  sort(spec: MqlSort, direction?: 1 | -1): this;
  skip(count: number): this;
  limit(count: number): this;
  project<U = T>(spec: MqlProjection): FindCursor<U>;
  map<U>(fn: (doc: T) => U): FindCursor<U>;
  clone(): FindCursor<T>;
}

/** What `aggregate()` answers. */
export interface AggregationCursor<T> extends MqlCursor<T> {
  map<U>(fn: (doc: T) => U): AggregationCursor<U>;
}

/** The driver's methods `mql` puts on a collection of records `R`, written as `I`. */
export interface MqlMethods<R = RecordData, I = R> {
  find(filter?: MqlFilter, options?: MqlFindOptions): FindCursor<MqlDocument<R>>;
  findOne(filter?: MqlFilter, options?: MqlFindOptions): Promise<MqlDocument<R> | null>;
  countDocuments(filter?: MqlFilter, options?: { skip?: number; limit?: number }): Promise<number>;
  estimatedDocumentCount(options?: Record<string, unknown>): Promise<number>;
  aggregate<T = RecordData>(pipeline?: readonly MqlStage[], options?: Record<string, unknown>): AggregationCursor<T>;
  insertOne(doc: I, options?: MqlWriteOptions): Promise<InsertOneResult>;
  insertMany(docs: readonly I[], options?: MqlBulkOptions): Promise<InsertManyResult>;
  updateOne(filter: MqlFilter, update: MqlUpdate, options?: MqlUpdateOptions): Promise<UpdateResult>;
  updateMany(filter: MqlFilter, update: MqlUpdate, options?: MqlUpdateOptions): Promise<UpdateResult>;
  replaceOne(filter: MqlFilter, replacement: I, options?: MqlUpdateOptions): Promise<UpdateResult>;
  deleteOne(filter?: MqlFilter, options?: MqlWriteOptions): Promise<DeleteResult>;
  deleteMany(filter?: MqlFilter, options?: MqlWriteOptions): Promise<DeleteResult>;
  findOneAndUpdate(
    filter: MqlFilter,
    update: MqlUpdate,
    options: MqlFindOneAndOptions & { includeResultMetadata: true },
  ): Promise<ModifyResult<MqlDocument<R>>>;
  findOneAndUpdate(
    filter: MqlFilter,
    update: MqlUpdate,
    options?: MqlFindOneAndOptions,
  ): Promise<MqlDocument<R> | null>;
  findOneAndReplace(
    filter: MqlFilter,
    replacement: I,
    options: MqlFindOneAndOptions & { includeResultMetadata: true },
  ): Promise<ModifyResult<MqlDocument<R>>>;
  findOneAndReplace(filter: MqlFilter, replacement: I, options?: MqlFindOneAndOptions): Promise<MqlDocument<R> | null>;
  findOneAndDelete(
    filter: MqlFilter,
    options: { sort?: MqlSort; projection?: MqlProjection; includeResultMetadata: true } & MqlWriteOptions,
  ): Promise<ModifyResult<MqlDocument<R>>>;
  findOneAndDelete(
    filter: MqlFilter,
    options?: { sort?: MqlSort; projection?: MqlProjection; includeResultMetadata?: boolean } & MqlWriteOptions,
  ): Promise<MqlDocument<R> | null>;
  bulkWrite(operations: readonly AnyBulkWriteOperation[], options?: MqlBulkOptions): Promise<BulkWriteResult>;
}

declare module '../../index.js' {
  // A collection with `mql` registered: the driver's methods beside syncom's own (`distinct` stays the collection's).
  interface SyncomCollection<R, I> extends MqlMethods<R, I> {}
}

declare module '../shared/shared.js' {
  // A collection of the shared database: the readers this instance's, the writers the leader's.
  interface SharedCollection<R, I> extends MqlMethods<R, I> {}
}

/** The writers among the methods: what a follower of `/shared` forwards to its leader. */
export declare const WRITERS: readonly string[];

/** The plugin: the driver's methods on every collection, over the `query` plugin's cursors (register it first). */
export declare const mql: Plugin;
