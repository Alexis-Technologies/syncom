'use strict';

// One log shared by the hubs of a mesh, so a client resumes on any hub: a
// broker's stream (wrpc's `BrokerLog` — Redis Streams, NATS, Kafka, AMQP, the
// memory broker — the shape `isSharedLog` checks) or `mongoSharedLog`
// (@alexify/syncom/mongodb). Three halves live here, over the manager's storage:
//
//   the RELAY — every op this hub accepts (its own writes, a client's push, a
//     joined snapshot, an inbox entry) goes to the topic, a batch per tick (what
//     one announce leaves), `pageSize` ops an entry at most; what came from the
//     topic itself (`via.shared`) does not go back. Every op is offered with its
//     log position (the `change` event's `seq`), and the WATERMARK is the last
//     position every op at or below which is in the topic — moved only by a
//     contiguous run of positions appended or read from the topic, never by
//     `lastEventId`, which runs ahead of ops still landing. An append that fails
//     leaves the relay `behind`, and the recovery appends everything the log
//     holds above the watermark (`log.since`), backed off; every start does the
//     same (a stop may leave ops above it), and a watermark the log compacted
//     past is told once and moved to the log's floor — what the log retains
//     joins the topic, what fell below reaches the others through a snapshot.
//   the CONSUMER — a hub that writes reads the topic from its saved cursor and
//     applies what it lacks (one `applyRemote` per entry, the appender as `via`),
//     and the inbox — what a read-only hub forwarded of its clients' pushes —
//     the same way, whose ops then reach the topic through the relay. A hub that
//     cannot write (a follower over MongoDB, a writer whose lease was lost)
//     applies nothing: it shadows the vector as the log moves it — what its
//     hello answers and what a push it forwards is held to.
//   the FEED — `changes` on a hub with a shared log reads the topic from the
//     client's cursor (src/sync/hosting.js) through `read()`: ONE read of the
//     log per hub — the consumer's — serves every feed from a ring of the
//     entries it passed last (`RING`), woken as it passes; a cursor behind the
//     ring (or ahead of the consumer, or a stopped one) reads the log its own
//     way until an entry the ring holds comes by. A snapshot's first page is
//     positioned at a marker this hub appended — behind every op offered before
//     it, refused while the relay is behind — and its consumer reached; the
//     vector it carries is what this hub's reads reflect (`#relayed`: moved by
//     every op offered, never by a position reserved but not landed), so the
//     client takes as seen nothing a page could lack. A hub that cannot write
//     serves no snapshot: its shadow runs ahead of its engine.
//
// An entry is one JSON text — `{ v: 1, node, ops: [packed…], scopes? }`, or
// `{ v: 1, node, mark: true }` — with the appender's token in its headers
// (`by`), so a hub passes its own without parsing them. The cursor, the inbox
// cursor and the relay's watermark are one kv text (`shared/cursor.json`),
// written coalesced; a read-only hub writes none and reads the topic whole.
// Requires wire.js, protocol.js, revocations.js, shared-log.js, words.js, vector.js, shape.js, errors.js, hooks.js,
// random.js, symbols.js and sleep.js only.

const { packOps, unpackOps } = require('../wire.js');
const { DEFAULT_PAGE_SIZE, untoldOf, refusedFor } = require('../protocol.js');
const { isSharedLog } = require('./shared-log.js');
const { idle } = require('../../sleep.js');
const { vectorAdvance, opKey, parseEventId, vectorMerge, seqAt } = require('../../vector.js');
const { asJson, isPlainObject, isStreamName, isWellFormed } = require('../../shape.js');
const { SyncomError, ArgumentError } = require('../../errors.js');
const { notify } = require('../../hooks.js');
const { randomText } = require('../../random.js');
const { REFUSED, WordQueue } = require('./words.js');
const { isMark } = require('../revocations.js');
const { SOURCE } = require('../../symbols.js');

const DEFAULT_TOPIC = 'syncom';
// The kv namespace and key of the cursor.
const SHARED = 'shared';
const CURSOR = 'cursor.json';
const ENTRY_VERSION = 1;
// The ids the consumer passed lately: a marker appended just before `reached` asks for it.
const RECENT = 256;
// A failed append, read or apply waits this long before the next try, doubling.
const BACKOFF = 1000;
const MAX_BACKOFF = 60_000;
// How often a follower tries to tell its writer of bytes it kept (`landed`) before it says that it could not, and
// how long it waits before the second try (doubling): a log that hiccuped answers within a second.
const LANDED_TRIES = 3;
const LANDED_BACKOFF = 250;
// An entry whose apply a rule refuses this many times in a row leaves its topic stuck (a hook that throws, a bug);
// the engine's refusals — the medium down, a lease late, a group the log refused — are tried again until they land.
const MAX_APPLY_RETRIES = 3;
// How long a snapshot waits for the consumer to reach its marker.
const REACH_TIMEOUT = 30_000;
// How often a hub saves its cursors and the relay's watermark at most, in ms: every entry it passed was a write of
// its own — a fenced transaction of every instance at every write of any over MongoDB — and a position a second
// behind costs the next start a second of entries read again (the watermark: appended again, every consumer drops
// them). A stop saves at once.
const SAVE_EVERY = 1000;
// A writer trims the inbox past its cursor every so many inbox entries passed (`log.trimBefore`, where the log has it).
const INBOX_TRIM_EVERY = 64;
// The entries of the topic the consumer passed last, kept for the feeds: a feed whose cursor is among them reads
// from here, never from the log.
const RING = 1024;
// How long a read-only hub holds a client's stream at an op it forwarded, waiting for the writer to land it (the
// topic entry moves the shadow) or drop it (a `dropped` entry): past it the hold is let go, and a push of the op
// again is forwarded again.
const FORWARD_TTL = 30_000;
// How long `stop()` waits for an append in flight before it lets go of it (`sharedLog.stopWait`): what it carried
// is above the watermark, so the next start appends it again.
const DEFAULT_STOP_WAIT = 5000;
// What a read-only hub remembers of the pages one node pushed and it forwarded (`expect`), the oldest let go past
// it. A dialer's queue of what it owes has no bound (src/sync/blobs/uploads.js), so it may ask for more than is
// remembered here: what was let go is FORGOTTEN, never refused — a node some of whose registers were let go is
// answered "not yet" for every miss until they are past their time (`lost`), since "not named" is final at a dialer
// and the bytes of a register the writer was about to land would never go up.
const MAX_EXPECTED = 1024;
// A hub that starts with no place in the topic asks the others for what they keep of the nodes — what was taken back,
// whose they are: how long it waits, once it read the topic up to its own question and from every page of an answer on,
// before it takes it that nobody is there to say, and what each of the others waits, at random within it, so that one
// of them answers.
const ASK_WAIT = 3000;
const ANSWER_SPREAD = 500;
// The bytes of records one word of refused ops has at most, but for a record larger than that: a broker takes entries of
// a size (1 MB is a common bound).
const WORD_BYTES = 512 * 1024;
// How many refused ops one entry of the topic names, and one word on disk.
const WORD_REFUSALS = 1000;
// How often a hub says what was refused, in ms: a client whose ops are refused, a few bytes each, had the hub put a
// record of up to WORD_BYTES beside every one of them into the topic. What comes in between is one word.
const REFUSED_EVERY = 250;
const NOOP = () => {};

const token = () => `${Date.now().toString(36)}${randomText(8)}`;

/** `createDatabase({ sync: { sharedLog } })` checked: `{ log, topic, inbox, stopWait }`, or null when none was given. */
const normalizeShared = (value) => {
  if (value === undefined || value === null) return null;
  const given = isSharedLog(value) ? { log: value } : value;
  if (!isPlainObject(given) || !isSharedLog(given.log)) {
    throw new ArgumentError('sync.sharedLog: a shared log (append, read, parseId), or { log, topic, inbox, stopWait }');
  }
  const { topic = DEFAULT_TOPIC, stopWait = DEFAULT_STOP_WAIT } = given;
  if (typeof topic !== 'string' || topic.length === 0) {
    throw new ArgumentError('sync.sharedLog.topic must be a non-empty string');
  }
  const inbox = given.inbox === undefined ? `${topic}.inbox` : given.inbox;
  if (inbox !== false && (typeof inbox !== 'string' || inbox.length === 0 || inbox === topic)) {
    throw new ArgumentError('sync.sharedLog.inbox must be a non-empty string other than the topic, or false');
  }
  if (!Number.isInteger(stopWait) || stopWait < 0) {
    throw new ArgumentError('sync.sharedLog.stopWait must be a non-negative integer of milliseconds');
  }
  return { log: given.log, topic, inbox, stopWait };
};

