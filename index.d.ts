export type JSONSafe = string | number | boolean | null | { readonly [key: string]: JSONSafe } | readonly JSONSafe[];

export interface KeyPair {
  readonly publicKey: string;
  readonly privateKey: string;
}

// The key functions — generateKeys/encrypt/decrypt/loadKeys, the signing
// pair, sign/verify — are the `@alexify/syncom/encryption` and
// `@alexify/syncom/signing` subpaths'; the core keeps the PEM pair shape.

// ---------------------------------------------------------------------------
// Backends (src/backend.js, src/fsi.js, src/fsi.browser.js)

/**
 * The storage backend: five functions over "a directory and a file name".
 * `node:fs` and OPFS are the defaults; `@alexify/syncom/idb`, `@alexify/syncom/memory`
 * and `@alexify/syncom/layered` are more; anything with these functions fits
 * `createDatabase({ fsi })`.
 */
export interface Fsi {
  /** Every file sealed (`atRest(fsi)`): the files engine keeps no unique key's reservation over it. */
  readonly sealed?: boolean;
  read(dir: string, filename: string): Promise<string>;
  /**
   * Creates the directory. `options.mode` is a hint for a backend with file
   * permissions (the private key asks for owner-only); the others ignore it.
   * `options.atomic` asks for the file whole or not at all (a temporary file
   * renamed into place on node:fs); `options.durable` beside it, which
   * `durable: true` adds, syncs the temporary file before the rename and the
   * directory after it.
   */
  write(
    dir: string,
    filename: string,
    content: string,
    options?: { mode?: number; atomic?: boolean; durable?: boolean },
  ): Promise<void>;
  exists(dir: string, filename: string): Promise<boolean>;
  /** A no-op when the file is absent. */
  remove(dir: string, filename: string): Promise<void>;
  /** File names, sorted; an absent directory is an empty listing. */
  list(dir: string): Promise<string[]>;
  /** fsync, where the backend has one; what `createDatabase({ durable: true })` calls after every write. */
  sync?(dir: string, filename: string): Promise<void>;
  /**
   * Exclusive create — rejects with `code: 'EEXIST'` when the file is there; what the directory lock needs outside a
   * browser (a backend without it opens only under `lock: false`).
   */
  create?(dir: string, filename: string, content: string): Promise<void>;
  /** At the end of the file, made when absent; what the op log's journal writes with when present (a file per group without it). */
  append?(dir: string, filename: string, content: string): Promise<void>;
  /** What the process holds for `dir` and below let go of (descriptors held for appends); what a closing database calls. */
  forget?(dir: string): Promise<void>;
  /**
   * The temporary files an atomic write left in `dir` when its process died before the rename, taken out — never
   * this process's own: how many. Asked by a writer's open, under the database's lock; `signal` (its close) stops it
   * between two files, what was taken so far counted.
   */
  sweep?(dir: string, options?: { signal?: AbortSignal | null }): Promise<number>;
}

/** Whether `value` has the five functions of the backend contract. */
export function isFsi(value: unknown): value is Fsi;

/** What a storage engine's medium can do; `createDatabase()` asks nothing a medium lacks. */
export interface EngineCapabilities {
  /** Every write set lands whole or not at all. */
  readonly atomicBatch: boolean;
  /** The engine keeps the record indexes (a native catalog). */
  readonly indexes: boolean;
  /** Another instance over the same database hears its writes. */
  readonly changeStream: boolean;
  /** `kv.create` makes a key exclusively (EEXIST when it is there). */
  readonly exclusiveCreate: boolean;
  /** How one instance holds a database: through a lock key, or the engine's own lease. */
  readonly lock: 'kv' | 'native';
  /** Several instances may open one database at once (read-only followers). */
  readonly shared: boolean;
  /** A blob store for attachments. */
  readonly blobs: boolean;
  /** The log's medium appends a line to a journal (a file per group otherwise). */
  readonly append: boolean;
  /** Every record has an `_id` of the medium's own (MongoDB's ObjectId as hex, a rowid or a counter): never replicated. */
  readonly localId: boolean;
  /**
   * A `uniques` store keeps the unique keys' reservations, and a write set's `uniques` member lands with the rest
   * (false under `atRest()`: a value would be in the clear).
   */
  readonly uniques: boolean;
  /**
   * Several instances write the database at once, each through a slot (`open(path, { slot })`: its own log): a record
   * read answers its `rev`, a write set's row may be based on one and `uniques.claim` a value, and the log store lands
   * a write set with its group (`append(…, { with })`) — ALX_ERR_WRITE_CONFLICT where another writer moved first.
   * MongoDB with `transactions` and `changes`, SQLite, IndexedDB with a channel; false elsewhere, under `atRest()` and
   * over a port.
   */
  readonly concurrent: boolean;
  /**
   * The catalog's rows ride in a write set (`catalog`) and are listed by `catalog.rows({ after, limit })`: several writers keep
   * the rows in step with the records, and an instance opens from them instead of reading every record. Where the
   * engine is `concurrent` (SQLite, MongoDB with `transactions` and `changes`, IndexedDB with a channel); false
   * elsewhere.
   */
  readonly catalogRows: boolean;
}

/** A record's storage id (`_id`): MongoDB's ObjectId as 24 hex, another engine's positive integer; local, never replicated. */
export type LocalId = string | number;

/** A record as an engine stores it: what the record file holds. */
export interface StoredRecord {
  data: unknown;
  meta: Entry['meta'] | null;
  encrypted: boolean;
  timestamp: number;
  block: string | null;
  gen?: number;
  /** A tombstone's collection: its data is empty. */
  type?: string;
}

/** A stored record as a read answers it: with the medium's own id of the record, where `capabilities.localId`. */
export type StoredRecordRead = StoredRecord & {
  _id?: LocalId;
  /** The engine's count of the record's writes (1 at its insert), where it keeps one (`capabilities.concurrent`). */
  rev?: number;
};

/** What `write()` answers: the `_id` of every record the set made, by sid (an empty Map where it made none). */
export interface EngineWriteResult {
  assigned: Map<string, LocalId>;
  /**
   * Where `capabilities.concurrent`: the rev a record the set wrote holds now — of every record it wrote (SQLite),
   * or of the rows that were based on one alone (MongoDB, IndexedDB).
   */
  revs?: Map<string, number>;
}

/** One record of a write set: its stored form (or its text as given), the pieces it makes and drops. */
export interface EngineWriteRecord {
  sid: string;
  /** The record's `_id` as the core knows it: what an engine that does not keep it at hand keeps it by. */
  _id?: LocalId;
  /**
   * The core read the medium for the sid and found no record (one writer's word, of a row that names no `_id`): an
   * engine need not look for the `_id` of a row it would overwrite, and gives the record a new one.
   */
  fresh?: true;
  /** The rev the row was based on, where `capabilities.concurrent` (0: the record must not exist). */
  rev?: number;
  stored?: StoredRecord;
  text?: string;
  pieces?: { put?: ReadonlyArray<readonly [name: string, text: string]>; remove?: readonly string[] };
}

/** A write set: landed whole where `capabilities.atomicBatch`, in order otherwise — kv puts, records, removals, copies, kv removals. */
export interface EngineWriteSet {
  records?: readonly EngineWriteRecord[];
  /**
   * The records removed, by sid — or, where `capabilities.concurrent`, `[sid, rev]`: removed only at the rev it was
   * judged at, another rev (or no record, where one was judged) failing the set with `ALX_ERR_WRITE_CONFLICT`.
   */
  remove?: ReadonlyArray<string | readonly [sid: string, rev: number]>;
  kv?: {
    put?: ReadonlyArray<
      readonly [ns: string, key: string, value: string, options?: { atomic?: boolean; mode?: number }]
    >;
    remove?: ReadonlyArray<readonly [ns: string, key: string]>;
  };
  copies?: {
    put?: ReadonlyArray<readonly [tag: string, sid: string, text: string]>;
    remove?: ReadonlyArray<readonly [tag: string, sid: string]>;
  };
  /**
   * The catalog's rows, where `capabilities.catalogRows`: removed, then put, with the records of the set. A row put
   * for a record the set MAKES takes the `_id` the engine gives the record; one that names a `rev` lands only where
   * the record is at that rev now — skipped otherwise, never a conflict.
   */
  catalog?: {
    put?: ReadonlyArray<readonly [sid: string, row: object] | readonly [sid: string, row: object, rev: number]>;
    remove?: readonly string[];
  };
  /** The unique keys' reservations, where `capabilities.uniques`: dropped, removed, then put. */
  uniques?: {
    /** Every reservation of the key. */
    drop?: ReadonlyArray<readonly [entity: string, key: string]>;
    /**
     * The reservation of a value; an absent one is nothing. With the holder it judged as a fourth cell, the
     * reservation goes only where it still names that sid.
     */
    remove?: ReadonlyArray<
      | readonly [entity: string, key: string, value: string]
      | readonly [entity: string, key: string, value: string, sid: string]
    >;
    /** The value's holder, over whatever held it. */
    put?: ReadonlyArray<readonly [entity: string, key: string, value: string, sid: string]>;
    /** Where `capabilities.concurrent`: the holder only where nobody or this sid holds it; another fails the set. */
    claim?: ReadonlyArray<readonly [entity: string, key: string, value: string, sid: string]>;
  };
}

/** A unique key's reservations, `(entity, key, value)` → the sid that holds the value; written by a write set alone. */
export interface EngineUniques {
  get(entity: string, key: string, value: string): Promise<string | null>;
  /** The key's `[value, sid]` pairs after `after`, at most `limit`, in the medium's order of the values. */
  list(
    entity: string,
    key: string,
    options?: { after?: string | null; limit?: number },
  ): Promise<Array<[value: string, sid: string]>>;
  /** How many reservations the database holds, of every key: what `db.stats().uniques.reservations` is counted by. */
  count(): Promise<number>;
}

/** Who held a lock, as it named itself: its process, host, since when (ms) and its lease's length (ms). */
export interface LockHolder {
  readonly pid: number;
  readonly host: string | null;
  readonly since: number | null;
  readonly ttl: number | null;
}

/**
 * A lease held on a database: `release()` lets it go; `gen` its generation where the engine counts them
 * (MongoDB: one up at every takeover — every document the holder writes carries it, and none of an older lease
 * is ever written over a newer one's).
 */
export interface EngineLease {
  release(): Promise<void>;
  readonly gen?: number;
  /** Who held the lease before this take, where it lapsed without being let go of (a takeover); `null` otherwise. */
  readonly replaced?: LockHolder | null;
  /** When the lease lapses unless renewed, on this clock; `null` once let go or lost. Absent where the engine does not say. */
  readonly expiresAt?: number | null;
  /**
   * The lease's life, where the engine tells it: every renewal (`renewed`), and the first failed one of a run
   * (`late`, with the error — retried every `poll` ms while two thirds of `staleAfter` are left, then lost
   * through `onLost`). Returns the unsubscribe. Over a port the events cross as they happen; `expiresAt` is then the
   * served side's, on its clock.
   */
  subscribe?(listener: (event: { state: 'renewed' | 'late'; error?: Error }) => void): () => void;
}

/**
 * Who holds a named lock, as the medium knows it: the engine's own word (`EngineMutex.holder`: MongoDB's
 * `{ name, owner, gen }`), or `{ name, id }` of a lock held in the `locks` kv namespace. Opaque to the core, which
 * hands a slot's to `engine.open(path, { slot, holder })`.
 */
export interface EngineHolder {
  readonly name: string;
  readonly [field: string]: unknown;
}

/** A named lock an engine holds (`EngineDb.mutex`). */
export interface EngineMutex {
  /** The generation of the lock's document: above every one before — one up, or the server's clock in ms where that is more. */
  readonly token: number;
  /** Who holds the name, for a handle opened as its holder (`engine.open(path, { slot, holder })`). */
  readonly holder?: EngineHolder;
  /** Who held the name before this take, where it lapsed without being let go of; `null` otherwise. */
  readonly replaced?: LockHolder | null;
  /** When the lease lapses unless renewed, on this clock; `null` once let go or lost. */
  readonly expiresAt?: number | null;
  /** The lease's life, as `EngineLease.subscribe`. */
  subscribe?(listener: (event: { state: 'renewed' | 'late'; error?: Error }) => void): () => void;
  release(): Promise<void>;
}

/**
 * What a published copy says of itself. A caller of the door (`db.blobs.publication.publish`) says a register's
 * `type` and `encoding`; the door decides the rest and hands a store all four: the type where it is a media type
 * (an octet-stream otherwise), `disposition: 'attachment'` for whatever a browser may not show under the
 * application's URL (anything but a raster image, audio and video), and the `variant` that names the copy.
 */
export interface BlobCopyWords {
  type?: string;
  encoding?: 'gzip' | 'deflate';
  disposition?: 'attachment';
  /** `''` for bytes to download that say nothing else; else 16 hex digits of the SHA-256 of what the copy says. */
  variant?: string;
}

/** A published copy: its blob, and the variant of what it says. */
export interface BlobCopy {
  digest: string;
  variant: string;
}

/**
 * The published copies of a keyspace's blobs: a blob a reader fetches with no signature, as a copy of its own that
 * says what a browser needs — what a keyspace over a bucket has where its store was given `publicUrl`, and no other.
 * A copy is named by its blob and by the variant of what it says, so two registers that name the same bytes as two
 * types read two copies. Behind the door of `blobsEngine()` a digest, a variant and the words are checked before a
 * store is asked.
 */
export interface BlobPublication {
  /** Which attachments are public where no rule says: every one (`'all'`), or those marked `access: 'public'`. No other word. */
  readonly access: 'all' | 'marked';
  /** The URL of the copy (`variant`: `''` by default): no request, and no word on whether the copy is there. */
  url(digest: string, variant?: string): string;
  /**
   * The copy made, or made again, saying `words` — at the door a register's `type` and `encoding` (anything else is
   * `ALX_ERR_INVALID_ARGUMENT`), behind it what the door decided: a type a browser may not show is published as
   * bytes to download, unless the store's `publicTypes` name it. Null where the keyspace holds no such blob.
   */
  publish(digest: string, words?: BlobCopyWords): Promise<{ url: string } | null>;
  /** That copy removed; the blob and its other copies stay. */
  unpublish(digest: string, variant?: string): Promise<void>;
  /** Whether that copy is there: remembered for a few minutes once it was seen or made. */
  published(digest: string, variant?: string): Promise<boolean>;
  /** The copies there are. */
  list(): Promise<BlobCopy[]>;
}

/**
 * URLs a peer may PUT a blob to and GET one from, the bytes never passing through this node: what a keyspace over a
 * bucket has where its store was given a presigner (`s3Blobs({ presigner })`), and no other.
 */
export interface BlobPresign {
  /**
   * A URL for one upload of exactly `length` bytes that hash to `digest`, good for `expiresIn` seconds, and the
   * headers the uploader must send as they were signed.
   */
  put(
    digest: string,
    options: { length: number; expiresIn: number },
  ): Promise<{ url: string; method: string; headers: Record<string, string> }>;
  /** A URL the blob is read from, good for `expiresIn` seconds; `type`, `encoding` and `disposition` are what the response says. */
  get(
    digest: string,
    options: { expiresIn: number; type?: string; encoding?: string; disposition?: string },
  ): Promise<{ url: string }>;
  /**
   * What lies under the digest: its size and — where the service kept one of the whole — its SHA-256 as hex; null
   * where nothing does. A store may remember what it found for a while (`s3Blobs`: five minutes, forgotten with
   * the blob); `fresh: true` asks it of the service now.
   */
  check(digest: string, options?: { fresh?: boolean }): Promise<{ size: number; sha256: string | null } | null>;
}

/** The bounds of a blob's read, a slice's: `start` 0 and `end` the blob's size by default, in whole bytes. */
export interface BlobRange {
  start?: number;
  end?: number;
}

/** What a blob's `read` answers: the size of the WHOLE blob, and the bytes of the range as they come. */
export interface BlobReading {
  readonly size: number;
  /** Each chunk the reader's own. */
  readonly chunks: AsyncIterable<Uint8Array>;
}

/**
 * A blob being written in pieces. No reader sees any of it until `commit(digest)` names it, whole; `abort()` leaves
 * no trace, and resolves however often it is called. A `write` or a `commit` on a session that was committed or
 * aborted is a `TypeError`; so is a commit under another digest than the session was opened for. A commit that
 * rejects leaves nothing: behind `blobsEngine()` a store's session is asked to `abort()` once after it.
 */
export interface BlobSession {
  /** The chunk is the caller's again once this resolved. */
  write(chunk: Uint8Array): Promise<void>;
  commit(digest: string): Promise<void>;
  abort(): Promise<void>;
}

/**
 * The blobs of one database — attachments' bytes by their SHA-256 (hex): a copy in, a copy out. An engine's own
 * (`EngineDb.blobs`), or a keyspace of a store of their own (`@alexify/syncom/blobs`).
 *
 * `maxBytes`, `size`, `read`, `write` and `collect` are the stream members: a keyspace has all of them or none, and
 * one that has them passes a blob on without holding it whole. A keyspace never hashes what it is given — under
 * encryption at rest it holds ciphertext — so whoever writes a stream checks it against its digest.
 */
export interface Blobs {
  get(digest: string): Promise<Uint8Array | null>;
  has(digest: string): Promise<boolean>;
  /** Every digest held, in order. */
  list(): Promise<string[]>;
  /** Whole or not at all; the same bytes again are the same blob, and a store may leave a digest it holds as it is. */
  put(digest: string, bytes: Uint8Array): Promise<void>;
  /** A digest that is not there is removed already. */
  remove(digest: string): Promise<void>;
  /**
   * Many blobs removed in as few asks as the keyspace has for it — a bucket takes a thousand keys a request — where
   * it has a way: optional, and what a sweep calls where it is there. The blobs ALONE: a keyspace that keeps
   * published copies takes a blob's with it in `remove`, never here (a sweep takes back the copies it listed).
   */
  removeMany?(digests: string[]): Promise<void>;
  /** How large one blob may be through `write`, in bytes. */
  readonly maxBytes?: number;
  /** The blob's bytes, or `null` where it is not there. */
  size?(digest: string): Promise<number | null>;
  /** The bytes of `[start, end)`, or `null` where the blob is not there: an end past the size is the size. */
  read?(digest: string, range?: BlobRange): Promise<BlobReading | null>;
  /** URLs for a peer's own upload and download, where the keyspace signs them. */
  readonly presign?: BlobPresign;
  /** The published copies of its blobs, where the keyspace keeps them. */
  readonly publication?: BlobPublication;
  /** A session. `length` is a hint of what is coming; `digest`, where said, is a promise — the session commits under it or not at all. */
  write?(options?: { digest?: string; length?: number }): Promise<BlobSession>;
  /** Takes away the sessions nobody finished that began more than `olderThan` ms ago (a day by default); how many. */
  collect?(options?: { olderThan?: number }): Promise<number>;
}

/** A database as an engine opens it: a set of stores over one `path`. */
export interface EngineDb {
  readonly path: string;
  readonly capabilities: EngineCapabilities;
  /**
   * The engine's own lease on the database, where `capabilities.lock` is `'native'`: held while renewed on the
   * server's clock, `ALX_ERR_LOCKED` while another instance holds it; `onLost` hears once when it goes to another
   * instance. A write set, a log group, a seal, the index or a kv put of a lease another instance took since
   * rejects with `ALX_ERR_LEASE_LOST`.
   */
  lock?(options: LockOptions & { onLost?: (error: Error) => void }): Promise<EngineLease>;
  /** Where `capabilities.uniques`: the unique keys' reservations. */
  readonly uniques?: EngineUniques;
  /**
   * A named lock the engine holds itself (MongoDB: a lease over `{ p, name }` on the server's clock): `token` its
   * generation, above every one before — the fencing token `db.locks` hands out. `ALX_ERR_LOCKED` (with `lock`) while
   * another instance holds it; `onLost` hears `ALX_ERR_LOCK_LOST` once. No fence on the engine's own documents — the
   * lock guards the application's work — but for a slot's handle, opened with the lock's `holder`. Without it,
   * `db.locks` holds a name in the `locks` kv namespace. Those who wait for a name stand in line, first come first
   * served among the instances; `queue: false` asks past the line (a slot of several writers: tried, never waited
   * for in turn). `maxPoll` (ms) lets a wait that may last for good ask twice as far apart each time, from `poll`
   * up to it.
   */
  mutex?(
    name: string,
    options?: LockOptions & { onLost?: (error: Error) => void; queue?: boolean; maxPoll?: number },
  ): Promise<EngineMutex>;
  /**
   * What is leased of the database now, read and never taken (an engine that holds leases itself): whether the
   * database's lease is a live holder's, and the live named locks whose name begins with `prefix`.
   */
  held?(prefix?: string): Promise<{ lock: boolean; names: string[] }>;
  /**
   * The catalog's rows kept by a native engine — as they are (memory, IndexedDB) or a row at a time (SQLite: `changed`
   * the sids put since the last save, `null` a row removed; `whole` when the store holds none of this catalog's rows and
   * `all()` is every row); the core saves to `kv` otherwise.
   */
  readonly catalog?: {
    load(): Promise<{ indexes: unknown; stamp: unknown; rows: unknown } | null>;
    save(
      indexes: unknown,
      stamp: unknown,
      rows: { all(): Array<[string, unknown]>; changed: Map<string, unknown>; whole: boolean },
    ): Promise<void>;
    /**
     * Where `capabilities.catalogRows`: the rows the store holds, whatever its head says (`indexes`, or null), by
     * sid — `limit` of them after `after` (every row by default); `next` the sid the next page goes on after, or null
     * at the end (a row that does not parse is left out of a page, never out of its count).
     */
    rows?(options?: {
      after?: string | null;
      limit?: number;
    }): Promise<{ indexes: unknown; rows: Array<[sid: string, row: unknown]>; next?: string | null }>;
  };
  /**
   * What another instance wrote over the same database, where `capabilities.changeStream` — `{ records: sids }`
   * per message (IndexedDB: `{ log: [first, last] }` for a log group too), never this instance's own; what a
   * follower (`readOnly`) hears. `{ error }` once when the stream ends — an error, a close — and the subscription
   * with it: the follower subscribes again and reads every record again (`ALX_ERR_FOLLOW_LOST`).
   */
  readonly changes?: {
    subscribe(
      listener: (message: { p: string; records?: string[]; log?: [number, number]; error?: Error }) => void,
    ): () => void;
  };
  /** The files engine's backend; absent on a native engine. */
  readonly fsi?: Fsi;
  /** Small named texts beside the records, by namespace (`''` the root) and key. */
  readonly kv: {
    get(ns: string, key: string): Promise<string | null>;
    has(ns: string, key: string): Promise<boolean>;
    /**
     * The keys of a namespace, sorted; an absent namespace is empty. `prefix`: the keys that begin with it — a hint an
     * engine may take as a range of its index (a named lock's tickets among every name's); a caller filters as well.
     */
    list(ns: string, options?: { prefix?: string }): Promise<string[]>;
    put(ns: string, key: string, value: string, options?: { atomic?: boolean; mode?: number }): Promise<void>;
    remove(ns: string, key: string): Promise<void>;
    /** Exclusive — rejects with `code: 'EEXIST'` when the key is there; present when `capabilities.exclusiveCreate`. */
    create?(ns: string, key: string, value: string): Promise<void>;
  };
  readonly records: {
    /** The stored record, or null; one that does not parse rejects with `ALX_ERR_INTEGRITY` (`reason: 'unreadable'`). */
    get(sid: string): Promise<StoredRecordRead | null>;
    /** The record's text as the medium holds it, or null. */
    raw(sid: string): Promise<string | null>;
    has(sid: string): Promise<boolean>;
    getMany(sids: readonly string[]): Promise<Map<string, StoredRecordRead>>;
    /** Every record sid the medium holds — tombstones included — in sid order, after `after`, at most `limit`. */
    sids(options?: { after?: string | null; limit?: number }): Promise<string[]>;
  };
  /** The runs of a large block beside its record, by the name the record's meta holds. */
  readonly pieces: {
    get(sid: string, name: string): Promise<string | null>;
    /** The pieces named, by name, in one call — the absent left out. */
    getMany(sid: string, names: readonly string[]): Promise<Map<string, string>>;
    remove(sid: string, name: string): Promise<void>;
  };
  /** A tag's copies of records, by tag and sid. */
  readonly copies: {
    get(tag: string, sid: string): Promise<string | null>;
    has(tag: string, sid: string): Promise<boolean>;
    sids(tag: string): Promise<string[]>;
    put(tag: string, sid: string, text: string): Promise<void>;
    remove(tag: string, sid: string): Promise<void>;
    drop(tag: string): Promise<void>;
  };
  /** Attachments' bytes by their SHA-256 (hex), where `capabilities.blobs`: a copy in, a copy out. */
  readonly blobs?: Blobs;
  /** The op log's medium — what `OpLog` writes its groups, segments and index through; its shape is the store's (src/files/journal.js). */
  readonly log: object;
  /** Lands the set; answers the `_id`s of the records it made (`assigned`: by sid; empty where it made none). */
  write(batch: EngineWriteSet): Promise<EngineWriteResult>;
  /** Optional: the room, in bytes — what the medium can say (`db.quota()` asks it). */
  estimate?(): Promise<{ usage: number | null; quota: number | null }>;
  /**
   * Optional: the temporary files a crash left of the medium's own writes, taken out — how many. The files engine's
   * over a backend with `sweep`; `createDatabase()` calls it once, in the background, when it holds the lock, and its
   * close stops it (`signal`) before it lets the lock go.
   */
  sweep?(options?: { signal?: AbortSignal | null }): Promise<number>;
  close(): Promise<void>;
}

