'use strict';

// The engine's front: a Database opens a directory (through an injected
// backend), owns the mutation queue every write runs in, and lends its
// collaborators to the three write paths — the local one in src/commit.js,
// a peer's batch in src/apply.js, a bootstrap page in src/bootstrap.js.
// Records live in src/entries.js, what the application holds in
// src/document.js and src/collection.js, the options in src/options.js. The API of the field kinds
// beyond registers is src/fields.js and the versions API src/versions/api.js,
// both over the same lent core: this file keeps a delegate per method.

const { Emitter, generateUUID, createLogger, taskScope, estimateStorage, persistStorage } = require('./utils.js');
const { sha256, hashText } = require('./crypto/digest.js');
const { OpLog, isAppliedHere } = require('./log.js');
const { isWaiting, heldOver, heldSids, waitingOf } = require('./hold.js');
const { ProofStore } = require('./proofs.js');
const { takenOf } = require('./word.js');
const { EntryStore } = require('./entries.js');
const { Document } = require('./document.js');
const { Collection } = require('./collection.js');
const {
  commit,
  commitAtOnce,
  conflictPause,
  triesOf,
  againAfter,
  transact,
  prepareOp,
  applyLocal,
  MISMATCH,
  ABSENT,
} = require('./commit.js');
const fieldMethods = require('./fields.js');
const patchMethods = require('./patches.js');
const blame = require('./blame.js');
const { applyBatch, checkPage } = require('./apply.js');
const { snapshotPage, mergeBatch, adopt, readingOf } = require('./bootstrap.js');
const { applyOp, isAlive, keepScope, kindOf, kindsOf } = require('./ops.js');
const { keepRev } = require('./local-id.js');
const { Clock } = require('./vector.js');
const { notify, runHook, normalizeHooks } = require('./hooks.js');
const { project, namedSid, sidReason } = require('./schema/entity.js');
const defaultFsi = require('./fsi.js');
const { checkFsi } = require('./backend.js');
const { checkEngine, checkEngineDb, kvNamespace } = require('./engine.js');
const { readOnlyDb, leasedDb } = require('./readonly.js');
const { withFields } = require('./logger.js');
const registry = require('./registry.js');
const { filesEngine } = require('./files/files.js');
const { acquireLock, peekLock } = require('./lock.js');
const { manyWriters, manyWritersSaying } = require('./many-writers.js');
const {
  WRITERS_FILE,
  slotFile,
  readOrigins,
  slotNames,
  isMarkedMany,
  heldSlots,
  refuseHeldSlots,
  slotView,
  acquireSlot,
} = require('./slot.js');
const { acquireNamed, sweepCounts } = require('./named-lock.js');
const { reservedKeys, syncReservations } = require('./reservations.js');
const { Maintenance } = require('./maintenance.js');
const { Catalog, isTextIndex } = require('./catalog.js');
const { DISABLED, isWriter, writerOf, traced, now } = require('./telemetry/writer.js');
const { GLOBAL_SCOPE } = require('./scope.js');
const { normalizeStorageOptions } = require('./options.js');
const {
  isPlainObject,
  isRecordSid,
  invalidSid,
  isStreamName,
  VALIDATED,
  MAX_ACTOR,
  asJson,
  deepEqual,
} = require('./shape.js');
const { isOperators } = require('./operators.js');
const { NO_COLLECTION_METHODS, checkOrm, withCollectionMethods, tombstone, operate, modifyIn } = require('./writes.js');
const { dropDatabase } = require('./drop.js');
const { Observers } = require('./observe.js');
const { DeferredWindow } = require('./defer.js');
const { fieldName, triesIn } = require('./args.js');
const { compose, composeData, decompose } = require('./compose.js');
const { diffViews } = require('./patch.js');

const {
  COMMIT,
  REFRESH,
  SOURCE,
  PLUGINS,
  CURSOR,
  SIGNER,
  REWIND,
  DB,
  CREATE,
  WARM,
  MINT,
  VIEW,
  CHANGED,
  LISTEN,
  COLLECTION_METHODS,
  TOPIC,
} = require('./symbols.js');
const { missing, HOME } = require('./plugin.js');
const { SyncomError, isQuotaError, ArgumentError, DataError } = require('./errors.js');
const { loadIdentity } = require('./identity.js');

// The sids a `storage.unpersisted` line names; past them it says how many.
const UNPERSISTED_NAMED = 32;

// What a storage without the schema plugin runs with: no entities, version 1.
const NO_SCHEMA = Object.freeze({ version: 1, entities: new Map(), snapshot: undefined, ahead: 'apply', view: null });

// The hooks a storage accepts (`createDatabase({ hooks })`). Writes and reads run
// their hooks inside this storage; the apply pair runs per peer batch.
const STORAGE_HOOKS = ['beforeWrite', 'afterWrite', 'beforeRead', 'afterRead', 'beforeApply', 'afterApply'];

// A method's refusal of its arguments is a rejection, never a throw (the method delegates have no async
// frame): what the write API's methods wrap their call in.
const attempt = (fn) => {
  try {
    return fn();
  } catch (error) {
    return Promise.reject(error);
  }
};

// Who an op says made it: a string of MAX_ACTOR characters at most (it rides in the signed header
// every node hashes; a peer's past the bound is malformed), null for nobody.
const actorName = (actor) => {
  if (actor === null || actor === undefined) return null;
  // What the caller or its actor function handed in may be any value, a symbol too: String() names it.
  const name = String(actor);
  if (name.length > MAX_ACTOR) throw new ArgumentError(`actor must be at most ${MAX_ACTOR} characters`);
  return name;
};

// What `addCollections()` takes, by name: a Map as it is, a plain object's own keys in their order; null otherwise.
const definitionsOf = (defs) => {
  if (defs instanceof Map) return defs;
  if (!isPlainObject(defs)) return null;
  const given = new Map();
  const names = Object.keys(defs);
  for (let i = 0; i < names.length; i++) given.set(names[i], defs[names[i]]);
  return given;
};

// The ops that leave a record's whole state behind them — where a repair
// can start replaying from. A purge counts even scrubbed; the others not.
const WHOLE = new Set(['write', 'merge', 'delete']);

const NOOP = () => {};

// How many records a collection defined after the open indexes at a time, inside the queue.
const REINDEX_PAGE = 500;
// The records another instance changed are read again a page at a time — what was heard while a page was read
// joins the next, each sid once — and past HEARD_MAX waiting every record is read again instead (`#catchUp`).
const HEARD_PAGE = 500;
// The derived rows of the catalog one write set lays, and the rows one listing answers (several writers' open).
const ROWS_PAGE = 500;
const ROWS_LIST = 5000;
const HEARD_MAX = 50_000;
// A change stream that ends again while its loss is being made good is asked for again after this long, doubled at
// every try, jittered, MAX_FOLLOW_BACKOFF at most.
const FOLLOW_BACKOFF = 250;
const MAX_FOLLOW_BACKOFF = 30_000;
// The chain blocks cold reads verified are kept parsed, the least lately used let go of past this many RECORDS
// named between them: a block of a batch names hundreds, a block of several writers one — eight blocks whatever
// they held was a miss a record for a scan in sid order over blocks laid in write order.
const VERIFIED_RECORDS = 16_384;
// How old the count of the reservations `stats().uniques` answers may be before the engine is asked again, in ms.
const RECOUNT_EVERY = 60_000;
// How far apart the instance that leads the maintenance sweeps the counts of the lock names long unused, in ms.
const NAMES_SWEEP_EVERY = 24 * 60 * 60 * 1000;
// What a rebuild of several writers asks of `EntryStore.index`: the row of a record a page read, without its check
// against the chain and without the entry kept — a read of the record verifies it, as any cold read. One writer's
// rebuild (no catalog to read back: the rare path) checks every record still, and leaves out one that fails.
const BARE = Object.freeze({ verify: false });
// What hearing another instance's writes asks of it: a record that does not read rejects (`#reread` counts it), the
// row alone or the record checked.
const BARE_THROWN = Object.freeze({ verify: false, isThrown: true });
const THROWN = Object.freeze({ isThrown: true });
// A record another instance wrote, heard (several writers): read without its check against the chain — a block read
// and hashed twice a record heard was most of a hearing — and kept, as any read keeps it: verified when read cold.
const UNCHECKED_THROWN = Object.freeze({ verify: false, isThrown: true, keep: true });
// The head of a catalog store whose rows several writers land with their records: no index key of any build, so one
// writer that opens over it rebuilds (its catalog is one as of a log position, which these rows are not).
const SHARED_ROWS = '~rows';

// The root namespace's key that says what the database is called (src/database.js #loadName).
const NAME_FILE = 'name.json';
// How many origins that are no slot's an instance of several writers remembers before it starts over.
const STRANGERS_MAX = 10_000;
// How long a step of a close may take before it is said (`close.step.slow`), in ms.
const CLOSE_SLOW = 5000;

const createDatabase = (options) => new Database(options);

// Whether a proper prefix of the path `field` is among `prefixes` (a Set): `a` or `a/b` for `a/b/c`.
const isUnder = (field, prefixes) => {
  for (let at = field.indexOf('/'); at !== -1; at = field.indexOf('/', at + 1)) {
    if (prefixes.has(field.slice(0, at))) return true;
  }
  return false;
};

