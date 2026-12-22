'use strict';

// An engine over a message port (@alexify/syncom/engines): `serveEngine(engine,
// port, { allow })` answers the engine contract on one side — a worker, a
// SharedWorker, Electron's main process — and `remoteEngine(port, { name,
// capabilities, timeout })` is the same engine on the other, every call a
// message and its answer, so the I/O runs off the thread the database lives
// on; `connectEngine(port)` asks the served side what it is first. The
// database stays where it is opened — the seqs are minted there — and only
// its bytes cross the port.
//
// On the wire (structured clones): `{ id, hello: true }` → `{ id, ok: { name,
// capabilities } }`; `{ id, open: path, options }` → `{ id, ok: handle }`;
// `{ id, h, store, method, args }` → `{ id, ok: value, log? }` or `{ id,
// error }`, `log` the log store's getters after a log call (the OpLog reads
// them at once, so the proxy keeps the last answer); `{ id, h, subscribe:
// true }` → events `{ event: id, message }` until `{ id, h, unsubscribe }`;
// `{ id, h, lock: options }` → `{ id, ok: { id: lockId, gen, expiresAt } }` and `{ id, h, mutex: { name, options } }`
// → `{ id, ok: { id: lockId, token, expiresAt } }` (a named lock the engine holds), `{ lost: lockId, error }`
// once when the lease goes, `{ leaseEvent: lockId, lease: event }` as the lease lives. A callback never crosses: `onFail` is `ok: false`
// with the error beside it, `entriesBetween` the entries it would answer —
// the scrubbed ones alone — sent along. A record's `_id` crosses as the
// medium answered it, in a record read and in `write`'s `{ assigned }` — the
// Map as its entries, rebuilt on this side (a port need not clone a Map).
//
// The served side trusts the port as it trusts the process, no further: a
// call names a store and a method of the contract (src/engine.js) and
// nothing else — not a `lock`, a files engine's `fsi`, an inherited
// `valueOf` — every key, sid, tag, path and reservation is checked before a
// store sees it (a key becomes a file name there, a value a filter), `remove(path)` takes
// what this port opened or what `allow` lists, and an answer that does not
// clone crosses as an error. A port that closes, a worker that exits, fails
// every call waiting and every call after as `ALX_ERR_ENGINE_UNREACHABLE`; so does a
// call past `timeout`. Requires engine.js, shape.js, errors.js, blobs/door.js,
// write-set.js and wire-error.js only — the port is the platform's (worker_threads,
// a browser's MessageChannel).

const { checkEngine, checkEngineDb, capabilitiesOf, isKvKey, isKvNamespace } = require('../engine.js');
const { isDigest, checkBlobBytes, MAX_STORED_BYTES } = require('../blobs/door.js');
const { checkWriteSet } = require('../write-set.js');
const { isRecordSid } = require('../shape.js');
const { SyncomError, ArgumentError } = require('../errors.js');
const { packError, unpackError } = require('../wire-error.js');

const LOG_GETTERS = ['journaled', 'sealedTo', 'open', 'segments', 'corrupt', 'health'];
// A call's arguments are its own, a short fixed list: more is no call of the contract's.
const ARGS_MAX = 4;

const refused = (what) => new ArgumentError(`serveEngine(): ${what}`);
// The longest period a timer takes, in ms.
const MAX_TIMER = 2 ** 31 - 1;
// The longest prefix a `kv.list` is asked for over the port: a name's tickets ask for 129 characters.
const MAX_PREFIX = 256;
// The databases one port may hold open on the served side at once.
const MAX_HANDLES = 1024;
// A blob's digest: hex, 64 characters (SHA-256) — the contract's `isDigest`.
const digest = (value) => {
  if (!isDigest(value)) throw refused(`${JSON.stringify(value)} is not a digest`);
};
const text = (value, what) => {
  if (typeof value !== 'string') throw refused(`${what} is a text`);
  return value;
};
const key = (value, what) => {
  if (!isKvKey(value)) throw refused(`${JSON.stringify(value)} is not a ${what}`);
  return value;
};
const namespace = (value) => {
  if (!isKvNamespace(value)) throw refused(`${JSON.stringify(value)} is not a namespace`);
  return value;
};
const recordSid = (value) => {
  if (!isRecordSid(value)) throw refused(`${JSON.stringify(value)} is not a record sid`);
  return value;
};
const integer = (value, what) => {
  if (!Number.isSafeInteger(value)) throw refused(`${what} is an integer`);
  return value;
};
const list = (value, what) => {
  if (!Array.isArray(value)) throw refused(`${what} is a list`);
  return value;
};
// A pause a signal cuts short, its timer and listener let go of either way.
const pause = (ms, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted) return void resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, Math.max(0, ms));
    signal?.addEventListener('abort', done, { once: true });
  });