/** A storage engine: a factory of databases, one object shared by every database that opens through it. */
export interface Engine {
  readonly name: string;
  readonly capabilities: EngineCapabilities;
  /** The files engine's backend; absent on a native engine. */
  readonly fsi?: Fsi;
  /**
   * `slot`: where `capabilities.concurrent`, a handle whose op log is the slot's own (several writers). `holder`: who
   * holds the slot's lock — every write of the handle lands only while the medium still knows that holder, and
   * rejects with `ALX_ERR_LEASE_LOST` (`slot`) once the slot is another instance's.
   */
  open(
    path: string,
    options?: { logger?: unknown; durable?: boolean; slot?: string | null; holder?: EngineHolder | null },
  ): Promise<EngineDb>;
  /** Every store of the database at `path`, gone. */
  remove(path: string): Promise<void>;
  close?(): Promise<void>;
}

/** Whether `value` is an engine: `open()`, `remove()`, a `name` and `capabilities`. */
export function isEngine(value: unknown): value is Engine;

/** The engine every fsi becomes: today's layout byte for byte; `createDatabase({ fsi })` opens through it. */
export function filesEngine(fsi: Fsi): Engine;

/** A backend in memory — shared by every storage opened over it, gone with the process. */

// The platform's own backend, as functions.
export function read(dir: string, filename: string): Promise<string>;
export function write(dir: string, filename: string, content: string): Promise<void>;
export function exists(dir: string, filename: string): Promise<boolean>;
export function remove(dir: string, filename: string): Promise<void>;
export function list(dir: string): Promise<string[]>;
/**
 * The platform's own backend whole — node:fs here, with the four an adapter may add: `sync` (what `durable` calls),
 * `create` (the lock's exclusive create), `append` (the journal's), `forget` (a close's). What a backend built by
 * hand starts from (`{ ...defaultFsi, sync: spy }`, `layered([defaultFsi, …])`, `atRest(defaultFsi, …)`), frozen.
 */
export const defaultFsi: Readonly<Fsi & Required<Pick<Fsi, 'sync' | 'create' | 'append' | 'forget'>>>;

// ---------------------------------------------------------------------------
// Replication model (src/ops.js, src/vector.js, src/log.js)

/** `[ts, origin]` — a millisecond stamp with the node id as the tie-break. */
export type ClockStamp = readonly [number, string];

/** The highest per-origin sequence number a node has applied. */
export type VersionVector = { readonly [origin: string]: number };

/** What proves that a stream went as far as an op: the op's header as signed (`[version, origin, seq, …]`) and its signature. */
export type StreamProof = readonly [header: readonly unknown[], sig: string];

export type SyncOpType =
  | 'write'
  | 'set'
  | 'inc'
  | 'unset'
  | 'version'
  | 'add'
  | 'remove'
  | 'splice'
  | 'assign'
  | 'move'
  | 'mark'
  | 'tree'
  | 'delete'
  | 'merge'
  | 'advance'
  | 'purge';

/** What a `remove` carries per element: the element and, per origin, the newest add ts the remover had observed. */
export type SetRemoval = readonly [element: unknown, tags: { readonly [origin: string]: number }];

/**
 * What a `splice` carries: the ranges to cut (`[run, offset, length]`), and
 * either the anchor of a new run (`at`: `^` the head, `>e`/`<e` the right or
 * left child of element `e`) or the run of the writer to extend (`run`,
 * `from`). `content` names the kind — a string for a text, an array for a
 * list — and is empty when the op only cuts. What is the op's own origin's
 * is named without it: a run (`ts:origin`) by its stamp, a number; an
 * element (`ts:offset:origin`) as `ts:offset`.
 */
export interface SplicePayload {
  cut?: readonly (readonly [run: string | number, offset: number, length: number])[];
  at?: string;
  run?: string | number;
  from?: number;
  content: string | readonly unknown[];
  /** The markers of the embed slots (U+FFFC) the content holds, each at its offset. */
  vals?: readonly (readonly [offset: number, marker: unknown])[];
}

/** What an `assign` carries: a list element (or a text's embed slot, `k: 't'`) by name and its new value. */
export interface AssignPayload {
  elem: string;
  value: unknown;
  k?: 't';
}

/**
 * What a `move` carries: the element, the slot it showed at (cut), the
 * anchor of its new one-element position run, and its value for that run.
 */
export interface MovePayload {
  elem: string;
  cut: readonly [run: string | number, offset: number, length: 1];
  at: string;
  value: unknown;
}

/** How a style behaves under text typed at its edges. */
export type MarkExpand = 'before' | 'after' | 'both' | 'none';

/**
 * What a `mark` carries: the anchors of the range — an element and a side
 * (`<e`, `>e`), the head `^` or the end `$` — the style's name and value
 * (`null` removes it), `many` for a mark that stacks; or `off`, the id of a
 * mark to switch off.
 */
export interface MarkPayload {
  start?: string;
  end?: string;
  key?: string;
  value?: unknown;
  many?: true;
  off?: string | number;
}

/**
 * What a `tree` op carries: the node, its new parent (`null`: a root,
 * `'$trash'`: removed) and its place among the siblings — a fractional
 * index (`@alexify/syncom/order`), ties broken by stamp.
 */
export interface TreePayload {
  node: string;
  parent: string | null;
  fi: string;
}

/** A node of a tree field as it reads: its id, its children in order, and its data — the fields under `<field>/<id>/…` — when it has some. */
export interface TreeNode {
  id: string;
  children: TreeNode[];
  data?: Record<string, unknown>;
}

/**
 * A tree field's block (src/tree/moves.js): per node the moves made of it, each
 * `[ts, origin, parent, fi]`, in stamp order. The field reads as the fold of
 * every move in stamp order, a move that would put a node under itself
 * skipped (Kleppmann et al., 2021).
 */
export interface TreeBlock {
  k: 'tree';
  /** The newest stamp the block holds. */
  ts: number;
  moves: { [node: string]: readonly (readonly [ts: number, origin: string, parent: string | null, fi: string])[] };
}

/** Which side of its slot a cursor keeps to. */
export type CursorSide = 'before' | 'after';

/** Where a cursor is now and which side it keeps to. */
export interface CursorPosition {
  index: number;
  side: CursorSide;
}

/**
 * One op of a delta (Quill's form): `retain` moves on — with `attributes`,
 * marks over what it retains (`null` removes one; `embed` sets the slot's
 * marker) — `insert` splices text in, or an embed slot as `{ embed: marker }`,
 * `delete` cuts.
 */
export type DeltaOp =
  | { retain: number; attributes?: { [name: string]: unknown } }
  | { insert: string | { embed: BlockMarker | null }; attributes?: { [name: string]: unknown } }
  | { delete: number };

/** What `observe()` calls: the record's changes of one turn, and the `transaction` event they came in. */
export type Observer = (changes: RecordChange[], event: TransactionEvent) => void | Promise<void>;

/** A text's styles over a run: per name the winning value, a `many` name listing every mark. */
export type TextMarks = { [name: string]: unknown | readonly { id: string; value: unknown }[] };

/**
 * What a text's embed slot (U+FFFC) holds: a block marker (`isEmbed:
 * false` — a paragraph, a heading, a list item under its `parents`), or an
 * inline embed (`true` — an image, a mention), each with its `attrs`.
 */
export interface BlockMarker {
  type: string;
  parents: readonly string[];
  attrs: { [name: string]: unknown };
  isEmbed: boolean;
}

/**
 * What `spans()` reads: a run of equal style, an embed under the marks of
 * its place (`value` null for a slot without a marker), or a block marker.
 */
export type TextSpan =
  | { type: 'text'; text: string; marks: TextMarks }
  | { type: 'embed'; value: BlockMarker | null; marks: TextMarks }
  | { type: 'block'; value: BlockMarker };

/** A block of a text, as `blocks()` reads it: the marker's index and fields, and the spans up to the next marker; text before the first marker has `index` and `type` null. */
export interface TextBlock {
  index: number | null;
  type: string | null;
  parents: readonly string[];
  attrs: { [name: string]: unknown };
  spans: TextSpan[];
}

/**
 * A list or text field's block (src/text/sequence.js): the runs by key
 * (`ts:origin`) as `[anchor, content, element?]`, with content run-length
 * encoded — present items (a string or an array) alternating with gap
 * lengths (tombstones); pending cuts and extensions; a movable list's
 * position and value registers; a text's marks.
 */
export interface SequenceBlock {
  k: 'l' | 't';
  /** The newest stamp the block holds. */
  ts: number;
  runs: {
    [run: string]: readonly [at: string, content: readonly (string | number | readonly unknown[])[], elem?: string];
  };
  cuts?: { [run: string]: readonly (readonly [offset: number, length: number])[] };
  ext?: { [run: string]: readonly (readonly [from: number, content: string | readonly unknown[]])[] };
  pos?: { [elem: string]: readonly [ts: number, origin: string, run: string] };
  vals?: { [elem: string]: readonly [ts: number, origin: string, value: unknown] };
  marks?: { [mark: string]: readonly [start: string, end: string, key: string, value: unknown, flags: number] };
}

export interface SyncOp {
  origin: string;
  seq: number;
  ts: number;
  type: SyncOpType;
  /** The record; absent only on `advance`. */
  sid?: string;
  scope?: string;
  /** `advance`: the vector a joined snapshot covered. */
  vector?: VersionVector;
  /** `advance`: what proves each stream of `vector` that far; on the op of the node that wrote it alone. */
  proofs?: StreamProof[];
  /** `merge`/`advance`: the node whose snapshot this came from. */
  from?: string;
  /** `write`/`set`: the fields; `version`: the registers a migration wrote; `merge`: the joined entry's data. */
  data?: Record<string, unknown>;
  /** `merge`: the joined entry's metadata. */
  meta?: EntryMeta;
  /** `inc`, `add`, `remove`: the field. */
  key?: string;
  /** `inc`: the amount added; `add`: the elements; `remove`: the elements with the tags the remover observed; `unset`, `version`: the names removed. */
  value?:
    | number
    | readonly unknown[]
    | readonly SetRemoval[]
    | SplicePayload
    | AssignPayload
    | MovePayload
    | MarkPayload
    | TreePayload;
  /**
   * The schema version of the node that made it; absent without a schema, and on `merge`/`advance`. On a `write`
   * and a `version` it is the version the record is of from the op's stamp on (the newest stamp of the two kinds
   * decides: `EntryMeta.v`).
   */
  v?: number;
  /** Who made it — `createDatabase({ actor })` or the write's own; a claim the origin signed, not a proof of identity. Absent on `merge`/`advance`. */
  actor?: string;
  /** The origin's Ed25519 signature over the header and `digest` (base64url); absent under `sync.signatures: false`, without the signing plugin and on ops of older peers. */
  sig?: string;
  /** SHA-256 of the payload (`data`, `meta`, `key`, `value`, `vector`) in canonical JSON, salted with `nonce`; stays after a purge scrubbed the payload. */
  digest?: string;
  /** The digest's salt; scrubbed with the payload. */
  nonce?: string;
  /** The message of the transaction (or patch batch) the op was made in, at most 1 024 characters; in the signed header. */
  msg?: string;
  /** The payload was scrubbed — by a purge, a `beforeSend` that said no, an `authorizeWrite` that refused: the op is a no-op wherever it lands. */
  scrubbed?: true;
  /**
   * The scrub was a rule's — a `beforeSend` that said no, a host's `authorizeWrite` that refused, a record outside the
   * pusher's scopes (slot 20 `2` on the wire, beside `scrubbed`): applied nowhere, a purge included, where a purge's
   * own scrub still purges.
   */
  withheld?: true;
  /**
   * The fingerprint (SHA-256 of the header, hex) of the op before it in its
   * stream — `origin@scope`, or the `@~` stream of `merge`/`advance`; absent
   * on a stream's first op and where the writer holds no op before it. In
   * the signed header.
   */
  prev?: string;
}

export interface EntryMeta {
  clock: { [field: string]: ClockStamp };
  base: ClockStamp | null;
  deleted: ClockStamp | null;
  counters: { [field: string]: { [origin: string]: readonly [number, number, number] } };
  /**
   * An observed-remove set per field: per element (its JSON text), per origin,
   * the ts of that origin's newest `add` and the newest add ts a `remove` had
   * observed (0 = none); the element is live for the origin while the first
   * is the greater.
   */
  sets: { [field: string]: { [elementKey: string]: { [origin: string]: readonly [number, number] } } };
  /** A field of a plugin's kind — a list or a text (SequenceBlock), a tree (TreeBlock) — by field; `k` names the kind, `ts` the newest stamp the block holds. */
  blocks: { [field: string]: SequenceBlock | TreeBlock };
  /**
   * The schema version the record is of: what the newest `write` or `version` op said (a `version` op is a
   * migration's — and a `set` that made the record, made as one); absent where none said one, read as 1.
   */
  v?: number;
  /** The stamp of the op that decided `v`: last writer wins, whatever order the ops arrived in. Present with `v`. */
  vs?: ClockStamp;
  /** The stamp of a `purge`: the record is gone for good, whatever lands later. */
  purged?: ClockStamp | null;
}

export interface Entry {
  data: Record<string, unknown>;
  meta: EntryMeta;
}

export interface ApplyResult {
  entry: Entry;
  changed: boolean;
  delta: Record<string, unknown>;
  rejected: Refusal[];
  /** What the reading shows of the op, in the write API's terms and the reading's indices. */
  changes: Change[];
}

/**
 * What the reading shows of an op — in the write API's terms and the
 * reading's indices, as the op was applied: a register's `put`, a counter's
 * `inc`, a set's `add`/`remove`, a list's or text's `splice` (the cuts in the
 * indices before the op, last first, the insert in the indices after),
 * `setAt`, `move`, a mark over the indices its anchors fall at, a tree's
 * moves (the node, its parent, the sibling before it) and removals; a field
 * changed another way — reset by a whole-record write, outranked by another
 * kind, pruned under a prefix, joined from a snapshot — as a `reset` with its
 * value, or an `unset`; a record gone as `delete` or `purge`. Applied to the
 * reading before the op, in order, they give the reading after.
 */
export type Change =
  | { action: 'put'; field: string; value: unknown }
  | { action: 'unset'; field: string }
  | { action: 'reset'; field: string; kind: FieldKind; value: unknown }
  | { action: 'inc'; field: string; value: number }
  | { action: 'add'; field: string; elements: unknown[] }
  | { action: 'remove'; field: string; elements: unknown[] }
  | {
      action: 'splice';
      field: string;
      index: number;
      count: number;
      content?: string | unknown[];
      vals?: readonly (readonly [offset: number, marker: unknown])[];
    }
  | { action: 'setAt'; field: string; index: number; value: unknown }
  | { action: 'move'; field: string; from: number; to: number }
  | {
      action: 'mark';
      field: string;
      start: number;
      end: number;
      name: string;
      value: unknown;
      markId: string;
      many?: true;
    }
  | { action: 'unmarkById'; field: string; markId: string; start: number; end: number; name: string }
  | { action: 'treeMove'; field: string; node: string; parent: string | null; after: string | null }
  | { action: 'treeRemove'; field: string; node: string }
  | { action: 'delete'; data?: RecordData }
  /** `type`: the collection the record was of, where it was alive — its row goes with the purge. */
  | { action: 'purge'; type?: string };

/** A change tagged with the record it is of. */
export type RecordChange = Change & { sid: string };

/**
 * One turn's worth of ops announced as a whole — a local write, a
 * `transact()`, a peer's page, a joined snapshot — once durable: `local`
 * whether the ops are this node's own, `via` the peer they came from or
 * through, `source` and `message` the transaction's, every change tagged
 * by its record, `ts` the last op's stamp.
 */
export interface TransactionEvent {
  local: boolean;
  via: PeerRef | null;
  source: unknown;
  message: string | null;
  ops: SyncOp[];
  changes: RecordChange[];
  ts: number;
  /** The log position of the turn's last op: where a reader that follows the turns resumes from (`log.since`). */
  eventId: string;
}

/** What a field is, once written: a register (last writer wins), a counter (`inc`), a set (`add`/`remove`), a list, a text or a tree. */
export type FieldKind = 'register' | 'counter' | 'set' | 'list' | 'text' | 'tree';
/**
 * Why a field of an op was refused: another kind holds the field; work past
 * a bound of a list or text field, a tree field's moves past `MAX_MOVES`, a
 * counter's sum past the safe range or a record's paths past `MAX_PATHS`
 * (`'bound'`); a payload the engine does not admit (`'malformed'` — a
 * TypeError on the local path).
 */
export type RefusalReason = FieldKind | 'bound' | 'malformed' | 'kind';
/** One refused field: for `'bound'`, which bound (`detail`), the count and the limit; for `'kind'`, the plugin the op needed (`kind`). */
export interface Refusal {
  field: string | null;
  reason: RefusalReason;
  kind?: string;
  detail?: 'pending' | 'run' | 'field' | 'moves' | 'counter' | 'paths';
  count?: number;
  max?: number;
}

/**
 * The codes a SyncomError carries — one constant per thing that can go
 * wrong at run time, documented under each operation in the API reference.
 */
export type SyncomErrorCode =
  | 'ALX_ERR_CLOSED'
  | 'ALX_ERR_CLOSE_FAILED'
  | 'ALX_ERR_ABORTED'
  | 'ALX_ERR_REPAIRED'
  | 'ALX_ERR_IN_HOOK'
  | 'ALX_ERR_IN_TRANSACTION'
  | 'ALX_ERR_PIPELINE_FAILED'
  | 'ALX_ERR_REPLICATION_FAILED'
  | 'ALX_ERR_SYNC_FAILED'
  | 'ALX_ERR_NOT_FOUND'
  | 'ALX_ERR_EXISTS'
  | 'ALX_ERR_FIELD_KIND'
  | 'ALX_ERR_OUT_OF_RANGE'
  | 'ALX_ERR_CYCLE'
  | 'ALX_ERR_SURROGATE'
  | 'ALX_ERR_STALE'
  | 'ALX_ERR_HISTORY_GONE'
  | 'ALX_ERR_TAG_EXISTS'
  | 'ALX_ERR_TAG_NOT_FOUND'
  | 'ALX_ERR_BRANCH_EXISTS'
  | 'ALX_ERR_ENCRYPTED'
  | 'ALX_ERR_INTEGRITY'
  | 'ALX_ERR_CORRUPT'
  | 'ALX_ERR_DOWNGRADE'
  | 'ALX_ERR_LOCKED'
  | 'ALX_ERR_READ_ONLY'
  | 'ALX_ERR_LEASE_LOST'
  | 'ALX_ERR_LOCK_LOST'
  | 'ALX_ERR_WRITE_CONFLICT'
  | 'ALX_ERR_NOT_LEADER'
  | 'ALX_ERR_LEADER_LOST'
  | 'ALX_ERR_CALL_UNKNOWN'
  | 'ALX_ERR_PROMOTE_FAILED'
  | 'ALX_ERR_BLOB_NOT_FOUND'
  | 'ALX_ERR_BLOB_UPLOAD_FAILED'
  | 'ALX_ERR_DIRECT_FAILED'
  | 'ALX_ERR_BLOB_URL_UNAVAILABLE'
  | 'ALX_ERR_BLOB_MISMATCH'
  | 'ALX_ERR_ATTACHMENT_INVALID'
  | 'ALX_ERR_FOLLOW_LOST'
  | 'ALX_ERR_SHARED_LOG_FAILED'
  | 'ALX_ERR_REVOKED'
  | 'ALX_ERR_UNPROVEN'
  | 'ALX_ERR_WRITE_REFUSED'
  | 'ALX_ERR_TARGET_NOT_EMPTY'
  | 'ALX_ERR_BLOBS_UNSUPPORTED'
  | 'ALX_ERR_BLOB_STORE_FAILED'
  | 'ALX_ERR_BLOB_SESSION_EXPIRED'
  | 'ALX_ERR_MOVED'
  | 'ALX_ERR_SCHEMA_MISMATCH'
  | 'ALX_ERR_ENGINE_UNREACHABLE'
  | 'ALX_ERR_KEYS_INCOMPLETE'
  | 'ALX_ERR_DECRYPT_FAILED'
  | 'ALX_ERR_IDENTITY_MISMATCH'
  | 'ALX_ERR_KINDS_MISMATCH'
  | 'ALX_ERR_BAD_SIGNATURE'
  | 'ALX_ERR_UNSIGNED'
  | 'ALX_ERR_EQUIVOCATION'
  | 'ALX_ERR_GAP'
  | 'ALX_ERR_NOT_RELAYED'
  | 'ALX_ERR_WORD_UNPROVEN'
  | 'ALX_ERR_BAD_ENVELOPE'
  | 'ALX_ERR_BLOCK_NOT_FOUND'
  | 'ALX_ERR_NOT_CONTRACT'
  | 'ALX_ERR_NODE_EXISTS'
  | 'ALX_ERR_NODE_NOT_FOUND'
  | 'ALX_ERR_BAD_HELLO'
  | 'ALX_ERR_BAD_PAGE'
  | 'ALX_ERR_HANDSHAKE_LOOP'
  | 'ALX_ERR_PAGE_FAILED'
  | 'ALX_ERR_STUCK'
  | 'ALX_ERR_STREAMS_UNSUPPORTED'
  | 'ALX_ERR_UNRECOVERABLE'
  | 'ALX_ERR_UNPERSISTED'
  | 'ALX_ERR_QUOTA'
  | 'ALX_ERR_REWOUND'
  | 'ALX_ERR_UNDELIVERABLE'
  | 'ALX_ERR_UNLOGGED'
  | 'ALX_ERR_SKEW'
  | 'ALX_ERR_OP_UNREADABLE'
  | 'ALX_ERR_OP_REFUSED'
  | 'ALX_ERR_OP_INVALID'
  | 'ALX_ERR_HOOK_FAILED'
  | 'ALX_ERR_VALIDATION_FAILED'
  | 'ALX_ERR_BULK_WRITE'
  | 'ALX_ERR_STAGE_LIMIT';

/**
 * The codes a `DataError` carries: a value it refuses that is data or
 * configuration rather than the calling code's mistake — a sid, a `$type`, a
 * version, the chain or a plugin missing, a blob or a presence state past its
 * bounds. Never on a `SyncomError`.
 */
export type DataErrorCode =
  | 'ALX_ERR_INVALID_SID'
  | 'ALX_ERR_MANY_WRITERS'
  | 'ALX_ERR_TYPE_IMMUTABLE'
  | 'ALX_ERR_SID_IMMUTABLE'
  | 'ALX_ERR_INVALID_VERSION'
  | 'ALX_ERR_NO_CHAIN'
  | 'ALX_ERR_PLUGIN_MISSING'
  | 'ALX_ERR_LOCK_UNSUPPORTED'
  | 'ALX_ERR_NAME_MISMATCH'
  | 'ALX_ERR_BLOB_TOO_LARGE'
  | 'ALX_ERR_PRESENCE_SIZE';

/** Every code an error of syncom carries: a `SyncomError`'s, a `DataError`'s and an `ArgumentError`'s. */
export type ErrorCode = SyncomErrorCode | DataErrorCode | 'ALX_ERR_INVALID_ARGUMENT';

/**
 * A wrong argument, option, definition or hook result: a bug in the calling
 * code, never a state of the data. A `TypeError`, so `instanceof TypeError`
 * holds; its code is always `ALX_ERR_INVALID_ARGUMENT`.
 */
export class ArgumentError extends TypeError {
  constructor(message: string, options?: { cause?: unknown; details?: Readonly<Record<string, unknown>> | null });
  readonly name: 'ArgumentError';
  readonly code: 'ALX_ERR_INVALID_ARGUMENT';
  /** Null, but where the refusal says more than its message: `{ setting }`, the database's `mql` setting that refused the call. */
  readonly details: Readonly<Record<string, unknown>> | null;
}

/**
 * An argument past the range it may take where a `RangeError` is what the
 * API has always thrown (`@alexify/syncom/order`'s keys and bounds). A
 * `RangeError`; its code is `ALX_ERR_INVALID_ARGUMENT`.
 */
export class ArgumentRangeError extends RangeError {
  constructor(message: string, options?: { cause?: unknown });
  readonly name: 'ArgumentRangeError';
  readonly code: 'ALX_ERR_INVALID_ARGUMENT';
}

/** What a `DataError` documents beside its code: the collection and field of a sid it refused, the length and cap of a blob. */
export interface DataErrorDetails {
  entity?: string;
  field?: string | null;
  length?: number;
  max?: number;
}

/** What a `DataError` is made with: its code, what the code documents (null by default) and the standard `cause`. */
export interface DataErrorOptions {
  code: DataErrorCode;
  details?: DataErrorDetails | null;
  cause?: unknown;
}

/**
 * A value syncom refuses that came from data or configuration rather than
 * from the code that called (a `DataErrorCode`). A `TypeError`; one shape for
 * every code, `details` null where the code documents nothing.
 */
export class DataError extends TypeError {
  constructor(message: string, options: DataErrorOptions);
  readonly name: 'DataError';
  readonly code: DataErrorCode;
  readonly details: DataErrorDetails | null;
}

/**
 * What a `SyncomError` is made with: its code, the standard `cause` (set only
 * when it is not `undefined`) and the fields the code documents, each laid on
 * the error under its own name — never `name`, `message`, `stack` or
 * `__proto__`.
 */
