// The `@alexify/syncom/dump` subpath: a database as JSON and back — a backup,
// an import from another database, a move between engines.

import type { AttachmentSource, Database, Engine, Entry, Logger, VersionVector, RecordData } from '../../index.js';

/** A record of a dump: as a snapshot hands it (with its meta, and whether it reads as dead), or the data alone (`meta: false`). */
export interface DumpRecord {
  sid: string;
  data: RecordData;
  meta?: Entry['meta'];
  /** A tombstone's: the scope the record was in, as a snapshot names it. */
  scope?: string;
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

/**
 * The bytes of one attachment of a dump, as the store holds them (compressed where the register says so): they hash
 * to `digest`. `size` and `chunks` are null where this node does not hold them. Read `chunks` before the loop goes on.
 */
export type DumpBlob =
  | { digest: string; size: number; chunks: AsyncIterable<Uint8Array> }
  | { digest: string; size: null; chunks: null };

/** The bytes given for a digest; none where the source does not have them. */
type Given = AttachmentSource | null | undefined;

/**
 * Where an import takes the attachments' bytes from: asked by digest, for those this database lacks alone, or an
 * iterable of `{ digest, chunks }` (`exportBlobs()`), read until it has them all.
 */
export type DumpBlobs =
  | ((digest: string) => Given | Promise<Given>)
  | AsyncIterable<{ digest: string; chunks: Given }>
  | Iterable<{ digest: string; chunks: Given }>;

/** What an import, or a move into an open database, did. */
export interface ImportResult {
  records: number;
  /** The attachments' blobs brought in. */
  blobs: number;
  /** The digests the records name whose bytes are nowhere here: `attachments.get()` asks a peer for them. */
  missing: string[];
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
  /**
   * The bytes of the attachments the records name, stored ahead of the records: bytes that are not their digest's are
   * `ALX_ERR_BLOB_MISMATCH` and land no record. Needs the attachments plugin (`ALX_ERR_PLUGIN_MISSING`). A function is
   * asked for several at once where the store takes a blob in pieces.
   */
  blobs?: DumpBlobs | null;
  /** Stops the import between two pages or amid a blob, with the signal's reason: what landed stays, and the same again goes on from there. */
  signal?: AbortSignal | null;
  /** Told of each blob as it was brought: how many by now, its digest and its size (null where the source did not say). One that throws stops nothing. */
  onProgress?: ((event: { blobs: number; digest: string; size: number | null }) => void) | null;
}

/** The records a page at a time, in sid order. */
export function exportPages(db: Database, options?: ExportOptions): AsyncIterableIterator<DumpRecord[]>;
/** The whole database as one JSON value. */
export function exportJSON(db: Database, options?: ExportOptions): Promise<Dump>;
/**
 * The bytes of the attachments the live records of a dump — or of a page, `{ records }` — name, each digest once.
 * `skip` leaves out what the caller has.
 */
export function exportBlobs(
  db: Database,
  dump: { records: readonly DumpRecord[] },
  options?: { skip?: ((digest: string) => boolean | Promise<boolean>) | null },
): AsyncIterableIterator<DumpBlob>;
/**
 * A dump (or a foreign `{ records: [{ sid, data }] }`) into `db`. `schema.version` says what version records without
 * a meta are of; this database's where nobody says. `ALX_ERR_SCHEMA_MISMATCH`, before anything lands: an insert of a
 * newer version — `reason` `'version'` — and a dump of this version
 * under another hash, unless forced — `'hash'`.
 */
export function importJSON(
  db: Database,
  dump: { records: readonly DumpRecord[]; schema?: { version?: number; hash?: string | null } | null },
  options?: ImportOptions,
): Promise<ImportResult & { mode: 'merge' | 'insert' }>;
/**
 * A database moved between engines, the attachments' bytes with it: `copy` (engines and a path; the same node) or
 * `merge` (two open databases; a new node).
 */
export function migrateStorage(options: {
  from: Engine;
  to: Engine;
  path: string;
  mode?: 'copy';
  batch?: number;
  /** `copyEngine`'s: `'verify'` (the default) hashes every blob as it is copied, `'carry'` copies the bytes as they are. */
  blobs?: 'verify' | 'carry';
  /** `copyEngine`'s: what the copy, and the media it reads and writes, say. */
  logger?: Logger | false | null;
}): Promise<{ records: number; pieces: number; copies: number; kv: number; entries: number; blobs: number }>;
export function migrateStorage(options: {
  from: Database;
  to: Database;
  mode: 'merge';
  batch?: number;
  /** Stops the import between two pages or amid a blob, with the signal's reason: what landed stays, and the same again goes on from there. */
  signal?: AbortSignal | null;
  /** Told of each blob as it was brought: how many by now, its digest and its size (null where the source did not say). One that throws stops nothing. */
  onProgress?: ((event: { blobs: number; digest: string; size: number | null }) => void) | null;
}): Promise<ImportResult & { mode: 'merge' }>;
export const FORMAT: 1;