const plain = (value, what) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw refused(`${what} is an object`);
  return value;
};
// A seq of the log: a positive safe integer — one past 2^53 walked the served side's scrub without end.
const seqOf = (value, what) => {
  if (!Number.isSafeInteger(value) || value < 1) throw refused(`${what} is a positive safe integer`);
  return value;
};
// The entries a scrub was handed whose seqs lie in `[from, to]`, in seq order — the ones held walked, never every
// integer between (a range to 2^53 never ended).
const heldBetween = (held) => (from, to) => {
  const seqs = [];
  for (const seq of held.keys()) if (seq >= from && seq <= to) seqs.push(seq);
  seqs.sort((a, b) => a - b);
  const out = [];
  for (let i = 0; i < seqs.length; i++) out.push(held.get(seqs[i]));
  return out;
};
// What a group's append says: `{ first, last, sealedTo }` and nothing else — a group's write set (`with`) does not
// cross the port (several writers' alone, and no proxy is one of them): it reached the engine unchecked.
const APPEND_OPTIONS = new Set(['first', 'last', 'sealedTo']);
const appendOptions = (options) => {
  plain(options, 'options');
  for (const option of Object.keys(options)) {
    if (option === 'with') throw refused("log.append's `with` (a group's write set) does not cross the port");
    if (!APPEND_OPTIONS.has(option)) throw refused(`log.append takes no ${JSON.stringify(option)}`);
  }
  if (options.first !== undefined) seqOf(options.first, 'first');
  if (options.last !== undefined) seqOf(options.last, 'last');
  if (options.sealedTo !== undefined) integer(options.sealedTo, 'sealedTo');
  return options;
};
// A number of ms a timer takes: 1 to 2^31 − 1.
const periodOf = (value, what) => {
  if (!Number.isInteger(value) || value < 1 || value > MAX_TIMER) throw refused(`${what} is a number of ms`);
  return value;
};
// What a lease may be asked over a port: how long it lasts and how often it is asked again, each a number a timer
// takes — an object there was an expression of the caller's in MongoDB's pipeline, run by the server — and whether
// it stands in the line of its name's waiters. The engine is asked to hold or to refuse at once, whatever the
// message says: a wait is the other side's (a try a call), since one that waited here took its lock after its port
// had closed, with nobody left to let go of it.
const leaseOptions = (given, label) => {
  const { staleAfter, poll, queue } = plain(given ?? {}, label);
  const options = { mode: 'fail' };
  if (staleAfter !== undefined) options.staleAfter = periodOf(staleAfter, `${label}: staleAfter`);
  if (poll !== undefined) options.poll = periodOf(poll, `${label}: poll`);
  if (queue !== undefined) {
    if (typeof queue !== 'boolean') throw refused(`${label}: queue is a boolean`);
    options.queue = queue;
  }
  return options;
};
const pathOf = (value) => {
  if (typeof value !== 'string' || value.length === 0) throw refused('a path is a text');
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) throw refused('a path holds no control character');
  }
  return value;
};

// What a write set made, as it crosses: the `_id`s it assigned as entries — none where the engine answered nothing.
const assignedOver = (written) => {
  const out = [];
  const assigned = written?.assigned;
  if (assigned instanceof Map) {
    for (const entry of assigned) out.push(entry);
  }
  return { assigned: out };
};

