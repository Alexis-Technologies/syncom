import { expectError, expectType } from 'tsd';
import { exportJSON, exportPages, importJSON, migrateStorage } from '../src/dump/dump.js';
import type { Dump, DumpRecord } from '../src/dump/dump.js';
import type { Database, Engine } from '../index.js';

declare const db: Database;
declare const engine: Engine;
expectType<Promise<Dump>>(exportJSON(db, { collections: ['Post'], meta: false }));
expectType<AsyncIterableIterator<DumpRecord[]>>(exportPages(db, { limit: 10 }));
expectType<Promise<{ mode: 'merge' | 'insert'; records: number }>>(
  importJSON(db, { records: [{ id: 'x', data: {} }] }, { mode: 'insert' }),
);
expectType<Promise<{ records: number; pieces: number; copies: number; kv: number; entries: number; blobs: number }>>(
  migrateStorage({ from: engine, to: engine, path: 'p' }),
);
// How a copy treats the blobs is `copyEngine`'s word, handed on: hashed as they are copied, or carried as they are.
expectType<Promise<{ records: number; pieces: number; copies: number; kv: number; entries: number; blobs: number }>>(
  migrateStorage({ from: engine, to: engine, path: 'p', blobs: 'carry' }),
);
expectError(migrateStorage({ from: engine, to: engine, path: 'p', blobs: 'skip' }));
expectType<Promise<{ mode: 'merge'; records: number }>>(migrateStorage({ from: db, to: db, mode: 'merge' }));
expectError(importJSON(db, {}));
// Records somebody read out say what version they are of; the hash is a dump's to say.
importJSON(db, { schema: { version: 1 }, records: [{ id: 'x', data: {} }] }, { mode: 'insert' });
