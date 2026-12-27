'use strict';

// Replication between nodes. Two halves live here:
//
//   SyncManager — the DIALING side. For every registered node it asks the
//   injected `connect(node)` factory for a link (a duck-typed SyncLink — the
//   `@alexify/syncom/wrpc` subpath wraps a WrpcClient into one), then runs
//   the handshake: hello, push what the host lacks, subscribe to what the
//   host learns from now on. Reconnecting and backing off are the LINK's job
//   (wrpc does both), and so is resuming a feed that failed on a connection
//   that stands. On `reconnect` the manager greets, pushes and opens its feed
//   from the cursor it saved: the feed of the lost connection is let go of as
//   it closes, so there is one, opened behind the hello.
//
//   unit() — the HOSTING side, built in src/sync/hosting.js: a plain object of
//   `{ access, handler }` procedures shaped for wrpc's defineRouter, with no
//   import of wrpc. The manager lends it the storage, the wakers every live
//   `changes` feed waits on, and the set `hosted()` lists.
//
// Every node is both: a mesh is nodes dialing whichever nodes they can
// reach, with ops relayed transitively and de-duplicated by version vector.

const { Emitter } = require('../utils.js');
const { packOps, unpackOps } = require('./wire.js');
const { vectorAdvance, vectorMerge, opKey, seqAt, covers } = require('../vector.js');
const { outbound, unreachable } = require('./outbound.js');
const { isSyncLink } = require('./link.js');
const { writerOf, traced } = require('../telemetry/writer.js');
const { notify, runHook, normalizeHooks } = require('../hooks.js');
const { GLOBAL_SCOPE, isInScope, isOpInScope } = require('../scope.js');
const { isException, exceptionsOf, lessOf } = require('../grants.js');
const {
  PROTOCOL,
  DEFAULT_PAGE_SIZE,
  scopedVector,
  schemaOf,
  kindsOf,
  proveMessage,
  untoldOf,
} = require('./protocol.js');
const { createUnit } = require('./hosting.js');
const { NodeRegistry } = require('./registry.js');
const { NodeBindings } = require('./nodes.js');
const { Revocations } = require('./revocations.js');
const { BlobTransfers } = require('./blobs/transfers.js');
const { SharedHub, normalizeShared } = require('./hubs/shared.js');
const { SyncomError, ArgumentError } = require('../errors.js');
const { manyWritersSaying } = require('../many-writers.js');
const { isWellFormed, VERDICT, isPlainObject, isStreamName } = require('../shape.js');
const { withholdOp } = require('../header.js');
const { SIGNER, REWIND, DB, SOURCE, LISTEN, TOPIC } = require('../symbols.js');
const { isDigest } = require('../blobs/door.js');
const { isUpdate: isPresenceUpdate, isEntry: isPresenceEntry, MAX_STATES } = require('../presence/presence.js');

// A page that fails this many times in a row leaves its peer `stuck`.
const MAX_PAGE_RETRIES = 3;
// A host that answers 428 to this many fresh hellos in a row is not going to
// remember us; the dialer stops greeting and reports a loop.
const MAX_REHELLOS = 5;
// Ops queued for a peer beyond this are dropped — the vector-based push that
// recovers the peer carries what it lacks, and memory is not a buffer.
const DEFAULT_MAX_OUTBOX = 10_000;
// The bytes a streamed snapshot page may carry: a host's page is bounded by
// its own pageSize, and a host that streams without end must not take this
// node's memory with it.
const DEFAULT_MAX_PAGE_BYTES = 256 * 1024 * 1024;
// A failed recovery waits this long (doubling, by timestamp) before the next.
const RECOVER_BACKOFF = 1000;
const MAX_RECOVER_BACKOFF = 60_000;
// How long a stop waits for the transfers of blobs it ended to let go — a session aborted, a stream terminated, a
// read of the store handed back — before it goes on without them.
const STOP_WAIT = 5000;

// The hooks a manager accepts (`createDatabase({ sync: { hooks } })`).
// `beforeSend({ op, peer })` sees every op about to go to a peer: `false`
// sends it scrubbed — the header alone, a no-op where it lands — never
// withheld, since seqs run contiguously per origin and scope and a missing op
// would stop every later op of its stream at the peer. `onRevoke({ url, node,
// scopes })` runs when a host takes scopes back; without it the records of
// those scopes are forgotten here.
const SYNC_HOOKS = ['beforeConnect', 'beforeBootstrap', 'beforeSend', 'onRevoke'];

// The fields an op touches — what a revert of it brings back to the host's: a set's keys, an unset's names, the
// field of a kind's op (`key`); null for the whole record (a write, a delete, a merge).
const touchedBy = (op) => {
  if (op.type === 'set') return isPlainObject(op.data) ? Object.keys(op.data) : null;
  if (op.type === 'unset') return Array.isArray(op.value) ? op.value.slice() : null;
  // A migration's op: the names it removed, then the registers it wrote (either may be absent).
  if (op.type === 'version') {
    const fields = Array.isArray(op.value) ? op.value.slice() : [];
    return isPlainObject(op.data) ? fields.concat(Object.keys(op.data)) : fields;
  }
  if (op.type === 'write' || op.type === 'delete' || op.type === 'merge') return null;
  return typeof op.key === 'string' ? [op.key] : null;
};
// How many records of a scope taken back are read, and forgotten, in one turn.
const FORGET_PAGE = 500;
// How many refused ops that stand here a manager remembers to have told of.
const STANDING_KEPT = 1024;
// What a proof of this node's key signs: the host's challenge, bound to both node ids.
// What #connect's chain carries when beforeConnect said no.
const NOT_DIALLED = Symbol('syncom.notDialled');
// `addNode({ direction })`: what a link carries. `'both'` (the default) pushes and subscribes; `'pull'` only
// subscribes — nothing of this node goes to the peer, and the peer is not waited for by retention; `'push'`
// only pushes — no feed, no bootstrap.
const DIRECTIONS = new Set(['both', 'pull', 'push']);
const directionOf = (node) => (DIRECTIONS.has(node.direction) ? node.direction : 'both');

// Node registry entries are keyed by url; the file name is the url itself,
// percent-encoded — unlike the old `<host>.json`, two peers on one host or a
// url without a port cannot collide.
// The peers a `sync(url)` pushes to: the one dialed at `url`, or every one.
const peersAt = (peers, url) => {
  if (!url) return [...peers.values()];
  const peer = peers.get(url);
  return peer ? [peer] : [];
};

// The scopes of a host's rooms by their names (`syncom:<scope>`), those of anybody else's left out.
const ROOM = 'syncom:';
const scopesOfRooms = (rooms) => {
  const scopes = [];
  const count = Array.isArray(rooms) ? rooms.length : 0;
  for (let i = 0; i < count; i++) {
    if (typeof rooms[i] === 'string' && rooms[i].startsWith(ROOM)) scopes.push(rooms[i].slice(ROOM.length));
  }
  return scopes;
};

// Whom a host's presence update names, kept by scope in `heard`: added with a state, let go of with a leave.
const noteHeard = (heard, update) => {
  if (!isPresenceUpdate(update)) return;
  let nodes = heard.get(update.scope);
  if (nodes === undefined) heard.set(update.scope, (nodes = new Set()));
  for (const entry of update.s) {
    if (!isPresenceEntry(entry)) continue;
    if (entry[3] === null) nodes.delete(entry[0]);
    else if (nodes.size < MAX_STATES) nodes.add(entry[0]);
  }
  for (const node of update.gone ?? []) nodes.delete(node);
};

// The scopes a node has of its host: what it asked for, or the less its last hello was granted (`granted`: its user may
// have no more there). What it asks for stays as it was registered — the next hello may be granted more.
const scopesOf = (node) => node.granted ?? node.scopes;

// The streams with a gap kept for `peers()`, a direction of a node.
const MAX_GAPS = 64;

// The gaps of `kept` that stand: a stream that went on past the seq it was offered (`heldOf`) is let go of.
const standing = (kept, heldOf) => {
  const gaps = {};
  for (const key of Object.keys(kept)) {
    if (heldOf(key) >= kept[key].offered) delete kept[key];
    else gaps[key] = { ...kept[key] };
  }
  return gaps;
};

// Why a host refuses an op: its rule, and what it says nothing of the record with.
const REFUSALS = new Set(['rule', 'scope', 'ahead', 'actor']);
// The ones whose record this node may read there.
const RULED = new Set(['rule', 'actor']);

// The records a refusal came with, by sid.
const recordsBySid = (records) => {
  const given = new Map();
  if (!Array.isArray(records)) return given;
  for (let i = 0; i < records.length; i++) if (isPlainObject(records[i])) given.set(records[i].sid, records[i]);
  return given;
};

// What reads at a host of a record it handed over: its data, or null for one it holds nothing alive of.
const readingAt = (record) => {
  const { data = null, meta } = record ?? {};
  return isPlainObject(data) && isPlainObject(meta) && !meta.deleted && !meta.purged ? data : null;
};

// What became here of an op a host refused, for its error: taken out of the record (the host holds none of it: gone
// here too), or standing still.
const refusalNote = (isUndone, record, reason) => {
  if (isUndone) return record?.data === null && record.meta === null ? '; forgotten here' : '; undone here';
  if (reason === 'ahead') return ': of a schema version too far ahead of the one it runs';
  return reason === 'scope' ? ': the record is outside this node’s scopes there' : '; it stands here';
};

// The report of one: `who` refused it, and what this node did about it.
const writeRefused = (who, { refusal, op, record, isOwn, isUndone }) => {
  const { origin, seq, sid } = refusal;
  const reason = REFUSALS.has(refusal.reason) ? refusal.reason : 'rule';
  const message = `${who} refused ${origin}:${seq} on ${sid}${refusalNote(isUndone, record, reason)}`;
  const fields = { origin, seq, sid, op, current: readingAt(record), own: isOwn, undone: isUndone };
  fields.touched = op === null ? null : touchedBy(op);
  fields.reason = reason;
  return new SyncomError(message, { code: 'ALX_ERR_WRITE_REFUSED', ...fields });
};

class SyncManager extends Emitter {
  #storage;
  #options;
  #nodes = new Map();
  #peers = new Map();
  #wakers = new Set();
  // The storage is closing (`close()`): what this node hosts ends with it.
  #isClosing = false;
  // What ends a blob's transfer with the manager. `#dialing`: the transfers this node MAKES — aborted, and made anew,
  // at every stop. `#hosting`: the ones it SERVES — at close, a unit serving for as long as the database is open.
  // `#serving` is those in flight, each as its promise. Nothing else ended them: a request to a URL goes over no
  // link, and a peer's upload went on into the engine once `close()` had answered (over SQLite the engine opened
  // its file again for it).
  #dialing = new AbortController();
  #hosting = new AbortController();
  #serving = new Set();
  // The write sessions open for a blob crossing a link, this node's units' and its own fetches': `{ open }`.
  #keeping = { open: 0 };
  #feeds = new Set();
  #onChange = null;
  #isStarted = false;
  // The presence instances this manager carries (`presence()`): their
  // updates go to every connected peer, a peer's come back to them.
  #presences = new Set();
  // The nodes on disk (src/sync/registry.js).
  #registry;
  // A blob's bytes between this node and its hosts (src/sync/blobs/transfers.js): what waits to go up, what is
  // being fetched, `sync.direct`.
  #transfers;
  #otel;
  #hooks;
  #maxOutbox = DEFAULT_MAX_OUTBOX;
  #maxPageBytes = DEFAULT_MAX_PAGE_BYTES;
  // The log shared with the other hubs (src/sync/hubs/shared.js), or null.
  #sharedOptions = null;
  #shared = null;
  // Who waits for a state of the peers (`awaitInSync`, `awaitInitialReplication`, `awaitDocumentPushed`): each a
  // check run whenever a peer moves, resolved once it holds.
  #waiters = new Set();
  // Hosting side: the live sessions by node, what the units greeted.
  #sessions = new Map();
  // The hellos being answered, `{ node, principal, isStale }`: one whose user's rights changed meanwhile is asked anew.
  #greetings = new Set();
  // What the hosts dialed refused is undone on this chain (`#undoRefused`).
  #undoing = Promise.resolve();
  // The refused ops that could not be undone and were told of (`#isNews`).
  #standing = new Set();
  // Whose the nodes greeted here are, where a host knows its users (src/sync/nodes.js).
  #bindings;
  // The scopes taken back from the nodes (src/sync/revocations.js), and over a shared log told to every hub.
  #revocations;
  // The host's rule on what a peer may write (`sync.authorizeWrite`): every unit's unless it names its own, and the
  // writer's over what a follower forwarded to the inbox (src/sync/hubs/shared.js).
  #authorizeWrite = null;