// What a port may call of a database, store by store, and what each call
// takes: checked before the store sees it. A store's method not here does
// not exist over the port.
const kvKey = (ns, k) => {
  namespace(ns);
  key(k, 'key');
};
const kvValue = (ns, k, value) => {
  kvKey(ns, k);
  text(value, 'a value');
};
const oneSid = (sid) => {
  recordSid(sid);
};
const pieceName = (sid, name) => {
  recordSid(sid);
  key(name, 'piece');
};
const copyKey = (tag, sid) => {
  key(tag, 'tag');
  recordSid(sid);
};
const tagName = (tag) => {
  key(tag, 'tag');
};
// A unique key's entity and key: non-empty texts, as a write set's reservation names them (src/write-set.js).
const uniqueName = (value, what) => {
  if (typeof value !== 'string' || value.length === 0) throw refused(`${what} is a non-empty text`);
};
const uniqueKey = (entity, k) => {
  uniqueName(entity, 'an entity');
  uniqueName(k, 'a unique key');
};
const CHECKS = Object.freeze({
  kv: Object.freeze({
    get: kvKey,
    has: kvKey,
    list: (ns, options) => {
      namespace(ns);
      // `{ prefix }`, a hint of the keys asked for: a text a key could begin with, or nothing.
      if (options === undefined) return;
      plain(options, 'options');
      const { prefix } = options;
      if (prefix !== undefined && (typeof prefix !== 'string' || prefix.length > MAX_PREFIX)) {
        throw refused('a prefix is a text of 256 characters at most');
      }
    },
    put: (ns, k, value, options) => {
      kvValue(ns, k, value);
      if (options !== undefined) plain(options, 'options');
    },
    remove: kvKey,
    create: kvValue,
  }),
  records: Object.freeze({
    get: oneSid,
    raw: oneSid,
    has: oneSid,
    getMany: (sids) => {
      list(sids, 'sids');
      for (let i = 0; i < sids.length; i++) recordSid(sids[i]);
    },
    sids: (options) => {
      if (options === undefined) return;
      plain(options, 'options');
      if (options.after !== undefined && options.after !== null) recordSid(options.after);
      if (options.limit !== undefined && !(typeof options.limit === 'number' && options.limit > 0)) {
        throw refused('limit is a positive number');
      }
    },
  }),
  pieces: Object.freeze({
    get: pieceName,
    getMany: (sid, names) => {
      recordSid(sid);
      list(names, 'names');
      for (let i = 0; i < names.length; i++) key(names[i], 'piece');
    },
    remove: pieceName,
  }),
  blobs: Object.freeze({
    get: digest,
    has: digest,
    list: () => {},
    put: (name, bytes) => {
      digest(name);
      if (!(bytes instanceof Uint8Array)) throw refused('a blob is a Uint8Array');
      checkBlobBytes(bytes, 'serveEngine() blobs.put', MAX_STORED_BYTES);
    },
    remove: digest,
  }),
  uniques: Object.freeze({
    get: (entity, k, value) => {
      uniqueKey(entity, k);
      text(value, 'a value');
    },
    list: (entity, k, options) => {
      uniqueKey(entity, k);
      if (options === undefined) return;
      plain(options, 'options');
      if (options.after !== undefined && options.after !== null) text(options.after, 'after');
      if (options.limit !== undefined && !(typeof options.limit === 'number' && options.limit > 0)) {
        throw refused('limit is a positive number');
      }
    },
    count: () => {},
  }),
  copies: Object.freeze({
    get: copyKey,
    has: copyKey,
    sids: tagName,
    put: (tag, sid, copy) => {
      copyKey(tag, sid);
      text(copy, 'a copy');
    },
    remove: copyKey,
    drop: tagName,
  }),
  log: Object.freeze({
    load: () => {},
    append: (entries, headers, options) => {
      list(entries, 'entries');
      if (headers !== null && headers !== undefined) list(headers, 'headers');
      appendOptions(options);
    },
    seal: (entries, from, to) => {
      list(entries, 'entries');
      integer(from, 'from');
      integer(to, 'to');
    },
    sealed: (to) => {
      integer(to, 'to');
    },
    drop: (range) => {
      plain(range, 'a segment');
      integer(range.from, 'from');
      integer(range.to, 'to');
    },
    saveIndex: (index) => {
      plain(index, 'an index');
    },
    scrub: (seqs, options, entries) => {
      list(seqs, 'seqs');
      for (let i = 0; i < seqs.length; i++) seqOf(seqs[i], 'a seq');
      plain(options, 'options');
      list(entries, 'entries');
    },
  }),
});
const STORES = Object.freeze(Object.keys(CHECKS));

const unreachable = (reason, fields = {}) =>
  new SyncomError(`remoteEngine(): the served engine is unreachable (${reason})`, {
    code: 'ALX_ERR_ENGINE_UNREACHABLE',
    reason,
    ...fields,
    cause: null,
  });

// A port as `{ send, listen, onClose }`: Node's MessagePort speaks
// `on('message')` with the data, a browser's `addEventListener` with an
// event; the other side gone is a MessagePort's `close`, a Worker's `exit` —
// and its `error` (a worker's uncaught exception: unheard, it crashed this
// process) or a `messageerror` (a message that does not deserialize: the
// call it answered waited for good), each told as the reason it is.
const portOf = (port) => {
  if (typeof port?.postMessage !== 'function') throw new ArgumentError('the port has no postMessage()');
  const send = (message, transfer) =>
    transfer === undefined ? port.postMessage(message) : port.postMessage(message, transfer);
  const isNodePort = typeof port.on === 'function';
  const listen = (fn) => {
    if (isNodePort) {
      port.on('message', fn);
      return () => port.off?.('message', fn) ?? port.removeListener?.('message', fn);
    }
    const onEvent = (event) => fn(event.data);
    port.addEventListener('message', onEvent);
    port.start?.();
    return () => port.removeEventListener('message', onEvent);
  };
  const onClose = (fn) => {
    const closed = () => fn('closed');
    const errored = () => fn('error');
    if (isNodePort) {
      port.on('close', closed);
      port.on('exit', closed);
      port.on('error', errored);
      port.on('messageerror', errored);
      return () => {
        port.off?.('close', closed);
        port.off?.('exit', closed);
        port.off?.('error', errored);
        port.off?.('messageerror', errored);
      };
    }
    port.addEventListener?.('close', closed);
    port.addEventListener?.('error', errored);
    port.addEventListener?.('messageerror', errored);
    return () => {
      port.removeEventListener?.('close', closed);
      port.removeEventListener?.('error', errored);
      port.removeEventListener?.('messageerror', errored);
    };
  };
  return { send, listen, onClose };
};

const logState = (log) => {
  const state = {};
  for (let i = 0; i < LOG_GETTERS.length; i++) state[LOG_GETTERS[i]] = log[LOG_GETTERS[i]];
  return state;
};