export interface SyncomErrorOptions {
  code: SyncomErrorCode;
  cause?: unknown;
  [field: string]: unknown;
}

/**
 * What syncom rejects with when an operation cannot be done — as opposed to
 * an `ArgumentError` (a wrong argument, option or hook result) or a
 * `DataError` (a value of data or configuration it refuses). `code` is one
 * constant; the fields the code documents (`op`, `cursor`, `rejected`…) ride
 * on the error, `cause` is the underlying one. A host's wire refusal is not
 * one of these: it is a plain `Error` with the numeric `code` the transport
 * carries and a `reason`, the protocol's constant.
 */
export class SyncomError extends Error {
  constructor(message: string, options: SyncomErrorOptions);
  readonly name: string;
  readonly code: SyncomErrorCode;
  cause?: unknown;
}

/**
 * Thrown (rejected) by the operation a hook belongs to when that hook threw.
 * `hook` names it, `cause` is the original error; the operation itself is
 * described by the hook's documentation — a `before*` hook aborts it, an
 * `after*` hook fails the call while what it observed stays committed.
 */
export class HookError extends SyncomError {
  constructor(message: string, options?: { hook?: string; cause?: unknown; [field: string]: unknown });
  readonly name: 'HookError';
  readonly code: 'ALX_ERR_HOOK_FAILED';
  readonly hook: string;
  readonly cause: unknown;
}

/** The node's bounds for a fold: `pendingMax`, a list or text field's pending work (`sync.pendingMax`), and `plugins`, the registry whose kinds the ops may be of (the core's alone when absent). */
export interface FoldLimits {
  pendingMax?: number;
  plugins?: Plugins;
}
export function applyOp(entry: Entry | null, op: SyncOp, limits?: FoldLimits | null): ApplyResult;
export function mergeEntry(a: Entry | null, b: Entry | null, limits?: FoldLimits | null): Entry | null;
export function isAlive(entry: Entry | null): boolean;

export interface LogEntry {
  seq: number;
  op: SyncOp;
  /** Accepted but not applied here: a `beforeApply` false, a failed validation, or a held op. */
  skipped?: true;
  /** The schema version the op waits for (`ahead: 'hold'`). */
  held?: number;
  /** The payload was scrubbed (a purge): `data`, `meta`, `key` and `value` are gone. */
  scrubbed?: true;
  /**
   * Refused: by a host after it was applied here, and undone, `at` the log's position then — or by this node as
   * `pushedBy` pushed it.
   */
  undone?: [at: number, reason: string, pushedBy?: string | null];
  /** The op's fingerprint — SHA-256 of its header, hex — as the append was handed it; what its stream's next op names as `prev`. */
  fp?: string;
}

export interface OpLogOptions {
  rollAfter?: number;
  retention?: { ops?: number; days?: number } | 'all';
  logger?: Logger | false;
  telemetry?: SyncomTelemetryOptions | SyncomTelemetryWriter;
  fsi?: Fsi;
  /**
   * Seal only the batches the owner has marked `applied`: what the Database asks
   * for, so a reopen's replay always covers a batch whose records may not
   * have been written. A log on its own seals everything.
   */
  sealApplied?: boolean;
  /** Told after every seal: what was sealed and dropped, and where the floor is. */
  onRoll?: (roll: { sealed: number; dropped: number; floor: number; segments: number }) => void;
}

export interface OpLog {
  /** How many readers hold segments through `pin()`. */
  readonly pins: number;
  readonly epoch: string;
  readonly floor: number;
  readonly next: number;
  readonly vector: VersionVector;
  readonly length: number;
  readonly lastEventId: string;
  /**
   * Where whoever read the records goes on from: the newest position every entry up to which is in the records, and the
   * vector as of there. `lastEventId` and `vector` run ahead: a seq is taken before its record is there.
   */
  landed(): { eventId: string; vector: VersionVector };
  formatId(seq: number): string;
  append(
    ops: readonly SyncOp[],
    options?: {
      skipped?: ReadonlySet<SyncOp> | null;
      held?: ReadonlyMap<SyncOp, number> | null;
      /** Each op's fingerprint, kept on its entry (`fp`) and by its stream and seq. */
      fps?: ReadonlyMap<SyncOp, string> | null;
    },
  ): Promise<LogEntry[]>;
  /** The entries held for a newer schema version, oldest first. */
  held(): LogEntry[];
  /** Strips the payload of every entry of `sid`, in memory and on disk; resolves to how many. */
  scrub(sids: string | readonly string[]): Promise<number>;
  /**
   * The entries after `eventId` in `scopes` (all, or the first `limit`), and
   * `last`: the seq of the last entry examined, in scope or not — where a
   * reader's cursor may move so an entry of another scope is looked at once.
   * `null` when the position cannot be resumed (another epoch, compacted past).
   */
  read(
    eventId: string | null | undefined,
    options?: { scopes?: readonly string[] | null; limit?: number },
  ): { entries: LogEntry[]; last: number | null } | null;
  /** `read(...).entries`, or null when the position cannot be resumed. */
  since(
    eventId: string | null | undefined,
    options?: { scopes?: readonly string[] | null; limit?: number },
  ): LogEntry[] | null;
  /** Every retained entry of the record `sid`, oldest first — what `Database.repair()` rebuilds from. */
  entriesOf(sid: string): LogEntry[];
  advance(vector: VersionVector): Promise<void>;
  tail(): LogEntry[];
  flush(): Promise<void>;
  /**
   * Entries compaction must not drop, whatever the retention: the segment
   * holding one `keep` answers true for stays. A node that dials keeps its
   * own ops until every node it syncs with has them. `null` clears it.
   */
  retain(keep: ((entry: LogEntry) => boolean) | null): void;
  /**
   * Like `retain`, for a reader of the past: the entries `keep` answers true
   * for stay, with their segment and everything after it, until the returned
   * function is called. Pins add up; `retain` stays the sync manager's.
   */
  pin(keep: (entry: LogEntry) => boolean): () => void;
  close(): Promise<void>;
  /** The batches within `from..to` are reflected in the records (see `sealApplied`). */
  applied(from: number, to?: number): void;
  /** One key of the vector (`origin` or `origin@scope`), without copying the whole. */
  seqOf(key: string): number;
  /** The fingerprint of the op at `seq` of the stream `key`, as this log holds it — retained, in flight, or the stream's head — or undefined. */
  fingerprintOf(key: string, seq: number): string | undefined;
  /** `[seq, fingerprint]` of the newest op of the stream `key` this log held — compacted or not, kept in the index — or undefined. */
  headOf(key: string): [number, string] | undefined;
  /** Heads of streams whose ops this log does not hold (a ALX_ERR_REWOUND proof's), `{ key: [seq, fingerprint] }`; an older one than held is left. */
  adoptHeads(heads: Record<string, readonly [number, string]>): void;
  /** How many ops the log keeps at least (`retention.ops`); `Infinity` when no count bounds it. */
  readonly retainedOps: number;
  /** Sealed segments on disk. */
  readonly segments: number;
  /** The newest stamp this log has held since it was opened — what the clock is seeded from. */
  readonly latestTs: number;
  /**
   * The newest stamp among the ops the log no longer holds (compacted, or
   * unreadable at open); 0 while nothing was ever dropped. A record's past is
   * whole from a reset stamped above it.
   */
  readonly droppedTs: number;
  /** Files whose checksum did not match at this open. */
  readonly corrupt: number;
  /** Rolls that failed since the open (`log.roll.failed`); what they would have sealed stays open, durable. */
  readonly rollFailures: number;
}

export interface OpLogConstructor {
  readonly prototype: OpLog;
  new (basePath: string, options?: OpLogOptions): Promise<OpLog>;
}

export const OpLog: OpLogConstructor;

/** A Console, a pino-shaped logger, or `false` for silence. */
export interface Logger {
  debug?(...args: unknown[]): void;
  info?(...args: unknown[]): void;
  warn?(...args: unknown[]): void;
  error?(...args: unknown[]): void;
}

// ---------------------------------------------------------------------------
// OpenTelemetry
//
// Structural views of the OTel objects, so a real SDK is assignable without
// syncom importing (or depending on) @opentelemetry/api. Only `Span.end` is
// required — everything a span might not implement is optional, and syncom
// calls it optionally. The shapes match wrpc's, so one object serves both.

export interface SyncomSpan {
  setAttribute?(key: string, value: unknown): unknown;
  addEvent?(name: string, attributes?: Record<string, unknown>): unknown;
  recordException?(error: unknown): void;
  setStatus?(status: { code: number; message?: string }): unknown;
  end(): void;
}

export interface SyncomTracer {
  startSpan?(name: string, options?: unknown): SyncomSpan;
  startActiveSpan?<T>(name: string, options: unknown, fn: (span: SyncomSpan) => T): T;
}

export interface SyncomCounter {
  add(value: number, attributes?: Record<string, unknown>): void;
}

export interface SyncomHistogram {
  record(value: number, attributes?: Record<string, unknown>): void;
}

export interface SyncomMeter {
  createCounter(name: string, options?: unknown): SyncomCounter;
  createHistogram(name: string, options?: unknown): SyncomHistogram;
}

export interface SyncomTelemetryApi {
  trace?: { getTracer(name: string, version?: string): SyncomTracer };
  metrics?: { getMeter(name: string, version?: string): SyncomMeter };
}

/**
 * Two injection modes. `{ api }` — the `@opentelemetry/api` module, from
 * which syncom derives its own tracer and meter so spans carry the
 * `@alexify/syncom` instrumentation scope. `{ tracer, meter }` — pre-built
 * instances; either alone is a supported configuration.
 *
 * With neither, telemetry is off and every recording path is a no-op.
 * syncom carries no trace context of its own: its spans nest under whatever
 * is active — wrpc's server span inside a `syncom/push` handler — through
 * the context manager the host installed.
 *
 * @experimental The writer shape, span names and metric set may change in a
 * minor release.
 */
export interface SyncomTelemetryOptions {
  api?: SyncomTelemetryApi;
  tracer?: SyncomTracer;
  meter?: SyncomMeter;
  /**
   * Default true. When false, record sids and peer urls/node ids are left off
   * spans. They are never metric labels at any setting.
   */
  includeIdentity?: boolean;
}

/**
 * The writer the engine records through: what the telemetry plugin builds
 * from `SyncomTelemetryOptions`, and what `createDatabase({ telemetry })` takes as it
 * is without the plugin. `enabled` false is the frozen disabled writer, whose
 * `withSpan` still runs its callback.

 *
 * A telemetry writer handed in as it is. `enabled` and `withSpan` make one;
 * every recording method is optional — one that is missing records nothing,
 * and one that throws is swallowed: a writer never breaks or holds up a write.

 */
export interface SyncomTelemetryWriter {
  readonly enabled: boolean;
  withSpan<T>(name: string, attributes: Record<string, unknown>, fn: (handle: unknown) => T): T;
  recordError?(handle: unknown, error: unknown): void;
  endSpan?(handle: unknown, attributes?: Record<string, unknown>): void;
  /** One local write: its op type, `applied` / `noop` / `encrypted` / `error` / `coalesced`, and `path` — `queue`, or `fast` for one made at once. */
  recordCommit?(type: string, result: string, elapsed: number, path?: string): void;
  recordApply?(result: string, elapsed: number): void;
  recordMalformed?(): void;
  recordRejected?(reason: string): void;
  recordConflict?(kind: string): void;
  recordLimited?(reason: string): void;
  recordLag?(ts: number): void;
  recordReplay?(elapsed: number): void;
  recordPush?(reason: string, result: string, count: number): void;
  recordBootstrap?(result: string): void;
  recordLogRoll?(sealed: number, dropped: number): void;
  /** One group written to the log: how long it took and how many ops it held. */
  recordAppend?(elapsed: number, ops?: number): void;
  /** A group the log could not write. */
  recordAppendFailure?(): void;
  /** The deferred window landed: how long it took and how many records it wrote. */
  recordFlush?(elapsed: number, records?: number): void;
  recordHook?(name: string, elapsed: number): void;
  recordLockWait?(elapsed: number): void;
  /**
   * A write of several writers and a conflict: `retried` (made again), `exhausted` (given up — `reason`: `retries`,
   * `time`, `refused`) or `landed` after one; `path` a local `write`, a `transact`, a peer's `page`.
   */
  recordWriteConflict?(
    result: 'retried' | 'exhausted' | 'landed',
    path: 'write' | 'transact' | 'page',
    attempts: number,
    reason?: 'retries' | 'time' | 'refused' | null,
  ): void;
  /**
   * A named lock: how long its request waited (`wait`: `granted`, `unavailable`, `timeout`, `aborted`, `closed`,
   * `error`) or it was held (`held`: `released`, `lost`, `closed`).
   */
  recordLock?(phase: 'wait' | 'held', elapsed: number, result: string): void;
  /** The maintenance lock changed hands at this instance: whether it leads after. */
  recordMaintenance?(isLeader: boolean): void;
  /** Records another instance wrote, read again here. */
  recordFollow?(count: number): void;
  recordRefusal?(code: number | string): void;
  /** Presence a host or a receiver refused: `reason` (`hello`, `rate`, `malformed`, `scope`, `forged`, `unsigned`, `invalid`), how many entries. */
  recordPresenceRefused?(reason: string, count: number): void;
  /** A text handle's flush (`openText()`): `ok`, `unlogged` (nothing appended, the edits dropped) or `error` (appended, a step after failed). */
  recordHandleFlush?(result: string): void;
  gauges?(read: () => Record<string, number>): void;
}

export type CrdtDelta = Record<string, unknown>;

export type CrdtHistoryRecord =
  | { type: 'write'; sid?: string; timestamp?: number; data?: unknown }
  | { type: 'delta'; data: unknown }
  | { type: 'delete'; key?: string; sid?: string; timestamp?: number }
  | { type: 'inc'; key: string; value: number }
  | { type: 'dec'; key: string; value: number };

/**
 * The plain-object delta from `source` to `target` — what `merge(source,
 * delta)` reads back: a key added or changed with its new value, a removed
 * one as `undefined`, nested objects as nested deltas, an array or a Set as
 * the elements added only. Not how a storage replicates (its op model is),
 * and not `storage.diff(sid, from, to)` — the versions plugin's patches in
 * the write API's terms — nor `diffSpans`/`diffBlocks` of
 * `@alexify/syncom/editor`, the delta between two readings of a text.
 */
export function diff(source: unknown, target: unknown): CrdtDelta;
/**
 * `source` with `delta` laid over it: keys replaced or removed (`undefined`),
 * nested objects merged, arrays and Sets as unions — and numbers ADDED
 * (`merge({ hits: 10 }, { hits: 1 })` is `{ hits: 11 }`: a counter, on purpose).
 */
export function merge(source: unknown, delta: unknown): unknown;
/** `source` with a history of records folded over it, in order: a `write`, a `delta`, a `delete`, an `inc`, a `dec`. */
export function apply(source: unknown, history: readonly CrdtHistoryRecord[]): unknown;

// The chain — `Block`, `Blockchain`, the plugin — is the `@alexify/syncom/chain`
// subpath (src/chain/chain.d.ts); smart contracts are `@alexify/syncom/contracts`.

// ---------------------------------------------------------------------------
// Schema (src/schema/)

/** One problem a validator found: `path` from the record root, `code` as the library names it. */
export interface ValidationIssue {
  path: Array<string | number>;
  message: string;
  code?: string;
  /** `code: 'unique'`: the sid already holding the key (`path` lists its fields). */
  conflict?: string;
}

/**
 * What a write rejects with when the record would not pass its entity's
 * validator — nothing was stamped, logged or written. `entity` names the
 * collection, `issues` the problems; `cause` is set when the validator threw
 * something of its own.
 */
export class ValidationError extends SyncomError {
  constructor(
    message: string,
    options?: { entity?: string | null; issues?: ValidationIssue[]; cause?: unknown; [field: string]: unknown },
  );
  readonly name: 'ValidationError';
  readonly code: 'ALX_ERR_VALIDATION_FAILED';
  readonly entity: string | null;
  readonly issues: ValidationIssue[];
  cause?: unknown;
}

/**
 * How a schema object without `~standard` (JSON Schema, TypeBox, …) becomes
 * a validator: `compile(schema, { entity })` returns a function that gets
 * the record and returns the value to write (or `true`/`undefined` for "as
 * given"), returns `false` with its `errors` set (ajv), or throws. An Ajv
 * instance fits as it is.
 */
export interface SchemaValidator {
  compile(schema: unknown, meta: { entity: string }): (data: unknown) => unknown | Promise<unknown>;
}

/** A record's data as the application reads and writes it: the fields under their names. The record type wherever the schema says no more. */
export type RecordData = Record<string, unknown>;

/**
 * The record type of each entity, by name — `{ Post: Post; Author: Author }`.
 * `Schema<Shapes>` carries it for the types alone: `createDatabase()` reads it into the
 * type of `storage.Post`; nothing reads it at run time.
 */
export type Shapes = { readonly [entity: string]: object };

/** The fields a typed write may name by path (`'profile/city'`) beside the record's own. */
export type PathFields = { readonly [path: `${string}/${string}`]: unknown };

/**
 * The output type a Standard Schema declares (`~standard.types.output` — zod,
 * valibot, arktype), what a record of that entity reads as; `RecordData` when
 * the schema declares none.
 */
export type SchemaOutput<T> = T extends {
  readonly '~standard': { readonly types?: { readonly output: infer O } | undefined };
}
  ? O extends object
    ? O
    : RecordData
  : RecordData;

/** The input type a Standard Schema declares — what `insert()` and `set()` take, defaults and aliases not yet applied; `RecordData` when it declares none. */
export type SchemaInput<T> = T extends {
  readonly '~standard': { readonly types?: { readonly input: infer I } | undefined };
}
  ? I extends object
    ? I
    : RecordData
  : RecordData;

/** One collection: what validates its records and what is indexed. `{}` is a bare collection. */
export interface EntityDefinition {
  /**
   * A Standard Schema (`~standard`: metaschema, zod, valibot, arktype), a
   * compiled validator function (ajv), or an object `createDatabase({ validator })`
   * compiles. The record is validated under `sidField`, without `$type`, and
   * what the validator returns is what is written and replicated.
   */
  schema?: unknown;
  /**
   * The key the record sid is handed to the validator under (and dropped
   * from its output); `false` passes no sid. Default: `sid` when the schema's
   * field map has it, metaschema's `<entityName>Id` when it has that, `false`
   * when it shows fields and has neither, `sid` when it shows no fields.
   */
  sidField?: string | false;
  /** Read the schema's indexes and fields, validate nothing (`@alexify/metaschema/definition`). */
  validate?: false;
  /**
   * The indexes: a field, or a compound key of fields (`['orgId', ['orgId', 'createdAt']]`) — each a
   * sorted key the catalog keeps, which a query enters by its prefix of equalities and one field more
   * for a range or the sort; every field named is indexed for equality. Read off the schema's
   * `indexes` (a compound one stays a key) and `index: true` fields when absent.
   */
  index?: ReadonlyArray<string | readonly string[]>;
  /**
   * Unique keys, single or composite, or a key with a check of its own (`{ fields, check }`: `'storage'` keeps a
   * reservation per value in the engine, `'catalog'` the catalog's map alone; the database's `unique` where it says
   * none); read off the schema when absent.
   */
  unique?: ReadonlyArray<string | readonly string[] | UniqueKey>;
  /**
   * A composite sid: the record sid is the values of `fields` (every one present, as text) joined by
   * `separator` (`'.'` unless given; of the sid class) — derived on `insert()`, `upsert()`,
   * `insertIfAbsent()` and the bulk writes; the fields stay in the record. Without it, the sid field's
   * value names the record when the data carries one (and leaves the data), else the sid is minted.
   */
  sid?: { readonly fields: readonly string[]; readonly separator?: string };
  /**
   * The references the records hold: a field naming one record of a collection (`author: 'Author'`)
   * or many (`tags: ['Tag']`). A `Document` reads such a field as a `Reference` (an array of them),
   * `populate()` resolves it; nothing else is ever a Reference. Read off a metaschema schema's
   * relations (`author: 'Author'`, `{ type }`, `{ many }` naming an entity of the model) when absent.
   */
  refs?: { readonly [field: string]: string | readonly [string] };
  /**
   * Functions every `Document` of the collection carries, bound to it (`this` the Document), hidden
   * from enumeration; a name a Document answers to already (`save`, `data`, `sid`…) is a TypeError.
   */
  methods?: { readonly [name: string]: (this: any, ...args: any[]) => unknown };
  /** Functions the collection carries, bound to it; a name a Collection answers to already is a TypeError. */
  statics?: { readonly [name: string]: (this: any, ...args: any[]) => unknown };
  /** Free-form field notes, kept as given. */
  fields?: { readonly [name: string]: unknown };
  /**
   * The fields `$text` searches (dotted paths; string values and the string
   * elements of arrays, as the record reads). Needs `createDatabase({ search })`:
   * `createSearch()` from `@alexify/syncom/search`, or a `TextIndex` of your
   * own. Changing them rebuilds the catalog once.
   */
  search?: readonly string[];
}

/**
 * What `createDatabase({ search })` hands back per searchable entity: the catalog puts
 * the joined text of a record's `search` fields on every write (and replays
 * every row at open), removes it when the record goes, and asks `query` for
 * every match, best first, when a cursor carries `$text`. Postings live in
 * memory only; the catalog persists the text.
 */
export interface TextIndex {
  put(sid: string, text: string): void;
  remove(sid: string): void;
  query(text: string): ReadonlyArray<{ sid: string; score: number }>;
}

export type SchemaEntity = EntityDefinition;
export type SchemaEntities = { readonly [entityName: string]: EntityDefinition } | Map<string, EntityDefinition>;

export interface MigrationContext {
  /** The record's `$type`, or `null` outside any collection. */
  entity: string | null;
  sid: string;
  from: number;
  to: number;
}

/** One step of the up-chain: the record (without `$type`) as it was under `from`, returned as it is under `to`. */
export interface Migration {
  up(
    data: Record<string, unknown>,
    context: MigrationContext,
  ): Record<string, unknown> | Promise<Record<string, unknown>>;
  /** Reserved. */
  down?(
    data: Record<string, unknown>,
    context: MigrationContext,
  ): Record<string, unknown> | Promise<Record<string, unknown>>;
}

export interface Schema<T extends { readonly [K in keyof T]: object } = {}> {
  /** A positive integer; default 1. */
  version?: number;
  entities?: SchemaEntities;
  /**
   * Keyed by the version each one migrates TO (`2` takes a record from 1 to
   * 2): a storage-wide migration, or one per entity. Run on read, for a
   * record of an older version, before the entity's validator.
   */
  migrations?: { [version: number]: Migration | { [entity: string]: Migration } };
  /**
   * An op from a newer schema version: `'apply'` (default) applies it as it
   * is, unvalidated; `'hold'` keeps it in the log, past any retention, until
   * this node runs that version.
   */
  ahead?: 'apply' | 'hold';
  /**
   * With `ahead: 'hold'`: how many versions ahead of this node's a peer's push may be held for (10 by default;
   * `Infinity` for any). One further ahead is refused (`reason: 'ahead'`): what is held keeps the whole log behind it,
   * and the version is only the peer's word. What a host this node reads sends is held whatever it says.
   */
  aheadMax?: number;
  /**
   * What lenses a record older than `version` on read: the migrations, the
   * entity's Standard Schema validator (aliases, defaults), or both (default).
   */
  lens?: 'migrations' | 'validate' | 'both';
  /**
   * Any JSON describing the schema (metaschema's `model.toJSON()`): hashed,
   * kept in `schema.json`, exchanged in hello — the same version with
   * another hash on a peer is reported as drift.
   */
  snapshot?: unknown;
  /**
   * Phantom: the record type of each entity, for the types alone —
   * `const schema: Schema<{ Post: Post }> = { entities: { Post: {} } }` types
   * `storage.Post` as a collection of `Post`. Never read at run time; an
   * entity's Standard Schema types its records without it.
   */
  readonly shapes?: T;
}

/** What hello carries: a node's schema version and the hash of its snapshot (`null` without one). */
export interface SchemaInfo {
  version: number;
  hash: string | null;
}

/** `storage.schemaInfo`: the schema this node runs, and what `schema.json` held before this open when that differed. */
export interface SchemaStatus extends SchemaInfo {
  previous: SchemaInfo | null;
  /** The records the ops held for this version changed as they were applied at open (`replayed`); `null` when none were held. */
  held: { replayed: number } | null;
  /**
   * What waits under `ahead: 'hold'` for a newer version: the ops, the records they are of, how many ops of each
   * version, and the stamp of the oldest — the log keeps it and everything after it. `null` for nothing.
   */
  readonly waiting: { ops: number; records: number; versions: { [version: number]: number }; since: number } | null;
}

/** The peer whose state is about to be joined. */
export interface BootstrapContext {
  url: string;
  node: string;
  /** The scopes granted since that are joined alone, the feed going on for the rest; null for the whole state. */
  scopes: string[] | null;
}

/**
 * Hooks of the sync manager (`createDatabase({ sync: { hooks } })`). Same contract as
 * StorageHooks: awaited inside the operation, a throw becomes a HookError —
 * reported through the manager's `error` event on the dialing side.
 */
