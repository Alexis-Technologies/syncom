'use strict';

// `createDatabase(options)`, checked and defaulted before a Database is built: the plain
// values — the backend, the schema and the hooks are normalized by their own
// modules. Every message names the option the way the caller wrote it.

const { isPlainObject, isRecordSid } = require('./shape.js');
const { PENDING_MAX, createPlugins } = require('./plugin.js');
const { ArgumentError } = require('./argument-errors.js');
const { MAX_TIMER, isPeriod } = require('./sleep.js');

const DEFAULT_CACHE = 5000;
const DEFAULT_FLUSH_EVERY = 64;
// A peer's stamp this far ahead of this node's wall clock is a broken clock,
// not a concurrent write: observing it would move every later stamp here —
// and, through replication, everywhere — into the future for good.
const DEFAULT_MAX_SKEW = 86_400_000;

const LOCK_KEYS = ['staleAfter', 'poll', 'timeout'];
// How long `lock: 'wait'` waits before ALX_ERR_LOCKED unless `timeout` says otherwise (Infinity waits for good): a
// holder that never lets go once kept an open waiting forever.
const DEFAULT_LOCK_WAIT = 60 * 1000;
const LOCK_KNOWN = new Set(LOCK_KEYS);
// The least a lease's length and a waiter's poll may be, in ms, and the most a timer takes.
const LOCK_FLOORS = { staleAfter: 30, poll: 1 };

// `createDatabase({ lock })`: `'fail'` (the default), `'wait'`, `false`, or an object
// `{ mode, staleAfter, poll, timeout }` for the lockfile's knobs. `null`
// here means no lock at all.
const normalizeLock = (lock) => {
  if (lock === false) return null;
  if (lock === 'wait') return { mode: 'wait', timeout: DEFAULT_LOCK_WAIT };
  if (lock === undefined || lock === 'fail') return { mode: 'fail' };
  if (!isPlainObject(lock)) {
    throw new ArgumentError("createDatabase({ lock }): lock must be 'fail', 'wait', false or an object");
  }
  const { mode = 'fail', ...rest } = lock;
  if (mode !== 'fail' && mode !== 'wait') {
    throw new ArgumentError("createDatabase({ lock }): lock.mode must be 'fail' or 'wait'");
  }
  const options = { mode };
  for (const key of LOCK_KEYS) {
    const value = rest[key];
    if (value === undefined) continue;
    if (typeof value !== 'number' || !(value > 0)) {
      throw new ArgumentError(`createDatabase({ lock }): lock.${key} must be a positive number`);
    }
    // `staleAfter` and `poll` are timers' periods: the lease beats every third of the one, a waiter asks again
    // every other — a number no timer takes (Infinity, past 2^31 − 1) or too small to be a period beat every ms.
    const floor = LOCK_FLOORS[key];
    if (floor !== undefined && !(isPeriod(value) && value >= floor)) {
      throw new ArgumentError(
        `createDatabase({ lock }): lock.${key} must be ${floor} to ${MAX_TIMER} ms, a whole number`,
      );
    }
    options[key] = value;
  }
  const { signal } = rest;
  if (signal !== undefined) {
    if (typeof signal?.aborted !== 'boolean' || typeof signal.addEventListener !== 'function') {
      throw new ArgumentError('createDatabase({ lock }): lock.signal must be an AbortSignal');
    }
    options.signal = signal;
  }
  for (const key of Object.keys(rest)) {
    if (!LOCK_KNOWN.has(key) && key !== 'signal') {
      throw new ArgumentError(`createDatabase({ lock }): unknown key '${key}'`);
    }
  }
  if (mode === 'wait' && options.timeout === undefined) options.timeout = DEFAULT_LOCK_WAIT;
  return options;
};

// A database's name: what it is called among its instances, in logs, events, spans and messages — 128 characters at
// most, no control character.
const NAME_MAX = 128;
const checkName = (name) => {
  if (typeof name !== 'string' || name.length === 0 || name.length > NAME_MAX) {
    throw new ArgumentError(`createDatabase({ name }): name must be a string of 1 to ${NAME_MAX} characters`);
  }
  for (let i = 0; i < name.length; i++) {
    const code = name.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      throw new ArgumentError('createDatabase({ name }): name must hold no control character');
    }
  }
  return name;
};

const positiveInteger = (value, message) => {
  if (!Number.isInteger(value) || value < 1) throw new ArgumentError(message);
  return value;
};

