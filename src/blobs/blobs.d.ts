// The `@alexify/syncom/blobs` subpath: a store of their own for the attachments' bytes — the contract of such a
// store, the engine wrapper that keeps a database's blobs in one, and the store in memory.

import type { Blobs, Engine, Logger } from '../../index.js';

export type {
  Blobs,
  BlobRange,
  BlobReading,
  BlobSession,
  BlobPresign,
  BlobPublication,
  BlobCopy,
  BlobCopyWords,
  Engine,
} from '../../index.js';

/** The blobs of one database in a store: the contract of an engine's own, and a `close()` where the store has one. */
export interface BlobStoreDb extends Blobs {
  close?(): Promise<void>;
}

/**
 * A blobs store: a factory of keyspaces, one object shared by every database that opens through it. A keyspace is
 * a path's alone — what one path put, no other lists, reads or removes — and a store has no `capabilities`, which
 * is what tells it from an engine.
 */
export interface BlobStore {
  readonly name: string;
  /** The blobs of the database at `path`. No round trip: a database is opened to be probed, dropped and copied too. */
  open(path: string, options?: { logger?: Logger | null }): Promise<BlobStoreDb>;
  /** Every blob of the database at `path`, gone. */
  remove(path: string): Promise<void>;
  close?(): Promise<void>;
  destroy?(): Promise<void>;
}

/** An engine whose databases keep their blobs in `blobStore`. */
export type BlobsEngine = Engine & { readonly blobStore: BlobStore; close(): Promise<void> };

/**
 * `engine` with the blobs of its every database in `store`, and every other byte where the engine keeps it:
 * `capabilities.blobs` is true whatever the engine's own, the engine keeps its `name`, and `remove(path)` takes the
 * store's blobs first. Every key is checked to be a digest and every blob to be a `Uint8Array` within the cap before
 * the store sees them, and the list is the digests alone, in order. Where the store's keyspace has the stream
 * members, so has the database's `blobs`, held to the same door: a session's chunks are `Uint8Array`s within the
 * store's `maxBytes`, its commit names a digest. An engine wrapped already, an engine given where the store goes,
 * or a keyspace with a part of the stream members, is a `TypeError`.
 */
export function blobsEngine(engine: Engine, store: BlobStore): BlobsEngine;

/** Whether `value` is a blobs store: a `name`, `open(path)` and `remove(path)` — and no `capabilities`. */
export function isBlobStore(value: unknown): value is BlobStore;

/** The store in memory, with what it holds. */
export type MemoryBlobs = BlobStore & {
  /** The paths that hold a blob or held one, in order. */
  readonly paths: string[];
  /** How many blobs the keyspace of `path` holds. */
  size(path: string): number;
};

/**
 * A blobs store in memory: a keyspace a path, every blob a copy in and a copy out, the stream members too (parts of
 * a mebibyte); nothing survives the process.
 */
export function memoryBlobs(): MemoryBlobs;