const entryText = (node, ops) => JSON.stringify({ v: ENTRY_VERSION, node, ops: packOps(ops) });
// Of the inbox, a push as the hub that took it knows its pusher: the scopes it was granted, whether the hub's unit names
// it in `relays`, its key proved there, who is behind it (`forwardedOf`, src/sync/hosting.js: never the principal whole)
// and the author its ops may name.
const inboxText = (ops, { node, scopes, isRelay, principal, author }) => {
  const entry = { v: ENTRY_VERSION, node, ops: packOps(ops), scopes };
  if (isRelay) entry.relay = true;
  if (principal !== null) entry.principal = asJson(principal);
  if (author !== null) entry.actor = author.actor;
  return JSON.stringify(entry);
};
// Ops a host refused and this hub undid, or refused of a client's, with the records as they are without them.
// `records` null: as they are by each hub's own log, where the topic takes no entry of their size.
const refusedText = (node, refused, records) => JSON.stringify({ v: ENTRY_VERSION, node, refused, records });
// Whose a node is, told by the hub that bound or released it (src/sync/nodes.js): its row.
const bindingText = (node, binding) => JSON.stringify({ v: ENTRY_VERSION, node, binding });
// What a hub new to the topic asks, and an answer to it: `tables` as a hub's manager reads them out, `isLast` its end.
const askText = (node) => JSON.stringify({ v: ENTRY_VERSION, node, ask: true });
const tablesText = (node, to, tables, isLast) => JSON.stringify({ v: ENTRY_VERSION, node, to, tables, last: isLast });
const markText = (node) => JSON.stringify({ v: ENTRY_VERSION, node, mark: true });
// What a writer did not take of an inbox entry — `[[key, seq]…]`, each op's stream key and seq — for the followers
// to let go of the hold they keep for it.
const droppedText = (node, dropped, inbox) => JSON.stringify({ v: ENTRY_VERSION, node, dropped, inbox });
// The digests of the bytes a read-only hub kept in the engine's store (a peer's upload), told to the writer through
// the inbox: its manager sends them on to the hosts it dials.
const landedText = (node, landed) => JSON.stringify({ v: ENTRY_VERSION, node, landed });
// What was taken back from a node, and given back (`sync.revoke`, `sync.unrevoke`), for every hub of the log to fold: the
// node and its marks (src/sync/revocations.js).
const revokedText = (node, revoked, marks) =>
  JSON.stringify({ v: ENTRY_VERSION, node, revoked: { node: revoked, marks } });

// The scopes an inbox entry carries, as the forwarding hub granted them: strings, or null (a page for every scope).
const scopesOf = (value) => {
  if (!Array.isArray(value)) return null;
  const scopes = [];
  for (let i = 0; i < value.length; i++) {
    if (typeof value[i] === 'string') scopes.push(value[i]);
  }
  return scopes;
};

// The pairs a `dropped` entry names: `[key, seq]`, each a stream key and a positive integer.
const droppedOf = (value) => {
  if (!Array.isArray(value)) return null;
  const pairs = [];
  for (let i = 0; i < value.length; i++) {
    const pair = value[i];
    if (!Array.isArray(pair) || typeof pair[0] !== 'string' || !Number.isSafeInteger(pair[1]) || pair[1] <= 0) continue;
    pairs.push([pair[0], pair[1]]);
  }
  return pairs;
};

// The revocations of a node as an entry carries them, `{ node, marks }`; null for a shape that is none.
const revokedOf = (value) => {
  if (!isPlainObject(value) || !isStreamName(value.node) || !Array.isArray(value.marks)) return null;
  const marks = [];
  for (let i = 0; i < value.marks.length; i++) if (isMark(value.marks[i])) marks.push(value.marks[i]);
  return marks.length === 0 ? null : { node: value.node, marks };
};

// The plain objects of a list, whatever else it holds.
const objectsOf = (list) => {
  const objects = [];
  if (!Array.isArray(list)) return objects;
  for (let i = 0; i < list.length; i++) if (isPlainObject(list[i])) objects.push(list[i]);
  return objects;
};

// What an entry says of whose a node is, a row of src/sync/nodes.js: `{ node, principal, at, released }`, or null.
const bindingOf = (said) => {
  if (!isPlainObject(said) || !isStreamName(said.node)) return null;
  const { node, principal, at, released } = said;
  if (!Number.isFinite(at) || !Number.isFinite(released)) return null;
  if (principal !== null && (typeof principal !== 'string' || principal.length === 0)) return null;
  return { node, principal, at, released };
};

/**
 * What an entry of the shared log carries: `{ node, ops, scopes }` (the
 * appender's node id, the ops unpacked, the scopes an inbox entry was
 * forwarded under or null) — with `dropped` (`[[key, seq]…]`, `ops` empty)
 * for what a writer did not take of an inbox entry, with `revoked`
 * (`{ node, marks }`, `ops` empty) for what the hubs took back from a node,
 * with `landed` (digests, `ops` empty) for bytes a read-only hub kept, with
 * `binding` (`ops` empty) for whose a node is, with `refused` and `records`
 * (`ops` empty) for what a host refused, with `ask` for a hub that asks for
 * what the others keep of the nodes and `to`, `tables` and `isLast` for an
 * answer to it (`ops` empty); an inbox entry with `relay`,
 * `principal` and `actor` as the hub that forwarded it knows its pusher —
 * null for a marker, undefined for a text that is no entry of ours.
 */
const parseEntry = (text) => {
  if (typeof text !== 'string') return undefined;
  let value = null;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isPlainObject(value) || value.v !== ENTRY_VERSION || typeof value.node !== 'string') return undefined;
  if (value.mark === true) return null;
  if (Array.isArray(value.dropped)) {
    return { node: value.node, ops: [], scopes: null, dropped: droppedOf(value.dropped) };
  }
  if (value.revoked !== undefined) {
    const revoked = revokedOf(value.revoked);
    return revoked === null ? undefined : { node: value.node, ops: [], scopes: null, revoked };
  }
  if (Array.isArray(value.landed)) return { node: value.node, ops: [], scopes: null, landed: value.landed };
  if (value.ask === true) return { node: value.node, ops: [], scopes: null, ask: true };
  if (isPlainObject(value.tables)) {
    const { to, tables } = value;
    const revoked = [];
    const nodes = [];
    for (const said of objectsOf(tables.revoked)) {
      const row = revokedOf(said);
      if (row !== null) revoked.push(row);
    }
    for (const row of objectsOf(tables.nodes)) {
      const binding = bindingOf(row);
      if (binding !== null) nodes.push(binding);
    }
    return { node: value.node, ops: [], scopes: null, to, tables: { revoked, nodes }, isLast: value.last === true };
  }
  if (value.binding !== undefined) {
    const binding = bindingOf(value.binding);
    return binding === null ? undefined : { node: value.node, ops: [], scopes: null, binding };
  }
  if (Array.isArray(value.refused)) {
    return {
      node: value.node,
      ops: [],
      scopes: null,
      refused: objectsOf(value.refused),
      // None at all is another thing than none of these: each hub goes by its own log then (src/sync/undoing.js).
      records: value.records === null ? null : objectsOf(value.records),
    };
  }
  if (!Array.isArray(value.ops)) return undefined;
  const entry = { node: value.node, ops: unpackOps(value.ops), scopes: scopesOf(value.scopes) };
  entry.relay = value.relay === true;
  if (isPlainObject(value.principal)) entry.principal = value.principal;
  if (value.actor === null || typeof value.actor === 'string') entry.actor = value.actor;
  return entry;
};

// What an entry says beside ops that a hub takes as it takes one: `parsed` itself, null for any other.
const wordOf = (parsed) => {
  const { revoked, binding, refused, tables } = parsed;
  return revoked !== undefined || binding !== undefined || refused !== undefined || tables !== undefined
    ? parsed
    : null;
};

// The records the ops of an entry name, each once (`parsed` as `parseEntry` answers: none for a marker or no entry).
const sidsOf = (parsed) => {
  const sids = [];
  if (parsed === null || parsed === undefined) return sids;
  const seen = new Set();
  for (let i = 0; i < parsed.ops.length; i++) {
    const { sid } = parsed.ops[i];
    if (typeof sid !== 'string' || seen.has(sid)) continue;
    seen.add(sid);
    sids.push(sid);
  }
  return sids;
};

// The newest stamp among the ops of an entry, 0 for none.
const newestTs = (ops) => {
  let newest = 0;
  for (let i = 0; i < ops.length; i++) {
    if (ops[i].ts > newest) newest = ops[i].ts;
  }
  return newest;
};

// A failure of the shared log as the manager reports it: `reason` names the half.
const failed = (reason, message, fields) =>
  new SyncomError(message, { code: 'ALX_ERR_SHARED_LOG_FAILED', reason, ...fields });

