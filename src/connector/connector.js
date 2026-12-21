'use strict';

// Connectors (@alexify/syncom/connector): one collection kept in step with a
// backend of its own — a CouchDB, a GraphQL endpoint, a Firestore, a
// Postgres behind Supabase, a MongoDB, a file in a drive — through two
// handlers the application (or an adapter beside this module) writes:
//
//   pull.handler(checkpoint, batchSize) → { documents: [{ sid, data, deleted }], checkpoint }
//     the backend's documents changed since `checkpoint`, a page at a time, and
//     the position after them — with `reread`, how many of them, the first
//     ones, a handler that looks back read again from at or behind the
//     checkpoint: one whose state is known is passed over, not counted;
//     `pull.stream(emit, { checkpoint })` → stop, when
//     the backend tells of changes: `emit({ documents })` (landed; the
//     checkpoint moves with the pulls alone), `emit('RESYNC')` to pull again
//     from the checkpoint, `emit('END')` when the stream is over (followed
//     again after a backoff).
//   push.handler(rows) → conflicts
//     rows `[{ sid, data, deleted, assumed }]` — the record as this node reads it
//     (`deleted` for a tombstone) and `assumed`, the backend's state as this
//     node last knew it (what a compare-and-set backend checks against) —
//     answered with the rows it refused, each as the backend holds it
//     (`{ sid, data, deleted }`): a conflict the backend wins, unless `resolve`
//     says what the record should be; or `{ sid, error }` for a row refused by
//     name, parked until a turn of the record or `reSync()`.
//
// What comes in lands as ordinary writes of this node — a transaction of
// `set`/`delete` per page, stamped here, `source: 'connector:<name>'` — so a
// pulled record reaches every peer like a local one; a document equal to
// what the record reads as is left alone (no op), which is how this node's
// own writes, come back from the backend, make no echo; a document that
// cannot land (another collection's record, a sealed one, no JSON after
// `modifier.pull`, a validator's no) is refused by name (`refused`) and the
// rest of the page lands. What goes out follows
// the `transaction` events of the collection — every turn but a pull of this
// connector's — pages of `batchSize` rows, in order, one push in flight. The
// checkpoint text (`{ pull, pushed, known, refused, parked, pulledAt, pushedAt }`:
// the backend's position, this node's log position pushed through — a frontier
// before the oldest pending turn — the digest of the backend's state per record,
// the sids whose state the database refused to land, never learned, the sids of
// the rows parked, each with why, and when the backend last answered a pull and a
// push — `stats()`'s `lastPull`/`lastPush`) lives in the `connector` kv namespace
// under the name: a restart pulls from `pull` and pushes what the log holds
// since `pushed` — a record known by digest alone as a probe — or every
// record of the collection once where the log cannot resume; a parked row
// stays parked across it.
// A handler that fails is told (`error`, ALX_ERR_REPLICATION_FAILED with the direction
// and `retryIn`) and tried again after a backoff; nothing is skipped. Requires
// symbols.js, engine.js, shape.js, errors.js, hooks.js, emitter.js, same.js only.

const { SOURCE, DB, LISTEN } = require('../symbols.js');
const { kvNamespace } = require('../engine.js');
const { isPlainObject, isRecordSid } = require('../shape.js');
const { SyncomError, ArgumentError, DataError } = require('../errors.js');
const { notify } = require('../hooks.js');
const { Emitter } = require('../emitter.js');
const { canonical, isSame } = require('./same.js');

// The longest delay a timer takes (2^31 − 1 ms, about 24.8 days).
const MAX_DELAY = 2 ** 31 - 1;

const NAMESPACE = 'connector';
const DEFAULT_BATCH = 100;
const DEFAULT_RETRY = 5000;
// The most a retry waits: the backoff doubles from `retryTime` up to it, with jitter (±25 %).
const DEFAULT_MAX_RETRY = 60_000;
// With a stream, a pull from the checkpoint this often anyway — a stream that went quiet without saying END (0: none).
const DEFAULT_SAFETY = 60_000;
// How many of the handlers' errors are kept (the newest).
const MAX_ERRORS = 20;
// The checkpoint text is written at most this often while pages keep landing (one write in flight, the next after
// the gap); the end of a pull run, a push, a stream page and cancel() write at once.
const SAVE_GAP = 200;
// How much of the SHA-256 (base64url) names the backend's state of a record in the checkpoint text: 132 bits.
const DIGEST_LENGTH = 22;
// How many records' backend state is kept as text in memory (what a push hands over as `assumed`); past it the
// oldest not pending is forgotten — its digest stays, and a push of it asks the backend first (a probe).
const KNOWN_MAX = 10_000;
// A pull whose checkpoint does not move while it answers full pages is asked this many times, then left.
const MAX_STALLS = 3;
// How much of a parked row's reason the checkpoint keeps.
const REASON_MAX = 64;
const NOOP = () => {};

const isDatabase = (value) =>
  value !== null && typeof value === 'object' && typeof value.transact === 'function' && typeof value.on === 'function';

// A record's data as a backend sees it: without the collection's mark.
const plain = (data) => {
  if (data === null) return null;
  const out = {};
  for (const key of Object.keys(data)) {
    if (key !== '$type') out[key] = data[key];
  }
  return out;
};

// A pulled document, checked: `{ sid, data, deleted }`, or null for one that is no document.
const documentOf = (doc) => {
  if (!isPlainObject(doc) || !isRecordSid(doc.sid)) return null;
  const isDeleted = doc.deleted === true;
  if (!isDeleted && !isPlainObject(doc.data)) return null;
  return { sid: doc.sid, data: isDeleted ? null : doc.data, deleted: isDeleted };
};

// JSON alone crosses: null, booleans, finite numbers, strings, arrays and plain objects of them. A Date, a Decimal, a
// Timestamp or a reference of a backend's SDK left in what `modifier.pull` answers (or in the document, without one)
// is refused (`reason: 'value'`) — never flattened into a record and written back as a string.
const MAX_DEPTH = 64;
const isJson = (value, depth = 0) => {
  if (value === null || value === undefined) return true;
  const type = typeof value;
  if (type === 'string' || type === 'boolean') return true;
  if (type === 'number') return Number.isFinite(value);
  if (type !== 'object' || depth >= MAX_DEPTH) return false;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (!isJson(value[i], depth + 1)) return false;
    }
    return true;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  for (const key of Object.keys(value)) {
    if (!isJson(value[key], depth + 1)) return false;
  }
  return true;
};

// The canonical text of a backend's document — its state as this node knows it, in the backend's shape, before
// `modifier.pull`: null for a deletion. A value JSON has no text for (a BigInt) throws: the document is refused.
const textOf = (doc) => (doc.deleted ? null : canonical(doc.data));

const failed = (direction, message, cause, name, retryIn = null) =>
  new SyncomError(message, { code: 'ALX_ERR_REPLICATION_FAILED', direction, connector: name, cause, retryIn });

// The canonical text parsed back — the backend's state as a push hands it over as `assumed`.
const parsed = (text) => (text === null ? null : JSON.parse(text));

// Why a row is parked, as it is kept and listed: the reason's text (`backend` for one that has none), bounded.
const reasonOf = (reason) => {
  let text = 'backend';
  if (typeof reason === 'string') text = reason;
  else if (typeof reason === 'number') text = `${reason}`;
  return text.length > REASON_MAX ? text.slice(0, REASON_MAX) : text;
};

const checkHandlers = (name, side, value, methods) => {
  if (value === undefined) return null;
  if (!isPlainObject(value)) throw new ArgumentError(`replicate(): ${side} must be an object`);
  for (let i = 0; i < methods.length; i++) {
    const spec = methods[i];
    const method = spec[0];
    const required = spec[1];
    const fn = value[method];
    if (fn === undefined && !required) continue;
    if (typeof fn !== 'function') throw new ArgumentError(`replicate(): ${side}.${method} must be a function`);
  }
  return value;
};

const replicate = (db, options = {}) => {
  if (!isDatabase(db)) throw new ArgumentError('replicate() takes a database');
  // Several writers: every instance would pull and push the one checkpoint — a connector is one instance's.
  if (db.stats?.().writers?.mode === 'many') {
    throw new DataError("replicate() is one writer's: writers: 'many' refuses it", {
      code: 'ALX_ERR_MANY_WRITERS',
      details: { feature: 'connector' },
    });
  }
  if (!isPlainObject(options)) throw new ArgumentError('replicate() takes options');
  const { autoStart = true, ...rest } = options;
  if (typeof autoStart !== 'boolean') throw new ArgumentError('replicate(): autoStart must be a boolean');
  const replication = new Replication(db, rest);
  if (autoStart) replication.start().catch(NOOP);
  return replication;
};