export interface SyncHooks {
  /**
   * Before a registered node is dialled; `node` is a copy of its registry
   * entry. Return `false` to leave it registered but not dialled.
   */
  beforeConnect?: (node: Node) => void | boolean | Promise<void | boolean>;
  /**
   * Before this node joins a peer's whole state (its log could not resume
   * us). Return `false` to refuse: the peer stays connected for pushes but
   * nothing is received from it until the next handshake asks again. There
   * is deliberately no hook on the ops that leave for a peer — seqs run
   * contiguously per origin and scope, so a withheld op is a gap that stops
   * every later op of that stream; per-peer visibility is what scopes do.
   */
  beforeBootstrap?: (peer: BootstrapContext) => void | boolean | Promise<void | boolean>;
  /**
   * Before an op goes to a peer (a push, a relay). Return `false` to send it scrubbed — the header alone, a no-op
   * where it lands, no gap in its stream (an op withheld would stop every later op of the stream at the peer).
   * The log's op is untouched: the scrub is the copy that leaves.
   */
  beforeSend?: (context: { op: SyncOp; peer: PeerRef }) => void | boolean | Promise<void | boolean>;
  /**
   * A host took scopes back from this node (`ALX_ERR_REVOKED`): the registry entry is narrower already, the feed is opened
   * again under the new grant after this. Without the hook every record of those scopes is forgotten here
   * (`forget(sid)`: no op — the host would refuse one).
   */
  /** `durable`: the host took them back from this node for good; false, its user may have them no more for now. */
  onRevoke?: (context: { url: string; node: string | null; scopes: string[]; durable: boolean }) => void | Promise<void>;
}

export interface SyncOptions {
  /** Returns a link for a registry node; required to dial. */
  connect?: (node: Node) => SyncLink | Promise<SyncLink>;
  /** Dial on open — `true` when `connect` is given. */
  autoStart?: boolean;
  /** Ops per push page (default 500); `snapshot` and `changes` pages are `unit({ pageSize })`'s. */
  pageSize?: number;
  /** Assigns a scope to a record; unscoped (`'*'`) records reach every peer. */
  scope?: (sid: string, data: Record<string, unknown>) => string;
  retention?: { ops?: number; days?: number } | 'all';
  log?: { rollAfter?: number };
  /**
   * How far ahead of this node's clock a peer's stamp may be, in
   * milliseconds (default 24 hours; `Infinity` disables) — an op's own, or
   * any a merge op's meta holds. Beyond it the op is refused as malformed
   * rather than observed into the clock, and a stamp a record already holds
   * beyond it is not observed by a local write either.
   */
  maxSkew?: number;
  /**
   * How much pending work a list or text field takes from ops that ran
   * ahead of what they depend on — runs waiting for their anchor, cuts and
   * extensions for their run, registers and switched-off marks for elements
   * not here — before an op is refused (`ALX_ERR_OP_REFUSED`, reason `'bound'`) and
   * a snapshot block is dropped. 4096 by default; a refusal is final on this
   * node, so a mesh with several hosts raises it rather than lowers it.
   * `Infinity` disables the bound.
   */
  pendingMax?: number;
  /**
   * Signed ops. `'verify'` (the default): this node signs its ops; a peer's
   * op that carries a signature is verified and refused when it does not
   * check against its origin, an unsigned one is accepted. `'require'`:
   * unsigned ops, and ops whose origin is no signing key, are refused too —
   * the one mode that resists a relay stripping signatures. `false`: nothing
   * is signed or verified. The node id is the signing key in every mode.
   */
  signatures?: 'verify' | 'require' | false;
  /**
   * A host that says at hello it holds more of this node's own streams than
   * its log does (`ALX_ERR_REWOUND`: a directory restored from an older copy, a
   * second instance — or a host that lies). `'report'` (the default): a
   * stream moves past the host's only on proof — the host hands the op it
   * holds at that seq, and it is this node's own, signed by its key (the
   * signing plugin) — else it stays, and goes to that host no more until the
   * next hello. `'adopt'`: the host's word is taken without proof.
   */
  rewind?: 'report' | 'adopt';
  /**
   * Ops queued for one peer beyond this (default 10 000) are dropped and the
   * peer is marked `behind`; the vector-based push that recovers it carries
   * what it lacks.
   */
  maxOutbox?: number;
  /**
   * The bytes one streamed snapshot page may carry (default 256 MiB,
   * `Infinity` for no bound); past it — or a page without its records, or a
   * cursor that does not move on — the bootstrap stops with `ALX_ERR_BAD_PAGE`.
   */
  maxPageBytes?: number;
  /** Lifecycle hooks — see SyncHooks. */
  hooks?: SyncHooks;
  /**
   * The host's rule on what a peer may write — every unit's unless the unit names its own (`unit({ authorizeWrite })`),
   * and the writer's over what a follower forwarded to the shared log's inbox: asked of every pushed op before it is
   * applied, with the record as it is here (`current`, null for none) and as the op would leave it (`after`); `false`
   * refuses the op — logged as a scrub leaves it, relayed as a no-op, named in the push's answer. A throw fails the page.
   */
  authorizeWrite?: (context: {
    op: SyncOp;
    peer: PeerRef | null;
    current: RecordData | null;
    after: RecordData | null;
  }) => boolean | Promise<boolean>;
  /**
   * A log shared by the hubs of a mesh — a broker's log (wrpc's `BrokerLog`: Redis Streams, NATS, Kafka, AMQP, the
   * memory broker) or `mongoSharedLog()` — so a client resumes on any hub: every op this node accepts is appended to
   * the topic, what the other hubs appended is applied from it, and `changes` is served from it (a client's cursor is a
   * position in the log). A read-only node (a follower over MongoDB, a writer whose lease was lost) hosts over it too:
   * its hello answers the vector as the log moved it, and a push is forwarded to the inbox for a writer to land. The
   * log alone, or `{ log, topic, inbox }`. See SharedLog.
   */
  sharedLog?: SharedLog | SharedLogOptions;
  /**
   * Whether this node asks the hosts it dials for a URL in place of a blob's bytes, and asks that URL itself with
   * the platform's `fetch` — a download from where the host's store keeps the blob, the bytes passing through no
   * host. `true` is both ways (`get` a download, `put` an upload) at the defaults; off by default. A URL is asked
   * only where it is of an origin named in `origins` — the whole list, where any is named — else `https:` and, under
   * Node.js, to no address written as numbers, no loopback and no name of a private network; followed nowhere, sent
   * no cookies, and given up once no byte moved for `timeout` ms (30 000); one that does not give the bytes is said (`sync.direct.failed`),
   * the bytes then go over the link, and that host is asked for no URL until its next hello.
   */
  direct?: boolean | SyncDirectOptions;
}

export interface SyncDirectOptions {
  /** Ask for a URL to download from. On by default. */
  get?: boolean;
  /** Ask for a URL to upload to. On by default. */
  put?: boolean;
  /**
   * The `fetch` the URLs are asked with: the platform's by default. A name that RESOLVES to a private address is
   * not told apart by the URL's check: a `fetch` that refuses such addresses where it connects is the guard for it.
   */
  fetch?: (input: any, init?: any) => Promise<any>;
  /**
   * The origins a URL may be of, each as `new URL(x).origin` says it (`'http://127.0.0.1:9000'`). Named, they are
   * the WHOLE list: a URL of any other origin is refused, `https:` or not. None named, a URL is `https:` and, under
   * Node.js, to no address written as numbers, no loopback and no name of a private network.
   */
  origins?: string[];
  /**
   * Milliseconds a transfer may stand without a byte moving. 30 000 by default. In a browser an upload's body is a
   * `Blob`, which goes with no word of how far it is: there an upload has this long for every mebibyte it carries.
   */
  timeout?: number;
}

export interface SharedLogOptions {
  log: SharedLog;
  /** The topic every hub appends to and serves `changes` from; `'syncom'` by default. */
  topic?: string;
  /** The topic a read-only hub forwards its clients' pushes to, consumed by a hub that writes; `<topic>.inbox` by default, `false` for none (a read-only hub then refuses a push with 503). */
  inbox?: string | false;
  /** How long `stop()` (and `close()`) waits for an append in flight before letting go of it, in ms (5000 by default): what it carried is above the watermark and the next start appends it again. */
  stopWait?: number;
}

/** What a write hook sees: the op being made, and the record it lands on. */
export interface WriteContext {
  type: Exclude<SyncOpType, 'advance'>;
  sid: string;
  /** The whole record for `write`, the delta for `set`, the registers a migration writes for `version`, the joined data for `merge`. */
  data?: Record<string, unknown>;
  /** `inc`, `add`, `remove`, `splice`, `assign`, `move`, `mark`, `tree`: the field. */
  key?: string;
  /** `inc`: the amount; `add`/`remove`: the elements, as the caller gave them. */
  value?: number | readonly unknown[];
  /** A `remove` from `applyPatches()`: exactly these tags revoked… */
  removals?: readonly SetRemoval[];
  /** …or this node's adds of the elements alone (an undo). */
  own?: true;
  /**
   * `splice`: the index (`null`: the end), how many to remove and what to
   * insert; `assign`: the index and the value; `move`: the index (`from`)
   * and `to` — as the caller gave them.
   */
  index?: number | null;
  count?: number;
  content?: string | readonly unknown[];
  to?: number;
  /** `mark`: the range, the style name, the expand rule and whether the mark stacks; or the id switched off. */
  start?: number;
  end?: number;
  name?: string;
  expand?: MarkExpand;
  many?: boolean;
  off?: string;
  /** `tree`: the node, its parent (`null` a root, `'$trash'` removed) and the sibling it goes after or before — as the caller gave them. */
  node?: string;
  parent?: string | null;
  after?: string;
  before?: string;
  /** `merge` only: the metadata being joined. */
  meta?: EntryMeta;
  /** The record before the write — `null` when absent or deleted. Read-only. */
  current: Record<string, unknown> | null;
  /** Sealed for this node: the write is encrypted, or the record already is. */
  encrypted: boolean;
  /** The Record whose `save()` this is, or `null`. */
  source: SyncomDocument | null;
  /** The link a `merge` came in on; `null` for a local write. */
  via: PeerRef | null;
  /** The peer a `merge` came from; `null` for a local write. */
  from: string | null;
  /** This node's schema version, stamped on the op; `null` without a schema. */
  v: number | null;
  /** The actor the op will carry; `null` when none. */
  actor: string | null;
  /**
   * Which try of the write this is: 1, and past it where several writers made the write again after a conflict
   * (`writers: 'many'`) — `beforeWrite` and the validator run at every try, `afterWrite` once, for the try that landed.
   */
  attempt: number;
}

export interface ReadContext {
  sid: string;
  /** `get(sid, { at })`: the version asked for, as the caller gave it; `history()`: each version's event id. */
  at?: Version;
  /** `history()`: the one `beforeRead` before the versions are read. */
  history?: true;
}

/**
 * A version of a record: an event id of this node's log (the record as this
 * node held it after that entry), a stamp — a number or a Date — (every op
 * stamped at or below it), a version vector (every op it covers), or a tag.
 */
export type Version = string | number | Date | { vector: VersionVector } | { tag: string };

/** One op of a record's past and the record after it. */
export interface HistoryVersion {
  eventId: string;
  seq: number;
  ts: number;
  origin: string;
  actor: string | null;
  /** The message of the transaction the op was made in, or null. */
  message: string | null;
  type: SyncOpType;
  /** The fields the op changed (removed ones included). */
  fields: string[];
  /** The record as it read after the op, through the lens and `afterRead`; `null` once deleted or when the content is scrubbed. */
  data: unknown;
  /** The op's payload is gone (a purge). */
  scrubbed?: true;
}

export interface HistoryResult {
  /** Newest first. */
  versions: HistoryVersion[];
  /** The list reaches the first op this node applied to the record: nothing dropped by compaction, nothing cut by `limit`. */
  complete: boolean;
  /** The versions are what this node held; false once compaction took something a retained op still depends on. */
  exact: boolean;
}

/**
 * What turns one state of a record into another, in the terms of the write
 * API — what `diff()` hands out and `applyPatches()` realizes as ops.
 */
export type Patch =
  | { action: 'put'; field: string; value: unknown }
  | { action: 'unset'; field: string }
  | { action: 'write'; data: Record<string, unknown> }
  | { action: 'inc'; field: string; value: number }
  | { action: 'add'; field: string; elements: readonly unknown[] }
  | { action: 'remove'; field: string; elements: readonly unknown[]; own?: true }
  | { action: 'remove'; field: string; removals: readonly SetRemoval[] }
  | {
      action: 'splice';
      field: string;
      index: number;
      count?: number;
      content?: string | readonly unknown[];
      /** The markers of the embed slots the content holds: `[[offset, marker]]`. */
      vals?: readonly (readonly [offset: number, marker: BlockMarker | null])[];
      /** A text's: the marks the inserted content reads with — one it landed inside, one that grew over it. */
      marks?: TextMarks;
    }
  | { action: 'setAt'; field: string; index: number; value: unknown }
  | {
      action: 'mark';
      field: string;
      start: number;
      end: number;
      name: string;
      value: unknown;
      expand?: MarkExpand;
      many?: true;
    }
  | { action: 'treeMove'; field: string; node: string; parent?: string | null; after?: string; before?: string }
  | { action: 'treeRemove'; field: string; node: string }
  | { action: 'delete' }
  | { action: 'purge' };

/** What a local commit leaves for a listener: the op, its log seq, the record before and after, every field's kind. */
export interface CommitEvent {
  op: SyncOp;
  seq: number;
  /** The Record whose `save()` this was, or the `source` `applyPatches()` was given; `null` otherwise. */
  source: unknown;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  /** Every field's kind: as `after` holds it, and as `before` held a field that is gone. */
  kinds: { [field: string]: FieldKind };
  /**
   * Where the op left a field of another kind than it found it, the kind `before` held it as — a delete whose data
   * lies under a counter's name, a schema migration that made a counter a register; undefined for every other op.
   */
  was?: { [field: string]: FieldKind };
  /** The log position of the first op of the transaction this op was made in — its own `seq` for a single write. */
  txn: number;
  /** What the reading shows of the op. */
  changes: Change[];
  /** The markers of a text's embed slots, by index, each side — present when a side holds any. */
  embeds?: { before: TextEmbeds | null; after: TextEmbeds | null };
}

/** Per text field, its embed slots' markers by index. */
export type TextEmbeds = { [field: string]: readonly (readonly [index: number, marker: BlockMarker | null])[] };

/** A named version of the whole storage, kept on this node: the log position it was taken at. */
export interface Tag {
  name: string;
  eventId: string;
  seq: number;
  /** The newest stamp the log held when the tag was taken. */
  ts: number;
  vector: VersionVector;
  createdAt: number;
}

/** A collection as it was at a tag: queries over the tag's catalog, reading the records as they were. */
export interface TagCollection<R = RecordData> {
  readonly name: string;
  /** The record as it was, or `null` when it was not there or is of another collection. */
  get(sid: string): Promise<R | null>;
  /** A cursor at the tag; `watch()` on it throws — a tag does not change; `$text` is not available. */
  select(query?: MangoQuery<R>): Cursor<QueryRow<R>>;
  count(query?: MangoQuery<R>): Promise<number>;
}

/** Who wrote a field or an element: the node, and the stamp of its write. */
export interface Editor {
  origin: string;
  ts: number;
}

/**
 * The storage at a version that is no tag — an event id, a stamp, a vector
 * — read out of the log: what `branch(parent, { from: { at } })` pages.
 * Exact only while the log retains what the version needs (`ALX_ERR_HISTORY_GONE`
 * otherwise; never under `retention: 'all'`).
 */
export interface VersionView {
  eventId: string;
  vector: VersionVector;
  ts: number;
  /** The version as given. */
  at: Version;
  /** The record as it was at the version, through the lens and the read hooks; `null` when it was not there. */
  get<R = RecordData>(sid: string): Promise<R | null>;
  has(sid: string): Promise<boolean>;
  /** Every live sid at the version, sorted. */
  list(): Promise<string[]>;
  /** One page of the storage as it was at the version — what another storage's `mergeSnapshot` joins to stand there. */
  snapshot(options?: {
    cursor?: string | null;
    limit?: number;
    scopes?: readonly string[] | null;
  }): Promise<SnapshotPage>;
}

/**
 * The storage as it was at a tag. The tag's catalog is read at the view's
 * first read (an open reads the newest tag's alone); a reader of a tag whose
 * catalog is gone is told `ALX_ERR_TAG_NOT_FOUND` then.
 */
export interface TagView extends Tag {
  /** The record as it was at the tag, through the lens and the read hooks (`at: { tag }`); `null` when it was not there. */
  get<R = RecordData>(sid: string): Promise<R | null>;
  /** Whether `sid` was a live record at the tag. */
  has(sid: string): Promise<boolean>;
  /** Every live sid at the tag, sorted. */
  list(): Promise<string[]>;
  /** A collection at the tag; throws for an entity the schema has not. `R` types its records (`collection<Post>('Post')`). */
  collection<R = RecordData>(name: string): TagCollection<R>;
  /** One page of the storage as it was at the tag — what another storage's `mergeSnapshot` joins to stand at the tag. */
  snapshot(options?: {
    cursor?: string | null;
    limit?: number;
    scopes?: readonly string[] | null;
  }): Promise<SnapshotPage>;
}

/** What a remote op faces before it is applied here. */
export interface ApplyContext {
  op: SyncOp;
  /** The link the op arrived on. */
  via: PeerRef | null;
  /** Who sent it — `url` is `null` when this node is the host. */
  peer: PeerRef | null;
  /** The record before the op — `null` when absent or deleted. Read-only. */
  current: Record<string, unknown> | null;
}

/** Who calls, as the transport that authenticates says it (wrpc's principal: a session's state, what an `authenticate` function answered). */
export interface Principal {
  id?: string;
  [key: string]: any;
}

/** A peer, by url (null on the hosting side) and node id (null until its hello answered). */
export interface PeerRef {
  url: string | null;
  node: string | null;
  /** On the hosting side, who is behind the node where the transport knows its callers (wrpc's `context.principal`): never sent to a peer. */
  principal?: Principal;
  /** The op came from the shared log: `node` is the hub that appended it. */
  shared?: true;
  /** The op came from the shared log's inbox — a read-only hub forwarded a client's push: `node` is that client. */
  inbox?: true;
}

/** The lock's knobs: `createDatabase({ lock: { mode, staleAfter, poll, timeout, signal } })`. */
export interface LockOptions {
  mode?: 'fail' | 'wait';
  /**
   * The lease's length in ms (default 30 000): the lock key's holder beats every third of it and is lost after two
   * thirds without a beat that landed; a lock key not beaten for its holder's lease is stale. An engine's lease
   * (MongoDB) lapses after it unless renewed. A timer's period: 30 to 2 147 483 647, a `TypeError` otherwise.
   */
  staleAfter?: number;
  /**
   * How often `'wait'` looks again, in ms (default 100); how often a failed beat or renewal of a lease is tried again.
   * A timer's period: 1 to 2 147 483 647.
   */
  poll?: number;
  /** How long `'wait'` waits before `ALX_ERR_LOCKED`, in ms (default 60 000; `Infinity` for good). */
  timeout?: number;
  /** Cuts a `'wait'` short — for the lock, and for a slot of several writers: the open rejects with `signal.reason`. */
  signal?: AbortSignal;
}

/** A unique key with its own check: who keeps its values besides the catalog's map. */
export interface UniqueKey {
  fields: string | readonly string[];
  check?: 'catalog' | 'storage';
}

/** What `storage.stats()` answers — every number from memory, no I/O. */
export interface StorageStats {
  /** What the database is called (`storage.name`). */
  name: string;
  closed: boolean;
  /** One writer, or several — this instance's slot and its node (`origin`); a follower of several holds none (`null`). */
  writers: { mode: 'one' } | { mode: 'many'; slot: string | null; origin: string | null };
  /** Opened with `readOnly: true`, or a writer whose lease was lost. */
  readOnly: boolean;
  /**
   * What it heard of the others through the engine's change stream — a follower's, and an instance of several
   * writers': `waiting` the records heard and not read again yet (how far behind the others it is). Null on one writer.
   */
  follow: { heard: number; failed: number; caughtUp: number; lost: number; recovered: number; waiting: number } | null;
  /** Several writers: the conflicts this instance's writes met — made again, and given up. Null otherwise. */
  conflicts: { retried: number; exhausted: number } | null;
  /**
   * Where what writes for the whole database runs (`db.maintenance`): whether this instance leads, how often the
   * lock changed hands here (granted or lost; 0 with one writer), how many live things follow it. `null` before the
   * open is done.
   */
  maintenance: { leader: boolean; changes: number; live: number } | null;
  /**
   * The named locks of this instance (`db.locks`): how many it holds and how many requests wait — the names are
   * `db.locks.query()`'s. `null` without the locks plugin.
   */
  locks: { held: number; pending: number } | null;
  /**
   * The unique keys: how many the storage checks (it keeps their reservations) and how many the catalog alone, the
   * duplicates a backfill found since the open, and how many reservations the storage held at `countedAt` (ms) —
   * counted by the engine (`uniques.count()`) in the background, when `stats()` is asked and the number is a minute
   * old: both `null` until the first count is in, and where the engine keeps none. With several writers it is what
   * the medium held then, the other instances' writes included.
   */
  uniques: {
    storage: number;
    catalog: number;
    duplicates: number;
    reservations: number | null;
    countedAt: number | null;
  };
  /** The plugins this storage was opened with, by name, in registration order. */
  plugins: string[];
  /** Writes waiting on, or running in, the mutation queue. */
  queue: number;
  cache: { size: number; max: number; pinned: number };
  /** The collections defined (`schema.entities`, `addCollections()`). */
  collections: number;
  /** The advisors watching the plans (`indexAdvisor`). */
  advisors: number;
  /** Tombstones folded into the `tombstones` namespace (the cleanup's). */
  tombstones: number;
  /** The query plugin's cache — its entries and the rows they hold — and the live runs kept; `null` without the plugin. */
  query: { cache: { entries: number; rows: number }; live: number } | null;
  /** Rows, tombstones included, and the puts since the last save. */
  catalog: { entries: number; dirty: number };
  log: {
    length: number;
    floor: number;
    next: number;
    epoch: string;
    segments: number;
    latestTs: number;
    droppedTs: number;
    corrupt: number;
    /** Rolls that failed since the open; the next append rolls again. */
    rollFailures: number;
    /** Readers holding segments past retention: undo managers, mostly. */
    pins: number;
    /** Whether the backend appends: the open groups are lines of a journal, else a file each. */
    journaled: boolean;
    /** Groups not sealed into a segment yet. */
    open: number;
    /** Groups not applied to the records yet: what a reopen would replay. */
    unapplied: number;
    /** Journal lines the open left out as torn: their append was never answered. */
    torn: number;
    /** Whether the open lost entries it could not read (`droppedTs` moved). */
    lost: boolean;
    /** Groups whose write failed since the open: their seqs taken back, their writes rejected. */
    appendFailures: number;
  };
  /**
   * The tags kept here; `null` without the `versions` plugin. `corrupt` when
   * `tags.json` could not be read at open (no tags, `tag()` refused until it
   * is repaired).
   */
  tags: { count: number; corrupt: boolean } | null;
  /** Records whose files lag the log: held after a write that failed (replayed at the next open), or deferred by `createDatabase({ defer })`. */
  held: number;
  deferred: number;
  /** Local writes appended but not yet on disk — the queue is free from the append, the caller waits for the landing. */
  inflight: number;
  /** The local writes so far: made at once (the fast path), through the queue, folded into the write before them. */
  commits: { fast: number; queued: number; coalesced: number };
  /** The text handles open (`openText()`), how many hold edits not logged yet, the run offsets reserved for them. */
  handles: { open: number; pending: number; extents: number };
  /**
   * The deferred window: `window` as `createDatabase({ defer })` gave it (ms), what
   * the last deferred landing took (`flushCost`: the next window is at least
   * that) and the log positions waiting for it.
   */
  defer: { window: number; flushCost: number; positions: number };
  /** Listeners registered through `observe()`. */
  observers: number;
  chain: { tail: string } | null;
  /**
   * How the database is held — through a lock key (`'kv'`), the engine's own lease (`'native'`) or, with several
   * writers, a slot (`'slot'`) — when the lease lapses unless renewed (`null` under Web Locks, or once lost) and
   * whether it was lost, `late` while its renewals fail (until one lands); `null` for a follower or `lock: false`.
   */
  lock: {
    kind: 'kv' | 'native' | 'slot';
    mode: 'fail' | 'wait';
    expiresAt: number | null;
    lost: boolean;
    late: boolean;
  } | null;
  /** The engine the database stores through, and what its write sets cost so far: how many, how many failed, their time in ms. */
  engine: { name: string; capabilities: EngineCapabilities; writes: number; failures: number; ms: number };
}

/** One `applyRemote` call, after its batch is durable. */
export interface ApplyBatchContext extends ApplyRemoteResult {
  via: PeerRef | null;
  peer: PeerRef | null;
  /** Every accepted op — the skipped ones included. */
  ops: SyncOp[];
}

/**
 * Hooks run INSIDE the storage's operations: awaited, one function per
 * name, able to alter the operation or abort it by throwing (the operation
 * then rejects with a HookError). They also run inside the mutation queue,
 * so a hook that awaits holds every other write, and a write issued from a
 * hook is refused. Events (`on`) are the contained, observe-only alternative.
 */