class SharedHub {
  #manager;
  #otel;
  #storage;
  #logger;
  #log;
  #topic;
  #inbox;
  #kv;
  #pageSize;
  #stopWait;
  #token = token();
  // The relay: the ops of this tick with their log positions, the chain every append runs on, the watermark (the
  // last position every op at or below which is in the topic; 0 for none), the positions above it that are (a Set:
  // a sorted array's insert and shift were O(n) each, O(n²) over a run held back by one position the peers' traffic
  // grows), and the recovery after a failed append.
  #buffer = [];
  #isFlushQueued = false;
  #appending = Promise.resolve();
  #appendedSeq = 0;
  #covered = new Set();
  #isBehind = false;
  #backoff = 0;
  #recoverTimer = null;
  #hasTold = false;
  // What this hub has to say beside its ops, on disk until the topic took it (src/sync/hubs/words.js), and the pause before
  // what it refused is said again.
  #words;
  #wordTimer = null;
  #wordBackoff = 0;
  // The kinds of the words the topic did not take that were told of, until it takes one.
  #toldWords = new Set();
  // The word of what was refused that waits to be said, for the next refusal to join — `{ word, refused, sids }` — and
  // when one was said last.
  #refusing = null;
  #refusedAt = 0;
  // A hub new to the topic, that asked what the others keep of the nodes and has no answer yet: `{ timer, others,
  // tellers }`, the timer that ends it (null until its question went by in the topic), the hubs whose entries it read
  // meanwhile and those that told it something, if in part.
  #asking = null;
  // The hubs whose asking this one is about to answer: a signal each, cut by another's answer.
  #answering = new Map();
  // The consumer: a loop per topic read, the cursors, their save, the ids passed lately and who waits for one.
  #isRunning = false;
  #stopping = null;
  #controller = null;
  #launching = null;
  #loops = [];
  #cursor = { topic: null, inbox: null };
  #isLoaded = false;
  #saving = Promise.resolve();
  #isSaveQueued = false;
  #saveTimer = null;
  #recent = [];
  #recentSet = new Set();
  #waiters = new Set();
  // The ring the feeds read: the topic's entries passed last, each's ordinal (`#ringNext` counting up, `#ringBase`
  // the first kept), and the feeds waiting for the next one.
  #ring = [];
  #ringOrdinal = new Map();
  #ringNext = 0;
  #ringBase = 0;
  #feedWaiters = new Set();
  #stuck = { topic: false, inbox: false };
  // The streams a gap was told of since the hub started (`#gapped`).
  #toldGaps = new Set();
  // A topic whose entry fails on the engine and is tried again, backed off (told once per run).
  #retrying = { topic: false, inbox: false };
  #inboxPassed = 0;
  // A read-only hub's vector, as the topic moves it; null while this hub writes.
  #shadow = null;
  // What a read-only hub forwarded and the topic has not shown yet: a client's stream held at it (`{ seq, at }` by
  // stream key), let go of as the shadow passes it, a writer drops it, or FORWARD_TTL passes.
  #forwarded = new Map();
  // What the pages a read-only hub forwarded named for the writer to land, by the node that pushed them: the host's
  // keys (an attachment's digest, record and name), each with when — "not yet" rather than "not named" to that
  // node, FORWARD_TTL long (`expects`). `{ keys, at }` a node, `at` its newest.
  #expected = new Map();
  // A writing hub's vector as its reads reflect it: every op offered (announced, so landed), none merely reserved —
  // what a hello and a snapshot's first page answer, so a client takes as seen nothing a page could lack.
  #relayed;
  // Several writers (`writers: 'many'`): what another instance appended it landed in the records they share — the
  // topic is shadowed, never applied; this hub relays its own and answers the two vectors joined.
  #isMany = false;
  #stats = { relayed: 0, appendFailures: 0, entries: 0, applied: 0, forwarded: 0, malformed: 0, holes: 0, dropped: 0 };

  constructor(
    manager,
    storage,
    { log, topic, inbox, stopWait = DEFAULT_STOP_WAIT },
    { kv, pageSize = DEFAULT_PAGE_SIZE, otel },
  ) {
    this.#manager = manager;
    this.#otel = otel;
    this.#storage = storage;
    this.#logger = storage.logger;
    this.#log = log;
    this.#topic = topic;
    this.#inbox = inbox;
    this.#stopWait = stopWait;
    this.#kv = kv;
    this.#words = new WordQueue(kv, storage.logger);
    this.#pageSize = pageSize;
    // Nothing is in flight at the open: what the log holds is what the records show.
    this.#relayed = { ...storage.vector };
    this.#isMany = storage.stats?.().writers?.mode === 'many';
  }

  get topic() {
    return this.#topic;
  }

  /** The inbox topic a read-only hub forwards pushes to, or false. */
  get inbox() {
    return this.#inbox;
  }

  /**
   * Whether a push this hub cannot land goes to a writer through the inbox: never under several writers, where no
   * instance reads it (each lands its own) — a follower of them refuses a push, as a hub without an inbox does.
   */
  get forwards() {
    return this.#inbox !== false && !this.#isMany;
  }

  /** What a hub over this log answers at hello as its epoch: the same on every hub, so a client keeps its cursor. */
  get epoch() {
    return `shared:${this.#topic}`;
  }

  get running() {
    return this.#isRunning;
  }

  // Lifecycle