class Replication extends Emitter {
  #db;
  #name;
  #collection;
  #pull;
  #push;
  #live;
  #retryTime;
  #maxRetryTime;
  #safetyTime;
  #batchSize;
  #modifier;
  #resolve;
  #store;
  #seam;
  #logger;
  #source;
  #actor;
  #checkpoint = { pull: null, pushed: null };
  #isLoaded = false;
  #isActive = false;
  #isCanceled = false;
  #canceling = null;
  #initial = null;
  // The initial replication: the first pull run through and the first push drained — each on success alone.
  #hasInitialPull = false;
  #hasInitialPush = false;
  #listener = null;
  #closing = null;
  // The live half: the stream's stop, whether it is followed now, the pull timer without a stream, the safety pull
  // timer with one.
  #stream = null;
  #isFollowing = false;
  #timer = null;
  #safety = null;
  // A retry timer per direction: a push that fails must not cancel the pull's try, nor the other way round; the
  // failures in a row per direction, what the backoff doubles by, reset by a success.
  #retry = { pull: null, push: null };
  #attempts = { pull: 0, push: 0 };
  // The sids whose state is to go to the backend, in the order they came, each with the log position BEFORE the
  // turn that made it pending (where a restart resumes the push from; null: the start); the sids of the push in
  // flight, and among them the ones a newer turn touched meanwhile (pending again after it, from that turn's
  // position); the sids the backend refused by name (or whose resolution the database refused), each with why, set
  // aside until a turn of theirs or `reSync()` — saved with the checkpoint: its turn is behind `pushed`, so nothing
  // the log holds remembers one. `reSync()` makes a parked sid pending again WITHOUT taking it out (the retry's
  // position names no turn of its record): it leaves when the backend takes the row or the row has nothing to say,
  // when the backend's state lands over the record, or when a turn of the record makes it pending by the log.
  #pending = new Map();
  #inflight = new Set();
  #redo = new Map();
  #parked = new Map();
  // The sids of the push in flight whose rows the backend answered as conflicts: they stay pending for the next round.
  #conflicted = new Set();
  // Per sid, the backend's state a conflict answered while the row assumed exactly it (the same data under a new
  // revision heals in a round); answered so twice in a row, the backend contradicts itself and the row is parked.
  #contradicted = new Map();
  // The newest turn heard: the position the next pending sid is pending since.
  #last = null;
  // The push in flight; the pull run in flight, and whether a RESYNC came while it ran (it runs once more).
  #pushing = null;
  #pulling = null;
  #isStale = false;
  // One queue for everything the pull side lands — the pages of a run, the pages of the stream — in order; how many
  // wait or run on it.
  #queue = Promise.resolve();
  #queued = 0;
  // One turn at a time: a page (read from the backend AND judged) and a push (the rows read, the handler asked, the
  // answer judged, the conflicts landed) take turns, so neither judges a record against a state the other is changing
  // under it — and no push is answered between a page's read and its judgement.
  #turn = Promise.resolve();
  // A page of the stream is read by the backend, not in a turn of this connector: while one waits to be judged
  // (`#streaming`), the sids a turn learned of afresh — a push's rows, a pull page's documents — each with the count of
  // such turns (`#turns`). A document of the stream handed over before that count may be the older: not judged.
  #streaming = 0;
  #turns = 0;
  #touched = new Map();
  // The backend's state of each record as this node last knew it, as the canonical text of the backend's shape
  // (null: it holds nothing) — what a push says it assumed, what a pull is judged against; at most KNOWN_MAX, the
  // oldest not pending forgotten first. Durably, the digest of that text per sid (`#digests`, saved with the
  // checkpoint): a restart judges a pulled document by it, and a push of a record whose text is not in memory asks
  // the backend what it holds (`assumed: undefined`, a probe — `#probing` the sids a rebuild asks about).
  #known = new Map();
  #digests = new Map();
  #probing = new Set();
  // The sids whose backend state the database refused to land (a validator's no, a field, no JSON): never learned —
  // nobody wins. A local edit of one goes with the state known assumed (a conflict `resolve` decides), `reSync()`
  // asks the backend for it again (`#reask`), and it is saved with the checkpoint (`refused`).
  #unlanded = new Set();
  // What a pull refused of a handler that looks back (`reread`), until the sid's state is learned — per sid the digest
  // of the document refused, or the reason where it has no text: one read again and refused the same is not said at
  // every pull.
  #told = new Map();
  // The checkpoint text's save in flight, whether it is behind what is held, whether the next write is wanted at
  // once, and what wakes a gap early.
  #saving = null;
  #isDirty = false;
  #isHurried = false;
  #wake = null;
  #errors = [];
  #waiters = new Set();
  #stats = { pulled: 0, applied: 0, pushed: 0, probed: 0, conflicts: 0, refused: 0, pulls: 0, pushes: 0 };
  // When the backend last answered a pull — a page, or a page of its stream — and a push, in ms; null before the
  // first. Kept with the checkpoint: a restart says how long the backend has gone unread, before it reads it.
  #lastAt = { pull: null, push: null };