class Database extends Emitter {
  #path;
  // What the database is called — the name given, the one it was first opened with (`name.json`), else its path —
  // and what every log record of it carries (`{ db }`).
  #name;
  #logFields;
  // What the open said of its lock before the database's name was read — the slot held, a takeover — said once it is
  // (`#sayHeld`): a line before carried the path as `db`.
  #heldLines = [];
  // Several writers: the records a write is being made for, each the tail of its writes in the order they were asked
  // (`#again`) — the promise the newest one settles.
  #lanes = new Map();
  // What the process registry keys this writer by (src/registry.js): the engine given, else the files engine's backend.
  #medium;
  #isRegistered = false;
  // What settles once this writer's open is done, whichever way: held in the registry beside it (`#register`).
  #opening = null;
  #identity = null;
  #seal = null;
  #chain = null;
  #schemaHook = null;
  #cursor = null;
  // A Mango query as a predicate over `{ sid, ...record }` — the query plugin's (`ifMatch`).
  #matches = null;
  // The `[SOURCE]` seam, built once at the first access and frozen: its members read the database's state as it is.
  #source = null;
  // The query plugin's `stats()`, for `stats().query`; null without the plugin.
  #queryStats = null;
  // The local documents (`db.local`) — the local plugin's.
  #local = null;
  // The attachments (`db.attachments`) — the attachments plugin's.
  #attachments = null;
  // The named locks (`db.locks`) — the locks plugin's: let go of at the close, before the engine closes.
  #locks = null;
  // The methods the api plugins put on every collection (`collection: { methods, writers }`, src/writes.js).
  #collectionMethods = NO_COLLECTION_METHODS;
  #settings;
  #log = null;
  #entries = null;
  #tags = null;
  #core = null;
  #records = null;
  #reaper = null;
  // The observers of records (`observe()`, src/observe.js).
  #observers = new Observers(this, () => this.#logger);
  // Live Records refreshed as get() reads — the lens, the read hooks —
  // after the write that changed them, one after another.
  #refreshed = Promise.resolve();
  #refreshing = 0;
  #sync = null;
  #cacheMax;
  #verify;
  // The chain blocks cold reads verified lately, by hash (`{ block, weight }`, the records it names) — each parsed
  // and hashed ONCE: a batch of N records is one block N long, and N reads of its records parsed and hashed it N
  // times (10 000 records read in 19 s). `#blocksWeight` is the records the kept blocks name between them.
  #blocks = new Map();
  #blocksWeight = 0;
  #catalog = null;
  #catalogSave = null;
  #flushEvery;
  // The engine the database stores its bytes through, and its database of stores (src/engine.js).
  #engine;
  #db = null;
  #lock = null;
  #lockOptions;
  // How the database is held: through a lock key, or the engine's own lease — and the lease's renewals heard.
  #lockKind = 'kv';
  // Several writers (`writers: 'many'`): this instance's slot — its name, and the handle of the engine its lock is
  // held through (the database's own, apart from the slot's) — and how many times a write is tried again.
  #isMany = false;
  // A follower of several writers (`readOnly` beside `writers: 'many'`, or over a database marked several instances'):
  // no slot, no place in the pool, nothing written — the rows read from the engine, the records others land heard
  // through its change stream and read without their chain block (a slot's chain is indexed under the slot).
  #isManyFollower = false;
  // Several writers: the origins of the database's slots, and the origins known to be no slot's (`#learnOrigins`).
  #siblings = null;
  #strangers = null;
  // What writes for the database as a whole runs where this says (`db.maintenance`): this instance with one writer,
  // the holder of the named lock `@maintenance` with several.
  #maintenance = null;
  // Several writers: the batches whose landing failed (a peer's page), `{ sids, fromSeq, toSeq }` in log order, held
  // here and landed again — in the background, a pause that grows between tries (`#relandLater`), or at once where a
  // local write meets one of their records. Held until the next open, the instance could not write such a record:
  // its entry carries no rev, so every try of a write of it met the conflict, the medium healthy (review №12, R-6).
  #heldBatches = [];
  // Whether `storage.slot.unnamed` was told (`#slotBound`).
  #isSlotTold = false;
  #relanding = { timer: null, tries: 0, running: null };
  // The write sets staged for the groups on their way, by the group's own entries (`#stageLanding`): a group that
  // failed leaves its set to nobody. Keyed by first seq, the next group handed those seqs — a peer's page, which
  // stages nothing — took the failed one's set for its own and laid a write that never landed.
  #staging = new WeakMap();
  #slot = null;
  #slotHandle = null;
  // The maintenance leader's relay of the slots no instance holds to the shared log under way, or null.
  #relaying = null;
  // Several writers: the rows this instance derived at its open from records that had none of its definitions — the
  // rev each record was read at, by sid — laid in the engine by the maintenance leader alone (decision 7 of review
  // №12: every instance laying its own made two builds lay every row again at each other's every open); and the
  // laying under way, which the close waits for.
  #unsavedRows = null;
  #layingRows = null;
  #retries = 0;
  #unleash = null;
  // Whether the lease's renewals are failing now (`late`, until one lands): `stats().lock.late`.
  #isLeaseLate = false;
  // A follower (`readOnly: true`), or a writer whose lease was lost: every write is ALX_ERR_READ_ONLY.
  #isReadOnly = false;
  #isLeaseLost = false;
  // The engine's own blobs store, past the wrapper that refuses a follower's writes (the `[SOURCE]` seam's
  // `blobStore`); undefined where the engine keeps none.
  #rawBlobs;
  // What another instance wrote, heard through the engine's change stream (a
  // follower): read one message after another; what came before the
  // collections were up waits.
  #heard = Promise.resolve();
  // The records heard of and not read again yet (each once), and whether their reader is queued or running.
  #heardSids = new Set();
  #isRereading = false;
  #hearTimer = null;
  #unhear = null;
  #isHearing = false;
  #heardEarly = [];
  #schema = null;
  #entities = null;
  // The unique keys the storage keeps reservations of, by collection: `[{ name, fields }]` (src/entries.js).
  #reservations = new Map();
  // The names of the collections removeCollection() took away: their property is undefined now, never deleted from the
  // instance, and free for addCollections() to take again.
  #removed = new Set();
  // The collections, by name, as one frozen object (`db.collections`); made again when one is added or removed.
  #collections = Object.freeze({});
  // Who hears of every plan a cursor makes (`indexAdvisor` of @alexify/syncom/inspect).
  #advisors = new Set();
  // The text index factory (`createDatabase({ search })`), kept for a collection defined after the open.
  #search = null;
  #version = null;
  #schemaHash = null;
  #schemaPrevious = null;
  #lens = null;
  // The schema plugin's `migrateRecord`: what a local write to a record of an older version runs first (src/commit.js).
  #upgrade = null;
  #ahead = 'apply';
  #aheadMax = Infinity;
  #proofs = null;
  #held = null;
  #actor;
  #getSid;
  #logger;
  #otel;
  #lockWaitMs = 0;
  // The engine's write sets: how many, how many failed, the time they took (ms) — `stats().engine`.
  #engineStats = { writes: 0, failures: 0, ms: 0 };
  // A follower's: the records heard through the change stream, the re-reads that failed, the catch-ups run.
  #followStats = { heard: 0, failed: 0, caughtUp: 0, lost: 0, recovered: 0 };
  // Several writers: the conflicts their writes met — made again, and given up.
  #conflictStats = { retried: 0, exhausted: 0 };
  // The unique keys' side of `stats()`: the duplicates a backfill found since the open, and how many reservations
  // the storage held when the engine last counted them (`countedAt`; null until it did, and where it keeps none) —
  // when a count was last asked for, and the one under way.
  #uniqueStats = { duplicates: 0, reservations: null, countedAt: null };
  #countAsked = 0;
  #counting = null;
  // What closes with the database BEFORE it seals (the seam's `closing(fn)`): a block that keeps state of its own
  // in the engine — a connector's checkpoint — is waited for while the engine is open. The `close` event is told
  // last, after the engine closed, and an event is never waited for.
  #closers = new Set();
  // The engine's sweep of the temporary files a crash left (the files engine's), under way from the open on.
  #tidying = null;
  // What stops a sweep still on its way at the close (`#tidy`).
  #tidyStop = null;
  // The leader's sweep of the lock names' counts: the timer of the next one, the one under way.
  #namesSweep = { timer: null, running: null };
  // A change stream lost and not made good yet: since when (null: none), how often it ended (`count`), the tries
  // to subscribe again, the timer of the next, and whether a reading of every record is queued or running.
  // A loss of the change stream: since when, how many, the run of tries and the pause of the last (`pause`), when the
  // stream asked for last came up (`upSince`), the timer of the next ask, whether a reading is queued — and the run of
  // readings that did not finish, with the timer of the next one.
  #lost = {
    since: null,
    count: 0,
    tries: 0,
    pause: FOLLOW_BACKOFF,
    upSince: null,
    timer: null,
    isReading: false,
    reads: 0,
    readTimer: null,
  };
  // What was heard and could not be read: a pause that grows before the set is read again, and whether every record
  // must be read again (the set let go of past its bound, a reading of them all that did not finish).
  #hearRetries = 0;
  #isOverflowing = false;
  #options;
  #nodeId = null;
  #clock = new Clock();
  #scopeOf;
  #maxSkew;
  // The records whose held stamp ran past the skew allowed, told once each.
  #skewed = new Set();
  #limits;
  #plugins;
  // What a transaction's `tx` carries (#transaction): `[name, method]`, the
  // field methods and the plugins' — a plugin's in place of a field's.
  #txMethods = [];
  // Local writes whose record files wait (`createDatabase({ defer })`, src/defer.js).
  #defer = 0;
  #window = null;
  // Local writes appended but not yet on disk: sid → the entries the record's
  // in-flight ops leave it as, oldest first, each with its log position —
  // what the write paths build on while the disk is waited for outside the
  // queue. The landings — the disk, the file, the hooks, the listeners —
  // run one after another, in log order.
  #inflight = new Map();
  #inflightCount = 0;
  // The unique keys the records in flight hold — `entity\0fields\0key` → the sids, and per record its pairs — kept
  // as a record takes off and settles, so `#conflicts` checks an op against them at once: a scan of every record in
  // flight per op was N² views while a batch of N landed behind another (two batches of 4 000 rows, 7 s).
  #inflightKeys = new Map();
  #inflightPairs = new Map();
  // The sids in flight whose view the lens has not composed yet: checked by hand.
  #inflightUnkeyed = new Set();
  #landings = Promise.resolve();
  // Landing steps queued and not yet done: while there is one, a write
  // lands behind it, through the chain — never at once, ahead of it.
  #slowSteps = 0;
  // The editors' handles open on this storage (src/text/handle.js): flushed
  // before a flush(), a tag() and a close() — what they hold is not logged yet.
  #edits = new Set();
  // What the handles follow the `transaction` event with, by record sid, under
  // ONE listener of the storage's (as src/observe.js does for observe()): a
  // handle never counts against maxListeners, and a turn reaches the handles
  // of the records it touched alone.
  #followers = new Map();
  #following = null;
  // The run offsets reserved while a handle is open, per field (src/text/kind.js extendsRun).
  #extents = new Map();
  // How the local writes went: made at once (src/commit.js commitAtOnce), through the queue, or
  // folded into the write before them (coalesced) — `stats().commits`.
  #commits = { fast: 0, queued: 0, coalesced: 0 };
  // The one close, once called: a second call waits for it, never seals twice.
  #closing = null;
  // Whether a write may be made at once (#fastCommit): set at open, once the
  // plugins have set up — nothing asynchronous on the write path.
  #canIssueFast = false;
  #signatures;
  #encrypted;
  #hooks;
  #inHook = 0;
  // The async context a transaction's (or a `modify()`'s) function runs in: a write made through the
  // database from inside it would wait for the queue the function holds (ALX_ERR_IN_TRANSACTION); one made
  // meanwhile by anyone else queues. Node's async context; the browser half tells neither apart.
  #task = taskScope();
  #queued = 0;
  #queue = Promise.resolve();
  #isClosed = false;

  // The default sid generator, exposed so it stays reachable and stubbable.
  // `generateUUID` never touches `this`, so the reference is safe to store
  // unbound in `#getSid`.
  static generateSid() {
    return generateUUID();
  }

  constructor(options = {}) {
    const settings = normalizeStorageOptions(options);
    super({ maxListeners: settings.maxListeners });
    this.#options = options;
    this.#settings = settings;
    this.#path = settings.path;
    this.#name = settings.name;
    this.#logFields = { db: settings.name };
    this.#lockOptions = settings.lock;
    this.#isReadOnly = settings.readOnly;
    this.#isMany = settings.writers.mode === 'many' && !settings.readOnly;
    this.#isManyFollower = settings.writers.mode === 'many' && settings.readOnly;
    this.#retries = this.#isMany ? settings.writers.retries : 0;
    this.#cacheMax = settings.cacheMax;
    this.#verify = settings.verify;
    this.#flushEvery = settings.flushEvery;
    this.#getSid = settings.getSid ?? Database.generateSid;
    this.#actor = settings.actor;
    this.#encrypted = settings.encrypted;
    this.#scopeOf = settings.scope ?? (() => GLOBAL_SCOPE);
    this.#maxSkew = settings.maxSkew;
    // What the op model is told to bound (src/ops.js applyOp): the pending
    // work of a list or text field. Every fold of the log runs under it too.
    this.#plugins = settings.plugins;
    const methods = { ...fieldMethods, ...settings.plugins.methods };
    for (const name of Object.keys(methods)) this.#txMethods.push([name, methods[name]]);
    this.#limits = { pendingMax: settings.pendingMax, plugins: settings.plugins };
    this.#defer = settings.defer;
    this.#window = new DeferredWindow(settings.defer, {
      hold: (sid, entry) => this.#entries.hold(sid, entry),
      landing: (task) => this.#landing(task),
      land: (touched, from, to) => this.#land(touched, from, to),
      applied: (position) => this.#log.applied(position),
      saveCatalog: () => this.#flushCatalog(),
      recordFlush: (elapsed, records) => this.#otel.recordFlush(elapsed, records),
    });
    this.#signatures = settings.signatures;
    // Live Records, weakly: one the application still holds pins its cache
    // entry and follows the record; one it dropped is collected, and its
    // slot here with it.
    this.#records = new Map();
    this.#reaper = new FinalizationRegistry((sid) => {
      const ref = this.#records.get(sid);
      if (ref !== undefined && ref.deref() === undefined) this.#records.delete(sid);
    });
    this.#logger = withFields(createLogger(options.logger), this.#logFields);
    this.#otel = DISABLED;
    this.#engine = this.#engineOf(options);
    this.#hooks = normalizeHooks(options.hooks, STORAGE_HOOKS, 'Storage');
    // Several writers: the application's word on a write that met a conflict runs as a hook — inside the queue,
    // contained as one (`core.hook('onConflict', info)`, src/commit.js `settleConflict`).
    this.#hooks.onConflict = this.#isMany ? settings.writers.onConflict : null;
    return this.#init();
  }

  // The engine: the one given, or the files engine over the backend —
  // node:fs or OPFS by default, anything with the five functions when
  // injected. `durable` is the engine's to honour at `open()` (the files
  // engine wraps every write with the adapter's fsync, where it has one —
  // the same for a files engine built by hand). An engine and a backend
  // together make no sense: refused.
  #engineOf(options) {
    if (options.engine !== undefined) {
      if (options.fsi !== undefined) {
        throw new ArgumentError('createDatabase({ engine, fsi }): an engine or a backend, not both');
      }
      this.#medium = options.engine;
      return checkEngine(options.engine, 'createDatabase({ engine })');
    }
    const fsi = checkFsi(options.fsi === undefined ? defaultFsi : options.fsi, 'createDatabase({ fsi })');
    this.#medium = fsi;
    return filesEngine(fsi);
  }

  // Where this database is, for a message: its path, and its name where that is another.
  #where() {
    return this.#name === this.#path ? `at ${this.#path}` : `'${this.#name}' at ${this.#path}`;
  }

  // A second writer of this process over the same medium and path (src/registry.js), before its engine opens:
  // refused at once under `lock: 'fail'` (ALX_ERR_LOCKED, as the lock would after the engine opened), waited for
  // through the lock under `'wait'`, or — `closeDuplicates` — the instance before it closed first (a module a dev
  // server reloads opens its database again while the one before it is still open). A follower and `lock: false`
  // hold nothing here.
  async #checkDuplicate() {
    if (this.#isReadOnly || this.#lockOptions === null) return;
    // An open of the same database still on its way is judged once it is done (src/registry.js `openingAt`).
    const opening = registry.openingAt(this.#medium, this.#path);
    if (opening !== null) await opening;
    const held = registry.openAt(this.#medium, this.#path);
    // One that lost its lease or is closing writes nothing more: the lock decides.
    if (held === null || held.stats().closed || held.stats().lock?.lost === true) return;
    if (this.#settings.closeDuplicates) {
      await held.close().catch((cause) => this.#logger.warn({ event: 'open.duplicate.close.failed', err: cause }));
      this.#logger.info({ event: 'open.duplicate.closed', path: this.#path });
      return;
    }
    if (this.#lockOptions.mode !== 'fail') return;
    throw new SyncomError(`Database ${this.#where()} is open in this process already`, {
      code: 'ALX_ERR_LOCKED',
      path: this.#path,
    });
  }

  // Held in the registry once the lock is this instance's, with what settles once its open is done.
  #register() {
    this.#opening = Promise.withResolvers();
    registry.hold(this.#medium, this.#path, this, this.#opening.promise);
    this.#isRegistered = true;
  }

  #unregister() {
    if (!this.#isRegistered) return;
    this.#isRegistered = false;
    registry.forget(this.#medium, this.#path, this);
  }

  // The database's own root namespace: the handle's — or, with several writers, the un-slotted handle's (a slot's
  // view lays the root under `~<slot>`, the node's; what is the DATABASE's — its name, its mark, its slots — is not).
  #rootDb() {
    return this.#isMany ? this.#slotHandle : this.#db;
  }

  // Several writers: this slot's node said in the root (`slot.<name>.json`), and every slot's origin read — a
  // sibling's op is the database's own (src/apply.js `admit`).
  async #joinSlots() {
    const store = kvNamespace(this.#slotHandle.kv, '');
    const text = JSON.stringify({ origin: this.#nodeId });
    const key = slotFile(this.#slot);
    if ((await store.get(key)) !== text) await store.put(key, text, { atomic: true });
    this.#siblings = await readOrigins(this.#slotHandle, new Set([this.#nodeId]));
    this.#strangers = new Set();
  }

  // The origins a peer's page names that this instance never met: the root is read once for them (a slot taken
  // since this instance opened), and what is no slot's is a stranger from here on — a page costs a look at the
  // root only where it names an origin for the first time.
  async #learnOrigins(ops) {
    const siblings = this.#siblings;
    const strangers = this.#strangers;
    let isNews = false;
    for (let i = 0; i < ops.length && !isNews; i++) {
      const origin = ops[i]?.origin;
      isNews = typeof origin === 'string' && !siblings.has(origin) && !strangers.has(origin);
    }
    if (!isNews) return;
    await readOrigins(this.#slotHandle, siblings);
    if (strangers.size > STRANGERS_MAX) strangers.clear();
    for (let i = 0; i < ops.length; i++) {
      const origin = ops[i]?.origin;
      if (typeof origin === 'string' && !siblings.has(origin)) strangers.add(origin);
    }
  }

  // The name the database was first opened with (`name.json` of its root namespace): one given that is another is
  // refused (ALX_ERR_NAME_MISMATCH), none given takes it. Whether one was there: a writer of a database that has none
  // writes its own once the identity is read (a moved source writes nothing).
  #sayHeld() {
    const lines = this.#heldLines;
    this.#heldLines = [];
    for (let i = 0; i < lines.length; i++) this.#logger.info(lines[i]);
  }

  async #loadName() {
    const store = kvNamespace(this.#rootDb().kv, '');
    const text = await store.get(NAME_FILE);
    let stored = null;
    if (text !== null) {
      try {
        stored = JSON.parse(text)?.name ?? null;
      } catch (cause) {
        // Read as no name: written again by the writer — said, since a name that is another's then goes unnoticed.
        this.#logger.warn({ event: 'name.unreadable', path: this.#path, err: cause });
        stored = null;
      }
    }
    if (typeof stored === 'string') {
      if (this.#settings.isNamed && stored !== this.#name) {
        throw new DataError(`Database at ${this.#path} is named '${stored}', not '${this.#name}'`, {
          code: 'ALX_ERR_NAME_MISMATCH',
          details: { name: this.#name, stored, path: this.#path },
        });
      }
      this.#name = stored;
      this.#logFields.db = stored;
      return true;
    }
    return false;
  }

  // The schema is the plugin's to read (`createDatabase({ schema, validator })` into
  // the entity definitions the write path consults: validators, sid fields,
  // indexes) and the core's to apply; without the plugin a schema or a
  // validator given is refused here, naming it, and records are untyped.
  // The unique keys of `entities` the storage keeps reservations of (src/reservations.js).
  #reservedKeys(entities, label) {
    return reservedKeys(entities, label, {
      isMany: this.#isMany,
      fallback: this.#settings.unique,
      hasUniques: this.#db.capabilities.uniques === true,
      engine: this.#engine.name,
    });
  }

  // What EntryStore asks of a collection's reserved keys; null where no key of any collection is reserved.
  #reservedOf() {
    const reservations = this.#reservations;
    return reservations.size === 0 ? null : (type) => reservations.get(type);
  }

  // The collections changed (`addCollections`, `removeCollection`): the keys read again, the reservations put in
  // step with them in the queue, behind the landings.
  async #reserveAgain() {
    this.#reservations = this.#reservedKeys(this.#entities, 'addCollections()');
    this.#entries.useReservations(this.#reservedOf());
    if (this.#isReadOnly) return;
    // Several writers: a key this instance's collections no longer name is dropped by the maintenance leader alone.
    const canDrop = !this.#isMany || this.#maintenance?.isLeader() === true;
    await this.#run(() => this.#landing(() => this.#syncReservations(canDrop)));
  }

  // The reservations put in step with the keys the storage checks (src/reservations.js): at the open, after the
  // replay, and at a change of the collections. Several writers only add at an open (`canDrop`).
  #syncReservations(canDrop = !this.#isMany) {
    return syncReservations(
      {
        db: this.#db,
        root: this.#slotHandle,
        path: this.#path,
        isMany: this.#isMany,
        lock: this.#lockOptions,
        keys: this.#reservations,
        catalog: this.#catalog,
        logger: this.#logger,
        conflict: (event) => this.#duplicateFound(event),
      },
      canDrop,
    );
  }

  // Several writers: what is a NODE's — its local documents, the nodes it dials, its keys — lives under its slot
  // (src/slot.js NODE_NAMESPACES). A slot taken as the first free one of the pool is whichever was free: the process
  // back after a restart may be another slot, and find none of what it kept, while another process reads it. Told once
  // an instance, the first time such state is written, so the application names its instances (`writers.instance`).
  #slotBound(what) {
    if (!this.#isMany || this.#settings.writers.instance !== null || this.#isSlotTold) return;
    this.#isSlotTold = true;
    this.#logger.warn({ event: 'storage.slot.unnamed', path: this.#path, slot: this.#slot, what });
  }

  // A duplicate a backfill found: counted, and told — where anybody listens yet.
  #duplicateFound(event) {
    this.#uniqueStats.duplicates++;
    if (this.#otel.enabled) this.#otel.recordConflict('unique');
    notify(this, this.#logger, 'conflict', event);
  }

  // The temporary files a crash left of atomic writes — a process killed between a write and its rename — taken
  // out by the engine that keeps such files (the files engine over node:fs: `db.sweep`), once, in the background
  // from the open on: nothing swept them, and every crash in that window left one for good. Only by the instance
  // that holds the database's lock — no other process writes the directory then; never under `lock: false`, by a
  // follower or by one of several writers (their engines keep no such files).
  #tidy() {
    const db = this.#db;
    if (this.#lock === null || this.#isReadOnly || this.#isMany || typeof db.sweep !== 'function') return;
    this.#tidyStop = new AbortController();
    this.#tidying = this.#tidyOnce(db, this.#tidyStop.signal);
  }

  async #tidyOnce(db, signal) {
    try {
      const count = await db.sweep({ signal });
      if (count > 0) this.#logger.info({ event: 'storage.temp.swept', path: this.#path, count });
    } catch (error) {
      this.#logger.warn({ event: 'storage.temp.sweep.failed', path: this.#path, err: error });
    }
  }

  // Whoever leads the maintenance takes the counts of the lock names nobody asked for in a week out of the medium
  // (`sweepCounts`, src/named-lock.js): once it comes to lead — one writer at its open — and a day apart while it
  // does. The locks plugin sweeps by its releases alone, so a database whose instances let go of no lock any more
  // kept every count it ever made. In the background, one sweep at a time; never a follower's, never past a close.
  #sweepNames() {
    const sweep = this.#namesSweep;
    if (sweep.timer !== null) clearTimeout(sweep.timer);
    sweep.timer = null;
    if (this.#isClosed || this.#isReadOnly || sweep.running !== null || !this.#maintenance.isLeader()) return;
    sweep.running = this.#sweepNamesOnce();
  }

  async #sweepNamesOnce() {
    const sweep = this.#namesSweep;
    try {
      const { removed } = await sweepCounts({ db: this.#rootDb() });
      if (removed > 0) this.#logger.debug({ event: 'locks.swept', path: this.#path, count: removed });
    } catch (error) {
      this.#logger.warn({ event: 'locks.sweep.failed', err: error });
    } finally {
      sweep.running = null;
      if (!this.#isClosed && !this.#isReadOnly && this.#maintenance.isLeader()) {
        sweep.timer = setTimeout(() => this.#sweepNames(), NAMES_SWEEP_EVERY);
        sweep.timer.unref?.();
      }
    }
  }

  // What `stats()` says of the unique keys: how many the storage checks and how many the catalog alone, the
  // duplicates found, the reservations counted. From memory — and the count asked for again where it is old.
  #uniquesNow() {
    let storage = 0;
    for (const keys of this.#reservations.values()) storage += keys.length;
    let keys = 0;
    for (const def of this.#entities.values()) keys += def.unique.length;
    this.#recount();
    const { duplicates, reservations, countedAt } = this.#uniqueStats;
    return { storage, catalog: keys - storage, duplicates, reservations, countedAt };
  }

  // The reservations counted in the engine, in the background, where the number is a minute old: `stats()` reads
  // memory alone, and a medium asked on every call of it would be asked by every scrape. One count at a time.
  #recount() {
    // Where the engine says it keeps them: a store beside a capability that says no is nobody's to ask.
    const store = this.#db.capabilities.uniques === true ? this.#db.uniques : undefined;
    if (store === undefined || this.#isClosed || this.#counting !== null) return;
    const asked = Date.now();
    if (asked - this.#countAsked < RECOUNT_EVERY) return;
    this.#countAsked = asked;
    this.#counting = this.#countReservations(store);
  }

  async #countReservations(store) {
    try {
      this.#uniqueStats.reservations = await store.count();
      this.#uniqueStats.countedAt = Date.now();
    } catch (error) {
      // The number stays what it was: a medium that fails is asked again a minute on.
      this.#logger.warn({ event: 'uniques.count.failed', err: error });
    } finally {
      this.#counting = null;
    }
  }

  #defineSchema(options, search) {
    const given = this.#schemaHook;
    if (given === null) {
      if (options.schema !== undefined && options.schema !== null) {
        throw missing('createDatabase({ schema })', 'schema');
      }
      if (options.validator !== undefined) throw missing('createDatabase({ validator })', 'schema');
    }
    const schema = given?.given ?? null;
    const normalized = given ?? NO_SCHEMA;
    // A collection becomes a property of the storage: a name the storage
    // already answers to — a method, a getter, anything up its prototype
    // chain — would replace it or break the open. Refused before anything
    // is opened; so is a method or a static named like a member.
    for (const item of normalized.entities) {
      const name = item[0];
      const def = item[1];
      if (name in this) {
        throw new ArgumentError(`createDatabase({ schema }): entity name '${name}' is taken by the storage itself`);
      }
      checkOrm(def, 'createDatabase({ schema })', this.#collectionMethods);
    }
    this.#entities = normalized.entities;
    this.#schema = schema;
    this.#search = search;
    // One text index per searchable entity, from the injected factory: the
    // core knows the contract, not the index — a node that never searches
    // ships none of it.
    const text = new Map();
    for (const def of normalized.entities.values()) {
      const index = this.#textIndexOf(def);
      if (index !== null) text.set(def.name, index);
    }
    const { logger } = this;
    // Persisted through the engine's catalog store where it has one (a native
    // engine keeps the rows as they are), else as catalog.json in the `index` namespace.
    const where = this.#db.catalog ? { rows: this.#db.catalog } : { store: kvNamespace(this.#db.kv, 'index') };
    const version = schema === null ? null : normalized.version;
    // A follower's catalog and several writers' are this instance's reading, never saved: kept, not counted.
    const saved = !this.#isReadOnly && !this.#isMany;
    this.#catalog = new Catalog({ ...where, entities: normalized.entities, text, logger, version, saved });
    // A node with a schema stamps its version on every op it makes; one
    // without stamps nothing, and nothing in hello says what it runs.
    if (schema === null) return;
    this.#version = normalized.version;
    this.#ahead = normalized.ahead;
    this.#aheadMax = normalized.aheadMax;
    this.#lens = normalized.view;
    this.#upgrade = normalized.upgrade ?? null;
  }

  // The text index of a searchable entity, from the injected factory; null for one without search fields.
  #textIndexOf(def) {
    if (def.search.length === 0) return null;
    if (this.#search === null) {
      const hint = 'give createDatabase() an index — createSearch() from @alexify/syncom/search';
      throw new ArgumentError(`createDatabase({ search }): entity ${def.name} declares search fields; ${hint}`);
    }
    const index = this.#search(def.name);
    if (!isTextIndex(index)) {
      throw new ArgumentError(
        `createDatabase({ search }): the index for ${def.name} must have put(), remove() and query()`,
      );
    }
    return index;
  }

  async #init() {
    // A follower opens beside the writer: only an engine whose databases
    // several instances may open at once (`shared` — memory, IndexedDB,
    // MongoDB) serves one. The files engine's journal and SQLite's connection
    // are one instance's: a second reader there would load a group the
    // writer is still writing.
    // A follower of several writers opens over an engine they share (`concurrent`): SQLite's file too.
    const { shared, concurrent } = this.#engine.capabilities;
    if (this.#isReadOnly && shared !== true && concurrent !== true) throw this.#notShared();
    if (this.#isMany) return this.#initMany();
    await this.#checkDuplicate();
    // The engine's database: every store the open reads and writes through.
    const opened = await this.#engine.open(this.#path, { logger: this.#logger, durable: this.#settings.durable });
    const db = checkEngineDb(opened, 'createDatabase({ engine })');
    // A follower of a database several instances write, by its mark: what it opens over is the slots' — the root's
    // log and catalog are none of theirs (decision 14 of review №12: it fell as a write refused).
    if (this.#isReadOnly && !this.#isManyFollower && concurrent === true) {
      this.#isManyFollower = await isMarkedMany(db);
    }
    if (this.#isReadOnly && !this.#isManyFollower && shared !== true) {
      await db.close().catch(NOOP);
      throw this.#notShared();
    }
    this.#rawBlobs = db.blobs;
    // A follower reads through the engine and writes nothing — not even the
    // log's index — so it holds no lock: the writer does.
    const refused = (what) => this.#refused(what);
    this.#db = this.#isReadOnly ? readOnlyDb(db, refused, { keepKeys: this.#isManyFollower }) : db;
    // One instance per directory, first: a second one would mint the seqs
    // this one is about to. `lock: false` is for a caller that coordinates.
    const lock = this.#isReadOnly ? null : this.#lockOptions;
    try {
      // A follower hears what the writer lands from before it loads anything:
      // a record landed between the load and the subscription would be
      // missed for good. What comes while the open runs waits for the
      // collections (`#heardEarly`).
      if (this.#isReadOnly && db.changes !== undefined) this.#subscribeChanges();
      // A database several instances write is not one writer's to open — asked BEFORE the lock: taking an engine's
      // lease is what would fence every slot (MongoDB), so the refusal comes first.
      const isMarked = !this.#isReadOnly && (await this.#refuseBesideMany(db));
      if (lock !== null) {
        // Recorded once the writer is set up (a plugin's, after the lock).
        const startedMs = now();
        // The engine's own lease where it has one (MongoDB), the lock key of the root namespace otherwise.
        const isNative = db.capabilities.lock === 'native' && typeof db.lock === 'function';
        const onLost = (error) => this.#lostLease(error);
        this.#lock = isNative
          ? await db.lock({ ...lock, onLost })
          : await acquireLock({ store: kvNamespace(db.kv, ''), path: this.#path, ...lock, onLost });
        this.#lockKind = isNative ? 'native' : 'kv';
        // The lock key has no fence on the medium, as the engine's lease has: the holder fences itself — every write
        // asks whether the lease still holds (beaten within two thirds of its length), and one that does not is lost.
        if (!isNative && typeof this.#lock.check === 'function') {
          this.#db = leasedDb(this.#db, (what) => this.#leaseHolds(what));
        }
        // A lease that tells of its renewals (an engine's own; one served over a port does not): the `lease` events.
        this.#unleash = this.#lock.subscribe?.((event) => this.#leaseState(event)) ?? null;
        this.#lockWaitMs = now() - startedMs;
        // A stale lock taken over (the lock key's, the engine's lease): whose it was — the one thing an operator asks
        // after a crash.
        const replaced = this.#lock.replaced ?? null;
        if (replaced !== null) {
          this.#heldLines.push({ event: 'storage.lock.takeover', path: this.#path, holder: replaced });
        }
        this.#register();
      }
      // Asked again under the lock (an instance may have marked the database or taken a slot since), and the mark
      // taken off where one writer was asked for by name and no slot is held: one writer's again.
      if (!this.#isReadOnly && ((await this.#refuseBesideMany(db)) || isMarked)) {
        await kvNamespace(db.kv, '').remove(WRITERS_FILE);
      }
      await this.#open();
      this.#opening?.resolve();
    } catch (error) {
      // The open's error is the one thrown: a release or a close that fails after it is said, never put in its place.
      // What the lock's taking said is said all the same (a takeover before an open that failed).
      this.#sayHeld();
      this.#unregister();
      this.#opening?.resolve();
      this.#unhear?.();
      await this.#lock?.release().catch((cause) => this.#logger.warn({ event: 'open.release.failed', err: cause }));
      await this.#db.close().catch((cause) => this.#logger.warn({ event: 'open.close.failed', err: cause }));
      throw error;
    }
    return this;
  }

  // One writer over a database several instances write: refused (ALX_ERR_MANY_WRITERS) unless one writer was asked
  // for by name (`writers: 'one'`), and then while any slot is held (ALX_ERR_LOCKED). True where the database is
  // marked and may be made one writer's again.
  async #refuseBesideMany(db) {
    if (!(await isMarkedMany(db))) return false;
    if (!this.#settings.writers.isGiven) {
      const how = "open it with writers: 'many' — or once with writers: 'one', while no instance holds a slot";
      throw manyWritersSaying(`Database ${this.#where()} is written by several instances: ${how}`, 'one', {
        path: this.#path,
      });
    }
    await refuseHeldSlots({
      db,
      path: this.#path,
      where: `Database ${this.#where()}`,
      staleAfter: this.#lockOptions?.staleAfter,
    });
    return true;
  }

  // Several writers over a database one writer holds: refused (ALX_ERR_LOCKED) — its lock read, never taken: the
  // engine's own word where the lease is its (`held`), the lock key otherwise.
  async #refuseBesideOne() {
    const handle = this.#slotHandle;
    const staleAfter = this.#lockOptions?.staleAfter;
    const isNative = handle.capabilities.lock === 'native';
    let isHeld = false;
    if (isNative && typeof handle.held === 'function') isHeld = (await handle.held('')).lock;
    else if (!isNative) isHeld = await peekLock({ store: kvNamespace(handle.kv, ''), path: this.#path, staleAfter });
    if (!isHeld) return;
    throw new SyncomError(`Database ${this.#where()} is held by one writer: several write it once it lets go`, {
      code: 'ALX_ERR_LOCKED',
      path: this.#path,
    });
  }

  // The database marked as several instances': written once, before the first slot is taken, and kept. Whether this
  // open wrote it.
  async #markMany() {
    if (await isMarkedMany(this.#slotHandle)) return false;
    const store = kvNamespace(this.#slotHandle.kv, '');
    await store.put(WRITERS_FILE, JSON.stringify({ mode: 'many' }), { atomic: true });
    return true;
  }

  // An open of several writers that failed after it marked the database: the mark taken off again where no slot is
  // held — nobody wrote the database as several instances, and one writer opens it as ever. A mark that was there
  // before stays: it is the database's.
  async #unmarkFailed() {
    try {
      const slots = await heldSlots({
        db: this.#slotHandle,
        path: this.#path,
        staleAfter: this.#lockOptions?.staleAfter,
      });
      if (slots.length === 0) await kvNamespace(this.#slotHandle.kv, '').remove(WRITERS_FILE);
    } catch (cause) {
      this.#logger.warn({ event: 'open.unmark.failed', path: this.#path, err: cause });
    }
  }

  // Several writers over a shared log (decision 3 of review №12): what a slot no instance holds wrote and its hub
  // never appended — a process gone before the topic took it — reaches the topic all the same. The maintenance
  // leader relays every such slot as it comes to lead and every `writers.relay` ms; nothing waited for it but a pod
  // back under the SAME slot's name, and a pool that shrank, or a name gone for good, kept the tail out for good.
  #relayStranded() {
    if (!this.#isMany || this.#isReadOnly) return;
    const hub = this.#sync?.[TOPIC]?.() ?? null;
    if (hub === null) return;
    this.#maintenance.live(() => {
      if (!this.#maintenance.isLeader()) return null;
      let timer = null;
      let isStopped = false;
      const run = () => {
        timer = null;
        this.#relaying = this.#relaySlots(hub)
          .catch((error) => this.#logger.warn({ event: 'shared.relay.failed', path: this.#path, err: error }))
          .finally(() => {
            this.#relaying = null;
            if (isStopped || this.#isClosed) return;
            timer = setTimeout(run, this.#settings.writers.relay);
            timer.unref?.();
          });
      };
      run();
      return () => {
        isStopped = true;
        if (timer !== null) clearTimeout(timer);
      };
    });
  }

  // Every slot the root names that no live instance holds, but this one's, relayed one at a time.
  async #relaySlots(hub) {
    const lock = this.#lockOptions ?? {};
    const held = new Set(await heldSlots({ db: this.#slotHandle, path: this.#path, staleAfter: lock.staleAfter }));
    const named = await slotNames(this.#slotHandle);
    let relayed = 0;
    for (const entry of named) {
      if (this.#isClosed || !this.#maintenance.isLeader()) break;
      if (entry[0] === this.#slot || held.has(entry[0])) continue;
      relayed += await this.#relaySlot(hub, entry[0], entry[1]);
    }
    if (relayed > 0) this.#logger.info({ event: 'shared.relay.stranded', path: this.#path, ops: relayed });
  }

  // One slot's tail: the slot held for the while (`'fail'`: an instance that took it meanwhile relays its own), its
  // log opened as a follower opens one — read, never written — and its tail handed to the hub, the slot let go of.
  async #relaySlot(hub, name, origin) {
    const lock = this.#lockOptions ?? {};
    let held = null;
    try {
      held = await acquireSlot({
        db: this.#slotHandle,
        path: this.#path,
        instance: name,
        slots: 0,
        mode: 'fail',
        staleAfter: lock.staleAfter,
        poll: lock.poll,
      });
    } catch (error) {
      if (error?.code === 'ALX_ERR_LOCKED') return 0;
      throw error;
    }
    let opened = null;
    try {
      const options = { logger: this.#logger, durable: this.#settings.durable, slot: name, holder: held.lock.holder };
      opened = checkEngineDb(await this.#engine.open(this.#path, options), 'createDatabase({ engine })');
      const view = slotView(opened, name);
      const read = readOnlyDb(view, (what) => this.#refused(what));
      const log = await new OpLog(this.#path, { store: read.log, logger: this.#logger });
      log.readOnly(read.log);
      return await hub.relayOf({ node: origin, log, kv: view.kv });
    } finally {
      await opened?.close().catch((error) => this.#logger.warn({ event: 'shared.relay.failed', err: error }));
      await held.lock.release().catch((error) => this.#logger.warn({ event: 'shared.relay.failed', err: error }));
    }
  }

  // Several writers: the named lock `@maintenance`, waited for as long as it takes (the close cuts it short).
  #askMaintenance(onLost, signal) {
    const lock = this.#lockOptions ?? {};
    return acquireNamed({
      db: this.#slotHandle,
      path: this.#path,
      name: '@maintenance',
      mode: 'wait',
      staleAfter: lock.staleAfter,
      poll: lock.poll,
      timeout: Infinity,
      signal,
      onLost,
      // While another instance leads, for as long as it does: ten asks a second for good were most of what an idle
      // instance cost its medium.
      isPatient: true,
    });
  }

  // One writer: nobody else writes, and `fn` is asked as it is. Several: under the named lock `@<name>`.
  async #alone(name, fn, timeout) {
    if (!this.#isMany) return fn();
    const { staleAfter, poll } = this.#lockOptions ?? {};
    const lock = await acquireNamed({
      db: this.#slotHandle,
      path: this.#path,
      name: `@${name}`,
      staleAfter,
      poll,
      timeout,
    });
    try {
      return await fn();
    } finally {
      await lock.release();
    }
  }

  // Several writers: a slot held first (its lock through a handle of the database's own), the slot's handle opened —
  // its log, its node's kv — and the others heard through the change stream from before anything is loaded, as a
  // follower hears its writer. No lock of the database: every instance writes, each through its slot.
  async #initMany() {
    const engine = this.#engine;
    if (engine.capabilities.concurrent !== true) {
      throw new ArgumentError(
        `createDatabase({ writers }): the ${engine.name} engine is written by one instance (capabilities.concurrent)`,
      );
    }
    const writers = this.#settings.writers;
    const lock = this.#lockOptions ?? {};
    const options = { logger: this.#logger, durable: this.#settings.durable };
    this.#slotHandle = checkEngineDb(await engine.open(this.#path, options), 'createDatabase({ engine })');
    let isMarked = false;
    try {
      // One writer and several never write one database at once: the one writer's lock is read (never taken) before
      // the database is marked several instances', and again once the slot is held — each side takes its own, then
      // reads the other's, so of two that open at once at least one sees the other.
      await this.#refuseBesideOne();
      isMarked = await this.#markMany();
      const slotAskedMs = now();
      const held = await acquireSlot({
        db: this.#slotHandle,
        path: this.#path,
        instance: writers.instance,
        slots: writers.slots,
        mode: lock.mode ?? 'fail',
        staleAfter: lock.staleAfter,
        poll: lock.poll,
        timeout: lock.timeout,
        signal: lock.signal ?? null,
        onLost: (error) => this.#lostLease(error),
      });
      this.#slot = held.slot;
      this.#lock = held.lock;
      this.#lockKind = 'slot';
      // The slot's lease tells of its renewals as one writer's lock does: the `lease` events, `late` too.
      this.#unleash = this.#lock.subscribe?.((event) => this.#leaseState(event)) ?? null;
      // Which slot, how long the wait for it, the token of its grant: the slot is in every record of this instance's
      // log from here on, and the wait is the open's lock wait.
      this.#lockWaitMs = now() - slotAskedMs;
      this.#logFields.slot = held.slot;
      const ms = Math.round(this.#lockWaitMs);
      this.#heldLines.push({
        event: 'storage.slot.held',
        path: this.#path,
        slot: held.slot,
        ms,
        token: held.lock.token,
      });
      // A slot taken over from an instance gone without letting it go: whose it was.
      const replaced = held.lock.replaced ?? null;
      if (replaced !== null) {
        this.#heldLines.push({ event: 'storage.lock.takeover', path: this.#path, slot: held.slot, holder: replaced });
      }
      await this.#refuseBesideOne();
      // The handle carries the slot's holder: the medium refuses its writes once the slot is another's.
      const opened = await engine.open(this.#path, { ...options, slot: held.slot, holder: held.lock.holder ?? null });
      const db = slotView(checkEngineDb(opened, 'createDatabase({ engine })'), held.slot);
      this.#rawBlobs = db.blobs;
      this.#db = db;
      if (db.changes !== undefined) this.#subscribeChanges();
      await this.#open();
    } catch (error) {
      this.#sayHeld();
      this.#unhear?.();
      await this.#lock?.release().catch((cause) => this.#logger.warn({ event: 'open.release.failed', err: cause }));
      if (isMarked) await this.#unmarkFailed();
      await this.#db?.close().catch((cause) => this.#logger.warn({ event: 'open.close.failed', err: cause }));
      await this.#slotHandle.close().catch((cause) => this.#logger.warn({ event: 'open.close.failed', err: cause }));
      throw error;
    }
    return this;
  }

  async #open() {
    const db = this.#db;
    // The backend behind the files engine, for what still speaks fsi; null under a native engine.
    const fsi = db.fsi ?? null;
    // The API plugins set up before the log opens — the identity (signing),
    // the sealing of records (encryption), the chain — each handing back the
    // hooks the core takes; what the options ask for and no plugin provides
    // is refused here, naming the subpath. They reach the stores through `db`.
    if (this.#isReadOnly && typeof this.#options.sync?.connect === 'function') {
      throw new ArgumentError('createDatabase({ readOnly }): a read-only database does not dial — it reads and serves');
    }
    // The name first: the plugins set up under it (a span's `syncom.db`), and what the lock's taking said is said
    // under it.
    const isNameStored = await this.#loadName();
    this.#sayHeld();
    const context = {
      fsi,
      db,
      path: this.#path,
      logger: this.#logger,
      options: this.#options,
      // A follower of several writers keeps no chain: each slot's is indexed under the slot, and it checks no record
      // against a block (validate() is ALX_ERR_NO_CHAIN there) — a chain of its own was a genesis block refused.
      settings: this.#isManyFollower ? { ...this.#settings, chained: false } : this.#settings,
      storage: this,
      // The slot this instance writes through, with several writers (a span's `syncom.slot`); null with one.
      slot: this.#slot,
      // SHA-256 of a value's JSON (src/crypto/digest.js), the core's: a plugin
      // hashes with it rather than bundle a digest of its own.
      hash: sha256,
      // A catalog of a tag (the versions plugin's), over the tag's own kv
      // namespace: the entities are read when it is made, after the schema is defined.
      catalogOf: (name) =>
        new Catalog({
          store: kvNamespace(db.kv, `tags/${name}/index`),
          entities: this.#entities,
          logger: this.#logger,
        }),
    };
    let isAdapted = false;
    for (const mod of this.#plugins.apis) {
      const hooks = (await mod.setup?.(context)) ?? {};
      if (hooks.identity) this.#identity = hooks.identity;
      if (hooks.seal) this.#seal = hooks.seal;
      if (hooks.chain) this.#chain = hooks.chain;
      if (hooks.schema) this.#schemaHook = hooks.schema;
      if (hooks.query) {
        this.#cursor = hooks.query.cursor;
        this.#matches = hooks.query.matches ?? null;
        this.#queryStats = hooks.query.stats ?? null;
      }
      if (hooks.versions) this.#tags = hooks.versions.tags;
      if (hooks.local) this.#local = hooks.local;
      if (hooks.attachments) this.#attachments = hooks.attachments;
      if (hooks.locks) this.#locks = hooks.locks;
      if (hooks.collection) {
        this.#collectionMethods = withCollectionMethods(this.#collectionMethods, hooks.collection, mod.name);
      }
      if (Object.hasOwn(hooks, 'telemetry')) {
        this.#otel = writerOf(hooks.telemetry);
        isAdapted = true;
      }
    }
    // A writer given as it is (the contract: `enabled`, `withSpan`) the core
    // takes; an OpenTelemetry api or tracer needs the plugin to adapt it.
    const given = this.#options.telemetry;
    if (!isAdapted && given && typeof given === 'object') {
      if (isWriter(given)) this.#otel = writerOf(given);
      else throw missing('createDatabase({ telemetry })', 'telemetry');
    }
    if (this.#lockWaitMs > 0 && this.#otel.enabled) this.#otel.recordLockWait(this.#lockWaitMs);
    if (this.#signatures === 'require' && this.#identity === null) {
      throw missing("sync.signatures 'require'", 'signing');
    }
    if (this.#options.chain === true && this.#chain === null) throw missing('createDatabase({ chain: true })', 'chain');
    if (this.#encrypted && this.#seal === null) throw missing('createDatabase({ encrypted: true })', 'encryption');
    this.#defineSchema(this.#options, this.#settings.search);
    this.#reservations = this.#reservedKeys(this.#entities, 'createDatabase({ unique })');
    this.#installMethods();
    // A directory with tags needs the plugin that keeps their copies: opened
    // without it, the next change would leave a tag reading what it was not.
    if (this.#tags === null && (await this.#hasTags())) throw missing('a storage with tags', 'versions');
    // Several writers: a tag's copies are one writer's to keep in step (the copy before a record changes) — a
    // database with tags is refused, and so is a tag made (`tag()`); history and diffs read as they do.
    if (this.#isMany && this.#tags !== null && (await this.#hasTags())) {
      throw manyWriters('a database with tags', 'tags');
    }
    this.#proofs = new ProofStore(kvNamespace(db.kv, 'proofs'), this.#logger);
    this.#log = await new OpLog(this.#path, {
      ...this.#options.sync?.log,
      retention: this.#options.sync?.retention,
      logger: this.#logger,
      telemetry: this.#otel,
      // The log's medium: the engine's (the files engine's journal under log/).
      store: db.log,
      // A roll seals only what the write paths marked applied — see
      // OpLog.applied: the tail a reopen replays must hold every batch whose
      // records may not have been written.
      sealApplied: true,
      // The floor moving is news to an operator: a peer below it bootstraps.
      onRoll: (roll) => notify(this, this.#logger, 'log', { kind: 'roll', ...roll }),
      // A group that did not reach the disk: what was built on its seqs is
      // dropped before the tickets reject, so the next write starts over.
      onFail: (error, from) => this.#groupFailed(error, from),
      keepProofs: (proofs) => this.#proofs.keep(proofs),
      // Several writers: a local write's records ride with its group, one transaction (src/log.js `land`).
      land: this.#isMany
        ? {
            batchOf: (entries) => this.#stageLanding(entries),
            landed: (entries, answer) => this.#landed(entries, answer),
          }
        : null,
    });
    // The clock picks up where the log left off: every stamp this node ever
    // logged is below what it will stamp next, whatever the wall clock says.
    this.#clock.observe(this.#log.latestTs);
    this.#entries = new EntryStore({
      db,
      max: this.#cacheMax,
      logger: this.#logger,
      catalog: this.#catalog,
      pinned: (sid) => this.#live(sid) !== undefined,
      verify: this.#verify && this.#chain !== null ? (sid, data, block) => this.validate(sid, data, block) : null,
      decrypt: (data) => this.#unseal(data),
      view: (sid, entry) => this.#view(sid, entry),
      before: this.#tags === null ? null : (sid, file) => this.#tags.copyBefore(sid, file),
      plugins: this.#plugins,
      measure: (ms, ok) => this.#engineWrote(ms, ok),
      reserved: this.#reservedOf(),
      concurrent: this.#isMany,
      rows: this.#isCarryingRows(),
    });
    await this.#loadIdentity();
    if (this.#isMany) await this.#joinSlots();
    if (!isNameStored && !this.#isReadOnly) {
      await kvNamespace(this.#rootDb().kv, '').put(NAME_FILE, JSON.stringify({ name: this.#name }), { atomic: true });
    }
    await this.#loadSchema();
    // The folded tombstones listed before the catalog loads: what a read of a gone row falls back to.
    await this.#entries.open();
    await this.#loadCatalog();
    if (this.#tags !== null) await this.#tags.load();
    this.#core = this.#lend();
    this.#canIssueFast =
      this.#hooks.beforeWrite === null &&
      this.#hooks.afterWrite === null &&
      this.#core.sign === null &&
      typeof this.#actor !== 'function' &&
      this.#defer > 0 &&
      this.#lens === null;
    // The writer lands the log's tail; a follower reads what it landed.
    if (!this.#isReadOnly) {
      await this.#replayTail();
      await this.#replayHeld();
      await this.#syncReservations();
    }
    // The API plugins that need the open log — the sync manager — come
    // after the replay, and hand back what the facade exposes.
    const opened = { storage: this, db, options: this.#options, settings: this.#settings, logger: this.#logger };
    for (const mod of this.#plugins.apis) {
      const hooks = (await mod.open?.(opened)) ?? {};
      if (hooks.sync) this.#sync = hooks.sync;
    }
    this.#initCollections();
    this.#maintenance = new Maintenance(
      this,
      this.#isMany ? (onLost, signal) => this.#askMaintenance(onLost, signal) : null,
      this.#logger,
      (isLeader) => {
        if (this.#otel.enabled) this.#otel.recordMaintenance(isLeader);
        this.#sweepNames();
      },
    );
    // One writer leads from its open on: no change of the lock tells it so.
    if (!this.#isMany) this.#sweepNames();
    this.#relayStranded();
    this.#saveDerivedRows();
    this.#tidy();
    // A follower's collections are up: what the change stream brought while
    // the open ran is read now, in order, and what comes next as it comes.
    if (this.#unhear !== null) {
      this.#isHearing = true;
      const early = this.#heardEarly;
      this.#heardEarly = [];
      for (let i = 0; i < early.length; i++) this.#hearChange(early[i]);
      // Heard past what the open keeps: every record read once now.
      if (this.#isOverflowing && !this.#isRereading) {
        this.#isRereading = true;
        this.#heard = this.#heard.then(() => this.#rereadWaiting());
      }
    }
    // What the observable gauges sample, when a meter was given.
    this.#otel.gauges(() => ({
      outbox: this.#sync === null ? 0 : this.#sync.pendingOps(),
      queue: this.#queued,
      cache: this.#entries.size,
      catalog: this.#catalog.size,
      log: this.#log.length,
      inflight: this.#inflightCount,
      deferred: this.#window.size,
      held: this.#entries.heldSids().size,
      waiting: waitingOf(this.#core)?.ops ?? 0,
    }));
  }

  // What the write paths (src/commit.js, src/apply.js, src/bootstrap.js)
  // reach of this storage: its collaborators, and the private readers they
  // share. Built once the log, the identity and the catalog are loaded;
  // every member is fixed from then on.
  #lend() {
    // Frozen: a path module reads what it is lent and changes none of it
    // (tests/package/core-surface.test.js names every member).
    return Object.freeze({
      // An event of the storage's, contained like every one (src/hooks.js
      // notify), and whether anything listens — a commit event is built only then.
      emit: (event, ...args) => notify(this, this.#logger, event, ...args),
      listening: (event) => this.listenerCount(event) > 0,
      // A listener of the storage's events, for a plugin that follows them (an
      // editor's handle): answers the function that takes it off.
      on: (event, listener) => {
        this.on(event, listener);
        return () => this.off(event, listener);
      },
      // What an editor's handle (src/text/handle.js) makes its edits with,
      // outside the queue, over a reading of its own: an op made and stamped
      // over an entry (`makeOp`), applied as a local write would be — a
      // refusal thrown (`applyLocal`) — or as an op from elsewhere is
      // (`applyTo`); and the open handles, which flush(), tag() and close()
      // flush first.
      editing: Object.freeze({
        handles: this.#edits,
        // A handle's listener of the record's turns (the `transaction` event); answers what takes it off.
        follow: (sid, listener) => this.#follow(sid, listener),
        // While a handle is open: the next offset of each run of this node's
        // a writer extended, reserved per field (src/text/kind.js extendsRun).
        extents: this.#extents,
        makeOp: (type, sid, payload, current, who) => prepareOp(this.#core, type, sid, payload, current, who, null),
        applyLocal: (op, current) => applyLocal(this.#core, op, current),
        applyTo: (entry, op) => applyOp(entry, op, this.#limits),
      }),
      logger: this.#logger,
      otel: this.#otel,
      log: this.#log,
      // What proves how far the streams went whose ops the log let go of, or never had (src/proofs.js).
      proofs: this.#proofs,
      chain: this.#chain,
      // The hooks the plugins set up: the sealing of records, the hash
      // (SHA-256 of a value's JSON, Web Crypto), the signature of an op.
      seal: this.#seal,
      hash: sha256,
      clock: this.#clock,
      entries: this.#entries,
      catalog: this.#catalog,
      nodeId: this.#nodeId,
      // Several writers: the origins of the database's slots (this one's among them), an op of which is its own,
      // and what reads them again for a page that names an origin never met; null with one writer.
      siblings: this.#siblings,
      learnOrigins: this.#isMany ? (ops) => this.#learnOrigins(ops) : null,
      version: this.#version,
      // A record of an older version a local write is about to change: migrated first, in the write's transaction
      // (the schema plugin's migrateRecord; null without a schema).
      upgrade: this.#upgrade,
      ahead: this.#ahead,
      aheadMax: this.#aheadMax,
      maxSkew: this.#maxSkew,
      limits: this.#limits,
      plugins: this.#plugins,
      defer: this.#defer,
      // Several writers: a local write lands with its group (src/log.js `land`), tried again from its prepare where
      // another instance moved its records first — so many times, then ALX_ERR_WRITE_CONFLICT.
      many: this.#isMany,
      retries: this.#retries,
      // For how long a write is made again, and the pause between two tries (`createDatabase({ writers })`).
      retryFor: this.#isMany ? this.#settings.writers.retryFor : Infinity,
      backoff: this.#isMany ? this.#settings.writers.backoff : null,
      // The records named read again from the engine: the cache dropped, the catalog's row and a live Document
      // made again (a conflict's, before the write is tried again).
      reread: (sids, uniques) => this.#rereadConflict(sids, uniques),
      // A write met a conflict, or landed after one: counted (`stats().conflicts`) and recorded.
      conflicted: (result, kind, attempts, reason) => this.#conflicted(result, kind, attempts, reason),
      deferred: (sid, entry, position) => this.#window.write(sid, entry, position),
      // The record as the write paths see it: its newest in-flight entry,
      // else the cache or the file; an op issued, its landing settled.
      current: (sid) => this.#current(sid),
      warm: (sids) => this.#warm(sids),
      inflight: (sid, entry, position) => this.#takeOff(sid, entry, position),
      settled: (sid, position) => this.#settle(sid, position),
      landing: (step) => this.#landing(step),
      drain: () => this.#drained(),
      // A stream's last seq in the log, the fingerprint the log holds at a
      // seq of it (what an op of this node's chains to), and a batch landed
      // from inside a landing step (a transaction's: the chain block, the
      // files, the slots).
      seqOf: (key) => this.#log.seqOf(key),
      fingerprintOf: (key, seq) => this.#log.fingerprintOf(key, seq),
      land: (touched, from, to) => this.#land(touched, from, to),
      // Several writes as one, from outside the queue (a plugin's method).
      transact: (fn, options) =>
        this.#isMany
          ? this.#again(null, options, (turn) => transact(this.#core, fn, options, turn))
          : this.#run(() => transact(this.#core, fn, options)),
      signatures: this.#signatures,
      // Signs an op of this node's own, in place, once it is final —
      // `later` on the thread pool, for a write with others queued behind it.
      sign:
        this.#signatures === false || this.#identity === null
          ? null
          : (op, later = false) => this.#identity.sign(op, later),
      // Whether other writes wait on the queue behind the one running.
      pipelined: () => this.#queued > 1,
      verify: this.#identity === null ? null : (op, mode) => this.#identity.verify(op, mode),
      hook: (name, ...args) => this.#hook(name, ...args),
      view: (sid, entry) => this.#view(sid, entry),
      scopeOf: (sid, data) => this.#scope(sid, data),
      // Whether a scope function was given: without one every record is in
      // the global scope, and no write path composes a record to ask.
      scoped: this.#settings.scope !== null,
      actorOf: (given) => this.#actorOf(given),
      observe: (stamp, sid) => this.#observeHeld(stamp, sid),
      definitionOf: (data) => this.#definitionOf(data),
      // The fields a record's composite sid is derived from (its entity's `sid.fields`), or null: immutable.
      sidFields: (data) => this.#definitionOf(data)?.sid?.fields ?? null,
      conflicts: (sid, entry) => this.#conflicts(sid, entry),
      invalid: (op, entry) => this.#invalid(op, entry),
      persist: (touched, from, to) => this.#landing(() => this.#land(touched, from, to)),
      unpersisted: (touched, error) => this.#unpersisted(touched, error),
      // The catalog saved off the queue (one save in flight at a time).
      saveCatalog: () => this.#flushCatalog(),
      refresh: (sid, data, delta, source, entry) => this.#emitUpdate(sid, data, delta, source, entry),
      // For the API modules (src/fields.js, src/versions/api.js), which stand
      // outside the queue: the hooks (their read hooks run outside it), the
      // tags, the entities, a task run in the queue, a local op committed
      // through it (`storage[COMMIT]`), a Record forgotten, the deferred
      // files landed. A write path is inside the queue already and calls
      // none of these.
      hooks: this.#hooks,
      tags: this.#tags,
      entities: this.#entities,
      run: (task) => this.#run(task),
      commit: (type, sid, payload, options) => this[COMMIT](type, sid, payload, options),
      // The same commit for a method that answers nothing: resolves once the
      // write is announced, to undefined.
      write: (type, sid, payload, options) => this.#write(type, sid, payload, options),
      // A write made at once (src/commit.js commitAtOnce): the landings that
      // come after it wait for its group, which lands it.
      landed: (done) => {
        this.#landings = done;
      },
      // The same write from INSIDE a task of the queue (`core.run`), where
      // `commit` would wait for itself; and whether an entry is live.
      commitNow: (type, sid, payload, options) => commit(this.#core, type, sid, payload, options),
      cursor: (source, entity, query) => this[CURSOR](entity, query, { source }),
      alive: isAlive,
      // A field's kind in an entry, under this storage's registry (src/ops.js kindOf).
      kindOf: (entry, field) => kindOf(entry, field, this.#plugins),
      forget: (sid) => this.#records.delete(sid),
      flushDeferred: () => this.#flushDeferred(),
      // A purge reaches the log and the tags alike; the sids of a batch together, every file holding them rewritten once.
      scrub: async (sids) => {
        await this.#log.scrub(sids);
        if (this.#tags !== null) await this.#tags.scrub(sids);
      },
    });
  }

  // The catalog is derived from the records and the folded tombstones: the
  // persisted one is reused when the log can say what changed since it was
  // saved (those records are re-read), rebuilt from a scan of the records and
  // the `tombstones` namespace otherwise — a first open, a stamp from another
  // epoch or below the floor, other indexes.
  // Several writers over an engine that lands the catalog's rows with a write set (`capabilities.catalogRows`, and
  // a catalog store that lists them): every set that moves a record carries its row, and an instance opens from
  // the rows. Elsewhere each instance builds its catalog from the records.
  #isCarryingRows() {
    if (!this.#readsShared) return false;
    return this.#engine.capabilities.catalogRows === true && typeof this.#db.catalog?.rows === 'function';
  }

  // Several writers, the rows in the engine: taken where they were derived under this build's definitions and
  // schema version, then the records LISTED (their sids alone) — one that has no such row (written before the rows
  // rode with the records, or by another build) is read for it, and its row laid where the record still is at the
  // rev read; a row whose record is gone (and is no folded tombstone) is taken off. One writer's head is
  // overwritten once: a catalog several wrote is no catalog as of a log position, and one writer rebuilds it.
  async #loadShared() {
    const store = this.#db.catalog;
    // The rows a page at a time (`ROWS_PAGE`): every row in one answer was every row in memory at once.
    const taken = new Set();
    let indexes = null;
    this.#catalog.beginShared();
    try {
      let from = null;
      for (;;) {
        const kept = await store.rows({ after: from, limit: ROWS_LIST });
        indexes ??= kept.indexes;
        this.#catalog.adoptShared(kept.rows, taken);
        // An engine of the application's own may answer every row at once, and say no `next`.
        from = kept.next ?? null;
        if (from === null) break;
      }
    } finally {
      this.#catalog.endShared();
    }
    if (indexes !== SHARED_ROWS && !this.#isReadOnly) {
      await store.save(SHARED_ROWS, '', { all: () => [], changed: new Map(), whole: false });
    }
    const folded = new Set(this.#entries.foldedSids());
    const seen = new Set();
    const page = 500;
    let after = null;
    let count = taken.size;
    for (;;) {
      const sids = await this.#db.records.sids({ after, limit: page });
      if (sids.length === 0) break;
      const rowless = [];
      for (let i = 0; i < sids.length; i++) {
        seen.add(sids[i]);
        if (!taken.has(sids[i])) rowless.push(sids[i]);
      }
      if (rowless.length > 0) count += await this.#deriveRows(rowless);
      if (sids.length < page) break;
      after = sids[sids.length - 1];
    }
    const gone = [];
    for (const sid of taken) {
      if (!seen.has(sid) && !folded.has(sid)) gone.push(sid);
    }
    for (let i = 0; i < gone.length; i++) this.#catalog.put(gone[i], null);
    for (const sid of folded) {
      if (this.#catalog.row(sid) === null) await this.#entries.index(sid);
    }
    // How the rows came: taken as the engine kept them, derived from records that had none of this build, taken off.
    const derived = count - taken.size;
    this.#logger.debug({ event: 'catalog.rows', path: this.#path, taken: taken.size, derived, gone: gone.length });
    return count;
  }

  // The rows of records that had none to take: derived from the records, read in one call — this instance's from here
  // on, and laid in the engine at the rev each was read at by the maintenance leader (`#layDerived`): a record another
  // instance moved meanwhile carries its own row.
  async #deriveRows(sids) {
    const found = await this.#db.records.getMany(sids);
    for (let i = 0; i < sids.length; i++) {
      const stored = found.get(sids[i]) ?? null;
      await this.#entries.index(sids[i], stored, BARE);
      if (stored !== null && typeof stored.rev === 'number') {
        this.#unsavedRows ??= new Map();
        this.#unsavedRows.set(sids[i], stored.rev);
      }
    }
    return sids.length;
  }

  // The rows derived at the open, laid once this instance leads the maintenance — at once with one writer; the live
  // thing let go of once they are.
  #saveDerivedRows() {
    if (this.#unsavedRows === null || this.#isReadOnly) return;
    const maintenance = this.#maintenance;
    let stop = null;
    stop = maintenance.live(() => {
      if (!maintenance.isLeader() || this.#isClosed || this.#layingRows !== null) return null;
      this.#layingRows = this.#layDerived().finally(() => {
        this.#layingRows = null;
        if (this.#unsavedRows === null) stop?.();
      });
      return null;
    });
  }

  async #layDerived() {
    const unsaved = this.#unsavedRows;
    this.#unsavedRows = null;
    const page = [];
    const lay = async () => {
      try {
        await this.#db.write({ catalog: { put: page.splice(0) } });
      } catch (error) {
        // The rows are this instance's all the same; the next open reads these records again.
        this.#logger.warn({ event: 'catalog.rows.unsaved', records: unsaved.size, err: error });
        return false;
      }
      return true;
    };
    for (const entry of unsaved) {
      const row = this.#catalog.shared(entry[0]);
      if (row !== null) page.push([entry[0], row, entry[1]]);
      if (page.length >= ROWS_PAGE && !(await lay())) return;
    }
    if (page.length > 0) await lay();
  }

  async #loadCatalog() {
    if (this.#isCarryingRows()) {
      const load = () => this.#loadShared();
      const otel = this.#otel;
      if (!otel.enabled) return void (await load());
      await traced(otel, 'syncom.catalog.rebuild', {}, load, (count) => ({ 'syncom.records': count }));
      return;
    }
    // Several writers: every instance's catalog is its own reading of the shared records, built at its open — a row
    // saved by one instance may be stale for another, so none is saved and none read.
    const saved = this.#readsShared ? null : await this.#catalog.load();
    const tail = saved === null ? null : this.#log.since(saved.stamp);
    if (tail === null) {
      const reason = saved === null ? 'no catalog' : 'stamp not resumable';
      this.#logger.debug({ event: 'catalog.rebuild', reason });
      const rebuild = async () => {
        // A page of sids and ONE read of the page's records, not a read a record.
        let count = 0;
        const page = 500;
        let after = null;
        for (;;) {
          const sids = await this.#db.records.sids({ after, limit: page });
          if (sids.length === 0) break;
          const found = await this.#db.records.getMany(sids);
          // Several writers build this at EVERY open: the rows alone, a record checked against its chain block
          // when it is read, not here — a block a record there, a kv read and two hashes each, was most of an open.
          const how = this.#readsShared ? BARE : undefined;
          for (let i = 0; i < sids.length; i++) {
            await this.#entries.index(sids[i], found.get(sids[i]) ?? null, how);
            count++;
          }
          if (sids.length < page) break;
          after = sids[sids.length - 1];
        }
        // The folded tombstones — the sids the `tombstones` namespace listed at open — that no record file
        // answered for: indexed from the namespace. A sid with a file AND an entry (a fold torn between its two
        // halves on files) keeps the file; the entry is taken away.
        const folded = this.#entries.foldedSids();
        const orphans = [];
        for (let i = 0; i < folded.length; i++) {
          if (this.#catalog.row(folded[i]) !== null) {
            orphans.push(folded[i]);
            continue;
          }
          await this.#entries.index(folded[i]);
          count++;
        }
        if (orphans.length > 0 && !this.#isReadOnly) {
          await this.#entries.dropMany(orphans, { keepRows: true });
          this.#logger.debug({ event: 'tombstones.orphans', path: this.#path, count: orphans.length });
        }
        if (!this.#isReadOnly && !this.#isMany) await this.#catalog.save(this.#log.appliedEventId);
        return count;
      };
      const otel = this.#otel;
      if (!otel.enabled) return void (await rebuild());
      await traced(otel, 'syncom.catalog.rebuild', {}, rebuild, (count) => ({ 'syncom.records': count }));
      return;
    }
    const touched = new Set();
    for (const { op } of tail) {
      if (typeof op.sid === 'string') touched.add(op.sid);
    }
    for (const sid of touched) await this.#entries.index(sid);
    if (touched.size > 0 && !this.#isReadOnly) await this.#catalog.save(this.#log.appliedEventId);
  }

  // The persisted catalog is written at close and, in between, off the
  // mutation queue: the rows and the stamp are taken as the save starts and
  // the write runs while writes go on, one save at a time. What lands in
  // between is caught up from the log on the next open. A save writes every
  // row, so it comes every `flushEvery` puts while the catalog is small and
  // every sixteenth of its size as it grows — a sixteenth of a row per put
  // whatever the size, where a fixed interval made a write cost more as the
  // store grew — but never further apart than half what the log retains, so
  // a node stopped without close() still finds its stamp in the log and
  // catches up instead of rebuilding from a scan.
  #flushThreshold() {
    const grown = Math.min(this.#catalog.size >> 4, Math.floor(this.#log.retainedOps / 2));
    return Math.max(this.#flushEvery, grown);
  }

  #flushCatalog() {
    if (this.#isReadOnly || this.#isMany || this.#catalogSave !== null) return;
    if (this.#catalog.dirty < this.#flushThreshold()) return;
    this.#catalogSave = this.#catalog
      .save(this.#log.appliedEventId)
      .catch((error) => this.#logger.warn({ event: 'catalog.save', err: error }))
      .finally(() => {
        this.#catalogSave = null;
      });
  }

  // The error a write meets on a read-only database: a follower's, or a
  // writer's whose lease was lost (nothing of it is written any more: what
  // was logged but not landed is held as ALX_ERR_UNPERSISTED).
  #refused(what) {
    let why = 'it was opened with readOnly: true';
    if (this.#isLeaseLost) why = 'its lease was lost';
    else if (!this.#isReadOnly) why = 'its lock was let go of';
    return new SyncomError(`Database ${this.#where()} is read-only (${why}): ${what} refused`, {
      code: 'ALX_ERR_READ_ONLY',
      path: this.#path,
      lease: this.#isLeaseLost,
    });
  }

  // The engine's lease on this database went to another instance (not
  // renewed in time, or taken): from here on every write is ALX_ERR_READ_ONLY, and
  // the application hears it once.
  #lostLease(cause) {
    if (this.#isClosed || this.#isLeaseLost) return;
    this.#isLeaseLost = true;
    this.#isReadOnly = true;
    // Nothing of this instance reaches the engine from here on: the stores
    // refuse as a follower's do, the log's medium with them (a group fails,
    // a seal, a drop and the index are nothing, close() seals nothing), and
    // every landing — in flight or deferred — is held, ALX_ERR_UNPERSISTED. The
    // engine's own fence refuses what is already on its way.
    this.#db = readOnlyDb(this.#db, (what) => this.#refused(what));
    this.#log?.readOnly(this.#db.log);
    this.#logger.error({ event: 'storage.lease.lost', path: this.#path, err: cause });
    // Several writers: the lead goes with the slot. Kept, the cleanup and the pipelines stood still on an instance
    // that writes nothing, and no other instance led until this one was restarted.
    if (this.#isMany) void this.#maintenance?.giveUp(cause);
    const message = `Database ${this.#where()} lost its lease: read-only from here on`;
    notify(
      this,
      this.#logger,
      'error',
      new SyncomError(message, {
        code: 'ALX_ERR_LEASE_LOST',
        path: this.#path,
        reason: cause?.reason ?? null,
        slot: this.#slot,
        cause,
      }),
    );
    notify(this, this.#logger, 'lease', { state: 'lost', path: this.#path, name: this.#name });
  }

  // A write of the lock key's holder, asked before it reaches the medium: nothing while the lease holds, a promise
  // while it takes its lock again past its fence (a blocked event loop, a sleep, a clock that jumped), refused once
  // it is gone — taken, or a reclaim that failed, which the lease tells #lostLease first.
  #leaseHolds(what) {
    const verdict = this.#lock?.check() ?? true;
    if (verdict === true) return undefined;
    if (verdict === false) throw this.#refused(what);
    return verdict.then((held) => {
      if (!held) throw this.#refused(what);
      return undefined;
    });
  }

  // The lease's life, as the engine tells it: every renewal, and the first
  // failed one of a run (`late`: retried until a third of `staleAfter` is
  // left, then lost) — the `lease` event, contained like every event.
  #leaseState({ state, error }) {
    if (this.#isClosed || this.#isLeaseLost) return;
    // Past its fence and its lock taken again: the writes that waited go on. A log record, no state of the event.
    if (state === 'fenced') return void this.#logger.warn({ event: 'storage.lease.fenced', path: this.#path });
    if (state === 'late') {
      this.#isLeaseLate = true;
      this.#logger.warn({ event: 'storage.lease.late', path: this.#path, err: error });
    }
    // The end of a run of late renewals, said once — `late` had no word of its end.
    if (state === 'renewed' && this.#isLeaseLate) {
      this.#isLeaseLate = false;
      this.#logger.info({ event: 'storage.lease.renewed', path: this.#path });
    }
    notify(this, this.#logger, 'lease', { state, path: this.#path, name: this.#name });
  }

  // The engine's change stream, subscribed: what it brings goes to #hearChange.
  #subscribeChanges() {
    this.#unhear = this.#db.changes.subscribe((message) => this.#hearChange(message));
    this.#lost.upSince = Date.now();
  }

  // A record another instance wrote, heard through the engine's change
  // stream: read again, its catalog row and a live Document with it. In
  // order, one at a time; the log's news is the writer's to apply. The
  // stream's end (`{ error }`) is a loss: subscribed again, read again whole.
  #hearChange(message) {
    if (this.#isClosed || message === null || typeof message !== 'object') return;
    if (!this.#isHearing) {
      // Heard while the open runs: kept as messages, a bounded few — past them, every record is read after the open.
      if (this.#heardEarly.length < HEARD_MAX) this.#heardEarly.push(message);
      else this.#isOverflowing = true;
      return;
    }
    if (message.error !== undefined) return void this.#followLost(message.error);
    if (!Array.isArray(message.records)) return;
    const sids = message.records;
    this.#followStats.heard += sids.length;
    for (let i = 0; i < sids.length; i++) this.#heardSids.add(sids[i]);
    // One reader at a time: what is heard while it reads waits in the set for its next page. It begins on the next
    // turn of the event loop — the messages of one write set come in one turn, and read then they are one page.
    if (this.#isRereading) return;
    this.#isRereading = true;
    this.#hearTimer = setTimeout(() => {
      this.#hearTimer = null;
      this.#heard = this.#heard.then(() => this.#rereadWaiting());
    }, 0);
  }

  // The records heard and not read yet, a page a read of the engine: a change stream tells of one document a
  // message (MongoDB's), so a transaction of a thousand records was a thousand reads, one after another, on every
  // instance that heard it — two pages now. Past HEARD_MAX waiting the set is let go of for a read of every record.
  // A page that did not read is put back and read again after a pause that grows: taken out of the set before its
  // read, it was never read at all. The bound is the larger of HEARD_MAX and the records this instance knows: a
  // reading of every record costs more than a set that size.
  async #rereadWaiting() {
    const waiting = this.#heardSids;
    while ((waiting.size > 0 || this.#isOverflowing) && !this.#isClosed) {
      if (this.#isOverflowing || waiting.size > Math.max(HEARD_MAX, this.#catalog.size)) {
        waiting.clear();
        this.#isOverflowing = true;
        if (!(await this.#catchUp()).isWhole) return void this.#rereadLater();
        this.#isOverflowing = false;
        continue;
      }
      const sids = [];
      for (const sid of waiting) {
        sids.push(sid);
        if (sids.length >= HEARD_PAGE) break;
      }
      for (let i = 0; i < sids.length; i++) waiting.delete(sids[i]);
      const unread = await this.#rereadHeard(sids);
      if (this.#otel.enabled) this.#otel.recordFollow(sids.length);
      if (unread.length > 0) {
        for (let i = 0; i < unread.length; i++) waiting.add(unread[i]);
        return void this.#rereadLater();
      }
      this.#hearRetries = 0;
    }
    this.#isRereading = false;
  }

  // What was heard and did not read, read again after FOLLOW_BACKOFF doubled at every try, jittered, on the timer
  // `close()` clears.
  #rereadLater() {
    if (this.#isClosed) return;
    const ceiling = Math.min(MAX_FOLLOW_BACKOFF, FOLLOW_BACKOFF * 2 ** Math.min(this.#hearRetries, 16));
    this.#hearRetries++;
    this.#hearTimer = setTimeout(
      () => {
        this.#hearTimer = null;
        this.#heard = this.#heard.then(() => this.#rereadWaiting());
      },
      ceiling * (0.75 + Math.random() / 2),
    );
    this.#hearTimer.unref?.();
  }

  // Several writers, a write that met another instance's: the records it named and the holders of the values it
  // claimed read again, and a reservation whose holder holds no such value (an orphan) let go of, so the claim lands
  // the next time — a holder that does hold it is the catalog's to refuse then (a ValidationError, `unique`). Read
  // STRICTLY: a holder whose record was not read is judged nothing, and a read that fails is the write's failure. It
  // once read leniently — a failed read logged and passed — and a holder this instance had not heard yet, and could
  // not read, had no row here: its reservation went as an orphan's, and two records held one value.
  async #rereadConflict(sids, uniques) {
    const all = new Set(sids);
    for (let i = 0; i < uniques.length; i++) all.add(uniques[i][3]);
    // A record held after its batch failed to land: the batch landed first, and the write made again over it.
    if (this.#isHeldAmong(all)) {
      const failure = await this.#relandHeld();
      if (failure !== null && this.#isHeldAmong(all)) throw failure;
    }
    const read = all.size === 0 ? new Set() : await this.#rereadStrictly([...all]);
    const orphans = [];
    for (let i = 0; i < uniques.length; i++) {
      const claim = uniques[i];
      if (!read.has(claim[3])) continue;
      // The holder judged is named: the reservation goes only where it still names that sid — one another instance
      // claimed between this judgment and the removal is not this one's to take.
      if (this.#catalog.holdersOf(claim[0], claim[1], claim[2])?.has(claim[3]) !== true) {
        orphans.push([claim[0], claim[1], claim[2], claim[3]]);
      }
    }
    if (orphans.length > 0) {
      await this.#db.write({ uniques: { remove: orphans } });
      this.#logger.debug({ event: 'uniques.orphans', path: this.#path, count: orphans.length });
    }
  }

  // The records `sids` names read again in one call that fails where the medium fails (no record by record after it):
  // the sids read — laid here, held here, or landed by this instance since the read began (its own write is newer).
  async #rereadStrictly(sids, isThrown = false) {
    const mark = this.#entries.readMark();
    try {
      const found = await this.#db.records.getMany(sids);
      const read = new Set();
      for (let i = 0; i < sids.length; i++) {
        if (this.#isClosed) break;
        const sid = sids[i];
        const isRead =
          this.#entries.landedSince(sid, mark) || (await this.#reread(sid, found.get(sid) ?? null, { isThrown }));
        if (isRead) read.add(sid);
      }
      return read;
    } finally {
      this.#entries.readDone();
    }
  }

  // The records heard, read in one call; one by one where the engine cannot (a record gone reads as null). A record
  // this instance landed since the read began is left as it is: what the read has of it is older. Answers the sids
  // that did not read — said once a page (`follow.failed`, how many: a line a record was 200 of one transaction).
  // Several writers read a record heard without its check against the chain (`isUnchecked`): its block was read and
  // hashed twice a record heard; the record is verified when it is read cold.
  async #rereadHeard(sids) {
    const mark = this.#entries.readMark();
    const unread = [];
    let cause = null;
    try {
      let found = null;
      try {
        found = await this.#db.records.getMany(sids);
      } catch (error) {
        cause = error;
      }
      const how = { isUnchecked: this.#readsShared, isQuiet: true };
      for (let i = 0; i < sids.length; i++) {
        if (this.#isClosed) return unread;
        if (this.#entries.landedSince(sids[i], mark)) continue;
        const stored = found === null ? undefined : (found.get(sids[i]) ?? null);
        if (!(await this.#reread(sids[i], stored, how))) unread.push(sids[i]);
      }
    } finally {
      this.#entries.readDone();
    }
    if (unread.length > 0 || cause !== null) {
      this.#logger.warn({ event: 'follow.failed', path: this.#path, count: unread.length, err: cause });
    }
    return unread;
  }

  // One record as the engine holds it now: the cache dropped, the row made
  // again (a record gone loses it), a live Document refreshed. Whether it is as the engine holds it here now: false
  // where the reading failed.
  // `isThrown`: a record that does not read rejects, its own failure (a page read strictly for a pipeline); `isQuiet`:
  // its failure is counted and its caller says it, once for the page; `isBare`: the row alone where nobody holds a
  // Document of it (several writers). Answers whether it read.
  async #reread(
    sid,
    stored = undefined,
    { isBare = false, isThrown = false, isQuiet = false, isUnchecked = false } = {},
  ) {
    // An entry held — logged here and not landed, kept for the next open's replay — is the only copy of what its
    // batch made: never dropped for what another instance wrote since.
    if (this.#entries.held(sid)) return true;
    try {
      this.#entries.forget(sid);
      // Several writers, every record read again (a catch-up): one no Document is held of needs its row alone —
      // verified when it is read.
      if (isBare && stored !== undefined && stored !== null && this.#live(sid) === undefined) {
        await this.#entries.index(sid, stored, BARE_THROWN);
        return true;
      }
      await this.#entries.index(sid, stored, isUnchecked ? UNCHECKED_THROWN : THROWN);
      const entry = this.#entries.peek(sid) ?? null;
      const isLiveRecord = entry !== null && isAlive(entry);
      this.#emitUpdate(sid, isLiveRecord ? entry.data : null, isLiveRecord ? { ...entry.data } : {}, null, entry);
      return true;
    } catch (error) {
      this.#followStats.failed++;
      if (!isQuiet) this.#logger.warn({ event: 'follow.failed', path: this.#path, sid, err: error });
      if (isThrown) throw error;
      return false;
    }
  }

  // The change stream ended — an error, a close — and what the writer landed
  // meanwhile was not heard: the application is told once (ALX_ERR_FOLLOW_LOST),
  // the stream is subscribed again FIRST (so nothing landed from here on is
  // missed), and every record is read again, after what was heard before. A
  // stream that ends AGAIN before that reading is done is the same loss — a
  // medium that is down ends every stream it is asked for, and each end was an
  // `error`, a subscription and a reading of every record, hundreds a second:
  // not told again, subscribed again after a pause that grows (`#followLater`),
  // no second reading queued while one waits. The loss is over when a reading
  // finishes over a stream that is still up: `follow.recovered`.
  #followLost(cause) {
    if (this.#isClosed) return;
    this.#unhear?.();
    this.#unhear = null;
    const lost = this.#lost;
    lost.count++;
    this.#followStats.lost++;
    // A stream that ended before it outlived the pause it came after is the same run of losses: asked for again after
    // a pause that grows. Asked again at once at every reading that finished, a stream that failed a moment after
    // each subscription was subscribed 178 times a second.
    const isEarly = lost.count > 1 && lost.upSince !== null && Date.now() - lost.upSince < lost.pause;
    if (!isEarly) lost.tries = 0;
    lost.upSince = null;
    if (lost.since !== null) return void this.#followLater();
    lost.since = Date.now();
    this.#logger.warn({ event: 'follow.lost', path: this.#path, err: cause });
    const message = `Database ${this.#where()} lost the writer's change stream: every record is read again`;
    // What the cause said of itself, on the error the application hears (the stream's end names no reason of its own).
    const fields = { code: 'ALX_ERR_FOLLOW_LOST', path: this.#path, reason: cause?.reason ?? null, slot: this.#slot };
    notify(this, this.#logger, 'error', new SyncomError(message, { ...fields, cause }));
    notify(this, this.#logger, 'follow', { state: 'lost', ms: 0, records: 0 });
    if (isEarly) return void this.#followLater();
    this.#followAgain();
  }

  // The stream asked for again, and every record read again behind it. No stream to be had: asked for again after
  // the pause, the records read as of now meanwhile.
  #followAgain() {
    if (this.#isClosed) return;
    try {
      this.#subscribeChanges();
    } catch (error) {
      this.#unhear = null;
      this.#logger.warn({ event: 'follow.lost', path: this.#path, err: error });
      this.#followLater();
    }
    this.#readAllAgain();
  }

  // The stream asked for again after a pause — FOLLOW_BACKOFF doubled at every try of the loss, jittered,
  // MAX_FOLLOW_BACKOFF at most — on a timer `close()` clears; one such timer at a time.
  #followLater() {
    const lost = this.#lost;
    if (lost.timer !== null) return;
    const ceiling = Math.min(MAX_FOLLOW_BACKOFF, FOLLOW_BACKOFF * 2 ** Math.min(lost.tries, 16));
    lost.tries++;
    lost.pause = ceiling;
    lost.timer = setTimeout(
      () => {
        lost.timer = null;
        this.#followAgain();
      },
      ceiling * (0.75 + Math.random() / 2),
    );
    lost.timer.unref?.();
  }

  // Every record read again behind what was heard — one such reading queued or running at a time. One that
  // finishes over a stream lost meanwhile saw nothing of what landed since: read once more, behind the stream as
  // it is subscribed again (now, or by the timer that will). One that finishes over a stream still up ends the loss.
  #readAllAgain() {
    const lost = this.#lost;
    if (lost.isReading) return;
    lost.isReading = true;
    const at = lost.count;
    this.#heard = this.#heard.then(() => this.#readAll(at));
  }

  // The reading itself, `at` the losses counted when it was queued. One that did not finish ends no loss: read again
  // after a pause (`#readLater`) — said recovered, it left the follower reading what it read before for good.
  async #readAll(at) {
    const lost = this.#lost;
    const { isWhole, records } = await this.#catchUp();
    lost.isReading = false;
    if (this.#isClosed) return;
    if (!isWhole) return void this.#readLater();
    lost.reads = 0;
    if (this.#unhear === null) return;
    if (lost.count !== at) return void this.#readAllAgain();
    const ms = Date.now() - lost.since;
    lost.since = null;
    this.#followStats.recovered++;
    this.#logger.info({ event: 'follow.recovered', path: this.#path, ms, records });
    notify(this, this.#logger, 'follow', { state: 'recovered', ms, records });
  }

  // A reading of every record that did not finish, queued again after FOLLOW_BACKOFF doubled at every try, jittered,
  // on the timer `close()` clears.
  #readLater() {
    const lost = this.#lost;
    if (lost.readTimer !== null || this.#isClosed) return;
    const ceiling = Math.min(MAX_FOLLOW_BACKOFF, FOLLOW_BACKOFF * 2 ** Math.min(lost.reads, 16));
    lost.reads++;
    lost.readTimer = setTimeout(
      () => {
        lost.readTimer = null;
        this.#readAllAgain();
      },
      ceiling * (0.75 + Math.random() / 2),
    );
    lost.readTimer.unref?.();
  }

  // Every record read again, a page of sids at a time — the loop a catalog
  // rebuild runs — and the row of every record gone meanwhile taken. Answers
  // `{ isWhole, records }`: whether every record read (a failed page or a
  // record that did not read is no catch-up: said once, and read again), and
  // how many it read.
  async #catchUp() {
    const page = 500;
    const seen = new Set();
    const how = { isBare: this.#readsShared, isQuiet: true };
    let after = null;
    let unread = 0;
    let records = 0;
    for (;;) {
      if (this.#isClosed) return { isWhole: false, records };
      let sids = null;
      let found = null;
      const mark = this.#entries.readMark();
      try {
        try {
          sids = await this.#db.records.sids({ after, limit: page });
          found = await this.#db.records.getMany(sids);
        } catch (error) {
          this.#logger.warn({ event: 'follow.failed', path: this.#path, count: null, err: error });
          return { isWhole: false, records };
        }
        for (let i = 0; i < sids.length; i++) {
          seen.add(sids[i]);
          if (this.#entries.landedSince(sids[i], mark)) continue;
          if (await this.#reread(sids[i], found.get(sids[i]) ?? null, how)) records++;
          else unread++;
        }
      } finally {
        this.#entries.readDone();
      }
      if (sids.length < page) break;
      after = sids[sids.length - 1];
    }
    // The catalog's sids are shared: taken before any row goes.
    const held = this.#catalog.all();
    const gone = [];
    for (let i = 0; i < held.length; i++) {
      if (!seen.has(held[i])) gone.push(held[i]);
    }
    for (let i = 0; i < gone.length; i++) {
      if (!(await this.#reread(gone[i], undefined, how))) unread++;
    }
    if (unread > 0) {
      this.#logger.warn({ event: 'follow.failed', path: this.#path, count: unread, err: null });
      return { isWhole: false, records };
    }
    this.#followStats.caughtUp++;
    // A whole reading counts as the pages heard do: what another instance wrote, read again here.
    if (this.#otel.enabled) this.#otel.recordFollow(records);
    return { isWhole: true, records };
  }

  // Every record read again, or a rejection where one did not read: a pipeline's rebuild hands over what it read.
  async #catchUpStrictly() {
    const { isWhole } = await this.#catchUp();
    if (isWhole || this.#isClosed) return;
    const message = `Database ${this.#where()} could not read every record again`;
    throw new SyncomError(message, { code: 'ALX_ERR_FOLLOW_LOST', path: this.#path, reason: 'read', slot: this.#slot });
  }

  // The Record the application holds for `sid`, if it still does.
  #live(sid) {
    const ref = this.#records.get(sid);
    if (ref === undefined) return undefined;
    const record = ref.deref();
    if (record === undefined) this.#records.delete(sid);
    return record;
  }

  // The version this directory last ran, read and written by the schema
  // plugin (src/schema/api.js loadVersion) once the definitions are checked:
  // the snapshot's hash, and what ran before when it differs.
  async #loadSchema() {
    if (this.#version === null) return;
    const { hash, previous } = await this.#schemaHook.load();
    this.#schemaHash = hash;
    this.#schemaPrevious = previous;
  }

  /**
   * The schema this node runs — `{ version, hash }`, what hello carries —
   * plus `previous`: what `schema.json` held before this open when that was
   * another version or hash (an upgrade to run migrations after), `null`
   * otherwise. `null` without a schema.
   */
  get schemaInfo() {
    if (this.#version === null) return null;
    return {
      version: this.#version,
      hash: this.#schemaHash,
      previous: this.#schemaPrevious,
      held: this.#held,
      waiting: waitingOf(this.#core),
    };
  }

  // Ops held for a newer schema version (`ahead: 'hold'`) that this node now runs — every one of them, once it
  // holds no more: applied in log order, as if they had just arrived. The log keeps them flagged, so a later open
  // applies them again as no-ops; what waits still is kept past any retention, for as long as it waits.
  async #replayHeld() {
    const held = this.#log.held();
    const entries = [];
    for (let i = 0; i < held.length; i++) {
      if (isAppliedHere(held[i], this.#core)) entries.push(held[i]);
    }
    if (this.#ahead === 'hold') this.#log.pin((entry) => isWaiting(this.#core, entry));
    if (entries.length === 0) return;
    const touched = await this.#fold(entries);
    if (touched.size > 0) {
      await this.#persistBatch(touched, entries[0].seq, entries[entries.length - 1].seq);
    }
    this.#held = { replayed: touched.size };
    this.#logger.info({ event: 'schema.held', ...this.#held });
  }

  // What a record reads as: itself when it is of this node's version (or
  // newer, or there is no schema), the lens of it otherwise, computed once
  // per cached entry. Replication (`snapshot`, `applyOp`) reads the raw data.
  // A value at once — a promise only where a lens runs (a record of an older
  // version): every caller awaits it or hands it on from an async function.
  #view(sid, entry) {
    // The paths composed into nested objects, once per cached entry (the
    // data itself when it holds none); the lens over that.
    const composed = (entry.composed ??= compose(entry, this.#plugins));
    if (this.#lens === null || (entry.meta.v ?? 1) >= this.#version) return composed;
    return entry.view ?? this.#lensed(sid, entry, composed);
  }

  async #lensed(sid, entry, composed) {
    return (entry.view ??= await this.#lens(sid, composed, entry.meta.v ?? 1));
  }

  /** Rewrites every record of an older version as this one, through the lens — the schema plugin's (src/schema/api.js). */
  async migrate(options) {
    return this.#api('migrate')(this.#core, options);
  }

  // Which node this directory is (src/identity.js: the signing key, node.json, or getSid) — a follower's read, never
  // written (one of several writers' may find none in the root: an id of its own for the while).
  async #loadIdentity() {
    this.#nodeId = await loadIdentity({
      store: kvNamespace(this.#db.kv, ''),
      keyId: this.#identity?.id ?? null,
      kinds: this.kinds,
      getSid: this.#getSid,
      logger: this.#logger,
      readOnly: this.#isReadOnly,
    });
  }

  // Whether the records are several instances' — a writer of several, or a follower of them: read without their
  // chain block, the catalog derived from them (or the rows they carry), never one writer's saved one.
  get #readsShared() {
    return this.#isMany || this.#isManyFollower;
  }

  // `stats().writers`: one instance writes, or several — this one through its slot, as its node; a follower of
  // several holds none (decision 17 of review №12).
  #writersStats() {
    if (this.#isMany) return { mode: 'many', slot: this.#slot, origin: this.#nodeId };
    if (this.#isManyFollower) return { mode: 'many', slot: null, origin: null };
    return { mode: 'one' };
  }

  // A follower over an engine whose databases one instance opens.
  #notShared() {
    return new ArgumentError(
      `createDatabase({ readOnly }): the ${this.#engine.name} engine is not shared — one instance per database`,
    );
  }

  // A sealed record's data, through the encryption plugin's key — or none.
  #unseal(text) {
    if (this.#seal === null) throw missing('an encrypted record', 'encryption');
    return this.#seal.decrypt(text);
  }

  // The log is written before the record files are: a crash in between
  // leaves ops the records do not reflect yet. Re-applying the unsealed tail
  // is idempotent, so replaying more than necessary costs only time.
  async #replayTail() {
    const tail = this.#log.tail();
    if (tail.length === 0) return;
    const otel = this.#otel;
    if (!otel.enabled) return void (await this.#replay(tail));
    const startedMs = now();
    try {
      const attributes = { 'syncom.ops.count': tail.length };
      await traced(
        otel,
        'syncom.replay',
        attributes,
        () => this.#replay(tail),
        (records) => ({ 'syncom.records': records }),
      );
    } finally {
      otel.recordReplay(now() - startedMs);
    }
  }

  // Returns how many records the tail touched. An entry accepted but not
  // applied when it arrived (beforeApply said no, or it is held for a newer
  // schema) is left alone — that flag is what keeps it from landing here.
  async #replay(tail) {
    const applied = [];
    for (let i = 0; i < tail.length; i++) {
      if (!tail[i].skipped) applied.push(tail[i]);
    }
    const touched = await this.#fold(applied);
    if (touched.size > 0) await this.#persistBatch(touched, tail[0].seq, tail[tail.length - 1].seq);
    this.#log.applied(tail[0].seq, tail[tail.length - 1].seq);
    return touched.size;
  }

  // Log entries re-applied to the records they name, in order: the entries
  // touched, keyed by sid, each carrying the seq that last changed it. A
  // record that fails its integrity check is left as it is — the next read
  // reports it, which is where the caller expects to hear about it.
  async #fold(entries) {
    const touched = new Map();
    for (const { seq, op } of entries) {
      this.#clock.observe(op.ts);
      let current = null;
      try {
        current = touched.get(op.sid) ?? (await this.#entries.load(op.sid));
      } catch (error) {
        this.#logger.warn({ event: 'replay.skipped', sid: op.sid, err: error });
        continue;
      }
      if (current?.encrypted) continue;
      const { entry, changed } = applyOp(current, op, this.#limits);
      if (changed) touched.set(op.sid, keepScope(this.#core, keepRev({ ...entry, seq }, current), current, op));
    }
    return touched;
  }

  #initCollections() {
    for (const name of this.#entities.keys()) this[name] = new Collection(this, name);
    this.#collected();
  }

  // `collections` made again: one frozen object of the collections by name.
  #collected() {
    const collections = {};
    for (const name of this.#entities.keys()) collections[name] = this[name];
    this.#collections = Object.freeze(collections);
  }

  /** The collections by name, frozen — the same objects as `db.<Name>`; made again by `addCollections()` and `removeCollection()`. */
  get collections() {
    return this.#collections;
  }

  /** The local documents of this database (`get`, `set`, `delete`, `list`, `observe`, `scoped`) — the `local` plugin's. */
  get local() {
    if (this.#local === null) throw missing('db.local', 'local');
    return this.#local;
  }

  /** The attachments of this database (`put`, `get`, `has`, `list`, `remove`) — the `attachments` plugin's. */
  get attachments() {
    if (this.#attachments === null) throw missing('db.attachments', 'attachments');
    return this.#attachments;
  }

  /**
   * Where what writes for the database as a whole runs — `cleanup(db, { leader: db.maintenance })`, a pipeline, a
   * connector: this instance with one writer; with several, the holder of the named lock `@maintenance` (`db`,
   * `isLeader()`, `live(make)`, the shape of a shared database's leader).
   */
  get maintenance() {
    return this.#maintenance;
  }

  /** The named locks of this database over its medium (`request`, `query`) — the `locks` plugin's. */
  get locks() {
    if (this.#locks === null) throw missing('db.locks', 'locks');
    return this.#locks;
  }

  // The methods the api plugins put on every collection, `{ methods, writers }` (src/writes.js): what a Collection
  // binds to itself at its making, and a SharedCollection of /shared lays on itself.
  get [COLLECTION_METHODS]() {
    return this.#collectionMethods;
  }

  /**
   * Defines collections after the open: `{ [name]: definition }` (or a Map),
   * each as an entity of `createDatabase({ schema })` would be — its validator,
   * indexes, unique keys and search fields in force from here, the records
   * of the type the catalog holds indexed under them. Nothing is persisted:
   * the application adds them after every open, and the schema's hash in
   * hello does not move. Every definition is checked before any is taken —
   * a name defined already or taken by the database, a malformed definition
   * — and that is a TypeError. The schema plugin's (`ALX_ERR_PLUGIN_MISSING` without it).
   */
  async addCollections(defs) {
    if (this.#schemaHook === null) throw missing('addCollections()', 'schema');
    const given = definitionsOf(defs);
    if (given === null) throw new ArgumentError('addCollections() takes an object or a Map of definitions');
    const added = [];
    for (const item of given) {
      const name = item[0];
      const def = item[1];
      if (this.#entities.has(name)) {
        throw new ArgumentError(`addCollections(): collection '${name}' is defined already`);
      }
      if (name in this && !this.#removed.has(name)) {
        throw new ArgumentError(`addCollections(): collection name '${name}' is taken by the database itself`);
      }
      const defined = this.#schemaHook.define(name, def, this.#entities.keys());
      checkOrm(defined, 'addCollections()', this.#collectionMethods);
      this.#reservedKeys(new Map([[name, defined]]), 'addCollections()');
      // The text index too, before anything is taken: a definition that needs one the database has not is refused whole.
      added.push([defined, this.#textIndexOf(defined)]);
    }
    for (let i = 0; i < added.length; i++) {
      const pair = added[i];
      const def = pair[0];
      const index = pair[1];
      this.#entities.set(def.name, def);
      this.#catalog.define(def.name, def, index);
      this.#removed.delete(def.name);
      Object.defineProperty(this, def.name, {
        value: new Collection(this, def.name),
        writable: true,
        enumerable: true,
        configurable: true,
      });
      // The records of the type the catalog holds, indexed under the definition: pages of 500, each read in one
      // call of the engine, inside the queue behind the landings — a record in flight lands first, so no stale row
      // is laid over it; the queue is free between the pages.
      const sids = this.#catalog.sids(def.name).slice();
      for (let k = 0; k < sids.length; k += REINDEX_PAGE) {
        const page = sids.slice(k, k + REINDEX_PAGE);
        await this.#run(() => this.#landing(() => this.#entries.indexMany(page)));
      }
    }
    this.#collected();
    this.#flushCatalog();
    await this.#reserveAgain();
  }

  /**
   * Forgets a collection's definition: the records stay (a collection's
   * `remove()` deletes them), untyped by any definition from here. An
   * unknown name is a TypeError.
   */
  removeCollection(name) {
    if (!this.#entities.has(name)) throw new ArgumentError(`removeCollection(): no collection '${name}'`);
    this.#entities.delete(name);
    this.#catalog.define(name, null);
    // A collection is an own property of the database (`db.Task`); a removed one reads undefined and is no longer
    // listed, the instance keeping its shape.
    Object.defineProperty(this, name, { value: undefined, writable: true, enumerable: false, configurable: true });
    this.#removed.add(name);
    this.#collected();
    this.#flushCatalog();
    // Its reservations are let go of in the queue, behind the landings.
    this.#reserveAgain().catch((error) =>
      this.#logger.warn({ event: 'uniques.sync.failed', entity: name, err: error }),
    );
    this.#logger.info({ event: 'collection.removed', entity: name });
  }

  get schema() {
    return this.#schema;
  }

  /** The backend every file of this storage goes through — the adapter given to `createDatabase()`, or the platform's. */
  get fsi() {
    return this.#db.fsi ?? null;
  }

  /** The engine this database stores its bytes through — the one given, or the files engine over the backend. */
  get engine() {
    return this.#engine;
  }

  // The engine's database of stores: what a subpath that keeps side files
  // (the sync registry, a branch) reaches, never the application.
  get [DB]() {
    return this.#db;
  }

  // A Mango query as a predicate over `{ sid, ...record }`: the query plugin's (`ifMatch`).
  #predicate(query) {
    if (this.#matches === null) throw missing('update(sid, delta, { ifMatch })', 'query');
    return this.#matches(query);
  }

  // The cursor over a source seam (this storage's by default; a tag's for a
  // view at a tag): the query plugin's, ALX_ERR_PLUGIN_MISSING without it. Sealed records are left out unless asked
  // (`sealed: true`): the facade's collections ask — the key holder reads its own — while a host's query, an
  // agent's tool and a connector read through the seam as it is, and no sealed record leaves the key holder by them.
  get [CURSOR]() {
    return (entity, query, { source = this[SOURCE], sealed = false } = {}) => {
      if (this.#cursor === null) throw missing('select()');
      return this.#cursor(source, entity, query, { sealed: sealed === true });
    };
  }

  // What a Cursor reads through: the catalog, and a record as it reads —
  // lensed, without the read hooks (like `snapshot` and `swap`).
  get [SOURCE]() {
    if (this.#source !== null) return this.#source;
    const catalog = this.#catalog;
    this.#source = Object.freeze({
      logger: this.#logger,
      // The telemetry writer (the disabled one without the plugin): what a block counts its work through.
      otel: this.#otel,
      candidates: (entity, query) => catalog.candidates(entity, query),
      sids: (entity) => catalog.sids(entity),
      row: (sid) => catalog.row(sid),
      indexed: (entity) => catalog.indexed(entity),
      indexes: (entity) => catalog.indexes(entity),
      scan: (entity, plan, after) => catalog.scan(entity, plan, after),
      // The catalog's counts, for the planner: a scan's entries, a posting list's size, the collection's live rows, the
      // posting lists' union a scan is narrowed through.
      estimate: (entity, plan) => catalog.estimate(entity, plan),
      cardinality: (entity, field, values) => catalog.cardinality(entity, field, values),
      live: (entity) => catalog.live(entity),
      posting: (entity, field, values) => catalog.posting(entity, field, values),
      // Every plan a cursor makes, told to the advisors; `advise(fn)` adds one and answers what takes it off.
      planned: (entity, plan) => {
        for (const fn of this.#advisors) {
          try {
            fn(entity, plan);
          } catch (error) {
            // An advisor is a listener: its throw is its own, never the cursor's.
            this.#logger.warn({ event: 'listener.error', name: 'advise', err: error });
          }
        }
      },
      // The blobs store a peer's upload is kept in (the sync host's `blobPut`): the engine's own. A follower's too,
      // past the wrapper that refuses its writes — it opens over a `shared` engine alone, so the store is the one
      // its writer reads, and a blob is content-addressed and outside every write set: no lock is held for it, no
      // op made. Undefined where the engine keeps none; null once this instance lost its lease — it writes
      // nothing more, a blob neither.
      blobStore: () => (this.#isLeaseLost ? null : this.#rawBlobs),
      // `fn()` awaited by `close()` ahead of the links, the seal and the engine: a block finishes what it has in
      // flight and writes what it keeps there. Answers what takes it off again.
      closing: (fn) => {
        this.#closers.add(fn);
        return () => this.#closers.delete(fn);
      },
      // A node's own state written in this instance's slot (`what`: a local document, a registered node): told once an
      // instance where the slot is the first free one of the pool rather than one the process names.
      slotBound: (what) => this.#slotBound(what),
      // `fn()` with no other instance over this database in one of the same `name`: what a block reads and writes in the
      // kv the instances share as one step (whose a node is). Rejects where the name is not had in `timeout` ms.
      alone: (name, fn, timeout) => this.#alone(name, fn, timeout),
      // A plugin's own write (a local document) refused as the queue would refuse a write: closed, or read-only.
      guard: (what) => {
        if (this.#isClosed) throw new SyncomError('Storage is closed', { code: 'ALX_ERR_CLOSED' });
        if (this.#isReadOnly || this.#isLeaseLost) throw this.#refused(what);
      },
      advise: (fn) => {
        this.#advisors.add(fn);
        return () => this.#advisors.delete(fn);
      },
      searches: (entity) => catalog.searches(entity),
      subscribe: (entity, fn) => catalog.subscribe(entity, fn),
      // What a query result of `entity` is current as of: moves with every change of a record of the collection
      // the catalog heard of (its row, or the one it left), with its redefinition, and with a load or an adopt.
      generation: (entity) => catalog.generationOf(entity),
      // What the definitions are as of: moves with addCollections()/removeCollection(); a plan made under another is made again.
      definitions: () => catalog.definitions,
      // The entity definition of a collection (null for none): its sid rule, its references, its methods.
      definition: (entity) => this.#entities.get(entity) ?? null,
      // A transaction over this database's write API: what a cursor's write terminals run (a view at a
      // tag reads alone: its source has none).
      transact: (fn, options) => this.transact(fn, options),
      // Several records purged as one turn of the queue — one append, one landing — then scrubbed
      // from the log one by one: what a collection's `remove({ purge: true })` runs a page through.
      purgeMany: (sids, options) => this.#purgeMany(sids, options),
      // Every sid the catalog holds a row for — live, encrypted, a tombstone — sorted (shared: read it).
      all: () => catalog.all(),
      // Whether an entry — `{ meta }` is enough — reads as alive (the op model's `isAlive`; a dump's `deleted`).
      alive: (entry) => isAlive(entry),
      // Whether `sid` is a folded tombstone: its entry in the `tombstones` kv namespace, no record file.
      folded: (sid) => this.#entries.folded(sid),
      // Tombstones folded into the `tombstones` kv namespace (@alexify/syncom/cleanup), one write set: inside the
      // queue, behind the landings, so nothing of the records is in flight meanwhile.
      foldMany: (sids) => this.#run(() => this.#landing(() => this.#entries.foldMany(sids))),
      // The log's retained entries of a record, and the registered nodes' acked vectors (the sync plugin's).
      entriesOf: (sid) => this.#log.entriesOf(sid),
      // Folded tombstones taken away with their rows (`cleanup({ drop: true })`): the catalog forgets the sids.
      forgetMany: (sids) => this.#run(() => this.#landing(() => this.#entries.dropMany(sids))),
      nodes: () => (this.#sync === null ? [] : this.#sync.listNodes()),
      // The hubs' shared log (the sync plugin's SharedHub: `topic`, `cursor`, `turns()`), or null without one — what
      // a pipeline of several writers follows, since no one instance's log holds every instance's ops.
      topic: () => (this.#sync === null ? null : this.#sync[TOPIC]()),
      // Records another instance may have moved, read again from the engine behind what was heard before — every
      // record for `null` (several writers: what the topic names is in the records before this instance hears of it).
      // A page of sids (a pipeline's turn) is read STRICTLY: a record not read rejects, and the turn is read again —
      // taken as read, it was handed over without the record and its position passed (review №12, R-4).
      refresh: (sids) => {
        const run = this.#heard.then(() =>
          sids === null ? this.#catchUpStrictly() : this.#rereadStrictly(sids, true),
        );
        this.#heard = run.catch(NOOP);
        return run;
      },
      // A record as a reader of data sees it: the lensed view, or a sealed record's data as the key here opens
      // it (a copy: registers alone, no meta to compose) — a query over sealed records is answered from the
      // record at the key holder, never from the catalog.
      load: async (sid) => {
        const entry = await this.#entries.load(sid);
        if (entry === null) return null;
        if (entry.encrypted) return entry.data === null ? null : asJson(entry.data);
        return isAlive(entry) ? this.#view(sid, entry) : null;
      },
      // Several records as `load` reads them, in ONE read of the engine for the ones not cached: a
      // Map by sid, null for one absent or gone (a cursor's `populate`, `findBySids`).
      loadMany: async (sids) => {
        const entries = await this.#entries.loadMany(sids);
        const out = new Map();
        for (const pair of entries) {
          const sid = pair[0];
          const entry = pair[1];
          if (entry === null) out.set(sid, null);
          else if (entry.encrypted) out.set(sid, entry.data === null ? null : asJson(entry.data));
          else out.set(sid, isAlive(entry) ? await this.#view(sid, entry) : null);
        }
        return out;
      },
      // A record that is not this database's — a dump's — as it would read here, through the lens from its meta's
      // version, or from `version` where it has no meta (src/bootstrap.js readingOf): what an insert writes.
      reading: (record, version) => readingOf(this.#core, record, version),
      // The records something is held of for a newer schema version (src/hold.js), and one of them as a reader of that
      // version will read it — null where nothing is held of it, or where it is gone: whose attachments' bytes are
      // taken, served and kept before anything of it reads here.
      heldSids: () => heldSids(this.#core),
      loadHeld: async (sid) => {
        if (this.#ahead !== 'hold') return null;
        const current = await this.#current(sid);
        if (current?.encrypted) return null;
        const entry = heldOver(this.#core, sid, current);
        return entry !== current && isAlive(entry) ? this.#view(sid, entry) : null;
      },
      // The sealed records of a collection, by sid: what a query reads whole at the key holder.
      sealed: (entity) => catalog.sealed(entity),
      // A page of a peer's ops checked as a push checks them — well-formed, signed as `sync.signatures` asks, under the
      // key that is the origin — without applying one: `{ verdicts }` by position (VERDICT.OK, UNSIGNED, FORGED). What
      // a hub that cannot write asks before it forwards a page to the inbox.
      checkOps: (ops) => checkPage({ core: this.#core, signatures: this.#signatures }, ops),
      // What this node takes of a peer's word (src/word.js `takenOf`) past what `heldOf` says is held, in `scopes`:
      // what a hub that cannot write asks of one it forwards, or reads from its topic, as its writer does.
      wordOf: (op, heldOf, scopes) => takenOf(this.#core, op, heldOf, scopes),
      // The proofs of the streams of `vector`, as far as it goes, for whoever is told of it: the log's, else what was
      // kept of them. A stream nobody signed, or that was taken without one, has none.
      proofsOf: (vector) => this.#proofsOf(vector),
      // A peer's vector adopted as its word, with the proofs that came with it: `adoptVector` is the caller's own.
      adoptWord: (vector, options) => this.#run(() => adopt(this.#core, vector, { ...options, isChecked: true })),
      // The record brought to what a host holds of it (the dialer's revert of a refused op): the fields named —
      // every one for null — made to read as `target` (the host's data, flat) reads AND to be the kind the host
      // holds them as (`options.kinds`: its fields that are no registers), through the kinds' patches: a counter
      // moves by an inc, a set by adds and removes, a text by its diff, and a field of another kind here is unset
      // and made again as the host's — nothing the host accepted since is touched; `target` null forgets the record.
      revert: (sid, target, fields, options) => this.#revert(sid, target, fields, options),
      // SHA-256 of a text as base64url (src/crypto/digest.js hashText): what a connector names the backend's state
      // by in its checkpoint, so that it bundles no hasher of its own.
      digest: (text) => hashText(text),
      // The entry as it is — data and meta, a tombstone too — for the
      // inspector (@alexify/syncom/inspect); never for a reader of data.
      entry: (sid) => this.#entries.load(sid),
    });
    return this.#source;
  }

  // The unique keys `entry` would collide on, as the catalog knows them.
  async #conflicts(sid, entry) {
    // A record gone holds no key (a field op above its tombstone included).
    if (!isAlive(entry)) return [];
    const def = this.#definitionOf(entry.data);
    if (!def || def.unique.length === 0) return [];
    const view = await this.#view(sid, entry);
    const conflicts = this.#catalog.uniqueConflicts(def.name, sid, view);
    if (this.#inflight.size === 0) return conflicts;
    // Each (holder, key) once.
    const seen = new Set();
    for (let i = 0; i < conflicts.length; i++) seen.add(`${conflicts[i].other}\0${conflicts[i].fields.join(',')}`);
    const collide = (other, key) => {
      const pair = `${other}\0${key.join(',')}`;
      if (seen.has(pair)) return;
      seen.add(pair);
      conflicts.push({ fields: [...key], other });
    };
    // The records in flight are not in the catalog yet: their newest entries
    // hold their keys in `#inflightKeys`, read once each.
    const mine = [];
    for (let k = 0; k < def.unique.length; k++) {
      const key = def.unique[k];
      const text = this.#catalog.uniqueKey(view, key);
      mine.push(text);
      if (text === null) continue;
      const sids = this.#inflightKeys.get(`${def.name}\0${key.join(',')}\0${text}`);
      if (sids === undefined) continue;
      for (const other of sids) {
        if (other !== sid) collide(other, key);
      }
    }
    // The few a lens has not composed yet: by hand, as the catalog would.
    for (const other of this.#inflightUnkeyed) {
      if (other === sid) continue;
      const held = this.#inflightTop(other);
      if (held === undefined || held.data.$type !== entry.data.$type) continue;
      const theirs = await this.#view(other, held);
      for (let k = 0; k < def.unique.length; k++) {
        const key = def.unique[k];
        if (mine[k] !== null && mine[k] === this.#catalog.uniqueKey(theirs, key)) collide(other, key);
      }
    }
    return conflicts;
  }

  // A record's view as `#view` composes it, where it needs no await: at once without a lens or for a record of
  // this version, the lens's once it ran (`entry.view`); undefined before that.
  #viewNow(entry) {
    if (this.#lens === null || (entry.meta.v ?? 1) >= this.#version) {
      return (entry.composed ??= compose(entry, this.#plugins));
    }
    return entry.view;
  }

  // The unique keys the entry a record is in flight as holds, standing for it until it settles or takes off again.
  #keyInflight(sid, entry) {
    this.#unkeyInflight(sid);
    if (!isAlive(entry)) return;
    const def = this.#definitionOf(entry.data);
    if (!def || def.unique.length === 0) return;
    const view = this.#viewNow(entry);
    if (view === undefined) return void this.#inflightUnkeyed.add(sid);
    const pairs = [];
    for (let k = 0; k < def.unique.length; k++) {
      const key = def.unique[k];
      const text = this.#catalog.uniqueKey(view, key);
      if (text === null) continue;
      const pair = `${def.name}\0${key.join(',')}\0${text}`;
      let sids = this.#inflightKeys.get(pair);
      if (sids === undefined) this.#inflightKeys.set(pair, (sids = new Set()));
      sids.add(sid);
      pairs.push(pair);
    }
    if (pairs.length > 0) this.#inflightPairs.set(sid, pairs);
  }

  #unkeyInflight(sid) {
    this.#inflightUnkeyed.delete(sid);
    const pairs = this.#inflightPairs.get(sid);
    if (pairs === undefined) return;
    this.#inflightPairs.delete(sid);
    for (let i = 0; i < pairs.length; i++) {
      const sids = this.#inflightKeys.get(pairs[i]);
      if (sids === undefined) continue;
      sids.delete(sid);
      if (sids.size === 0) this.#inflightKeys.delete(pairs[i]);
    }
  }

  // The entity definition a record belongs to, by its `$type`.
  #definitionOf(data) {
    const type = data.$type;
    return typeof type === 'string' ? this.#entities.get(type) : undefined;
  }

  // A peer's op that would leave the record invalid under this node's
  // schema: `{ entity, issues }`, or null. The verdict is all this node takes
  // from its validator — the op is the peer's, already in its log, and is
  // never rewritten here; the same schema gives the same verdict everywhere.
  async #invalid(op, entry) {
    // A record the op leaves gone is read by no one: nothing to validate. Delete wins, so a field op that lands
    // above a tombstone leaves it gone on every node — validated nowhere, never skipped on one node and applied on
    // another, whichever of the two it met first.
    if (!isAlive(entry)) return null;
    const def = this.#definitionOf(entry.data);
    if (!def?.validator || !VALIDATED.has(op.type)) return null;
    try {
      await def.validator(project(def, op.sid, await this.#view(op.sid, entry)));
      return null;
    } catch (error) {
      return { entity: def.name, issues: error.issues };
    }
  }

  /**
   * Runs `data` through an entity's validator the way a write would —
   * under its sid field, without `$type` — and returns what the validator
   * gives back (defaults filled, aliases resolved). Rejects with a
   * ValidationError; the storage is untouched either way.
   */
  async check(entity, data) {
    return this.#api('check')(this.#core, entity, data);
  }

  /** This node's stable identity — the `origin` of every op it creates. */
  get nodeId() {
    return this.#nodeId;
  }

  /** `'verify'`, `'require'` or `false` — `createDatabase({ sync: { signatures } })`. */
  get signatures() {
    return this.#signatures;
  }

  /** The names of the plugins this storage was opened with (`createDatabase({ plugins })`). */
  get plugins() {
    return this.#plugins.names;
  }

  /** The names of the kind plugins among them — what hello tells a peer this node can hold. */
  get kinds() {
    const mods = this.#plugins.kinds;
    const names = [];
    for (let i = 0; i < mods.length; i++) names.push(mods[i].name);
    return names;
  }

  // The registry itself, for the subpaths that fold patches or open a fork.
  get [PLUGINS]() {
    return this.#plugins;
  }

  // The node's identity for a subpath that signs what is not an op
  // (presence): `{ id, signMessage, verifyMessage }`, or null without the
  // signing plugin. Never the keys.
  get [SIGNER]() {
    return this.#identity;
  }

  get path() {
    return this.#path;
  }

  /** What the database is called: the name given, the one it was first opened with, else its path. */
  get name() {
    return this.#name;
  }

  /**
   * The record's `_id`: its storage's own id (src/engine.js) — MongoDB's ObjectId as hex, another engine's integer —
   * never replicated; undefined where the engine keeps none or the record has not landed yet.
   */
  localIdOf(sid) {
    return this.#entries.localIdOf(sid);
  }

  get log() {
    return this.#log;
  }

  get logger() {
    return this.#logger;
  }

  /**
   * The telemetry writer built from `options.telemetry` — what SyncManager
   * and OpLog record through. Opaque: its shape is an implementation detail.
   */
  get telemetry() {
    return this.#otel;
  }

  /** The sync manager — the `sync` plugin's; ALX_ERR_PLUGIN_MISSING without it. */
  get sync() {
    if (this.#sync === null) throw missing('storage.sync', 'sync');
    return this.#sync;
  }

  /** The highest per-origin seq applied here — what a peer compares against. */
  get vector() {
    return this.#log.vector;
  }

  /** Whether every write is refused: opened with `readOnly: true` (a follower), or a writer whose lease was lost. */
  get readOnly() {
    return this.#isReadOnly;
  }

  /**
   * The room the medium has: `{ usage, quota }` in bytes — the engine's own estimate where it has one (memory: what
   * it holds; SQLite: the file and its volume; IndexedDB: the browser's Storage API), the files engine's volume
   * under the path (`usage` null; the browser's Storage API over OPFS); null where the medium says nothing (MongoDB,
   * an engine over a port).
   */
  quota() {
    const db = this.#db;
    if (db !== null && typeof db.estimate === 'function') return db.estimate();
    if (this.#engine.name === 'files') return estimateStorage(this.#path);
    return Promise.resolve({ usage: null, quota: null });
  }

  /** Asks the browser to keep this origin's storage out of eviction (`navigator.storage.persist()`); true where nothing need be asked. */
  persist() {
    return persistStorage();
  }

  /**
   * The node's health, as an operator reads it: what is queued, cached,
   * catalogued, retained and locked. No I/O — every number is in memory.
   */
  stats() {
    let pinned = 0;
    // #live deletes the slot it reads when its Record is gone: safe mid-walk.
    for (const sid of this.#records.keys()) {
      if (this.#live(sid) !== undefined) pinned++;
    }
    const observers = this.#observers.count;
    const log = this.#log;
    const health = log.health;
    return {
      name: this.#name,
      closed: this.#isClosed,
      // Who writes: one instance (the lock, the engine's lease), or several — this one through its slot, as its node.
      writers: this.#writersStats(),
      plugins: this.plugins,
      queue: this.#queued,
      cache: { size: this.#entries.size, max: this.#cacheMax, pinned },
      catalog: { entries: this.#catalog.size, dirty: this.#catalog.dirty },
      tags: this.#tags === null ? null : { count: this.#tags.size, corrupt: this.#tags.corrupt },
      // Records whose files lag the log: deferred by `createDatabase({ defer })`, or
      // held after a write that failed (replayed at the next open).
      held: this.#entries.heldSids().size,
      deferred: this.#window.size,
      inflight: this.#inflightCount,
      // The local writes so far: made at once, through the queue, folded into the one before (LOG-9, LOG-11).
      commits: { fast: this.#commits.fast, queued: this.#commits.queued, coalesced: this.#commits.coalesced },
      // The text handles open (src/text/handle.js): how many, how many hold edits not logged yet, and the
      // run offsets reserved for them over every field.
      handles: this.#handleStats(),
      // The window `createDatabase({ defer })` gave, what the last deferred landing
      // took (the next window is at least that), and the positions waiting.
      defer: { window: this.#defer, flushCost: this.#window.cost, positions: this.#window.positions },
      observers,
      // The collections defined, the advisors watching the plans, the tombstones folded into their namespace, and
      // the query plugin's cache (entries, the rows they hold) and live runs — null without the plugin.
      collections: this.#entities.size,
      advisors: this.#advisors.size,
      tombstones: this.#entries.foldedCount,
      query: this.#queryStats === null ? null : this.#queryStats(),
      log: {
        length: log.length,
        floor: log.floor,
        next: log.next,
        epoch: log.epoch,
        segments: log.segments,
        latestTs: log.latestTs,
        droppedTs: log.droppedTs,
        corrupt: log.corrupt,
        rollFailures: log.rollFailures,
        pins: log.pins,
        journaled: health.journaled,
        open: health.open,
        unapplied: health.unapplied,
        torn: health.torn,
        lost: health.lost,
        appendFailures: health.appendFailures,
      },
      chain: this.#chain ? { tail: this.#chain.tailHash } : null,
      // How the database is held — the lock key, the engine's lease or a slot — when its lease lapses unless renewed
      // (`null` under Web Locks, or once lost), whether it was lost, and whether its renewals fail now.
      lock: this.#lock
        ? {
            kind: this.#lockKind,
            mode: this.#lockOptions.mode,
            expiresAt: this.#lock.expiresAt ?? null,
            lost: this.#isLeaseLost,
            // Its renewals failing now: until one lands.
            late: this.#isLeaseLate,
          }
        : null,
      readOnly: this.#isReadOnly,
      // A follower's count of what it heard; null on a writer.
      // What it heard of the others — a follower's, and an instance of several writers' (`waiting`: the records
      // heard and not read again yet: how far behind the others it is); null on one writer.
      follow: this.#isReadOnly || this.#isMany ? { ...this.#followStats, waiting: this.#heardSids.size } : null,
      // Several writers: the conflicts this instance's writes met — made again, and given up; null otherwise.
      conflicts: this.#isMany ? { ...this.#conflictStats } : null,
      // Where what writes for the whole database runs: whether here, how often the lock changed hands, what follows it.
      maintenance: this.#maintenance === null ? null : this.#maintenance.stats(),
      // The named locks of this instance (`db.locks`): how many it holds, how many requests wait — null without the
      // plugin. Numbers: a name may carry an identifier, and what `stats()` says is logged.
      locks: this.#locks === null ? null : this.#locks.stats(),
      // The unique keys by who checks them, the duplicates a backfill found, the reservations the storage held when
      // last counted (in the background, a minute apart at most, while this is asked).
      uniques: this.#uniquesNow(),
      // The engine and what its write sets cost so far.
      engine: {
        name: this.#engine.name,
        capabilities: this.#engine.capabilities,
        writes: this.#engineStats.writes,
        failures: this.#engineStats.failures,
        ms: Math.round(this.#engineStats.ms),
      },
    };
  }

  // One write set of the engine done, in `ms`, or failed: counted, and told to the meter where there is one.
  #engineWrote(ms, ok) {
    const stats = this.#engineStats;
    stats.writes++;
    if (!ok) stats.failures++;
    stats.ms += ms;
    if (this.#otel.enabled) this.#otel.recordEngineWrite(this.#engine.name, ms, ok);
  }

  // The record as a write path reads it: the entry its newest in-flight op
  // leaves it as, else what the cache or the file holds.
  // A record's ops in flight: `{ items, head }` — the entries at `items[head..]`,
  // oldest first. They land in log order, so a settle takes the head in O(1)
  // (the array compacted once the head passes half of it); N writes to one
  // record that cannot fold were N splices from the bottom, O(N²).
  #current(sid) {
    return this.#inflightTop(sid) ?? this.#entries.load(sid);
  }

  // The same, where it is known at once: undefined when only the file knows
  // (an entry not cached, a record never written here).
  #currentNow(sid) {
    return this.#inflightTop(sid) ?? this.#entries.peek(sid);
  }

  // A page of records read ahead of a transaction's writes, in ONE read of the engine (`EntryStore.loadMany`): the
  // cache filled with the ones there, and the sids that are nowhere — none in flight, none on the medium —
  // answered, for the transaction to take as absent without asking again. Inside the queue: nothing of this
  // instance is written meanwhile (another instance's write is the landing's conflict, as after a point read).
  async #warm(sids) {
    const cold = [];
    for (let i = 0; i < sids.length; i++) {
      if (this.#inflightTop(sids[i]) === undefined) cold.push(sids[i]);
    }
    const absent = [];
    if (cold.length === 0) return absent;
    const found = await this.#entries.loadMany(cold);
    for (const pair of found) {
      if (pair[1] === null) absent.push(pair[0]);
    }
    return absent;
  }

  // A record's entry in flight at `position`, or undefined.
  #inflightAt(sid, position) {
    const stack = this.#inflight.get(sid);
    if (stack === undefined) return undefined;
    for (let i = stack.items.length - 1; i >= stack.head; i--) {
      if (stack.items[i].position === position) return stack.items[i].entry;
    }
    return undefined;
  }

  // The entry a record's newest op in flight leaves it as, or undefined.
  #inflightTop(sid) {
    const stack = this.#inflight.get(sid);
    if (stack === undefined || stack.items.length === stack.head) return undefined;
    return stack.items[stack.items.length - 1].entry;
  }

  // A record's entry in flight at `position`: on the stack, or — the newest
  // there at that position already — in its place (a write grown by the one
  // after it, src/commit.js coalesced).
  #takeOff(sid, entry, position) {
    let stack = this.#inflight.get(sid);
    if (stack === undefined) this.#inflight.set(sid, (stack = { items: [], head: 0 }));
    const { items } = stack;
    const top = items.length > stack.head ? items[items.length - 1] : null;
    if (top !== null && top.position === position) top.entry = entry;
    else {
      items.push({ entry, position });
      this.#inflightCount++;
    }
    this.#keyInflight(sid, entry);
  }

  // The op at `position` landed (or failed): its entry is no longer in flight.
  #settle(sid, position) {
    const stack = this.#inflight.get(sid);
    if (stack === undefined) return;
    const { items } = stack;
    let i = stack.head;
    while (i < items.length && items[i].position !== position) i++;
    if (i === items.length) return;
    if (i === stack.head) {
      stack.head++;
      if (stack.head > 64 && stack.head * 2 > items.length) {
        stack.items = items.slice(stack.head);
        stack.head = 0;
      }
    } else items.splice(i, 1);
    this.#inflightCount--;
    if (stack.items.length === stack.head) {
      this.#inflight.delete(sid);
      this.#unkeyInflight(sid);
    }
  }

  // A group the medium did not take: what was built on its seqs is dropped; and where the medium refused it as
  // another holder's (the engine's fence, a slot taken while this instance was away), the instance is read-only
  // from here on — at once, not at its lease's next renewal.
  #groupFailed(error, from) {
    this.#takenBack(from);
    if (error?.code === 'ALX_ERR_LEASE_LOST') this.#lostLease(error);
  }

  // A group of appends failed: every in-flight entry at or past `from` was
  // built on seqs taken back, and goes before any ticket rejects.
  #takenBack(from) {
    for (const item of this.#inflight) {
      const sid = item[0];
      const stack = item[1];
      const { items } = stack;
      let taken = 0;
      while (items.length > stack.head && items[items.length - 1].position >= from) {
        items.pop();
        this.#inflightCount--;
        taken++;
      }
      if (items.length === stack.head) {
        this.#inflight.delete(sid);
        this.#unkeyInflight(sid);
      } else if (taken > 0) this.#keyInflight(sid, items[items.length - 1].entry);
    }
  }

  // The landings go one after another, in log order, outside the queue; a
  // failed one fails its own write alone.
  // The chain may end in a write made at once (`core.landed`): its group's
  // promise, which rejects when the group failed — a step runs after it
  // either way, and a reader that waits for the landings waits for this.
  #drained() {
    return this.#landings.then(NOOP, NOOP);
  }

  #landing(step) {
    this.#slowSteps++;
    const done = this.#landings.then(step, step);
    const settled = () => {
      this.#slowSteps--;
    };
    this.#landings = done.then(settled, settled);
    return done;
  }

  // Every mutation passes through one queue — or is made at once on an idle
  // queue (#fastCommit), which is a turn of its own: the chain's tail pointer, the
  // log's seq counter and a record's entry are all read-then-written, and two
  // interleaved writers would race all three.
  #run(task) {
    if (this.#isClosed) return Promise.reject(new SyncomError('Storage is closed', { code: 'ALX_ERR_CLOSED' }));
    if (this.#isReadOnly) return Promise.reject(this.#refused('a write'));
    // A write or apply hook runs inside the queue; a write it issues would
    // wait for the hook that waits for it. Refused here, where the deadlock
    // would otherwise begin. Read hooks run outside the queue and are not
    // counted — a write from one simply queues.
    if (this.#inHook > 0) {
      return Promise.reject(
        new SyncomError(
          'Cannot write to the storage from inside a hook: the write would wait for the hook that waits for it',
          { code: 'ALX_ERR_IN_HOOK' },
        ),
      );
    }
    if (this.#task.inside()) {
      return Promise.reject(
        new SyncomError(
          'Cannot write to the database from inside a transaction or modify(): write through tx, or return the record',
          { code: 'ALX_ERR_IN_TRANSACTION' },
        ),
      );
    }
    this.#queued++;
    const result = this.#queue.then(task, task);
    const settled = result.finally(() => {
      this.#queued--;
    });
    this.#queue = settled.catch(() => {});
    return result;
  }

  // Every hook that runs inside the mutation queue goes through here, so the
  // guard above knows one is running. Returns what the hook returns; a throw
  // is a HookError. The read hooks call runHook directly.
  async #hook(name, ...args) {
    if (!this.#hooks[name]) return undefined;
    const otel = this.#otel;
    const startedMs = otel.enabled ? now() : 0;
    this.#inHook++;
    try {
      return await runHook(this.#hooks, name, ...args);
    } finally {
      this.#inHook--;
      if (startedMs) otel.recordHook(name, now() - startedMs);
    }
  }

  // A live Record reads what get() reads: through the lens and the read
  // hooks. Those run after the write, outside the mutation queue — a read
  // hook may write, and that write waits for the queue — in the order the
  // writes came; with neither, the Record is refreshed at once.
  #emitUpdate(sid, data, delta, source = null, entry = null) {
    const record = this.#live(sid);
    if (!record) return;
    const isPlain = entry !== null && !entry.encrypted;
    const isLensed = data !== null && isPlain && this.#lens !== null && (entry.meta.v ?? 1) < this.#version;
    const isHooked = this.#hooks.beforeRead !== null || this.#hooks.afterRead !== null;
    // The Record reads as get() does: the paths composed (`profile/city` under
    // `profile`, a list element's fields on it), never the fields apart.
    let shown = null;
    if (data !== null) shown = isPlain ? (entry.composed ??= compose(entry, this.#plugins)) : composeData(data);
    if (!isLensed && !isHooked && this.#refreshing === 0) {
      // The reading itself: the Record may lay the delta's fields over what it
      // holds rather than copy the whole record again.
      return void record[REFRESH](shown, delta, source, isPlain);
    }
    this.#refreshing += 1;
    this.#refreshed = this.#refreshed.then(async () => {
      try {
        let view = isLensed ? await this.#view(sid, entry) : shown;
        if (view !== null && isHooked) {
          await runHook(this.#hooks, 'beforeRead', { sid });
          const replaced = await runHook(this.#hooks, 'afterRead', { sid }, view);
          if (replaced !== undefined) view = replaced;
        }
        return void record[REFRESH](view, delta, source);
      } catch (error) {
        // A read hook that refuses leaves the Record as it was.
        return void this.#logger.warn({ event: 'record.refresh', sid, err: error });
      } finally {
        this.#refreshing -= 1;
      }
    });
  }

  #scope(sid, data) {
    const scope = this.#scopeOf(sid, composeData(data));
    if (typeof scope !== 'string' || scope.length === 0 || scope === GLOBAL_SCOPE) return GLOBAL_SCOPE;
    if (!isStreamName(scope)) {
      throw new ArgumentError(
        `sync.scope(${sid}) returned ${JSON.stringify(scope)}: a scope is a short name without '@'`,
      );
    }
    return scope;
  }

  // What a write path observes of a record it holds before it stamps — the
  // newest stamp there — unless it lies beyond the skew allowed: a peer's
  // meta taken before merge metas were checked, or under `maxSkew: Infinity`.
  // Observed, it would carry every later stamp of this node, on any record,
  // past what its peers take (ALX_ERR_SKEW everywhere, for good: the log seeds the
  // clock at the next open). Left out, a write to that record stamps below
  // it and loses the fields it holds until the wall clock gets there. Told
  // once per record.
  #observeHeld(stamp, sid) {
    if (!stamp) return;
    const at = Date.now();
    if (stamp[0] <= at + this.#maxSkew) return void this.#clock.observe(stamp[0]);
    if (this.#skewed.has(sid)) return;
    this.#skewed.add(sid);
    this.#logger.warn({ event: 'clock.skew.ignored', sid, ts: stamp[0], ahead: stamp[0] - at });
  }

  // The actor of one write: the call's own, else the storage's (asked when
  // it is a function), else none. A string on the op, never in the record.
  // Who a write says made it: the given actor, else the configured one — a
  // string or null at once, a promise only where the actor is a function.
  #actorOf(given) {
    if (given === undefined && typeof this.#actor === 'function') return this.#awaitActor();
    const actor = given !== undefined ? given : this.#actor;
    return actorName(actor);
  }

  async #awaitActor() {
    return actorName(await this.#actor());
  }

  // One chain block per applied batch: `records` maps every touched sid to
  // the hash of its data after the batch, `from`/`to` are the log positions.
  // A logged batch's records, written: true when they landed. The append
  // was the commit point — the ops are durable and replicate from the log —
  // so a backend that fails here (a full disk, a quota) does not undo them:
  // the entries are held in memory and the batch stays unapplied, replayed
  // onto the files at the next open. Reported, never thrown.
  async #land(touched, fromSeq, toSeq) {
    try {
      // After a lost lease nothing of this instance is written: what was
      // logged stays in the log for the next holder's replay, held here.
      if (this.#isLeaseLost) throw this.#refused('a landing');
      await this.#persistBatch(touched, fromSeq, toSeq);
    } catch (error) {
      // The medium refused the set as another holder's: read-only from here on, the batch held like any other.
      if (error?.code === 'ALX_ERR_LEASE_LOST') this.#lostLease(error);
      await this.#unpersisted(touched, error);
      if (this.#isMany) this.#holdBatch(touched, fromSeq, toSeq);
      return false;
    }
    // A record written by this batch (a peer's page, a replay, a repair) was
    // written from the cache, which held its deferred local ops too: those
    // are on disk now, so their slot goes and their positions are applied —
    // a later flush must not lay the older deferred entry over this file.
    // A slot made while this batch was landing (a later local write, its
    // position past the batch) is not covered and stays.
    for (const sid of touched.keys()) this.#window.settle(sid, toSeq);
    return true;
  }

  // Several writers: a batch whose landing failed, kept to be landed again.
  #holdBatch(touched, fromSeq, toSeq) {
    if (this.#isLeaseLost || this.#isClosed) return;
    this.#heldBatches.push({ sids: [...touched.keys()], fromSeq, toSeq });
    this.#relandLater();
  }

  // Whether a record of `sids` is held for a batch that failed to land.
  #isHeldAmong(sids) {
    if (this.#heldBatches.length === 0) return false;
    for (const sid of sids) {
      if (this.#entries.held(sid)) return true;
    }
    return false;
  }

  // The held batches landed again after a pause — FOLLOW_BACKOFF doubled at every try that failed, jittered,
  // MAX_FOLLOW_BACKOFF at most — on a timer `close()` clears; one such timer at a time.
  #relandLater() {
    const relanding = this.#relanding;
    if (relanding.timer !== null || this.#heldBatches.length === 0 || this.#isClosed || this.#isReadOnly) return;
    const ceiling = Math.min(MAX_FOLLOW_BACKOFF, FOLLOW_BACKOFF * 2 ** Math.min(relanding.tries, 16));
    relanding.timer = setTimeout(
      () => {
        relanding.timer = null;
        void this.#relandHeld();
      },
      ceiling * (0.75 + Math.random() / 2),
    );
    relanding.timer.unref?.();
  }

  // Every held batch landed again, a step of the landing chain (in log order, behind what lands now), one landing at
  // a time: the first failure, or null.
  #relandHeld() {
    const relanding = this.#relanding;
    if (relanding.running === null) {
      relanding.running = this.#landing(() => this.#relandOnce()).finally(() => {
        relanding.running = null;
      });
    }
    return relanding.running;
  }

  // One try of every held batch: its records as this instance holds them, read again where another instance moved
  // them and the batch's ops laid over what they are (`#persistAgain`), and the group applied once they landed. A
  // record no longer held was landed by a later write of it, which carried what the batch made: the group is applied.
  async #relandOnce() {
    const relanding = this.#relanding;
    const batches = this.#heldBatches;
    this.#heldBatches = [];
    const left = [];
    let failure = null;
    for (let i = 0; i < batches.length; i++) {
      const batch = batches[i];
      if (this.#isClosed || this.#isReadOnly) {
        left.push(batch);
        continue;
      }
      const touched = new Map();
      for (let k = 0; k < batch.sids.length; k++) {
        const sid = batch.sids[k];
        const entry = this.#entries.held(sid) ? this.#entries.cached(sid) : undefined;
        if (entry !== undefined) touched.set(sid, entry);
      }
      try {
        if (touched.size > 0) await this.#persistAgain(touched, batch.fromSeq, batch.toSeq);
        this.#log.applied(batch.fromSeq, batch.toSeq);
        for (const sid of touched.keys()) this.#window.settle(sid, batch.toSeq);
        this.#logger.info({ event: 'storage.held.landed', records: touched.size });
      } catch (error) {
        failure ??= error;
        left.push(batch);
      }
    }
    this.#heldBatches = left.concat(this.#heldBatches);
    if (failure !== null) this.#logger.warn({ event: 'storage.held.failed', batches: left.length, err: failure });
    relanding.tries = failure === null ? 0 : relanding.tries + 1;
    this.#relandLater();
    return failure;
  }

  // The deferred window lands every slot now (tag(), close(), flush()).
  #flushDeferred() {
    return this.#window.flush();
  }

  async #unpersisted(touched, error) {
    for (const item of touched) {
      const sid = item[0];
      const entry = item[1];
      await this.#entries.hold(sid, entry);
    }
    const sids = [...touched.keys()];
    // The sids by name up to a bound, and how many: a batch of thousands is one line, not a page.
    const named = sids.length > UNPERSISTED_NAMED ? sids.slice(0, UNPERSISTED_NAMED) : sids;
    this.#logger.error({ event: 'storage.unpersisted', sids: named, count: sids.length, err: error });
    const message = `${sids.join(', ')}: logged, but not written; held until the next open`;
    const fields = { sids, cause: error };
    // A medium that is full: said on the error, so the application can ask for room (`quota()`, `persist()`).
    if (isQuotaError(error)) fields.quota = true;
    notify(this, this.#logger, 'error', new SyncomError(message, { code: 'ALX_ERR_UNPERSISTED', ...fields }));
  }

  // One writer's batch is landed as it is: a plain dispatcher, no promise of its own around the landing's.
  #persistBatch(touched, fromSeq, toSeq) {
    return this.#isMany ? this.#persistAgain(touched, fromSeq, toSeq) : this.#persistOnce(touched, fromSeq, toSeq);
  }

  // A write of several writers met a conflict (`retried`), was given up (`exhausted`, with why) or landed after
  // one (`landed`): counted for `stats()`, recorded where telemetry is on — `kind` a local `write`, a `transact`, a
  // peer's `page`.
  #conflicted(result, kind, attempts, reason) {
    if (result !== 'landed') this.#conflictStats[result]++;
    if (this.#otel.enabled) this.#otel.recordWriteConflict(result, kind, attempts, reason);
  }

  async #persistAgain(touched, fromSeq, toSeq) {
    // Several writers: a record another instance moved since the batch read it is read again, the batch's ops of it
    // applied again over what it is now — an op joins whatever it meets — and the batch landed again.
    const { retryFor, backoff } = this.#settings.writers;
    const startedMs = Date.now();
    for (let tries = 1; ; tries++) {
      try {
        const landed = await this.#persistOnce(touched, fromSeq, toSeq);
        if (tries > 1) this.#conflicted('landed', 'page', tries, null);
        return landed;
      } catch (error) {
        if (error?.code !== 'ALX_ERR_WRITE_CONFLICT') throw error;
        let reason = null;
        if (tries >= this.#retries) reason = 'retries';
        else if (Date.now() - startedMs >= retryFor) reason = 'time';
        this.#conflicted(reason === null ? 'retried' : 'exhausted', 'page', tries, reason);
        if (reason !== null) throw error;
        await this.#refold(touched, error.sids ?? [], fromSeq, toSeq);
        // The pause a local write takes between its tries: eight rounds at once met the same writer eight times.
        await conflictPause(tries, backoff);
      }
    }
  }

  // The records of a batch `sids` names, read again from the engine and the batch's logged ops of them applied again.
  async #refold(touched, sids, fromSeq, toSeq) {
    for (let i = 0; i < sids.length; i++) {
      const sid = sids[i];
      if (!touched.has(sid)) continue;
      this.#entries.forget(sid);
      let entry = await this.#entries.load(sid);
      const logged = this.#log.entriesOf(sid);
      for (let k = 0; k < logged.length; k++) {
        if (logged[k].seq < fromSeq || logged[k].seq > toSeq || logged[k].skipped) continue;
        const { op } = logged[k];
        entry = keepScope(this.#core, keepRev(applyOp(entry, op, this.#limits).entry, entry), entry, op);
      }
      touched.set(sid, entry);
    }
  }

  // Several writers: the records a log group's ops made here — each one's entry in flight at its position — staged
  // as one write set that rides with the group (src/log.js `land`): the records with the rev they were made
  // against, their reservations claimed, the chain's block. A group of a peer's ops stages none: its records land
  // after it, as with one writer (`#persistBatch`, read again where another instance moved them).
  async #stageLanding(entries) {
    const touched = new Map();
    for (let i = 0; i < entries.length; i++) {
      const sid = entries[i].op.sid;
      const entry = this.#inflightAt(sid, entries[i].seq);
      if (entry !== undefined) touched.set(sid, entry);
    }
    if (touched.size === 0) return undefined;
    const first = entries[0].seq;
    const last = entries[entries.length - 1].seq;
    let block = null;
    if (this.#chain) {
      const records = {};
      for (const sid of touched.keys()) records[sid] = await sha256(touched.get(sid).data);
      block = await this.#chain.block({ records, from: this.#log.formatId(first), to: this.#log.formatId(last) });
    }
    const claiming = new Set(touched.keys());
    const staged = await this.#entries.stageMany(
      touched,
      block?.hash ?? null,
      block === null ? null : { put: block.puts },
      claiming,
    );
    this.#staging.set(entries, { staged, block });
    return staged.batch;
  }

  // A group and the records it staged landed: the cache and the catalog laid, the block committed, the group applied.
  async #landed(entries, answer) {
    const first = entries[0].seq;
    const staging = this.#staging.get(entries);
    this.#staging.delete(entries);
    // A group that staged nothing carried no records — a peer's page, a joined snapshot: its records land AFTER it
    // (`#persistBatch`), and the path that lands them marks it applied once they did. Marked here, a page whose
    // landing then failed was sealed at the next roll and never replayed: the peer's write gone from the records.
    if (staging === undefined) return;
    await staging.staged.finish(answer === true ? null : answer);
    if (staging.block !== null) this.#chain.committed(staging.block.hash);
    this.#log.applied(first, entries[entries.length - 1].seq);
  }

  async #persistOnce(touched, fromSeq, toSeq) {
    if (this.#chain) {
      const records = {};
      for (const item of touched) {
        const sid = item[0];
        const entry = item[1];
        records[sid] = await sha256(entry.data);
      }
      const from = this.#log.formatId(fromSeq);
      const to = this.#log.formatId(toSeq);
      const block = await this.#chain.block({ records, from, to });
      // One write set for the batch — the block, its tail and the records: atomic where the engine has transactions.
      await this.#entries.writeMany(touched, block.hash, { put: block.puts });
      this.#chain.committed(block.hash);
      return block.hash;
    }
    await this.#entries.writeMany(touched, null);
    return null;
  }

  // The one local write path — src/commit.js, inside the queue.

  [COMMIT](type, sid, payload, options = {}) {
    if (!isRecordSid(sid)) return Promise.reject(invalidSid(sid));
    return this.#fastCommit(type, sid, payload, options, true) ?? this.#queuedCommit(type, sid, payload, options);
  }

  // A write whose caller takes no answer (the methods that resolve to
  // nothing): the commit, resolving to undefined.
  #write(type, sid, payload, options = {}) {
    if (!isRecordSid(sid)) return Promise.reject(invalidSid(sid));
    return (
      this.#fastCommit(type, sid, payload, options, false) ?? this.#queuedCommit(type, sid, payload, options).then(NOOP)
    );
  }

  async #queuedCommit(type, sid, payload, options) {
    this.#commits.queued++;
    const core = this.#core;
    const { op, done } = this.#isMany
      ? await this.#again([sid], options, (turn) => commit(core, type, sid, payload, options, turn))
      : await this.#run(() => commit(core, type, sid, payload, options));
    // The queue is free once the op is appended; the caller waits for the
    // landing — the disk, the file, the hooks, the listeners.
    if (done !== null) await done;
    return op;
  }

  // Several writers: a write tried once a turn of the queue (decision 6 of review №12) — where it met a conflict, its
  // records read again and the pause taken OUTSIDE the queue, so a record two instances fight over holds up none of the
  // writes of the others (every write of the instance waited out every pause of it) — behind the writes asked before
  // it of the same records (`#lanes`): a later write of one never lands ahead of the try that conflicted. `sids` null:
  // a transaction's, known once a try of it met a conflict, which the writes asked after it of those records then wait
  // for (it waits for none itself: two transactions never wait for each other).
  async #again(sids, options, tryOnce) {
    const tries = triesOf(this.#core, options);
    const lane = this.#enterLanes(sids);
    try {
      await lane.ready;
      for (let tried = 1; ; tried++) {
        const out = await this.#run(() => tryOnce({ attempt: tried, tries }));
        if (out === null || out === undefined || out.again === undefined) return out;
        if (sids === null) this.#holdLanes(out.again.sids ?? [], lane);
        await againAfter(this.#core, out.again, tried);
      }
    } finally {
      lane.leave();
    }
  }

  // The lanes of `sids` entered: each sid's tail now this write's, and `ready` once every write before it of them is
  // done.
  #enterLanes(sids) {
    const lanes = this.#lanes;
    const done = Promise.withResolvers();
    const tails = new Map();
    const waits = [];
    for (let i = 0; i < (sids?.length ?? 0); i++) {
      const before = lanes.get(sids[i]);
      if (before !== undefined) waits.push(before);
      lanes.set(sids[i], done.promise);
      tails.set(sids[i], done.promise);
    }
    const leave = () => {
      done.resolve();
      for (const entry of tails) if (lanes.get(entry[0]) === entry[1]) lanes.delete(entry[0]);
    };
    return { ready: waits.length === 0 ? null : Promise.all(waits), done: done.promise, tails, leave };
  }

  // A transaction's records, the tail of their lanes from here on: a write asked after this of one waits for it and
  // for whatever it waited for there, and the transaction waits for nothing.
  #holdLanes(sids, lane) {
    const lanes = this.#lanes;
    for (let i = 0; i < sids.length; i++) {
      if (lane.tails.has(sids[i])) continue;
      const before = lanes.get(sids[i]);
      const tail = before === undefined ? lane.done : Promise.all([before, lane.done]);
      lanes.set(sids[i], tail);
      lane.tails.set(sids[i], tail);
    }
  }

  // A write made at once (src/commit.js commitAtOnce) — or null, and the
  // queue takes it. At once is what a queue turn of its own would be: the
  // queue idle and no hook running, so nothing interleaves (the op is
  // appended before this returns); no landing step pending, so it never
  // lands ahead of one; the record live and held here, of an entity with no
  // validator and no unique key; nothing encrypted, nothing expected.
  #fastCommit(type, sid, payload, options, answer) {
    if (!this.#canIssueFast || this.#queued !== 0 || this.#inHook !== 0 || this.#slowSteps !== 0 || this.#isClosed) {
      return null;
    }
    if (this.#isReadOnly) return null;
    if (options.encrypted === true || (options.expect !== undefined && options.expect !== null)) return null;
    const current = this.#currentNow(sid);
    if (current === undefined || current === null || current.encrypted || !isAlive(current)) return null;
    // The entity the record is of — and the one the write makes it (a `$type` a
    // set or a write adds; a schema sets the lens, so this is never reached
    // with one, but the queue is what validates and it is not left to that).
    const def = this.#definitionOf(current.data);
    if (def !== undefined && def !== null && (def.validator || def.unique.length > 0)) return null;
    const data = payload?.data;
    if (data !== null && typeof data === 'object' && typeof data.$type === 'string') {
      const after = this.#entities.get(data.$type);
      if (after !== undefined && after !== null && (after.validator || after.unique.length > 0)) return null;
    }
    this.#queued++;
    try {
      return commitAtOnce(this.#core, type, sid, payload, options, current, answer, this.#commits);
    } catch (error) {
      return Promise.reject(error);
    } finally {
      this.#queued--;
    }
  }

  // Public API

  async saveData(sid, data, options = {}) {
    const { encrypted = this.#encrypted, actor, expect = null, retries, retryFor } = options;
    await this[COMMIT]('write', sid, { data }, { encrypted, actor, expect, retries, retryFor });
  }

  async loadData(sid) {
    return this.get(sid);
  }

  async validate(sidOrOptions = {}, data, blockHash) {
    // Two shapes share one method: `validate(sid, data, blockHash)` checks a
    // single record against its block, anything else walks the chain. A record
    // sid is always a string, so that is the discriminator.
    const isChainValidation = typeof sidOrOptions !== 'string' && !data && !blockHash;
    if (this.#chain === null) {
      let why =
        "the chain plugin is not registered (createDatabase({ plugins: [chain] }) from '@alexify/syncom/chain')";
      if (this.#isManyFollower) why = 'a follower of several writers (each slot keeps its own chain)';
      else if (this.#plugins.names.includes('chain')) why = 'createDatabase({ chain: false })';
      throw new DataError(`${why}: this storage keeps no chain to validate against`, { code: 'ALX_ERR_NO_CHAIN' });
    }
    if (isChainValidation) {
      return await this.#chain.validate(sidOrOptions);
    }
    const sid = sidOrOptions;
    try {
      const block = await this.#blockOf(blockHash);
      if (block === null) return false;
      const expectedHash = await sha256(data);
      // A local write commits `{ sid, hash }`; a replicated batch commits
      // `{ records: { [sid]: hash } }` for every record it touched.
      if (block.data.records) return block.data.records[sid] === expectedHash;
      return block.data.hash === expectedHash && block.data.sid === sid;
    } catch {
      return false;
    }
  }

  // The block filed under `blockHash`, verified — it must hash to the name it is filed under: a file planted beside
  // the chain with the right `records` map is not a commit — and kept, the least lately used let go of past
  // VERIFIED_RECORDS records named between them (the one just read stays, whatever it names); null for one that
  // is not there or is not what it claims.
  async #blockOf(blockHash) {
    const kept = this.#blocks.get(blockHash);
    if (kept !== undefined) {
      // Used last: the map's newest again.
      this.#blocks.delete(blockHash);
      this.#blocks.set(blockHash, kept);
      return kept.block;
    }
    const block = await this.#chain.readBlock(blockHash);
    if (!block || (await sha256(block)) !== blockHash) return null;
    // Two reads of one block that both missed: kept, and counted, once.
    if (this.#blocks.has(blockHash)) return block;
    const weight = block.data?.records ? Object.keys(block.data.records).length : 1;
    this.#blocks.set(blockHash, { block, weight });
    this.#blocksWeight += weight;
    for (const pair of this.#blocks) {
      if (this.#blocksWeight <= VERIFIED_RECORDS || pair[0] === blockHash) break;
      this.#blocks.delete(pair[0]);
      this.#blocksWeight -= pair[1].weight;
    }
    return block;
  }

  // The sid a record's data names under its entity's definition — a composite
  // sid from the declared fields, the sid field's value — with the data the
  // record is written as (the sid field leaves it); null when the data names
  // none, and the sid is minted. A derived sid outside the sid class, or a
  // composite with a field missing, is ALX_ERR_INVALID_SID.
  #named(data) {
    const def = this.#definitionOf(data);
    if (def === undefined) return null;
    const named = namedSid(def, data);
    if (named === null) return null;
    if (named.sid === null) {
      throw new DataError(`A ${def.name} ${sidReason(named)}`, {
        code: 'ALX_ERR_INVALID_SID',
        details: {
          entity: def.name,
          field: named.field,
        },
      });
    }
    if (!isRecordSid(named.sid)) throw invalidSid(named.sid);
    return named;
  }

  // A minted sid: `getSid` may be sync or async — every call site awaits this.
  async #mint() {
    const sid = await this.#getSid();
    if (!isRecordSid(sid)) {
      const error = invalidSid(sid);
      error.message = `createDatabase({ getSid }): ${error.message}`;
      throw error;
    }
    return sid;
  }

  /**
   * Writes a new record: under the sid its data names — its entity's
   * composite sid, or the sid field's value — when it names one (a live record
   * there already is `ALX_ERR_EXISTS`, decided inside the queue), else under a
   * minted one. Resolves to the sid.
   */
  async insert(data, options = {}) {
    if (!isPlainObject(data)) throw new ArgumentError('insert() takes a plain object');
    const named = this.#named(data);
    if (named === null) {
      const sid = await this.#mint();
      await this.saveData(sid, data, options);
      return sid;
    }
    const { sid } = named;
    // A live record there already is ALX_ERR_EXISTS, decided inside the queue (`expect: ABSENT`) — an encrypted write
    // too.
    try {
      await this.saveData(sid, named.data, { ...options, expect: ABSENT });
    } catch (error) {
      if (error?.code === 'ALX_ERR_EXISTS' && this.#otel.enabled) this.#otel.recordInsertNamed('exists');
      throw error;
    }
    if (this.#otel.enabled) this.#otel.recordInsertNamed('ok');
    return sid;
  }

  async has(sid) {
    const entry = await this.#entries.load(sid);
    return entry !== null && (entry.encrypted || isAlive(entry));
  }

  /** Whether `sid` is a live record here — answered from the catalog, no I/O. */
  hasRecord(sid) {
    // A string that is no sid never is one: a live Record asks this of every
    // string field it holds, and a long text hashed into two maps cost the
    // text on every keystroke.
    return isRecordSid(sid) && (this.#catalog.has(sid) || this.#live(sid) !== undefined);
  }

  // The raw read, as a copy: what `get` returns before its hooks, what
  // `swap` compares against (so a redacting afterRead cannot break its CAS).
  // `getCachedData()` and `snapshot()` are the raw objects, for callers that
  // know not to touch them.
  async #read(sid) {
    return patchMethods.reading(this.#core, sid, await this.#entries.load(sid));
  }

  async get(sid, { at } = {}) {
    if (at !== undefined) return this.#api('getAt', 'get(sid, { at })', 'versions')(this.#core, sid, at);
    await runHook(this.#hooks, 'beforeRead', { sid });
    const data = await this.#read(sid);
    const replaced = await runHook(this.#hooks, 'afterRead', { sid }, data);
    return replaced === undefined ? data : replaced;
  }

  // Versions, patches and tags — src/versions/api.js, one delegate each.

  async diff(sid, from, to) {
    return this.#api('diff')(this.#core, sid, from, to);
  }

  // A patch, a restore and a compaction write the record as it reads: what an
  // open handle on it holds is logged first, or it would be stamped below the
  // reset and dropped unsaid (src/text/handle.js). Without a handle on the
  // record the call takes its turn of the queue at once, as it always did.
  async applyPatches(sid, patches, options) {
    const flushed = this.#flushEditsOf(sid);
    if (flushed !== null) await flushed;
    return patchMethods.applyPatches(this.#core, sid, patches, options);
  }

  async restore(sid, at, options) {
    const flushed = this.#flushEditsOf(sid);
    if (flushed !== null) await flushed;
    return this.#api('restore')(this.#core, sid, at, options);
  }

  async compact(sid, options) {
    const flushed = this.#flushEditsOf(sid);
    if (flushed !== null) await flushed;
    return patchMethods.compact(this.#core, sid, options);
  }

  #handleStats() {
    let pending = 0;
    for (const handle of this.#edits) {
      if (handle.pending) pending++;
    }
    let extents = 0;
    for (const runs of this.#extents.values()) extents += runs.size;
    return { open: this.#edits.size, pending, extents };
  }

  // The handles open on `sid` flushed, or null where there is none.
  #flushEditsOf(sid) {
    let hasAny = false;
    for (const handle of this.#edits) {
      if (handle.sid === sid) hasAny = true;
    }
    return hasAny ? this.#flushEdits(sid) : null;
  }

  async tag(name) {
    if (this.#isMany) throw manyWriters('tag()', 'tags');
    await this.#flushEdits();
    return this.#api('tag')(this.#core, name);
  }

  // Every open handle's edits logged (src/text/handle.js), every handle tried
  // whatever another's flush did; one ALX_ERR_UNLOGGED for them all, naming how many
  // handles and edits were not logged, with the first cause.
  async #flushEdits(sid = null) {
    let handles = 0;
    let edits = 0;
    let cause = null;
    for (const handle of this.#edits) {
      if (sid !== null && handle.sid !== sid) continue;
      try {
        await handle.flush();
      } catch (error) {
        handles++;
        edits += typeof error?.edits === 'number' ? error.edits : 0;
        cause ??= error;
      }
    }
    if (cause === null) return;
    const message = `Edits of ${handles} text handle${handles === 1 ? '' : 's'} could not be logged`;
    throw new SyncomError(message, { code: 'ALX_ERR_UNLOGGED', handles, edits, cause });
  }

  // A handle's listener of the `transaction` event, kept by record sid; the
  // storage's one listener is attached with the first and taken off with the
  // last. A turn is handed to each listener of a record it touched, once.
  #follow(sid, listener) {
    let listeners = this.#followers.get(sid);
    if (listeners === undefined) this.#followers.set(sid, (listeners = new Set()));
    listeners.add(listener);
    if (this.#following === null) {
      this.#following = (event) => this.#followed(event);
      this[LISTEN]('transaction', this.#following);
    }
    return () => {
      const current = this.#followers.get(sid);
      if (current === undefined) return;
      current.delete(listener);
      if (current.size === 0) this.#followers.delete(sid);
      if (this.#followers.size === 0 && this.#following !== null) {
        this.off('transaction', this.#following);
        this.#following = null;
      }
    };
  }

  #followed(event) {
    const { ops } = event;
    // A record made again from the log (`repair`): its followers alone, with the entry it reads as now.
    if (event.repaired !== undefined) {
      const listeners = this.#followers.get(event.repaired);
      if (listeners === undefined) return;
      for (const listener of listeners) {
        try {
          listener(event);
        } catch (error) {
          this.#logger.warn({ event: 'listener.error', name: 'handle', err: error });
        }
      }
      return;
    }
    let told = null;
    for (let i = 0; i < ops.length; i++) {
      const listeners = this.#followers.get(ops[i].sid);
      if (listeners === undefined) continue;
      for (const listener of listeners) {
        if (told !== null && told.has(listener)) continue;
        (told ??= new Set()).add(listener);
        try {
          listener(event);
        } catch (error) {
          this.#logger.warn({ event: 'listener.error', name: 'handle', err: error });
        }
      }
    }
  }

  async untag(name) {
    return this.#api('untag')(this.#core, name);
  }

  /** The tags, oldest first. */
  tags() {
    return this.#api('tags')(this.#core);
  }

  at(name) {
    return this.#api('at')(this.#core, name);
  }

  atVersion(at) {
    return this.#api('atVersion')(this.#core, at);
  }

  /** Who last wrote a field: `{ origin, ts }`, or null — see src/blame.js. */
  lastEditorOf(sid, field) {
    return blame.lastEditorOf(this.#core, sid, field);
  }

  /** Every node that wrote something the record still carries, sorted. */
  editorsOf(sid) {
    return blame.editorsOf(this.#core, sid);
  }

  async editorOf(sid, key, index) {
    return this.#api('editorOf')(this.#core, sid, key, index);
  }

  async history(sid, options) {
    return this.#api('history')(this.#core, sid, options);
  }

  /** Every live record sid, sorted — tombstones excluded, encrypted records included. From the catalog: no I/O. */
  async list() {
    return this.#catalog.sids();
  }

  async set(sid, data, options = {}) {
    if (!isPlainObject(data)) throw new ArgumentError('set() takes a plain object');
    await this.saveData(sid, data, options);
  }

  /**
   * Leaves a tombstone; with `data`, the fields it carries lie on the
   * tombstone — read by whoever reads it (a `change` of `action: 'delete'`
   * with `data`, a peer's hook), never by `get()`, which answers null.
   */
  async delete(sid, { actor, data, retries, retryFor } = {}) {
    await this[COMMIT]('delete', sid, tombstone(data), { actor, retries, retryFor });
    this.#records.delete(sid);
  }

  // `purge()` over several sids: the ops as one transaction, the scrubs after.
  async #purgeMany(sids, options) {
    const tries = triesIn(options);
    const purge = async (tx) => {
      for (let i = 0; i < sids.length; i++) await tx.commit('purge', sids[i], {}, tries);
    };
    const { done } = this.#isMany
      ? await this.#again(sids, tries, (turn) => transact(this.#core, purge, tries, turn))
      : await this.#run(() => transact(this.#core, purge, tries));
    if (done !== null) await done;
    await this.#core.scrub(sids);
    for (let i = 0; i < sids.length; i++) this.#records.delete(sids[i]);
  }

  /**
   * Drops the database: closed, and every store of it removed from the
   * engine — the identity, the records, the log, the tags, the chain
   * (`engine.remove(path)`) — under the lock, before it is let go of, so
   * nothing opens the directory meanwhile. A follower, or a writer whose
   * lease was lost, is refused (ALX_ERR_READ_ONLY): the database is another
   * instance's to drop. A node opened at the path again is a new node.
   * `dropDatabase(path, { engine })` does the same for a closed one — and is
   * what a database closed already drops through.
   */
  async drop() {
    if (this.#isReadOnly || this.#isLeaseLost) throw this.#refused('drop()');
    // Several writers: the database is every instance's — one does not take it away from under the others.
    if (this.#isMany) throw manyWriters('drop()', 'drop');
    this.#logger.info({ event: 'database.drop', path: this.#path });
    if (this.#closing !== null) {
      await this.#closing;
      return dropDatabase(this.#path, { engine: this.#engine });
    }
    this.#closing = this.#close(true);
    return this.#closing;
  }

  /**
   * Forgets a record HERE, with no op: its file and pieces removed, its
   * catalog row with them, every entry of it in this node's log scrubbed and
   * flagged skipped (a replay applies none of them again; the stream keeps
   * its headers, so no peer sees a gap). Nothing reaches a peer: what a node
   * does with the records of a scope a host took back (`ALX_ERR_REVOKED`), where a
   * `delete` would be an op the host refuses. A later op of the record from
   * a peer makes it again. Idempotent.
   */
  async forget(sid) {
    if (!isRecordSid(sid)) {
      throw new DataError(`forget(): ${String(sid)} is not a record sid`, { code: 'ALX_ERR_INVALID_SID' });
    }
    // One turn of the queue: the deferred slot goes with the record (a flush after would lay it back as a file),
    // then the log's entries are scrubbed and flagged skipped — before the next turn can write the sid again.
    await this.#run(async () => {
      await this.#landing(() => {
        this.#window.settle(sid, Infinity);
        return this.#entries.remove(sid);
      });
      await this.#log.scrub([sid], { skip: true });
    });
    this.#records.delete(sid);
    this.#emitUpdate(sid, null, {}, null, null);
  }

  /**
   * Forgets a record for good: a `purge` op (which no later write revives)
   * and a scrub of every entry of the sid from this node's log — peers do
   * the same when it reaches them. The chain holds hashes only. Idempotent.
   */
  async purge(sid, { actor, retries, retryFor } = {}) {
    await this[COMMIT]('purge', sid, {}, { actor, retries, retryFor });
    await this.#core.scrub([sid]);
    this.#records.delete(sid);
  }

  /**
   * Sets the listed fields (a `set` op) — or, written in operators (`$set`,
   * `$unset`, `$inc`, `$addToSet`, `$pull`, `$push`, `$pop`, `$min`, `$max`,
   * `$rename`), the ops each one means by the kind of its field, as one
   * transaction. With `ifMatch` (a Mango query, the query plugin's) the
   * write is made only where the record matches it, inside the queue, and
   * resolves to whether it was.
   */
  update(sid, delta, options) {
    const ifMatch = options?.ifMatch ?? null;
    if (isRecordSid(sid) && isPlainObject(delta)) {
      let hasOperators = false;
      try {
        hasOperators = isOperators(delta);
      } catch (error) {
        return Promise.reject(error);
      }
      // The operators and a condition are decided inside the queue, over the record as it is: a transaction.
      if (ifMatch !== null || hasOperators) {
        return this.transact((tx) => tx.update(sid, delta, options), triesIn(options));
      }
      // A record held here and live is there: no file to ask.
      const current = this.#currentNow(sid);
      if (current !== undefined && current !== null && (current.encrypted || isAlive(current))) {
        return this.#write('set', sid, { data: delta }, triesIn(options));
      }
    }
    return this.#update(sid, delta, options);
  }

  /**
   * Changes record `sid` by a function: `fn(copy)` runs inside the mutation
   * queue over a copy of the record as it reads, and what it leaves — what
   * it returns, or the copy when it returns nothing — is written as the ops
   * that take the record there (a field changed, a field gone; `null`
   * deletes). Two `modify()` calls on one record compose: each reads what
   * the one before it left. A write through the database from inside `fn`
   * is ALX_ERR_IN_TRANSACTION. Resolves to the record as it reads after, or null.
   */
  modify(sid, fn, options = {}) {
    if (typeof fn !== 'function') return Promise.reject(new ArgumentError('modify() takes a function'));
    const { actor, message, source, retries, retryFor } = options;
    return this.transact((tx) => modifyIn(tx, sid, fn, { actor }), { actor, message, source, retries, retryFor });
  }

  async #update(sid, delta, options) {
    if (!isRecordSid(sid)) throw invalidSid(sid);
    if (!(await this.has(sid))) throw new SyncomError(`Record ${sid} not found`, { code: 'ALX_ERR_NOT_FOUND', sid });
    if (!isPlainObject(delta)) throw new ArgumentError('update() takes a plain object');
    await this[COMMIT]('set', sid, { data: delta }, triesIn(options));
  }

  // The field kinds beyond registers: counters and sets from src/fields.js,
  // one delegate each; a plugin's methods — lists, texts, trees — through
  // its module (src/plugin.js). A method of a plugin this storage was not
  // opened with rejects with ALX_ERR_PLUGIN_MISSING naming the subpath.

  // A plugin's method the facade has no stub for (a plugin of the
  // application's) goes on this storage as it is on a transaction's: called
  // with the lent core first. One named like a member of the storage (or
  // `then`, which would make it a thenable) is refused at open.
  #installMethods() {
    const { methods } = this.#plugins;
    for (const name of Object.keys(methods)) {
      // A stub of the facade reaches the registry already.
      if (Object.hasOwn(HOME, name) && name in this) continue;
      if (name in this || name === 'then') {
        throw new ArgumentError(`createDatabase(): a plugin's method ${name}() is a member of the storage already`);
      }
      const method = methods[name];
      Object.defineProperty(this, name, {
        value: (...args) => method(this.#core, ...args),
        configurable: true,
        enumerable: false,
        writable: false,
      });
    }
  }

  #api(name, what = `${name}()`, home = undefined) {
    const method = this.#plugins.methods[name];
    if (method === undefined) throw missing(what, home);
    return method;
  }

  // Whether the directory holds tags (tags.json with a tag, or unreadable).
  async #hasTags() {
    const text = await this.#db.kv.get('', 'tags.json');
    if (text === null) return false;
    try {
      const parsed = JSON.parse(text);
      return !Array.isArray(parsed?.tags) || parsed.tags.length > 0;
    } catch {
      return true;
    }
  }

  inc(sid, key, value, options) {
    return attempt(() => fieldMethods.inc(this.#core, sid, key, value, options));
  }

  add(sid, key, elements, options) {
    return attempt(() => fieldMethods.add(this.#core, sid, key, elements, options));
  }

  remove(sid, key, elements, options) {
    return attempt(() => fieldMethods.remove(this.#core, sid, key, elements, options));
  }

  /** Removes fields of any kind from a record — one name or an array; a field it does not hold is no op. */
  unset(sid, fields, options) {
    return attempt(() => fieldMethods.unset(this.#core, sid, fields, options));
  }

  // The hot writes call their method at once, without an async frame of
  // their own: a refusal of the arguments — or ALX_ERR_PLUGIN_MISSING — is a
  // rejection all the same.
  splice(sid, key, index, count, content, options) {
    return attempt(() => this.#api('splice')(this.#core, sid, key, index, count, content, options));
  }

  push(sid, key, content, options) {
    return attempt(() => this.#api('push')(this.#core, sid, key, content, options));
  }

  async updateText(sid, key, text, options) {
    return this.#api('updateText')(this.#core, sid, key, text, options);
  }

  async mark(sid, key, start, end, name, value, options) {
    return this.#api('mark')(this.#core, sid, key, start, end, name, value, options);
  }

  async unmark(sid, key, start, end, name, options) {
    return this.#api('unmark')(this.#core, sid, key, start, end, name, options);
  }

  async unmarkById(sid, key, markId, options) {
    return this.#api('unmarkById')(this.#core, sid, key, markId, options);
  }

  async spans(sid, key) {
    return this.#api('spans')(this.#core, sid, key);
  }

  async revision(sid, key) {
    return this.#api('revision')(this.#core, sid, key);
  }

  async cursor(sid, key, index, options) {
    return this.#api('cursor')(this.#core, sid, key, index, options);
  }

  async elementAt(sid, key, index) {
    return this.#api('elementAt')(this.#core, sid, key, index);
  }

  async elements(sid, key) {
    return this.#api('elements')(this.#core, sid, key);
  }

  async insertEmbed(sid, key, index, embed, options) {
    await this.#api('insertEmbed')(this.#core, sid, key, index, embed, options);
  }

  async splitBlock(sid, key, index, block, options) {
    await this.#api('splitBlock')(this.#core, sid, key, index, block, options);
  }

  async joinBlock(sid, key, index, options) {
    await this.#api('joinBlock')(this.#core, sid, key, index, options);
  }

  async updateBlock(sid, key, index, block, options) {
    await this.#api('updateBlock')(this.#core, sid, key, index, block, options);
  }

  async block(sid, key, index) {
    return this.#api('block')(this.#core, sid, key, index);
  }

  async position(sid, key, cursor) {
    return this.#api('position')(this.#core, sid, key, cursor);
  }

  async positions(sid, key, cursors) {
    return this.#api('positions')(this.#core, sid, key, cursors);
  }

  toDelta(changes, field) {
    return this.#api('toDelta')(this.#core, changes, field);
  }

  async applyDelta(sid, key, delta, options) {
    return this.#api('applyDelta')(this.#core, sid, key, delta, options);
  }

  async blocks(sid, key) {
    return this.#api('blocks')(this.#core, sid, key);
  }

  async index(sid, key, cursor) {
    return this.#api('index')(this.#core, sid, key, cursor);
  }

  setAt(sid, key, index, value, options) {
    return attempt(() => this.#api('setAt')(this.#core, sid, key, index, value, options));
  }

  move(sid, key, from, to, options) {
    return attempt(() => this.#api('move')(this.#core, sid, key, from, to, options));
  }

  async treeMove(sid, key, node, parent, options) {
    return this.#api('treeMove')(this.#core, sid, key, node, parent, options);
  }

  async treeRemove(sid, key, node, options) {
    return this.#api('treeRemove')(this.#core, sid, key, node, options);
  }

  /**
   * Rebuilds the record `sid` from what this node's log holds of it — for a
   * file that fails its integrity check (`ALX_ERR_INTEGRITY`) or is torn. The
   * retained entries are replayed from the first whole-record op among
   * them (a `write`, `merge`, `delete` or `purge`; a scrubbed one is a
   * no-op), the result written through the usual seam with a chain block of
   * its own. What comes out is what a peer replaying this log from that op
   * would hold; a sid with no such op retained — compacted away, never
   * written here, encrypted — rejects with `ALX_ERR_UNRECOVERABLE`. Returns how many
   * ops went in and whether the record is alive.
   */
  repair(sid) {
    if (!isRecordSid(sid)) return Promise.reject(invalidSid(sid));
    return this.#run(() => this.#repair(sid));
  }

  async #repair(sid) {
    // The entries applied here, and the first whole-record op among them.
    const retained = this.#log.entriesOf(sid);
    const entries = [];
    let start = -1;
    for (let i = 0; i < retained.length; i++) {
      const held = retained[i];
      if (!isAppliedHere(held, this.#core)) continue;
      const { type } = held.op;
      if (start === -1 && (type === 'purge' || (!held.scrubbed && WHOLE.has(type)))) start = entries.length;
      entries.push(held);
    }
    if (start === -1) {
      const message = `Record ${sid} cannot be rebuilt: the log holds no whole-record op for it`;
      throw new SyncomError(message, { code: 'ALX_ERR_UNRECOVERABLE', sid });
    }
    let entry = null;
    for (let i = start; i < entries.length; i++) {
      const { op } = entries[i];
      this.#clock.observe(op.ts);
      entry = keepScope(this.#core, applyOp(entry, op, this.#limits).entry, entry, op);
    }
    this.#entries.forget(sid);
    // Through the landing chain, like every file write: never beside a deferred flush of the same record.
    const from = entries[start].seq;
    const to = entries[entries.length - 1].seq;
    await this.#landing(() => this.#persistBatch(new Map([[sid, entry]]), from, to));
    this.#flushCatalog();
    const ops = entries.length - start;
    const isLiveRecord = isAlive(entry);
    this.#logger.info({ event: 'record.repaired', sid, ops, alive: isLiveRecord });
    this.#emitUpdate(sid, isLiveRecord ? entry.data : null, isLiveRecord ? { ...entry.data } : {}, null, entry);
    // The handles open on the record read it as it is now (src/text/handle.js).
    if (this.#following !== null) this.#followed({ ops: [], repaired: sid, entry });
    return { ops, alive: isLiveRecord };
  }

  /**
   * Compare-and-swap: writes `changes` only if the fields of `prev` still
   * hold their values — compared inside the mutation queue, against the
   * record as it reads (the lens applied, the read hooks not run), so two
   * concurrent swaps on one expectation cannot both pass.
   */
  async swap(sid, changes, prev, { actor, retries, retryFor } = {}) {
    if (!isPlainObject(changes) || !isPlainObject(prev)) throw new ArgumentError('swap() takes two plain objects');
    const op = await this[COMMIT]('set', sid, { data: changes }, { actor, expect: prev, retries, retryFor });
    return op !== MISMATCH;
  }

  /**
   * Runs `fn(tx)` as one transaction: every write made through `tx` — the
   * write API less `purge()`, plus `get()`/`has()` reading the records as
   * the transaction left them — is one op, prepared in one turn of the
   * mutation queue and appended with the others as one group once `fn`
   * returns: all durable or none, one chain block, each record's file
   * written once, the `commit` events after. `message` rides on every op
   * (signed, logged, listed by `history()`), `source` on their `commit`
   * events. A throw from `fn` or a refused write leaves nothing appended.
   * Resolves to what `fn` returned once the transaction has landed.
   */
  async transact(fn, options = {}) {
    if (typeof fn !== 'function') throw new ArgumentError('transact() takes a function');
    // While `fn` runs the queue is this transaction's: a write made through the database meanwhile is
    // refused (ALX_ERR_IN_TRANSACTION) where it would otherwise wait for itself.
    const guarded = (tx) => this.#task.run(() => fn(this.#transaction(tx)));
    const otel = this.#otel;
    const tracedRun = (run) =>
      otel.enabled ? () => traced(otel, 'syncom.transact', {}, run, ({ ops }) => ({ 'syncom.ops.count': ops })) : run;
    const { result, done } = this.#isMany
      ? await this.#again(null, options, (turn) => tracedRun(() => transact(this.#core, guarded, options, turn))())
      : await this.#run(tracedRun(() => transact(this.#core, guarded, options)));
    if (done !== null) await done;
    return result;
  }

  /**
   * Watches record `sid`: `listener(changes, event)` after every turn that
   * changed it — a local write, a transaction, a peer's page, a joined
   * snapshot — with the record's changes of that turn and the `transaction`
   * event they came in. With a `path`, the changes of that field, of what
   * hangs under it and of a prefix of it (a reset above it), and the whole
   * record's (a delete, a purge). Returns the function that stops watching.
   */
  observe(sid, path, listener) {
    if (typeof path === 'function' && listener === undefined) {
      listener = path;
      path = null;
    }
    if (!isRecordSid(sid)) throw invalidSid(sid);
    if (path !== null && path !== undefined) fieldName('observe', path);
    if (typeof listener !== 'function') throw new ArgumentError('observe() takes a listener');
    return this.#observers.add(sid, path ?? null, listener);
  }

  // The write API over a transaction's core (src/commit.js transact): the
  // facade's own methods bound to it, the field and plugin methods handed it
  // as their core. Reads see the transaction's own writes, through the lens,
  // without the read hooks (a hook that writes would wait for the queue).
  #transaction(tx) {
    const api = {};
    const methods = this.#txMethods;
    for (let i = 0; i < methods.length; i++) {
      const method = methods[i][1];
      // A method that refuses its arguments throws: a rejection, as from the storage.
      api[methods[i][0]] = (...args) => {
        return attempt(() => method(tx, ...args));
      };
    }
    const current = async (sid) => {
      if (!isRecordSid(sid)) throw invalidSid(sid);
      return tx.current(sid);
    };
    api[WARM] = (sids) => tx.warm(sids);
    // The sids minted ahead for the inserts that name none (`tx[MINT]`), taken in order.
    const minted = [];
    let next = 0;
    api[MINT] = async (count) => {
      const sids = [];
      for (let i = 0; i < count; i++) sids.push(await this.#mint());
      await tx.warm(sids);
      for (let i = 0; i < sids.length; i++) minted.push(sids[i]);
    };
    api[CHANGED] = (sid) => tx.changed(sid);
    api.get = async (sid) => patchMethods.reading(tx, sid, await current(sid));
    api.has = async (sid) => {
      const entry = await current(sid);
      return entry !== null && (entry.encrypted || isAlive(entry));
    };
    api.insert = async (data, options = {}) => {
      if (!isPlainObject(data)) throw new ArgumentError('insert() takes a plain object');
      const named = this.#named(data);
      if (named === null) {
        const sid = next < minted.length ? minted[next++] : await this.#mint();
        await tx.commit('write', sid, { data }, { actor: options.actor });
        return sid;
      }
      try {
        await tx.commit('write', named.sid, { data: named.data }, { actor: options.actor, expect: ABSENT });
      } catch (error) {
        if (error?.code === 'ALX_ERR_EXISTS' && this.#otel.enabled) this.#otel.recordInsertNamed('exists');
        throw error;
      }
      if (this.#otel.enabled) this.#otel.recordInsertNamed('ok');
      return named.sid;
    };
    api.set = async (sid, data, options = {}) => {
      if (!isPlainObject(data)) throw new ArgumentError('set() takes a plain object');
      await tx.commit('write', sid, { data }, { actor: options.actor });
    };
    api.update = (sid, delta, options = {}) => this.#updateIn(api, tx, sid, delta, options);
    api.swap = async (sid, changes, prev, options = {}) => {
      if (!isPlainObject(changes) || !isPlainObject(prev)) throw new ArgumentError('swap() takes two plain objects');
      const op = await tx.commit('set', sid, { data: changes }, { actor: options.actor, expect: prev });
      return op !== MISMATCH;
    };
    api.delete = async (sid, options = {}) => {
      await tx.commit('delete', sid, tombstone(options.data), { actor: options.actor });
      this.#records.delete(sid);
    };
    api.modify = (sid, fn, options = {}) => {
      if (typeof fn !== 'function') throw new ArgumentError('modify() takes a function');
      return modifyIn(api, sid, fn, { actor: options.actor });
    };
    api.purge = () => {
      throw new ArgumentError('purge() is not transactional: it scrubs the log; call it on the storage');
    };
    return Object.freeze(api);
  }

  // A transaction's `update(sid, delta, options)`: fields set, or operators decided over the record as it reads,
  // under a condition (`ifMatch`) where one is given — over the write API `api` of the transaction `tx`.
  async #updateIn(api, tx, sid, delta, options) {
    if (!isPlainObject(delta)) throw new ArgumentError('update() takes a plain object');
    const hasOperators = isOperators(delta);
    const ifMatch = options.ifMatch ?? null;
    // The condition compiled first: a malformed query is a TypeError before anything is read.
    const test = ifMatch === null ? null : this.#predicate(ifMatch);
    // Fields without a condition: the record's presence alone is read, never its view composed.
    if (test === null && !hasOperators) {
      // `[CREATE]` (createState's first write): a record absent here is made by this set, which keeps the fields
      // another node made it with; a deleted one takes a whole-record write, the one op that revives (delete wins).
      if (options[CREATE] === true) {
        if (!isRecordSid(sid)) throw invalidSid(sid);
        const entry = await tx.current(sid);
        const isDead = entry !== null && !entry.encrypted && !isAlive(entry);
        await tx.commit(isDead ? 'write' : 'set', sid, { data: delta }, { actor: options.actor });
        return undefined;
      }
      if (!(await api.has(sid))) throw new SyncomError(`Record ${sid} not found`, { code: 'ALX_ERR_NOT_FOUND', sid });
      await tx.commit('set', sid, { data: delta }, { actor: options.actor });
      return undefined;
    }
    // `[VIEW]`: the reading its caller holds of the record, read in this transaction a moment ago (/mql's).
    const view = options[VIEW] ?? (await api.get(sid));
    if (view === null) throw new SyncomError(`Record ${sid} not found`, { code: 'ALX_ERR_NOT_FOUND', sid });
    // The record's sid laid last: a data field named `sid` is not the record's.
    if (test !== null && !test({ ...view, sid })) return false;
    // The operators decided over the view read once here.
    if (hasOperators) await operate(api, tx, sid, delta, options, view);
    else await tx.commit('set', sid, { data: delta }, { actor: options.actor });
    return test === null ? undefined : true;
  }

  /** The live Document of `sid`: one object per sid while the application holds it. */
  async document(sid) {
    let document = this.#live(sid);
    if (document === undefined) {
      document = await new Document(sid, this);
      this.#records.set(sid, new WeakRef(document));
      this.#reaper.register(document, sid);
    }
    return document;
  }

  getCachedData(sid) {
    const entry = this.#entries.cached(sid);
    if (!entry) return null;
    if (entry.encrypted) return entry.data;
    return isAlive(entry) ? entry.data : null;
  }

  // Replication — src/apply.js and src/bootstrap.js, inside the queue.

  /**
   * Applies ops received from a peer. Each origin's ops must arrive in seq
   * order: an op already covered by this node's vector is a duplicate and is
   * skipped, one that skips ahead is a gap and is skipped too (the peer will
   * be asked again from the last position). Accepted ops are logged, whether
   * or not they changed anything, so the vector advances and they are not
   * offered again; `via` names the link they arrived on, so the relay does
   * not echo them straight back.
   */
  applyRemote(ops, options = {}) {
    return this.#run(() => applyBatch(this.#core, ops, options));
  }

  /**
   * One page of this node's state for a peer that cannot be resumed from
   * the log: live records AND tombstones, with their metadata, in sid order.
   * `cursor` is the last sid of the previous page; `null` back means done.
   */
  // The seam's `revert` (src/sync/manager.js): the patches from the record as it reads here — flat, every path a
  // field, as `compact` reads it — to the same with the fields named read as `target` has them (gone where it
  // lacks them), realized as ops of this node's own under `actor`. `kinds` says what the target's fields are
  // where they are no registers (the host's word, read by own keys): a reading alone does not tell a counter's
  // sum from a number, and a field left a counter here over the host's register — or a register here over its
  // set — takes none of what the host's kind makes next.
  async #revert(sid, target, fields, { actor = 'revert', kinds = {} } = {}) {
    if (target === null || target === undefined) return this.forget(sid);
    const entry = await this.#entries.load(sid);
    const plugins = this.#plugins;
    const isLiveRecord = entry !== null && !entry.encrypted && isAlive(entry);
    const fromKinds = isLiveRecord ? kindsOf(entry, plugins) : {};
    const from = isLiveRecord ? decompose(await this.#view(sid, entry), entry, plugins) : null;
    // In another scope there than here — somebody moved it meanwhile — the record is brought over whole: an op of the
    // scope it left would be refused as the one it reverts was, and the two never meet.
    const isMoved = isLiveRecord && this.#scope(sid, entry.data) !== this.#scope(sid, target);
    // A field under a member that is not shown is unreachable (as `compact` reads it): not this revert's.
    if (from !== null) {
      for (const field of Object.keys(fromKinds)) {
        if (!Object.hasOwn(from, field)) delete fromKinds[field];
      }
    }
    const kindThere = (field) => (Object.hasOwn(kinds, field) ? kinds[field] : 'register');
    const to = {};
    const toKinds = {};
    // What the reading is diffed FROM: this node's, but for what a revert makes again above a floor it lays.
    let before = from;
    let beforeKinds = fromKinds;
    if (fields === null || from === null || isMoved) {
      for (const field of Object.keys(target)) {
        to[field] = target[field];
        toKinds[field] = kindThere(field);
      }
    } else {
      before = {};
      beforeKinds = {};
      // A touched field stands for itself AND every path under it. A write of `profile` whole pruned `profile/city`
      // here, and the host may hold `profile/city` and `profile/zip` apart: taken alone, the field read as gone on
      // the host and its unset — the floor of every path under it — went there too and took the host's paths away.
      // So the field itself is the host's, and under it lies what the host holds and what this node holds — the
      // latter written after the refused op, which pruned whatever was under the field before it, and kept.
      const touched = new Set(fields);
      // The field first, from the host: in the reading before every path under it, so its op — diffViews makes
      // patches in the reading's order, its removals first — is stamped below theirs. A field that gets an op here
      // — an unset, a register written, another kind made — lays a floor under which every path is gone on both
      // nodes: those are made again above it (left out of the reading this one is diffed from), or what the host
      // accepted under the field since would go with the floor. Where it gets none, the paths under it are diffed
      // as they are: made again on top, a counter would count twice.
      const floors = new Set();
      for (const field of touched) {
        if (Object.hasOwn(target, field)) {
          to[field] = target[field];
          toKinds[field] = kindThere(field);
        }
        const isSame =
          fromKinds[field] === toKinds[field] && (toKinds[field] !== 'register' || deepEqual(from[field], to[field]));
        if (!isSame) floors.add(field);
      }
      for (const field of Object.keys(from)) {
        if (!isUnder(field, floors)) {
          before[field] = from[field];
          beforeKinds[field] = fromKinds[field];
        }
        if (touched.has(field)) continue;
        to[field] = from[field];
        toKinds[field] = fromKinds[field];
      }
      for (const field of Object.keys(target)) {
        if (!Object.hasOwn(to, field) && isUnder(field, touched)) {
          to[field] = target[field];
          toKinds[field] = kindThere(field);
        }
      }
    }
    const context = { from: { entry }, to: { entry } };
    const patches = diffViews(before, beforeKinds, to, toKinds, { plugins, context });
    if (patches.length === 0) return 0;
    return patchMethods.applyPatches(this.#core, sid, patches, { actor });
  }

  snapshot(options = {}) {
    return snapshotPage(this.#core, options, heldSids(this.#core));
  }

  /**
   * Joins snapshot records into this node's state. Each becomes a `merge` op
   * of this node's own, so the joined state also reaches the peers that
   * resume from THIS node's log — bootstrap is transitive. A page is joined
   * under one turn of the mutation queue: one log append, one chain block,
   * one catalog flush, rather than a full commit per record.
   */
  mergeSnapshot(records, { via = null, from = null } = {}) {
    return this.#run(() => mergeBatch(this.#core, records, via, from));
  }

  /**
   * Records that everything up to `vector` is reflected in this node's state
   * (a snapshot of it was just joined), as an `advance` op in this node's
   * own log — so a peer replaying the merges also learns which ops they cover.
   * The keys of this node's own streams are left out, and any seq that is
   * not a positive safe integer.
   */
  adoptVector(vector, options = {}) {
    const { via, from, proofs } = options;
    return this.#run(() => adopt(this.#core, vector, { via, from, proofs }));
  }

  async #proofsOf(vector) {
    const proofs = [];
    const unknown = [];
    const keys = Object.keys(vector);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      let proof = this.#log.proofOf(key, vector[key]);
      // An op of this node's own on its way to the disk may not be signed yet, and a vector may count it: waited for
      // then alone, or a snapshot would stand behind every write in flight.
      if (
        proof === null &&
        this.#core.sign !== null &&
        this.#log.entryOf(key, vector[key])?.op.origin === this.#nodeId
      ) {
        await this.#drained();
        proof = this.#log.proofOf(key, vector[key]);
      }
      if (proof === null) unknown.push(key);
      else proofs.push(proof);
    }
    if (unknown.length > 0) {
      for (const proof of (await this.#proofs.read(unknown)).values()) proofs.push(proof);
    }
    return proofs;
  }

  // The streams of this node's own a host holds more of (ALX_ERR_REWOUND), moved
  // past it — for the sync manager alone, once the host proved it or the
  // application said to take its word (`sync.rewind`), with the ops the
  // proof carried (`proofs`): what each stream chains on from. The advance
  // op it logs, or null; its `vector` is what moved.
  [REWIND](vector, options = {}) {
    const { via, from, proofs = null } = options;
    return this.#run(() => adopt(this.#core, vector, { via, from, own: true, returned: proofs }));
  }

  /**
   * Lands what waits: the writes in flight (their disk, their files), then
   * the record files deferred under `createDatabase({ defer })` — one block, every
   * file — so what was written is on disk when this resolves. `close()` and
   * `tag()` do the same first.
   */
  async flush() {
    if (this.#isClosed) return;
    await this.#flushEdits();
    await this.#drained();
    await this.#run(() => this.#flushDeferred());
  }

  /**
   * Stops replication and seals the log: the open text handles' edits are
   * logged first, then further writes are refused. Called again — while it
   * runs or after — it is the same close.
   */
  close() {
    if (this.#closing === null) this.#closing = this.#close(false);
    return this.#closing;
  }

  // The close; with `sweep`, the drop: every store removed under the lock before it is let go of.
  async #close(sweep) {
    if (this.#isClosed) return;
    // What an editor's handle holds goes to the log while writes are taken.
    try {
      await this.#flushEdits();
    } catch (error) {
      this.#logger.warn({ event: 'edits.unlogged', handles: error.handles, edits: error.edits, err: error });
    }
    // Refused from here on: a write that landed while the links were
    // closing would be announced to nobody, after the final catalog save.
    // What was queued before this call still runs, ahead of the seal.
    this.#isClosed = true;
    // Every step on its own: one that fails never keeps the lock held, the engine open or `close` unsaid. A close
    // that stopped at its first failure left the directory locked for the life of the process — a reopen LOCKED
    // for good, its own pid alive — and close() is the same close when called again: nothing tried it twice. What
    // failed is thrown after, one as it is, several as ALX_ERR_CLOSE_FAILED.
    const failures = [];
    const step = async (name, run) => {
      // A step past CLOSE_SLOW is said while it runs, once — which step: a close that hangs is otherwise a close
      // nobody can tell the cause of.
      const slow = setTimeout(() => {
        this.#logger.warn({ event: 'close.step.slow', path: this.#path, step: name, ms: CLOSE_SLOW });
      }, CLOSE_SLOW);
      slow.unref?.();
      try {
        await run();
      } catch (error) {
        failures.push(error);
      } finally {
        clearTimeout(slow);
      }
    };
    // The blocks first, while the engine is open and nothing is sealed: each on its own, as every step here.
    const closers = [...this.#closers];
    this.#closers.clear();
    for (let i = 0; i < closers.length; i++) await step('a block of the database', () => closers[i]());
    if (this.#sync !== null) await step('replication', () => this.#sync.close());
    if (this.#locks !== null) await step('the named locks', () => this.#locks.close());
    if (this.#maintenance !== null) await step('the maintenance', () => this.#maintenance.close());
    if (this.#relaying !== null) await step('the relay of the slots no instance holds', () => this.#relaying);
    if (this.#layingRows !== null) await step('the rows derived at the open', () => this.#layingRows);
    const seal = async () => {
      // What is in flight lands first.
      await this.#drained();
      await this.#flushDeferred();
      await this.#catalogSave;
      if (!this.#isReadOnly && !this.#isMany) await this.#catalog.save(this.#log.appliedEventId);
      await this.#log.close();
    };
    const done = this.#queue.then(seal, seal);
    this.#queue = done.catch(() => {});
    await step('the landings, the catalog and the log', () => done);
    this.#unhear?.();
    // What was heard and not read yet is nobody's to read now, and no stream is asked for again.
    if (this.#hearTimer !== null) clearTimeout(this.#hearTimer);
    this.#hearTimer = null;
    if (this.#lost.readTimer !== null) clearTimeout(this.#lost.readTimer);
    this.#lost.readTimer = null;
    if (this.#lost.timer !== null) clearTimeout(this.#lost.timer);
    this.#lost.timer = null;
    if (this.#relanding.timer !== null) clearTimeout(this.#relanding.timer);
    this.#relanding.timer = null;
    await step('what was heard', () => this.#heard);
    this.#unleash?.();
    // What runs in the background ends BEFORE the lock goes: a sweep that outlived it unlinked the temporary files of
    // the next holder's atomic writes (review №12, M-4) — stopped where it is, not waited for whole (a directory of a
    // chain's blocks is listed as it goes, P-1); a count of the reservations and a sweep of the lock names' counts
    // read the medium this instance no longer holds after.
    this.#tidyStop?.abort();
    await this.#tidying;
    await this.#counting;
    if (this.#namesSweep.timer !== null) clearTimeout(this.#namesSweep.timer);
    this.#namesSweep.timer = null;
    await this.#namesSweep.running;
    if (sweep) {
      // Swept while the lock is held: nothing opens the directory meanwhile. The lock went with the rest: its
      // release finds nothing to let go of. Its beats stop first — one landing after the sweep would make the
      // directory again.
      await step('the lock’s beats', async () => this.#lock?.halt?.());
      await step('the drop', () => this.#engine.remove(this.#path));
      await this.#lock?.release().catch(NOOP);
    } else await step('the lock', () => this.#lock?.release());
    await step('the engine', () => this.#db.close());
    // Several writers: the handle the slot's lock was held through.
    if (this.#slotHandle !== null) await step('the slot’s handle', () => this.#slotHandle.close());
    this.#unregister();
    notify(this, this.#logger, 'close');
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) {
      const message = `Closing the database ${this.#where()} failed ${failures.length} times`;
      throw new SyncomError(message, { code: 'ALX_ERR_CLOSE_FAILED', errors: failures, cause: failures[0] });
    }
  }
}

Database.Collection = Collection;
Database.Document = Document;

module.exports = { dropDatabase, createDatabase, Database };