  constructor(storage, options = {}) {
    super({ maxListeners: options?.maxListeners });
    this.#storage = storage;
    this.#options = options ?? {};
    this.#hooks = normalizeHooks(this.#options.hooks, SYNC_HOOKS, 'SyncManager');
    const { authorizeWrite = null } = this.#options;
    if (authorizeWrite !== null && typeof authorizeWrite !== 'function') {
      throw new ArgumentError('sync.authorizeWrite must be a function');
    }
    this.#authorizeWrite = authorizeWrite;
    const { maxOutbox } = this.#options;
    if (maxOutbox !== undefined && !(Number.isInteger(maxOutbox) && maxOutbox > 0)) {
      throw new ArgumentError('sync.maxOutbox must be a positive integer');
    }
    if (maxOutbox !== undefined) this.#maxOutbox = maxOutbox;
    const { maxPageBytes } = this.#options;
    if (maxPageBytes !== undefined) {
      if (!((Number.isInteger(maxPageBytes) && maxPageBytes > 0) || maxPageBytes === Infinity)) {
        throw new ArgumentError('sync.maxPageBytes must be a positive integer (Infinity to disable)');
      }
      this.#maxPageBytes = maxPageBytes;
    }
    this.#otel = writerOf(storage.telemetry);
    this.#sharedOptions = normalizeShared(this.#options.sharedLog);
    // The registry lives where the storage does: over its backend.
    this.#registry = new NodeRegistry(storage[DB].kv, storage.logger);
    this.#bindings = new NodeBindings(storage, (row) => {
      this.#endOthers(row.node, row.principal);
      if (this.#shared !== null) this.#shared.tellBinding(row);
    });
    this.#revocations = new Revocations(storage);
    this.#transfers = new BlobTransfers({
      storage,
      otel: this.#otel,
      peers: this.#peers,
      emitter: this,
      direct: this.#options.direct,
      fail: (peer, error) => this.#fail(peer, error),
      settle: () => this.#settle(),
      ending: () => this.#dialing.signal,
      keeping: this.#keeping,
    });
    // What this node still owes the hosts it dials, and the write sessions it holds open for a blob on its way — an
    // upload a unit is keeping, a blob being fetched into the store — for the gauges (the writer reads the keys it
    // knows and no other).
    this.#otel.gauges(() => ({
      uploads: this.#transfers.pending,
      sessions: this.#keeping.open,
      undecided: this.#undecided(),
      words: this.#shared?.stats().words ?? 0,
    }));
    return this.#init();
  }

  async #init() {
    this.#nodes = await this.#registry.load();
    await this.#transfers.load((url) => this.#nodes.has(url));
    // One listener for both halves: the dialing side's fan-out to its
    // links, and the hosting side's wake-up of every live `changes` feed.
    this.#onChange = (op, via, detail) => this.#fanOut(op, via, detail);
    this.#storage[LISTEN]('change', this.#onChange);
    const { connect, autoStart = typeof connect === 'function' } = this.#options;
    // A node that dials keeps its own ops until every node it syncs with has
    // them: nobody else can hand a host what this node wrote offline, so
    // retention compacts only what was delivered (and what others made).
    if (typeof connect === 'function') this.#storage.log.retain((entry) => this.#undelivered(entry));
    // The shared log, read and appended to from the open on: what the hubs
    // of a mesh hold in common, whether or not this one dials.
    if (this.#sharedOptions !== null) {
      const kv = this.#storage[DB].kv;
      const pageSize = this.#options.pageSize ?? DEFAULT_PAGE_SIZE;
      this.#shared = new SharedHub(this, this.#storage, this.#sharedOptions, { kv, pageSize, otel: this.#otel });
      await this.#shared.start();
    }
    if (autoStart && typeof connect === 'function') await this.start();
    return this;
  }

  get storage() {
    return this.#storage;
  }

  get started() {
    return this.#isStarted;
  }

  // Registry

  async addNode(nodeData) {
    const { url, scopes, direction = 'both' } = nodeData ?? {};
    if (typeof url !== 'string' || url.length === 0) throw new ArgumentError('Node URL is required');
    // The nodes a node dials are its own: under several writers, its slot's (told once where the slot is no named one).
    this.#storage[SOURCE].slotBound('a registered node');
    if (this.#nodes.has(url)) {
      throw new SyncomError(`Node with URL ${url} already exists`, { code: 'ALX_ERR_NODE_EXISTS', url });
    }
    // The scopes kept dense: a hole of the caller's list is skipped, as the `every` this check replaced skipped it.
    let named = null;
    if (scopes !== undefined) {
      if (!Array.isArray(scopes)) throw new ArgumentError('Node scopes must be an array of strings');
      named = [];
      for (let i = 0; i < scopes.length; i++) {
        if (!(i in scopes)) continue;
        if (typeof scopes[i] !== 'string') throw new ArgumentError('Node scopes must be an array of strings');
        named.push(scopes[i]);
      }
    }
    if (!DIRECTIONS.has(direction)) throw new ArgumentError("Node direction must be 'both', 'pull' or 'push'");
    const node = {
      url,
      scopes: named ?? [GLOBAL_SCOPE],
      direction,
      enabled: true,
      lastSync: null,
      cursor: null,
      remote: null,
    };
    this.#nodes.set(url, node);
    await this.#registry.write(node);
    notify(this, this.#storage.logger, 'node', { url, action: 'add' });
    if (this.#isStarted) this.#connect(node);
  }

  async removeNode(url) {
    const node = this.#nodes.get(url);
    if (!node) throw new SyncomError(`Node with URL ${url} not found`, { code: 'ALX_ERR_NODE_NOT_FOUND', url });
    this.#nodes.delete(url);
    this.#disconnect(url);
    this.#transfers.forget(url);
    await this.#registry.remove(url);
    notify(this, this.#storage.logger, 'node', { url, action: 'remove' });
  }

  listNodes() {
    const out = [];
    for (const node of this.#nodes.values()) out.push({ ...node });
    return out;
  }

  async enableNode(url, enabled = true) {
    const node = this.#nodes.get(url);
    if (!node) throw new SyncomError(`Node with URL ${url} not found`, { code: 'ALX_ERR_NODE_NOT_FOUND', url });
    node.enabled = enabled;
    await this.#saveNode(node);
    notify(this, this.#storage.logger, 'node', { url, action: enabled ? 'enable' : 'disable' });
    if (!enabled) this.#disconnect(url);
    else if (this.#isStarted) this.#connect(node);
  }

  // A node's file saved, coalesced and serialized per node (src/sync/registry.js).
  #saveNode(node) {
    if (!this.#nodes.has(node.url)) return Promise.resolve();
    return this.#registry.save(node, (url) => this.#nodes.has(url));
  }

  // Whether `key` of a peer's vector is one of this node's own streams
  // (`origin`, `origin@scope`) and `seq` a seq the peer holds of it.
  #owns(key, seq) {
    const own = this.#storage.nodeId;
    return (key === own || key.startsWith(`${own}@`)) && Number.isSafeInteger(seq) && seq > 0;
  }

  // What a peer is known to hold of this node's own streams: replaced by a
  // hello's vector (a reinstalled host holds less than before), raised by
  // a push's answer. Saved with the registry entry, so the log keeps the
  // right ops across a restart too.
  #ack(node, vector, replace = false) {
    const acked = replace ? {} : { ...node.acked };
    const keys = vector && typeof vector === 'object' ? Object.keys(vector) : [];
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const seq = vector[key];
      if (this.#owns(key, seq) && !(acked[key] >= seq)) acked[key] = seq;
    }
    node.acked = acked;
    this.#settle();
  }

  // An entry of this node's own that an enabled registered node in its
  // scope has not acknowledged. Only registered nodes are waited for: ops
  // written before the first node was added are retained like any others
  // (a host that lacks them is told ALX_ERR_UNDELIVERABLE). An op born from a node's
  // snapshot never travels back to it, so that node is not waited for.
  #undelivered(entry) {
    const { op } = entry;
    if (op.origin !== this.#storage.nodeId) return false;
    for (const node of this.#nodes.values()) {
      if (!node.enabled || directionOf(node) === 'pull' || !isOpInScope(op, scopesOf(node))) continue;
      if (op.from !== undefined && op.from === node.remote?.id) continue;
      if (!((node.acked?.[opKey(op)] ?? 0) >= op.seq)) return true;
    }
    return false;
  }

  // Waiting for the peers

  // Every waiter's check, run once more: what moved may be what one waited for.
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

  // Every wait cut short with `error` (a stop, the storage's close): none hangs on peers that will say nothing more.
  #rejectWaiters(error) {
    const waiters = [...this.#waiters];
    this.#waiters.clear();
    for (const waiter of waiters) {
      waiter.signal?.removeEventListener?.('abort', waiter.onAbort);
      waiter.reject(error);
    }
  }

  // A promise that resolves once `check()` holds — now, or at a later settle; `signal` cuts it short. The abort
  // listener goes with the wait however it ends: one long-lived signal handed to many waits held them all.
  #await(check, signal) {
    if (check()) return Promise.resolve();
    if (signal?.aborted) return Promise.reject(signal.reason);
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

  // The dialed peer of an enabled node, or null where there is none to wait for: the dial failed (the next
  // `sync()` dials again), or the node was never dialed (`start()` not called).
  #peerOf(node) {
    const peer = this.#peers.get(node.url);
    return peer !== undefined && !peer.failed && !peer.terminal ? peer : null;
  }

  // Whether this node holds everything its peer told it of and the peer everything of this node's: the link up and
  // greeted, nothing to push (no outbox, no push in flight, not behind) and — where it subscribes — the host's
  // feed read to its end (an idle page since the last one with ops). A node without a peer is not waited for.
  #inSyncWith(node) {
    const peer = this.#peerOf(node);
    if (peer === null) return true;
    if (!peer.connected || !peer.remote || peer.bootstrapping) return false;
    const direction = directionOf(node);
    if (direction !== 'pull' && (peer.outbox.length > 0 || peer.inflight || peer.behind || peer.uploading > 0)) {
      return false;
    }
    // Bytes that failed to go up and are to be tried again: owed, so not in sync — "in sync" means the bytes went.
    if (direction !== 'pull' && peer.owed > 0) return false;
    if (direction !== 'push' && !peer.caughtUp) return false;
    return true;
  }

  /**
   * Resolves once every enabled node is in sync with this one: each link up and greeted, nothing left to push
   * to it, and its feed read to its end (the host's idle page). A node that is disabled, or whose dial failed,
   * is not waited for. `signal` cuts the wait short (rejects with its reason).
   */
  awaitInSync({ signal = null } = {}) {
    return this.#await(() => {
      for (const node of this.#nodes.values()) {
        if (node.enabled && !this.#inSyncWith(node)) return false;
      }
      return true;
    }, signal);
  }

  /**
   * Resolves once every enabled node has been in sync with this one at least once since it was dialed: the
   * first handshake done and the first lull of its feed seen (or a bootstrap joined) — what a client waits for
   * before it reads.
   */
  awaitInitialReplication({ signal = null } = {}) {
    return this.#await(() => {
      for (const node of this.#nodes.values()) {
        if (!node.enabled) continue;
        const peer = this.#peerOf(node);
        if (peer !== null && !peer.initial) return false;
      }
      return true;
    }, signal);
  }

  /**
   * Resolves once the newest op this node made for the record `sid` is acknowledged by every enabled node it
   * goes to (a node of the op's scope that takes pushes) — at once when this node made none.
   */
  awaitDocumentPushed(sid, { signal = null } = {}) {
    // A promise either way: a wrong sid rejects, never throws.
    if (typeof sid !== 'string') {
      return Promise.reject(new ArgumentError('awaitDocumentPushed(sid): sid must be a string'));
    }
    const own = this.#storage.nodeId;
    let newest = null;
    const entries = this.#storage.log.entriesOf(sid);
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entries[i].op.origin === own) {
        newest = entries[i].op;
        break;
      }
    }
    if (newest === null) return Promise.resolve();
    const key = opKey(newest);
    return this.#await(() => {
      for (const node of this.#nodes.values()) {
        if (!node.enabled || directionOf(node) === 'pull' || !isOpInScope(newest, scopesOf(node))) continue;
        if (!((node.acked?.[key] ?? 0) >= newest.seq)) return false;
      }
      return true;
    }, signal);
  }

  // The dialing side

  async start() {
    // Stopped with the dialing, started with it: a shared log's consumer left `stuck` is read again from here.
    if (this.#shared !== null) await this.#shared.start();
    if (this.#isStarted) return;
    if (typeof this.#options.connect !== 'function') {
      if (this.#shared !== null) return;
      throw new ArgumentError('sync.start() needs a connect(node) factory in the storage sync options');
    }
    this.#isStarted = true;
    for (const node of this.#nodes.values()) {
      if (node.enabled) this.#connect(node);
    }
    notify(this, this.#storage.logger, 'start');
  }

  // The storage closing: every feed this node hosts is woken and ends — a dialer sees its subscription end and dials
  // again elsewhere, never parked for good on a closed database it keeps alive — then the dialing stops as stop()
  // stops it. What the storage's close calls; stop() alone leaves the hosting as it is.
  async close() {
    this.#isClosing = true;
    // What this node serves of blobs ends here: an upload being kept, a download being read out.
    this.#hosting.abort(new SyncomError('The database is closing', { code: 'ALX_ERR_CLOSED' }));
    const wakers = [...this.#wakers];
    for (const wake of wakers) wake();
    try {
      await this.stop();
    } finally {
      await this.#within([...this.#serving]);
    }
  }

  // Resolves once every one of `work` settled, or STOP_WAIT went by: a transfer that was ended lets go of what it
  // held, and a stop waits for that — not for ever.
  async #within(work) {
    if (work.length === 0) return;
    let timer = null;
    const late = new Promise((resolve) => {
      timer = setTimeout(resolve, STOP_WAIT);
      timer.unref?.();
    });
    await Promise.race([Promise.allSettled(work), late]);
    clearTimeout(timer);
  }

  async stop() {
    this.#isStarted = false;
    this.#rejectWaiters(new SyncomError('Replication stopped before the wait was met', { code: 'ALX_ERR_CLOSED' }));
    // The transfers this node makes end with it: the passes that send bytes up, the fetches — a signal of their
    // own each run, so a start after this stop is another.
    const ended = this.#transfers.fetches();
    for (const peer of this.#peers.values()) ended.push(peer.sending);
    this.#dialing.abort(new SyncomError('Replication stopped', { code: 'ALX_ERR_CLOSED' }));
    this.#dialing = new AbortController();
    // A copy: a peer disconnected leaves the map as the loop goes.
    const urls = [...this.#peers.keys()];
    for (const url of urls) this.#disconnect(url);
    // Each step on its own: a shared log that fails to stop once kept the registry and the uploads unsaved. The
    // first failure is thrown once every step ran and `stop` was said.
    let failure = null;
    const step = async (run) => {
      try {
        await run();
      } catch (error) {
        failure ??= error;
      }
    };
    if (this.#shared !== null) await step(() => this.#shared.stop());
    await step(() => this.#within(ended));
    await step(() => this.#registry.drain());
    await step(() => this.#transfers.drain());
    notify(this, this.#storage.logger, 'stop');
    if (failure !== null) throw failure;
  }

  // A revocation taken in — this hub's own, or another hub's read from the shared log: the scopes held back from the
  // node from here on and every live session of it told, at once. Answers how many were news here.
  #takeBack(node, scopes) {
    const news = this.#revocations.hold(node, scopes);
    const taken = new Set(scopes);
    // A copy: a session that ends leaves the set.
    const sessions = [...(this.#sessions.get(node) ?? [])];
    for (let i = 0; i < sessions.length; i++) sessions[i].revoke(taken);
    return news;
  }

  /** A revocation another hub of the shared log made (src/sync/hubs/shared.js): folded here, never appended again. */
  async adoptRevocation(node, scopes) {
    if (this.#takeBack(node, scopes) > 0) {
      this.#otel.recordRevoke('shared');
      this.#storage.logger.info({ event: 'sync.revoke', node, scopes, via: 'shared' });
      notify(this, this.#storage.logger, 'revoke', { node, scopes, via: 'shared' });
    }
    // No news here, and yet perhaps not on the medium: it failed the time before.
    if (!this.#storage.readOnly) await this.#revocations.save(node);
  }

  /**
   * Hosting side: what users may have changed — a role taken, a team left: the unit's `scopes` is asked again now for
   * the sessions `where({ node, principal })` picks (every one without it), and from here on nothing goes by the
   * answer before. What a user may have no more is over at once: its feeds, its rooms, its peer told. On this hub: the
   * servers of an application are told by the transport (wrpc's `recheck`). Answers how many sessions were asked.
   */
  reauthorize(where = null) {
    if (where !== null && typeof where !== 'function') {
      throw new ArgumentError('reauthorize(where): a function ({ node, principal }) => boolean');
    }
    // Every one picked before one is asked: a `where` that throws changed nothing.
    const picked = [];
    const greeted = [];
    for (const greeting of this.#greetings) {
      const { node, principal } = greeting;
      if (where === null || where({ node, principal }) === true) greeted.push(greeting);
    }
    for (const held of this.#sessions.values()) {
      for (const session of held) {
        const { node, principal } = session.state;
        if (where === null || where({ node, principal }) === true) picked.push(session);
      }
    }
    for (let i = 0; i < greeted.length; i++) greeted[i].isStale = true;
    let asked = 0;
    for (let i = 0; i < picked.length; i++) if (picked[i].touch()) asked++;
    return asked;
  }

  /**
   * Hosting side: a node nobody's again (`unit({ nodes: 'bind' })`): the next user that greets as it has it — a device
   * handed on, a database moved to another account. Resolves to whether it was somebody's.
   */
  async release(node) {
    if (typeof node !== 'string' || node.length === 0) throw new ArgumentError('release(node): node must be a string');
    this.#checkWrites('release the node');
    return this.#bindings.release(node);
  }

  // What a hub keeps of a node goes to its medium: one that cannot write says so, not nothing.
  #checkWrites(what) {
    if (!this.#storage.readOnly) return;
    const { path } = this.#storage;
    const message = `Database at ${path} is read-only: ${what} on a hub that writes`;
    throw new SyncomError(message, { code: 'ALX_ERR_READ_ONLY', path, lease: this.#storage.stats().lock !== null });
  }

  /**
   * What this hub keeps of the nodes — what was taken back from them, whose they are — in pages of `size` rows, for a
   * hub that asks (src/sync/hubs/shared.js): `{ tables: { revoked, nodes }, isLast }`, one page at least.
   */
  async *tables(size) {
    let tables = { revoked: [], nodes: [] };
    let count = 0;
    const kept = { revoked: this.#revocations, nodes: this.#bindings };
    for (const name of Object.keys(kept)) {
      for await (const row of kept[name].rows()) {
        tables[name].push(row);
        if (++count < size) continue;
        yield { tables, isLast: false };
        tables = { revoked: [], nodes: [] };
        count = 0;
      }
    }
    yield { tables, isLast: true };
  }

  /** Whose a node is as another hub of the shared log says it (src/sync/hubs/shared.js): a hub that writes keeps it too. */
  async adoptBinding(row) {
    if (!this.#storage.readOnly) this.#endOthers(row.node, await this.#bindings.adopt(row));
  }

  // A node its user's from now on: what another greeted as it before — its user until a release, or one that came
  // second at another hub — is over. Nobody's, whoever has it open goes on until it greets again.
  #endOthers(node, owner) {
    if (owner === null) return;
    const sessions = [...(this.#sessions.get(node) ?? [])];
    for (let i = 0; i < sessions.length; i++) {
      const { principalId } = sessions[i].state;
      if (principalId !== null && principalId !== owner) sessions[i].end('claimed');
    }
  }

  /**
   * Bytes a follower of this database kept in the engine's store — a peer's upload, told through the shared log's
   * inbox (src/sync/hubs/shared.js): sent on to the hosts this hub dials, which waited for them.
   */
  adoptBlob(digest) {
    if (isDigest(digest)) this.#transfers.blobLanded(digest);
  }

  // The sessions nobody can tell the rights of now: nothing goes by them until somebody can.
  #undecided() {
    let count = 0;
    for (const held of this.#sessions.values()) for (const { state } of held) if (state.isUndecided) count++;
    return count;
  }

  /** Hosting side: the peers greeted here with a live session, and how many connections each holds. */
  sessions() {
    const out = [];
    for (const pair of this.#sessions) {
      const node = pair[0];
      const held = pair[1];
      // Whose they are: the ids of the principals behind them, where the transport knows its callers.
      const principals = new Set();
      let undecided = 0;
      for (const { state } of held) {
        if (state.principalId !== null) principals.add(state.principalId);
        if (state.isUndecided) undecided++;
      }
      const session = { node, connections: held.size };
      if (principals.size > 0) session.principals = [...principals];
      // Of these connections, the ones nobody can tell the rights of now.
      if (undecided > 0) session.undecided = undecided;
      out.push(session);
    }
    return out;
  }

  /**
   * Pushes whatever the connected peers lack right now, and opens the feeds that are closed — one the host refused for
   * a while, or whose user signs in again —, a hello said first; resolves when done.
   */
  async sync(url) {
    // An enabled node whose dial failed has no peer: it is dialled again.
    if (this.#isStarted) {
      for (const node of this.#nodes.values()) {
        if (node.enabled && (url === undefined || node.url === url)) this.#connect(node);
      }
    }
    const peers = peersAt(this.#peers, url);
    const results = [];
    for (const peer of peers) {
      let pushed = 0;
      if (this.#isUnheard(peer)) pushed += (await this.#handshake(peer, { resubscribe: true })) ?? 0;
      if (!peer.remote) continue;
      pushed += await this.#catchUp(peer, 'manual');
      // And the bytes that failed to go up are tried now, whatever they have waited.
      this.#transfers.resume(peer, true);
      results.push({ url: peer.node.url, pushed });
    }
    return results;
  }

  // A peer on a link that stands whose hello did not go through, or whose feed is closed, with nothing under way that
  // opens it.
  #isUnheard(peer) {
    if (peer.link === null || !peer.connected || peer.closed || peer.bootstrapping) return false;
    return peer.remote === null || (directionOf(peer.node) !== 'push' && !peer.subscription);
  }

  /** Ops queued for peers, over every dialed peer — what the outbox gauge reads. */
  pendingOps() {
    let total = 0;
    for (const peer of this.#peers.values()) total += peer.outbox.length;
    return total;
  }

  /** Live view of every dialed peer. */
  peers() {
    const out = [];
    for (const peer of this.#peers.values()) {
      out.push({
        url: peer.node.url,
        node: peer.remote?.id ?? null,
        connected: peer.connected,
        subscribed: Boolean(peer.subscription),
        cursor: peer.node.cursor,
        lastSync: peer.node.lastSync,
        pending: peer.outbox.length + (peer.inflight || peer.uploading > 0 || peer.owed > 0 ? 1 : 0),
        // The attachments this node still owes the peer the bytes of: all of them, those whose bytes this node
        // lacks itself, those whose upload failed.
        uploads: this.#transfers.counts(peer),
        // URLs are asked of it for a blob's bytes (`sync.direct`): false without the option, and from a URL of its
        // that failed until its next hello.
        direct: this.#transfers.asksDirect(peer),
        behind: peer.behind,
        stuck: peer.stuck,
        terminal: peer.terminal,
        lastError: peer.lastError,
        gaps: this.#gapsOf(peer),
        direction: directionOf(peer.node),
        // The scopes its last hello granted, where they are less than this node asks for; null where it has them all.
        granted: peer.node.granted ?? null,
        caughtUp: peer.caughtUp,
        bootstrapping: peer.bootstrapping,
      });
    }
    return out;
  }

  /** Hosting side: every peer with a live `changes` feed on this node. */
  hosted() {
    const out = [];
    for (const feed of this.#feeds) out.push({ ...feed, scopes: feed.scopes === null ? null : [...feed.scopes] });
    return out;
  }

  #connect(node) {
    if (this.#peers.has(node.url) && !this.#peers.get(node.url).failed) return;
    const peer = {
      node,
      // What the application sees as `via` on a change, an apply, a hook:
      // the peer by url and node id, never the link.
      ref: { url: node.url, node: null },
      lastError: null,
      link: null,
      remote: null,
      connected: false,
      subscription: null,
      outbox: [],
      // Every push to this peer runs on this chain (see #serializePush);
      // `inflight` is what peers() shows while one runs.
      pushing: Promise.resolve(),
      inflight: false,
      // The bytes this node owes the peer go up on a chain of their own, beside the pushes (`uploadSoon`,
      // src/sync/blobs/transfers.js);
      // `uploading` counts the passes that run or wait — what `awaitInSync` and `peers()` see.
      sending: Promise.resolve(),
      uploading: 0,
      // A pass waits to start (one at most), and what the last one left OWED: the uploads that failed and are to be
      // tried again — how many, and the soonest any may be (a stamp; 0: none). While any is owed this node is not
      // in sync with the peer, as while it is `behind`.
      passQueued: false,
      owed: 0,
      owedAt: 0,
      // How many uploads go to this peer at once (set at every hello; cut to one by a host that carries fewer).
      slots: 1,
      flushQueued: false,
      // The attachments this node pushed the registers of and the host may lack the bytes of, by digest (the record
      // and the name that named it, `waiting` while this node lacks the bytes): uploaded after a push (`#upload` there), or
      // once the bytes land here (`blobLanded`). The node's, kept on disk (src/sync/blobs/uploads.js): a peer dialed again —
      // a reconnect, a restart — takes up what the one before left.
      uploads: this.#transfers.of(node.url),
      // The host said "not yet" to one of them (a hub that forwarded the register): asked again at its next lull.
      deferred: false,
      // A URL this host answered did not give or take the bytes (src/sync/blobs/direct.js): none is asked of it again
      // until the next hello — the bytes go over the link.
      direct: true,
      // A relay that failed: what the host lacks is pushed from the vector
      // at the next sign of life on the link (see #recover), backed off by
      // timestamp after a failed recovery.
      behind: false,
      recovering: false,
      recoverAfter: 0,
      backoff: 0,
      rehellos: 0,
      bootstrapping: false,
      handshaking: null,
      closed: false,
      handlers: null,
      // Inbound pages run one after another; `feed` numbers the
      // subscription they came on, so pages of a closed one are dropped.
      inbound: Promise.resolve(),
      feed: 0,
      failures: 0,
      stuck: false,
      // The dial itself failed — no link: the next sync() dials again.
      failed: false,
      // The host refused this node's feed for good — 403 (NOT_SERVED, UNPROVEN, SCOPES), a handshake loop, a stuck
      // feed, a kinds mismatch: nothing of it is waited for (`#peerOf`), until a hello succeeds again.
      terminal: false,
      // Streams of this node's own the host claimed more of at the last
      // hello, without proof: nothing of them goes to it (see #rewind).
      rewound: null,
      // Whose presence this host said, by scope: what goes when this node hears of the scope no more (`#leftRooms`).
      heard: new Map(),
      // The streams a gap was told of since the last hello (`#gapped`).
      toldGaps: new Set(),
      // The streams the host was pushed ops of past what it holds of them, and took none (`#gapsOf`; what came down its
      // feed so is the registry entry's).
      pushGaps: {},
      // The streams this node's word on was said again to the host since the last hello (`#sayAgain`).
      saidAgain: new Set(),
      // An op landed while the peer was behind, since the recovery under way picked what it pushes (`#catchUp`).
      hasMissed: false,
      // Whether the ops of other nodes this host takes none of were told of since the last hello (`#unrelayed`).
      toldUnrelayed: false,
      // The streams of joined states left out of the last push by the vector: the host has them (src/sync/outbound.js).
      covered: null,
      // The host's feed read to its end since the last page with ops (its idle page), and whether this link
      // was ever in sync — what `awaitInSync` and `awaitInitialReplication` wait for.
      caughtUp: false,
      initial: false,
    };
    this.#peers.set(node.url, peer);
    Promise.resolve()
      // beforeConnect sees a copy of the registry entry; `false` leaves the
      // node registered but not dialled — no peer, no error.
      .then(() => runHook(this.#hooks, 'beforeConnect', { ...node }))
      .then((verdict) => {
        if (verdict !== false) return this.#options.connect(node);
        if (this.#peers.get(node.url) === peer) this.#peers.delete(node.url);
        return NOT_DIALLED;
      })
      .then((link) => {
        if (link === NOT_DIALLED) return;
        if (peer.closed) return void link?.close?.();
        if (!isSyncLink(link)) {
          throw new ArgumentError('connect(node) must return a SyncLink (call/subscribe/on/off/close)');
        }
        peer.link = link;
        peer.handlers = {
          // A host's presence event: its own, or what it relays of its
          // room — the host checked who said what, a signature says the rest.
          'syncom/presence': (update) => {
            noteHeard(peer.heard, update);
            this.receivePresence(update, null).catch((error) => {
              this.#storage.logger.warn({ event: 'sync.presence.receive', url: peer.node.url, err: error });
            });
          },
          // The transport's word that the host took this node out of rooms: its identity there is over (wrpc). Once
          // it has a new one a hello joins them again; until then nothing is heard of who is in them.
          'rooms-left': (left) => this.#leftRooms(peer, scopesOfRooms(left?.rooms)),
          // The host took scopes back: what it granted shrinks, what it held of them is forgotten here.
          'syncom/revoke': (event) => {
            // For now, not for good: the user behind this node may have less than it did. What it has is a hello's to say.
            if (event?.durable === false) return void this.#greetAgain(peer);
            this.#revoked(peer, event?.scopes).catch((error) => this.#fail(peer, error));
          },
          open: () => {
            peer.connected = true;
          },
          close: () => {
            peer.connected = false;
            // Let go of, not only forgotten: the link would restore it as the connection comes back — and a client that
            // retries, after every refusal — beside the feed opened behind the hello, and the host would serve both.
            peer.subscription?.unsubscribe?.();
            peer.subscription = null;
            peer.caughtUp = false;
            notify(this, this.#storage.logger, 'peer', { url: node.url, connected: false });
          },
          reconnect: () => {
            peer.connected = true;
            notify(this, this.#storage.logger, 'peer', { url: node.url, connected: true, reconnected: true });
            // Greeted anew — the host may know nothing of this node on a new connection — then what it lacks pushed
            // and the feed opened from the cursor saved: the one before the drop was let go of at `close`.
            this.#handshake(peer, { resubscribe: !peer.subscription }).catch((error) => this.#fail(peer, error));
          },
        };
        const events = Object.keys(peer.handlers);
        for (let i = 0; i < events.length; i++) link.on(events[i], peer.handlers[events[i]]);
        peer.connected = true;
        notify(this, this.#storage.logger, 'connect', { url: node.url });
        return this.#handshake(peer, { resubscribe: true });
      })
      .catch((error) => {
        // No link came of it: peers() still shows the node and its error,
        // and the next sync() dials it again — and whoever waits on the node waits no more.
        if (peer.link === null) peer.failed = true;
        this.#fail(peer, error);
        this.#settle();
      });
  }

  // The host refused the feed for good: the peer is not waited for until a hello succeeds again.
  #terminal(peer) {
    peer.terminal = true;
    this.#settle();
  }

  #disconnect(url) {
    const peer = this.#peers.get(url);
    if (!peer) return;
    peer.closed = true;
    this.#peers.delete(url);
    this.#settle();
    if (peer.link) {
      if (peer.handlers) {
        const events = Object.keys(peer.handlers);
        for (let i = 0; i < events.length; i++) peer.link.off(events[i], peer.handlers[events[i]]);
      }
      peer.subscription?.unsubscribe?.();
      try {
        peer.link.close();
      } catch {
        // A link already gone is what close() was for.
      }
    }
  }

  #fail(peer, error) {
    if (peer.closed) return;
    // What failed may be any thrown value, a symbol too: String() names it where a template would throw.
    peer.lastError = { code: error?.code ?? null, message: error?.message ?? String(error), at: Date.now() };
    this.#storage.logger.warn({ event: 'sync.error', url: peer.node.url, err: error });
    // Nobody to the host any more — signed out, a token run out that the link could not renew — whichever call heard it.
    if (error?.code === 401 && !peer.terminal) this.#terminal(peer);
    notify(this, this.#storage.logger, 'error', this.#told(error, peer.node.url));
  }

  // What the `error` event hands on, with the peer's url (docs/reference/events.md): an error as the link or the
  // application's `connect()` delivered it, its `code` a host's numeric one, takes `url` as a field — the one place
  // a field is laid on an error after it was made, on purpose (CLAUDE.md). A value that is no Error, or one that
  // takes no field (frozen), is wrapped with it as the cause: `Object.assign` threw on it once, inside a catch nobody
  // heard.
  #told(error, url) {
    if (error instanceof Error && Object.isExtensible(error)) {
      if (error.url === undefined) error.url = url;
      return error;
    }
    const message = `The sync with ${url} failed: ${error?.message ?? String(error)}`;
    return new SyncomError(message, { code: 'ALX_ERR_SYNC_FAILED', url, cause: error });
  }

  // Of the streams a host said a push was past: those this log cannot give it the next op of — what it holds of them it
  // joined as state. The others it has, and the next push by the vector carries them.
  #beyond(gapped) {
    const streams = {};
    if (!isPlainObject(gapped)) return streams;
    for (const key of Object.keys(gapped)) {
      const { held, offered } = gapped[key] ?? {};
      if (key === '__proto__' || !Number.isSafeInteger(held) || !Number.isSafeInteger(offered)) continue;
      if (this.#storage.log.fingerprintOf(key, held + 1) === undefined) streams[key] = { held, offered };
    }
    return streams;
  }

  // The words this node gave of `beyond` — its own `advance` ops that cover any of those streams past what the host
  // holds — each stream asked for once a hello.
  #wordsOn(peer, beyond) {
    const keys = [];
    for (const key of Object.keys(beyond)) {
      if (peer.saidAgain.has(key)) continue;
      peer.saidAgain.add(key);
      keys.push(key);
    }
    const words = [];
    if (keys.length === 0) return words;
    for (const entry of this.#storage.log.streams()) {
      const list = entry[1];
      if (list[entry[2]].op.origin !== this.#storage.nodeId) continue;
      for (let i = entry[2]; i < list.length; i++) {
        const { op } = list[i];
        if (op.type !== 'advance') continue;
        for (let k = 0; k < keys.length; k++) {
          if (seqAt(op.vector, keys[k]) <= beyond[keys[k]].held) continue;
          words.push(op);
          break;
        }
      }
    }
    return words;
  }

  // This node's word on the streams a host is behind on, said again — the SAME ops, never another: a host that took no
  // word from this node logged them and granted nothing, and one that names it since (`unit({ relays })`) was never
  // offered them again, since its vector counts them. A new word would cover what this node holds as ops its log let go
  // of, and the host never had. What the host takes of it leaves `beyond`; true where it took any.
  async #sayAgain(peer, beyond) {
    const words = this.#wordsOn(peer, beyond);
    // Nothing to say, nothing taken: a host that names the same gap for ever is pushed to no more for it.
    if (words.length === 0) return false;
    const pageSize = this.#options.pageSize ?? DEFAULT_PAGE_SIZE;
    for (let index = 0; index < words.length; index += pageSize) {
      const page = await this.#outgoing(peer, words.slice(index, index + pageSize));
      const answer = await peer.link.call('syncom/push', { ops: packOps(page) });
      if (answer?.vector) vectorMerge(peer.remote.vector, answer.vector);
    }
    let hasTaken = false;
    for (const key of Object.keys(beyond)) {
      if (seqAt(peer.remote.vector, key) <= beyond[key].held) continue;
      delete beyond[key];
      hasTaken = true;
    }
    return hasTaken;
  }

  // The streams a gap stands in still, by the way they went: those that have gone on since are let go of.
  #gapsOf(peer) {
    const { log } = this.#storage;
    return {
      pull: standing(peer.node.gaps ?? {}, (key) => log.seqOf(key)),
      push: standing(peer.pushGaps, (key) => (peer.remote === null ? 0 : seqAt(peer.remote.vector, key))),
    };
  }

  // Ops past what the receiver holds of their stream: it took none of them and will take none after them, so whoever
  // is on this side is told, once a stream and a hello. It was a line of the log alone, and the records behind it
  // were missing with nobody the wiser.
  #gapped(peer, direction, streams) {
    // Kept for `peers()` — what came down the feed with the registry entry: the cursor is past it, so nothing tells it
    // again after a restart.
    const kept = direction === 'pull' ? (peer.node.gaps ??= {}) : peer.pushGaps;
    let room = MAX_GAPS - Object.keys(kept).length;
    for (const key of Object.keys(streams ?? {})) {
      if (!Object.hasOwn(kept, key) && room-- <= 0) continue;
      kept[key] = streams[key];
    }
    const untold = untoldOf(streams, peer.toldGaps, (key) => `${direction} ${key}`);
    if (untold === null) return;
    const { url } = peer.node;
    const message =
      direction === 'pull'
        ? `${url} sent ops past what this node holds of their streams: they are not taken`
        : `${url} lacks ops this log cannot give it, and takes none of those streams: it has to read this node or their source, or name this node in unit({ relays }), and takes them at the next hello`;
    this.#fail(peer, new SyncomError(message, { code: 'ALX_ERR_GAP', direction, streams: untold }));
  }

  // The same schema version with another snapshot hash on the far side: not
  // a version difference (the lens handles those) but two builds of "the
  // same" schema that disagree. Reported, never refused — `authorize` sees
  // `hello.schema` for a host that wants to refuse.
  #drift(theirs, peer) {
    const mine = this.#storage.schemaInfo;
    if (!mine || !theirs || mine.version !== theirs.version) return;
    if (!mine.hash || !theirs.hash || mine.hash === theirs.hash) return;
    const logger = this.#storage.logger;
    logger.warn({ event: 'schema.drift', peer: peer.node, version: mine.version });
    notify(this.#storage, logger, 'schema', {
      kind: 'drift',
      peer,
      version: mine.version,
      hash: theirs.hash,
      local: mine.hash,
    });
  }

  // Single-flight: a reconnect and a refused restored subscription can both
  // ask for one in the same tick.
  #handshake(peer, options) {
    if (peer.handshaking) return peer.handshaking;
    peer.handshaking = this.#hello(peer, options).finally(() => {
      peer.handshaking = null;
    });
    return peer.handshaking;
  }

  // The hello itself. One the host cannot read, or takes from no node as it is set up (400), or from nobody signed in as
  // this client is (401, and the link renewed nothing), is refused again however often it is said: the peer is not
  // waited for until one succeeds.
  async #greeting(peer, hello) {
    try {
      return await peer.link.call('syncom/hello', hello);
    } catch (error) {
      if (error?.code === 400 || error?.code === 401) this.#terminal(peer);
      throw error;
    }
  }

  // Answers how many ops it pushed (nothing where it ended before).
  async #hello(peer, { resubscribe }) {
    const { node } = peer;
    const answer = await this.#greeting(peer, {
      node: this.#storage.nodeId,
      // What it holds of the scopes it asks for, and of its own streams: what the host proves past it (`proof`).
      vector: scopedVector(this.#storage.vector, node.scopes, this.#storage.nodeId),
      version: PROTOCOL,
      scopes: node.scopes,
      // Whether this node's ops say what scope they are in: a host that scopes its records takes none that cannot.
      scoped: typeof this.#options.scope === 'function',
      direction: directionOf(node),
      schema: schemaOf(this.#storage.schemaInfo),
      kinds: this.#storage.kinds,
    });
    if (peer.closed) return;
    if (!answer || typeof answer.node !== 'string') {
      throw new SyncomError(`Bad hello from ${node.url}`, { code: 'ALX_ERR_BAD_HELLO' });
    }
    if (answer.duplicate) {
      // A host may say it already dials us; one link is enough.
      return void this.#disconnect(node.url);
    }
    // A host reinstalled since we last spoke: its log speaks another epoch,
    // so our cursor is void and the subscription will say `bootstrap`.
    if (node.remote && node.remote.epoch !== answer.epoch) node.cursor = null;
    // The host asks for proof of this node's key before it takes or hands anything: the challenge signed, begun before
    // the peer is greeted, so a push or an upload — an op that lands, the bytes owed — waits for it on its chain.
    const proof = typeof answer.challenge === 'string' ? this.#proveFirst(peer, answer) : null;
    const schema = schemaOf(answer.schema);
    peer.remote = {
      id: answer.node,
      vector: answer.vector ?? {},
      epoch: answer.epoch,
      kinds: kindsOf(answer.kinds),
      // Whether it takes what other nodes made from this one: a host that knows its users does from its relays alone.
      takesRelayed: answer.relays !== false,
    };
    peer.toldUnrelayed = false;
    peer.ref.node = answer.node;
    // Greeted anew: what the host refused for good before is asked again, and a URL may be asked of it again.
    peer.terminal = false;
    peer.direct = true;
    this.#transfers.recheck(peer);
    const isKnown = node.remote !== null;
    node.remote = { id: answer.node, epoch: answer.epoch, schema };
    if (proof !== null) await proof;
    // Scopes the host took back since this node last greeted it.
    if (Array.isArray(answer.revoked) && answer.revoked.length > 0) await this.#revoked(peer, answer.revoked, false);
    const isWider = await this.#granted(peer, answer.granted, isKnown);
    // Before anything is pushed: a rewound node moves its streams past what
    // the host holds, then takes the host's state back in a bootstrap.
    const rewound = await this.#rewind(peer, answer);
    this.#ack(node, answer.vector, true);
    peer.undeliverable = false;
    peer.toldGaps.clear();
    peer.saidAgain.clear();
    await this.#saveNode(node);
    notify(this, this.#storage.logger, 'peer', { url: node.url, connected: true, node: answer.node, schema });
    this.#drift(schema, { url: node.url, node: answer.node });
    // Greeted: the host learns this node's presence, and relays it.
    this.#sendPresence(peer);
    const direction = directionOf(node);
    // A pull-only link carries nothing of this node's; a push-only one takes no feed and joins no snapshot.
    const shouldPull = direction !== 'push';
    let pushed = 0;
    if (direction !== 'pull') {
      try {
        pushed = await this.#catchUp(peer, 'handshake');
      } catch (error) {
        // Reported by the caller; what the host lacks waits for #recover. The
        // inbound half does not wait on it: the feed opens (but for a rewound
        // node, which bootstraps first), and its pages are the sign of life
        // the recovery pushes at.
        this.#fallBehind(peer, null);
        if (shouldPull && resubscribe && !rewound && !peer.subscription && !peer.closed) this.#subscribe(peer);
        throw error;
      }
    }
    if (!shouldPull) {
      // Pushed once: a push-only link has been in sync.
      peer.initial = true;
      this.#settle();
      return pushed;
    }
    // The state the lost ops made is in the host's: joined back, and the
    // bootstrap subscribes from where its first page was taken. So does a scope this node had not: the feed goes on from
    // the cursor, and what the scope held before is behind it.
    if (rewound || isWider) await this.#bootstrap(peer);
    if (resubscribe && !peer.subscription) this.#subscribe(peer);
    return pushed;
  }

  // The host holds more of this node's own streams than its log does: the
  // directory was restored from an older copy (or another instance runs
  // with its identity), and ops minted from here would reuse seqs the host
  // already has — dropped there as duplicates. Or the host says so and
  // lies: a stream moved on its word is a gap at every other peer, or past
  // a safe integer and malformed everywhere. So a stream moves past the
  // host's on proof alone — the op the host holds at the seq it claims,
  // this node's own and signed by its key (`answer.proof`, hosting.js) — or
  // under `sync.rewind: 'adopt'`. Reported either way, with what moved
  // (`adopted`); a stream that did not move goes to that host no more until
  // the next hello. Writes made since the restore and before this hello are
  // lost to the host. A proven op is also what the stream's next op chains
  // to (its fingerprint, the stream's head); a stream adopted without one
  // names no predecessor for it. True when something moved: the bootstrap
  // follows.
  async #rewind(peer, answer) {
    const { log } = this.#storage;
    const { vector } = answer;
    const local = {};
    let remote = null;
    peer.rewound = null;
    const keys = vector && typeof vector === 'object' ? Object.keys(vector) : [];
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const seq = vector[key];
      if (!this.#owns(key, seq)) continue;
      const held = log.seqOf(key);
      if (seq <= held) continue;
      (remote ??= {})[key] = seq;
      local[key] = held;
    }
    if (remote === null) return false;
    const { proven, proofs } = await this.#proven(remote, answer.proof);
    const taking = this.#options.rewind === 'adopt' ? remote : proven;
    let op = null;
    if (Object.keys(taking).length > 0) {
      op = await this.#storage[REWIND](taking, { via: peer.ref, from: peer.remote.id, proofs });
    }
    const adopted = op === null ? {} : { ...op.vector };
    const stays = Object.keys(remote);
    for (let i = 0; i < stays.length; i++) {
      if (!Object.hasOwn(adopted, stays[i])) (peer.rewound ??= new Set()).add(stays[i]);
    }
    const message = `${peer.node.url} holds more of this node's ops than its log: a restored copy, a second instance or a false claim`;
    this.#fail(peer, new SyncomError(message, { code: 'ALX_ERR_REWOUND', local, remote, adopted }));
    return op !== null;
  }

  // The host's challenge signed under this node's key — the key that is its id — and answered: without the
  // signing plugin there is nothing to sign with, and the host would refuse every call (ALX_ERR_UNPROVEN).
  // `#prove`, with the pushes and the uploads to the peer held behind it on their chains, whatever it ends in: sent
  // while it was under way — an op landed right after hello, a reconnect's outbox — they were refused 403 UNPROVEN.
  #proveFirst(peer, answer) {
    const proof = this.#prove(peer, answer);
    const settled = proof.catch(() => {});
    peer.pushing = peer.pushing.then(() => settled);
    peer.sending = peer.sending.then(() => settled);
    return proof;
  }

  async #prove(peer, answer) {
    const signer = this.#storage[SIGNER];
    if (signer === null) {
      const message = `${peer.node.url} asks for proof of this node's key, and this node has none (the signing plugin)`;
      throw new SyncomError(message, { code: 'ALX_ERR_UNPROVEN', url: peer.node.url, node: answer.node });
    }
    const sig = await signer.signMessage(proveMessage(answer.challenge, answer.node, this.#storage.nodeId));
    await peer.link.call('syncom/prove', { sig });
  }

  // What a hello granted (`answer.granted`: less than was asked, else nothing) against what this node had: what it has
  // no more goes as it does with a revoke, but for the registry — the scopes stay asked for. A node its host greets for
  // the first time loses nothing: what it wrote before is its own. True where it has a scope it had not.
  async #granted(peer, granted, isKnown) {
    const { node } = peer;
    const had = scopesOf(node);
    node.granted = undefined;
    if (Array.isArray(granted)) {
      node.granted = [];
      for (let i = 0; i < granted.length; i++) if (typeof granted[i] === 'string') node.granted.push(granted[i]);
    }
    if (!isKnown) return false;
    const has = scopesOf(node);
    const lost = new Set();
    // Of everything, a list is left: which scopes those were is what the records held here say.
    const isList = !has.includes(GLOBAL_SCOPE);
    const held = isList && had.includes(GLOBAL_SCOPE) ? await this.#heldIn() : null;
    const before = held === null ? had : held.keys();
    for (const scope of before) if (!isException(scope) && !isInScope(scope, has)) lost.add(scope);
    // Of everything, all but some.
    for (const scope of exceptionsOf(has)) if (isInScope(scope, had)) lost.add(scope);
    if (lost.size > 0) await this.#lose(peer, lost, { durable: false, held });
    for (let i = 0; i < has.length; i++) if (!isException(has[i]) && !isInScope(has[i], had)) return true;
    if (!isList && !had.includes(GLOBAL_SCOPE)) return true;
    // What was left out of everything, and is no more.
    for (const scope of exceptionsOf(had)) if (isInScope(scope, has)) return true;
    return false;
  }

  // The host took scopes back (`syncom/revoke`, or hello's `revoked`): the registry entry narrows and is saved,
  // `ALX_ERR_REVOKED` is reported, the `onRevoke` hook runs — without one, every record of those scopes is forgotten
  // here (never an op: the host would refuse it) — and the feed is opened again under the new grant.
  async #revoked(peer, scopes, resubscribe = true) {
    if (!Array.isArray(scopes) || scopes.length === 0 || peer.closed) return;
    const { node } = peer;
    const taken = new Set();
    for (let i = 0; i < scopes.length; i++) {
      if (typeof scopes[i] === 'string' && !isException(scopes[i])) taken.add(scopes[i]);
    }
    const { kept, gone } = lessOf(scopesOf(node), taken);
    // It asks for them no more. A node that asks for everything goes on asking: what it lives by is all but these.
    if (!node.scopes.includes(GLOBAL_SCOPE) || taken.has(GLOBAL_SCOPE)) node.scopes = lessOf(node.scopes, taken).kept;
    else node.granted = kept;
    if (node.granted !== undefined) node.granted = kept;
    await this.#saveNode(node);
    // Said again, as every hello of a node that asks for everything says it: nothing more goes.
    if (gone.length === 0) return;
    await this.#lose(peer, new Set(gone), { durable: true });
    if (resubscribe && !peer.closed && peer.connected && directionOf(node) !== 'push') {
      peer.subscription?.unsubscribe?.();
      peer.subscription = null;
      this.#subscribe(peer);
    }
  }

  // Scopes this node has no more, for good (`durable`) or as far as its user goes: reported, and their records handed
  // to the `onRevoke` hook — without one, forgotten.
  async #lose(peer, taken, { durable, held = null }) {
    this.#leftRooms(peer, taken);
    const { url } = peer.node;
    const node = peer.remote?.id ?? null;
    const scopes = [...taken];
    const message = `${url} ${durable ? 'took back' : 'grants this node’s user no more'} the scopes ${scopes.join(', ')}`;
    this.#fail(peer, new SyncomError(message, { code: 'ALX_ERR_REVOKED', scopes, node, durable }));
    if (this.#hooks.onRevoke !== null) await runHook(this.#hooks, 'onRevoke', { url, node, scopes, durable });
    else await this.#forgetScopes(taken, held ?? (await this.#heldIn(taken)));
  }

  // The records held here by the scope each is in, but for the global one — of `names` alone where given — a Map of
  // scope to sids.
  async #heldIn(names = null) {
    const held = new Map();
    const storage = this.#storage;
    if (typeof this.#options.scope !== 'function') return held;
    const sids = await storage.list();
    for (let i = 0; i < sids.length; i += FORGET_PAGE) {
      const scopes = await storage[SOURCE].scopesOf(sids.slice(i, i + FORGET_PAGE));
      for (let k = 0; k < scopes.length; k++) {
        const sid = scopes[k][0];
        const scope = scopes[k][1];
        if (scope === GLOBAL_SCOPE || (names !== null && !names.has(scope))) continue;
        const list = held.get(scope);
        if (list === undefined) held.set(scope, [sid]);
        else list.push(sid);
      }
    }
    return held;
  }

  // Every record of the scopes taken back, forgotten here.
  async #forgetScopes(taken, held) {
    for (const scope of taken) {
      const sids = held.get(scope) ?? [];
      for (let i = 0; i < sids.length; i += FORGET_PAGE) {
        await this.#storage[SOURCE].forget(sids.slice(i, i + FORGET_PAGE));
      }
    }
  }

  // Of a host's claims on this node's own streams, the ones its hello
  // proves: the op it holds at the seq it claims, this node's own (origin,
  // stream, seq) and signed by this node's key — what no host can make —
  // and the ops themselves (`proofs`), what the streams chain on from.
  // Nothing is proven without the signing plugin: the key is the proof.
  async #proven(remote, proof) {
    const identity = this.#storage[SIGNER];
    const proven = {};
    const proofs = [];
    if (!identity || !Array.isArray(proof)) return { proven, proofs };
    const ops = unpackOps(proof);
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      if (!isWellFormed(op) || op.origin !== this.#storage.nodeId || op.sig === undefined) continue;
      const key = opKey(op);
      if (!Object.hasOwn(remote, key) || remote[key] !== op.seq) continue;
      try {
        if ((await identity.verify(op, 'require')) !== VERDICT.OK) continue;
        proven[key] = op.seq;
        proofs.push(op);
      } catch {
        // A proof that cannot be checked proves nothing.
      }
    }
    return { proven, proofs };
  }

  // Every push to a peer — handshake, manual, relay, recovery — runs on one
  // chain: two never overlap, so the vector a push answers with is always
  // the latest and no op is in flight twice.
  #serializePush(peer, task) {
    const run = peer.pushing.then(async () => {
      peer.inflight = true;
      try {
        return await task();
      } finally {
        peer.inflight = false;
        this.#settle();
      }
    });
    peer.pushing = run.catch(() => {});
    return run;
  }

  // A push that failed, or an outbox that overflowed: the peer is `behind`,
  // and what it lacks is recomputed from the vector at the next sign of life
  // on the link (see #recover) — not on a timer, which is the link's business.
  #fallBehind(peer, error) {
    if (peer.closed) return;
    peer.behind = true;
    // A link that pushes alone has no feed to hear it by: its hello catches the host up.
    if (directionOf(peer.node) === 'push' && this.#isForgotten(peer, error)) return;
    // Jittered (±25 %): peers that failed together recover apart. A stamp, never a timer.
    peer.recoverAfter = Date.now() + peer.backoff * (0.75 + Math.random() / 2);
    peer.backoff = peer.backoff === 0 ? RECOVER_BACKOFF : Math.min(peer.backoff * 2, MAX_RECOVER_BACKOFF);
    if (error) this.#fail(peer, error);
  }

  // A page received from the peer, or an op to relay to it: if it is behind,
  // catch it up the way a handshake does — one recovery at a time, `behind`
  // cleared only once it went through, backed off after one that failed.
  #recover(peer) {
    if (!peer.behind || peer.recovering || !peer.connected || !peer.remote) return;
    if (Date.now() < peer.recoverAfter) return;
    peer.recovering = true;
    this.#catchUp(peer, 'recover').then(
      () => {
        peer.recovering = false;
        return void this.#settle();
      },
      (error) => {
        peer.recovering = false;
        this.#fallBehind(peer, error);
      },
    );
  }

  // Pushes by the vector until nothing landed while one ran, and the peer is behind no more. An op written while a peer
  // was caught up was neither in the push, which had picked its ops, nor queued, the peer being behind: in sync by every
  // count, the host lacked it until the next hello. Answers how many ops went.
  async #catchUp(peer, reason) {
    let pushed = 0;
    do {
      peer.hasMissed = false;
      pushed += await this.#push(peer, reason);
    } while (peer.hasMissed && peer.connected && !peer.closed);
    peer.behind = false;
    return pushed;
  }

  #push(peer, reason) {
    if (directionOf(peer.node) === 'pull') return Promise.resolve(0);
    return this.#serializePush(peer, () => this.#pushFromLog(peer, reason));
  }

  // Everything in our log the host has not seen, by its vector — ops of its
  // own origin excluded (it has those by definition); src/sync/outbound.js picks
  // them, as a branch merge does. A host that is behind what we still
  // retain cannot be caught up from here; it will bootstrap from a node
  // that dials it, or we from it.
  async #pushFromLog(peer, reason) {
    const { ops, first, covered, unrelayed } = outbound(this.#storage.log, {
      exclude: peer.remote.id,
      vector: peer.remote.vector,
      scopes: scopesOf(peer.node),
      own: this.#storage.nodeId,
      isOwnAlone: !peer.remote.takesRelayed,
    });
    if (unrelayed > 0) this.#unrelayed(peer, unrelayed);
    // A state the host has already is as good as pushed: nothing waits for it, this log's retention among them.
    peer.covered = covered;
    this.#ack(peer.node, covered);
    const missing = this.#lost(peer, first);
    const { rewound } = peer;
    if (missing === null && rewound === null) return this.#send(peer, ops, reason);
    const sending = [];
    for (let i = 0; i < ops.length; i++) {
      const key = opKey(ops[i]);
      if (missing !== null && Object.hasOwn(missing, key)) continue;
      if (rewound !== null && rewound.has(key)) continue;
      sending.push(ops[i]);
    }
    return this.#send(peer, sending, reason);
  }

  // Ops of other nodes the host lacks and takes from none but them, or a node it names as a relay: they stay here. Told
  // once a hello — a hub that dials another as a user would else pass nothing of its clients on, and say nothing.
  #unrelayed(peer, count) {
    if (peer.toldUnrelayed) return;
    peer.toldUnrelayed = true;
    const { url } = peer.node;
    const message = `${url} takes from this node its own ops alone: ${count} of other nodes stay here (name it in the host's unit({ relays }) to have them)`;
    this.#fail(peer, new SyncomError(message, { code: 'ALX_ERR_NOT_RELAYED', count, node: peer.remote.id }));
  }

  // Our own streams the host cannot be caught up on from this log (null
  // when none): what it holds stops short of the first op retained here.
  // Reported once per hello; their ops stay unsent — every one would be a
  // gap at the host.
  #lost(peer, first) {
    const missing = unreachable(first, peer.remote.vector);
    if (Object.keys(missing).length === 0) return null;
    if (!peer.undeliverable) {
      peer.undeliverable = true;
      const message = `${peer.node.url} lacks ops of this node that its log no longer holds`;
      this.#fail(peer, new SyncomError(message, { code: 'ALX_ERR_UNDELIVERABLE', missing }));
      // Told: a later write of such a stream, relayed, is the same gap and no other news.
      for (const key of Object.keys(missing)) peer.toldGaps.add(`push ${key}`);
    }
    return missing;
  }

  // One span per push, whatever its page count: with wrpc underneath, the
  // `syncom/push` client span of every page nests under it, and the server
  // span on the far side under that — the link carries the context.
  // `reason` says what caused it: a handshake, a manual sync(), a relay of
  // ops that just landed, or a recovery push after a failed one.
  async #send(peer, ops, reason) {
    const otel = this.#otel;
    if (!otel.enabled || ops.length === 0) return this.#sendPages(peer, ops);
    const attributes = {
      'syncom.push.reason': reason,
      'syncom.ops.count': ops.length,
      'syncom.peer.url': peer.node.url,
      'syncom.peer.node': peer.remote.id,
    };
    const pages = Math.ceil(ops.length / (this.#options.pageSize ?? DEFAULT_PAGE_SIZE));
    let result = 'error';
    try {
      const sent = await traced(
        otel,
        'syncom.push',
        attributes,
        () => this.#sendPages(peer, ops),
        () => ({
          'syncom.pages': pages,
        }),
      );
      result = 'ok';
      return sent;
    } finally {
      otel.recordPush(reason, result, ops.length);
    }
  }

  async #sendPages(peer, ops) {
    const pageSize = this.#options.pageSize ?? DEFAULT_PAGE_SIZE;
    let sent = 0;
    let isWhole = true;
    let beyond = null;
    for (let index = 0; index < ops.length; index += pageSize) {
      const page = await this.#outgoing(peer, ops.slice(index, index + pageSize));
      // What the page names is owed the host from the moment it may have the page — noted, and on disk, BEFORE the
      // call: an answer lost with the link is no register forgotten.
      const noted = this.#transfers.noteUploads(peer, page);
      if (noted.length > 0) await this.#transfers.noted();
      const answer = await peer.link.call('syncom/push', { ops: packOps(page) });
      // The host answers with the keys the page touched; merged, never replaced.
      if (answer?.vector) {
        vectorMerge(peer.remote.vector, answer.vector);
        this.#ack(peer.node, answer.vector);
      }
      if (answer?.gaps > 0) {
        // Ops the host could not take in order: it lacks earlier ones of
        // their streams, which this page did not carry.
        this.#storage.logger.warn({ event: 'sync.push.gaps', url: peer.node.url, gaps: answer.gaps });
        beyond = Object.assign(this.#beyond(answer.gapped), beyond);
        isWhole = false;
      }
      if (Array.isArray(answer?.refused) && answer.refused.length > 0) {
        await this.#refused(peer, answer.refused, answer.records, { left: answer.left });
      }
      this.#transfers.pushed(peer, noted, answer);
      sent += page.length;
    }
    // Every page answered, none with a gap: what was noted for this peer before — a push whose answer was lost, a
    // process that ended first — names registers the host holds now.
    if (isWhole) this.#transfers.confirm(peer);
    // The bytes of the attachments the pages named, behind them: the host names them now. A handshake's push, empty
    // or not, takes up what waits — what a transport's failure left, what a restart found on disk. On a chain of
    // their own: the push is done here, and the next one does not wait for the bytes.
    this.#transfers.uploadSoon(peer);
    if (beyond !== null) {
      const hasTaken = await this.#sayAgain(peer, beyond);
      this.#gapped(peer, 'push', beyond);
      // The host has this node's word for them now: what it refused a moment ago is its to take.
      if (hasTaken) sent += await this.#pushFromLog(peer, 'recover');
    }
    peer.backoff = 0;
    // A push taken is what ends a run of 428s where no feed's page does.
    if (sent > 0 && directionOf(peer.node) === 'push') peer.rehellos = 0;
    if (sent > 0 && !peer.closed) {
      peer.node.lastSync = Date.now();
      await this.#saveNode(peer.node);
      notify(this, this.#storage.logger, 'sync', { url: peer.node.url, pushed: sent });
    }
    return sent;
  }

  // A page as it goes out: every op `beforeSend` says no to goes as a scrub leaves it — a copy, the log's op
  // untouched — the header alone, withheld: a no-op where it lands (a purge too) and no gap in its stream.
  #outgoing(peer, page) {
    return this.sendable(page, peer.ref);
  }

  /**
   * The ops as they may go to the peer `ref` names — the dialer's push, and a hosted feed's page (src/sync/hosting.js):
   * every op `beforeSend` says no to as a scrub leaves it, a copy; the log's op untouched. The page itself without the hook.
   */
  async sendable(ops, ref) {
    if (this.#hooks.beforeSend === null) return ops;
    const out = [];
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      const verdict = await runHook(this.#hooks, 'beforeSend', { op, peer: ref });
      if (verdict !== false) {
        out.push(op);
        continue;
      }
      const copy = { ...op };
      withholdOp(copy);
      out.push(copy);
    }
    return out;
  }

  // Ops the host refused — its `authorizeWrite` (`reason: 'rule'`), another author than the user behind a node
  // (`'actor'`), a record outside this node's scopes there or in another now (`'scope'`), a schema version it will not
  // wait for (`'ahead'`): undone here where the host hands over the record (`#undoRefused`), and reported
  // (ALX_ERR_WRITE_REFUSED) with the op as it was. `isTold`: heard on its feed, not in the answer to a push — what a
  // host of ITS refused, or its writer of a push a hub forwarded; another node's op is no error of this one then.
  // `left` names the records an answer had no room for: the feed brings them, where this node has one, and says it then.
  async #refused(peer, refused, records, { isTold = false, left = [] } = {}) {
    const { url } = peer.node;
    const scopes = scopesOf(peer.node);
    const later = new Set(directionOf(peer.node) !== 'push' && Array.isArray(left) ? left : []);
    const heard = [];
    for (let i = 0; i < refused.length; i++) {
      if (!isPlainObject(refused[i]) || later.has(refused[i].sid)) continue;
      if (isInScope(refused[i].scope ?? GLOBAL_SCOPE, scopes)) heard.push(refused[i]);
    }
    // A host with fewer kinds holds the record without those fields: made of its, this node's would lose them.
    const isWhole = this.#kindsLacked(peer).length === 0;
    const { news, failure } = await this.#undoRefused(heard, records, { isWhole, isTold, via: peer.ref, url });
    for (let i = 0; i < news.length; i++) {
      if (news[i].isOwn || !isTold) this.#fail(peer, writeRefused(url, news[i]));
    }
    // The page comes again: passed over, nobody would say it a second time. (An answer to a push is said by the feed.)
    if (isTold && failure !== null) throw failure;
  }

  /** What another hub of the shared log undid, or refused of a client's (src/sync/hubs/shared.js): undone here too. */
  async adoptRefused({ node, refused, records }) {
    if (this.#storage.readOnly) return;
    const via = { url: null, node, shared: true };
    const options = { isWhole: true, isTold: true, via, url: null };
    const { news, failure } = await this.#undoRefused(refused, records, options);
    for (let i = 0; i < news.length; i++) {
      if (news[i].isOwn) notify(this, this.#storage.logger, 'error', writeRefused(`The hub ${node}`, news[i]));
    }
    // The entry is taken again (src/sync/hubs/shared.js).
    if (failure !== null) throw failure;
  }

  // The refused ops this node has applied, taken out of its records: applied nowhere behind the host that refused them,
  // they go here too, withheld in this log as in that one's, and no op is made of it (src/remake.js says why none would
  // do). What the host accepted since stands, and so does what this node wrote since. A record that did not come — it
  // is not this node's to read — leaves the op standing here, and so does a purge refused: what it took is gone. Who
  // had the op from this node hears of it by its feed. Answers each op that was news: `{ refusal, op, record, isOwn,
  // isUndone }`, and the failure of a medium that did not take one, null for none: what is to be told again of it is
  // no news yet.
  // One at a time: the answer to a push and the feed say the same of one op at once, and the second is to find it undone.
  #undoRefused(refused, records, options) {
    const run = this.#undoing.then(() => this.#undoAll(refused, records, options));
    this.#undoing = run.catch(() => {});
    return run;
  }

  async #undoAll(refused, records, { isWhole, isTold, via, url }) {
    const { nodeId, log } = this.#storage;
    const given = recordsBySid(records);
    const told = [];
    const bySid = new Map();
    for (let i = 0; i < refused.length; i++) {
      const { stream, origin, seq, sid } = refused[i];
      if (typeof stream !== 'string' || !Number.isSafeInteger(seq)) continue;
      const held = log.entryOf(stream, seq);
      // One this node never had, or has as its header alone: no news to anybody here. Heard on a feed the record is made
      // again all the same: one handed over before, for another op, may have had this one in it.
      const isApplied = held === undefined ? log.seqOf(stream) >= seq : held.op.withheld !== true;
      if (!isApplied && !isTold) continue;
      const op = isApplied && held?.op.sid === sid ? { ...held.op } : null;
      if (isApplied) {
        told.push({ refusal: refused[i], op, record: given.get(sid), isOwn: origin === nodeId, isUndone: false });
      }
      // A host that hands over no records at all (`records` null) refused a rule's own none the less: this node's log
      // says what the record is without it, where it reaches.
      if (!given.has(sid) && !(records === null && RULED.has(refused[i].reason))) continue;
      const touched = op === null ? null : touchedBy(op);
      let undoing = bySid.get(sid);
      if (undoing === undefined) bySid.set(sid, (undoing = { refs: [], fields: [], hasPurge: false }));
      undoing.refs.push(refused[i]);
      // The fields they touched, together: every one once one of them touched the record whole.
      undoing.fields = touched === null || undoing.fields === null ? null : undoing.fields.concat(touched);
      if (op?.type === 'purge') undoing.hasPurge = true;
    }
    const undone = new Set();
    const failed = new Set();
    let failure = null;
    for (const pair of bySid) {
      const sid = pair[0];
      const { refs, fields, hasPurge } = pair[1];
      const record = isWhole ? given.get(sid) : undefined;
      if (hasPurge) continue;
      try {
        if (await this.#storage[SOURCE].undo(sid, refs, { record, fields, via })) undone.add(sid);
      } catch (error) {
        this.#storage.logger.warn({ event: 'sync.undo.failed', url, sid, err: error });
        failure = error;
        if (isTold) failed.add(sid);
      }
    }
    const passing = [];
    const news = [];
    for (let i = 0; i < told.length; i++) {
      const { refusal } = told[i];
      if (undone.has(refusal.sid)) {
        told[i].isUndone = true;
        passing.push(refusal);
        news.push(told[i]);
      } else if (!failed.has(refusal.sid) && this.#isNews(refusal)) news.push(told[i]);
    }
    if (undone.size === 0) return { news, failure };
    // Who took them from this node: by its feeds, or by the shared log's where it hosts over one.
    const wakers = [...this.#wakers];
    for (let i = 0; i < wakers.length; i++) wakers[i]();
    if (this.#shared !== null && via.shared !== true) {
      await this.#shared.tellRefused(passing, undone);
    }
    return { news, failure };
  }

  // An op refused that stands here is refused again by every word of it — the answer, the feed, the feed resumed: told
  // of the first alone, of the last STANDING_KEPT.
  #isNews({ stream, seq }) {
    const ref = `${stream}:${seq}`;
    if (this.#standing.has(ref)) return false;
    this.#standing.add(ref);
    if (this.#standing.size > STANDING_KEPT) this.#standing.delete(this.#standing.values().next().value);
    return true;
  }

  // The kinds this node runs that the host does not.
  #kindsLacked(peer) {
    const held = new Set(peer.remote.kinds);
    const { kinds } = this.#storage;
    const missing = [];
    for (let i = 0; i < kinds.length; i++) if (!held.has(kinds[i])) missing.push(kinds[i]);
    return missing;
  }

  // A fresh handshake, the feed subscribed again after it.
  #rehello(peer) {
    this.#handshake(peer, { resubscribe: true }).catch((error) => this.#fail(peer, error));
  }

  // 428 "say hello first": the host forgot this node on a connection that stands — its process kept the socket, not
  // the session; the identity the hello was given to is over, and the link has another. Greeted again, MAX_REHELLOS
  // times in a row at most. False for any other refusal.
  #isForgotten(peer, error) {
    if (error?.code !== 428 || !peer.connected) return false;
    if (++peer.rehellos > MAX_REHELLOS) {
      const message = `The host answered 428 to ${MAX_REHELLOS} fresh hellos in a row; not greeting again`;
      this.#fail(peer, new SyncomError(message, { code: 'ALX_ERR_HANDSHAKE_LOOP', cause: error }));
      this.#terminal(peer);
    } else this.#rehello(peer);
    return true;
  }

  // What this node was granted is another thing now: the feed of the older grant let go of, and a hello said behind the
  // one under way, which may have been answered before.
  #greetAgain(peer) {
    const again = () => {
      if (peer.closed || !peer.connected) return;
      peer.subscription?.unsubscribe?.();
      peer.subscription = null;
      this.#rehello(peer);
    };
    if (peer.handshaking) peer.handshaking.then(again, again);
    else again();
  }

  #subscribe(peer) {
    const { node, link } = peer;
    const feed = ++peer.feed;
    // The end of a feed opened before this one (cut by the host, say) must not take this one's handle off the peer.
    let handle = null;
    const ended = () => {
      if (peer.subscription === handle) peer.subscription = null;
    };
    handle = link.subscribe(
      'syncom/changes',
      { scopes: scopesOf(node) },
      {
        lastEventId: node.cursor ?? undefined,
        // One page after another: a page that fails must stop the ones
        // behind it from moving the cursor past it (see #pageFailed).
        onData: (value, eventId) => {
          peer.inbound = peer.inbound
            .then(() => this.#receive(peer, value, eventId, feed))
            .catch((error) => this.#pageFailed(peer, feed, error));
        },
        onError: (error) => {
          ended();
          if (peer.closed) return;
          if (this.#isForgotten(peer, error)) return;
          this.#fail(peer, error);
          // A refusal by code (NOT_SERVED, ALX_ERR_UNPROVEN, SCOPES): the feed is not opened again until the next
          // hello.
          if (error?.code === 403) this.#terminal(peer);
        },
        onEnd: ended,
      },
    );
    peer.subscription = handle;
  }

  // A page that could not be applied is a break in the stream, not a page to
  // step over: the subscription is closed (its queued pages are dropped —
  // they carry another feed number) and reopened from the last cursor that
  // was saved, so the page comes again. Bounded: a page that fails
  // MAX_PAGE_RETRIES times in a row leaves the peer `stuck` — reported, and
  // the application's to resolve (enableNode off and on, or a bootstrap).
  #pageFailed(peer, feed, error) {
    if (peer.closed || feed !== peer.feed) return;
    peer.failures++;
    peer.subscription?.unsubscribe?.();
    peer.subscription = null;
    // The pages queued behind the failed one are the old feed's — an idle page among them would move the cursor
    // past it — and are dropped whether or not a feed is opened again (a stuck peer opens none).
    peer.feed++;
    const isStuck = peer.failures >= MAX_PAGE_RETRIES;
    const message = `Page after ${peer.node.cursor ?? 'the start'} failed (${error?.message ?? error})`;
    const reported = new SyncomError(message, {
      code: isStuck ? 'ALX_ERR_STUCK' : 'ALX_ERR_PAGE_FAILED',
      cause: error,
      cursor: peer.node.cursor ?? null,
      attempt: peer.failures,
    });
    this.#fail(peer, reported);
    if (isStuck) {
      peer.stuck = true;
      return void this.#terminal(peer);
    }
    if (peer.connected) this.#subscribe(peer);
  }

  async #receive(peer, value, eventId, feed) {
    if (peer.closed || feed !== peer.feed || !value) return;
    if (value.bootstrap) {
      // Not a page: a bootstrap the hook refused or that failed is reported
      // as it is, and asked again at the next handshake — the feed has ended.
      try {
        await this.#bootstrap(peer);
      } catch (error) {
        this.#fail(peer, error);
        // Refused by code (a read-only hub's snapshot, ALX_ERR_UNPROVEN, SCOPES): nothing more comes until the next
        // hello.
        if (error?.code === 403) this.#terminal(peer);
      }
      return;
    }
    const ops = unpackOps(value.ops);
    // The host's feed read to its end: an idle page says so, and the link is in sync (`awaitInSync`) — unless
    // the link went down meanwhile (a page delivered before the close, run after it: the feed moved on without us).
    if (value.idle === true) {
      peer.caughtUp = peer.connected;
      peer.initial = true;
      if (eventId) peer.node.cursor = eventId;
      // A lull of the host's feed: what it said "not yet" to — an upload whose register its writer had still to
      // land — is asked again, on the chain the bytes go up on.
      if (peer.deferred) this.#transfers.uploadSoon(peer);
      else this.#transfers.resume(peer);
      return void this.#settle();
    }
    // Ops refused, of this page and of those before it: undone once the page landed.
    const isRefusing = Array.isArray(value.refused);
    if (isRefusing && ops.length === 0) {
      await this.#refused(peer, value.refused, value.records, { isTold: true });
      if (peer.closed) return;
      if (eventId) peer.node.cursor = eventId;
      return void (await this.#saveNode(peer.node));
    }
    // A page of nothing but this node's own echoes: the position moved, the
    // cursor follows in memory, and that is all.
    if (ops.length === 0) {
      if (eventId) peer.node.cursor = eventId;
      return;
    }
    peer.caughtUp = false;
    // The host's own `advance` ops, received on its feed, move this node's
    // vector (their merges came down the same feed); nothing else does.
    const result = await this.#storage.applyRemote(ops, {
      via: peer.ref,
      scopes: scopesOf(peer.node),
      peer: { url: peer.node.url, node: peer.remote.id },
      // Over a shared log the hub that appended the page, which this host takes the word of as its own.
      adoptFrom: isStreamName(value.by) ? value.by : peer.remote.id,
    });
    // Hung up while applying: the cursor is not saved, so a restart replays
    // this page as duplicates — better than a registry write racing whoever
    // reopens the directory next.
    if (peer.closed) return;
    peer.failures = 0;
    peer.stuck = false;
    peer.rehellos = 0;
    // The host has every op it just sent: known, so a relay does not hand
    // them straight back to it.
    for (const op of ops) vectorAdvance(peer.remote.vector, op);
    if (isRefusing) {
      await this.#refused(peer, value.refused, value.records, { isTold: true });
      if (peer.closed) return;
    }
    // And what its word told this node: the host holds that itself.
    if (result.adopted !== undefined) vectorMerge(peer.remote.vector, result.adopted);
    if (result.gaps > 0) {
      // Ops of a stream this node is behind on: they are lost to it unless
      // the stream is replayed, and the counter alone is easy to miss.
      this.#storage.logger.warn({ event: 'sync.gaps', url: peer.node.url, gaps: result.gaps, cursor: eventId });
      this.#gapped(peer, 'pull', result.gapped);
    }
    if (eventId) peer.node.cursor = eventId;
    peer.node.lastSync = Date.now();
    await this.#saveNode(peer.node);
    notify(this, this.#storage.logger, 'sync', { url: peer.node.url, received: ops.length, ...result });
    // A page from the host is a sign of life: a peer left behind is caught up, and what failed to go up is tried.
    this.#recover(peer);
    this.#transfers.resume(peer);
  }

  // Bootstrap: page through the host's whole state, joining each page, then
  // subscribe from the position the FIRST page was taken at — anything that
  // landed while paging is replayed and folds in as a no-op.
  async #bootstrap(peer) {
    if (peer.bootstrapping) return;
    peer.bootstrapping = true;
    try {
      // A bootstrap replaces this node's view of the peer's scopes wholesale;
      // beforeBootstrap may refuse it. The feed has ended by now, so a
      // refused peer stays connected for pushes but receives nothing until
      // the next handshake asks again.
      const verdict = await runHook(this.#hooks, 'beforeBootstrap', { url: peer.node.url, node: peer.remote.id });
      if (verdict === false) return;
      // A host that holds fewer kinds than this node would hand over a
      // snapshot without those fields, and the joined vector would say the
      // ops behind them were seen: refused, reported, the feed left to
      // resume.
      const missing = this.#kindsLacked(peer);
      if (missing.length > 0) {
        const message = `${peer.node.url} cannot hold the ${missing.join(', ')} kind${missing.length > 1 ? 's' : ''}; not bootstrapping from it`;
        this.#otel.recordBootstrap('refused');
        this.#fail(peer, new SyncomError(message, { code: 'ALX_ERR_KINDS_MISMATCH', node: peer.remote.id, missing }));
        return void this.#terminal(peer);
      }
      const otel = this.#otel;
      if (!otel.enabled) return void (await this.#join(peer));
      const attributes = { 'syncom.peer.url': peer.node.url, 'syncom.peer.node': peer.remote.id };
      let result = 'error';
      try {
        await traced(
          otel,
          'syncom.bootstrap',
          attributes,
          () => this.#join(peer),
          (stats) => ({
            'syncom.pages': stats.pages,
            'syncom.records': stats.records,
          }),
        );
        result = 'ok';
      } finally {
        otel.recordBootstrap(result);
      }
    } finally {
      peer.bootstrapping = false;
    }
  }

  async #join(peer) {
    const { node, link } = peer;
    peer.subscription?.unsubscribe?.();
    peer.subscription = null;
    let cursor = null;
    let startEventId = null;
    let startVector = null;
    let proofs = null;
    let pages = 0;
    let total = 0;
    // The host pages; this node checks it moves on: a cursor that does not
    // pass the last one (record sids, in order) would page for ever.
    const bad = (reason, message) =>
      new SyncomError(`${node.url}: ${message}`, { code: 'ALX_ERR_BAD_PAGE', url: node.url, reason });
    do {
      const page = await link.call('syncom/snapshot', { cursor, scopes: scopesOf(node) });
      pages++;
      if (peer.closed) return { pages, records: total };
      if (page === null || typeof page !== 'object') throw bad('shape', 'a snapshot page that is no object');
      startEventId ??= page.eventId;
      startVector ??= page.vector ?? null;
      proofs ??= page.proofs ?? null;
      const records = page.id !== undefined ? await this.#readSnapshot(link, page, bad) : page.records;
      if (!Array.isArray(records)) throw bad('shape', 'a snapshot page without its records');
      const next = page.cursor ?? null;
      if (next !== null && (typeof next !== 'string' || (cursor !== null && next <= cursor))) {
        throw bad('cursor', `a snapshot cursor that does not move on (${JSON.stringify(next)} after ${cursor})`);
      }
      await this.#storage.mergeSnapshot(records, { via: peer.ref, from: peer.remote.id });
      total += records.length;
      cursor = next;
    } while (cursor !== null);
    // Everything up to the host's vector at the FIRST page is inside what
    // was joined; adopting it (for the scopes asked for) means nobody
    // offers those ops again. Later ops replay from the cursor.
    if (startVector) {
      const options = { via: peer.ref, from: peer.remote.id, proofs };
      await this.#storage[SOURCE].adoptWord(scopedVector(startVector, scopesOf(node)), options);
    }
    if (peer.closed) return { pages, records: total };
    node.cursor = startEventId;
    node.lastSync = Date.now();
    await this.#saveNode(node);
    notify(this, this.#storage.logger, 'bootstrap', { url: node.url, records: total });
    if (!peer.closed) this.#subscribe(peer);
    this.#settle();
    return { pages, records: total };
  }

  /**
   * A blob fetched from the peers this node dials INTO its blobs store, by digest (`syncom/blob`), held whole by
   * neither end: resolves to `{ size, via }` — its bytes and the url of the peer they came from. A blob larger than
   * this node's store takes is `ALX_ERR_BLOB_TOO_LARGE` where no peer served it; none holds it, `ALX_ERR_BLOB_NOT_FOUND` (`digest`, `asked`).
   * Whoever asks for a digest while it is being fetched waits for that one transfer (src/sync/blobs/transfers.js).
   */
  fetchBlob(digest, named = {}) {
    return this.#transfers.fetchBlob(digest, named);
  }

  /**
   * A URL to a blob for a reader, asked of the peers this node dials (`syncom/blob { link: true }`): the first
   * connected host that answers URLs (`unit({ direct })`) signs one. Resolves to `{ url, expires, public, size, type,
   * via }`; nothing checks the bytes behind it. None signs: `ALX_ERR_BLOB_URL_UNAVAILABLE` (`digest`, `asked`, `cause`).
   */
  blobLink(digest, options = {}) {
    return this.#transfers.blobLink(digest, options);
  }

  /**
   * The transfers of a blob's bytes under way, to and from the peers this node dials: `[{ direction, url, digest,
   * sid, attachment, via, bytes, size }]` — what the `transfer` event tells of each, as it stands now.
   */
  transfers() {
    return this.#transfers.transfers();
  }

  /**
   * The bytes of a blob asked of the peers this node dials, by digest (`syncom/blob`), WHOLE: checked against the
   * digest and kept in this node's blobs store where it has one. Within `MAX_BLOB_BYTES`: a larger blob is
   * `fetchBlob`'s. None has them: `ALX_ERR_BLOB_NOT_FOUND` (`digest`, `asked`).
   */
  fetchBytes(digest, named = {}) {
    return this.#transfers.fetchBytes(digest, named);
  }

  // A streamed page: NDJSON, one `{ sid, data, meta }` per line, parsed line
  // by line as the chunks arrive; the records are collected and handed to
  // mergeSnapshot as one page — a page is bounded by the host's `pageSize`.
  async #readSnapshot(link, page, bad) {
    if (typeof link.stream !== 'function') {
      throw new SyncomError('The host streamed a snapshot but the link cannot read streams', {
        code: 'ALX_ERR_STREAMS_UNSUPPORTED',
      });
    }
    const decoder = new TextDecoder();
    const records = [];
    let rest = '';
    let bytes = 0;
    for await (const chunk of link.stream(page.id)) {
      bytes += chunk.length;
      if (bytes > this.#maxPageBytes) {
        throw bad('bytes', `a streamed snapshot page past sync.maxPageBytes (${this.#maxPageBytes})`);
      }
      rest += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
      let newline = rest.indexOf('\n');
      while (newline !== -1) {
        const line = rest.slice(0, newline);
        rest = rest.slice(newline + 1);
        if (line.length > 0) records.push(JSON.parse(line));
        newline = rest.indexOf('\n');
      }
    }
    rest += decoder.decode();
    if (rest.trim().length > 0) records.push(JSON.parse(rest));
    return records;
  }

  // One op landed here (locally or from a peer): wake the hosting feeds, and
  // queue it for every dialed peer except the one it came from.
  #fanOut(op, via, detail) {
    // To the shared log first: what the other hubs, and every feed read from it, learn of this op — offered with
    // its log position, which the relay's watermark is kept by.
    if (this.#shared !== null) this.#shared.offer(op, via, detail?.seq ?? null);
    if (this.#wakers.size > 0) {
      // A copy: a waker called leaves the set.
      const wakers = [...this.#wakers];
      for (const wake of wakers) wake();
    }
    if (this.#peers.size === 0) return;
    const key = opKey(op);
    const scope = op.scope ?? GLOBAL_SCOPE;
    for (const peer of this.#peers.values()) {
      if (peer.ref === via || !peer.remote || !peer.connected || directionOf(peer.node) === 'pull') continue;
      if (peer.behind) {
        // Nothing is queued for a peer that is behind: the vector-based push
        // that recovers it carries this op with everything else it lacks — or
        // the one after it, where that push had picked its ops already.
        peer.hasMissed = true;
        this.#recover(peer);
        continue;
      }
      if (peer.owedAt !== 0) this.#transfers.resume(peer);
      if (op.origin === peer.remote.id || op.from === peer.remote.id) continue;
      if ((peer.remote.vector[key] ?? 0) >= op.seq || peer.rewound?.has(key)) continue;
      if (!isInScope(scope, scopesOf(peer.node))) continue;
      if (!peer.remote.takesRelayed && op.origin !== this.#storage.nodeId) {
        this.#unrelayed(peer, 1);
        continue;
      }
      if (peer.covered !== null && Object.hasOwn(peer.covered, key)) {
        // More of a state the host was not sent, since it has it. A word on what it holds is no news to it; anything
        // else is, and its stream goes from its start: by the vector, which picks it anew.
        if (op.type === 'advance' && covers(peer.remote.vector, op.vector)) continue;
        peer.covered = null;
        this.#push(peer, 'recover').catch((error) => this.#fallBehind(peer, error));
        continue;
      }
      peer.outbox.push(op);
      if (peer.outbox.length > this.#maxOutbox) {
        this.#storage.logger.warn({ event: 'sync.outbox.dropped', url: peer.node.url, ops: peer.outbox.length });
        peer.outbox = [];
        this.#fallBehind(peer, null);
        continue;
      }
      this.#scheduleFlush(peer);
    }
  }

  // Ops that land in one tick travel as one push, behind whatever push is
  // already in flight. A relay that fails drops its outbox and leaves the
  // peer behind, for #recover to catch up from the vector.
  #scheduleFlush(peer) {
    if (peer.flushQueued) return;
    peer.flushQueued = true;
    this.#serializePush(peer, async () => {
      peer.flushQueued = false;
      while (peer.outbox.length > 0 && !peer.closed && peer.connected && !peer.behind) {
        const ops = peer.outbox;
        peer.outbox = [];
        await this.#send(peer, ops, 'relay');
      }
    }).catch((error) => {
      peer.outbox = [];
      this.#fallBehind(peer, error);
    });
  }

  // The hosting side

  /**
   * Carries a presence instance (`@alexify/syncom/presence`): its updates
   * go to every connected host as the `syncom/presence` event, a host's
   * come back to it; a host hands its own and its room's to this node at
   * hello. Several instances, one per scope. Returns the function that
   * stops carrying it.
   */
  presence(instance) {
    if (!instance || typeof instance.apply !== 'function' || typeof instance.on !== 'function') {
      throw new ArgumentError('presence() takes a presence instance');
    }
    const onUpdate = (update) => this.#announcePresence(update);
    instance[LISTEN]('update', onUpdate);
    this.#presences.add(instance);
    for (const peer of this.#peers.values()) {
      if (peer.remote) this.#sendPresence(peer, instance);
    }
    return () => {
      instance.off('update', onUpdate);
      this.#presences.delete(instance);
    };
  }

  // A peer's presence update, from a dialed host or a greeted client: to
  // every instance of its scope. Never logged.
  async receivePresence(update, via) {
    for (const instance of this.#presences) {
      if (instance.scope !== update?.scope) continue;
      const counts = await instance.apply(update, { from: via?.node ?? null });
      if (!this.#otel.enabled) continue;
      if (counts.forged > 0) this.#otel.recordPresenceRefused('forged', counts.forged);
      if (counts.unsigned > 0) this.#otel.recordPresenceRefused('unsigned', counts.unsigned);
      if (counts.refused > 0) this.#otel.recordPresenceRefused('invalid', counts.refused);
    }
  }

  // Rooms of a host this node is in no more: whoever it heard of through them alone is gone, as far as it can tell.
  #leftRooms(peer, scopes) {
    for (const scope of scopes) {
      const nodes = peer.heard.get(scope);
      if (nodes === undefined) continue;
      peer.heard.delete(scope);
      this.receivePresence({ p: 1, scope, s: [], gone: [...nodes] }, null).catch((error) => {
        this.#storage.logger.warn({ event: 'sync.presence.receive', url: peer.node.url, err: error });
      });
    }
  }

  #announcePresence(update) {
    for (const peer of this.#peers.values()) {
      if (!peer.connected || !peer.remote || typeof peer.link?.send !== 'function') continue;
      try {
        peer.link.send('syncom/presence', update);
      } catch (error) {
        this.#storage.logger.warn({ event: 'sync.presence.send', url: peer.node.url, err: error });
      }
    }
  }

  // This node's own state to a host just greeted.
  #sendPresence(peer, only = null) {
    if (typeof peer.link?.send !== 'function') return;
    for (const instance of this.#presences) {
      if (only !== null && instance !== only) continue;
      if (instance.local === null) continue;
      try {
        peer.link.send('syncom/presence', instance.encode([instance.node]));
      } catch (error) {
        this.#storage.logger.warn({ event: 'sync.presence.send', url: peer.node.url, err: error });
      }
    }
  }

  /**
   * The router unit a wrpc server (or anything shaped like one) hosts:
   * `defineRouter({ syncom: storage.sync.unit({ access: 'public' }) })`.
   * `access` defaults to wrpc's own default, 'session'; `scopes(principal,
   * hello)` says what whoever calls may have. Built in src/sync/hosting.js
   * from what both halves share.
   */
  /** The host's rule on what a peer may write (`createDatabase({ sync: { authorizeWrite } })`), or null. */
  get authorizeWrite() {
    return this.#authorizeWrite;
  }

  unit(options = {}) {
    // A follower's log and vector are as of its open: a feed served from them
    // would never move, so without a shared log it hosts no more than it dials
    // (a writer whose lease was lost is the same from then on). Over a shared
    // log it hosts from the log: the feed, the vector a hello answers, the
    // pushes forwarded to the inbox.
    if (this.#storage.readOnly && this.#shared === null) {
      const { path } = this.#storage;
      throw new SyncomError(`Database at ${path} is read-only: it does not host without a shared log`, {
        code: 'ALX_ERR_READ_ONLY',
        path,
        lease: this.#storage.stats().lock !== null,
        reason: 'hosting',
      });
    }
    // Several writers: an instance's log holds its own slot's ops alone, and a feed served from it would hand a
    // client one instance's writes as the database — a record another instance made never comes, an update of it
    // comes without its `write`. Over a shared log every instance appends, and the feed is the log's.
    if (this.#shared === null && this.#storage.stats().writers?.mode === 'many') {
      throw manyWritersSaying("sync.unit(): writers: 'many' hosts over a shared log alone — sync.sharedLog", 'hosting');
    }
    return createUnit(this, options, {
      storage: this.#storage,
      otel: this.#otel,
      wakers: this.#wakers,
      feeds: this.#feeds,
      closing: () => this.#isClosing,
      ending: this.#hosting.signal,
      serving: this.#serving,
      keeping: this.#keeping,
      drift: (schema, peer) => this.#drift(schema, peer),
      shared: this.#shared,
      sessions: this.#sessions,
      bindings: this.#bindings,
      greetings: this.#greetings,
      revocations: this.#revocations,
      scopeOf: (sid, data) =>
        typeof this.#options.scope === 'function' ? this.#options.scope(sid, data) : GLOBAL_SCOPE,
      isScoped: typeof this.#options.scope === 'function',
      // Bytes a peer uploaded here go on to the hosts this node dials; a follower, which dials none, tells its writer.
      landed: (digest) => {
        this.#transfers.blobLanded(digest);
        if (this.#shared !== null) this.#shared.landed(digest);
      },
    });
  }

  /** The shared log as this hub stands to it — its cursors, the relay's watermark, the counts — or null without one. */
  shared() {
    return this.#shared === null ? null : this.#shared.stats();
  }

  // The hub itself, for the storage's seam (a pipeline of several writers follows the topic): never a public door.
  [TOPIC]() {
    return this.#shared;
  }

  /**
   * Hosting side: takes `scopes` back from the peer `node` on every unit of this manager — its live feeds end,
   * it is told at once (`syncom/revoke`), its grant is narrower from here on and its next hello says so
   * (`revoked`). Of a grant of everything (`'*'`) the rest is left. All of that at the call; it resolves once the
   * scopes are on the medium too, so that a restart grants them no more, and rejects where they are not
   * (`ALX_ERR_UNPERSISTED`): held back for as long as this process lasts, and to be said again.
   */
  async revoke(node, scopes) {
    if (typeof node !== 'string' || node.length === 0) {
      throw new ArgumentError('revoke(node, scopes): node must be a string');
    }
    if (!Array.isArray(scopes) || scopes.length === 0) {
      throw new ArgumentError('revoke(node, scopes): scopes must be a non-empty array');
    }
    for (let i = 0; i < scopes.length; i++) {
      if (scopes[i] !== GLOBAL_SCOPE && !isStreamName(scopes[i])) {
        throw new ArgumentError("revoke(node, scopes): each a scope's name, or '*'");
      }
    }
    this.#checkWrites('revoke');
    const taken = scopes.slice();
    this.#takeBack(node, taken);
    this.#otel.recordRevoke('local');
    this.#storage.logger.info({ event: 'sync.revoke', node, scopes: taken, via: 'local' });
    notify(this, this.#storage.logger, 'revoke', { node, scopes: taken.slice() });
    // Over a shared log every hub takes the scopes back: said to them whatever this one's medium does, and as safe.
    const told = this.#shared === null ? null : this.#shared.revoke(node, taken);
    try {
      await Promise.all([this.#revocations.save(node), told]);
    } catch (error) {
      this.#storage.logger.warn({ event: 'sync.revoked.failed', node, err: error });
      const message = `What was taken back from ${node} is not on the medium: a restart would grant it again`;
      throw new SyncomError(message, { code: 'ALX_ERR_UNPERSISTED', node, scopes: taken, cause: error });
    }
  }
}

module.exports = { isSyncLink, SyncManager };