  async start() {
    if (this.#isRunning) return;
    this.#isRunning = true;
    this.#controller = new AbortController();
    this.#stuck = { topic: false, inbox: false };
    this.#retrying = { topic: false, inbox: false };
    this.#toldGaps.clear();
    if (!this.#isLoaded) await this.#load();
    // The loops begin on the next turn of the event loop: what the first read
    // says — a cursor gone, a broker down — reaches a listener attached right
    // after the open, not nobody.
    this.#launching = setImmediate(() => this.#launch());
  }

  #launch() {
    this.#launching = null;
    if (!this.#isRunning) return;
    const readOnly = this.#storage.readOnly;
    // Every start recovers: what the log holds above the watermark goes to the topic — a hub joins the log with
    // its state, a hub stopped with ops waiting appends them, a hub whose last run ended behind catches up.
    if (!readOnly) {
      this.#isBehind = true;
      if (this.#cursor.topic === null) this.#ask();
      this.#recover();
    }
    this.#loops = [this.#consume('topic', this.#topic)];
    // Several writers take a push themselves: no follower forwards one, no inbox is read.
    if (!readOnly && !this.#isMany && this.#inbox !== false) this.#loops.push(this.#consume('inbox', this.#inbox));
  }

  stop() {
    // A second stop while one runs waits for it (it once returned at once).
    if (!this.#isRunning) return this.#stopping ?? Promise.resolve();
    this.#stopping = this.#stop();
    return this.#stopping;
  }

  async #stop() {
    this.#isRunning = false;
    if (this.#launching !== null) {
      clearImmediate(this.#launching);
      this.#launching = null;
    }
    this.#controller.abort();
    this.#answered();
    this.#endPause();
    this.#wordBackoff = 0;
    this.#toldWords.clear();
    if (this.#recoverTimer !== null) {
      clearTimeout(this.#recoverTimer);
      this.#recoverTimer = null;
    }
    for (const waiter of this.#waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(
        failed('stopped', 'The shared log was stopped before the marker was reached', { topic: this.#topic }),
      );
    }
    this.#waiters.clear();
    // The feeds read the log their own way while the consumer is stopped.
    this.#wakeFeeds();
    await Promise.allSettled(this.#loops);
    this.#loops = [];
    // An append the broker never answers does not hold the stop: what it carried is above the watermark, and the
    // next start appends it again — on a chain of its own, never behind the one that hung.
    // The loser's timer goes with the race: a stop that the append beat left a timer behind once.
    const waited = new AbortController();
    await Promise.race([this.#appending, idle(this.#stopWait, waited.signal)]);
    waited.abort();
    this.#appending = Promise.resolve();
    // A save waiting for its time is made now: the next start reads on from here.
    if (this.#saveTimer !== null) this.#flushCursor();
    await this.#saving;
  }

  /** The cursors, the relay's watermark and the counts — `sync.shared()`. */
  stats() {
    return {
      topic: this.#topic,
      inbox: this.#inbox,
      running: this.#isRunning,
      cursor: { ...this.#cursor },
      appended: this.#watermark(),
      covered: this.#covered.size,
      behind: this.#isBehind,
      words: this.#words.size,
      asking: this.#asking !== null,
      stuck: { ...this.#stuck },
      retrying: { ...this.#retrying },
      shadow: this.#shadow !== null,
      ...this.#stats,
    };
  }

  // The cursor, the inbox cursor and the watermark, from the kv: a text that
  // does not read is said and read as none. A read-only hub starts from the
  // oldest entry whatever is saved — the saved cursor is the writer's.
  async #load() {
    this.#isLoaded = true;
    let parsed = null;
    try {
      const text = await this.#kv.get(SHARED, CURSOR);
      if (text !== null) parsed = JSON.parse(text);
    } catch (error) {
      this.#logger.warn({ event: 'shared.cursor.unreadable', topic: this.#topic, err: error });
    }
    if (!this.#storage.readOnly) await this.#loadWords();
    if (!isPlainObject(parsed) || this.#storage.readOnly) return;
    this.#cursor.topic = this.#log.parseId(parsed.topic);
    this.#cursor.inbox = this.#log.parseId(parsed.inbox);
    // The watermark is a position of this log: another epoch's (the log began anew) is none.
    const appended = parseEventId(parsed.appended);
    this.#appendedSeq = appended !== null && appended.epoch === this.#storage.log.epoch ? appended.seq : 0;
  }

  async #loadWords() {
    try {
      await this.#words.load();
    } catch (error) {
      this.#logger.warn({ event: 'shared.words.unreadable', topic: this.#topic, err: error });
    }
  }

  // The watermark as an event id of this log, null while nothing is known to be in the topic.
  #watermark() {
    return this.#appendedSeq > 0 ? this.#storage.log.formatId(this.#appendedSeq) : null;
  }

  // A save of the cursors asked for: made once SAVE_EVERY ms from the first ask, whatever moved meanwhile.
  #saveCursor() {
    if (this.#storage.readOnly || this.#isSaveQueued || this.#saveTimer !== null) return;
    this.#saveTimer = setTimeout(() => this.#flushCursor(), SAVE_EVERY);
    this.#saveTimer.unref?.();
  }

  #flushCursor() {
    if (this.#saveTimer !== null) clearTimeout(this.#saveTimer);
    this.#saveTimer = null;
    if (this.#isSaveQueued) return;
    this.#isSaveQueued = true;
    this.#saving = this.#saving.then(() => this.#writeCursor());
  }

  async #writeCursor() {
    this.#isSaveQueued = false;
    const text = JSON.stringify({
      topic: this.#cursor.topic,
      inbox: this.#cursor.inbox,
      appended: this.#watermark(),
    });
    try {
      await this.#kv.put(SHARED, CURSOR, text, { atomic: true });
    } catch (error) {
      this.#logger.warn({ event: 'shared.cursor.failed', topic: this.#topic, err: error });
    }
  }

  // The relay

  /**
   * An op this hub accepted (`#fanOut`), with its log position: appended with the others of its tick — unless it
   * came from the topic, which holds it already: covered, never appended back.
   */
  offer(op, via, seq = null) {
    // Nothing of a hub that cannot write is its own to relay (a lost lease: what is announced after it is held).
    if (this.#storage.readOnly) return;
    vectorAdvance(this.#relayed, op);
    // This hub's own word of what a state it joined covers: its reads reflect that too. Left out, a client that joined
    // this hub's snapshot was handed a vector without the state's source, and every later op of it was a gap.
    if (op.type === 'advance' && op.origin === this.#storage.nodeId) vectorMerge(this.#relayed, op.vector);
    if (via !== null && via !== undefined && via.shared === true) {
      if (seq !== null) this.#cover(seq);
      return;
    }
    this.#buffer.push({ op, seq });
    if (this.#isFlushQueued) return;
    this.#isFlushQueued = true;
    queueMicrotask(() => this.#flush());
  }

  #flush() {
    this.#isFlushQueued = false;
    const items = this.#buffer;
    this.#buffer = [];
    if (items.length === 0) return;
    this.#appending = this.#appending.then(() => this.#append(items)).catch(NOOP);
  }

  async #append(items) {
    // Stopped, or behind: the ops are in the log above the watermark; the next start or the recovery carries them.
    if (!this.#isRunning || this.#isBehind) return;
    const ops = [];
    for (let i = 0; i < items.length; i++) {
      // At or below the watermark: a recovery carried it already.
      if (items[i].seq !== null && items[i].seq <= this.#appendedSeq) continue;
      ops.push(items[i].op);
    }
    if (ops.length === 0) return;
    try {
      await this.#appendPages(ops);
      this.#landed(items);
    } catch (error) {
      this.#fallBehind(error);
    }
  }

  async #appendPages(ops, node = this.#storage.nodeId) {
    const headers = { by: this.#token };
    for (let i = 0; i < ops.length; i += this.#pageSize) {
      await this.#log.append(this.#topic, entryText(node, ops.slice(i, i + this.#pageSize)), { headers });
    }
  }

  // A batch landed in the topic: its positions are covered; the watermark moves as far as the run from it is whole.
  #landed(items) {
    if (!this.#isRunning) return;
    this.#isBehind = false;
    this.#backoff = 0;
    this.#hasTold = false;
    this.#stats.relayed += items.length;
    if (this.#otel.enabled) this.#otel.recordShared('relayed', items.length);
    for (let i = 0; i < items.length; i++) {
      if (items[i].seq !== null) this.#cover(items[i].seq);
    }
  }

  // A position known to be in the topic: kept above the watermark, sorted, until the run from the watermark
  // reaches it — then the watermark moves over it (`#advance`). An op whose position the log holds but that was
  // never offered would hold the watermark; the recovery sets it straight from what the log holds.
  #cover(seq) {
    if (seq <= this.#appendedSeq || this.#covered.has(seq)) return;
    this.#covered.add(seq);
    this.#advance();
  }

  #advance() {
    let hasMoved = false;
    while (this.#covered.delete(this.#appendedSeq + 1)) {
      this.#appendedSeq++;
      hasMoved = true;
    }
    if (hasMoved) this.#saveCursor();
  }

  // Everything the log holds above `seq` was appended: the watermark is there, what was covered above it is let go.
  #reached(seq) {
    if (seq <= this.#appendedSeq) return;
    this.#appendedSeq = seq;
    for (const covered of this.#covered) {
      if (covered <= seq) this.#covered.delete(covered);
    }
    this.#saveCursor();
  }

  // An append that failed: nothing more is appended until the recovery lands
  // what the log holds above the watermark — told once per run of failures.
  #fallBehind(error) {
    this.#isBehind = true;
    this.#stats.appendFailures++;
    this.#otel.recordSharedEntry('failed');
    if (!this.#hasTold) {
      this.#hasTold = true;
      this.#logger.warn({ event: 'shared.append.failed', topic: this.#topic, err: error });
      const message = `An append to the shared log ${this.#topic} failed; what landed since is appended again once it answers`;
      notify(this.#manager, this.#logger, 'error', failed('append', message, { topic: this.#topic, cause: error }));
    }
    this.#backoff = this.#backoff === 0 ? BACKOFF : Math.min(this.#backoff * 2, MAX_BACKOFF);
    if (!this.#isRunning) return;
    // Jittered (±25 %), so hubs that failed together do not append again in step.
    this.#recoverTimer = setTimeout(() => this.#recover(), this.#backoff * (0.75 + Math.random() / 2));
    this.#recoverTimer.unref?.();
  }

  // Everything the log holds above the watermark, appended again — ops that
  // came from the topic among them, duplicates there that every consumer
  // drops — and the watermark moved to the last of them. A watermark the log
  // no longer reaches (compacted: a first start on a log that rolled, a long
  // outage) is told once and moved to the log's floor: what the log retains
  // joins the topic, what fell below reaches the other hubs through a snapshot
  // of this one.
  #recover() {
    this.#recoverTimer = null;
    if (!this.#isRunning) return;
    this.#appending = this.#appending.then(() => this.#appendBehind()).catch(NOOP);
  }

  async #appendBehind() {
    if (!this.#isRunning || !this.#isBehind) return;
    const { log } = this.#storage;
    let entries = log.since(this.#watermark());
    if (entries === null) {
      const appended = this.#watermark();
      this.#logger.warn({ event: 'shared.recover.lost', topic: this.#topic, appended });
      const message = `The log no longer reaches ${appended ?? 'its first op'}: what fell below is not in the shared log ${this.#topic}`;
      notify(this.#manager, this.#logger, 'error', failed('lost', message, { topic: this.#topic, appended }));
      this.#reached(log.floor - 1);
      entries = log.since(this.#watermark()) ?? [];
    }
    const ops = [];
    let last = this.#appendedSeq;
    for (let i = 0; i < entries.length; i++) {
      ops.push(entries[i].op);
      if (entries[i].seq > last) last = entries[i].seq;
    }
    try {
      await this.#appendPages(ops);
      if (!this.#isRunning) return;
      this.#isBehind = false;
      this.#backoff = 0;
      this.#hasTold = false;
      this.#stats.relayed += ops.length;
      if (this.#otel.enabled) this.#otel.recordShared('relayed', ops.length);
      this.#reached(last);
      await this.#sayWords();
    } catch (error) {
      this.#fallBehind(error);
    }
  }

  // A word of this hub's for the others, said as soon as the topic takes it: resolves once it is on disk.
  #say(kind, text) {
    const { kept } = this.#words.add(kind, text);
    this.#sayLater();
    return kept;
  }

  // On the chain of the appends, behind every op offered before: a hub that heard an op refused before it had the op
  // would take the op after.
  #sayLater() {
    this.#appending = this.#appending.then(() => this.#sayWords()).catch(NOOP);
  }

  // The words the topic did not take yet. While the relay is behind they wait for its recovery, which ends with them;
  // one the topic refuses is tried again after a pause of its own, and holds up no op.
  async #sayWords() {
    if (!this.#isRunning || this.#isBehind || this.#storage.readOnly) return;
    const isDue = (kind) => kind !== REFUSED || Date.now() - this.#refusedAt >= REFUSED_EVERY;
    const { failure, refused, said } = await this.#words.say((text, word) => {
      if (!this.#isRunning) throw failed('stopped', 'The shared log was stopped', { topic: this.#topic });
      return this.#sayWord(text, word);
    }, isDue);
    if (!this.#isRunning) return;
    if (said.has(REFUSED)) this.#refusedAt = Date.now();
    for (const kind of said) if (!refused.has(kind)) this.#toldWords.delete(kind);
    if (failure === null) {
      this.#endPause();
      this.#wordBackoff = 0;
      // What was refused since the last word of it.
      if (this.#words.size > 0) this.#sayIn(REFUSED_EVERY);
      return;
    }
    this.#untaken(refused, failure);
    // A try that a word made as it came, in the middle of a pause: the pause goes on as it was. Longer by every such try,
    // it was a minute within a second of failures, and a revoke waited that out with the broker long well.
    if (this.#wordTimer !== null) return;
    this.#wordBackoff = this.#wordBackoff === 0 ? BACKOFF : Math.min(this.#wordBackoff * 2, MAX_BACKOFF);
    this.#sayIn(this.#wordBackoff * (0.75 + Math.random() / 2));
  }

  #sayIn(ms) {
    this.#wordTimer = setTimeout(() => {
      this.#wordTimer = null;
      this.#sayLater();
    }, ms);
    this.#wordTimer.unref?.();
  }

  #endPause() {
    clearTimeout(this.#wordTimer);
    this.#wordTimer = null;
  }

  // Words the topic did not take, told once a run of failures of their kind: a refusal it never takes had a revoke that
  // failed after it go untold.
  #untaken(kinds, failure) {
    let isNews = false;
    for (const kind of kinds) {
      if (!this.#toldWords.has(kind)) isNews = true;
      this.#toldWords.add(kind);
    }
    if (!isNews) return;
    const waiting = this.#words.kinds();
    this.#logger.warn({ event: 'shared.word.failed', topic: this.#topic, words: waiting, err: failure });
    const message = `The shared log ${this.#topic} did not take what this hub has to say to the others (${Object.keys(waiting).join(', ')}): said again until it does`;
    const fields = { topic: this.#topic, words: waiting, cause: failure };
    notify(this.#manager, this.#logger, 'error', failed('word', message, fields));
  }

  // One word appended, `node` whose hub says it.
  async #sayWord(text, { kind, failures }, node = this.#storage.nodeId) {
    const headers = { by: this.#token };
    if (kind !== REFUSED) return void (await this.#log.append(this.#topic, text, { headers }));
    const { refused, sids } = JSON.parse(text);
    try {
      await this.#sayRefused(node, refused, new Set(sids));
    } catch (error) {
      if (failures === 0) throw error;
      // Refused before too: its size, where it goes without its records.
      for (let i = 0; i < refused.length; i += WORD_REFUSALS) {
        const page = refusedText(node, refused.slice(i, i + WORD_REFUSALS), null);
        await this.#log.append(this.#topic, page, { headers });
      }
      this.#logger.warn({ event: 'shared.word.lean', topic: this.#topic, refused: refused.length, err: error });
    }
  }

  // What was refused, with the records `sids` as they are now: in entries of no more than WORD_BYTES of them, but for a
  // record larger than that.
  async #sayRefused(node, refused, sids) {
    const headers = { by: this.#token };
    for (let i = 0; i < refused.length; i += WORD_REFUSALS) {
      let rest = refused.slice(i, i + WORD_REFUSALS);
      let waiting = new Set();
      for (let k = 0; k < rest.length; k++) if (sids.has(rest[k].sid)) waiting.add(rest[k].sid);
      while (rest.length > 0) {
        const { records, left } = await this.#storage[SOURCE].recordsOf(waiting, null, WORD_BYTES);
        const page = [];
        const later = [];
        for (let k = 0; k < rest.length; k++) (left.has(rest[k].sid) ? later : page).push(rest[k]);
        if (page.length > 0) await this.#log.append(this.#topic, refusedText(node, page, records), { headers });
        rest = later;
        waiting = left;
      }
    }
  }

  /**
   * The tail of ANOTHER slot's log — a slot no instance holds, whose hub never appended what its process wrote before
   * it went — appended to the topic under that slot's `node`, on this hub's chain, and that slot's watermark moved past
   * it (decision 3 of review №12: the maintenance leader's, src/database.js `#relaySlot`). `log` is the slot's log,
   * read only; `kv` the slot's kv, where its hub keeps the cursor. Answers how many ops went.
   */
  async relayOf({ node, log, kv }) {
    if (!this.#isRunning) return 0;
    let saved = null;
    try {
      const text = await kv.get(SHARED, CURSOR);
      if (text !== null) saved = JSON.parse(text);
    } catch {
      saved = null;
    }
    const appended = isPlainObject(saved) ? parseEventId(saved.appended) : null;
    const from = appended !== null && appended.epoch === log.epoch ? log.formatId(appended.seq) : null;
    // A watermark the slot's log no longer reaches: what it retains goes, as a start of its own hub would send it.
    const entries = log.since(from) ?? log.since(log.formatId(log.floor - 1)) ?? [];
    const words = new WordQueue(kv, this.#logger);
    await words.load();
    if (entries.length === 0 && words.size === 0) return 0;
    const ops = [];
    let last = 0;
    for (let i = 0; i < entries.length; i++) {
      ops.push(entries[i].op);
      if (entries[i].seq > last) last = entries[i].seq;
    }
    const run = this.#appending.then(() => this.#appendPages(ops, node)).then(() => this.#sayOf(words, node));
    this.#appending = run.catch(NOOP);
    await run;
    if (ops.length === 0) return 0;
    const cursor = isPlainObject(saved) ? saved : { topic: null, inbox: null };
    await kv.put(SHARED, CURSOR, JSON.stringify({ ...cursor, appended: log.formatId(last) }), { atomic: true });
    this.#stats.relayed += ops.length;
    if (this.#otel.enabled) this.#otel.recordShared('relayed', ops.length);
    return ops.length;
  }

  // What a slot nobody holds had to say, as its own hub would have.
  async #sayOf(words, node) {
    const { failure } = await words.say((text, word) => this.#sayWord(text, word, node));
    if (failure !== null) throw failure;
  }

  // The consumer

  async #consume(name, topic) {
    let backoff = 0;
    let hasTold = false;
    while (this.#isRunning) {
      const { signal } = this.#controller;
      const after = this.#cursor[name];
      try {
        const read = this.#log.read(topic, after === null ? { from: 'earliest', signal } : { after, signal });
        for await (const entry of read) {
          if (!this.#isRunning) return;
          backoff = 0;
          hasTold = false;
          if (!(await this.#take(name, topic, entry))) return;
        }
        // The read ended without an abort — the log closed, a tail that ends: read again from the cursor.
      } catch (error) {
        if (!this.#isRunning) return;
        if (error?.code === 410 || error?.code === 400) {
          this.#lostCursor(name, topic, error);
          continue;
        }
        if (!hasTold) {
          hasTold = true;
          this.#logger.warn({ event: 'shared.read.failed', topic, err: error });
        }
      }
      if (!this.#isRunning) return;
      backoff = backoff === 0 ? BACKOFF : Math.min(backoff * 2, MAX_BACKOFF);
      await idle(backoff * (0.75 + Math.random() / 2), this.#controller.signal);
    }
  }

  // The cursor names a position the log no longer has — trimmed past, or
  // another log's: everything it retains is read from the oldest, what fell
  // between is told once.
  #lostCursor(name, topic, error) {
    const cursor = this.#cursor[name];
    this.#cursor[name] = null;
    if (name === 'topic') this.#ringLost();
    this.#saveCursor();
    this.#logger.warn({ event: 'shared.cursor.lost', topic, cursor, err: error });
    const message = `The shared log ${topic} no longer has ${cursor}: read from its oldest entry; what fell between is not here`;
    notify(this.#manager, this.#logger, 'error', failed('gone', message, { topic, cursor, cause: error }));
    // What was said of the nodes meanwhile among it.
    if (name === 'topic') this.#ask();
  }

  // One entry: this hub's own passed, a marker passed, the rest applied — or,
  // on a hub that cannot write, folded into the shadow vector. False stops
  // the loop: the inbox is not this hub's to land any more, or an entry a
  // rule refused three times (`stuck`, reported; `sync.stop()` and `start()`
  // read it again) — an entry the engine refused is tried again until it lands.
  async #take(name, topic, entry) {
    this.#stats.entries++;
    // A hole: a number the log handed out whose entry never came (a crashed appender's). Told — what it carried is
    // in no one's hands but the appender's, whose recovery appends it again when it comes back — and passed.
    if (entry.value === null) {
      this.#stats.holes++;
      this.#otel.recordSharedEntry('hole');
      this.#logger.warn({ event: 'shared.hole', topic, id: entry.id });
      const message = `The shared log ${topic} has a hole at ${entry.id}: an appender's entry never came`;
      notify(this.#manager, this.#logger, 'error', failed('hole', message, { topic, cursor: entry.id }));
      this.#cursor[name] = entry.id;
      this.#passed(entry.id);
      if (name === 'topic') this.#ringPush(entry);
      this.#saveCursor();
      return true;
    }
    const headers = entry.headers;
    const isOwn = headers !== undefined && headers !== null && headers.by === this.#token;
    if (isOwn) this.#heardOwn(entry);
    else {
      const parsed = parseEntry(entry.value);
      if (name === 'topic') this.#heardOf(parsed);
      if (parsed === undefined) {
        this.#stats.malformed++;
        this.#otel.recordSharedEntry('malformed');
        this.#logger.warn({ event: 'shared.entry.malformed', topic, id: entry.id });
      } else if (parsed !== null) {
        if (parsed.dropped !== undefined) {
          // A writer let a follower know what it did not take of an inbox entry: the holds let go.
          if (this.#storage.readOnly) this.#release(parsed.dropped);
        } else if (parsed.ask === true) this.#answer(parsed.node);
        else if (wordOf(parsed) !== null) {
          if (!(await this.#adopt(name, topic, entry, parsed))) return false;
        } else if (this.#storage.readOnly || this.#isMany) {
          if (name === 'inbox') return false;
          await this.#shadowAdvance(parsed.ops, parsed.node);
        } else if (parsed.landed !== undefined) {
          // A follower kept bytes in the store this hub reads: sent on to the hosts this hub dials.
          for (let i = 0; i < parsed.landed.length; i++) this.#manager.adoptBlob?.(parsed.landed[i]);
        } else if (parsed.ops.length > 0 && !(await this.#apply(name, topic, entry, parsed))) return false;
      }
    }
    this.#cursor[name] = entry.id;
    this.#otel.recordSharedEntry('passed');
    this.#passed(entry.id);
    if (name === 'topic') this.#ringPush(entry);
    this.#saveCursor();
    // What the writer landed of the inbox is no one else's to read: trimmed past the cursor now and then.
    if (name === 'inbox' && ++this.#inboxPassed >= INBOX_TRIM_EVERY) {
      this.#inboxPassed = 0;
      this.#trimInbox(topic, entry.id);
    }
    return true;
  }

  // What another hub said, taken as an op of its is: again until it lands, never passed over — its cursor past it, this
  // hub would grant what that one took back, or hold a write everybody else was told is refused.
  #adopt(name, topic, entry, parsed) {
    const { revoked, binding, tables } = parsed;
    const manager = this.#manager;
    return this.#land(name, topic, entry, async () => {
      if (revoked !== undefined) await manager.adoptRevocation(revoked.node, revoked.marks);
      else if (binding !== undefined) await manager.adoptBinding(binding);
      else if (tables === undefined) await manager.adoptRefused(parsed);
      else await this.#adoptTables(parsed);
    });
  }

  // A page of what another hub keeps of the nodes, in answer to a hub that asked: this one, or one this one was about to
  // answer itself and need not, once it was told all. Taken whenever it comes: rows merge in any order, and a hub that
  // waited for it no more once dropped it, and granted for good what the others hold back.
  async #adoptTables({ to, tables, isLast }) {
    if (isLast) this.#answering.get(to)?.abort();
    if (to !== this.#storage.nodeId) return;
    const { revoked, nodes } = tables;
    for (let i = 0; i < revoked.length; i++) await this.#manager.adoptRevocation(revoked[i].node, revoked[i].marks);
    for (let i = 0; i < nodes.length; i++) await this.#manager.adoptBinding(nodes[i]);
    if (isLast) this.#answered();
    // The next page has as long.
    else if (this.#asking !== null) this.#waitForAnswer();
  }

  // A hub that has no place in the topic — new to it, or away for longer than it keeps — asks the others what they keep
  // of the nodes: the entries that said so may be gone. Several writers share one medium, and have it there.
  #ask() {
    if (this.#isMany || this.#storage.readOnly || this.#asking !== null) return;
    this.#asking = { timer: null, others: new Set(), tellers: new Set() };
    this.#say('ask', askText(this.#storage.nodeId)).catch(NOOP);
  }

  // Whether an answer can be on its way at all: the question went by, and everything before it was read. Counted from the
  // start of the hub, a topic of a few seconds' reading had the wait over before the question was reached.
  #heardOwn({ value }) {
    if (this.#asking !== null && this.#asking.timer === null && parseEntry(value)?.ask === true) this.#waitForAnswer();
  }

  // Who else there is in the topic, while this hub waits for one of them.
  #heardOf(parsed) {
    if (this.#asking === null || parsed === null || parsed === undefined || parsed.ask === true) return;
    const { others, tellers } = this.#asking;
    if (parsed.tables !== undefined && parsed.to === this.#storage.nodeId) tellers.add(parsed.node);
    else others.add(parsed.node);
  }

  #waitForAnswer() {
    clearTimeout(this.#asking.timer);
    this.#asking.timer = setTimeout(() => this.#unanswered(), ASK_WAIT);
    this.#asking.timer.unref?.();
  }

  // Nobody told it all. No news where nobody else ever wrote to the topic, or each that did said what it has, being as
  // new as this one; what any other took back may be granted here, until somebody says it again.
  #unanswered() {
    const { others, tellers } = this.#asking;
    this.#answered();
    const silent = [];
    for (const node of others) if (!tellers.has(node) && node !== this.#storage.nodeId) silent.push(node);
    if (silent.length === 0) return;
    this.#logger.warn({ event: 'shared.ask.unanswered', topic: this.#topic, hubs: silent });
    const message = `No hub of the shared log ${this.#topic} said what was taken back from the nodes and whose they are: this one may grant what another holds back`;
    notify(this.#manager, this.#logger, 'error', failed('unanswered', message, { topic: this.#topic, hubs: silent }));
  }

  #answered() {
    clearTimeout(this.#asking?.timer);
    this.#asking = null;
  }

  // Another hub asked: told what this one keeps, unless a third told all first.
  #answer(to) {
    if (this.#storage.readOnly || to === this.#storage.nodeId) return;
    this.#answering.get(to)?.abort();
    const cut = new AbortController();
    this.#answering.set(to, cut);
    const signal = AbortSignal.any([cut.signal, this.#controller.signal]);
    this.#answerLater(to, signal)
      .catch((error) => this.#logger.warn({ event: 'shared.answer.failed', topic: this.#topic, to, err: error }))
      .finally(() => {
        if (this.#answering.get(to) === cut) this.#answering.delete(to);
      });
  }

  async #answerLater(to, signal) {
    await idle(Math.random() * ANSWER_SPREAD, signal);
    if (signal.aborted) return;
    const { nodeId } = this.#storage;
    // One that asks itself tells what it has, if nothing, and that it is not all.
    const isWhole = this.#asking === null;
    for await (const { tables, isLast } of this.#manager.tables(this.#pageSize)) {
      const isEmpty = tables.revoked.length + tables.nodes.length === 0;
      if (isWhole || isLast || !isEmpty) await this.#say('tables', tablesText(nodeId, to, tables, isLast && isWhole));
    }
  }

  #trimInbox(topic, id) {
    if (typeof this.#log.trimBefore !== 'function') return;
    this.#log
      .trimBefore(topic, id)
      .catch((error) => this.#logger.warn({ event: 'shared.inbox.trim.failed', topic, cursor: id, err: error }));
  }

  async #apply(name, topic, entry, parsed) {
    const via = { url: null, node: parsed.node };
    if (name === 'inbox') via.inbox = true;
    else via.shared = true;
    const isInbox = name === 'inbox';
    const bound = isInbox ? parsed.scopes : null;
    // The records of what is refused are said to the hubs, not answered to anybody.
    const options = { via, peer: via, bound, recordBytes: 0 };
    // The hubs of one log are one host between them: each takes the others' word of what a state they joined covers,
    // or every later op of its source, read from the topic, is a gap here and for the clients of this hub. A pusher's
    // only where the follower that forwarded it was told to.
    if (!isInbox || parsed.relay === true) {
      options.adoptFrom = parsed.node;
      options.scopes = bound;
    }
    // The inbox is a client's push a follower could not land: the writer's rule rules it as it rules a push.
    if (isInbox && typeof this.#manager.authorizeWrite === 'function') options.authorize = this.#manager.authorizeWrite;
    // Who is behind the client, and whose name its ops may carry, are the word of the hub that knows its users.
    if (isInbox && parsed.principal !== undefined) via.principal = parsed.principal;
    if (isInbox && parsed.actor !== undefined) options.author = { origin: parsed.node, actor: parsed.actor };
    const work = async () => {
      const result = await this.#storage.applyRemote(parsed.ops, options);
      this.#stats.applied += result.applied;
      if (this.#otel.enabled) {
        this.#otel.recordShared('applied', result.applied);
        this.#otel.recordSharedLag(Math.max(0, Date.now() - newestTs(parsed.ops)));
      }
      if (isInbox) await this.#judged(topic, entry, parsed, result);
      else if (result.gapped !== undefined) this.#gapped(topic, entry, result.gapped);
    };
    return this.#land(name, topic, entry, work, () => this.#shadowAdvance(parsed.ops, parsed.node));
  }

  // `work` done over an entry, again until it is: false where the loop ends with it. `shadow`: what is left to do of it
  // once this hub cannot write.
  async #land(name, topic, entry, work, shadow = null) {
    let backoff = 0;
    for (let attempt = 1; ; attempt++) {
      try {
        await work();
        this.#retrying[name] = false;
        return true;
      } catch (error) {
        if (!this.#isRunning) return false;
        if (this.#storage.readOnly) {
          // The lease went while the entry was applied: from here on the topic is shadowed, the inbox left.
          if (name === 'inbox') return false;
          await shadow?.();
          return true;
        }
        // Closed under the apply: the loop ends with the hub.
        if (error?.code === 'ALX_ERR_CLOSED') return false;
        this.#logger.warn({ event: 'shared.entry.failed', topic, id: entry.id, attempt, err: error });
        this.#otel.recordSharedEntry('retried');
        // A rule's refusal is the same at every try — a hook that throws, a bug (a TypeError): three times and the
        // topic is stuck, for someone to look at. The engine's is not — the medium down, a lease late, a group the
        // log refused: tried again, backed off, until it lands; told once per run.
        const isDeterministic = error?.code === 'ALX_ERR_HOOK_FAILED' || error instanceof TypeError;
        if (isDeterministic) {
          if (attempt >= MAX_APPLY_RETRIES) {
            this.#stuck[name] = true;
            this.#otel.recordSharedEntry('stuck');
            const message = `An entry of the shared log ${topic} (${entry.id}) failed to apply ${attempt} times: nothing past it is taken until sync.stop() and start()`;
            notify(
              this.#manager,
              this.#logger,
              'error',
              failed('stuck', message, { topic, cursor: entry.id, cause: error }),
            );
            return false;
          }
          await idle(BACKOFF * attempt, this.#controller.signal);
          continue;
        }
        if (!this.#retrying[name]) {
          this.#retrying[name] = true;
          const message = `An entry of the shared log ${topic} (${entry.id}) failed to apply (${error?.code ?? error?.name ?? 'error'}): tried again until it lands`;
          notify(
            this.#manager,
            this.#logger,
            'error',
            failed('apply', message, { topic, cursor: entry.id, attempt, cause: error }),
          );
        }
        backoff = backoff === 0 ? BACKOFF : Math.min(backoff * 2, MAX_BACKOFF);
        await idle(backoff * (0.75 + Math.random() / 2), this.#controller.signal);
      }
    }
  }

  // What the writer would not take of an inbox entry — a rule's refusal or a record out of scope (logged withheld,
  // so it reaches the topic), a forged, an unsigned op, a gap (not logged: the stream's hold at the follower would
  // stand until FORWARD_TTL) — told as a push tells it (`refused`, `via: 'inbox'`), and what is not in this hub's
  // vector after the apply named in the topic (`dropped`), for the followers to let go of.
  async #judged(topic, entry, parsed, result) {
    const node = parsed.node;
    const tell = (reason, count) => {
      if (count === 0) return;
      const event = { node, reason, count, via: 'inbox' };
      if (parsed.principal !== undefined) event.principal = parsed.principal;
      notify(this.#manager, this.#logger, 'refused', event);
    };
    tell('rule', refusedFor(result.refused, 'rule'));
    tell('ahead', refusedFor(result.refused, 'ahead'));
    tell('actor', refusedFor(result.refused, 'actor'));
    tell('scope', result.outOfScope);
    tell('forged', result.forged);
    tell('unsigned', result.unsigned);
    tell('equivocation', result.equivocations);
    // The client heard nothing: its push was answered by the hub that forwarded it, before anybody judged it.
    if (result.refused !== undefined) await this.tellRefused(result.refused, new Set(result.left));
    const { vector } = this.#storage;
    const dropped = [];
    for (let i = 0; i < parsed.ops.length; i++) {
      const op = parsed.ops[i];
      const key = opKey(op);
      if ((Object.hasOwn(vector, key) ? vector[key] : 0) < op.seq) dropped.push([key, op.seq]);
    }
    if (dropped.length === 0) return;
    this.#stats.dropped += dropped.length;
    this.#otel.recordShared('dropped', dropped.length);
    try {
      const text = droppedText(this.#storage.nodeId, dropped, entry.id);
      await this.#log.append(this.#topic, text, { headers: { by: this.#token } });
    } catch (error) {
      // Best effort: the followers' holds lapse by FORWARD_TTL without it.
      this.#logger.warn({ event: 'shared.dropped.failed', topic, inbox: entry.id, err: error });
    }
  }

  // The shadow vector moved by what the topic holds — the one way it moves — and the holds it passed let go of.
  async #shadowAdvance(ops, node) {
    const shadow = (this.#shadow ??= { ...this.#storage.vector });
    for (let i = 0; i < ops.length; i++) {
      vectorAdvance(shadow, ops[i]);
      // What the writer took with the word of the hub that appended it: by the rule it took it by, or its own whole.
      if (ops[i].type === 'advance' && ops[i].origin === node) {
        const { vector } = ops[i];
        const isOwn = node === this.#storage.nodeId;
        const news = isOwn ? vector : (await this.#wordOf(ops[i], (key) => seqAt(shadow, key), null)).news;
        if (news !== null) vectorMerge(shadow, news);
      }
      const key = opKey(ops[i]);
      const held = this.#forwarded.get(key);
      if (held !== undefined && held.seq <= shadow[key]) this.#forwarded.delete(key);
    }
  }

  // Ops of a stream read from the topic past what this hub holds of it: gone here, and told once a stream. A hub
  // counted them and said nothing.
  #gapped(topic, entry, streams) {
    const untold = untoldOf(streams, this.#toldGaps);
    if (untold === null) return;
    this.#logger.warn({ event: 'shared.gaps', topic, id: entry.id, streams: untold });
    const message = `The shared log ${topic} holds ops past what this hub has of their streams: they are not taken`;
    notify(this.#manager, this.#logger, 'error', failed('gap', message, { topic, cursor: entry.id, streams: untold }));
  }

  // The holds a writer's `dropped` entry names, let go of: the client's stream is read from the shadow again.
  #release(dropped) {
    for (let i = 0; i < dropped.length; i++) {
      const pair = dropped[i];
      const key = pair[0];
      const seq = pair[1];
      const held = this.#forwarded.get(key);
      if (held !== undefined && held.seq <= seq) this.#forwarded.delete(key);
    }
  }

  // An entry of the topic passed, kept for the feeds; the oldest let go of past RING; every feed waiting woken.
  #ringPush(entry) {
    this.#ring.push({ id: entry.id, value: entry.value, headers: entry.headers });
    this.#ringOrdinal.set(entry.id, this.#ringNext++);
    if (this.#ring.length > RING) {
      const gone = this.#ring.shift();
      this.#ringOrdinal.delete(gone.id);
      this.#ringBase++;
    }
    this.#wakeFeeds();
  }

  // What the consumer passes next does not follow what it passed last: the ring begins anew. A feed waiting in it reads
  // the log from its own cursor, which says that the position is gone; over the hole it went on, and a pipeline never
  // handed over what fell between, a client took the ops after it for a gap.
  #ringLost() {
    this.#ring = [];
    this.#ringOrdinal.clear();
    this.#ringBase = this.#ringNext;
    this.#wakeFeeds();
  }

  // Where the entry `id` sits in the ring, -1 for none: behind it, ahead of what the consumer passed, or not of the
  // topic.
  #ringIndex(id) {
    const ordinal = this.#ringOrdinal.get(id);
    return ordinal === undefined ? -1 : ordinal - this.#ringBase;
  }

  #wakeFeeds() {
    if (this.#feedWaiters.size === 0) return;
    const woken = [...this.#feedWaiters];
    this.#feedWaiters.clear();
    for (let i = 0; i < woken.length; i++) woken[i]();
  }

  // Until the consumer passes an entry, the hub stops, or the feed's signal aborts.
  #waitFeed(signal) {
    return new Promise((resolve) => {
      const done = () => {
        this.#feedWaiters.delete(done);
        signal?.removeEventListener?.('abort', done);
        resolve();
      };
      this.#feedWaiters.add(done);
      signal?.addEventListener?.('abort', done, { once: true });
    });
  }

  // A feed over the topic from `after`: from the ring where the cursor is in it, woken as the consumer passes the
  // next; from a read of the log's own where it is not — behind the ring, ahead of the consumer, or the consumer
  // stopped — until an entry the ring holds comes by, and over to the ring then. A read of the log that ends ends
  // the feed, which its caller reads again from its cursor.
  async *#feed(after, signal) {
    let cursor = after;
    for (;;) {
      if (signal?.aborted) return;
      if (this.#isRunning && this.#ringIndex(cursor) !== -1) {
        for (;;) {
          if (signal?.aborted) return;
          if (!this.#isRunning) break;
          const index = this.#ringIndex(cursor);
          if (index === -1) break;
          if (index + 1 < this.#ring.length) {
            const entry = this.#ring[index + 1];
            cursor = entry.id;
            yield entry;
            continue;
          }
          await this.#waitFeed(signal);
        }
        continue;
      }
      let isCaught = false;
      for await (const entry of this.#log.read(this.#topic, { after: cursor, signal })) {
        if (signal?.aborted) return;
        cursor = entry.id;
        yield entry;
        if (this.#isRunning && this.#ringIndex(entry.id) !== -1) {
          isCaught = true;
          break;
        }
      }
      if (!isCaught) return;
    }
  }

  #passed(id) {
    this.#recent.push(id);
    this.#recentSet.add(id);
    if (this.#recent.length > RECENT) this.#recentSet.delete(this.#recent.shift());
    for (const waiter of this.#waiters) {
      if (waiter.id !== id) continue;
      clearTimeout(waiter.timer);
      this.#waiters.delete(waiter);
      waiter.resolve();
    }
  }

  // What the hosting side asks

  /**
   * The vector this hub answers at hello and on a snapshot's first page: a read-only hub's as the topic moved it;
   * a writing hub's as its reads reflect it — every op announced, none merely reserved in the log.
   */
  vector() {
    if (this.#isMany && !this.#storage.readOnly) {
      // What this hub relayed and what the others did, which it shadowed: the records hold both.
      const joined = { ...this.#relayed };
      if (this.#shadow !== null) vectorMerge(joined, this.#shadow);
      return joined;
    }
    if (!this.#storage.readOnly) return this.#relayed;
    return this.#shadow ?? (this.#shadow = { ...this.#storage.vector });
  }

  /**
   * The topic from `after` on, live — what a `changes` feed reads: the shape of a log's read, served from the
   * consumer's ring where the cursor is in it (one read of the log per hub, however many feeds), the log's own read
   * where it is not.
   */
  read(after, signal) {
    return { ready: Promise.resolve(), [Symbol.asyncIterator]: () => this.#feed(after, signal) };
  }

  /**
   * A position of the topic as of now, for a pipeline to rebuild from: a marker appended, its id. Whatever an instance
   * appended before it had landed. Never where the consumer stands: one behind what the topic keeps, or on a cursor
   * saved before the topic was trimmed, stands where nothing can be read from. No snapshot's `mark()`: what this hub
   * has still to append is handed over once more, so nothing of its own is waited for.
   */
  position() {
    return this.#log.append(this.#topic, markText(this.#storage.nodeId), { headers: { by: this.#token } });
  }

  /**
   * The topic as a pipeline follows it under several writers: from the position `after` (as `turns` yielded it, or
   * `position()` made it) on, live, an entry a time as `{ id, node, sids }` — the appender's node id and the records
   * its ops name, each once; none for a marker, a hole, an entry of no ops or a text that is no entry. A position
   * that is not the log's rejects ALX_ERR_SHARED_LOG_FAILED `gone`; a read that ends ends the turns, read again from
   * the last id.
   */
  async *turns(after, signal) {
    const cursor = this.#log.parseId(after);
    const gone = (cause) => {
      const message = `The shared log ${this.#topic} no longer has ${after}`;
      return failed('gone', message, { topic: this.#topic, cursor: after, cause });
    };
    if (cursor === null || cursor === undefined) throw gone(undefined);
    try {
      for await (const entry of this.#feed(cursor, signal)) {
        const parsed = entry.value === null ? null : parseEntry(entry.value);
        // `ts`: the newest stamp of its ops — how far behind the writes a pipeline handles them (its lag).
        const ts = parsed === null || parsed === undefined ? 0 : newestTs(parsed.ops);
        yield { id: entry.id, node: parsed?.node ?? null, sids: sidsOf(parsed), ts: ts > 0 ? ts : null };
      }
    } catch (error) {
      // Trimmed past, or another log's: the codes wrpc's brokers and `mongoSharedLog` answer.
      if (error?.code === 410 || error?.code === 400) throw gone(error);
      throw error;
    }
  }

  /**
   * A marker appended to the topic: the position a snapshot's first page is taken at. Behind every op offered so
   * far (the tick's batch flushed first, the append chained after it), so what the vector claims is in the topic
   * before the marker or on the page; refused while the relay is behind — the topic lacks ops of this hub then,
   * and no position in it is the page's.
   */
  mark() {
    this.#flush();
    const marked = this.#appending.then(() => {
      if (this.#isBehind) {
        const message = `The relay of the shared log ${this.#topic} is behind: no snapshot can be positioned until it recovers`;
        throw failed('behind', message, { topic: this.#topic });
      }
      return this.#log.append(this.#topic, markText(this.#storage.nodeId), { headers: { by: this.#token } });
    });
    this.#appending = marked.catch(NOOP);
    return marked;
  }

  /** What was taken back from a node, its marks here, said to every other hub: resolves once the word is on disk. */
  tellRevocation(node, marks) {
    return this.#say('revoked', revokedText(this.#storage.nodeId, node, marks));
  }

  /** The same once some of it was given back: the row has it, and a word that is lost leaves the others holding on. */
  async tellGivenBack(node, marks) {
    await this.#kept(this.#say('revoked', revokedText(this.#storage.nodeId, node, marks)));
  }

  /**
   * Ops a host refused, undone here, or refused here of a client's push another hub forwarded: said to every hub, to
   * undo and to tell the peers it feeds — with the records `sids`, as they are when it is said. One word for what is
   * refused until then.
   */
  async tellRefused(refused, sids) {
    const open = this.#refusing;
    if (open !== null && open.refused.length + refused.length <= WORD_REFUSALS) {
      const all = { refused: open.refused.concat(refused), sids: [...new Set([...open.sids, ...sids])] };
      const kept = this.#words.amend(open.word, JSON.stringify(all));
      if (kept !== null) {
        Object.assign(open, all);
        return void (await this.#kept(kept));
      }
    }
    const said = { refused, sids: [...sids] };
    const { word, kept } = this.#words.add(REFUSED, JSON.stringify(said));
    this.#refusing = { word, ...said };
    this.#sayLater();
    await this.#kept(kept);
  }

  /** Whose a node is, bound or released on this hub, said to the others. */
  async tellBinding(row) {
    await this.#kept(this.#say('binding', bindingText(this.#storage.nodeId, row)));
  }

  // A word nobody waits on the medium for: where it did not take it, the word is said from memory.
  async #kept(keeping) {
    try {
      await keeping;
    } catch (error) {
      this.#logger.warn({ event: 'shared.word.unkept', topic: this.#topic, err: error });
    }
  }

  /**
   * A key a page `node` pushed here named, forwarded for the writer to land (the host's: an attachment's digest,
   * record and name): remembered FORWARD_TTL, `MAX_EXPECTED` at most, the oldest let go.
   */
  expect(node, key) {
    const now = Date.now();
    let held = this.#expected.get(node);
    if (held === undefined) this.#expected.set(node, (held = { keys: new Map(), at: now, lost: 0 }));
    held.at = now;
    held.keys.delete(key);
    held.keys.set(key, now);
    // The node's own bound: one peer's pages never cost another its wait. What goes is forgotten, and said so.
    if (held.keys.size > MAX_EXPECTED) {
      held.keys.delete(held.keys.keys().next().value);
      held.lost = now;
    }
  }

  /**
   * Whether `node` pushed a page naming `key` that this hub forwarded and the writer may not have landed yet — "not
   * yet" rather than "not named", to the node that said it and to no other. Past FORWARD_TTL it is forgotten.
   */
  expects(node, key) {
    const held = this.#expected.get(node);
    if (held === undefined) return false;
    const now = Date.now();
    const at = held.keys.get(key);
    // Not remembered: named by no page — or by one let go past the bound, which this hub cannot tell from it.
    if (at === undefined) return now - held.lost <= FORWARD_TTL;
    if (now - at <= FORWARD_TTL) return true;
    held.keys.delete(key);
    return false;
  }

  /**
   * Bytes a read-only hub kept in the engine's store (a peer's upload), told to the writer through the inbox: the
   * store is the one it reads, and it may dial hosts that wait for them. Tried LANDED_TRIES times, backed off, while
   * the hub runs; untold after that (said: `shared.landed.failed`), they go up at the writer's next look at what
   * waits — its next hello to the host that waits for them.
   */
  landed(digest) {
    if (!this.#storage.readOnly || !this.forwards) return;
    void this.#tellLanded(digest);
  }

  async #tellLanded(digest) {
    const text = landedText(this.#storage.nodeId, [digest]);
    let failure = null;
    for (let attempt = 0, backoff = LANDED_BACKOFF; attempt < LANDED_TRIES; attempt++, backoff *= 2) {
      const signal = this.#controller?.signal ?? null;
      if (attempt > 0) await idle(backoff * (0.75 + Math.random() / 2), signal);
      if (signal?.aborted) break;
      try {
        await this.#log.append(this.#inbox, text, { headers: { by: this.#token } });
        return;
      } catch (error) {
        failure = error;
      }
    }
    if (failure === null) return;
    this.#logger.warn({ event: 'shared.landed.failed', topic: this.#inbox, digest, err: failure });
  }

  /** Resolves once the consumer passed the entry `id`; rejects after `timeout` ms. */
  reached(id, timeout = REACH_TIMEOUT) {
    if (this.#recentSet.has(id)) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const waiter = { id, resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        this.#waiters.delete(waiter);
        const message = `The shared log's consumer did not reach ${id} within ${timeout} ms`;
        reject(failed('marker', message, { topic: this.#topic, cursor: id }));
      }, timeout);
      waiter.timer.unref?.();
      this.#waiters.add(waiter);
    });
  }

  // What this hub holds of a stream as `forward` counts it: what the page moved, else the shadow, or what was
  // forwarded past it and the topic has not shown yet.
  #heldOf(key, shadow, seqs) {
    if (Object.hasOwn(seqs, key)) return seqs[key];
    const shown = seqAt(shadow, key);
    const forwarded = this.#forwarded.get(key);
    return forwarded !== undefined && forwarded.seq > shown ? forwarded.seq : shown;
  }

  // The streams a relay's word covers past what is held, laid into `seqs`: by the writer's own rule, the pusher's
  // scopes included — what the writer does not take is another client's to bring. False where it says nothing new.
  async #foretold(op, shadow, seqs, scopes) {
    const { news } = await this.#wordOf(op, (key) => this.#heldOf(key, shadow, seqs), scopes);
    if (news !== null) Object.assign(seqs, news);
    return news !== null;
  }

  // What the writer takes of a word, asked of the database it writes: the same rule over the same keys.
  #wordOf(op, heldOf, scopes) {
    return this.#storage[SOURCE].wordOf(op, heldOf, scopes);
  }

  /**
   * A client's push on a hub that cannot write, forwarded to the inbox for a
   * writer to land: held to the shadow vector as a push is held to the log's
   * — a duplicate dropped, a gap not taken — and to what was forwarded and the
   * topic has not shown yet (a burst's next page follows at once); the shadow
   * itself moves on topic entries alone, so a writer's refusal is never acked
   * for good, and a hold lapses after FORWARD_TTL. Answers what a push answers.
   */
  async forward(ops, from) {
    const { node, scopes, isRelay } = from;
    const shadow = this.vector();
    const now = Date.now();
    for (const item of this.#forwarded) {
      const key = item[0];
      const held = item[1];
      if (now - held.at > FORWARD_TTL) this.#forwarded.delete(key);
    }
    for (const item of this.#expected) {
      const pusher = item[0];
      const held = item[1];
      if (now - held.at > FORWARD_TTL) this.#expected.delete(pusher);
    }
    const result = {
      vector: {},
      applied: 0,
      skipped: 0,
      duplicates: 0,
      gaps: 0,
      malformed: 0,
      unsigned: 0,
      forged: 0,
      outOfScope: 0,
      equivocations: 0,
      forwarded: true,
    };
    const taking = [];
    const seqs = {};
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      if (!isWellFormed(op)) {
        result.malformed++;
        continue;
      }
      const key = opKey(op);
      const held = this.#heldOf(key, shadow, seqs);
      const isWord = isRelay && op.type === 'advance' && op.origin === node;
      if (op.seq <= held) {
        result.duplicates++;
        // A relay's word said again (src/sync/manager.js `#sayAgain`): the writer's to take now, if it says anything.
        if (isWord && (await this.#foretold(op, shadow, seqs, scopes))) taking.push(op);
        continue;
      }
      if (op.seq !== held + 1) {
        result.gaps++;
        if (result.gapped === undefined) result.gapped = {};
        if (!Object.hasOwn(result.gapped, key)) result.gapped[key] = { held, offered: op.seq };
        continue;
      }
      seqs[key] = op.seq;
      taking.push(op);
      // The word of a relay: the ops behind it are judged by it, here as at the writer.
      if (isWord) await this.#foretold(op, shadow, seqs, scopes);
    }
    if (taking.length === 0) return result;
    const headers = { by: this.#token };
    for (let i = 0; i < taking.length; i += this.#pageSize) {
      const text = inboxText(taking.slice(i, i + this.#pageSize), from);
      await this.#log.append(this.#inbox, text, { headers });
    }
    for (const key of Object.keys(seqs)) this.#forwarded.set(key, { seq: seqs[key], at: now });
    result.vector = seqs;
    result.applied = taking.length;
    this.#stats.forwarded += taking.length;
    this.#otel.recordShared('forwarded', taking.length);
    return result;
  }
}

module.exports = { DEFAULT_TOPIC, normalizeShared, parseEntry, SharedHub };
