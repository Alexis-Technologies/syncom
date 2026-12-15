// The `@alexify/syncom/dump` subpath: a database as JSON and back — a backup,
// an import from another database, a move between engines.

import type { Database, Engine, Entry, VersionVector, RecordData } from '../../index.js';

/** A record of a dump: as a snapshot hands it (with its meta, and whether it reads as dead), or the data alone (`meta: false`). */
export interface DumpRecord {
  id: string;
  data: RecordData;
  meta?: Entry['meta'];
  /** Whether the record is dead — a tombstone, a purge — by its meta; an insert deletes it. */
  deleted?: boolean;
}

export interface Dump {
  format: 1;
  node: string;
  schema: { version: number; hash: string | null } | null;
  kinds: string[];
  eventId: string;
  vector: VersionVector;
  /** Whether the records carry their meta. */
  meta: boolean;
  records: DumpRecord[];
}

export interface ExportOptions {
  /** The collections to keep to; every record without. */
  collections?: readonly string[];
  /** The scopes to keep to (as a snapshot takes them). */
  scopes?: readonly string[] | null;
  /** With the meta (the default: another node joins it exactly), or the live data alone. */
  meta?: boolean;
  /** Records per page; 500. */
  limit?: number;
}

export interface ImportOptions {
  /**
   * `merge` joins the records with their meta as a bootstrap does, each of its own schema version (the lens reads an
   * older one); `insert` writes each record as it reads here — through the lens from its version — as a plain write.
   */
  mode?: 'merge' | 'insert';
  /** Take a dump of this schema version made under another schema hash. */
  force?: boolean;
  /** Records per turn of the queue; 500. */
  batch?: number;
}

/** The records a page at a time, in id order. */
export function exportPages(db: Database, options?: ExportOptions): AsyncIterableIterator<DumpRecord[]>;
/** The whole database as one JSON value. */
export function exportJSON(db: Database, options?: ExportOptions): Promise<Dump>;
/**
 * A dump (or a foreign `{ records: [{ id, data }] }`) into `db`. `schema.version` says what version records without
 * a meta are of; this database's where nobody says. `ALX_ERR_SCHEMA_MISMATCH`, before anything lands: an insert of a
 * newer version (or a merge of one under `schema.ahead: 'hold'`) — `reason` `'version'` — and a dump of this version
 * under another hash, unless forced — `'hash'`.
 */
export function importJSON(
  db: Database,
  dump: { records: readonly DumpRecord[]; schema?: { version?: number; hash?: string | null } | null },
  options?: ImportOptions,
): Promise<{ mode: 'merge' | 'insert'; records: number }>;
/** A database moved between engines: `copy` (engines and a path; the same node) or `merge` (two open databases; a new node). */
export function migrateStorage(options: {
  from: Engine;
  to: Engine;
  path: string;
  mode?: 'copy';
  batch?: number;
  /** `copyEngine`'s: `'verify'` (the default) hashes every blob as it is copied, `'carry'` copies the bytes as they are. */
  blobs?: 'verify' | 'carry';
}): Promise<{ records: number; pieces: number; copies: number; kv: number; entries: number; blobs: number }>;
export function migrateStorage(options: {
  from: Database;
  to: Database;
  mode: 'merge';
  batch?: number;
}): Promise<{ mode: 'merge'; records: number }>;
export const FORMAT: 1;