/**
 * Answers the engine contract over `port` for `engine`: `{ close() }` stops
 * answering and closes every database opened through it. `allow` lists the
 * paths the port may open and remove; without it a port opens any path and
 * removes only what it opened.
 */
const serveEngine = (engine, port, { allow = null, logger = null } = {}) => {
  const inner = checkEngine(engine, 'serveEngine()');
  if (allow !== null && !Array.isArray(allow)) throw new ArgumentError('serveEngine(): allow is a list of paths');
  const allowed = allow === null ? null : new Set(allow);
  const { send, listen, onClose } = portOf(port);
  const handles = new Map();
  const subscriptions = new Map();
  const locks = new Map();
  const leases = new Map();
  const opened = new Set();
  let next = 1;
  let isStopped = false;

  const permitted = (path, removing) => {
    pathOf(path);
    if (allowed !== null) {
      if (!allowed.has(path)) throw refused(`${path} is not served over this port`);
      return path;
    }
    if (removing && !opened.has(path)) {
      throw refused(`${path} was not opened over this port: remove() takes what a port opened`);
    }
    return path;
  };

  // What a message asks of the engine itself, by its shape.
  const engineCalls = {
    hello: async () => ({ name: inner.name, capabilities: inner.capabilities }),
    async open(message) {
      // A port opens so many databases at most: each is a handle the served side keeps until the port closes.
      if (handles.size >= MAX_HANDLES) throw refused(`a port holds ${MAX_HANDLES} databases at most: close one first`);
      const path = permitted(message.open, false);
      const db = checkEngineDb(await inner.open(path, { durable: message.options?.durable === true }), 'serveEngine()');
      const handle = next++;
      handles.set(handle, db);
      opened.add(path);
      return handle;
    },
    remove: async (message) => void (await inner.remove(permitted(message.remove, true))),
  };
  // A lease's loss, told over the port once.
  const lostOver = (lockId) => (error) => send({ lost: lockId, error: packError(error) });
  // A lease held for the other side: kept to let go of, its life told over the port where the engine tells it.
  const watch = (lockId, held) => {
    locks.set(lockId, held);
    if (typeof held.subscribe !== 'function') return;
    const stop = held.subscribe((event) => {
      const packed = event.error === undefined ? event : { ...event, error: packError(event.error) };
      send({ leaseEvent: lockId, lease: packed });
    });
    leases.set(lockId, stop);
  };
  // A lease granted for the other side, kept — or, where the port stopped while the engine was asked, let go of at
  // once: nobody is left to release it (a slot taken so stayed taken until its lease lapsed, renewed by no one).
  const kept = async (lockId, held) => {
    if (!isStopped) return void watch(lockId, held);
    await held.release();
    throw refused('the port closed while its lease was asked for');
  };
  // What a message asks of a database opened over this port, by its shape — a store's method otherwise.
  const DATABASE_KINDS = ['subscribe', 'unsubscribe', 'lock', 'mutex', 'release', 'held', 'sweep', 'close'];
  const databaseCalls = {
    subscribe(message, db) {
      if (message.subscribe !== true) throw refused('subscribe is true');
      if (db.changes === undefined) throw refused('the engine has no change stream');
      // An id is one subscription: one used again let the first go unheard, and never stopped.
      if (subscriptions.has(message.id)) throw refused(`a subscription ${JSON.stringify(message.id)} is live already`);
      const stop = db.changes.subscribe((data) => send({ event: message.id, message: data }));
      subscriptions.set(message.id, stop);
      return true;
    },
    unsubscribe(message) {
      subscriptions.get(message.unsubscribe)?.();
      subscriptions.delete(message.unsubscribe);
      return true;
    },
    async lock(message, db) {
      if (typeof db.lock !== 'function') throw refused('the engine has no lease');
      const lockId = next++;
      const held = await db.lock({ ...leaseOptions(message.lock, 'lock options'), onLost: lostOver(lockId) });
      await kept(lockId, held);
      return { id: lockId, gen: held.gen, expiresAt: held.expiresAt ?? null, replaced: held.replaced ?? null };
    },
    async mutex(message, db) {
      if (typeof db.mutex !== 'function') throw refused('the engine has no named locks');
      const { name: lockName, options = {} } = plain(message.mutex, 'mutex');
      if (!isRecordSid(lockName)) throw refused(`${JSON.stringify(lockName)} is not a lock's name`);
      const lockId = next++;
      const held = await db.mutex(lockName, { ...leaseOptions(options, 'mutex options'), onLost: lostOver(lockId) });
      await kept(lockId, held);
      return { id: lockId, token: held.token, expiresAt: held.expiresAt ?? null, replaced: held.replaced ?? null };
    },
    // What is leased now, read: the engine's own word, where it has one.
    async held(message, db) {
      if (typeof db.held !== 'function') throw refused('the engine says nothing of what is held');
      const prefix = message.held;
      if (typeof prefix !== 'string' || prefix.length > MAX_PREFIX) throw refused('held takes a prefix, a text');
      return db.held(prefix);
    },
    // The temporary files a crash left taken out by the one that holds the lock — over the port, the other side:
    // how many (0 where the medium stages nothing).
    async sweep(message, db) {
      if (message.sweep !== true) throw refused('sweep is true');
      return typeof db.sweep === 'function' ? db.sweep() : 0;
    },
    async release(message) {
      const held = locks.get(message.release);
      locks.delete(message.release);
      leases.get(message.release)?.();
      leases.delete(message.release);
      await held?.release();
      return true;
    },
    async close(message, db) {
      if (message.close !== true) throw refused('close is true');
      handles.delete(message.h);
      await db.close();
    },
  };
  // The log store's calls that carry a callback's answer along instead of the callback.
  const logCalls = {
    async append(log, args) {
      const entries = args[0];
      const headers = args[1];
      const options = args[2];
      let failure = null;
      const landed = await log.append(entries, headers, {
        ...options,
        onFail: (error) => {
          failure = packError(error);
        },
        // The journal reuses the lines it holds; nothing of a group is ever rebuilt from less than it held.
        entriesBetween: () => [],
      });
      return landed ? { landed: true } : { landed: false, error: failure };
    },
    async drop(log, args) {
      // The proxy's segment is a copy: the store's own is found by its range.
      const segments = log.segments;
      let own = null;
      for (let i = 0; i < segments.length; i++) {
        if (segments[i].from === args[0].from && segments[i].to === args[0].to) own = segments[i];
      }
      if (own === null) throw new ArgumentError('drop(segment): no such segment');
      await log.drop(own);
    },
    async scrub(log, args) {
      const seqs = args[0];
      const options = args[1];
      const entries = args[2];
      const held = new Map();
      for (let i = 0; i < entries.length; i++) held.set(entries[i].seq, entries[i]);
      await log.scrub(seqs, { ...options, entriesBetween: heldBetween(held) });
    },
  };
  // A store's method: named by the contract, its arguments checked, called.
  const callStore = async (message, db) => {
    const { store, method } = message;
    const args = list(message.args, 'args');
    if (args.length > ARGS_MAX) throw refused('too many arguments');
    if (store === 'write') {
      return assignedOver(await db.write(checkWriteSet(args[0], isRecordSid, 'serveEngine()', db.capabilities)));
    }
    const checks = typeof store === 'string' && Object.hasOwn(CHECKS, store) ? CHECKS[store] : null;
    if (checks === null || typeof method !== 'string' || !Object.hasOwn(checks, method)) {
      throw refused(`no ${store}.${method}`);
    }
    checks[method](...args);
    if (store === 'log' && Object.hasOwn(logCalls, method)) return logCalls[method](db.log, args);
    const target = db[store];
    if (typeof target?.[method] !== 'function') throw refused(`the engine has no ${store}.${method}`);
    return target[method](...args);
  };
  const call = async (message) => {
    if (message.hello === true) return engineCalls.hello();
    if (message.open !== undefined) return engineCalls.open(message);
    if (message.remove !== undefined) return engineCalls.remove(message);
    const db = handles.get(message.h);
    if (db === undefined) throw refused(`no database ${message.h} (closed?)`);
    for (let i = 0; i < DATABASE_KINDS.length; i++) {
      const kind = DATABASE_KINDS[i];
      if (message[kind] !== undefined) return databaseCalls[kind](message, db);
    }
    return callStore(message, db);
  };

  const onMessage = async (message) => {
    if (isStopped || message === null || typeof message !== 'object' || message.id === undefined) return;
    let answer = null;
    try {
      const ok = await call(message);
      answer = { id: message.id, ok };
      if (message.store === 'log' && message.h !== undefined) {
        const db = handles.get(message.h);
        if (db !== undefined) answer.log = logState(db.log);
      }
    } catch (error) {
      answer = { id: message.id, error: packError(error) };
      // Said on this side too: a refusal of the call (warn: the other side asked what the contract refuses), and a
      // failure of the engine (debug: the other side is told, with its cause).
      const where = { event: 'engines.serve.refused', store: message.store ?? null, method: message.method ?? null };
      if (error instanceof ArgumentError) logger?.warn?.({ ...where, err: error });
      else logger?.debug?.({ ...where, event: 'engines.serve.failed', err: error });
    }
    try {
      // A blob's bytes moved, not copied (up to 64 MiB once cloned on each side): only a whole buffer of its own —
      // every store answers a fresh copy, and a view into a shared pool is never detached.
      const bytes = answer.ok;
      const isOwnBuffer =
        message.store === 'blobs' &&
        bytes instanceof Uint8Array &&
        bytes.byteOffset === 0 &&
        bytes.byteLength === bytes.buffer.byteLength;
      send(answer, isOwnBuffer ? [bytes.buffer] : undefined);
    } catch (error) {
      // An answer that does not clone: the error crosses instead of it. A
      // port that is gone throws here too; its close is heard below.
      try {
        send({ id: message.id, error: packError(error) });
      } catch {
        // Nothing to answer on.
      }
    }
  };
  const stop = listen(onMessage);
  let unclose = null;
  // Every resource let go of on its own: one release that failed once skipped the databases and the port, and
  // `stopped` kept anything from trying again. The first failure is the close's; the rest go with it.
  const shutdown = async (closePort) => {
    if (isStopped) return;
    isStopped = true;
    stop();
    unclose?.();
    let failure = null;
    const step = async (run) => {
      try {
        await run();
      } catch (error) {
        failure ??= error;
      }
    };
    for (const unsubscribe of subscriptions.values()) await step(unsubscribe);
    subscriptions.clear();
    for (const stopLease of leases.values()) await step(stopLease);
    leases.clear();
    for (const held of locks.values()) await step(() => held.release());
    locks.clear();
    for (const db of handles.values()) await step(() => db.close());
    handles.clear();
    if (closePort) await step(() => port.close?.());
    if (failure !== null) throw failure;
  };
  // The other side gone: what it held — leases, subscriptions, databases — goes with it; what failed is said.
  unclose = onClose(() => {
    shutdown(false).catch((error) => logger?.warn?.({ event: 'engines.serve.close.failed', err: error }));
  });
  return {
    close: () => shutdown(true),
  };
};

