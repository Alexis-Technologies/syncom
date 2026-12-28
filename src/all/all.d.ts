// Everything in one import: the core with every plugin the package ships
// registered — the lists, the texts and the trees; signed ops under the
// node's key, the chain, the sealing of records. The types of the core and
// of those subpaths (`export *`) plus a Database that has every plugin's
// methods, an `createDatabase()` that returns it, and `applyOp`/`mergeEntry` that fold
// under the same registry.

import type {
  Database as CoreDatabase,
  DatabaseConstructor as CoreDatabaseConstructor,
  StorageOptions,
  Schema,
  Collections,
  Plugin,
  PluginMethods,
  TextMethods,
  TextHandleMethods,
  TreeMethods,
  Entry,
  SyncOp,
  ApplyResult,
  FoldLimits,
} from '../../index.js';
import type { SyncApi, SyncManager } from '../sync/sync.js';
import type { ReplicationMethods } from '../replication/replication.js';
import type { HostApi, Hosting } from '../host/host.js';
import type { HubsApi, Hubs } from '../hubs/hubs.js';
// The driver's methods on every collection (`/mql`'s augmentation of the collection's type), and their types.
export type {
  MqlMethods,
  MqlDocument,
  MqlFilter,
  MqlUpdate,
  MqlSort,
  MqlProjection,
  MqlStage,
  MqlCursor,
  FindCursor,
  AggregationCursor,
  InsertOneResult,
  InsertManyResult,
  UpdateResult,
  DeleteResult,
  BulkWriteResult,
  MqlWriteError,
  ModifyResult,
  AnyBulkWriteOperation,
} from '../mql/mql.js';

export * from '../../index.js';
export * from '../signing/signing.js';
export * from '../chain/chain.js';
export * from '../encryption/encryption.js';
export * from '../memory/memory.js';
export * from '../layered/layered.js';
export * from '../sync/sync.js';
export * from '../replication/replication.js';
export * from '../host/host.js';
export * from '../hubs/hubs.js';
export * from '../schema/schema.js';
export * from '../telemetry/telemetry.js';
export * from '../query/query.js';
export * from '../versions/versions.js';

/** The database with every shipped plugin registered: the core's API and the text and tree methods. */
export interface Database extends CoreDatabase, TextMethods, TextHandleMethods, TreeMethods, ReplicationMethods {
  /** The dialing side, the hosting one and the hubs': `/sync`, `/host` and `/hubs` together. */
  readonly sync: SyncManager & Hosting & Hubs;
}

export interface DatabaseConstructor extends Omit<CoreDatabaseConstructor, 'prototype' | 'new'> {
  readonly prototype: Database;
  new <S extends Schema = Schema, const P extends readonly Plugin<any>[] = []>(
    options?: StorageOptions<S> & { plugins?: P },
  ): Promise<Database & Collections<S> & PluginMethods<P>>;
}
export declare const Database: DatabaseConstructor;

/** Opens a database with every shipped plugin registered, ahead of the caller's. */
export declare function createDatabase<S extends Schema = Schema, const P extends readonly Plugin<any>[] = []>(
  options?: StorageOptions<S> & { plugins?: P },
): Promise<Database & Collections<S> & PluginMethods<P>>;

/** The fold of one op under the shipped plugins' registry (`limits.plugins` overrides it). */
export declare function applyOp(entry: Entry | null, op: SyncOp, limits?: FoldLimits | null): ApplyResult;
/** The join of two entries under the shipped plugins' registry. */
export declare function mergeEntry(a: Entry | null, b: Entry | null, limits?: FoldLimits | null): Entry | null;

export declare const text: Plugin<TextMethods & TextHandleMethods>;
export declare const tree: Plugin<TreeMethods>;
export declare const sync: Plugin<SyncApi>;
export declare const host: Plugin<HostApi>;
export declare const hubs: Plugin<HubsApi>;
export declare const schema: Plugin;
export declare const telemetry: Plugin;
export declare const query: Plugin;
export declare const versions: Plugin;
export declare const local: Plugin;
/** The named locks: `db.locks` (`request`, `query`) — `@alexify/syncom/locks`. */
export declare const locks: Plugin;
/** MongoDB's driver methods on every collection (`find`, `insertOne`, `aggregate`…) — `@alexify/syncom/mql`. */
export declare const mql: Plugin;
/** The plugins the package ships, in registration order. */
export declare const PLUGINS: readonly [
  Plugin<TextMethods & TextHandleMethods>,
  Plugin<TreeMethods>,
  Plugin,
  Plugin,
  Plugin,
  Plugin<SyncApi>,
  Plugin<HostApi>,
  Plugin<HubsApi>,
  Plugin,
  Plugin,
  Plugin,
  Plugin,
  Plugin,
  Plugin,
  Plugin,
];
