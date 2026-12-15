import { expectAssignable, expectError, expectType } from 'tsd';
import { blobsEngine, memoryBlobs, isBlobStore } from '../src/blobs/blobs.js';
import type {
  Blobs,
  BlobRange,
  BlobReading,
  BlobSession,
  BlobStore,
  BlobStoreDb,
  BlobsEngine,
  MemoryBlobs,
  Engine,
} from '../src/blobs/blobs.js';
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

// The stream members are a keyspace's or not: each is asked for before it is called.
expectType<number | undefined>(keyspace.maxBytes);
expectType<Blobs['size']>(keyspace.size);
declare const streaming: Required<Blobs>;
expectType<number>(streaming.maxBytes);
expectType<Promise<number | null>>(streaming.size('a'.repeat(64)));
expectType<Promise<BlobReading | null>>(streaming.read('a'.repeat(64)));
const range: BlobRange = { start: 1, end: 5 };
const reading = await streaming.read('a'.repeat(64), range);
if (reading !== null) {
  expectType<number>(reading.size);
  expectType<AsyncIterable<Uint8Array>>(reading.chunks);
}
const session = await streaming.write({ digest: 'a'.repeat(64), length: 3 });
expectType<BlobSession>(session);
expectType<BlobSession>(await streaming.write());
expectType<Promise<void>>(session.write(new Uint8Array(3)));
expectType<Promise<void>>(session.commit('a'.repeat(64)));
expectType<Promise<void>>(session.abort());
expectType<Promise<number>>(streaming.collect({ olderThan: 0 }));
expectError(streaming.read('a'.repeat(64), { from: 1 }));
expectError(session.write('text'));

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
