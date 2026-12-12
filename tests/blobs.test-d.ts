import { expectAssignable, expectError, expectType } from 'tsd';
import { blobsEngine, memoryBlobs, isBlobStore } from '../src/blobs/blobs.js';
import type { Blobs, BlobStore, BlobStoreDb, BlobsEngine, MemoryBlobs, Engine } from '../src/blobs/blobs.js';
import { memoryEngine } from '../src/memory/memory.js';
import { createDatabase } from '../index.js';
import type { EngineDb } from '../index.js';

// The store in memory is a blobs store, with what it holds.
const store = memoryBlobs();
expectType<MemoryBlobs>(store);
expectAssignable<BlobStore>(store);
expectType<string[]>(store.paths);
expectType<number>(store.size('a'));
expectType<Promise<BlobStoreDb>>(store.open('a'));
expectType<Promise<void>>(store.remove('a'));

// The wrapper answers an engine a database opens over, and says which store it keeps the blobs in.
const engine = blobsEngine(memoryEngine(), store);
expectType<BlobsEngine>(engine);
expectAssignable<Engine>(engine);
expectType<BlobStore>(engine.blobStore);
expectType<Promise<void>>(engine.close());
await createDatabase({ engine });

// A keyspace is the contract of an engine's own blobs.
const keyspace = await store.open('a');
expectAssignable<Blobs>(keyspace);
expectType<Promise<Uint8Array | null>>(keyspace.get('a'.repeat(64)));
expectType<Promise<boolean>>(keyspace.has('a'.repeat(64)));
expectType<Promise<string[]>>(keyspace.list());
expectType<Promise<void>>(keyspace.put('a'.repeat(64), new Uint8Array(1)));
expectType<Promise<void>>(keyspace.remove('a'.repeat(64)));
declare const opened: EngineDb;
expectType<Blobs | undefined>(opened.blobs);

// A store of one's own: the three members, a keyspace that may close.
const mine: BlobStore = {
  name: 'mine',
  open: async () => ({ ...keyspace, close: async () => {} }),
  remove: async () => {},
};
expectAssignable<Engine>(blobsEngine(memoryEngine(), mine));
declare const unknownValue: unknown;
if (isBlobStore(unknownValue)) expectType<BlobStore>(unknownValue);

// An engine is not a store, and a store is not an engine.
expectError(blobsEngine(store, store));
expectError(blobsEngine(memoryEngine(), { name: 'half', open: async () => keyspace }));
