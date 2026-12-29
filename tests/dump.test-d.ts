import { expectError, expectType } from 'tsd';
import { exportBlobs, exportJSON, exportPages, importJSON, migrateStorage } from '../src/dump/dump.js';
import type { Dump, DumpBlob, DumpRecord, ImportResult } from '../src/dump/dump.js';
import type { Database, Engine } from '../index.js';

declare const db: Database;
declare const engine: Engine;
expectType<Promise<Dump>>(exportJSON(db, { collections: ['Post'], meta: false }));
expectType<AsyncIterableIterator<DumpRecord[]>>(exportPages(db, { limit: 10 }));
expectType<Promise<ImportResult & { mode: 'merge' | 'insert' }>>(
  importJSON(db, { records: [{ sid: 'x', data: {} }] }, { mode: 'insert' }),
);
expectType<Promise<{ records: number; pieces: number; copies: number; kv: number; entries: number; blobs: number }>>(
  migrateStorage({ from: engine, to: engine, path: 'p' }),
);
// How a copy treats the blobs is `copyEngine`'s word, handed on: hashed as they are copied, or carried as they are.
expectType<Promise<{ records: number; pieces: number; copies: number; kv: number; entries: number; blobs: number }>>(
  migrateStorage({ from: engine, to: engine, path: 'p', blobs: 'carry' }),
);
expectType<Promise<{ records: number; pieces: number; copies: number; kv: number; entries: number; blobs: number }>>(
  migrateStorage({ from: engine, to: engine, path: 'p', logger: false }),
);
expectError(migrateStorage({ from: engine, to: engine, path: 'p', blobs: 'skip' }));
expectType<Promise<ImportResult & { mode: 'merge' }>>(migrateStorage({ from: db, to: db, mode: 'merge' }));
expectError(importJSON(db, {}));
// Records somebody read out say what version they are of; the hash is a dump's to say.
importJSON(db, { schema: { version: 1 }, records: [{ sid: 'x', data: {} }] }, { mode: 'insert' });

// The attachments' bytes: handed out by digest, the ones this node lacks as null, and taken back in either shape.
declare const dump: Dump;
declare const file: (digest: string) => AsyncIterable<Uint8Array>;
expectType<AsyncIterableIterator<DumpBlob>>(exportBlobs(db, dump, { skip: async (digest) => digest === '' }));
expectType<AsyncIterableIterator<DumpBlob>>(exportBlobs(db, { records: dump.records }));
const read = async () => {
  for await (const { size, chunks } of exportBlobs(db, dump)) {
    if (chunks === null) expectType<null>(size);
    else expectType<number>(size);
  }
  const { blobs, missing } = await importJSON(db, dump, { blobs: file });
  expectType<number>(blobs);
  expectType<string[]>(missing);
};
read();
importJSON(db, dump, { blobs: exportBlobs(db, dump) });
importJSON(db, dump, { blobs: async (digest) => (digest === '' ? null : new Uint8Array(1)) });
importJSON(db, dump, { blobs: [{ digest: 'x', chunks: [new Uint8Array(1)] }] });
expectError(importJSON(db, dump, { blobs: 'directory' }));
expectError(exportBlobs(db, dump, { skip: 1 }));