export interface StorageHooks {
  /**
   * Before a local write is stamped and applied. Return a plain object to
   * replace `data` (`write` and `set` only); throw to refuse the write —
   * nothing is stamped, logged or written.
   */
  beforeWrite?: (context: WriteContext) => void | Record<string, unknown> | Promise<void | Record<string, unknown>>;
  /**
   * After the write is durable — `op` is the op it became, `null` for an
   * encrypted (local) write. Not called when the write changed nothing. A
   * throw fails the call, but the op stays committed and announced.
   */
  afterWrite?: (context: WriteContext, op: SyncOp | null) => void | Promise<void>;
  /** Before `get(sid)` reads; throw to refuse the read. */
  beforeRead?: (context: ReadContext) => void | Promise<void>;
  /**
   * After `get(sid)` read. Return anything but `undefined` (including `null`)
   * to replace what the caller sees; the record itself is untouched, and
   * `swap`, `snapshot` and `getCachedData` keep reading the raw data.
   */
  afterRead?: (context: ReadContext, data: unknown) => unknown | Promise<unknown>;
  /**
   * Before a peer's op is applied. Return `false` to skip it: the op is
   * still logged and relayed (the vector must move, or the peer would offer
   * it forever), only this node's record is left alone. A throw aborts the
   * whole batch before anything is persisted.
   */
  beforeApply?: (context: ApplyContext) => void | boolean | Promise<void | boolean>;
  /** After a batch is durable; a throw fails the call, the batch stays. */
  afterApply?: (context: ApplyBatchContext) => void | Promise<void>;
}

export interface StorageOptions<S extends Schema = Schema> {
  /** Where the database lives: a directory (or OPFS path), or what another engine keys it by. Its `name` when absent. */
  path?: string;
  /**
   * What the database is called — in logs (`db`), events, spans (`syncom.db`), messages and `stats()` — and its
   * `path` when that is absent: 1 to 128 characters, no control character. Kept with the database at its first open
   * (`name.json`): a later open that names another is refused with `ALX_ERR_NAME_MISMATCH`, one that names none takes
   * it. The path where absent.
   */
  name?: string;
  /**
   * Close the instance of this process open at the same path over the same engine before this one opens (a module a
   * dev server reloads): without it a second open under `lock: 'fail'` rejects with `ALX_ERR_LOCKED` at once.
   */
  closeDuplicates?: boolean;
  /** The backend; the platform's (`node:fs`, OPFS) when absent. */
  fsi?: Fsi;
  /**
   * The storage engine the database stores its bytes through — the files engine over `fsi` (or the
   * platform's backend) when none is given; `engine` and `fsi` together are a `TypeError`.
   */
  engine?: Engine;
  /** Call the backend's `sync` after every write (fsync). A backend without one logs at debug and is as durable as it is. */
  durable?: boolean;
  /**
   * Record files may lag the log by this many ms (16, a frame, by default;
   * 0: never). The log is durable at once, every read sees the write, a
   * crash replays the batch at the next open, `flush()`, `tag()` and
   * `close()` land the files first; the writes of one record within the
   * window coalesce into one file and one block. A flush that took longer
   * than the window makes the next window as long as it took.
   */
  defer?: number;
  /**
   * One instance per directory: `'fail'` (default) rejects `createDatabase()` with
   * `code: 'ALX_ERR_LOCKED'` while another holds it, `'wait'` waits for it, `false`
   * leaves the coordination to the caller. Web Locks in the browser, a
   * `lock.json` with the pid otherwise (stale when its process is gone).
   */
  lock?: 'fail' | 'wait' | false | LockOptions;
  /**
   * A follower: reads what another instance writes through the same engine and writes nothing — no lock, no
   * replay, no catalog save; every write rejects with `ALX_ERR_READ_ONLY`. Only an engine several instances may open at
   * once takes one (`capabilities.shared`: memory, IndexedDB, MongoDB) — the files engine and SQLite refuse it
   * with a `TypeError`. Its log and vector are as of its open: it neither dials (`sync.connect` is a `TypeError`)
   * nor hosts (`sync.unit()` is `ALX_ERR_READ_ONLY`, `reason: 'hosting'`) until the shared log lands. Where the engine has
   * a change stream (IndexedDB, MongoDB) a record the writer lands is read again, its live `Document` refreshed
   * and its watchers woken.
   */
  readOnly?: boolean;
  /**
   * Who keeps a unique key's values (default `'catalog'`): the catalog's map in memory, which refuses a local write of
   * a held value — or `'storage'`, which keeps besides it a reservation per value in the engine, the smallest sid of
   * its holders, moved at every landing in the same write set as the records (atomic where the engine has
   * transactions); backfilled at the open where a key comes to be checked so, dropped where it no longer is. A key's
   * own `check` says otherwise for that key. An engine without `capabilities.uniques` (`atRest()`) is an
   * `ArgumentError` for a key checked by the storage.
   */
  unique?: 'catalog' | 'storage';
  /**
   * Who writes the database (default `'one'`): one instance at a time — the lock, or the engine's lease — or
   * `'many'`: every instance writes, each through a SLOT of its own (the first free of `slots`, or `instance`'s, held
   * by a named lock): its own node — identity, origin, op log, chain — over the records every instance shares. A
   * local write lands with its log group in ONE transaction, its records at the rev it read them at; where another
   * instance moved one first it is read again and the write made again from its prepare (`ifMatch`, `swap`, an
   * insert's absence, the validator and the unique keys decided again), `retries` times, then
   * `ALX_ERR_WRITE_CONFLICT` — how often, how long and with what pause is `WritersOptions`' to say, a call's own
   * `retries` and `retryFor` over it. Every unique key is checked by the storage (a reservation claimed in the set), every
   * write lands at once (`defer: 0`), and the others' writes are heard through the engine's change stream. Needs an
   * engine with `capabilities.concurrent` (MongoDB with `transactions` and `changes`, SQLite, IndexedDB with a
   * channel). What one writer alone may do is refused (`ALX_ERR_MANY_WRITERS`, `details.feature`): `tag()` and a
   * database that has tags, `drop()`, `branch()`, `openShared()`, `replicate()`, an encrypted record (`'encrypted'`:
   * a sealed record is one node's, and every instance a node of its own), `copyEngine()` and `rotateAtRest()` of such a
   * database (`'copy'`), and `sync.unit()` and `createPipeline()` without a `sync.sharedLog` (`'hosting'`,
   * `'pipeline'`: an instance's own log is its slot's writes alone). What is a node's — its local documents, the nodes
   * it dials, its keys — is its SLOT's: name the instance (`instance`) where such state must follow the process, or a
   * restart into another free slot finds none of it (`storage.slot.unnamed`, told once); a follower (`readOnly`),
   * `lock: false` and `closeDuplicates` are `TypeError`s. One writer and several never write one database
   * at once: the first `'many'` open marks the database, an open without `writers: 'many'` is refused from then on
   * (`ALX_ERR_MANY_WRITERS`, `details.feature: 'one'`), and `'one'` given by name makes it one writer's again once no
   * slot is held (`ALX_ERR_LOCKED` while one is).
   */
  writers?: 'one' | 'many' | WritersOptions;
  /**
   * What the driver syntax (`@alexify/syncom/mql`, a plugin) lets a caller hand its methods: `regex: false` refuses a
   * pattern, a limit lowers one of its bounds. Nothing narrowed by default.
   */
  mql?: MqlOptions;
  /** The listener cap of the storage and its sync manager (default 100); exceeding it throws. */
  maxListeners?: number;
  /** The in-memory entry cache: the last `max` records read or written (default 5000); a live Record pins its own. */
  cache?: { max?: number };
  /** `'verify'` (default) re-checks a record against its chain block on a cold read; `'lazy'` trusts the file. */
  integrity?: 'verify' | 'lazy';
  /**
   * `false` keeps no hash-linked chain of what this node applied (a hub that
   * only replicates has nothing to audit): two file writes less per record,
   * reads lazy, and `validate()` rejects with `code: 'ALX_ERR_NO_CHAIN'`.
   */
  chain?: boolean;
  /**
   * The record catalog is persisted at close and, in between, every `flushEvery` changes (default 64) while it is
   * small, every sixteenth of its size as it grows, never more than half the log's `retention.ops` apart; the log
   * catches up the rest on the next open.
   */
  catalog?: { flushEvery?: number };
  /** The text index behind `$text`, one per searchable entity — `createSearch()` from `@alexify/syncom/search`. */
  search?: (entity: string) => TextIndex;
  schema?: S;
  /** Compiles entity schemas that are plain objects without `~standard`. */
  validator?: SchemaValidator;
  /** Who writes — stamped on every op as `actor`: a string, or a function asked per write. */
  actor?: string | (() => string | Promise<string>);
  /**
   * Mints record sids. A sid is a file name on every platform: letters,
   * digits, `.`, `_`, `-`, `@`, not starting with a dot, 128 characters at
   * most — anything else is refused with `code: 'ALX_ERR_INVALID_SID'`.
   */
  getSid?: () => string | Promise<string>;
  logger?: Logger | false;
  sync?: SyncOptions;
  /** Encrypt every record at rest by default (records then stay local). */
  encrypted?: boolean;
  /** Injected OpenTelemetry — see SyncomTelemetryOptions. */
  telemetry?: SyncomTelemetryOptions | SyncomTelemetryWriter;
  /** Lifecycle hooks — see StorageHooks. */
  hooks?: StorageHooks;
  /**
   * The plugins this storage runs with — `text` from `@alexify/syncom/text`,
   * `tree` from `/tree`… Registered per storage, never process-wide; a method
   * of a plugin not given here throws `ALX_ERR_PLUGIN_MISSING` naming the subpath.
   */
  plugins?: readonly Plugin<any>[];
}

// The collections a schema turns into properties on the storage object:
// `createDatabase({ schema: { entities: { Post: {} } } })` yields `storage.Post`. The
// record type of each is the schema's `Shapes` entry when it carries one,
// else what the entity's Standard Schema declares, else `RecordData`. A
// `Map` of entities is opaque to the type system and adds nothing.
type ShapesOf<S> = S extends { readonly shapes?: infer T } ? (T extends object ? T : {}) : {};
type EntitiesOf<S extends Schema> = S['entities'] extends { readonly [entityName: string]: SchemaEntity }
  ? S['entities']
  : {};
type EntityNames<S extends Schema> = (keyof ShapesOf<S> | keyof EntitiesOf<S>) & string;
type EntitySchema<S extends Schema, K extends string> = K extends keyof EntitiesOf<S>
  ? EntitiesOf<S>[K] extends { readonly schema: infer X }
    ? X
    : unknown
  : unknown;
type EntityOutput<S extends Schema, K extends string> = K extends keyof ShapesOf<S>
  ? ShapesOf<S>[K]
  : SchemaOutput<EntitySchema<S, K>>;
type EntityInput<S extends Schema, K extends string> = K extends keyof ShapesOf<S>
  ? ShapesOf<S>[K]
  : SchemaInput<EntitySchema<S, K>>;
export type Collections<S extends Schema> = [EntityNames<S>] extends [never]
  ? {}
  : { readonly [K in EntityNames<S>]: SyncomCollection<EntityOutput<S, K>, EntityInput<S, K>> };

/**
 * How one call is made again where another instance moved its records first (several writers, `writers: 'many'`),
 * over what `createDatabase({ writers })` says for the database. Every write method takes them, a transaction for
 * its `fn` (a write made through `tx` is the transaction's: its own are not read). With one writer nothing
 * conflicts and they are not read.
 */
export interface RetryOptions {
  /** How many times the call is tried, the first included (a positive integer): `1` makes it once — a transaction's `fn` runs once — and a conflict rejects at once. */
  retries?: number;
  /** For how long it is tried again, in ms: no try starts past it. Whichever of `retries` and `retryFor` comes first gives the call up. */
  retryFor?: number;
}

/** What `writers.onConflict` is told of a write that met a conflict, before it is made again. */
export interface WriteConflictInfo {
  /** A write of one record, or a transaction (`transact()`, a bulk, `modify()`, a patch batch). */
  readonly kind: 'write' | 'transact';
  /** The record written; of a transaction the first whose rev moved, `null` where none did (a unique value alone). */
  readonly sid: string | null;
  /** The records another instance moved first. */
  readonly sids: readonly string[];
  /** The unique values another record holds: `[entity, key, value, holder]`. */
  readonly uniques: readonly (readonly [string, string, string, string])[];
  /** The try that met the conflict, from 1. */
  readonly attempt: number;
  /** Ms since the call's first try. */
  readonly elapsed: number;
}

/**
 * `createDatabase({ mql })`: what the driver syntax (`@alexify/syncom/mql`) lets a caller hand its methods. Nothing
 * is narrowed by default — it is an API for the application's own code; an application that lets a request's caller
 * build a filter narrows it here. A setting of another shape, and a limit past the bound it lowers, is an
 * `ArgumentError` at the open.
 */
export interface MqlOptions {
  /**
   * Whether a pattern runs — a `RegExp`, a `$regex` — anywhere in a filter, an update, a projection or a pipeline.
   * `true` by default; `false` refuses one as an `ArgumentError`.
   */
  regex?: boolean;
  limits?: {
    /**
     * How many rows a stage of a pipeline that holds rows may hold: 100 000 by default, and at most. Lowered, it
     * holds a pipeline's leading `$sort` too.
     */
    stageRows?: number;
    /** How many letters a value a stage makes may hold (a text's, every key's and one each other value): 16 777 216 by default, and at most. */
    text?: number;
    /** How many stages a pipeline may have: 100 by default, and at most. */
    stages?: number;
    /** How many rows a pipeline may hand out: 100 000 by default, and at most. */
    rowsOut?: number;
    /** How long a pattern may be, in characters: 1 000 by default, and at most. */
    pattern?: number;
    /** How many documents one `insertMany()`, and operations one `bulkWrite()`, takes: no bound by default. */
    batch?: number;
  };
}

/** `createDatabase({ writers })` in full: who writes the database and, with several writers, how a write is made again after a conflict. */
export interface WritersOptions {
  /** `'many'` where left out: an object given is several writers' (`{ mode: 'one' }` alone is one writer by name, and takes nothing else). */
  mode?: 'one' | 'many';
  /** The slot this instance writes through, by name (a sid's characters): its node across restarts. Default: the first free of `slots`. */
  instance?: string;
  /** How many slots there are to take where no `instance` is named (default 64). */
  slots?: number;
  /** How many times a write is tried, the first included (default 8; `1`: never again). A peer's page is landed again as often. */
  retries?: number;
  /**
   * The pause before a write is made again: a random wait of up to `step` ms doubled at every try, `max` ms at most
   * (default `{ step: 4, max: 250 }`; `{ step: 0, max: 0 }` no pause at all).
   */
  backoff?: { step?: number; max?: number };
  /** For how long a write is tried again, in ms (default `Infinity`): no try starts past it, whatever `retries` leaves. */
  retryFor?: number;
  /**
   * The application's word on every conflict of a local write or transaction, asked before it is made again (never
   * past `retries` or `retryFor`, never for a peer's page): `false` gives the write up there
   * (`ALX_ERR_WRITE_CONFLICT`, `reason: 'refused'`), anything else lets it go on. A hook: it runs inside the
   * operation, a throw is the write's `HookError`, and a write to the database from it is `ALX_ERR_IN_HOOK`.
   */
  onConflict?: (info: WriteConflictInfo) => boolean | void | Promise<boolean | void>;
  /**
   * Over a shared log (`sync.sharedLog`): how often, in ms, the maintenance leader relays to the topic what a slot no
   * instance holds wrote and its hub never appended — a process gone before the topic took it (default 30 000; first
   * as the instance comes to lead).
   */
  relay?: number;
}

export interface StorageDataOptions extends RetryOptions {
  encrypted?: boolean;
  /** The actor of this write, over `createDatabase({ actor })`. */
  actor?: string;
}

export interface WriteOptions extends RetryOptions {
  actor?: string;
}

/** `update()` with a condition: the write is made only where the record matches `ifMatch` (the `query` plugin's), inside the queue. */
export interface UpdateOptions extends WriteOptions {
  ifMatch?: MangoQuery;
}

/**
 * `update()` written in operators — every key one of them, never with fields — each laid onto the
 * write API by the kind of its field: `$inc` is `inc()` (a register refuses it), `$addToSet`/`$pull`
 * are `add()`/`remove()` on a set and a last-writer-wins rewrite of an array a register holds,
 * `$push`/`$pop` a `push()`/`splice()` on a list (a text takes a string) and a rewrite of a
 * register's array (an absent field becomes one), `$min`/`$max` a set only where the comparison holds,
 * `$rename` an `unset` and a `set`. Decided inside the queue, written as one transaction.
 */
export interface UpdateOperators {
  readonly $set?: { readonly [field: string]: unknown };
  readonly $unset?: string | readonly string[] | { readonly [field: string]: unknown };
  readonly $inc?: { readonly [field: string]: number };
  readonly $addToSet?: { readonly [field: string]: unknown | { readonly $each: readonly unknown[] } };
  readonly $pull?: { readonly [field: string]: unknown | { readonly $in: readonly unknown[] } };
  readonly $push?: { readonly [field: string]: unknown | { readonly $each: readonly unknown[] } };
  readonly $pop?: { readonly [field: string]: 1 | -1 };
  readonly $min?: { readonly [field: string]: number | string | boolean };
  readonly $max?: { readonly [field: string]: number | string | boolean };
  readonly $rename?: { readonly [field: string]: string };
}

/** What a transaction (and a patch batch) takes: the actor of its ops, a `source` for their `commit` events, a `message` on every op (at most 1 024 characters, signed). */
export interface TransactOptions extends WriteOptions {
  source?: unknown;
  message?: string;
}

/**
 * The write API inside `transact()`: the storage's write methods — the
 * plugins' included — less `purge()`, plus `get()` and `has()` reading the
 * records as the transaction left them (through the lens, no read hooks).
 */
export interface Transaction extends TextMethods, TreeMethods {
  get<R = RecordData>(sid: string): Promise<R | null>;
  has(sid: string): Promise<boolean>;
  /** A new record under the sid its data names (`ALX_ERR_EXISTS` for a live one there), else a minted one. */
  insert(data: object, options?: WriteOptions): Promise<string>;
  set(sid: string, data: object, options?: WriteOptions): Promise<void>;
  /** The fields set, or the operators run — over what the transaction left; with `ifMatch`, whether it wrote. */
  update(
    sid: string,
    delta: object | UpdateOperators,
    options: UpdateOptions & { ifMatch: MangoQuery },
  ): Promise<boolean>;
  update(sid: string, delta: object | UpdateOperators, options?: WriteOptions): Promise<void>;
  swap(sid: string, changes: object, prev: object, options?: WriteOptions): Promise<boolean>;
  delete(sid: string, options?: DeleteOptions): Promise<void>;
  /** The record changed by a function, over what the transaction left it — the database's `modify()` within it. */
  modify<R = RecordData>(sid: string, fn: ModifyFn<R>, options?: WriteOptions): Promise<R | null>;
  unset(sid: string, fields: string | readonly string[], options?: WriteOptions): Promise<void>;
  inc(sid: string, key: string, value?: number, options?: WriteOptions): Promise<void>;
  add(sid: string, key: string, elements: readonly unknown[], options?: WriteOptions): Promise<void>;
  remove(sid: string, key: string, elements: readonly unknown[], options?: WriteOptions): Promise<void>;
  /** Never: a purge scrubs the log and is made on the storage. */
  purge(): never;
}

export interface StorageEntry {
  data: unknown;
  /** The replication bookkeeping; `null` for an encrypted (local) record. */
  meta: EntryMeta | null;
  encrypted: boolean;
  timestamp: number;
  block: string;
}

export interface Node {
  url: string;
  /** What it asks the host for. */
  scopes: string[];
  /** What the last hello granted of it, where that is less: what this node has of the host until the next one. */
  granted?: string[];
  /** The scopes it has there whose records are still to be fetched, `true` for all of them: a bootstrap the link did not survive. */
  unjoined?: true | string[];
  /** What the link carries: pushes and subscribes (`'both'`), subscribes alone (`'pull'`), pushes alone (`'push'`). */
  direction?: 'both' | 'pull' | 'push';
  enabled: boolean;
  lastSync: number | null;
  /** Where the subscription resumes from; `null` until the first page. */
  cursor: string | null;
  /** What the last hello learned; `null` before the first. */
  remote: { id: string; epoch: string; schema: SchemaInfo | null } | null;
  /**
   * This node's own streams as far as the peer is known to hold them
   * (`origin` / `origin@scope` → seq): what the log keeps its own ops for.
   */
  acked?: VersionVector;
}

/**
 * The contract of a log shared by several hubs (`createDatabase({ sync: { sharedLog } })`): structurally wrpc's
 * `BrokerLog`, so a broker's `.log` — the memory broker's, Redis Streams', NATS', Kafka's, AMQP's — fits with no
 * adapter, and so does `mongoSharedLog()` of `@alexify/syncom/mongodb`. `read` tails the topic live from `after` on
 * (or from the oldest entry, `from: 'earliest'`); an id of another log or one trimmed past fails with `code` 410, a
 * malformed one or one past the tip with 400.
 */
export interface SharedLogEntry {
  id: string;
  value: string;
  headers: Record<string, string>;
}

export interface SharedLogRead extends AsyncIterable<SharedLogEntry> {
  readonly ready: Promise<void>;
}

export interface SharedLog {
  name?: string;
  append(
    topic: string,
    value: string | Uint8Array,
    options?: { headers?: Record<string, string>; key?: string },
  ): Promise<string>;
  read(
    topic: string,
    options?: { after?: string | null; from?: 'latest' | 'earliest'; signal?: AbortSignal | null },
  ): SharedLogRead;
  parseId(text: unknown): string | null;
}

/** Whether `value` has the three functions of the shared-log contract. */
export function isSharedLog(value: unknown): value is SharedLog;

/** The structural check on an injected link: call/subscribe/on/off/close. */
export function isSyncLink(value: unknown): value is SyncLink;

export interface OutboundOptions {
  /** The receiver's node id: its own ops, and the merges made from its snapshot, are left out. */
  exclude: string;
  /** What the receiver holds. */
  vector: VersionVector;
  /** The scopes to select in; `null` (default) is every scope. */
  scopes?: string[] | null;
  /** The sender's node id: `first` reports its own streams… */
  own: string;
  /** …or every origin's (a branch merge). */
  allStreams?: boolean;
}

/**
 * What `log` has that a receiver lacks, by its version vector — the
 * selection a push and a branch merge make — and `first`, the first seq the
 * log retains per stream (`origin` / `origin@scope`): a receiver behind one
 * cannot be caught up from here. With `applyRemote()` on the other side,
 * the updates API of a transport of the application's own, no `sync` plugin
 * needed.
 */
export function outbound(log: OpLog, options: OutboundOptions): { ops: SyncOp[]; first: Record<string, number> };
/**
 * How two version vectors stand: -1 behind, 1 ahead, 0 equal, undefined
 * when concurrent (each ahead somewhere); a key one side lacks reads as 0.
 */
export function compareVectors(a: VersionVector, b: VersionVector): -1 | 0 | 1 | undefined;

/**
 * What the sync engine needs from a transport. Reconnecting, backing off and
 * resuming the subscription from its last event id are the link's job — a
 * WrpcClient does all three; `@alexify/syncom/wrpc` wraps one into this.
 */
export interface SyncLink {
  /**
   * A call to the host. `options.timeout` is wrpc's per-call deadline in ms, in place of the client's `callTimeout`:
   * the call that names an upload's stream passes the longest a timer holds, since it lasts as long as its bytes.
   */
  call(method: string, args: unknown, options?: SyncCallOptions): Promise<unknown>;
  subscribe(
    method: string,
    args: unknown,
    handlers: {
      lastEventId?: string;
      onData?: (value: unknown, eventId?: string) => void | Promise<void>;
      onError?: (error: Error & { code?: number }) => void;
      onEnd?: () => void;
    },
  ): { unsubscribe(): void; readonly lastEventId?: string };
  /** Binary-capable transports: the chunks of a stream the host announced — a snapshot page, a blob's bytes. */
  stream?(id: string): AsyncIterable<Uint8Array | string>;
  /**
   * Binary-capable transports: a stream of `size` bytes to the host — what an attachment's bytes go up as, in pieces,
   * bytes as bytes. A link without it sends them as base64 in a call.
   */
  createStream?(name: string, size: number): SyncLinkWritable;
  /** A fire-and-forget event to the host — what presence travels as; a link without it carries the ops alone. */
  send?(event: 'syncom/presence', data: unknown): void;
  /**
   * The link's own events, and the host's: `syncom/presence` (a presence update), `syncom/revoke` (`{ scopes }` taken
   * back), `syncom/greet` (this node may have more than it was granted: a hello brings it).
   */
  on(event: SyncLinkEvent, listener: (...args: unknown[]) => void): void;
  off(event: SyncLinkEvent, listener: (...args: unknown[]) => void): void;
  close(): void;
}

export type SyncLinkEvent = 'open' | 'close' | 'reconnect' | 'syncom/presence' | 'syncom/revoke' | 'syncom/greet';

/** What the engine hands a link's `call` beside the arguments — a wrpc `CallOptions` shape; a link may ignore it. */
export interface SyncCallOptions {
  /** The call's own deadline in ms, from 1 to 2^31 − 1: what a WrpcClient's `callTimeout` is for one call. */
  timeout?: number;
}

