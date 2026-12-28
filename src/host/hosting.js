'use strict';

// The hosting side of a node, what the host plugin (host.js) gives a sync manager: the units it mounts (unit.js) and all
// they share — the nodes greeted here (hosted.js), the live feeds and what wakes them, the transfers of blobs they
// serve, the rule on what a peer may write — and, where the hubs plugin is registered too, the hub of the shared log
// this node is (src/hubs/shared.js). The manager (src/sync/manager.js) lends it the storage and what only a manager
// has, tells it of every op that lands and of its own start, stop and close, and answers `unit()`, `revoke()` and the
// rest through it. Requires unit.js, hosted.js, protocol.js, plugin.js, many-writers.js, scope.js, symbols.js,
// writer.js and errors.js only.

const { createUnit } = require('./unit.js');
const { HostedNodes } = require('./hosted.js');
const { DEFAULT_PAGE_SIZE } = require('../sync/protocol.js');
const { missing } = require('../plugin.js');
const { manyWritersSaying } = require('../many-writers.js');
const { GLOBAL_SCOPE } = require('../scope.js');
const { DB } = require('../symbols.js');
const { writerOf } = require('../telemetry/writer.js');
const { SyncomError, ArgumentError } = require('../errors.js');

class Hosting {
  #manager;
  #storage;
  #options;
  #otel;
  // The manager's: the write sessions open for a blob crossing a link (`{ open }`, its own fetches' among them), a
  // schema told of as drifted, the bytes a peer uploaded handed on to the hosts this node dials.
  #keeping;
  #drift;
  #landed;
  // What this node's units asked of their `scopes` functions and have no answer to: `{ open }`.
  #asking = { open: 0 };
  #wakers = new Set();
  #feeds = new Set();
  // The database is closing: what this node hosts ends with it — a unit serves for as long as the database is open.
  #isClosing = false;
  // What ends the transfers of blobs this node serves, and those in flight, each as its promise. Nothing else ended
  // them: a peer's upload went on into the engine once `close()` had answered (over SQLite the engine opened its file
  // again for it).
  #ending = new AbortController();
  #serving = new Set();
  // The nodes greeted here, their sessions, whose they are and what was taken back (hosted.js).
  #nodes;
  // The hubs plugin's (src/hubs/hubs.js), null without it; the options of the log and the hub over it, null without one.
  #hubs;
  #sharedOptions = null;
  #hub = null;
  #authorizeWrite;