  constructor(db, options) {
    super();
    const {
      name,
      collection,
      pull,
      push,
      live = true,
      retryTime = DEFAULT_RETRY,
      maxRetryTime = DEFAULT_MAX_RETRY,
      safetyTime = DEFAULT_SAFETY,
      batchSize = DEFAULT_BATCH,
      modifier,
      resolve = null,
    } = options;
    if (typeof name !== 'string' || !/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,100}$/.test(name)) {
      throw new ArgumentError('replicate() takes a name: letters, digits, _ . -');
    }
    if (typeof collection !== 'string' || collection.length === 0) {
      throw new ArgumentError('replicate() takes a collection');
    }
    this.#pull = checkHandlers(name, 'pull', pull, [
      ['handler', true],
      ['stream', false],
    ]);
    this.#push = checkHandlers(name, 'push', push, [['handler', true]]);
    if (this.#pull === null && this.#push === null) {
      throw new ArgumentError('replicate() takes a pull, a push, or both');
    }
    if (typeof live !== 'boolean') throw new ArgumentError('replicate(): live must be a boolean');
    // A timer takes 2^31 − 1 ms at most: past it Node fires after 1 ms.
    if (!Number.isFinite(retryTime) || retryTime <= 0 || retryTime > MAX_DELAY) {
      throw new ArgumentError(`replicate(): retryTime must be a positive number, ${MAX_DELAY} at most`);
    }
    if (!Number.isFinite(maxRetryTime) || maxRetryTime < retryTime || maxRetryTime > MAX_DELAY) {
      throw new ArgumentError(`replicate(): maxRetryTime must be a number of at least retryTime, ${MAX_DELAY} at most`);
    }
    if (!Number.isFinite(safetyTime) || safetyTime < 0 || safetyTime > MAX_DELAY) {
      throw new ArgumentError(`replicate(): safetyTime must be a non-negative number, ${MAX_DELAY} at most`);
    }
    if (!Number.isInteger(batchSize) || batchSize <= 0) {
      throw new ArgumentError('replicate(): batchSize must be a positive integer');
    }
    if (modifier !== undefined) {
      if (!isPlainObject(modifier)) throw new ArgumentError('replicate(): modifier must be an object');
      for (const side of ['pull', 'push']) {
        if (modifier[side] !== undefined && typeof modifier[side] !== 'function') {
          throw new ArgumentError(`replicate(): modifier.${side} must be a function`);
        }
      }
    }
    if (resolve !== null && typeof resolve !== 'function') {
      throw new ArgumentError('replicate(): resolve must be a function');
    }
    this.#db = db;
    this.#name = name;
    this.#collection = collection;
    this.#live = live;
    this.#retryTime = retryTime;
    this.#maxRetryTime = maxRetryTime;
    this.#safetyTime = safetyTime;
    this.#batchSize = batchSize;
    this.#modifier = { pull: modifier?.pull ?? null, push: modifier?.push ?? null };
    this.#resolve = resolve;
    this.#store = kvNamespace(db[DB].kv, NAMESPACE);
    this.#seam = db[SOURCE];
    this.#logger = db.logger;
    this.#source = `connector:${name}`;
    this.#actor = this.#source;
  }

  get name() {
    return this.#name;
  }

  get collection() {
    return this.#collection;
  }

  /** Whether the connector follows the collection and the backend now. */
  get active() {
    return this.#isActive;
  }

  get canceled() {
    return this.#isCanceled;
  }

  /** The backend's position pulled through and this node's log position pushed through. */
  get checkpoint() {
    return { ...this.#checkpoint };
  }

  /** The handlers' failures, the newest twenty. */
  get errors() {
    return this.#errors.slice();
  }

  /** The rows set aside until a turn of theirs or `reSync()`, each with why: across a restart too. */
  get parked() {
    const rows = [];
    for (const entry of this.#parked) {
      const sid = entry[0];
      const reason = entry[1];
      if (!this.#pending.has(sid)) rows.push({ sid, reason });
    }
    return rows;
  }

  // What the connector counts through the seam's writer (the disabled one without the telemetry plugin), by direction.
  #count(direction, result, count = 1) {
    this.#seam.otel.recordConnector(direction, result, count);
  }

  /** The counts: documents pulled and applied, rows pushed and probed, conflicts met, refused, pulls and pushes made, pending, parked. */
  stats() {
    // A parked row `reSync()` is trying again counts as pending alone.
    let parked = 0;
    for (const sid of this.#parked.keys()) {
      if (!this.#pending.has(sid)) parked++;
    }
    return {
      ...this.#stats,
      lastPull: this.#lastAt.pull,
      lastPush: this.#lastAt.push,
      pending: this.#pending.size,
      parked,
      active: this.#isActive,
      canceled: this.#isCanceled,
    };
  }

  // Lifecycle

  /**
   * Begins: the checkpoint read, the collection followed, the backend pulled from the checkpoint and what this node
   * holds since `pushed` pushed — the initial replication, which `awaitInitialReplication()` waits for — then the
   * live half (the backend's stream or a pull every `retryTime`, the turns pushed as they come).
   */
  start() {
    // A promise either way: a canceled connector's start rejects, never throws.
    if (this.#isCanceled) {
      const error = new SyncomError(`Connector ${this.#name} was canceled`, {
        code: 'ALX_ERR_REPLICATION_FAILED',
        direction: null,
        name: this.#name,
      });
      return Promise.reject(error);
    }
    if (this.#isActive) return this.#initial;
    this.#isActive = true;
    notify(this, this.#logger, 'active', true);
    this.#initial = this.#begin();
    return this.#initial;
  }

  async #begin() {
    if (!this.#isLoaded) await this.#load();
    if (this.#isCanceled) return;
    // Listened to before the log is read: a turn landing between the two is in `log.since` or is heard. The
    // database's close cancels the connector: no timer, no stream, no handler called after it.
    this.#listener = (event) => this.#heard(event);
    this.#db[LISTEN]('transaction', this.#listener);
    // Canceled as the database closes, AHEAD of its engine (the seam's `closing`): what is in flight ends and the
    // checkpoint is written while there is an engine to write it to — it once heard `close`, told after the engine
    // closed, and saved into nothing. A database handed in without that seam is heard by its event, as before.
    const cancel = () =>
      this.cancel().catch((error) =>
        this.#logger.warn({ event: 'connector.cancel.failed', name: this.#name, err: error }),
      );
    if (typeof this.#seam.closing === 'function') this.#closing = this.#seam.closing(cancel);
    else {
      this.#db[LISTEN]('close', cancel);
      this.#closing = () => this.#db.off('close', cancel);
    }
    this.#last = this.#db.log.lastEventId;
    if (this.#pull === null) this.#hasInitialPull = true;
    if (this.#push === null) this.#hasInitialPush = true;
    // What waits to go is known BEFORE the backend is pulled: a backend that moved under an offline edit is then a
    // conflict of the pull, not a silent landing over the edit. The backend first: what it holds is what a push
    // then assumes, and what the pull landed is the backend's already. The initial replication is done when both
    // have succeeded once — a first pull or push that fails is tried again, and `awaitInitialReplication()` waits.
    if (this.#push !== null) this.#collectPending();
    if (this.#pull !== null) await this.#pullAll();
    if (this.#push !== null) await this.#flush();
  }

  /** Stops for good: the collection no longer followed, the backend's stream closed, what is in flight finished. */
  cancel() {
    // The same cancel when called again, while it runs or after: a second call once returned before the first was done.
    this.#canceling ??= this.#cancel();
    return this.#canceling;
  }

  async #cancel() {
    this.#isCanceled = true;
    this.#isActive = false;
    if (this.#listener !== null) this.#db.off('transaction', this.#listener);
    this.#listener = null;
    if (this.#closing !== null) this.#closing();
    this.#closing = null;
    this.#stopFollowing();
    for (const direction of ['pull', 'push']) {
      if (this.#retry[direction] !== null) clearTimeout(this.#retry[direction]);
      this.#retry[direction] = null;
    }
    await Promise.allSettled([this.#pushing, this.#queue]);
    await this.#flushSave();
    for (const waiter of this.#waiters) {
      waiter.signal?.removeEventListener?.('abort', waiter.onAbort);
      waiter.reject(failed(null, `Connector ${this.#name} was canceled`, null, this.#name));
    }
    this.#waiters.clear();
    notify(this, this.#logger, 'active', false);
  }

  /**
   * Asks the backend again about the documents the database refused, pulls again from the checkpoint, and pushes what
   * the collection holds since `pushed` — a backend that lost a change.
   */
  async reSync() {
    if (!this.#isActive) {
      throw new SyncomError(`Connector ${this.#name} is not active`, {
        code: 'ALX_ERR_REPLICATION_FAILED',
        direction: null,
        name: this.#name,
      });
    }
    // Behind a pull in flight: a pull again, from the checkpoint as it then stands.
    if (this.#pulling !== null) await this.#pulling.catch(NOOP);
    // What a lookback reads again is judged anew, and said again where it is refused again.
    this.#told.clear();
    // The documents the database refused, asked for again — before the pull, so one refused again is told once.
    if (this.#push !== null && this.#unlanded.size > 0) await this.#reask();
    if (this.#pull !== null) await this.#pullAll();
    if (this.#isCanceled) return;
    if (this.#push === null) return;
    // The parked rows (refused by name, or a resolution the database refused) are tried again, with what the log holds
    // since `pushed`.
    this.#retryParked();
    this.#collectPending();
    await this.#flush();
  }

  /** Resolves once the initial pull and push are done — what a reader waits for before it trusts the collection. */
  awaitInitialReplication({ signal = null } = {}) {
    return this.#await(() => this.#hasInitialPull && this.#hasInitialPush, signal);
  }

  /** Resolves once nothing waits to go to the backend and nothing is in flight either way. */
  awaitInSync({ signal = null } = {}) {
    return this.#await(
      () =>
        this.#hasInitialPull &&
        this.#hasInitialPush &&
        this.#pending.size === 0 &&
        this.#pushing === null &&
        this.#queued === 0,
      signal,
    );
  }

  #await(check, signal) {
    if (this.#isCanceled) return Promise.reject(failed(null, `Connector ${this.#name} was canceled`, null, this.#name));
    if (check()) return Promise.resolve();
    if (signal?.aborted) return Promise.reject(signal.reason);
    // The abort listener goes with the wait however it ends: a long-lived signal handed to many waits held them all.
    const { promise, resolve, reject } = Promise.withResolvers();
    const waiter = { check, resolve, reject, signal: signal ?? null, onAbort: null };
    if (signal) {
      waiter.onAbort = () => {
        if (this.#waiters.delete(waiter)) reject(signal.reason);
      };
      signal.addEventListener?.('abort', waiter.onAbort, { once: true });
    }
    this.#waiters.add(waiter);
    return promise;
  }

  #settle() {
    if (this.#waiters.size === 0) return;
    // A copy: a waiter met leaves the set as the loop goes.
    const waiters = [...this.#waiters];
    for (const waiter of waiters) {
      if (!waiter.check()) continue;
      this.#waiters.delete(waiter);
      waiter.signal?.removeEventListener?.('abort', waiter.onAbort);
      waiter.resolve();
    }
  }

  // The checkpoint text from the kv — `{ pull, pushed, known: { sid: digest | null }, refused: [sid], parked: { sid:
  // reason } }`: the backend's position pulled through, this node's log position pushed through, per record the
  // digest of the backend's state as last known (null: it holds nothing), the sids whose state the database refused
  // to land, and the rows parked with why — one whose sid is a sealed record or another collection's by now forgotten
  // here. A text that does not read is said and read as none (a pull from the start, a push of every record).
  async #load() {
    this.#isLoaded = true;
    let text = null;
    try {
      const read = await this.#store.get(this.#name);
      if (read !== null) text = JSON.parse(read);
    } catch (error) {
      this.#logger.warn({ event: 'connector.checkpoint.unreadable', name: this.#name, err: error });
    }
    if (!isPlainObject(text)) return;
    this.#checkpoint = {
      pull: text.pull === undefined ? null : text.pull,
      pushed: typeof text.pushed === 'string' ? text.pushed : null,
    };
    // A time that is none (another build's text, a hand's) is none: never a string in a place of ms.
    if (Number.isSafeInteger(text.pulledAt) && text.pulledAt > 0) this.#lastAt.pull = text.pulledAt;
    if (Number.isSafeInteger(text.pushedAt) && text.pushedAt > 0) this.#lastAt.push = text.pushedAt;
    const refused = Array.isArray(text.refused) ? text.refused : [];
    for (let i = 0; i < refused.length; i++) {
      if (isRecordSid(refused[i])) this.#unlanded.add(refused[i]);
    }
    const parked = isPlainObject(text.parked) ? text.parked : {};
    for (const sid of Object.keys(parked)) {
      if (!isRecordSid(sid) || typeof parked[sid] !== 'string' || !this.#parkable(sid)) continue;
      this.#parked.set(sid, reasonOf(parked[sid]));
    }
    if (!isPlainObject(text.known)) return;
    for (const sid of Object.keys(text.known)) {
      const digest = text.known[sid];
      if (!isRecordSid(sid)) continue;
      if (digest === null || (typeof digest === 'string' && digest.length === DIGEST_LENGTH)) {
        this.#digests.set(sid, digest);
      }
    }
  }

  // The checkpoint and the digests saved, coalesced: one write in flight, the next after SAVE_GAP while more lands —
  // `force` (the end of a pull run, a push, a stream page, cancel) writes at once instead. Answers when the text
  // written holds everything as it stood at this call.
  #save(force = false) {
    this.#isDirty = true;
    if (force) this.#hurry();
    if (this.#saving === null) this.#saving = this.#saveLoop();
    return this.#saving;
  }

  // What is dirty written at once, where something is; nothing otherwise.
  #flushSave() {
    this.#hurry();
    return this.#saving ?? Promise.resolve();
  }

  #hurry() {
    this.#isHurried = true;
    if (this.#wake !== null) this.#wake();
  }

  async #saveLoop() {
    try {
      while (this.#isDirty) {
        this.#isDirty = false;
        this.#isHurried = false;
        await this.#write();
        if (!this.#isDirty) break;
        if (!this.#isHurried) await this.#gap();
      }
    } finally {
      this.#saving = null;
    }
  }

  #gap() {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.#wake = null;
        resolve();
      }, SAVE_GAP);
      timer.unref?.();
      this.#wake = () => {
        clearTimeout(timer);
        this.#wake = null;
        resolve();
      };
    });
  }

  async #write() {
    const known = Object.create(null);
    for (const entry of this.#digests) {
      const sid = entry[0];
      const digest = entry[1];
      known[sid] = digest;
    }
    const parked = Object.create(null);
    for (const entry of this.#parked) {
      const sid = entry[0];
      const reason = entry[1];
      parked[sid] = reason;
    }
    const { pull, pushed } = this.#checkpoint;
    const kept = { pull, pushed, known, refused: [...this.#unlanded], parked };
    if (this.#lastAt.pull !== null) kept.pulledAt = this.#lastAt.pull;
    if (this.#lastAt.push !== null) kept.pushedAt = this.#lastAt.push;
    const text = JSON.stringify(kept);
    try {
      await this.#store.put(this.#name, text, { atomic: true });
    } catch (error) {
      this.#logger.warn({ event: 'connector.checkpoint.failed', name: this.#name, err: error });
    }
  }

  // A handler, or the landing of what it answered, failed: kept, told (`retryIn`: the wait before the retry, null
  // for none), tried again after a backoff — `retryTime` doubled per failure in a row up to `maxRetryTime`, with
  // ±25 % of jitter, reset by the direction's next success.
  #failed(direction, error, retry) {
    if (this.#errors.length >= MAX_ERRORS) this.#errors.shift();
    this.#errors.push(error);
    const retryIn = !this.#isCanceled && retry !== null && direction !== null ? this.#later(direction, retry) : null;
    if (direction !== null) this.#count(direction, 'failed');
    this.#logger.warn({ event: 'connector.failed', name: this.#name, direction, retryIn, err: error });
    const message = `Connector ${this.#name}: the ${direction} failed (${error?.message ?? error})`;
    notify(this, this.#logger, 'error', failed(direction, message, error, this.#name, retryIn));
  }

  // `retry` after the direction's backoff — one timer per direction, the newer call's — answering the wait in ms.
  #later(direction, retry) {
    const doubled = this.#retryTime * 2 ** this.#attempts[direction]++;
    const retryIn = Math.round(Math.min(doubled, this.#maxRetryTime) * (0.75 + Math.random() / 2));
    if (this.#retry[direction] !== null) clearTimeout(this.#retry[direction]);
    this.#retry[direction] = setTimeout(() => {
      this.#retry[direction] = null;
      if (!this.#isCanceled) retry();
    }, retryIn);
    this.#retry[direction].unref?.();
    return retryIn;
  }

  // Pull

  // `task` on the pull side's queue: after everything queued before it, before everything after.
  #enqueue(task) {
    this.#queued++;
    const run = this.#queue.then(task).finally(() => {
      this.#queued--;
      if (this.#queued === 0) this.#settle();
    });
    this.#queue = run.catch(NOOP);
    return run;
  }

  // A pull run: every page the backend has since the checkpoint, landed and the checkpoint moved, until a page comes
  // short — on the queue, so the stream's pages and the runs land one after another. A RESYNC (or a timer) while a
  // run is in flight makes it run once more after its pages: a change after the page read is never left waiting
  // for the next signal. Resolves when the run is over, failed or not (a failure is told and tried again).
  #pullAll() {
    if (this.#pulling !== null) {
      this.#isStale = true;
      return this.#pulling;
    }
    this.#pulling = this.#enqueue(() => this.#pullRun()).finally(() => {
      this.#pulling = null;
      // A RESYNC that came as the run was ending: a run of its own.
      if (this.#isStale && !this.#isCanceled) this.#pullAll().catch(NOOP);
    });
    return this.#pulling;
  }

  async #pullRun() {
    for (;;) {
      this.#isStale = false;
      const through = await this.#pullPages();
      // The run's end writes what its pages left dirty at once.
      await this.#flushSave();
      if (!through || this.#isCanceled) return;
      if (!this.#hasInitialPull) {
        // The first run through: the initial pull is done, and the live half begins.
        this.#hasInitialPull = true;
        this.#settle();
        this.#follow();
      }
      if (!this.#isStale) return;
    }
  }

  // The pages of one run. Answers whether it came to the end; a failure — the handler's, a page that is none, a
  // landing that fails whole (the engine, the database closing under it) — is the pull's: told, tried again from the
  // checkpoint as it stands.
  async #pullPages() {
    let stalls = 0;
    for (;;) {
      if (this.#isCanceled) return false;
      let page = null;
      try {
        page = await this.#exclusive(() => this.#pullPage());
      } catch (error) {
        this.#failed('pull', error, () => this.#pullAll());
        return false;
      }
      // Saved coalesced behind the pages (the run's end writes at once): a crash between lands the page again.
      this.#save().catch(NOOP);
      if (page.length < this.#batchSize) return true;
      // A full page at a position that does not move: asked a few times more, then left to the stream.
      if (page.moved) stalls = 0;
      else if (++stalls >= MAX_STALLS) return true;
    }
  }

  // One page, read and judged in ONE turn: the page landed and the checkpoint moved past it, or neither. No push is
  // answered between the read and the judgement, so a document is judged against what this connector knew of its
  // record when the backend was read — never a state a push learned since, which made the page's the older one: landed
  // over the newer record, or a conflict the stale state won over an edit still waiting. Answers the page's length
  // and whether the checkpoint moved.
  async #pullPage() {
    const page = await this.#pull.handler(this.#checkpoint.pull, this.#batchSize);
    this.#stats.pulls++;
    this.#lastAt.pull = Date.now();
    this.#attempts.pull = 0;
    // `reread`, where the handler looks back: how many of the documents, the first ones, it read again.
    const reread = page?.reread;
    if (
      !isPlainObject(page) ||
      !Array.isArray(page.documents) ||
      (reread !== undefined && !(Number.isInteger(reread) && reread >= 0))
    ) {
      throw new ArgumentError('pull.handler must answer { documents, checkpoint, reread? }');
    }
    const hasMoved = !isSame(page.checkpoint ?? null, this.#checkpoint.pull);
    await this.#judge(page.documents, reread);
    this.#checkpoint.pull = page.checkpoint ?? null;
    return { length: page.documents.length, moved: hasMoved };
  }

  // `task` run after the turn in flight, if any, and before the next.
  #exclusive(task) {
    const run = this.#turn.then(task);
    this.#turn = run.catch(NOOP);
    return run;
  }

  // A document, a row, that cannot land here or go to the backend: said once (`refused`, with the direction and
  // why), counted, and left out — the rest of its page is not held up by it.
  #refuse(direction, sid, reason, cause) {
    this.#stats.refused++;
    this.#count(direction, 'refused');
    this.#logger.warn({ event: 'connector.document.refused', name: this.#name, direction, sid, reason, err: cause });
    notify(this, this.#logger, 'refused', { direction, sid, reason, cause });
  }

  // The backend's documents, landed as this node's writes — one transaction a page, under the connector's source so
  // its own listener passes them — a document that reads as the record already does left alone. A document is
  // judged before the transaction (no document at all, another collection's record, a sealed one, a value with no
  // JSON text, a modifier that throws, what it answers no JSON) and inside it (a validator's no, a field the engine
  // refuses): one refused is said and left out, the rest of the page lands and the checkpoint moves. The first
  // `reread` documents are a lookback's — read again from at or behind the checkpoint: one that holds the state
  // known, or is refused as it was told before, is passed over — nothing but the read: not judged, not counted, not
  // said again; the rest (a late arrival, another state) are judged as any document. INSIDE a turn (`#exclusive`):
  // the caller's, where it read the backend in it (a pull's page, a probe), or one of its own (`#land`). `since` is a
  // stream page's: the count of turns when it was handed over — a document whose record a turn learned of after
  // that, and which does not hold the state then learned, is left out, uncounted, and a pull asked for: read in a
  // turn, the record is judged as it stands.
  async #judge(documents, reread, since) {
    const docs = [];
    const refusals = [];
    let passed = 0;
    let isOvertaken = false;
    for (let i = 0; i < documents.length; i++) {
      const doc = documentOf(documents[i]);
      const isReread = i < reread;
      if (doc === null) {
        // No document at all — a sid this node cannot carry: said, and where it is read again, said once.
        const sid = documents[i]?.sid;
        if (isReread && typeof sid === 'string' && this.#told.get(sid) === 'malformed') {
          passed++;
          continue;
        }
        if (reread !== undefined && typeof sid === 'string') this.#told.set(sid, 'malformed');
        this.#logger.warn({ event: 'connector.document.malformed', name: this.#name, index: i, sid });
        continue;
      }
      const { sid } = doc;
      const row = this.#seam.row(sid);
      // Why the document cannot land, where it has no text to tell it by: another collection's record, a sealed
      // one, a value JSON has no text for. What the backend holds, in its own shape — before the modifier — is what
      // a push compares against.
      let reason = null;
      let cause = undefined;
      if (row !== null && row.type !== this.#collection) reason = 'collection';
      else if (row?.encrypted === true) reason = 'sealed';
      else {
        try {
          doc.text = textOf(doc);
        } catch (error) {
          reason = 'value';
          cause = error;
        }
      }
      if (reason !== null) {
        if (isReread && this.#told.get(sid) === reason) passed++;
        else refusals.push([sid, reason, cause]);
        continue;
      }
      if (isReread && (this.#reread(sid, doc.text) || this.#retold(sid, doc.text))) {
        passed++;
        continue;
      }
      // A page of the stream: a turn learned of this record after the page was handed over, and the page says
      // otherwise — the older word, or a newer one; which, nothing here can tell. Not judged: pulled.
      if (this.#touched.get(sid) > since && !this.#assumedText(sid, doc.text)) {
        passed++;
        isOvertaken = true;
        continue;
      }
      // The application's shape, through the modifier, which must be JSON.
      const why = this.#shaped(doc);
      if (why !== null) {
        refusals.push([sid, why.reason, why.cause, doc.text]);
        continue;
      }
      docs.push(doc);
    }
    this.#stats.pulled += documents.length - passed;
    this.#count('pull', 'pulled', documents.length - passed);
    const collection = this.#collection;
    const conflicts = [];
    // The backend's states landed, as sid and text: learned once the transaction has (one that fails whole, nothing);
    // among them the sids whose record reads as the backend holds it now — what was parked of one is no more.
    const learned = [];
    const settled = [];
    let applied = 0;
    if (docs.length > 0) {
      // Each document against what the backend was known to hold and whether an edit of the record waits to go:
      // (1) the state known already is an echo — nothing to learn, and over a pending edit nothing to write: the
      // edit is compared against it by the push — unless the record reads otherwise with no edit pending (a landing
      // that never happened), which lands; (2) another state over a pending edit is a conflict — the backend moved
      // under the edit: `resolve` or the backend wins, landed here under the resolve actor, told; (3) another state
      // over a record with nothing pending is the backend's newer state: landed unless the record reads so already. A
      // parked row is an edit waiting to go like a pending one — the backend has not taken it: never landed over in
      // silence, by an echo or by a newer state. A state the database refuses to land is not learned (nobody wins:
      // `#unlanded`), and an edit of such a record counts as pending though nothing else remembers it (a restart).
      await this.#db.transact(
        async (tx) => {
          for (let i = 0; i < docs.length; i++) {
            const { sid, deleted, data, text } = docs[i];
            try {
              const local = await tx.get(sid);
              const isWaiting = this.#pending.has(sid) || this.#parked.has(sid);
              const pending = isWaiting || (this.#unlanded.has(sid) && this.#quiet(sid, local) === null);
              const reads = deleted ? local === null : local !== null && isSame(plain(local), plain(data));
              const echo = this.#assumedText(sid, text);
              if (echo && (pending || reads)) {
                // The backend holds what this node knows: a state refused before is gone from it.
                this.#unlanded.delete(sid);
                continue;
              }
              if (!echo && pending && !reads) {
                const decided = await this.#decide(sid, plain(local), { data, deleted });
                await this.#landResolution(tx, decided);
                learned.push(sid, text);
                conflicts.push(decided.event);
                // The backend won: the record reads as it holds it.
                if (decided.event.resolved === decided.event.remote) settled.push(sid);
                continue;
              }
              // The backend's newer state, landed; a pending edit that reads as it has nothing to resolve.
              if (!reads) {
                if (deleted) await tx.delete(sid);
                else await tx.set(sid, { ...data, $type: collection });
                applied++;
              }
              learned.push(sid, text);
              settled.push(sid);
            } catch (error) {
              refusals.push([sid, error?.code ?? error?.name ?? 'error', error, text]);
            }
          }
        },
        { source: this.#source, actor: this.#actor },
      );
    }
    for (let i = 0; i < learned.length; i += 2) this.#learn(learned[i], learned[i + 1]);
    // A row `reSync()` is trying again leaves with its push.
    for (let i = 0; i < settled.length; i++) {
      if (!this.#pending.has(settled[i])) this.#parked.delete(settled[i]);
    }
    for (let i = 0; i < refusals.length; i++) {
      // Not learned: a later edit assumes the state known, `reSync()` asks again. Another collection's record and a
      // sealed one are this node's own: nothing to ask the backend again.
      const refusal = refusals[i];
      const sid = refusal[0];
      const reason = refusal[1];
      const cause = refusal[2];
      const text = refusal[3];
      if (reason !== 'collection' && reason !== 'sealed') this.#unlanded.add(sid);
      if (reread !== undefined) this.#told.set(sid, text === undefined ? reason : this.#digestOf(text));
      this.#refuse('pull', sid, reason, cause);
    }
    this.#count('pull', 'conflict', conflicts.length);
    for (let i = 0; i < conflicts.length; i++) notify(this, this.#logger, 'conflict', conflicts[i]);
    // Read in this turn, the documents are the newest word on their records: a stream page handed over before is
    // the older. What a turn overtook of a stream page is pulled instead.
    if (since === undefined) this.#touch(documents);
    else if (isOvertaken) this.#pullAll().catch(NOOP);
    if (docs.length === 0) return;
    this.#stats.applied += applied;
    this.#count('pull', 'applied', applied);
    notify(this, this.#logger, 'received', { documents: docs.length, applied });
  }

  // Documents the connector did not read in a turn of its own — a page of the stream — judged in one.
  #land(documents, since) {
    return this.#exclusive(() => this.#judge(documents, undefined, since));
  }

  // The records a turn learned of afresh (`list`: a push's rows, a page's documents), noted while a page of the stream
  // waits: its documents of them are not judged.
  #touch(list) {
    if (this.#streaming === 0) return;
    this.#turns++;
    for (let i = 0; i < list.length; i++) this.#touched.set(list[i]?.sid, this.#turns);
  }

  // Whether `text` is the backend's state as this node knows it: the text in memory, or its digest from the checkpoint.
  #assumedText(sid, text) {
    if (this.#known.has(sid)) return this.#known.get(sid) === text;
    return this.#digests.has(sid) && this.#digests.get(sid) === this.#digestOf(text);
  }

  // Whether a document a lookback read again holds the state known. Then it is nothing but the read: a state refused
  // before is gone from the backend, and its text is kept, so the next reading compares texts, not digests. Where
  // nothing is known of the sid a deletion is the state known — a record gone on both sides leaves no digest, and an
  // old tombstone read again is no word on a record made here since: never a deletion of it, never a conflict.
  #reread(sid, text) {
    if (!this.#known.has(sid) && !this.#digests.has(sid)) return text === null;
    if (!this.#assumedText(sid, text)) return false;
    this.#unlanded.delete(sid);
    this.#told.delete(sid);
    if (!this.#known.has(sid)) {
      this.#known.set(sid, text);
      if (this.#known.size > KNOWN_MAX) this.#forget();
    }
    return true;
  }

  // Whether a document a lookback read again is the one this sid was refused for, as it was told.
  #retold(sid, text) {
    return this.#told.has(sid) && this.#told.get(sid) === this.#digestOf(text);
  }

  // A record as the backend is to hold it: `data` in the backend's shape (`modifier.push`; null for none) and its
  // canonical `text`. A `modifier.push` that throws, throws.
  #outgoing(sid, local) {
    let data = plain(local);
    if (data !== null && this.#modifier.push !== null) data = this.#modifier.push(data, sid);
    return { data, text: data === null ? null : canonical(data) };
  }

  // The record as the backend is to hold it where it reads as the backend's state as known (knowing nothing, where
  // there is no record); null where it reads otherwise — an edit the backend has not taken (a `modifier.push` that
  // throws counts as one). Asked of a sid whose landing was refused, where nothing else remembers the edit.
  #quiet(sid, local) {
    let out = null;
    try {
      out = this.#outgoing(sid, local);
    } catch {
      return null;
    }
    const known = this.#known.has(sid) || this.#digests.has(sid) ? this.#assumedText(sid, out.text) : out.text === null;
    return known ? out : null;
  }

  // `reSync()`'s ask about the documents whose landing the database refused, on the pull side's queue: a record
  // still as the backend was last known to hold it is probed — the handler answers what the backend holds, writing
  // nothing — and the answer judged as a pulled document: landed, or refused again; a record edited since is the
  // push's (pending: it goes with the state known assumed, a conflict). A parked or pending sid is the push's already.
  #reask() {
    return this.#enqueue(async () => {
      try {
        const sids = [];
        for (const sid of this.#unlanded) {
          if (!this.#pending.has(sid) && !this.#parked.has(sid)) sids.push(sid);
        }
        for (let at = 0; at < sids.length && !this.#isCanceled; at += this.#batchSize) {
          const rows = [];
          for (let i = at; i < sids.length && i < at + this.#batchSize; i++) {
            const local = await this.#db.get(sids[i]);
            const out = this.#quiet(sids[i], local);
            if (out === null) this.#pending.set(sids[i], this.#last);
            else rows.push({ sid: sids[i], data: out.data, deleted: local === null, assumed: undefined });
          }
          if (rows.length === 0) continue;
          this.#stats.probed += rows.length;
          this.#count('push', 'probed', rows.length);
          // Asked and judged in one turn, as a page is.
          await this.#exclusive(async () => {
            const answers = await this.#push.handler(rows);
            const docs = [];
            const list = Array.isArray(answers) ? answers : [];
            for (let i = 0; i < list.length; i++) {
              const answer = list[i];
              if (isPlainObject(answer) && (answer.error === undefined || answer.error === null)) docs.push(answer);
            }
            await this.#judge(docs);
          });
        }
        await this.#save(true);
      } catch (error) {
        this.#failed('pull', error, null);
      }
    });
  }

  // A backend's data in the application's shape: through `modifier.pull` (once), then held to JSON. Answers null, or
  // why it cannot land — `modifier` (it threw or answered no object), `value` (no JSON) — with the cause.
  #shaped(doc) {
    if (doc.deleted) return null;
    if (this.#modifier.pull !== null) {
      try {
        doc.data = this.#modifier.pull(doc.data, doc.sid);
      } catch (error) {
        return { reason: 'modifier', cause: error };
      }
      if (!isPlainObject(doc.data)) return { reason: 'modifier', cause: undefined };
    }
    return isJson(doc.data) ? null : { reason: 'value', cause: undefined };
  }

  // A conflict decided: the document as the backend holds it (`remote`, in the application's shape: `#shaped`
  // already) against the record here (`local`, plain). The backend wins — unless `resolve` answers the data to
  // keep or `null` to delete; a `resolve` that throws is said and the backend wins. Answers what to land and the
  // `conflict` event to tell once it has.
  async #decide(sid, local, remote) {
    const remoteData = remote.deleted ? null : remote.data;
    let resolved = remoteData;
    let deleted = remote.deleted;
    if (this.#resolve !== null) {
      try {
        const answer = await this.#resolve({ sid, local, remote: remoteData, deleted: remote.deleted });
        if (answer === null) {
          resolved = null;
          deleted = true;
        } else if (isPlainObject(answer)) {
          resolved = answer;
          deleted = false;
        }
      } catch (error) {
        this.#logger.warn({ event: 'connector.resolve.failed', name: this.#name, sid, err: error });
      }
    }
    this.#stats.conflicts++;
    return {
      sid,
      data: resolved,
      deleted,
      event: { sid, local, remote: remoteData, deleted: remote.deleted, resolved },
    };
  }

  // A resolution landed through `tx` under the resolve actor (what a restart's `log.since` keeps, unlike a pull's
  // writes): a deletion, or the data unless the record reads so already.
  async #landResolution(tx, { sid, data, deleted }) {
    const actor = `${this.#actor}:resolve`;
    const local = await tx.get(sid);
    if (deleted) {
      if (local !== null) await tx.delete(sid, { actor });
      return;
    }
    if (local !== null && isSame(plain(local), plain(data))) return;
    await tx.set(sid, { ...data, $type: this.#collection }, { actor });
  }

  // The live half of the pull: the backend's stream where it has one, a pull every `retryTime` otherwise.
  #follow() {
    if (this.#isCanceled || !this.#live || this.#isFollowing || this.#pull === null) return;
    this.#isFollowing = true;
    if (typeof this.#pull.stream === 'function') {
      try {
        const stop = this.#pull.stream((signal) => this.#streamed(signal), { checkpoint: this.#checkpoint.pull });
        this.#stream = typeof stop === 'function' ? stop : NOOP;
      } catch (error) {
        this.#isFollowing = false;
        return void this.#failed('pull', error, () => this.#follow());
      }
      // A stream may go quiet without a word: a pull from the checkpoint every `safetyTime` anyway.
      if (this.#safetyTime > 0) {
        this.#safety = setInterval(() => this.#pullAll().catch(NOOP), this.#safetyTime);
        this.#safety.unref?.();
      }
      return;
    }
    this.#timer = setInterval(() => this.#pullAll().catch(NOOP), this.#retryTime);
    this.#timer.unref?.();
  }

  #stopFollowing() {
    this.#isFollowing = false;
    if (this.#stream !== null) {
      try {
        this.#stream();
      } catch (error) {
        this.#logger.warn({ event: 'connector.stream.stop', name: this.#name, err: error });
      }
      this.#stream = null;
    }
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    if (this.#safety !== null) {
      clearInterval(this.#safety);
      this.#safety = null;
    }
  }

  // What the backend's stream tells: a page of documents, `RESYNC` — pull again from the checkpoint — or `END` — the
  // stream is over (the backend closed it): followed again after the pull's backoff, from the checkpoint as it then
  // stands, and pulled once for what it missed meanwhile.
  #streamed(signal) {
    // A stream stopped (canceled, or ended) may still speak: stale, ignored — an END after our own stop would follow
    // again without end.
    if (this.#isCanceled || !this.#isFollowing) return;
    if (signal === 'RESYNC') return void this.#pullAll().catch(NOOP);
    if (signal === 'END') {
      this.#stopFollowing();
      this.#logger.info({ event: 'connector.stream.ended', name: this.#name });
      return void this.#later('pull', () => {
        this.#follow();
        this.#pullAll().catch(NOOP);
      });
    }
    if (!isPlainObject(signal) || !Array.isArray(signal.documents)) {
      return void this.#logger.warn({ event: 'connector.stream.malformed', name: this.#name });
    }
    // On the queue, behind the pages before it. The checkpoint stays where the last pull run left it: a page that
    // fails to land is pulled again from there (told, a run after the backoff), never passed over. What the backend
    // read for this page it read before now: a record a push is answered for, or a pull reads, while the page waits
    // is judged by them — the page's document of it may be the older, and is left for a pull.
    const since = this.#turns;
    this.#streaming++;
    this.#enqueue(async () => {
      try {
        if (this.#isCanceled) return;
        await this.#land(signal.documents, since);
        this.#lastAt.pull = Date.now();
        await this.#save(true);
      } catch (error) {
        this.#failed('pull', error, () => this.#pullAll());
      } finally {
        if (--this.#streaming === 0) this.#touched.clear();
      }
    }).catch(NOOP);
  }

  // Push

  // The backend's state of a record as this node knows it now: `text` the canonical JSON of the backend's shape,
  // null for nothing held — the text in memory (the newest last; past KNOWN_MAX the oldest not pending forgotten),
  // its digest for the checkpoint text. A record the backend holds nothing of and this node no longer has leaves
  // no digest behind.
  #learn(sid, text) {
    this.#unlanded.delete(sid);
    this.#told.delete(sid);
    this.#known.delete(sid);
    this.#known.set(sid, text);
    if (this.#known.size > KNOWN_MAX) this.#forget();
    const row = this.#seam.row(sid);
    if (text === null && (row === null || row.gone === true)) this.#digests.delete(sid);
    else this.#digests.set(sid, this.#digestOf(text));
  }

  #forget() {
    for (const sid of this.#known.keys()) {
      if (this.#pending.has(sid) || this.#inflight.has(sid)) continue;
      this.#known.delete(sid);
      if (this.#known.size <= KNOWN_MAX) return;
    }
  }

  // The digest of a backend state's text: DIGEST_LENGTH of its SHA-256 (base64url), null for nothing held.
  #digestOf(text) {
    return text === null ? null : this.#seam.digest(text).slice(0, DIGEST_LENGTH);
  }

  // What a push says it assumed of a record: the backend's state as known; `undefined` — "tell me what you hold", a
  // probe the handler answers as a refusal without writing — where its text is not in memory but its digest is, or
  // the record is a rebuild's; null for a record never seen.
  #assumedOf(sid) {
    if (this.#known.has(sid)) return parsed(this.#known.get(sid));
    return this.#digests.has(sid) || this.#probing.has(sid) ? undefined : null;
  }

  // A turn of the database: the records of the collection it changed go to the backend — every turn but this
  // connector's own pulls (the backend has those already). The turn before it (`#last`) is the position the sids are
  // pending since; a sid already pending keeps its older one, and one in the push in flight is pending again after
  // it, from this turn's.
  #heard(event) {
    const since = this.#last;
    if (typeof event.eventId === 'string') this.#last = event.eventId;
    if (this.#isCanceled || this.#push === null || event.source === this.#source) return;
    const { changes } = event;
    let hasAny = false;
    for (let i = 0; i < changes.length; i++) {
      const { sid } = changes[i];
      const row = this.#seam.row(sid);
      const type = row?.type ?? changes[i].type ?? null;
      // A sealed record is the key holder's: it never goes to a backend.
      if (type !== this.#collection || row?.encrypted === true) continue;
      if (this.#pending.has(sid)) {
        if (this.#inflight.has(sid) && !this.#redo.has(sid)) this.#redo.set(sid, since);
        continue;
      }
      this.#pending.set(sid, since);
      this.#parked.delete(sid);
      hasAny = true;
    }
    if (hasAny) this.#flush().catch(NOOP);
  }

  // What the log holds of the collection since the position pushed through, pending since that position — a record
  // deleted meanwhile, and one purged, among them: each goes as a deletion; every record once where the log cannot
  // resume there (`connector.rebuild`), pending since the start.
  #collectPending() {
    const pushed = this.#checkpoint.pushed;
    const entries = pushed === null ? null : this.#db.log.since(pushed);
    if (entries === null) {
      const sids = this.#seam.sids(this.#collection);
      this.#logger.info({ event: 'connector.rebuild', name: this.#name, records: sids.length });
      this.#checkpoint.pushed = null;
      for (let i = 0; i < sids.length; i++) {
        // A sealed record never goes; every other is asked about first (a probe) unless the backend's state is known.
        if (this.#seam.row(sids[i])?.encrypted === true || this.#pending.has(sids[i])) continue;
        this.#pending.set(sids[i], null);
        this.#parked.delete(sids[i]);
        if (!this.#known.has(sids[i]) && !this.#digests.has(sids[i])) this.#probing.add(sids[i]);
      }
      return;
    }
    for (let i = 0; i < entries.length; i++) {
      const { op, seq } = entries[i];
      // This connector's own pulls are the backend's already.
      if (op.actor === this.#actor || typeof op.sid !== 'string' || this.#pending.has(op.sid)) continue;
      if (!this.#mine(op.sid) && !this.#purged(op.sid)) continue;
      // Pending since before its first op here: the frontier moves past the records pushed, not past these. A parked
      // row with a turn here is the log's to remember.
      this.#pending.set(op.sid, this.#db.log.formatId(seq - 1));
      this.#parked.delete(op.sid);
    }
  }

  // Whether `sid` is this connector's to push: a record or a tombstone of the collection, not sealed.
  #mine(sid) {
    const row = this.#seam.row(sid);
    return row !== null && row.type === this.#collection && row.encrypted !== true;
  }

  // Whether `sid` is a record of this connector's purged since: a purge erases the collection with the record — its
  // row names none, and the log's ops of it are scrubbed — so what still says the record was this connector's is the
  // backend's state it is known to hold, the digest kept with the checkpoint. A purged record the backend never held
  // (no digest) has nothing to take away there.
  #purged(sid) {
    const row = this.#seam.row(sid);
    return row !== null && row.gone === true && row.type === null && this.#digests.has(sid);
  }

  // Whether a parked sid is still a row to push: the collection's record, or what is left of one — a tombstone, a
  // purge (its row names no collection), nothing — which goes as a deletion; never a record sealed since, nor a sid
  // that is another collection's by now.
  #parkable(sid) {
    const row = this.#seam.row(sid);
    if (row === null) return true;
    if (row.gone === true) return row.type === null || row.type === this.#collection;
    return row.type === this.#collection && row.encrypted !== true;
  }

  // `reSync()`'s retry of the parked rows: each pending since the newest turn heard and still parked — kept with the
  // checkpoint — until the backend takes it or refuses it again, so a retry cut short (a push that fails, a crash) is
  // not forgotten. One whose sid is a sealed record or another collection's by now is forgotten.
  #retryParked() {
    let isDropped = false;
    for (const sid of this.#parked.keys()) {
      if (!this.#parkable(sid)) isDropped = this.#parked.delete(sid);
      else if (!this.#pending.has(sid)) this.#pending.set(sid, this.#last);
    }
    if (isDropped) this.#save().catch(NOOP);
  }

  // One push at a time; what comes meanwhile goes in the next. Never rejects: a failure is told and tried again.
  #flush() {
    if (this.#pushing !== null || this.#push === null) return this.#pushing ?? Promise.resolve();
    this.#pushing = this.#pushPending().finally(() => {
      this.#pushing = null;
      this.#settle();
      if (this.#pending.size > 0 && !this.#isCanceled && this.#retry.push === null) this.#flush().catch(NOOP);
    });
    return this.#pushing;
  }

  // The pending sids, `batchSize` a push: the rows read (one with nothing to say — the backend holds it as assumed —
  // leaves pending without a push), the handler asked, its answer judged (a row accepted is the backend's state now;
  // one refused by name is parked; a conflict is landed, the backend's or `resolve`'s way), then the sids leave
  // pending — a conflicted one stays, for the resolution to go back or to say nothing — and the checkpoint moves.
  // A failure anywhere after the rows were read keeps every row pending, is told and tried again.
  async #pushPending() {
    while (this.#pending.size > 0 && !this.#isCanceled) {
      const sids = [];
      for (const sid of this.#pending.keys()) {
        sids.push(sid);
        if (sids.length >= this.#batchSize) break;
      }
      let rows = null;
      try {
        rows = await this.#exclusive(() => this.#pushBatch(sids));
      } catch (error) {
        this.#inflight.clear();
        this.#redo.clear();
        this.#conflicted.clear();
        return void this.#failed('push', error, () => this.#flush());
      }
      for (let i = 0; i < sids.length; i++) {
        const sid = sids[i];
        const redo = this.#redo.get(sid);
        if (redo !== undefined) {
          // A newer turn came while the row was in flight: pending again, from before that turn.
          this.#parked.delete(sid);
          this.#pending.delete(sid);
          this.#pending.set(sid, redo);
        } else if (!this.#conflicted.has(sid)) this.#pending.delete(sid);
      }
      this.#inflight.clear();
      this.#redo.clear();
      this.#conflicted.clear();
      if (rows.length > 0) notify(this, this.#logger, 'sent', { rows: rows.length });
      this.#checkpoint.pushed = this.#frontier();
      await this.#save(true);
    }
    if (this.#isCanceled) return;
    // Drained: the initial push is done; nothing pending (or nothing was), everything heard is covered.
    if (!this.#hasInitialPush) {
      this.#hasInitialPush = true;
      this.#settle();
    }
    if (this.#checkpoint.pushed === this.#frontier()) return;
    this.#checkpoint.pushed = this.#frontier();
    await this.#save(true);
  }

  // Where a restart resumes the push from: before the oldest turn still pending (null: the start, a rebuild's), or
  // the newest turn heard where nothing is pending — never a position reserved but not yet announced.
  #frontier() {
    let frontier = this.#last;
    let lowest = Infinity;
    for (const since of this.#pending.values()) {
      if (since === null) return null;
      const seq = Number(since.slice(since.indexOf('.') + 1));
      if (seq < lowest) {
        lowest = seq;
        frontier = since;
      }
    }
    return frontier;
  }

  // One batch, in its turn: the rows read, the handler asked, the answer judged. Answers the rows pushed.
  async #pushBatch(sids) {
    const { rows, texts } = await this.#rowsOf(sids);
    if (rows.length === 0) return rows;
    for (let i = 0; i < rows.length; i++) this.#inflight.add(rows[i].sid);
    const answers = await this.#push.handler(rows);
    this.#stats.pushes++;
    this.#lastAt.push = Date.now();
    this.#attempts.push = 0;
    this.#touch(rows);
    await this.#answered(rows, texts, answers);
    this.#stats.pushed += rows.length;
    this.#count('push', 'pushed', rows.length);
    return rows;
  }

  // The rows of `sids` as the backend is to hold them — the data in the backend's shape (`modifier.push`), or
  // deleted — with what the backend was last known to hold of each (`assumed`); beside them the canonical text of
  // each. A row that reads as the backend is known to hold it has nothing to say and leaves pending here; a
  // record `modifier.push` throws on cannot go: its row is parked (`modifier`), like one the backend refuses.
  async #rowsOf(sids) {
    const rows = [];
    const texts = [];
    for (let i = 0; i < sids.length; i++) {
      const sid = sids[i];
      const local = await this.#db.get(sid);
      let out = null;
      try {
        out = this.#outgoing(sid, local);
      } catch (error) {
        this.#park(sid, error, 'modifier');
        continue;
      }
      if (this.#known.has(sid) && this.#known.get(sid) === out.text) {
        this.#pending.delete(sid);
        this.#parked.delete(sid);
        continue;
      }
      const assumed = this.#assumedOf(sid);
      if (assumed === undefined) {
        this.#stats.probed++;
        this.#count('push', 'probed');
      }
      rows.push({ sid, data: out.data, deleted: local === null, assumed });
      texts.push(out.text);
    }
    return { rows, texts };
  }

  // The handler's answer, row by row: a row not answered is the backend's now (learned); `{ sid, error }` is a row
  // refused by name — parked; `{ sid, data, deleted }` is the document as the backend holds it — a conflict, landed.
  // An answer for a row the push did not carry, or that is no document, is said and left alone.
  async #answered(rows, texts, answers) {
    const bySid = new Map();
    const list = Array.isArray(answers) ? answers : [];
    for (let i = 0; i < list.length; i++) {
      const answer = list[i];
      if (!isPlainObject(answer) || !isRecordSid(answer.sid)) {
        this.#logger.warn({ event: 'connector.document.malformed', name: this.#name, index: i, sid: answer?.sid });
        continue;
      }
      if (!this.#inflight.has(answer.sid)) {
        this.#logger.warn({ event: 'connector.conflict.unexpected', name: this.#name, sid: answer.sid });
        continue;
      }
      bySid.set(answer.sid, answer);
    }
    const conflicts = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const answer = bySid.get(row.sid);
      if (answer === undefined) {
        this.#learn(row.sid, texts[i]);
        this.#contradicted.delete(row.sid);
        this.#parked.delete(row.sid);
        continue;
      }
      if (answer.error !== undefined && answer.error !== null) {
        this.#park(row.sid, answer.error);
        continue;
      }
      const remote = documentOf(answer);
      if (remote === null) {
        this.#park(row.sid, { code: 'answer', message: 'the handler answered neither a document nor an error' });
        continue;
      }
      let text = null;
      try {
        text = textOf(remote);
      } catch (error) {
        this.#park(row.sid, { code: 'value', message: error?.message ?? String(error) }); // a thrown symbol too
        continue;
      }
      if (row.assumed === undefined) {
        // A probe answered: what the backend holds. The state this node knew durably (its digest), or — knowing
        // nothing — nothing held or the row itself: learned, and the row goes again in the next round with it
        // assumed (or says nothing). Another state is a conflict: the backend moved under what this node holds.
        this.#probing.delete(row.sid);
        const known = this.#digests.has(row.sid)
          ? this.#digests.get(row.sid) === this.#digestOf(text)
          : text === null || text === texts[i];
        if (known) {
          this.#learn(row.sid, text);
          this.#conflicted.add(row.sid);
          continue;
        }
        conflicts.push([row, remote, text]);
        continue;
      }
      // A conflict over a row that assumed exactly what the backend says it holds: once, a revision moved under the
      // same data (tried again with it); twice in a row, a backend contradicting itself — parked, never a loop.
      if (this.#assumedText(row.sid, text)) {
        if (this.#contradicted.get(row.sid) === text) {
          this.#contradicted.delete(row.sid);
          this.#park(row.sid, { code: 'conflict', message: 'the backend refused a row that assumed what it holds' });
          continue;
        }
        this.#contradicted.set(row.sid, text);
      } else this.#contradicted.delete(row.sid);
      conflicts.push([row, remote, text]);
    }
    if (conflicts.length > 0) await this.#resolveConflicts(conflicts);
  }

  // A row the backend refuses by name (a sid it cannot carry, a body too large), or one that cannot be made at all
  // (`modifier.push` threw: `reason`): set aside — said (`refused`, `direction: 'push'`, the error's code or the
  // reason given), out of pending — until a turn of the record or `reSync()` tries it again.
  #park(sid, error, reason = error?.code ?? 'backend') {
    this.#pending.delete(sid);
    this.#probing.delete(sid);
    this.#parked.set(sid, reasonOf(reason));
    this.#count('push', 'parked');
    this.#refuse('push', sid, reason, error);
  }

  // Rows the backend refused as conflicts, each with the document as the backend holds it. The backend's state is
  // what the next push assumes; the backend wins — the record is set to its state here — unless `resolve` says
  // otherwise (a `resolve` that throws is said and the backend wins). The landing is one transaction under
  // `source: connector:<name>:resolve` — a turn this connector hears — row by row: a resolution the engine refuses
  // is said (`refused`, `direction: 'push'`) and the record stands. The sids stay pending: a resolution equal to
  // the backend's state has nothing to say, another goes back with the backend's state assumed.
  async #resolveConflicts(conflicts) {
    const decided = [];
    for (let i = 0; i < conflicts.length; i++) {
      const conflict = conflicts[i];
      const row = conflict[0];
      const remote = conflict[1];
      // The backend's state in the application's shape, as a pulled one: a modifier that throws, or what it answers
      // no JSON, and the row cannot be judged — parked, said, never flattened into the record.
      const why = this.#shaped(remote);
      if (why !== null) {
        const message = why.cause?.message ?? (why.reason === 'value' ? 'no JSON' : 'no object');
        this.#park(row.sid, { code: why.reason, message });
        conflicts[i] = null;
        continue;
      }
      // A record that cannot be read here (a read hook, the lens, the database closing) is no record gone: read as
      // `null`, a `resolve` that answers null for "deleted here" once deleted it and pushed the deletion. Parked.
      let local = null;
      try {
        local = plain(await this.#db.get(row.sid));
      } catch (error) {
        this.#park(row.sid, { code: error?.code ?? 'read', message: error?.message ?? `${error}` });
        conflicts[i] = null;
        continue;
      }
      decided.push(await this.#decide(row.sid, local, remote));
    }
    const refusals = [];
    await this.#db.transact(
      async (tx) => {
        for (let i = 0; i < decided.length; i++) {
          try {
            await this.#landResolution(tx, decided[i]);
          } catch (error) {
            refusals.push([decided[i].sid, error?.code ?? error?.name ?? 'error', error]);
          }
        }
      },
      { source: `${this.#source}:resolve`, actor: this.#actor },
    );
    // A resolution the engine refused learns nothing (nobody wins): the row is parked — a turn of the record or
    // `reSync()` pushes it again with the state known assumed, the same conflict — the backend's state unlanded.
    const refused = new Set();
    for (let i = 0; i < refusals.length; i++) {
      const sid = refusals[i][0];
      refused.add(sid);
      this.#unlanded.add(sid);
      this.#parked.set(sid, reasonOf(refusals[i][1]));
      this.#count('push', 'parked');
      this.#refuse('push', sid, refusals[i][1], refusals[i][2]);
    }
    // Landed: the backend's state is what the next push assumes, the sids stay pending for it. A landing that failed
    // whole learned nothing — the rows go again with what they assumed, and the backend answers the conflict again.
    for (let i = 0; i < conflicts.length; i++) {
      if (conflicts[i] === null || refused.has(conflicts[i][0].sid)) continue;
      const conflict = conflicts[i];
      const row = conflict[0];
      const text = conflict[2];
      this.#conflicted.add(row.sid);
      this.#learn(row.sid, text);
    }
    this.#count('push', 'conflict', decided.length);
    for (let i = 0; i < decided.length; i++) notify(this, this.#logger, 'conflict', decided[i].event);
  }
}

/**
 * A connector over `db`: the collection kept in step with a backend through
 * the `pull` and `push` handlers. Started unless `autoStart: false`.
 */
module.exports = { replicate, Replication };