/**
 * The writing end of a link's stream — a wrpc (3.1 or later) writable's shape. `writeAll` writes every byte in
 * pieces, each when the transport takes it, and resolves false once the transport closed or the reader let go of
 * the stream (`closed` is then true, and `error` says why where the reader did). `end()` closes it, `terminate()`
 * cuts it short.
 */
export interface SyncLinkWritable {
  readonly id: string;
  readonly closed: boolean;
  readonly error?: { readonly code?: number; readonly message: string } | null;
  writeAll(bytes: Uint8Array, chunkSize?: number): Promise<boolean>;
  end(): void;
  terminate(): void;
}

/** A record of a snapshot page; a tombstone's `scope` is the one the record was in (its data is empty). */
export interface SnapshotRecord extends Entry {
  sid: string;
  scope?: string;
}

export interface SnapshotPage {
  records: SnapshotRecord[];
  cursor: string | null;
  eventId: string;
  vector: VersionVector;
}

export interface ApplyRemoteResult {
  /** Accepted ops — the skipped ones included; they moved the vector too. */
  applied: number;
  /**
   * Accepted but not applied here: a beforeApply hook returned `false`, the
   * record would not pass its entity's validator, its file could not be read,
   * it is sealed for this node, or the op waits for a newer schema version.
   */
  skipped: number;
  duplicates: number;
  gaps: number;
  /**
   * Refused before anything read them, neither logged nor relayed: not the
   * shape of an op (origin, seq, ts, type, a valid record sid or an advance
   * vector, no field nested deeper than 80 levels), or a stamp beyond
   * `sync.maxSkew` ahead of this node's clock — its own, or one its merge
   * meta holds.
   */
  malformed: number;
  /** Refused under `sync.signatures: 'require'` for carrying no signature, or an origin that is no key; neither logged nor relayed. */
  unsigned: number;
  /** Refused for a signature that does not verify against the origin, or a payload its digest does not match; neither logged nor relayed. */
  forged: number;
  /**
   * Refused under `bound` (a host's push): the record the op writes is
   * outside the pushing peer's scopes, before the op or after it, as this
   * node's `sync.scope` reads it; neither logged nor relayed.
   */
  outOfScope: number;
  /**
   * Refused as equivocation (`ALX_ERR_EQUIVOCATION`): another op than the one this
   * node holds at its seq of its stream, or one whose `prev` is not the
   * fingerprint of the op this node holds at the seq before it; neither
   * logged nor relayed.
   */
  equivocations: number;
  /** Ops refused — scrubbed and skipped here, named for the pusher; there only when something was. */
  refused?: Array<{
    /** The vector key `seq` counts in. */
    stream: string;
    origin: string;
    seq: number;
    scope: string | null;
    sid: string;
    /**
     * `authorizeWrite` said no, the op names another author than its user, the record is outside the pusher's scopes or
     * in another than the op says, or the op's schema version is too far ahead (`schema.aheadMax`).
     */
    reason: 'rule' | 'actor' | 'scope' | 'ahead';
  }>;
  /**
   * The records of the `refused` the pusher may read, each once, as they are with the page landed: what it undoes the
   * refused ops by. `data` and `meta` null for one this node holds nothing of; `seen` names the newest op of each stream
   * that is in the record.
   */
  records?: Array<(SnapshotRecord | { sid: string; data: null; meta: null }) & { seen: VersionVector }>;
  /** The sids of such records `records` had no room for (`unit({ pageBytes })` at a host): they come down its feed. */
  left?: string[];
  /** The streams of the `gaps`, by key: what this node holds of each and the first seq that came past it; there only when something was. */
  gapped?: Record<string, { held: number; offered: number }>;
  /** The streams moved by the word of `adoptFrom` on what a state it joined covers, by key; there only when something was. */
  adopted?: VersionVector;
}

/** The events a Database emits; listeners are contained. */
export interface StorageEvents {
  /** Every op applied here — local (`via` null) or from a peer (`via` names it). */
  change: (op: SyncOp, via: PeerRef | null, detail: { changes: Change[]; seq: number | null }) => void;
  /** A local document written or removed (`db.local`, a collection's): its full key and the value (null once deleted). */
  local: (event: { key: string; value: unknown }) => void;
  /** A local op is durable: what it changed, as copies — built only when someone listens. */
  commit: (event: CommitEvent) => void;
  /** One turn's ops durable and announced — a write, a transaction, a peer's page, a joined snapshot — with every change tagged by its record. */
  transaction: (event: TransactionEvent) => void;
  /** The log sealed a segment (and maybe dropped old ones): `floor` is where a resume is still possible. */
  log: (event: { kind: 'roll'; sealed: number; dropped: number; floor: number; segments: number }) => void;
  /**
   * The lease this instance holds the database by — the lock key's, a slot's (several writers), or the engine's own
   * (MongoDB): renewed; a renewal or a beat failed and is being retried (`late`, once per run of failures); gone to
   * another instance or given up (`lost` — with the `error` event `ALX_ERR_LEASE_LOST`).
   */
  lease: (event: { state: 'renewed' | 'late' | 'lost'; path: string; name: string }) => void;
  /**
   * A follower, or an instance of several writers, and the change stream it hears the others through: the stream lost
   * (`lost`, with the `error` event `ALX_ERR_FOLLOW_LOST`), and every record read again behind it once a reading
   * finished WHOLE over a stream still up (`recovered`: `ms` the loss lasted, `records` the reading read). A reading
   * that failed ends no loss: it is made again after a pause.
   */
  follow: (event: { state: 'lost' | 'recovered'; ms: number; records: number }) => void;
  /**
   * A peer's op refused by the field-kind rule (`ALX_ERR_OP_REFUSED`,
   * `rejected`), skipped because the record would not pass its entity's
   * validator (`ALX_ERR_OP_INVALID`, `entity`, `issues`), refused for a stamp
   * beyond `sync.maxSkew` (`ALX_ERR_SKEW`), or refused for its signature — once per
   * page, `op` the first refused and `count` how many (`ALX_ERR_BAD_SIGNATURE`,
   * `ALX_ERR_UNSIGNED`). `ALX_ERR_EQUIVOCATION`: a writer made two ops at one seq of one
   * stream — once per page, with the fingerprint held here and the one
   * received (`reason: 'seq'`), or the one held at the seq before and the
   * `prev` the op names (`'chain'`).
   */
  error: (
    error:
      | (SyncomError & {
          code:
            | 'ALX_ERR_OP_REFUSED'
            | 'ALX_ERR_OP_INVALID'
            | 'ALX_ERR_OP_UNREADABLE'
            | 'ALX_ERR_SKEW'
            | 'ALX_ERR_BAD_SIGNATURE'
            | 'ALX_ERR_UNSIGNED';
          op: SyncOp;
          count?: number;
          rejected?: Refusal[];
          entity?: string | null;
          issues?: ValidationIssue[];
        })
      | (SyncomError & {
          code: 'ALX_ERR_EQUIVOCATION';
          op: SyncOp;
          reason: 'seq' | 'chain';
          origin: string;
          scope: string | null;
          seq: number;
          held: string;
          received: string | null;
          count: number;
        })
      /** Records logged but not written — held in memory until they land (see Health). */
      | (SyncomError & { code: 'ALX_ERR_UNPERSISTED'; sids: string[]; quota?: true })
      /** The lease (the lock key's, a slot's, the engine's) went to another instance: read-only from here on. */
      | (SyncomError & { code: 'ALX_ERR_LEASE_LOST'; path: string; reason: string | null; slot: string | null; cause?: unknown })
      /** The change stream of a follower, or of an instance of several writers, ended: subscribed again, every record read again. */
      | (SyncomError & { code: 'ALX_ERR_FOLLOW_LOST'; path: string; reason: string | null; slot: string | null; cause?: unknown }),
  ) => void;
  /** A peer's batch is durable. */
  apply: (batch: ApplyBatchContext) => void;
  /**
   * A peer's op left a unique key shared by two records: `sid` (the op's)
   * and `other`. Both are kept — the application decides which yields. A key that comes to be checked by the storage
   * finds two records of one value already: `op` null, `other` the one that holds the reservation (the smallest sid).
   */
  conflict: (
    event:
      | {
          kind: 'unique';
          entity: string;
          fields: string[];
          sid: string;
          other: string;
          op: SyncOp | null;
        }
      | {
          /**
           * A peer's register write (a `set`'s or `write`'s field) stamped below the one this node holds: both
           * were made without seeing the other, and the newer stamp won. The op is applied for its other fields
           * and logged all the same; `winner` is what the field reads as here, `loser` what the op carried.
           */
          kind: 'register';
          sid: string;
          field: string;
          op: SyncOp;
          winner: { ts: number; origin: string; value: unknown };
          loser: { ts: number; origin: string; value: unknown };
        },
  ) => void;
  /**
   * `drift`: a peer runs this node's schema version with another snapshot
   * hash — two builds of "the same" schema that disagree. Reported after
   * hello on both sides; the link stays up. `ahead`: a peer's op is from a
   * newer version — applied as it is (`held` false) or held (`held` true).
   */
  schema: (
    event:
      | { kind: 'drift'; peer: PeerRef; version: number; hash: string; local: string }
      | { kind: 'ahead'; op: SyncOp; held: boolean },
  ) => void;
  close: () => void;
}

export interface RecordEvents {
  /** A staged assignment, or the record changing in storage (`null` once deleted). */
  update: (data: unknown, delta: unknown) => void;
}

// ---------------------------------------------------------------------------
// Plugins (src/plugin.js)

/**
 * A plugin module, registered per storage with `createDatabase({ plugins })` — never
 * process-wide. A kind module (`text` from `@alexify/syncom/text`, `tree`
 * from `/tree`) brings field kinds, how their ops apply and the storage
 * methods of its API; an API module brings methods and hooks over the core.
 * `Api` is the methods the plugin adds to the storage: a compile-time
 * shape, what `createDatabase()` intersects into its result.
 */
export interface Plugin<Api = {}> {
  readonly name: string;
  /** Phantom: the storage methods the plugin adds. Never read at run time. */
  readonly api?: Api;
}

/** The registry `createPlugins()` builds — frozen, per storage: the names registered and every kind's rank in the precedence. */
export interface Plugins {
  readonly names: readonly string[];
  readonly rank: { readonly [kind: string]: number };
}

/** Builds a registry from plugin modules; throws a TypeError naming what a module got wrong. */
export function createPlugins(modules: readonly Plugin<any>[]): Plugins;

type UnionToIntersection<U> = (U extends unknown ? (x: U) => void : never) extends (x: infer I) => void ? I : never;
/** The methods one plugin adds — distributed over a union, so each plugin of a list is read on its own. */
type ApiOf<Q> = Q extends Plugin<infer A> ? A : never;
/** The methods the plugins of `P` add to a storage, intersected. */
export type PluginMethods<P extends readonly Plugin<any>[]> = UnionToIntersection<ApiOf<P[number]>>;

/** What `openText()` takes. */
export interface TextHandleOptions {
  /** How long edits wait before they are logged, in ms: the storage's `defer` by default, 0 for the end of the turn. */
  window?: number;
  /** Who the edits say made them. */
  actor?: string;
  /** What their `commit` and `transaction` events carry as `source`: a value of the handle's own by default. */
  source?: unknown;
}

/** What a handle's observer hears with a delta. */
export interface TextHandleEvent {
  /** The handle's own edit, made just now. */
  local: boolean;
  /** The field is to be read again (`toString()`): no delta says the change — a reset, edits that could not be logged. */
  reset?: true;
  source: unknown;
}

/**
 * A synchronous editor's handle on one text field (`openText()`): edits are
 * made and read at once over the handle's reading — the field as announced,
 * with what was typed here on top — and logged a window later as one
 * transaction, keystrokes that continue each other as one op. Another
 * writer's ops reach it as deltas in its indices.
 */
export interface TextHandle {
  readonly sid: string;
  readonly field: string;
  /** The field as the handle reads it. */
  toString(): string;
  readonly length: number;
  slice(start?: number, end?: number): string;
  /** The field as runs of equal style, as `spans()` reads it: the handle's reading. */
  spans(): TextSpan[];
  /** Edits wait for the log: made and not flushed, or in a flush not settled yet. */
  readonly pending: boolean;
  /** Settles once every edit made so far is logged and landed; rejects with `ALX_ERR_UNLOGGED` when it could not be. */
  readonly flushed: Promise<void>;
  /** Inserts `text` at `index`, styled with `attributes` (a name to a value; null takes a style off). */
  insert(index: number, text: string, attributes?: Record<string, unknown>): void;
  /** Inserts an embed slot holding `marker` at `index` — an inline embed unless `isEmbed` says otherwise. */
  insertEmbed(
    index: number,
    marker: {
      type: string;
      parents?: readonly string[];
      attrs?: { [name: string]: unknown };
      isEmbed?: boolean;
    } | null,
    attributes?: Record<string, unknown>,
  ): void;
  delete(index: number, count: number): void;
  /** Styles `[index, index + count)`; a null value takes a style off, `embed` sets every embed slot's marker. */
  format(index: number, count: number, attributes: Record<string, unknown>): void;
  /** Makes `delta` the field's edits, at once — as `applyDelta()` does: marks, embeds and their markers; an insert is styled as it says. */
  applyDelta(delta: readonly DeltaOp[]): void;
  /** `listener(delta, event)` after every change of the field the handle reads; returns the function that stops it. */
  observe(listener: (delta: DeltaOp[] | null, event: TextHandleEvent) => void): () => void;
  /** Logs every edit made so far, as one transaction. */
  flush(): Promise<void>;
  /** Logs what waits, then stops following the field. */
  close(): Promise<void>;
  /** `error`: a flush that could not be logged (`ALX_ERR_UNLOGGED`). */
  on(event: 'error', listener: (error: SyncomError) => void): void;
  off(event: 'error', listener: (error: SyncomError) => void): void;
}

/** What the text plugin adds to a storage beyond its writes: the editor's handle, never inside a transaction. */
export interface TextHandleMethods {
  /** A synchronous handle on text field `key` of record `sid` (the record made by its first edit's flush when absent). */
  openText(sid: string, key: string, options?: TextHandleOptions): Promise<TextHandle>;
}

/** The storage methods the `text` plugin adds: lists and texts that merge by position (Fugue), marks, cursors. */
export interface TextMethods {
  /**
   * Splices list or text field `key` at `index`: removes `count` elements
   * and inserts `content` — an array for a list, a string for a text — in
   * their place. The first write decides the kind; elements merge by
   * position (Fugue), each writer's run whole. Creates the field, and the
   * record, when absent; rejects with `ALX_ERR_OUT_OF_RANGE` past the length.
   */
  splice(
    sid: string,
    key: string,
    index: number,
    count?: number,
    content?: string | readonly unknown[],
    options?: WriteOptions,
  ): Promise<void>;
  /** Appends `content` to list or text field `key` — a splice at the end. */
  push(sid: string, key: string, content: string | readonly unknown[], options?: WriteOptions): Promise<void>;
  /**
   * Makes text field `key` read as `text`: diffed inside the mutation queue
   * (Myers), one `splice` per hunk, last first, in one turn of the queue.
   * Resolves to how many ops it took.
   */
  updateText(sid: string, key: string, text: string, options?: WriteOptions): Promise<number>;
  /**
   * Marks visible range `[start, end)` of text field `key` with `name: value`.
   * `expand` says whether text typed at the edges takes the style ('after'
   * by default); per name the newest mark wins; `many` makes it stack with
   * every other of its name, removable only by id. Resolves to the mark's id.
   */
  mark(
    sid: string,
    key: string,
    start: number,
    end: number,
    name: string,
    value: unknown,
    options?: WriteOptions & { expand?: MarkExpand; many?: boolean },
  ): Promise<string | null>;
  /** Removes a style over `[start, end)` by name (under the reversed expand rule). */
  unmark(
    sid: string,
    key: string,
    start: number,
    end: number,
    name: string,
    options?: WriteOptions & { expand?: MarkExpand },
  ): Promise<void>;
  /** Switches one mark off by its id (what `mark()` resolved to) — the only way for a `many` mark. */
  unmarkById(sid: string, key: string, markId: string, options?: WriteOptions): Promise<void>;
  /** Text field `key` as runs of equal style, its embed slots told apart; raw (no lens, no read hooks); `null` unless the field is a text. */
  spans(sid: string, key: string): Promise<TextSpan[] | null>;
  /**
   * What list or text field `key` reads as now, as a token (0 for no such field): given to
   * `applyDelta({ expect, revision })` with the text read beside it, it spares comparing the text
   * while the field is still there. The same token, the same reading; a new one may read the same.
   */
  revision(sid: string, key: string): Promise<number>;
  /** Inserts an inline embed — one slot (U+FFFC) holding `{ type, parents: [], attrs, isEmbed: true }` — at `index` of text field `key`. */
  insertEmbed(
    sid: string,
    key: string,
    index: number,
    embed: { type: string; attrs?: { [name: string]: unknown } },
    options?: WriteOptions,
  ): Promise<void>;
  /** Starts a block at `index` of text field `key`: a block marker in one slot, the text after it up to the next marker its content. */
  splitBlock(
    sid: string,
    key: string,
    index: number,
    block: { type: string; parents?: readonly string[]; attrs?: { [name: string]: unknown } },
    options?: WriteOptions,
  ): Promise<void>;
  /** Removes the block marker at `index`, joining its content to the block before; rejects with `ALX_ERR_NOT_FOUND` when the slot is no marker. */
  joinBlock(sid: string, key: string, index: number, options?: WriteOptions): Promise<void>;
  /** Replaces the marker at `index` (last writer wins); rejects with `ALX_ERR_NOT_FOUND` when the slot is no marker. */
  updateBlock(
    sid: string,
    key: string,
    index: number,
    block: { type: string; parents?: readonly string[]; attrs?: { [name: string]: unknown }; isEmbed?: boolean },
    options?: WriteOptions,
  ): Promise<void>;
  /** The marker at `index` of text field `key`; `null` when the slot is no block marker and no embed, or the field is not a text. */
  block(sid: string, key: string, index: number): Promise<BlockMarker | null>;
  /** Text field `key` by block, in order; `null` unless the field is a text. */
  blocks(sid: string, key: string): Promise<TextBlock[] | null>;
  /** The name of the element at `index` of list field `key` — what a path under it is spelled with (`items/<name>/body`); `null` out of range or when the field is not a list. */
  elementAt(sid: string, key: string, index: number): Promise<string | null>;
  /** The names of the elements of list field `key`, in order; `[]` when the field is not a list. */
  elements(sid: string, key: string): Promise<string[]>;
  /**
   * A cursor into list or text field `key`: a place that survives edits
   * around it — before the element at `index`, or after the one before it.
   * `null` out of range or when the field is not a list or a text.
   */
  cursor(sid: string, key: string, index: number, options?: { side?: CursorSide }): Promise<string | null>;
  /** Where `cursor` is now; `null` once its place is gone. */
  index(sid: string, key: string, cursor: string): Promise<number | null>;
  /** Where `cursor` is now and which side it keeps to — `{ index, side }` — or `null` once its place is gone. */
  position(sid: string, key: string, cursor: string): Promise<CursorPosition | null>;
  /** `position()` of several cursors, in one read of the field. */
  positions(sid: string, key: string, cursors: readonly string[]): Promise<(CursorPosition | null)[]>;
  /** Who inserted the element at `index` of list or text field `key` — the node and the stamp of its run; `null` out of range or when the field is not a list or a text. */
  editorOf(sid: string, key: string, index: number): Promise<Editor | null>;
  /**
   * The changes of text field `field` (every text change when not given) composed into one delta
   * (Quill's form) over the reading before them; `null` when a change is no edit a delta can say
   * (a reset, an unset) — read the field again then.
   */
  toDelta(changes: readonly Change[], field?: string): DeltaOp[] | null;
  /**
   * Makes `delta` the edits of text field `key`, as one transaction; resolves to how many ops it took
   * and the field's revision after them.
   */
  applyDelta(
    sid: string,
    key: string,
    delta: readonly DeltaOp[],
    options?: TransactOptions & {
      /** The field's text the delta was made over: a field that reads otherwise inside the queue rejects with `ALX_ERR_STALE` before any op. */
      expect?: string;
      /** The revision handed back with that text (`applyDelta`, `revision()`): while the field is at it, the text is not compared. */
      revision?: number;
    },
  ): Promise<{ ops: number; revision: number }>;
  /**
   * Replaces the element at `index` of list field `key`: a register per
   * element, last writer wins, following the element through a concurrent move.
   */
  setAt(sid: string, key: string, index: number, value: unknown, options?: WriteOptions): Promise<void>;
  /**
   * Moves the element at `from` of list field `key` to `to`, its index once
   * it is out. Two nodes moving one element concurrently leave it once, at
   * the newer move's place; a move concurrent with a removal brings it back.
   */
  move(sid: string, key: string, from: number, to: number, options?: WriteOptions): Promise<void>;
}

/** The storage methods the `tree` plugin adds: a movable tree per field. */
export interface TreeMethods {
  /**
   * Puts node `node` of tree field `key` under `parent` (`null`: a root),
   * after sibling `after`, before sibling `before`, or last. Creates the
   * node, the field and the record when absent. Two nodes moving
   * concurrently so that each would hang under the other: the newer move
   * loses, on every node. Rejects with `ALX_ERR_CYCLE` for a parent under the node
   * and `ALX_ERR_NOT_FOUND` for a sibling not under `parent`; no op when the node
   * is already there.
   */
  treeMove(
    sid: string,
    key: string,
    node: string,
    parent?: string | null,
    options?: WriteOptions & { after?: string; before?: string },
  ): Promise<void>;
  /** Removes node `node` of tree field `key` with everything under it — a move under the trash. */
  treeRemove(sid: string, key: string, node: string, options?: WriteOptions): Promise<void>;
}

export interface Database {
  /** The files engine's backend — the adapter given to `createDatabase()` (wrapped when `durable`), or the platform's; `null` under a native engine. */
  readonly fsi: Fsi | null;
  /** The engine this database stores its bytes through — the one given, or the files engine over the backend. */
  readonly engine: Engine;
  readonly schema: Schema | null;
  /** The schema version and snapshot hash this node runs, with `previous` when `schema.json` differed; `null` without a schema. */
  readonly schemaInfo: SchemaStatus | null;
  readonly nodeId: string;
  /** `createDatabase({ sync: { signatures } })`: `'verify'`, `'require'` or `false`. */
  readonly signatures: 'verify' | 'require' | false;
  readonly path: string;
  /** What the database is called: the name given, the one it was first opened with, else its path. */
  readonly name: string;
  /** The record's `_id` — its storage's own id, never replicated — or undefined (no such engine, or not landed yet). */
  localIdOf(sid: string): LocalId | undefined;
  readonly log: OpLog;
  readonly vector: VersionVector;
  /** Whether every write is refused: opened with `readOnly: true` (a follower), or a writer whose lease was lost. */
  readonly readOnly: boolean;
  /** The names of the plugins this storage was opened with (`createDatabase({ plugins })`), in registration order. */
  readonly plugins: readonly string[];
  /** The names of the kind plugins among them — what `hello` tells a peer this node can hold. */
  readonly kinds: string[];
  /** The writer built from `createDatabase({ logger })`: every level a function, `false` silenced it. */
  readonly logger: Logger;
  /**
   * The telemetry writer built from `options.telemetry`. Opaque on purpose:
   * its shape is an implementation detail.
   * @experimental
   */
  readonly telemetry: unknown;

  on<E extends keyof StorageEvents>(event: E, listener: StorageEvents[E]): void;
  once<E extends keyof StorageEvents>(event: E, listener: StorageEvents[E]): void;
  off<E extends keyof StorageEvents>(event: E, listener?: StorageEvents[E]): void;
  listenerCount(event: keyof StorageEvents): number;
  listeners<E extends keyof StorageEvents>(event: E): StorageEvents[E][];
  eventNames(): (keyof StorageEvents)[];
  /**
   * The next `event`'s first argument; rejected with `signal.reason` where `signal` aborts first, its
   * listener taken off either way.
   */
  toPromise<E extends keyof StorageEvents>(
    event: E,
    options?: { signal?: AbortSignal },
  ): Promise<Parameters<StorageEvents[E]>[0]>;
  /** The application's listeners of `event`, or of every event, dropped; syncom's own (replication…) stay. */
  clear(event?: keyof StorageEvents): void;