  constructor(manager, { storage, options, hubs = null, keeping, drift, landed }) {
    this.#manager = manager;
    this.#storage = storage;
    this.#options = options;
    this.#otel = writerOf(storage.telemetry);
    this.#keeping = keeping;
    this.#drift = drift;
    this.#landed = landed;
    this.#hubs = hubs;
    const { authorizeWrite = null } = options;
    if (authorizeWrite !== null && typeof authorizeWrite !== 'function') {
      throw new ArgumentError('sync.authorizeWrite must be a function');
    }
    this.#authorizeWrite = authorizeWrite;
    if (hubs !== null) this.#sharedOptions = hubs.normalizeShared(options.sharedLog);
    this.#nodes = new HostedNodes({ storage, otel: this.#otel, manager, shared: () => this.#hub });
    this.#otel.gauges(() => {
      const { words = 0, asking = false } = this.#hub?.stats() ?? {};
      return {
        undecided: this.#nodes.undecided(),
        waiting: this.#asking.open,
        words,
        asking: asking ? 1 : 0,
      };
    });
  }

  /** The host's rule on what a peer may write (`sync.authorizeWrite`): every unit's unless it names its own, and the writer's over the inbox. Null for none. */
  get authorizeWrite() {
    return this.#authorizeWrite;
  }

  /** The hub of the shared log this node is (src/hubs/shared.js), or null. */
  get hub() {
    return this.#hub;
  }

  /** The transfers of blobs being served, each as its promise: what a close waits for. */
  get serving() {
    return this.#serving;
  }

  // What the manager tells it of

  /** The shared log, read and appended to from the open on: what the hubs of a mesh hold in common, whether or not this one dials. */
  async open() {
    if (this.#sharedOptions === null) return;
    const kv = this.#storage[DB].kv;
    const pageSize = this.#options.pageSize ?? DEFAULT_PAGE_SIZE;
    const lent = { manager: this.#manager, hosting: this, storage: this.#storage, kv, pageSize, otel: this.#otel };
    this.#hub = new this.#hubs.SharedHub(lent, this.#sharedOptions);
    await this.#hub.start();
  }

  /** Whether there is a hub to start: stopped with the dialing, started with it — a consumer left `stuck` is read again from here. */
  async start() {
    if (this.#hub === null) return false;
    await this.#hub.start();
    return true;
  }

  async stop() {
    if (this.#hub !== null) await this.#hub.stop();
  }

  /** The database closing: every feed is woken and ends — a dialer sees its subscription end and dials again elsewhere, never parked for good on a closed database it keeps alive — and so does what is served of blobs. */
  close() {
    this.#isClosing = true;
    this.#ending.abort(new SyncomError('The database is closing', { code: 'ALX_ERR_CLOSED' }));
    this.#wake();
  }

  /** An op landed here (locally or from a peer), at `seq` of the log where it is known. */
  heard(op, via, seq) {
    // To the shared log first: what the other hubs, and every feed read from it, learn of this op — offered with
    // its log position, which the relay's watermark is kept by.
    if (this.#hub !== null) this.#hub.offer(op, via, seq);
    if (this.#wakers.size > 0) this.#wake();
  }

  /** Ops undone here, said to who took them from this node: by its feeds, or by the shared log's where it hosts over one. */
  async undone(refused, sids, via) {
    this.#wake();
    if (this.#hub !== null && via.shared !== true) await this.#hub.tellRefused(refused, sids);
  }

  #wake() {
    // A copy: a waker called leaves the set.
    const wakers = [...this.#wakers];
    for (let i = 0; i < wakers.length; i++) wakers[i]();
  }

  // What a hub of the shared log asks of it (src/hubs/shared.js)

  /** A revocation another hub made: folded here, never appended again. */
  adoptRevocation(node, marks) {
    return this.#nodes.adoptRevocation(node, marks);
  }

  /** Whose a node is as another hub says it: a hub that writes keeps it too. */
  adoptBinding(row) {
    return this.#nodes.adoptBinding(row);
  }

  /**
   * What this hub keeps of the nodes — what was taken back from them, whose they are — in pages of `size` rows, for a
   * hub that asks: `{ tables: { revoked, nodes }, isLast }`, one page at least.
   */
  tables(size) {
    return this.#nodes.tables(size);
  }

  // What the manager answers through it

  /** Every peer with a live `changes` feed on this node. */
  hosted() {
    const out = [];
    for (const feed of this.#feeds) out.push({ ...feed, scopes: feed.scopes === null ? null : [...feed.scopes] });
    return out;
  }

  /** The peers greeted here with a live session, and how many connections each holds. */
  sessions() {
    return this.#nodes.list();
  }

  reauthorize(where) {
    return this.#nodes.reauthorize(where);
  }

  release(node) {
    return this.#nodes.release(node);
  }

  revoke(node, scopes) {
    return this.#nodes.revoke(node, scopes);
  }

  unrevoke(node, scopes) {
    return this.#nodes.unrevoke(node, scopes);
  }

  /** The shared log as this hub stands to it, or null without one; ALX_ERR_PLUGIN_MISSING without the hubs plugin. */
  shared() {
    if (this.#hubs === null) throw missing('sync.shared()', 'hubs');
    return this.#hub === null ? null : this.#hub.stats();
  }

  unit(options = {}) {
    // A follower's log and vector are as of its open: a feed served from them
    // would never move, so without a shared log it hosts no more than it dials
    // (a writer whose lease was lost is the same from then on). Over a shared
    // log it hosts from the log: the feed, the vector a hello answers, the
    // pushes forwarded to the inbox.
    const storage = this.#storage;
    if (storage.readOnly && this.#hub === null) {
      const { path } = storage;
      throw new SyncomError(`Database at ${path} is read-only: it does not host without a shared log`, {
        code: 'ALX_ERR_READ_ONLY',
        path,
        lease: storage.stats().lock !== null,
        reason: 'hosting',
      });
    }
    // Several writers: an instance's log holds its own slot's ops alone, and a feed served from it would hand a
    // client one instance's writes as the database — a record another instance made never comes, an update of it
    // comes without its `write`. Over a shared log every instance appends, and the feed is the log's.
    if (this.#hub === null && storage.stats().writers?.mode === 'many') {
      throw manyWritersSaying(
        "sync.unit(): writers: 'many' hosts over a shared log alone — the hubs plugin and sync.sharedLog",
        'hosting',
      );
    }
    const { scope } = this.#options;
    const isScoped = typeof scope === 'function';
    return createUnit(this.#manager, options, {
      storage,
      otel: this.#otel,
      wakers: this.#wakers,
      feeds: this.#feeds,
      closing: () => this.#isClosing,
      ending: this.#ending.signal,
      serving: this.#serving,
      keeping: this.#keeping,
      asking: this.#asking,
      drift: this.#drift,
      shared: this.#hub,
      sessions: this.#nodes.sessions,
      bindings: this.#nodes.bindings,
      greetings: this.#nodes.greetings,
      revocations: this.#nodes.revocations,
      authorizeWrite: this.#authorizeWrite,
      scopeOf: (sid, data) => (isScoped ? scope(sid, data) : GLOBAL_SCOPE),
      isScoped,
      // Bytes a peer uploaded here go on to the hosts this node dials; a follower, which dials none, tells its writer.
      landed: (digest) => {
        this.#landed(digest);
        if (this.#hub !== null) this.#hub.landed(digest);
      },
    });
  }
}

module.exports = { Hosting };