/**
 * The engine served over `port`, as `{ name, capabilities }` say it is —
 * what the other side was given; `connectEngine(port)` asks instead. A call
 * past `timeout` ms (0, none, by default) fails as `ALX_ERR_ENGINE_UNREACHABLE`.
 */
// How long a call waits for its answer unless `timeout` says otherwise (0: for good): a served side stuck in a loop
// never closes its port, and every call waited on it for good.
const DEFAULT_TIMEOUT = 30_000;

const remoteEngine = (port, { name, capabilities: declared, timeout = DEFAULT_TIMEOUT } = {}) => {
  if (typeof name !== 'string' || name.length === 0) {
    throw new ArgumentError('remoteEngine(): name — or connectEngine(port)');
  }
  if (typeof declared !== 'object' || declared === null) {
    throw new ArgumentError('remoteEngine(): capabilities');
  }
  // One writer's engine on this side: a slot (`open(path, { slot })`) and a group's write set (`append(…, { with })`)
  // do not cross the port, so several writers never share a log through it. And what the proxy serves alone: the
  // catalog's store does not cross either (`indexes`, `catalogRows` false), whatever the served engine keeps.
  const capabilities = capabilitiesOf({ ...declared, concurrent: false, indexes: false, catalogRows: false });
  if (typeof timeout !== 'number' || !(timeout >= 0)) {
    throw new ArgumentError('remoteEngine(): timeout is ms, 0 for none');
  }
  const { send, listen, onClose } = portOf(port);
  const pending = new Map();
  const listeners = new Map();
  const losses = new Map();
  const leaseListeners = new Map();
  let next = 1;
  let dead = null;
  let calls = 0;
  let failures = 0;
  // A call answered, timed out or failed: taken off the table, its timer with it.
  const settle = (id) => {
    const waiting = pending.get(id);
    if (waiting === undefined) return undefined;
    pending.delete(id);
    if (waiting.timer !== null) clearTimeout(waiting.timer);
    return waiting;
  };
  // The served side gone: every call waiting fails, and every call after.
  const fail = (error) => {
    if (dead === null) dead = error;
    for (const waiting of pending.values()) {
      if (waiting.timer !== null) clearTimeout(waiting.timer);
      failures++;
      waiting.reject(error);
    }
    pending.clear();
  };
  const onMessage = (message) => {
    if (message === null || typeof message !== 'object') return;
    if (message.event !== undefined) return void listeners.get(message.event)?.(message.message);
    if (message.lost !== undefined) return void losses.get(message.lost)?.(unpackError(message.error));
    if (message.leaseEvent !== undefined) {
      const listener = leaseListeners.get(message.leaseEvent);
      if (listener === undefined) return;
      const event = message.lease;
      return void listener(event.error === undefined ? event : { ...event, error: unpackError(event.error) });
    }
    const waiting = settle(message.id);
    if (waiting === undefined) return;
    if (message.error !== undefined) {
      failures++;
      waiting.reject(unpackError(message.error));
    } else waiting.resolve(message);
  };
  const stop = listen(onMessage);
  const unclose = onClose((reason) => fail(unreachable(reason)));
  const ask = (body) =>
    new Promise((resolve, reject) => {
      calls++;
      if (dead !== null) {
        failures++;
        return void reject(dead);
      }
      const id = next++;
      const waiting = { resolve, reject, since: Date.now(), timer: null };
      if (timeout > 0) {
        waiting.timer = setTimeout(() => {
          pending.delete(id);
          failures++;
          reject(unreachable('timeout', { ms: timeout }));
        }, timeout);
        waiting.timer.unref?.();
      }
      pending.set(id, waiting);
      try {
        send({ id, ...body });
      } catch (error) {
        settle(id);
        failures++;
        reject(error);
      }
    });
  const value = async (body) => (await ask(body)).ok;

  // A lease the served side holds for this one: its loss and its life heard by its id, let go of by it.
  const leaseOver = (handle, lockId, expiresAt, onLost) => {
    if (onLost !== null) losses.set(lockId, onLost);
    return {
      // The served side's estimate, on its clock.
      expiresAt,
      subscribe(listener) {
        leaseListeners.set(lockId, listener);
        return () => void leaseListeners.delete(lockId);
      },
      async release() {
        losses.delete(lockId);
        leaseListeners.delete(lockId);
        await value({ h: handle, release: lockId });
      },
    };
  };
  const openDb = (path, handle) => {
    const method = (store, methodName) => {
      return (...args) => value({ h: handle, store, method: methodName, args });
    };
    const kv = {
      get: method('kv', 'get'),
      has: method('kv', 'has'),
      list: method('kv', 'list'),
      put: method('kv', 'put'),
      remove: method('kv', 'remove'),
    };
    if (capabilities.exclusiveCreate) kv.create = method('kv', 'create');
    const records = {
      get: method('records', 'get'),
      raw: method('records', 'raw'),
      has: method('records', 'has'),
      getMany: async (sids) => new Map(await value({ h: handle, store: 'records', method: 'getMany', args: [sids] })),
      sids: method('records', 'sids'),
    };
    const pieces = {
      get: method('pieces', 'get'),
      getMany: async (sid, names) =>
        new Map(await value({ h: handle, store: 'pieces', method: 'getMany', args: [sid, names] })),
      remove: method('pieces', 'remove'),
    };
    const copies = {
      get: method('copies', 'get'),
      has: method('copies', 'has'),
      sids: method('copies', 'sids'),
      put: method('copies', 'put'),
      remove: method('copies', 'remove'),
      drop: method('copies', 'drop'),
    };
    const uniques = capabilities.uniques
      ? { get: method('uniques', 'get'), list: method('uniques', 'list'), count: method('uniques', 'count') }
      : undefined;
    const blobs = capabilities.blobs
      ? {
          get: method('blobs', 'get'),
          has: method('blobs', 'has'),
          list: method('blobs', 'list'),
          put: method('blobs', 'put'),
          remove: method('blobs', 'remove'),
        }
      : undefined;
    // The log store's getters are read at once by the OpLog: the last state the served side answered with.
    let state = { journaled: false, sealedTo: null, open: 0, segments: [], corrupt: 0, health: null };
    const logCall = async (methodName, args) => {
      const answer = await ask({ h: handle, store: 'log', method: methodName, args });
      if (answer.log !== undefined) state = answer.log;
      return answer.ok;
    };
    const log = {
      get journaled() {
        return state.journaled;
      },
      get sealedTo() {
        return state.sealedTo;
      },
      get open() {
        return state.open;
      },
      get segments() {
        return state.segments;
      },
      get corrupt() {
        return state.corrupt;
      },
      get health() {
        return state.health ?? { journaled: false, open: 0, torn: 0, lost: false };
      },
      load: () => logCall('load', []),
      async append(entries, headers, { first, last, sealedTo, onFail }) {
        const result = await logCall('append', [entries, headers, { first, last, sealedTo }]);
        if (result.landed) return true;
        onFail(unpackError(result.error ?? { message: 'the group was not written' }));
        return false;
      },
      // A native store seals a range by its count — the rows are there — so the entries go as their seqs; the files
      // journal reads the lines it holds and needs an entry only for a line it lacks, so a served files engine gets them whole.
      seal(entries, from, to) {
        if (name === 'files') return logCall('seal', [entries, from, to]);
        const seqs = [];
        for (let i = 0; i < entries.length; i++) seqs.push({ seq: entries[i].seq });
        return logCall('seal', [seqs, from, to]);
      },
      sealed: (to) => logCall('sealed', [to]),
      drop: (segment) => logCall('drop', [{ from: segment.from, to: segment.to }]),
      saveIndex: (index) => logCall('saveIndex', [index]),
      // The scrubbed entries as they are now, sent along: the served store swaps them into what it holds.
      scrub(seqs, { sid, sids, sealedTo, entriesBetween }) {
        const entries = [];
        for (let i = 0; i < seqs.length; i++) {
          const held = entriesBetween(seqs[i], seqs[i]);
          if (held.length === 1) entries.push(held[0]);
        }
        return logCall('scrub', [seqs, { sid, sids, sealedTo }, entries]);
      },
    };
    const db = {
      path,
      capabilities,
      kv,
      records,
      pieces,
      copies,
      log,
      write: async (batch) => {
        const written = await value({ h: handle, store: 'write', args: [batch] });
        return { assigned: new Map(written?.assigned ?? []) };
      },
      close: () => value({ h: handle, close: true }),
    };
    if (blobs !== undefined) db.blobs = blobs;
    if (uniques !== undefined) db.uniques = uniques;
    // A sweep asked here is the served side's: the lock this side holds is the one that guards it.
    db.sweep = () => value({ h: handle, sweep: true });
    if (capabilities.changeStream) {
      db.changes = {
        subscribe(listener) {
          const id = next++;
          listeners.set(id, listener);
          // The served side's refusal (no change stream) reaches the listener as `{ error }`.
          pending.set(id, {
            resolve() {},
            reject(error) {
              listeners.get(id)?.({ error });
            },
            since: Date.now(),
            timer: null,
          });
          send({ id, h: handle, subscribe: true });
          return () => {
            listeners.delete(id);
            value({ h: handle, unsubscribe: id }).catch(() => {});
          };
        },
      };
    }
    if (capabilities.lock === 'native') {
      // The engine's lease, and a named lock it holds itself (MongoDB's), as they cross. A wait is THIS side's:
      // every try is one call that holds or refuses at once (the served side asks its engine `'fail'`, whatever it
      // is sent), so a signal — which crosses no port — cuts it short here, a wait longer than a call's timeout is
      // no unreachable engine, and nothing is granted over there to a port that closed meanwhile.
      const waited = async (given, tryOnce, still) => {
        const { signal = null, mode = 'fail', timeout: waitMs = Infinity, staleAfter, poll, queue } = given;
        const options = { staleAfter, poll, queue };
        const deadlineMs = Number.isFinite(waitMs) ? Date.now() + waitMs : Infinity;
        for (;;) {
          if (signal?.aborted) throw signal.reason;
          try {
            return await tryOnce(options);
          } catch (error) {
            if (mode !== 'wait' || error?.code !== 'ALX_ERR_LOCKED') throw error;
            // Who held it at the last try, and why the medium said so (`busy`), as its refusal named them.
            if (Date.now() >= deadlineMs) throw still(waitMs, error);
            await pause(Math.min(poll ?? 100, deadlineMs - Date.now()), signal);
          }
        }
      };
      db.lock = async (given = {}) => {
        const still = (ms, last) =>
          new SyncomError(`Storage at ${path} is still leased after ${ms} ms`, {
            code: 'ALX_ERR_LOCKED',
            path,
            holder: last.holder ?? undefined,
            reason: last.reason ?? undefined,
          });
        const answer = await waited(given, (options) => value({ h: handle, lock: options }), still);
        const lease = leaseOver(handle, answer.id, answer.expiresAt, given.onLost ?? null);
        return { gen: answer.gen, replaced: answer.replaced ?? null, ...lease };
      };
      db.mutex = async (lockName, given = {}) => {
        const still = (ms, last) =>
          new SyncomError(`Lock ${lockName} of ${path} is still held after ${ms} ms`, {
            code: 'ALX_ERR_LOCKED',
            path,
            lock: lockName,
            holder: last.holder ?? undefined,
            reason: last.reason ?? undefined,
          });
        const tryOnce = (options) => value({ h: handle, mutex: { name: lockName, options } });
        const answer = await waited(given, tryOnce, still);
        const lease = leaseOver(handle, answer.id, answer.expiresAt, given.onLost ?? null);
        return { token: answer.token, replaced: answer.replaced ?? null, ...lease };
      };
      // What is leased now, the engine's word — a slot's opener asks it before it tries a slot.
      db.held = (prefix) => value({ h: handle, held: prefix });
    }
    return Object.freeze(db);
  };

  return Object.freeze({
    name,
    capabilities,
    open: async (path, options = {}) =>
      openDb(path, await value({ open: path, options: { durable: options.durable === true } })),
    remove: (path) => value({ remove: path }),
    /** The calls over the port: in flight now, the oldest of them in ms, made and failed since the start, and whether the port is gone. */
    stats() {
      let oldest = 0;
      const now = Date.now();
      for (const waiting of pending.values()) {
        const age = now - waiting.since;
        if (age > oldest) oldest = age;
      }
      return { inflight: pending.size, oldestMs: oldest, calls, failures, closed: dead !== null };
    },
    /** Stops listening and closes the port; the served side keeps its databases. */
    async close() {
      stop();
      unclose();
      fail(unreachable('closed'));
      port.close?.();
    },
  });
};

/** The engine served over `port`, asked what it is: `await connectEngine(port, { timeout })`. */
const connectEngine = async (port, { timeout = DEFAULT_TIMEOUT } = {}) => {
  const { send, listen, onClose } = portOf(port);
  const info = await new Promise((resolve, reject) => {
    const id = `hello-${Date.now().toString(36)}`;
    let stop = null;
    let unclose = null;
    let timer = null;
    const done = (settle, outcome) => {
      stop?.();
      unclose?.();
      if (timer !== null) clearTimeout(timer);
      settle(outcome);
    };
    stop = listen((message) => {
      if (message?.id !== id) return;
      if (message.error !== undefined) done(reject, unpackError(message.error));
      else done(resolve, message.ok);
    });
    unclose = onClose((reason) => done(reject, unreachable(reason)));
    if (timeout > 0) {
      timer = setTimeout(() => done(reject, unreachable('timeout', { ms: timeout })), timeout);
      timer.unref?.();
    }
    send({ id, hello: true });
  });
  return remoteEngine(port, { ...info, timeout });
};

module.exports = { STORES, serveEngine, remoteEngine, connectEngine };