// How long a record file may lag the log by default: one frame.
const DEFAULT_DEFER = 16;
// Several instances writing one database at once (`writers: 'many'`): a slot each, a pool of so many by default, a
// write tried again so many times when another instance moved its records first.
const DEFAULT_SLOTS = 64;
const DEFAULT_RETRIES = 8;
// The pause between two tries of a write another instance moved first: `step` ms doubled at every try, jittered,
// `max` at most — long enough for an instance that writes one record over and over to drain its queue.
const DEFAULT_BACKOFF = Object.freeze({ step: 4, max: 250 });
const BACKOFF_KEYS = ['step', 'max'];
// How often the maintenance leader relays the tail of a slot no instance holds to a shared log (`writers.relay`, ms):
// a slot's lease ages out in 30 s, so a dead process's writes reach the clients within a minute.
const DEFAULT_RELAY = 30_000;
const WRITER_KEYS = new Set(['mode', 'instance', 'slots', 'retries', 'backoff', 'retryFor', 'onConflict', 'relay']);
// A slot's own name, as a lock's (src/named-lock.js): letters, digits, `_ @ - .`, 128 at most, no leading dot.

// `writers.backoff`: `{ step, max }`, ms a timer takes (0: no pause), `step` no more than `max`.
const normalizeBackoff = (backoff) => {
  if (backoff === undefined) return DEFAULT_BACKOFF;
  if (!isPlainObject(backoff)) throw new ArgumentError('createDatabase({ writers }): writers.backoff is { step, max }');
  for (const key of Object.keys(backoff)) {
    if (key !== 'step' && key !== 'max') {
      throw new ArgumentError(`createDatabase({ writers }): unknown key 'backoff.${key}'`);
    }
  }
  const { step = DEFAULT_BACKOFF.step, max = DEFAULT_BACKOFF.max } = backoff;
  const given = { step, max };
  for (const key of BACKOFF_KEYS) {
    const value = given[key];
    if (typeof value !== 'number' || !(value >= 0 && value <= MAX_TIMER)) {
      throw new ArgumentError(`createDatabase({ writers }): writers.backoff.${key} must be 0 to ${MAX_TIMER} ms`);
    }
  }
  if (step > max) throw new ArgumentError('createDatabase({ writers }): writers.backoff.step is no more than its max');
  return given;
};

// `writers`: `'one'` (the database held by one instance — the lock, or the engine's lease) or `'many'` (each
// instance through a slot of its own), or the object form: `{ mode, instance, slots, retries, backoff, retryFor,
// onConflict, relay }` — four say how a write another instance moved first is made again: so many tries, the pause
// between them, for so long at most, and the application's own word on each (`false` gives the write up); `relay`
// how often the maintenance leader relays to a shared log what a slot no instance holds left unrelayed.
const normalizeWriters = (writers) => {
  // `isGiven`: one writer asked for by name — what makes a database several instances wrote one writer's again.
  if (writers === undefined || writers === 'one') return { mode: 'one', isGiven: writers === 'one' };
  if (writers === 'many') {
    return {
      mode: 'many',
      instance: null,
      slots: DEFAULT_SLOTS,
      retries: DEFAULT_RETRIES,
      backoff: DEFAULT_BACKOFF,
      retryFor: Infinity,
      onConflict: null,
      relay: DEFAULT_RELAY,
    };
  }
  if (!isPlainObject(writers)) {
    throw new ArgumentError("createDatabase({ writers }): writers must be 'one', 'many' or an object");
  }
  for (const key of Object.keys(writers)) {
    if (!WRITER_KEYS.has(key)) throw new ArgumentError(`createDatabase({ writers }): unknown key '${key}'`);
  }
  const { mode = 'many', instance = null, slots = DEFAULT_SLOTS, retries = DEFAULT_RETRIES } = writers;
  if (mode !== 'one' && mode !== 'many') {
    throw new ArgumentError("createDatabase({ writers }): writers.mode must be 'one' or 'many'");
  }
  if (mode === 'one') {
    // One writer has no slot and makes no write again: what would be read by nobody is refused, not ignored.
    for (const key of Object.keys(writers)) {
      if (key !== 'mode') throw new ArgumentError(`createDatabase({ writers }): writers.${key} is several writers'`);
    }
    return { mode: 'one', isGiven: true };
  }
  if (instance !== null && !isRecordSid(instance)) {
    throw new ArgumentError('createDatabase({ writers }): writers.instance is a name of letters, digits, _ @ - .');
  }
  const slotCount = positiveInteger(slots, 'createDatabase({ writers }): writers.slots must be a positive integer');
  const tries = positiveInteger(retries, 'createDatabase({ writers }): writers.retries must be a positive integer');
  const { retryFor = Infinity, onConflict = null } = writers;
  if (typeof retryFor !== 'number' || !(retryFor > 0)) {
    throw new ArgumentError('createDatabase({ writers }): writers.retryFor must be a positive number of ms');
  }
  if (onConflict !== null && typeof onConflict !== 'function') {
    throw new ArgumentError('createDatabase({ writers }): writers.onConflict must be a function');
  }
  const backoff = normalizeBackoff(writers.backoff);
  const { relay = DEFAULT_RELAY } = writers;
  if (typeof relay !== 'number' || !(relay >= 1 && relay <= MAX_TIMER)) {
    throw new ArgumentError(`createDatabase({ writers }): writers.relay must be 1 to ${MAX_TIMER} ms`);
  }
  return { mode: 'many', instance, slots: slotCount, retries: tries, backoff, retryFor, onConflict, relay };
};