  saveData(sid: string, data: unknown, options?: StorageDataOptions): Promise<void>;
  loadData(sid: string): Promise<unknown | null>;
  validate(options?: { last?: number; from?: string }): Promise<boolean>;
  validate(sid: string, data: unknown, blockHash: string): Promise<boolean>;
  /**
   * Writes a new record: under the sid its data names — its entity's composite sid, or the sid field's
   * value (a live record there is `ALX_ERR_EXISTS`, decided inside the queue) — else under a minted one.
   */
  insert(data: object, options?: StorageDataOptions): Promise<string>;
  has(sid: string): Promise<boolean>;
  /**
   * The record as it reads (the lens applied, the read hooks run), as a
   * copy: editing it changes nothing. With `at`, the record at that version
   * — folded from the log, or a tag's copy: rejects with `ALX_ERR_HISTORY_GONE`
   * when the log cannot give it exactly, `ALX_ERR_INVALID_VERSION` for a malformed
   * `at` or a seq this log has not reached, `ALX_ERR_TAG_NOT_FOUND`, `ALX_ERR_ENCRYPTED`
   * for an encrypted record's history. `R` types the result —
   * `get<Post>(sid)`; a collection's `get` knows its record type.
   */
  get<R = RecordData>(sid: string, options?: { at?: Version }): Promise<R | null>;
  /**
   * The record's past as this node's log holds it, newest first — one
   * version per op this node applied, with the record as it read after it.
   */
  history(sid: string, options?: { limit?: number; before?: string }): Promise<HistoryResult>;
  /**
   * Names the storage as it is now. A tag is kept on this node — the
   * catalog of the moment plus a copy of each record's file taken before
   * its first change after the tag — and read through `at(name)` or
   * `get(sid, { at: { tag: name } })`. Rejects with `ALX_ERR_TAG_EXISTS`.
   */
  tag(name: string): Promise<Tag>;
  /** Drops a tag; what the next older tag needs of its copies moves there. Rejects with `ALX_ERR_TAG_NOT_FOUND`. */
  untag(name: string): Promise<void>;
  /** The tags, oldest first. */
  tags(): Tag[];
  /** The storage as it was at tag `name`; throws `ALX_ERR_TAG_NOT_FOUND`. */
  at(name: string): TagView;
  /** The storage at any version the log can still give exactly — an event id, a stamp, `{ vector }` or `{ tag }` (then a `TagView`); the `versions` plugin's. */
  atVersion(at: Version): VersionView | TagView;
  /**
   * Who last wrote `field`: `{ origin, ts }` — the writer and stamp of a register's value, a counter's newest
   * increment, a list's, text's or tree's newest run, mark or move; `null` for a set (no stamps), a field the
   * record has not, a record that is not there. From the record's metadata, no I/O beyond the record.
   */
  lastEditorOf(sid: string, field: string): Promise<Editor | null>;
  /** Every node that wrote something the record still carries, sorted; `[]` for a record that is not there. */
  editorsOf(sid: string): Promise<string[]>;
  /**
   * The patches that turn the record as it was at `from` into how it is at
   * `to` (the present when omitted) — raw, no read hooks; a text's marks are
   * not diffed. Rejects as `get(sid, { at })` would for either version.
   */
  diff(sid: string, from?: Version, to?: Version): Promise<Patch[]>;
  /** Realizes patches as ops of this node's own, as one transaction; resolves to how many. */
  applyPatches(sid: string, patches: readonly Patch[], options?: TransactOptions): Promise<number>;
  /** Makes the record read as it did at `at`, with new ops that lead back; resolves to how many. */
  restore(sid: string, at: Version, options?: TransactOptions): Promise<number>;
  /**
   * Watches record `sid`: `listener(changes, event)` after every turn that
   * changed it — a local write, a transaction, a peer's page, a joined
   * snapshot — with the record's changes of that turn; under `path`, the
   * changes of that field, of what hangs under it and of a prefix of it,
   * and the whole record's. Returns the function that stops watching.
   */
  observe(sid: string, path: string | null, listener: Observer): () => void;
  observe(sid: string, listener: Observer): () => void;
  /**
   * Runs `fn(tx)` as one transaction: every write made through `tx` is one
   * op, appended with the others as one group once `fn` returns — all
   * durable or none, one chain block, each record's file written once, the
   * `commit` events after; `tx.get()`/`tx.has()` read the records as the
   * transaction left them. A throw from `fn` or a refused write leaves
   * nothing appended. Resolves to what `fn` returned, once landed. Under
   * several writers (`writers: 'many'`) a conflict runs `fn` again over the
   * records as they are now: keep what it counts inside it.
   */
  transact<T>(fn: (tx: Transaction) => T | Promise<T>, options?: TransactOptions): Promise<T>;
  /**
   * Rewrites the record as the ops its reading takes today — a `write` of
   * the registers, then one op per field of another kind (a text or a list
   * as one run, a tree as one move per node) — so what lies under it goes by
   * the reset rule here and on every peer, a text's marks laid again. `get()`
   * and `spans()` read the same, but for a list, text, set or tree that reads
   * empty, which is left out; the elements are named anew, so a cursor taken
   * before reads null and a stacking mark has a new id.
   * Resolves to how many ops it took; `0` for a record that is not there.
   */
  compact(sid: string, options?: TransactOptions): Promise<number>;
  set(sid: string, data: object, options?: StorageDataOptions): Promise<void>;
  delete(sid: string, options?: DeleteOptions): Promise<void>;
  /**
   * Forgets a record HERE, with no op: its file, pieces and catalog row removed, every entry of it in this node's
   * log scrubbed and flagged skipped (a replay applies none again; the stream keeps its headers, so no peer sees a
   * gap). Nothing reaches a peer — what a node does with the records of a scope a host took back. A later op of the
   * record from a peer makes it again.
   */
  forget(sid: string): Promise<void>;
  /** Forgets the record for good: a `purge` op no later write revives, and a scrub of its entries from the log — here and on every peer it reaches. */
  purge(sid: string, options?: WriteOptions): Promise<void>;
  /**
   * Sets the listed fields (a `set` op) — or runs the operators (`UpdateOperators`), each by the kind of
   * its field, as one transaction; with `ifMatch` (the `query` plugin's) only where the record matches,
   * decided inside the queue, resolving to whether it wrote.
   */
  update(
    sid: string,
    delta: object | UpdateOperators,
    options: UpdateOptions & { ifMatch: MangoQuery },
  ): Promise<boolean>;
  update(sid: string, delta: object | UpdateOperators, options?: WriteOptions): Promise<void>;
  /** Removes fields of any kind — one name or an array; a field the record does not hold is no op. An `unset` op: a register's tombstone an older concurrent `set` loses to. */
  unset(sid: string, fields: string | readonly string[], options?: WriteOptions): Promise<void>;
  inc(sid: string, key: string, value?: number, options?: WriteOptions): Promise<void>;
  /**
   * Adds `elements` to set field `key` — an observed-remove set: two nodes
   * that add concurrently both keep theirs, and an add a remove did not
   * observe survives it. Elements are JSON values, told apart by their text;
   * the set reads sorted by that text. Creates the field, and the record,
   * when absent.
   */
  add(sid: string, key: string, elements: readonly unknown[], options?: WriteOptions): Promise<void>;
  /** Removes from set field `key` the `elements` this node has seen added; one it never saw is left alone. */
  remove(sid: string, key: string, elements: readonly unknown[], options?: WriteOptions): Promise<void>;
  /**
   * Compare-and-swap: writes `changes` only if every field of `prev` still
   * holds its value, compared inside the mutation queue — two concurrent
   * swaps on one expectation cannot both pass. `false`, and no write, on a
   * mismatch; rejects when the record is absent.
   */
  swap(sid: string, changes: object, prev: object, options?: WriteOptions): Promise<boolean>;
  /**
   * Changes record `sid` by a function: `fn(copy)` runs inside the mutation queue over a copy of the
   * record as it reads, and what it leaves — what it returns, or the copy when it returns nothing — is
   * written as the ops that take the record there (a field changed, a field gone; `null` deletes), as one
   * transaction. Two calls on one record compose. Resolves to the record as it reads after, or null.
   */
  modify<R = RecordData>(sid: string, fn: ModifyFn<R>, options?: TransactOptions): Promise<R | null>;
  /**
   * Rebuilds the record from what the log holds of it — a file that fails
   * its integrity check, or is torn: the retained entries replayed from the
   * first whole-record op (`write`, `merge`, `delete`, `purge`), written with
   * a chain block of its own. Rejects with `ALX_ERR_UNRECOVERABLE` when the log holds
   * no such op (compacted away, never written here, encrypted). `ops` is how
   * many entries went in.
   */
  repair(sid: string): Promise<{ ops: number; alive: boolean }>;
  /** Every live sid, sorted — from the catalog, no I/O. */
  list(): Promise<string[]>;
  /** The collections by name, frozen — the same objects as `db.<Name>`; made again by `addCollections()` and `removeCollection()`. */
  readonly collections: { readonly [name: string]: SyncomCollection };
  /** The local documents of this database — the `local` plugin's (`ALX_ERR_PLUGIN_MISSING` without it). */
  readonly local: LocalStore;
  /** The attachments of this database — the `attachments` plugin's (`ALX_ERR_PLUGIN_MISSING` without it). */
  readonly attachments: AttachmentStore;
  /** The named locks of this database over its medium — the `locks` plugin's (`ALX_ERR_PLUGIN_MISSING` without it). */
  readonly locks: Locks;
  /**
   * Where what writes for the database as a whole runs (`cleanup(db, { leader: db.maintenance })`, a pipeline's
   * `leader`): this instance with one writer; with several (`writers: 'many'`), the holder of the named lock
   * `maintenance`, asked for in the background from the first live thing on.
   */
  readonly maintenance: Maintenance;
  /**
   * Defines collections after the open — each as an entity of `createDatabase({ schema })`
   * would be, in force from here over the records of its type; nothing is persisted
   * (add them after every open; the schema's hash in hello does not move). A name
   * defined already or taken by the database, or a malformed definition, is a
   * TypeError and nothing is taken. The `schema` plugin's (`ALX_ERR_PLUGIN_MISSING` without it).
   */
  addCollections(
    definitions: { readonly [name: string]: EntityDefinition } | ReadonlyMap<string, EntityDefinition>,
  ): Promise<void>;
  /** Forgets a collection's definition; the records stay. An unknown name is a TypeError. */
  removeCollection(name: string): void;
  /**
   * Drops the database: closed, then every store of it removed from the engine — the identity, the
   * records, the log, the tags, the chain. A node opened at the path again is a new node.
   */
  drop(): Promise<void>;
  /**
   * Runs `data` through an entity's validator the way a write would and
   * returns what it gives back (defaults filled, aliases resolved); rejects
   * with a ValidationError. Nothing is written.
   */
  check(entity: string, data: unknown): Promise<unknown>;
  /**
   * Moves every record of an older schema version to this one, through the lens: per record one `version` op
   * carrying what the lens changed — the names it removed, the registers it wrote — in a transaction of its own.
   * What the lens left as it read is not written: a text keeps its runs and marks, a counter its slots. A
   * counter, a set, a list, a text or a tree the lens renamed or rewrote is laid again by its kind. Resolves to
   * the records migrated and, per kind, the fields laid again. Idempotent; `entities` limits it to those
   * collections.
   */
  migrate(options?: {
    entities?: readonly string[];
    batch?: number;
    actor?: string;
  }): Promise<{ migrated: number; counters: number; sets: number; lists: number; texts: number; trees: number }>;
  /** A live `Document` of `sid` — `R` types its fields (`document<Post>(sid)`). */
  document<R = RecordData>(sid: string): Promise<SyncomDocument<R>>;
  /** The raw data of a cached entry (no lens), `null` when not cached, absent or deleted. */
  getCachedData<R = RecordData>(sid: string): R | null;
  /** Whether `sid` is a live record here — from the catalog, no I/O. */
  hasRecord(sid: string): boolean;
  /** The node's health as an operator reads it — queue, cache, catalog, log, chain, lock. No I/O. */
  stats(): StorageStats;
  /** The room the medium has, in bytes: the engine's own estimate (memory, SQLite, IndexedDB), the files engine's volume (`usage` null); null where the medium says nothing. */
  quota(): Promise<{ usage: number | null; quota: number | null }>;
  /** Asks the browser to keep this origin's storage out of eviction; true where nothing need be asked. */
  persist(): Promise<boolean>;
  /** Lands what waits — the writes in flight, then the deferred record files — so what was written is on disk. */
  flush(): Promise<void>;
  /**
   * `adoptFrom`: the node id whose own `advance` ops may move this node's
   * vector — the host a subscription is read from. Absent, an `advance` is
   * logged and relayed but grants nothing. `bound`: the scopes of the peer
   * that pushed the page — an op writing a record outside them is refused
   * (`outOfScope`); a host's `push` passes the peer's grant.
   */
  applyRemote(
    ops: readonly SyncOp[],
    options?: {
      via?: PeerRef | null;
      scopes?: readonly string[] | null;
      peer?: PeerRef | null;
      adoptFrom?: string | null;
      bound?: readonly string[] | null;
      /** The peer's node and the only `actor` an op of its may name, on a host that knows its users. */
      author?: { origin: string; actor: string | null };
      /** A host's rule on what the peer may write (see `SyncUnitOptions.authorizeWrite`). */
      authorize?: (context: {
        op: SyncOp;
        peer: PeerRef | null;
        current: RecordData | null;
        after: RecordData | null;
      }) => boolean | Promise<boolean>;
    },
  ): Promise<ApplyRemoteResult>;
  /** Records what a joined snapshot covers: the `advance` ops logged, one a scope, and the streams that moved; `null` where none did. */
  adoptVector(
    vector: VersionVector,
    options?: { via?: PeerRef | null; from?: string; proofs?: StreamProof[] | null },
  ): Promise<{ ops: SyncOp[]; vector: VersionVector } | null>;
  snapshot(options?: {
    cursor?: string | null;
    limit?: number;
    scopes?: readonly string[] | null;
    /** False: without the global records, for a peer that has them and asks for a scope more. */
    global?: boolean;
  }): Promise<SnapshotPage>;
  mergeSnapshot(
    records: readonly SnapshotRecord[],
    options?: { via?: PeerRef | null; from?: string },
  ): Promise<void>;
  close(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Queries (src/query/)

export interface MangoOperators {
  $eq?: unknown;
  $ne?: unknown;
  $in?: readonly unknown[];
  $nin?: readonly unknown[];
  $gt?: number | string | boolean;
  $gte?: number | string | boolean;
  $lt?: number | string | boolean;
  $lte?: number | string | boolean;
  $exists?: boolean;
  $regex?: RegExp | string;
  $options?: string;
  /** What the value is, in JSON's terms. */
  $type?: 'null' | 'boolean' | 'number' | 'string' | 'array' | 'object';
  /** An array of exactly this many elements. */
  $size?: number;
  /** `[divisor, remainder]` over a number. */
  $mod?: readonly [number, number];
  /** An array holding every one of these. */
  $all?: readonly unknown[];
  /** An array with an element matching the query — an object element by its fields, a scalar one by the operators. */
  $elemMatch?: MangoQuery<any> | MangoOperators;
}

/** What a field of type `V` is matched against: a value, an element (an array field holds a scalar value), or the operators. */
export type MangoMatch<V> = V | MangoOperators | (V extends readonly (infer E)[] ? E : never);

/**
 * `{ field: value }` is equality (a dotted path reaches into the record; an
 * array field holds a scalar value), `{ field: { $op } }` the operators,
 * `$and`/`$or` arrays of queries, `$not` one. `R` names the fields a query
 * may test — the record's own, `sid`, or any by a dotted path; `RecordData`
 * lets every name through.
 */
export type MangoQuery<R = RecordData> = {
  readonly [K in keyof R & string]?: MangoMatch<R[K]>;
} & {
  readonly [path: `${string}.${string}`]: unknown;
  readonly sid?: string | MangoOperators;
  readonly $and?: readonly MangoQuery<R>[];
  readonly $or?: readonly MangoQuery<R>[];
  /** None of these. */
  readonly $nor?: readonly MangoQuery<R>[];
  readonly $not?: MangoQuery<R>;
  /** Full-text search over the entity's `search` fields, top level only; rows come back best first unless ordered. */
  readonly $text?: string;
};

/** A row a cursor yields: the record as it reads, under its `sid`. */
export type QueryRow<R = RecordData> = R & { sid: string; _id?: LocalId };

/**
 * The cursor of `collection.select(query)`: immutable — every builder hands back a new cursor and
 * leaves this one as it was — run by `fetch()`, `count()`, `one()`, `watch()`.
 */
export interface Cursor<T = QueryRow> {
  /** Whether a document (its data, with or without `sid`) matches the cursor's query; the filter aside. */
  matches(doc: object): boolean;
  /** How the cursor is answered — the scan, the index chosen and how it is entered, whether the rows come sorted by it; a copy. */
  explain(): QueryPlan;
  order(field: string): this;
  desc(field: string): this;
  limit(n: number): this;
  offset(n: number): this;
  /** A predicate over the loaded row; a cursor with one always reads the records. */
  filter(fn: (row: T) => boolean): this;
  /** The fields each row carries (plus `sid`); a dotted field comes back under its dotted name. */
  projection(fields: readonly string[]): this;
  /** The declared references of `fields` resolved on every row — the record as `{ sid, …data }`, `null` where gone, an array for many; one read per field per page. */
  populate(fields: readonly string[]): this;
  fetch(): Promise<T[]>;
  count(): Promise<number>;
  one(): Promise<T | null>;
  /**
   * Calls `listener(rows)` now and whenever the rows change — kept as the collection changes without
   * running the cursor again, emitted only when a sid came, went or moved or a row reads as another;
   * every `watch()` of one query shares one run. Returns the stop function.
   */
  watch(listener: (rows: T[]) => void, options?: { onError?: (error: Error) => void }): () => void;
  /** Calls `listener(count)` now and whenever the number of matches moves — one in or out per change, never counted again. Returns the stop function. */
  watchCount(listener: (count: number) => void, options?: { onError?: (error: Error) => void }): () => void;
  /** The rows `fetch()` would give, read lazily `batch` (100) at a time by keyset: a result of any size in bounded memory. `for await` is this. */
  stream(options?: { batch?: number }): AsyncIterableIterator<T>;
  /** One page: `limit` rows at most and the token of the page after (null at the last); `after(next).page()` is the next. */
  page(): Promise<Page<T>>;
  /** The cursor from after the row a page's `next` names: keyset paging in the result's order (the keys, then the sid); `offset` does not apply. */
  after(next: PageToken): this;
  /** The distinct values of `field` among the matches, in the sort order, each once. */
  distinct(field: string): Promise<unknown[]>;
  /** The distinct values of `field` with how many matches hold each, in the sort order. */
  countBy(field: string): Promise<{ value: unknown; count: number }[]>;
  /**
   * The `k` matches nearest to `vector` by `field` (an array of numbers of the vector's length):
   * `[{ distance, row }]` nearest first — a scan over the matches, the `k` best kept as they are read
   * (`k` at most 1000, a vector of at most 4096 numbers). `distance`: `'cosine'` (the default),
   * `'euclidean'`, `'manhattan'`, `'dot'` (the negated product), or a function.
   */
  nearest(
    field: string,
    vector: readonly number[],
    k: number,
    options?: {
      distance?:
        | 'cosine'
        | 'euclidean'
        | 'manhattan'
        | 'dot'
        | ((a: readonly number[], b: readonly number[]) => number);
    },
  ): Promise<{ distance: number; row: T }[]>;
  /** Every match updated — fields or operators — as ONE transaction over the matches when it starts (10 000 at most, else a TypeError): `{ matched, written }`. */
  update(delta: object | UpdateOperators, options?: TransactOptions): Promise<WriteByQuery>;
  /** Every match changed by a function (see `modify()`), as ONE transaction: `{ matched, written }`. */
  modify(fn: ModifyFn<T>, options?: TransactOptions): Promise<WriteByQuery>;
  /** Every match deleted as ONE transaction; `data` rides on each tombstone: `{ matched, written }`. */
  delete(options?: TransactOptions & { data?: object }): Promise<WriteByQuery>;
  [Symbol.asyncIterator](): AsyncIterator<T>;
}

/** How a cursor is answered (`explain()`): over the collection's declared indexes, decided once. */
export interface QueryPlan {
  /** The text index's ranking, a sorted index, the posting lists of equalities, or every record of the collection. */
  scan: 'text' | 'index' | 'postings' | 'collection';
  /** The index chosen: its fields, or null. */
  index: string[] | null;
  /** The equality values the index is entered by, one per field of its prefix. */
  prefix: unknown[];
  /** A `$in` on the field after the prefix, scanned value by value (a few ordered values), or null. */
  in: { field: string; values: unknown[] } | null;
  /** The bounds on the field after the prefix, either side open, or null. */
  range: {
    field: string;
    lower: { value: unknown; inclusive: boolean } | null;
    upper: { value: unknown; inclusive: boolean } | null;
  } | null;
  /** Scanned backwards (a descending sort the index serves). */
  desc: boolean;
  /** The rows come in the result's order from the scan: a window is read as far as `offset + limit` and no further. */
  sortedByIndex: boolean;
  /** Only the catalog is read: the query's fields, the order's and the projection's are all indexed, and no filter. */
  covered: boolean;
  /** Whether the predicate still runs over what the scan yields. */
  residual: boolean;
  /** The indexed equalities the index did not decide: their posting lists are tested before a record is read. */
  narrow: { field: string; values: unknown[] }[];
  /** How many records the plan expects to read before the predicate: the scan's entries, the narrowest posting list, the window where sorted; null where nothing says. */
  estimate: number | null;
  /** How many sealed records of the collection a run reads whole beside the plan (see Sealed records). */
  sealed: number;
  /** What the query asks of its fields: an equality, a range, a sort — what an index advisor reads. */
  uses: { equalities: string[]; ranges: string[]; order: string[] };
}

/** What `collection.select()` takes beside the query: whether the collection's sealed records are read (true by default at the facade). */
export interface SelectOptions {
  sealed?: boolean;
}

/** Where a page ends: the last row's order keys and its sid — what `after()` takes. Opaque; JSON. */
export interface PageToken {
  readonly keys: readonly unknown[];
  readonly sid: string;
}

/** One page of a cursor: the rows, and the token of the page after (`null` at the last). */
export interface Page<T = QueryRow> {
  rows: T[];
  next: PageToken | null;
}

/** What a write by query resolves to: the matches when it started, and how many were written (a record gone meanwhile is skipped). */
export interface WriteByQuery {
  matched: number;
  written: number;
}

/** `delete()` with `data`: the fields the tombstone carries — in the `delete` change, never in `get()`. */
export interface DeleteOptions extends WriteOptions {
  data?: object;
}

/** A declared reference (`refs`) as a Document holds it: the sid, and the Document it names (its sid as JSON). */
export interface Reference {
  readonly sid: string;
  /** The live Document the reference names, or `null` when the record is not there. */
  document<R = RecordData>(): Promise<SyncomDocument<R> | null>;
  toJSON(): string;
}

/**
 * The methods of a live `Document`; `SyncomDocument<R>` adds a property per
 * field of `R`. `data()` is `null` for a record that is not there.
 */
export interface SyncomDocumentApi<R = RecordData> {
  readonly sid: string;
  /** The record's storage id (`db.localIdOf(sid)`): undefined where the engine keeps none. */
  readonly _id: LocalId | undefined;
  on<E extends keyof RecordEvents>(event: E, listener: RecordEvents[E]): void;
  once<E extends keyof RecordEvents>(event: E, listener: RecordEvents[E]): void;
  off<E extends keyof RecordEvents>(event: E, listener?: RecordEvents[E]): void;
  listenerCount(event: keyof RecordEvents): number;
  listeners<E extends keyof RecordEvents>(event: E): RecordEvents[E][];
  eventNames(): (keyof RecordEvents)[];
  /**
   * The next `event`'s first argument; rejected with `signal.reason` where `signal` aborts first, its
   * listener taken off either way.
   */
  toPromise<E extends keyof RecordEvents>(
    event: E,
    options?: { signal?: AbortSignal },
  ): Promise<Parameters<RecordEvents[E]>[0]>;
  clear(event?: keyof RecordEvents): void;
  data(): Promise<R | null>;
  delta(): Partial<R>;
  save(options?: WriteOptions): Promise<void>;
  /** The record(s) a declared reference names, as Documents: one or `null`, or an array of them (`null` where gone). */
  populate<T = RecordData>(field: string): Promise<SyncomDocument<T> | null | (SyncomDocument<T> | null)[]>;
  /** Removes fields; the storage-level `unset` with this record's sid. */
  unset(fields: string | readonly string[], options?: WriteOptions): Promise<void>;
  inc(key: string, value?: number, options?: WriteOptions): Promise<void>;
  /** Adds to a set field — `storage.add` with this record's sid. */
  add(key: string, elements: readonly unknown[], options?: WriteOptions): Promise<void>;
  /** Removes from a set field — `storage.remove` with this record's sid. */
  remove(key: string, elements: readonly unknown[], options?: WriteOptions): Promise<void>;
  /** Splices a list or text field — `storage.splice` with this record's sid. */
  splice(
    key: string,
    index: number,
    count?: number,
    content?: string | readonly unknown[],
    options?: WriteOptions,
  ): Promise<void>;
  /** Appends to a list or text field — `storage.push` with this record's sid. */
  push(key: string, content: string | readonly unknown[], options?: WriteOptions): Promise<void>;
  /** Makes a text field read as `text` — `storage.updateText` with this record's sid. */
  updateText(key: string, text: string, options?: WriteOptions): Promise<number>;
  /** Marks a range of a text field — `storage.mark` with this record's sid. */
  mark(
    key: string,
    start: number,
    end: number,
    name: string,
    value: unknown,
    options?: WriteOptions & { expand?: MarkExpand; many?: boolean },
  ): Promise<string | null>;
  /** Removes a style from a text field — `storage.unmark` with this record's sid. */
  unmark(
    key: string,
    start: number,
    end: number,
    name: string,
    options?: WriteOptions & { expand?: MarkExpand },
  ): Promise<void>;
  /** Switches one mark off by its id — `storage.unmarkById` with this record's sid. */
  unmarkById(key: string, markId: string, options?: WriteOptions): Promise<void>;
  /** The text field as runs of equal style — `storage.spans` with this record's sid. */
  spans(key: string): Promise<TextSpan[] | null>;
  /** Inserts an inline embed into a text field — `storage.insertEmbed` with this record's sid. */
  insertEmbed(
    key: string,
    index: number,
    embed: { type: string; attrs?: { [name: string]: unknown } },
    options?: WriteOptions,
  ): Promise<void>;
  /** Starts a block in a text field — `storage.splitBlock` with this record's sid. */
  splitBlock(
    key: string,
    index: number,
    block: { type: string; parents?: readonly string[]; attrs?: { [name: string]: unknown } },
    options?: WriteOptions,
  ): Promise<void>;
  /** Removes a block marker — `storage.joinBlock` with this record's sid. */
  joinBlock(key: string, index: number, options?: WriteOptions): Promise<void>;
  /** Replaces a marker — `storage.updateBlock` with this record's sid. */
  updateBlock(
    key: string,
    index: number,
    block: { type: string; parents?: readonly string[]; attrs?: { [name: string]: unknown }; isEmbed?: boolean },
    options?: WriteOptions,
  ): Promise<void>;
  /** The marker at an index of a text field — `storage.block` with this record's sid. */
  block(key: string, index: number): Promise<BlockMarker | null>;
  /** A text field by block — `storage.blocks` with this record's sid. */
  blocks(key: string): Promise<TextBlock[] | null>;
  elementAt(key: string, index: number): Promise<string | null>;
  elements(key: string): Promise<string[]>;
  /** A cursor into a list or text field — `storage.cursor` with this record's sid. */
  cursor(key: string, index: number, options?: { side?: CursorSide }): Promise<string | null>;
  /** Where a cursor is now — `storage.index` with this record's sid. */
  index(key: string, cursor: string): Promise<number | null>;
  /** A cursor's index and side — `storage.position` with this record's sid. */
  position(key: string, cursor: string): Promise<CursorPosition | null>;
  /** Who last wrote a field — `storage.lastEditorOf` with this record's sid. */
  lastEditorOf(field: string): Promise<Editor | null>;
  /** Every node that wrote something this record carries — `storage.editorsOf` with this record's sid. */
  editorsOf(): Promise<string[]>;
  /** Who inserted an element of a list or text field — `storage.editorOf` with this record's sid. */
  editorOf(key: string, index: number): Promise<Editor | null>;
  /** Watches this record — `storage.observe` with this record's sid; returns the function that stops it. */
  observe(path: string | null, listener: Observer): () => void;
  observe(listener: Observer): () => void;
  /** Replaces an element of a list field — `storage.setAt` with this record's sid. */
  setAt(key: string, index: number, value: unknown, options?: WriteOptions): Promise<void>;
  /** Moves an element of a list field — `storage.move` with this record's sid. */
  move(key: string, from: number, to: number, options?: WriteOptions): Promise<void>;
  /** Puts a node of a tree field under a parent — `storage.treeMove` with this record's sid. */
  treeMove(
    key: string,
    node: string,
    parent?: string | null,
    options?: WriteOptions & { after?: string; before?: string },
  ): Promise<void>;
  /** Removes a node of a tree field with its subtree — `storage.treeRemove` with this record's sid. */
  treeRemove(key: string, node: string, options?: WriteOptions): Promise<void>;
  delete(options?: DeleteOptions): Promise<void>;
}

/**
 * A live record: the methods, plus one getter/setter per field of the loaded
 * object — typed by `R` (`document<Post>(sid)`, a typed collection's
 * `record()`), any name and `unknown` under `RecordData`. A field named
 * like a method never shadows it; `data()` has it.
 */
export type SyncomDocument<R = RecordData> = SyncomDocumentApi<R> & { -readonly [K in keyof R]: R[K] };
/**
 * `Document<R>`: the live document, by its RxDB-style name. Importing it shadows
 * the DOM's `Document` inside that module — `SyncomDocument` is the same type
 * under a name that does not.
 */
export type Document<R = RecordData> = SyncomDocument<R>;

/**
 * What `modify(sid, fn)` runs over a copy of the record as it reads, inside the queue: what it returns —
 * or the copy, when it returns nothing — is the record after; `null` deletes it.
 */
export type ModifyFn<R = RecordData> = (
  record: R,
) => NoInfer<R> | null | undefined | void | Promise<NoInfer<R> | null | undefined | void>;

/** What a bulk write resolves to: the sids written, and a verdict per refused row — the row stays out, the rest go on. */
export interface BulkResult<I = RecordData> {
  success: string[];
  error: { index: number; sid: string | null; data: I; error: Error }[];
}

/** What a record says of one attachment: the register `_attachments/<name>`. */
export interface AttachmentEntry {
  /** SHA-256 of the stored bytes, hex. */
  digest: string;
  type: string;
  /** The bytes' length before compression. */
  length: number;
  encoding?: 'gzip' | 'deflate';
  /** `'public'` where the attachment is marked for a reader with no signature; absent, it is private. */
  access?: 'public';
}

/**
 * What a rule that says whether an attachment is public is asked with: `node` is the peer that asks, null for this
 * node's own call (a `put`, a `publish`, a `url`, a sweep); `data` is the record as this node holds it.
 */
export interface AttachmentPublicQuery {
  sid: string;
  name: string;
  entry: AttachmentEntry;
  data: RecordData;
  node: string | null;
}

export interface Attachment extends AttachmentEntry {
  bytes: Uint8Array;
}

/** An attachment read as a stream: the register and the bytes a chunk at a time. `length` is the whole attachment's, whatever range was asked. */
export interface AttachmentReading extends AttachmentEntry {
  bytes: AsyncIterable<Uint8Array>;
}

/**
 * What a `put` takes as an attachment's bytes. Bytes in hand — a Uint8Array, an ArrayBuffer, a view, a text
 * (UTF-8) — are put whole, 64 MiB at most. Bytes that come in pieces — a Blob or a File (`stream()`), a
 * ReadableStream (`getReader()`), an async iterable or an iterable of Uint8Arrays (a Node.js Readable, an upload's
 * body) — are written into the store as they go by, held whole nowhere, as many as the store takes for one blob.
 */
export type AttachmentSource =
  | Uint8Array
  | ArrayBuffer
  | ArrayBufferView
  | string
  | { stream(): { getReader(): unknown }; readonly size?: number }
  | { getReader(): unknown }
  | AsyncIterable<Uint8Array>
  | Iterable<Uint8Array>;

/** How far a put is: the plain bytes read so far, and how many there are where the source knows (a Blob's `size`), else null. */
export interface AttachmentProgress {
  bytes: number;
  size: number | null;
}

export interface AttachmentPutOptions {
  /** The media type the register says; `application/octet-stream` by default. */
  type?: string;
  /** `'public'` marks the attachment for a reader with no signature (`url()` then answers a URL that does not end). */
  access?: 'public';
  /** Stops a put of bytes that come in pieces at the next chunk: it rejects with the signal's reason and keeps nothing. */
  signal?: AbortSignal | null;
  /**
   * Told once a mebibyte at most while the bytes go by, and once more when the last went. Contained like any
   * listener: one that throws, or whose promise rejects, is logged (`listener.error`) and the put goes on.
   */
  onProgress?: ((progress: AttachmentProgress) => void) | null;
}

/**
 * A URL to an attachment's bytes for a reader without this database (`db.attachments.url()`): good until `expires`,
 * a time in milliseconds — null for a URL that does not end — and `public` where anyone may read it without a
 * signature.
 */
export interface AttachmentLink {
  url: string;
  expires: number | null;
  public: boolean;
}

/** `db.attachments` — the `attachments` plugin's. */
export interface AttachmentStore {
  /**
   * The bytes kept under the record as `name` (the engine's blobs store, by digest) and named on it. Rejects
   * `ALX_ERR_NOT_FOUND` for a record that is not there (before a byte is read or stored), `ALX_ERR_BLOB_TOO_LARGE` for
   * more than the store takes (bytes in hand: 64 MiB) and with what a source that failed threw — nothing of a put
   * that did not finish is kept.
   */
  put(sid: string, name: string, bytes: AttachmentSource, options?: AttachmentPutOptions): Promise<AttachmentEntry>;
  /**
   * The attachment named, its bytes WHOLE, or null; bytes this node lacks are asked of the peers it dials unless
   * `fetch: false` — none has them, `ALX_ERR_BLOB_NOT_FOUND`. An attachment past 64 MiB is `ALX_ERR_BLOB_TOO_LARGE`:
   * `stream()` reads it. `signal` ends the wait for a fetch.
   */
  get(
    sid: string,
    name: string,
    options?: { fetch?: boolean; signal?: AbortSignal | null },
  ): Promise<Attachment | null>;
  /**
   * The attachment named as a stream, or null: read from the store a part at a time, whatever its size; `start` and
   * `end` a slice of its own bytes. Bytes this node lacks are fetched into its store first unless `fetch: false`.
   * Held to what the register says as they go by (`ALX_ERR_BLOB_MISMATCH`); `signal` ends the stream with its reason.
   */
  stream(
    sid: string,
    name: string,
    options?: { fetch?: boolean; start?: number; end?: number; signal?: AbortSignal | null },
  ): Promise<AttachmentReading | null>;
  /**
   * A URL to the attachment's bytes, to hand to whoever reads them without this database — an `<img>`, a player, a
   * download — or null where the record names none. Signed by this node's blobs store where it signs URLs and holds
   * the bytes (`s3Blobs({ presigner })`), else by a host this node dials that answers them (`unit({ direct })`);
   * `ALX_ERR_BLOB_URL_UNAVAILABLE` where nobody does. `expires` is how many seconds it is good for: a minute by
   * default and a week at most here; a host's own default and at most its `maxExpires` there. The response says the
   * register's type and is a download for a type a browser may not show. Nothing checks the bytes behind a URL.
   * Over a store that publishes, a public attachment's URL is its published copy's, which does not end: public by
   * `isPublic` where the call names a rule, else by the node's (`attachments({ isPublic })`), else by the store's.
   */
  url(
    sid: string,
    name: string,
    options?: { expires?: number; isPublic?: ((query: AttachmentPublicQuery) => boolean) | null },
  ): Promise<AttachmentLink | null>;
  /** Whether this node holds the bytes of the attachment named. */
  has(sid: string, name: string): Promise<boolean>;
  list(sid: string): Promise<Array<AttachmentEntry & { name: string }>>;
  /**
   * Marks the attachment public — `access: 'public'` on its register, replicated — and lays its published copy now
   * where this node's store publishes (`s3Blobs({ publicUrl })`). The register, or null where the record names none.
   * The copy is laid only where the attachment is public by `isPublic` of this call, else by the node's rule
   * (`attachments({ isPublic })`), else by the store's: a node whose rule says no writes the mark and lays nothing.
   */
  publish(
    sid: string,
    name: string,
    options?: { isPublic?: ((query: AttachmentPublicQuery) => boolean) | null },
  ): Promise<AttachmentEntry | null>;
  /** Takes the mark back (replicated); the published copy is read by whoever has its URL until a `sweep()`. */
  unpublish(sid: string, name: string): Promise<AttachmentEntry | null>;
  /** Takes the name off the record (replicated); the bytes stay in the store until a `sweep()`. */
  remove(sid: string, name: string): Promise<void>;
  /**
   * The first half of a `put`: the bytes kept in the blobs store — `blobs`, this database's by default — and the
   * register that names them answered, NOT written (`stored`: how many bytes the store holds of them). What writes
   * the register itself calls it: the tabs' facade on a follower. `before(digest)` is awaited once the digest is
   * known and before the blob shows in the store.
   */
  store(
    name: string,
    bytes: AttachmentSource,
    options?: AttachmentPutOptions & { blobs?: Blobs; before?: ((digest: string) => void | Promise<void>) | null },
  ): Promise<{ entry: AttachmentEntry; field: string; stored: number }>;
  /** The register's field of a name: `_attachments/<name>`. */
  field(name: string): string;
  /**
   * Mark-and-sweep over the blobs store: every digest a live record, a tag's copy (`tags`, on by default) or a put in
   * flight names is kept, every other blob removed (`dryRun` counts alone). `ALX_ERR_READ_ONLY` on a follower. Over
   * a store that publishes, a copy no live register publishes is taken back too — by `isPublic` of this call, else
   * by the node's rule (`attachments({ isPublic })`), else by the store's own. A host whose UNIT alone names a rule
   * (`unit({ direct: { isPublic } })`) passes the same function here. A rule that throws publishes nothing.
   */
  sweep(options?: {
    dryRun?: boolean;
    tags?: boolean;
    isPublic?: ((query: AttachmentPublicQuery) => boolean) | null;
  }): Promise<AttachmentSweep>;
  /** The counts: puts, gets (the bytes read whole), the gets that fetched from a peer, the mismatches, the misses, the sweeps, the puts in flight. */
  stats(): AttachmentStats;
}

/** What `db.attachments.stats()` answers. */
export interface AttachmentStats {
  puts: number;
  gets: number;
  fetched: number;
  mismatches: number;
  missing: number;
  sweeps: number;
  pending: number;
}

/** What `db.attachments.sweep()` answers: the blobs the store held, the digests marked, the blobs removed, the puts in flight. */
export interface AttachmentSweep {
  blobs: number;
  marked: number;
  removed: number;
  pending: number;
  /** The write sessions nobody finished that the store took away with the sweep: none under `dryRun`. */
  sessions: number;
  /** The published copies taken back: those no live register publishes. Only over a store that publishes. */
  unpublished?: number;
}

/**
 * Local documents (`db.local`, `collection.local`; the `local` plugin of `@alexify/syncom/local`): JSON
 * values kept beside the records that never become an op — not logged, not in the catalog or a
 * snapshot, never at a peer. A key is a kv key (no `/`); a collection's store prefixes `<name>.`.
 */
export interface LocalStore {
  readonly local: true;
  /** The value under `key`, or null. */
  get<T = unknown>(key: string): Promise<T | null>;
  /** Writes a JSON value under `key`; resolves to it as JSON holds it. The changes of one key go one at a time. */
  set<T>(key: string, value: T): Promise<T>;
  /** Writes what `fn` answers over the value as it is (null for none); `undefined` back leaves the document as it is. */
  set<T>(key: string, fn: (current: T | null) => T | undefined): Promise<T | null>;
  delete(key: string): Promise<void>;
  /** The keys of this scope, sorted. */
  list(): Promise<string[]>;
  /** Calls `listener(value)` after every `set`/`delete` of `key` in this instance (null once deleted); returns the stop. */
  observe(key: string, listener: (value: unknown) => void): () => void;
  /** The same store under a prefix: keys `<prefix>.<key>`. */
  scoped(prefix: string): LocalStore;
}

/** `db.maintenance`: the shape of a shared database's leader. */
export interface Maintenance {
  readonly db: Database;
  /** Whether what writes for the whole database is this instance's now. */
  isLeader(): boolean;
  /** `make(db)` now and again at every change of the lock; answers what stops it for good. */
  live(make: (db: Database) => (() => void) | void | Promise<(() => void) | void>): () => void;
}

/** A named lock as `fn` holds it (`db.locks.request`). */
export interface HeldLock {
  readonly name: string;
  /**
   * The fencing token: above every one granted for the name before, among every instance over the medium (the
   * larger of one up and the clock in ms: its order means something, its distance nothing). Hand it to what the
   * lock guards — a write that carries a token below the newest one seen there is a stale holder's.
   */
  readonly token: number;
  /** Aborts when the lock is lost (`reason` the `ALX_ERR_LOCK_LOST` error) or the database closes (`ALX_ERR_CLOSED`). */
  readonly signal: AbortSignal;
}

export interface LockRequestOptions {
  /** Answer `fn(null)` at once where the name is held — by another instance or this one — instead of waiting. */
  ifAvailable?: boolean;
  /** How long to wait, in ms, before `ALX_ERR_LOCKED` (default 60 000; `Infinity` waits for good). */
  timeout?: number;
  /** Cuts the wait short: the request rejects with `signal.reason`. The lock, once held, is `fn`'s to let go of. */
  signal?: AbortSignal;
}

/**
 * The named locks of a database (`@alexify/syncom/locks`): one holder of a name at a time among every instance over
 * the medium — Web Locks in a browser, the engine's own (MongoDB), else the `locks` kv namespace held as the
 * database's lock is. Web Locks' shape.
 */
export interface Locks {
  /**
   * Holds `name` while `fn` runs and answers what `fn` answers; the lock is let go of once `fn` settles. A name is
   * letters, digits, `_ @ - .` (128 at most, no leading `.`, and no leading `@`: syncom's own locks). The requests of one name queue in one instance; a
   * request of a name from inside its own `fn` is an `ArgumentError` (Node). Rejects with `ALX_ERR_LOCK_LOST` (or
   * `ALX_ERR_CLOSED`) where the lock was lost before `fn` settled, whatever `fn` answered.
   */
  request<T>(name: string, fn: (lock: HeldLock) => T | Promise<T>): Promise<T>;
  request<T>(
    name: string,
    options: LockRequestOptions & { ifAvailable: true },
    fn: (lock: HeldLock | null) => T | Promise<T>,
  ): Promise<T>;
  request<T>(
    name: string,
    options: LockRequestOptions & { ifAvailable?: false },
    fn: (lock: HeldLock) => T | Promise<T>,
  ): Promise<T>;
  request<T>(name: string, options: LockRequestOptions, fn: (lock: HeldLock | null) => T | Promise<T>): Promise<T>;
  /** What this instance holds (in the order granted) and waits for (in the order asked). */
  query(): LocksSnapshot;
}

export interface LocksSnapshot {
  /**
   * What this instance holds, in the order granted: `since` when the lock was granted (ms), `expiresAt` when its
   * lease lapses unless renewed (ms) — `null` where a lock is never lost (Web Locks).
   */
  held: Array<{ name: string; token: number; since: number; expiresAt: number | null }>;
  /** What it waits for, in the order asked: `since` when the request was made (ms). */
  pending: Array<{ name: string; since: number }>;
}

/** What a collection emits: what the catalog decided of a record of its own, once per landing. */
export interface CollectionEvents {
  change: (event: { sid: string; action: 'insert' | 'update' | 'remove' }) => void;
  /** A record joined the collection: written, or revived. */
  insert: (event: { sid: string }) => void;
  update: (event: { sid: string }) => void;
  /** A record left it: deleted, purged, encrypted, or of another collection now. */
  remove: (event: { sid: string }) => void;
}

/**
 * A collection, `storage.<Entity>`. `R` is the record as it reads, `I` what
 * a write takes — a Standard Schema's input, defaults and aliases not yet
 * applied; both `RecordData` unless the schema says more (see `Collections`).
 */
export interface SyncomCollection<R = RecordData, I = R> {
  readonly name: string;
  /** The local documents under this collection's prefix — the `local` plugin's. */
  readonly local: LocalStore;
  on<E extends keyof CollectionEvents>(event: E, listener: CollectionEvents[E]): void;
  once<E extends keyof CollectionEvents>(event: E, listener: CollectionEvents[E]): void;
  off<E extends keyof CollectionEvents>(event: E, listener?: CollectionEvents[E]): void;
  listenerCount(event: keyof CollectionEvents): number;
  /**
   * The next `event`'s first argument; rejected with `signal.reason` where `signal` aborts first, its
   * listener taken off either way.
   */
  toPromise<E extends keyof CollectionEvents>(
    event: E,
    options?: { signal?: AbortSignal },
  ): Promise<Parameters<CollectionEvents[E]>[0]>;
  clear(event?: keyof CollectionEvents): void;
  /**
   * Writes a new record: under the sid its data names (the entity's composite sid, or its sid
   * field — a live record there is `ALX_ERR_EXISTS`, decided inside the queue), else under a minted one.
   */
  insert(data: I, options?: StorageDataOptions): Promise<SyncomDocument<R>>;
  /** Writes the record its data names whole, new or not (`set()` by the named sid; a TypeError without one). */
  upsert(data: I, options?: StorageDataOptions): Promise<SyncomDocument<R>>;
  /** Writes the record its data names unless a live one is there, inside the queue; the Document either way. */
  insertIfAbsent(data: I, options?: WriteOptions): Promise<SyncomDocument<R>>;
  /** Every row as `insert()` would write it, as ONE transaction with a verdict per row; more than 10 000 rows is a TypeError. */
  bulkInsert(rows: readonly I[], options?: TransactOptions): Promise<BulkResult<I>>;
  /** Every row as `upsert()` would write it, as ONE transaction with a verdict per row. */
  bulkUpsert(rows: readonly I[], options?: TransactOptions): Promise<BulkResult<I>>;
  /** Every sid deleted, as ONE transaction with a verdict per row: an absent or foreign one is `ALX_ERR_NOT_FOUND`. */
  bulkRemove(sids: readonly string[], options?: TransactOptions): Promise<BulkResult<string>>;
  /** Changes the record by a function inside the queue — the database's `modify()`; `ALX_ERR_NOT_FOUND` for a record of another collection. */
  modify(sid: string, fn: ModifyFn<R>, options?: TransactOptions): Promise<R | null>;
  /**
   * Deletes every record of the collection — tombstones that replicate, or with `purge` purges
   * scrubbed from the log — in pages of 500, each one transaction; the definition stays.
   */
  remove(options?: WriteOptions & { purge?: boolean }): Promise<{ removed: number }>;
  get(sid: string, options?: { at?: Version }): Promise<R | null>;
  /**
   * A cursor over this collection — see Cursor; the query names the record's fields, or any by a dotted path. The
   * collection's sealed (`encrypted: true`) records are read at the key holder unless `{ sealed: false }`.
   */
  select(query?: MangoQuery<R>, options?: SelectOptions): Cursor<QueryRow<R>>;
  count(query?: MangoQuery<R>, options?: SelectOptions): Promise<number>;
  /** The live records of `sids` that are this collection's, as a Map by sid — one read of the engine for the ones not cached; a sid absent, gone or foreign is left out. */
  findBySids(sids: readonly string[]): Promise<Map<string, R>>;
  /** The distinct values of `field` among the records matching `query`, in the sort order. */
  distinct(field: string, query?: MangoQuery<R>): Promise<unknown[]>;
  /** The distinct values of `field` with how many records hold each. */
  countBy(field: string, query?: MangoQuery<R>): Promise<{ value: unknown; count: number }[]>;
  /** Replaces the record wholesale, stamped as this collection's. */
  set(sid: string, data: I, options?: StorageDataOptions): Promise<void>;
  delete(sid: string, options?: DeleteOptions): Promise<void>;
  /**
   * Sets the listed fields — the record's own, or any by path (`'profile/city'`); `$type` may not be
   * among them — or runs the operators (`UpdateOperators`); with `ifMatch`, only where the record
   * matches, resolving to whether it wrote.
   */
  update(
    sid: string,
    delta: (Partial<I> & PathFields) | UpdateOperators,
    options: UpdateOptions & { ifMatch: MangoQuery<R> },
  ): Promise<boolean>;
  update(sid: string, delta: (Partial<I> & PathFields) | UpdateOperators, options?: WriteOptions): Promise<void>;
  unset(sid: string, fields: string | readonly string[], options?: WriteOptions): Promise<void>;
  /** The live Document of `sid` — of this collection, or `ALX_ERR_NOT_FOUND`. */
  document(sid: string): Promise<SyncomDocument<R>>;
}
/** `Collection<R, I>`: a collection, by its RxDB-style name. */
export type Collection<R = RecordData, I = R> = SyncomCollection<R, I>;

/** `Database.Collection`: what `db.<Entity>` is an instance of (a type, not an export of the package). */
export interface SyncomCollectionConstructor {
  readonly prototype: SyncomCollection;
  new <R = RecordData, I = R>(database: Database, name: string): SyncomCollection<R, I>;
}

/** `Database.Document`: what `db.document(sid)` resolves to an instance of (a type, not an export of the package). */
export interface SyncomDocumentConstructor {
  readonly prototype: SyncomDocument;
  new <R = RecordData>(sid: string, database: Database): Promise<SyncomDocument<R>>;
}

export interface DatabaseConstructor {
  readonly prototype: Database;
  new <S extends Schema = Schema, const P extends readonly Plugin<any>[] = []>(
    options?: StorageOptions<S> & { plugins?: P },
  ): Promise<Database & Collections<S> & PluginMethods<P>>;
  Collection: SyncomCollectionConstructor;
  Document: SyncomDocumentConstructor;
  // The default `getSid` — synchronous in both halves, unlike the crypto three.
  generateSid(): string;
}

export const Database: DatabaseConstructor;

export namespace Database {
  export type DatabaseDocument<R = RecordData> = SyncomDocument<R>;
  export type DatabaseCollection<R = RecordData, I = R> = SyncomCollection<R, I>;
}

/** The options of `createDatabase()` under the new name (`StorageOptions` keeps its name). */
export type DatabaseOptions<S extends Schema = Schema> = StorageOptions<S>;

/**
 * Opens a database. The result's type follows the options: a collection per
 * entity of `schema` (typed by the schema's `Shapes` or the entity's
 * Standard Schema, `RecordData` otherwise) and the methods of every plugin
 * in `plugins`. Both are inferred — no type arguments to pass.
 */
export function createDatabase<S extends Schema = Schema, const P extends readonly Plugin<any>[] = []>(
  options?: StorageOptions<S> & { plugins?: P },
): Promise<Database & Collections<S> & PluginMethods<P>>;
/**
 * Drops a closed database: every store of it removed from the engine — the one given, or the files
 * engine over `fsi` (the platform's by default). Held while it is taken: another instance's open
 * database is `ALX_ERR_LOCKED`, never emptied under it; a path that holds nothing is nothing to do.
 */
export function dropDatabase(path: string, options?: { engine?: Engine; fsi?: Fsi }): Promise<void>;