const normalizeStorageOptions = (options) => {
  // `open('./path')` would otherwise open the default directory in silence.
  if (options === null || typeof options !== 'object') {
    throw new ArgumentError('createDatabase() takes an options object: createDatabase({ path, ... })');
  }
  const { maxListeners } = options;
  if (maxListeners !== undefined && !(Number.isInteger(maxListeners) && maxListeners > 0)) {
    throw new ArgumentError('createDatabase({ maxListeners }): maxListeners must be a positive integer');
  }
  const lock = normalizeLock(options.lock);
  // The name is the database's own, the path where it lives: one stands for the other where it is not given.
  const isNamed = options.name !== undefined;
  if (isNamed) checkName(options.name);
  if (options.closeDuplicates !== undefined && typeof options.closeDuplicates !== 'boolean') {
    throw new ArgumentError('createDatabase({ closeDuplicates }): closeDuplicates must be a boolean');
  }
  const path = options.path || options.name || 'syncom';
  // A follower: reads what another instance writes through the same engine, writes nothing, holds no lock.
  if (options.readOnly !== undefined && typeof options.readOnly !== 'boolean') {
    throw new ArgumentError('createDatabase({ readOnly }): readOnly must be a boolean');
  }
  // The cache keeps the last `cache.max` entries read or written (a live
  // Record pins its own); `integrity: 'lazy'` trusts a record file on the
  // cold read instead of re-verifying it against its block.
  const max = options.cache?.max;
  const cacheMax =
    max === undefined
      ? DEFAULT_CACHE
      : positiveInteger(max, 'createDatabase({ cache }): cache.max must be a positive integer');
  // Who keeps a unique key's values: the catalog's map in memory, or the storage too (a reservation per value,
  // kept at every landing); a key's own `check` in the schema says otherwise for that key.
  const writers = normalizeWriters(options.writers);
  const isMany = writers.mode === 'many';
  // Several writers: the storage checks every unique key (a reservation is claimed in the write set), and a write
  // lands at once (the landing is the commit) — a deferred one would be another instance's to overwrite.
  const { unique = isMany ? 'storage' : 'catalog' } = options;
  if (unique !== 'catalog' && unique !== 'storage') {
    throw new ArgumentError("createDatabase({ unique }): unique must be 'catalog' or 'storage'");
  }
  if (isMany && unique === 'catalog') {
    throw new ArgumentError("createDatabase({ unique }): writers: 'many' checks a unique key by the storage alone");
  }
  if (isMany && options.defer !== undefined && options.defer !== 0) {
    throw new ArgumentError("createDatabase({ defer }): writers: 'many' lands every write at once (defer: 0)");
  }
  // A follower of several writers (`readOnly` beside `writers: 'many'`, or over a database marked so) holds no slot:
  // it takes nothing a lock would hold, and what only a writer of several refuses is no refusal of its.
  const isWriting = isMany && options.readOnly !== true;
  // A slot is held by a lock whatever is asked, and a second instance of the process over the path is another
  // slot's, never a duplicate to close: what several writers would not act on is refused.
  if (isWriting && options.lock === false) {
    throw new ArgumentError(
      "createDatabase({ lock }): writers: 'many' holds its slot by a lock — lock: false has none",
    );
  }
  if (isWriting && options.closeDuplicates === true) {
    throw new ArgumentError("createDatabase({ closeDuplicates }): writers: 'many' opens beside its other instances");
  }
  const { integrity = 'verify' } = options;
  if (integrity !== 'verify' && integrity !== 'lazy') {
    throw new ArgumentError("createDatabase({ integrity }): integrity must be 'verify' or 'lazy'");
  }
  // `chain: false` keeps no hash-linked log of what this node applied —
  // a hub that only replicates has nothing to audit and saves two file
  // writes per record; with no block to check against, reads are lazy.
  if (options.chain !== undefined && typeof options.chain !== 'boolean') {
    throw new ArgumentError('createDatabase({ chain }): chain must be a boolean');
  }
  const isChained = options.chain !== false;
  const every = options.catalog?.flushEvery;
  const flushEvery =
    every === undefined
      ? DEFAULT_FLUSH_EVERY
      : positiveInteger(every, 'createDatabase({ catalog }): catalog.flushEvery must be a positive integer');
  if (options.getSid !== undefined && typeof options.getSid !== 'function') {
    throw new ArgumentError('createDatabase({ getSid }): getSid must be a function');
  }
  // Who writes: a string, or a function asked per write (the signed-in
  // user). It rides on the op as a claim — see Database#actorOf.
  if (options.actor !== undefined && typeof options.actor !== 'string' && typeof options.actor !== 'function') {
    throw new ArgumentError('createDatabase({ actor }): actor must be a string or a function');
  }
  // The text index behind `$text`: a function asked once per searchable
  // entity — `createSearch()` from @alexify/syncom/search, or your own.
  if (options.search !== undefined && typeof options.search !== 'function') {
    throw new ArgumentError(
      'createDatabase({ search }): search must be a function (entity) => TextIndex — createSearch() from @alexify/syncom/search',
    );
  }
  const scope = options.sync?.scope;
  // How far ahead of this node's clock a peer's stamp may be before the op
  // is refused as malformed rather than observed — see src/replication/apply.js.
  const maxSkew = options.sync?.maxSkew;
  if (maxSkew !== undefined && !(typeof maxSkew === 'number' && maxSkew > 0)) {
    throw new ArgumentError(
      'createDatabase({ sync }): maxSkew must be a positive number of milliseconds (Infinity to disable)',
    );
  }
  // How much pending work a list or text field takes from ops that ran ahead
  // of what they depend on before an op is refused — see src/text/sequence.js.
  const pendingMax = options.sync?.pendingMax;
  if (pendingMax !== undefined && !((Number.isInteger(pendingMax) && pendingMax > 0) || pendingMax === Infinity)) {
    throw new ArgumentError('createDatabase({ sync }): pendingMax must be a positive integer (Infinity to disable)');
  }
  // Record files may lag the log by this many ms (0: never; 16 by default,
  // a frame): the log is durable at once and a crash replays the batch, so
  // the writes of one record within the window coalesce into one file and
  // one block — see the DeferredWindow (src/defer.js).
  const defer = options.defer;
  // A timer takes 2^31 − 1 ms at most: past it Node fires after 1 ms.
  if (defer !== undefined && !(Number.isInteger(defer) && defer >= 0 && defer <= 2 ** 31 - 1)) {
    throw new ArgumentError(
      'createDatabase({ defer }): defer must be a non-negative integer of milliseconds, 2^31 − 1 at most',
    );
  }
  // Signed ops: 'verify' signs this node's and checks a peer's when it
  // carries a signature; 'require' refuses unsigned ones too; false does
  // neither. The node id is the signing key in every mode — see src/replication/apply.js.
  const signatures = options.sync?.signatures;
  if (signatures !== undefined && signatures !== 'verify' && signatures !== 'require' && signatures !== false) {
    throw new ArgumentError("createDatabase({ sync }): signatures must be 'verify', 'require' or false");
  }
  // A host that says at hello it holds more of this node's own streams than
  // its log (ALX_ERR_REWOUND): 'report' moves them past the host's only on proof —
  // this node's own op at that seq, signed by its key — 'adopt' on the
  // host's word. See src/sync/manager.js.
  const rewind = options.sync?.rewind;
  if (rewind !== undefined && rewind !== 'report' && rewind !== 'adopt') {
    throw new ArgumentError("createDatabase({ sync }): rewind must be 'report' or 'adopt'");
  }
  // The plugins this database runs with — the kinds beyond registers,
  // counters and sets, and the API modules — as one registry per instance
  // (src/plugin.js); nothing is registered process-wide.
  const plugins = createPlugins(options.plugins ?? []);
  return {
    path,
    name: isNamed ? options.name : path,
    isNamed,
    closeDuplicates: options.closeDuplicates === true,
    maxListeners,
    durable: options.durable === true,
    lock,
    readOnly: options.readOnly === true,
    unique,
    writers,
    cacheMax,
    chained: isChained,
    verify: isChained && integrity === 'verify',
    flushEvery,
    getSid: options.getSid ?? null,
    actor: options.actor ?? null,
    search: options.search ?? null,
    // Encrypt every record at rest by default; a per-call `{ encrypted }`
    // still overrides. Encrypted records are local — see Database#saveData.
    encrypted: options.encrypted === true,
    scope: typeof scope === 'function' ? scope : null,
    maxSkew: maxSkew ?? DEFAULT_MAX_SKEW,
    pendingMax: pendingMax ?? PENDING_MAX,
    defer: defer ?? (isMany ? 0 : DEFAULT_DEFER),
    signatures: signatures ?? 'verify',
    rewind: rewind ?? 'report',
    plugins,
  };
};

module.exports = { DEFAULT_DEFER, normalizeStorageOptions };
