'use strict';

// The SQLite engine (@alexify/syncom/sqlite `sqliteEngine()`): the engine
// contract of src/engine.js over one SQLite database — `node:sqlite` by
// default (Node 24+, where it needs no flag; experimental, so Node prints a warning at the require,
// which the engine does not silence: `node --no-warnings=ExperimentalWarning`,
// or give a driver), or any driver whose database has `exec(sql)` and
// `prepare(sql)` → `{ run, get, all }` (better-sqlite3, expo-sqlite,
// @capacitor-community/sqlite… every result is awaited, so a promise-returning
// one works). One file holds every database opened through the engine, each
// row keyed by the database's path `p` first; a write set is ONE transaction,
// a group of the op log one, a listing one statement over a primary-key range.
// Every statement goes through one lane, so two write sets never interleave
// their statements on the one connection. A record's `_id` is its row's rowid
// (`id`, AUTOINCREMENT: never one handed out before, whatever was deleted),
// kept by every write of the record after its first: an UPDATE moves no rowid,
// where INSERT OR REPLACE deletes the row and makes another. Several
// instances write one database at once (`capabilities.concurrent`): the
// handles of this engine and of every other connection to the file — another
// engine, another process — each through a slot (`open(path, { slot })`: the
// log its own, every other store the path's). A record counts its writes
// (`rev`), a set lands only where every rev it was based on and every value it
// claims still is — checked inside its `BEGIN IMMEDIATE`, the file's one
// writer at a time, before any statement (ALX_ERR_WRITE_CONFLICT otherwise) —
// a log group carries the rest of its landing (`append(…, { with })`) in its
// transaction, and a slot's set is noted in `changes`, which the other
// handles read where `PRAGMA data_version` moved (`db.changes`). Requires
// engine.js, local-id.js, blobs/chunked.js, errors.js, shape.js and random.js only — node:sqlite is required
// inside the factory, when no driver is given.
//
//   table    primary key        holds
//   kv       (p, ns, key)       value — the small named texts (node.json, schema.json, the keys, the lock…)
//   records  id, (p, sid)       text, rev — the record's JSON as the engine was handed it (an object stringified once),
//                               its count of writes; id the rowid, the record's `_id`, and (p, sid) unique
//   pieces   (p, sid, name)     text — the runs of a large block, by the name the record's meta holds
//   copies   (p, tag, sid)      text — a tag's copies of records
//   log      (p, s, seq)        first, entry — an entry of the op log (JSON) of the slot `s` ('' without one) and the
//                               first seq of its group
//   meta     (p, key)           value — the log's index and sealed segments (`index:<slot>`, `segments:<slot>` with a
//                               slot), the catalog's indexes and stamp
//   catalog  (p, sid)           row — the catalog's row of a record (JSON), a row at a time
//   blobs    (p, digest)        id, size, count — a blob's head: the id of its parts, its bytes, how many parts
//   blob_parts (p, id, n)       bytes — a part of a blob, a megabyte but the last (a table with rowids)
//   uniques  (p, entity, key, value)  sid — a unique key's reservation: the record that holds the value
//   changes  (p, n)             w, sids, at — a slot's write set: the writer's token, the sids it wrote or removed,
//                               when; `n` one up from the path's last, so a row missing past a reader is a trim

const { capabilitiesOf, unreadableRecord, eexist } = require('../engine.js');
const { isCountedId, withoutLocalId } = require('../local-id.js');
const { chunkedBlobs } = require('../blobs/chunked.js');
const { SyncomError, ArgumentError } = require('../errors.js');
const { isRecordSid } = require('../shape.js');
const { randomText } = require('../random.js');

const MEMORY = ':memory:';
const TABLES = [
  'kv',
  'records',
  'pieces',
  'copies',
  'log',
  'meta',
  'catalog',
  'blobs',
  'blob_parts',
  'uniques',
  'changes',
];
// A blob's part: a row of `blob_parts`, and what a stream of a blob holds in hand at a time.
const BLOB_PART = 1024 * 1024;
// How often a reader of the others' changes asks whether another connection moved the file (`PRAGMA data_version`),
// in ms, while there is news: the most a write of another process waits to be heard among writes. A set of this
// connection's is read at once.
const POLL = 50;
// How many polls apart an idle reader comes to ask (twice as far after every poll that found nothing): the most a
// write of another process waits to be heard after a quiet spell, ten polls — half a second.
const IDLE_POLLS = 10;
// A change row is kept a minute — a reader that did not read for as long reads every record again (the row it
// needed trimmed: ALX_ERR_FOLLOW_LOST) — and trimmed by a handle at its first note and every 256th after.
const CHANGES_KEEP = 60 * 1000;
const TRIM_EVERY = 256;
// The change rows a reader reads in one statement.
const CHANGES_PAGE = 500;
const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS kv (p TEXT NOT NULL, ns TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (p, ns, key)) WITHOUT ROWID',
  // A table with rowids: the rowid is the record's `_id` — AUTOINCREMENT, so a record removed and made again, or the
  // newest one removed, never gets back an `_id` handed out before (a plain rowid is the largest one plus one).
  // `rev` the record's count of writes: 1 at its insert, one up at every UPDATE.
  'CREATE TABLE IF NOT EXISTS records (id INTEGER PRIMARY KEY AUTOINCREMENT, p TEXT NOT NULL, sid TEXT NOT NULL, text TEXT NOT NULL, rev INTEGER NOT NULL DEFAULT 1, UNIQUE (p, sid))',
  'CREATE TABLE IF NOT EXISTS pieces (p TEXT NOT NULL, sid TEXT NOT NULL, name TEXT NOT NULL, text TEXT NOT NULL, PRIMARY KEY (p, sid, name)) WITHOUT ROWID',
  'CREATE TABLE IF NOT EXISTS copies (p TEXT NOT NULL, tag TEXT NOT NULL, sid TEXT NOT NULL, text TEXT NOT NULL, PRIMARY KEY (p, tag, sid)) WITHOUT ROWID',
  'CREATE TABLE IF NOT EXISTS log (p TEXT NOT NULL, s TEXT NOT NULL, seq INTEGER NOT NULL, first INTEGER NOT NULL, entry TEXT NOT NULL, PRIMARY KEY (p, s, seq)) WITHOUT ROWID',
  'CREATE TABLE IF NOT EXISTS meta (p TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (p, key)) WITHOUT ROWID',
  'CREATE TABLE IF NOT EXISTS catalog (p TEXT NOT NULL, sid TEXT NOT NULL, row TEXT NOT NULL, PRIMARY KEY (p, sid)) WITHOUT ROWID',
  'CREATE TABLE IF NOT EXISTS blobs (p TEXT NOT NULL, digest TEXT NOT NULL, id TEXT NOT NULL, size INTEGER NOT NULL, count INTEGER NOT NULL, PRIMARY KEY (p, digest)) WITHOUT ROWID',
  // A table with rowids, as `records` is: a row is a megabyte, and a WITHOUT ROWID table keeps its rows in the
  // key's own tree — 64 MiB of parts read in 53 ms there against 12 here, and written a third slower (measured).
  'CREATE TABLE IF NOT EXISTS blob_parts (p TEXT NOT NULL, id TEXT NOT NULL, n INTEGER NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY (p, id, n))',
  'CREATE TABLE IF NOT EXISTS uniques (p TEXT NOT NULL, entity TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, sid TEXT NOT NULL, PRIMARY KEY (p, entity, key, value)) WITHOUT ROWID',
  'CREATE TABLE IF NOT EXISTS changes (p TEXT NOT NULL, n INTEGER NOT NULL, w TEXT NOT NULL, sids TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (p, n)) WITHOUT ROWID',
];
const SQL = {
  kvGet: 'SELECT value FROM kv WHERE p = ? AND ns = ? AND key = ?',
  kvList: 'SELECT key FROM kv WHERE p = ? AND ns = ?',
  kvPut: 'INSERT OR REPLACE INTO kv (p, ns, key, value) VALUES (?, ?, ?, ?)',
  kvInsert: 'INSERT INTO kv (p, ns, key, value) VALUES (?, ?, ?, ?)',
  kvRemove: 'DELETE FROM kv WHERE p = ? AND ns = ? AND key = ?',
  recordGet: 'SELECT id, rev, text FROM records WHERE p = ? AND sid = ?',
  recordHas: 'SELECT 1 AS found FROM records WHERE p = ? AND sid = ?',
  recordMany: 'SELECT sid, id, rev, text FROM records WHERE p = ? AND sid IN (SELECT value FROM json_each(?))',
  recordRevs: 'SELECT sid, rev FROM records WHERE p = ? AND sid IN (SELECT value FROM json_each(?))',
  recordSids: 'SELECT sid FROM records WHERE p = ? AND sid > ? ORDER BY sid LIMIT ?',
  // A record written: an UPDATE where the row is there (its rowid kept, its rev one up), an INSERT where it is not (a
  // rowid made, rev 1) — each answers the rowid and the rev of the row it wrote, and none where it wrote none.
  recordUpdate: 'UPDATE records SET text = ?, rev = rev + 1 WHERE p = ? AND sid = ? RETURNING id, rev',
  recordInsert: 'INSERT INTO records (p, sid, text) VALUES (?, ?, ?) ON CONFLICT (p, sid) DO NOTHING RETURNING id, rev',
  recordRemove: 'DELETE FROM records WHERE p = ? AND sid = ?',
  pieceGet: 'SELECT text FROM pieces WHERE p = ? AND sid = ? AND name = ?',
  pieceAll: 'SELECT name, text FROM pieces WHERE p = ? AND sid = ?',
  piecePut: 'INSERT OR REPLACE INTO pieces (p, sid, name, text) VALUES (?, ?, ?, ?)',
  pieceRemove: 'DELETE FROM pieces WHERE p = ? AND sid = ? AND name = ?',
  copyGet: 'SELECT text FROM copies WHERE p = ? AND tag = ? AND sid = ?',
  copySids: 'SELECT sid FROM copies WHERE p = ? AND tag = ?',
  copyPut: 'INSERT OR REPLACE INTO copies (p, tag, sid, text) VALUES (?, ?, ?, ?)',
  copyRemove: 'DELETE FROM copies WHERE p = ? AND tag = ? AND sid = ?',
  copyDrop: 'DELETE FROM copies WHERE p = ? AND tag = ?',
  blobHead: 'SELECT id, size, count FROM blobs WHERE p = ? AND digest = ?',
  blobHeads: 'SELECT digest, id FROM blobs WHERE p = ?',
  blobHeadPut: 'INSERT INTO blobs (p, digest, id, size, count) VALUES (?, ?, ?, ?, ?)',
  blobHeadRemove: 'DELETE FROM blobs WHERE p = ? AND digest = ?',
  blobPart: 'SELECT bytes FROM blob_parts WHERE p = ? AND id = ? AND n = ?',
  blobPartPut: 'INSERT OR REPLACE INTO blob_parts (p, id, n, bytes) VALUES (?, ?, ?, ?)',
  blobPartsRemove: 'DELETE FROM blob_parts WHERE p = ? AND id = ?',
  blobPartIds: 'SELECT DISTINCT id FROM blob_parts WHERE p = ?',
  pageCount: 'PRAGMA page_count',
  pageSize: 'PRAGMA page_size',
  logAll: 'SELECT seq, first, entry FROM log WHERE p = ? AND s = ? ORDER BY seq',
  logPut: 'INSERT OR REPLACE INTO log (p, s, seq, first, entry) VALUES (?, ?, ?, ?, ?)',
  logDrop: 'DELETE FROM log WHERE p = ? AND s = ? AND seq >= ? AND seq <= ?',
  metaGet: 'SELECT value FROM meta WHERE p = ? AND key = ?',
  metaPut: 'INSERT OR REPLACE INTO meta (p, key, value) VALUES (?, ?, ?)',
  catalogAll: 'SELECT sid, row FROM catalog WHERE p = ?',
  catalogPut: 'INSERT OR REPLACE INTO catalog (p, sid, row) VALUES (?, ?, ?)',
  catalogRemove: 'DELETE FROM catalog WHERE p = ? AND sid = ?',
  catalogDrop: 'DELETE FROM catalog WHERE p = ?',
  // A key's reservations in the order of the primary key: the values' BINARY order, their UTF-8 bytes.
  uniqueGet: 'SELECT sid FROM uniques WHERE p = ? AND entity = ? AND key = ? AND value = ?',
  uniqueList: 'SELECT value, sid FROM uniques WHERE p = ? AND entity = ? AND key = ? ORDER BY value LIMIT ?',
  uniqueListAfter:
    'SELECT value, sid FROM uniques WHERE p = ? AND entity = ? AND key = ? AND value > ? ORDER BY value LIMIT ?',
  uniquePut: 'INSERT OR REPLACE INTO uniques (p, entity, key, value, sid) VALUES (?, ?, ?, ?, ?)',
  uniqueRemove: 'DELETE FROM uniques WHERE p = ? AND entity = ? AND key = ? AND value = ?',
  uniqueRemoveHeld: 'DELETE FROM uniques WHERE p = ? AND entity = ? AND key = ? AND value = ? AND sid = ?',
  uniqueDrop: 'DELETE FROM uniques WHERE p = ? AND entity = ? AND key = ?',
  // A slot's set noted: one up from the path's last row (the set holds the file's write lock: no other is counting).
  changeAdd:
    'INSERT INTO changes (p, n, w, sids, at) SELECT ?, COALESCE(MAX(n), 0) + 1, ?, ?, ? FROM changes WHERE p = ?',
  changeHead: 'SELECT COALESCE(MAX(n), 0) AS n FROM changes WHERE p = ?',
  changesAfter: 'SELECT n, w, sids FROM changes WHERE p = ? AND n > ? ORDER BY n LIMIT ?',
  // The rows older than the window, the path's last kept: the next row is counted from it, never from 1 again.
  changeTrim: 'DELETE FROM changes WHERE p = ? AND at < ? AND n < (SELECT MAX(n) FROM changes WHERE p = ?)',
  dataVersion: 'PRAGMA data_version',
};
const BEGIN = 'BEGIN IMMEDIATE';
const COMMIT = 'COMMIT';
const ROLLBACK = 'ROLLBACK';

const noop = () => {};
const unreadable = (sid, cause = null) => unreadableRecord(SyncomError, sid, cause);

// A record's text read back: the object it parses to, or ALX_ERR_INTEGRITY.
const parsed = (sid, text) => {
  let value = null;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw unreadable(sid, error);
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw unreadable(sid);
  return value;
};

// A driver's row for "none": `undefined` (node:sqlite, better-sqlite3) or `null`.
const isMissingRow = (row) => row === undefined || row === null;

// A record's row read back: its text parsed, the rowid beside it as its `_id` and its count of writes as its `rev`
// (numbers, whatever the driver answered an integer as) — the medium's, over anything the text says.
const recordOf = (sid, row) => {
  const stored = parsed(sid, row.text);
  stored._id = Number(row.id);
  stored.rev = Number(row.rev);
  return stored;
};

// The busy timeout first: another connection — another process — may hold the file while this one turns WAL on.
const pragmas = (file, full) => {
  const lines = ['PRAGMA busy_timeout = 5000'];
  if (file !== MEMORY) lines.push('PRAGMA journal_mode = WAL');
  lines.push(`PRAGMA synchronous = ${full ? 'FULL' : 'NORMAL'}`);
  return lines;
};

// A write set that found a record or a reservation moved by another writer since it was made: nothing of it landed.
// `sids` the records whose rev is not the one a row was based on, `uniques` the claims another sid holds the value of.
const writeConflict = (sids, uniques) =>
  new SyncomError('A write set was based on what another writer moved since: nothing of it landed', {
    code: 'ALX_ERR_WRITE_CONFLICT',
    sids,
    uniques,
  });

// A slot's handle whose slot is another holder's now: nothing of its write landed.
const slotLost = (path, slot) =>
  new SyncomError(`Database at ${path}: slot ${slot} is another instance's now, the write was refused`, {
    code: 'ALX_ERR_LEASE_LOST',
    path,
    slot,
  });

// The kv namespace of the named locks (src/lock.js LOCKS_NAMESPACE, said again here: this module requires no lock.js),
// and who holds one as the kv lease names it (src/named-lock.js `holder`): the lock's name and its owner's id.
const LOCKS = 'locks';
// The namespace of the tickets of those who wait for one (WAITS_NAMESPACE): the medium's as well.
const WAITS = 'waits';
const isMediums = (ns) => ns === LOCKS || ns === WAITS;
const isHolder = (value) =>
  typeof value === 'object' && value !== null && typeof value.name === 'string' && typeof value.id === 'string';

// A reader of the changes whose next row was trimmed before it read it: what landed there is not known.
const changesLost = (path) =>
  new SyncomError(`The changes of ${path} were trimmed past this reader`, {
    code: 'ALX_ERR_FOLLOW_LOST',
    path,
    reason: 'trimmed',
  });

// A removal of a set: a sid, or `[sid, rev]` — the record removed only at the rev it was judged at.
const sidOfRemoval = (removal) => (typeof removal === 'string' ? removal : removal[0]);

// What a set is based on (sid → rev), checked before its transaction begins: the rows that carry a rev, the removals
// that name one; null where none does.
const basedOf = (batch) => {
  let based = null;
  const note = (sid, rev) => {
    if (!Number.isSafeInteger(rev) || rev < 0) throw new ArgumentError(`write(): record ${sid}: rev is a count`);
    based ??= new Map();
    based.set(sid, rev);
  };
  const rows = batch.records;
  if (rows !== undefined) {
    for (let i = 0; i < rows.length; i++) {
      if (rows[i].rev !== undefined) note(rows[i].sid, rows[i].rev);
    }
  }
  const removed = batch.remove;
  if (removed !== undefined) {
    for (let i = 0; i < removed.length; i++) {
      if (typeof removed[i] !== 'string') note(removed[i][0], removed[i][1]);
    }
  }
  return based;
};

// The sids a set writes or removes: what its change row names.
const changedSids = (batch) => {
  const sids = [];
  const rows = batch.records;
  if (rows !== undefined) {
    for (let i = 0; i < rows.length; i++) sids.push(rows[i].sid);
  }
  const removed = batch.remove;
  if (removed !== undefined) {
    for (let i = 0; i < removed.length; i++) sids.push(sidOfRemoval(removed[i]));
  }
  return sids;
};

// The sids a change row names, added to `sids`: false where the row reads as no list.
const addNamed = (sids, text) => {
  let named = null;
  try {
    named = JSON.parse(text);
  } catch {
    return false;
  }
  if (!Array.isArray(named)) return false;
  for (let i = 0; i < named.length; i++) {
    if (typeof named[i] === 'string') sids.add(named[i]);
  }
  return true;
};

// A listener of the changes told: its failure is its own.
const tell = (subscription, message) => {
  try {
    subscription.listener(message);
  } catch {
    // Nothing of the engine's waits on it.
  }
};

// The change rows past a subscription's cursor, in order, its cursor moved over them: the sids the others' sets
// name, or null where a row is missing (a trim the reader fell behind) or does not read.
const readPast = async (statement, subscription) => {
  const sids = new Set();
  for (;;) {
    const rows = await (await statement(SQL.changesAfter)).all(subscription.path, subscription.cursor, CHANGES_PAGE);
    for (let i = 0; i < rows.length; i++) {
      const position = Number(rows[i].n);
      if (position !== subscription.cursor + 1) return null;
      subscription.cursor = position;
      if (rows[i].w !== subscription.writer && !addNamed(sids, rows[i].sids)) return null;
    }
    if (rows.length < CHANGES_PAGE) return sids;
  }
};

// What one poll read: every subscription whose cursor is set, with the sids past it (null: it fell behind).
const readEvery = async (statement, listening) => {
  const out = [];
  for (const subscription of listening) {
    if (subscription.cursor !== null) out.push([subscription, await readPast(statement, subscription)]);
  }
  return out;
};

// What one poll read, told to the subscriptions still listening: a reader behind a trim ended (`end`), the sids
// another writer's sets named in one message.
const tellEvery = (found, listening, end) => {
  for (let i = 0; i < found.length; i++) {
    const subscription = found[i][0];
    const sids = found[i][1];
    if (!listening.has(subscription)) continue;
    if (sids === null) end(subscription, changesLost(subscription.path));
    else if (sids.size > 0) tell(subscription, { p: subscription.path, records: [...sids] });
  }
};

// Every engine over one file in this process runs its statements on ONE lane: node:sqlite answers at once, so a
// BEGIN IMMEDIATE of one connection behind another's open transaction would sleep out its busy_timeout on the very
// thread the other needs to commit. A file's lane lasts the process (an entry per file name opened); `:memory:` and
// a connection given have one of their own.
const LANES = new Map();
const laneOf = (file, isGiven) => {
  if (file === MEMORY || isGiven) return { tail: Promise.resolve() };
  let lane = LANES.get(file);
  if (lane === undefined) LANES.set(file, (lane = { tail: Promise.resolve() }));
  return lane;
};

// Where a subscription's cursor begins: the path's last row of `changes`.
const cursorOf = async (statement, subscription) => {
  const row = await (await statement(SQL.changeHead)).get(subscription.path);
  subscription.cursor = isMissingRow(row) ? 0 : Number(row.n);
};

// Whether a handle other than `writer`'s listens: the only ones a set of `writer`'s is news to.
const isHeardBeside = (listening, writer) => {
  for (const subscription of listening) {
    if (subscription.writer !== writer) return true;
  }
  return false;
};

// A timer that rests: `run` every `poll` ms while there is news, twice as far apart after every turn that found
// none, up to `IDLE_POLLS` polls; unref'd, armed by its owner.
const restingTimer = (poll, run) => {
  let timer = null;
  let apart = poll;
  const disarm = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  return {
    disarm,
    // Stopped, and as quick as at first when it is armed again.
    reset() {
      disarm();
      apart = poll;
    },
    arm() {
      disarm();
      timer = setTimeout(run, apart);
      timer.unref?.();
    },
    paced(isNews) {
      apart = isNews ? poll : Math.min(apart * 2, poll * IDLE_POLLS);
    },
  };
};

// The changes another handle landed, heard by polling: where `PRAGMA data_version` moved (another connection
// committed) or a set of this connection's noted one (`kick`), a subscription reads the rows of `changes` past its
// cursor — one step of the lane — and hears the sids of every row another writer's token wrote, in one message,
// `{ p, records }`. A row missing past the cursor is a trim the reader fell behind (`{ error }`,
// ALX_ERR_FOLLOW_LOST), and so is a poll that fails: the subscription is over. One timer an engine, unref'd, while
// anything listens — and one that RESTS: `poll` ms apart while there is news, twice as far after every poll that
// found none, up to `IDLE_POLLS` polls (an engine nobody wrote beside asked the file twenty times a second for
// good), back to `poll` at the first news.
const changesHub = ({ serial, statement, poll }) => {
  const listening = new Set();
  let version = null;
  let isMoved = false;
  let isPolling = false;
  let isAgain = false;
  const pace = restingTimer(poll, () => tick());

  const stopIfIdle = () => {
    if (listening.size > 0) return;
    pace.reset();
    version = null;
  };
  // A subscription over: its listener hears `{ error }` once, and nothing after.
  const end = (subscription, error) => {
    if (!listening.delete(subscription)) return;
    stopIfIdle();
    tell(subscription, { p: subscription.path, error });
  };
  // One poll: read on the lane, told after it. Answers whether there was news.
  const pollOnce = async () => {
    let isNews = false;
    const found = await serial(async () => {
      const out = [];
      if (listening.size === 0) return out;
      const row = await (await statement(SQL.dataVersion)).get();
      const now = isMissingRow(row) ? null : Number(row.data_version);
      isNews = isMoved || now === null || now !== version;
      isMoved = false;
      version = now;
      return isNews ? readEvery(statement, listening) : out;
    });
    tellEvery(found, listening, end);
    return isNews;
  };
  // A poll that failed ends every subscription (the readers subscribe again and read whole); one asked for while a
  // poll ran runs after it; the next is as far away as the news says.
  const settled = (error, isNews) => {
    isPolling = false;
    if (error !== null) {
      version = null;
      const ended = [...listening];
      for (let i = 0; i < ended.length; i++) end(ended[i], error);
    }
    pace.paced(isNews);
    const isAsked = isAgain;
    isAgain = false;
    if (isAsked) tick();
    else if (listening.size > 0) pace.arm();
  };
  const failed = (error) => settled(error, false);
  const polled = (isNews) => settled(null, isNews);
  const tick = () => {
    if (listening.size === 0) return;
    // A poll asked for while one runs: run once more after it.
    isAgain = isPolling;
    if (isPolling) return;
    isPolling = true;
    pace.disarm();
    pollOnce().then(polled, failed);
  };

  return {
    // A subscription of `writer`'s handle over `path`, its cursor the path's last row — taken on the lane at once,
    // ahead of anything the subscriber reads after it.
    follow(path, writer, listener) {
      const subscription = { path, writer, listener, cursor: null };
      listening.add(subscription);
      serial(() => cursorOf(statement, subscription)).catch((error) => end(subscription, error));
      // A new listener is asked for soon, however far apart the polls had grown.
      pace.paced(true);
      if (!isPolling) pace.arm();
      return subscription;
    },
    stop(subscription) {
      listening.delete(subscription);
      stopIfIdle();
    },
    // A set of `writer`'s handle noted a change: data_version does not move for this connection's own, so the poll
    // is asked for now — where another handle of the engine listens. A handle's own rows are passed over by its
    // own subscription: a writer alone on its connection once read its own row back at every write.
    kick(writer) {
      if (!isHeardBeside(listening, writer)) return;
      isMoved = true;
      pace.paced(true);
      queueMicrotask(tick);
    },
    close() {
      listening.clear();
      stopIfIdle();
    },
  };
};

// The statements a new connection runs first: the engine's pragmas, or — a connection given — `durable` alone.
const setupOf = (file, given, full) => {
  if (!given) return pragmas(file, full);
  return full ? ['PRAGMA synchronous = FULL'] : [];
};

// A column of the rows, sorted.
const sortedColumn = (rows, column) => {
  const out = [];
  for (let i = 0; i < rows.length; i++) out.push(rows[i][column]);
  out.sort();
  return out;
};

/**
 * `sqliteEngine({ file, database, driver, durable, poll })` — the engine over SQLite:
 * `file` (`':memory:'` by default) is opened lazily through `node:sqlite`, or
 * through `driver.open(file)`; `database` is an open connection the caller
 * owns (the engine never closes it). `close()` closes a connection the engine
 * opened — the next call opens it again (a `:memory:` database starts over);
 * `destroy()` closes and deletes the file. `poll` is how often, in ms, a slot's
 * handle asks whether another connection wrote the file (several writers).
 */
const sqliteEngine = ({ file = MEMORY, database = null, driver = null, durable = false, poll = POLL } = {}) => {
  if (typeof file !== 'string' || file.length === 0) {
    throw new ArgumentError('sqliteEngine: file is a path or ":memory:"');
  }
  if (driver !== null && typeof driver?.open !== 'function') {
    throw new ArgumentError('sqliteEngine: driver has no open()');
  }
  if (typeof poll !== 'number' || !Number.isFinite(poll) || poll <= 0) {
    throw new ArgumentError('sqliteEngine: poll is a number of milliseconds');
  }
  const capabilities = capabilitiesOf({
    atomicBatch: true,
    exclusiveCreate: true,
    indexes: true,
    blobs: true,
    localId: true,
    uniques: true,
    catalogRows: true,
    // Several writers: the handles of this engine and every other connection to the file — for `:memory:`, this
    // engine's alone (its one connection is the database).
    concurrent: true,
  });
  let connection = null;
  let opening = null;
  let statements = new Map();
  let full = durable;
  const lane = laneOf(file, database !== null);

  const openConnection = () => {
    if (database !== null) return database;
    if (driver !== null) return driver.open(file);
    const { DatabaseSync } = require('node:sqlite');
    return new DatabaseSync(file);
  };

  const connect = () => {
    if (connection !== null) return connection;
    opening ??= (async () => {
      try {
        const opened = await openConnection();
        if (typeof opened?.exec !== 'function' || typeof opened.prepare !== 'function') {
          throw new ArgumentError('sqliteEngine: the database has no exec() and prepare()');
        }
        // A connection the caller gave keeps its settings: only `durable` reaches it.
        const setup = setupOf(file, database !== null, full);
        for (let i = 0; i < setup.length; i++) await opened.exec(setup[i]);
        for (let i = 0; i < SCHEMA.length; i++) await opened.exec(SCHEMA[i]);
        statements = new Map();
        connection = opened;
        return opened;
      } finally {
        opening = null;
      }
    })();
    return opening;
  };

  // A prepared statement, kept for the connection's life.
  const statement = async (sql) => {
    const current = await connect();
    let prepared = statements.get(sql);
    if (prepared === undefined) {
      prepared = await current.prepare(sql);
      statements.set(sql, prepared);
    }
    return prepared;
  };

  // The lane every statement goes through — the file's, shared by every
  // engine of this process over it (`laneOf`): a transaction's statements are
  // awaited one by one, and nothing else runs on the connection between them.
  const serial = (fn) => {
    const run = lane.tail.then(fn);
    lane.tail = run.then(noop, noop);
    return run;
  };
  // `params` is a short fixed list of a statement's own arguments, never a data array.
  const get = (sql, params) => serial(async () => (await statement(sql)).get(...params));
  const all = (sql, params) => serial(async () => (await statement(sql)).all(...params));
  const run = (sql, params) =>
    serial(async () => {
      await (await statement(sql)).run(...params);
    });
  // `fn(tx)` runs its statements through `tx` on the lane: in one transaction,
  // whole or not at all — a COMMIT that fails (BUSY, FULL, an I/O error) is
  // rolled back too, or the connection would hold an open transaction for
  // good — or, a read, outside one.
  const over = (fn, atomic) =>
    serial(async () => {
      const current = await connect();
      const tx = {
        run: async (sql, params) => void (await (await statement(sql)).run(...params)),
        get: async (sql, params) => (await statement(sql)).get(...params),
        all: async (sql, params) => (await statement(sql)).all(...params),
      };
      if (!atomic) return fn(tx);
      await current.exec(BEGIN);
      try {
        const value = await fn(tx);
        await current.exec(COMMIT);
        return value;
      } catch (error) {
        try {
          await current.exec(ROLLBACK);
        } catch {
          // The failure that got here is the one to report.
        }
        throw error;
      }
    });
  const transaction = (fn) => over(fn, true);
  const read = (fn) => over(fn, false);
  const hub = changesHub({ serial, statement, poll });

  // `slot` (a text of the sid class, or null): the handle's log is the slot's own — its rows carry `s`, its index and
  // segments are the meta keys `index:<slot>` and `segments:<slot>` — and every other store the path's. A slot's
  // handle notes every set that writes or removes a record in `changes` under its token (`writer`), which is how the
  // others' `db.changes` tell its sets from theirs; a handle without one notes nothing and has no `changes`.
  // `holder` (a slot's, or null): who holds the slot's lock, as the kv lease names it. Every writing transaction of
  // the handle reads the lock's row first — under the file's write lock (BEGIN IMMEDIATE), so a takeover cannot land
  // between the read and the commit — and writes nothing once the slot is another's (ALX_ERR_LEASE_LOST). A named
  // lock's own keys (the `locks` namespace) are the medium's: written whoever holds the slot.
  const openDb = (path, logger, slot, holder) => {
    const logSlot = slot ?? '';
    const indexKey = slot === null ? 'index' : `index:${slot}`;
    const segmentsKey = slot === null ? 'segments' : `segments:${slot}`;
    const writer = slot === null ? null : randomText(16);
    const following = new Set();
    let noted = 0;
    const holds = async (tx) => {
      const row = await tx.get(SQL.kvGet, [path, LOCKS, holder.name]);
      let id = null;
      if (!isMissingRow(row)) {
        try {
          id = JSON.parse(row.value)?.id ?? null;
        } catch {
          id = null;
        }
      }
      if (id !== holder.id) throw slotLost(path, slot);
    };
    const asHolder = async (tx, fn) => {
      await holds(tx);
      return fn(tx);
    };
    // A writing transaction and a writing statement of this handle: as they are without a holder to answer for.
    const writing = holder === null ? transaction : (fn) => transaction((tx) => asHolder(tx, fn));
    const put = holder === null ? run : (sql, params) => writing((tx) => tx.run(sql, params));
    const kv = {
      get: async (ns, key) => {
        const row = await get(SQL.kvGet, [path, ns, key]);
        return isMissingRow(row) ? null : row.value;
      },
      has: async (ns, key) => !isMissingRow(await get(SQL.kvGet, [path, ns, key])),
      list: async (ns) => sortedColumn(await all(SQL.kvList, [path, ns]), 'key'),
      put: (ns, key, value) => (isMediums(ns) ? run : put)(SQL.kvPut, [path, ns, key, `${value}`]),
      remove: (ns, key) => (isMediums(ns) ? run : put)(SQL.kvRemove, [path, ns, key]),
      // The exclusive create the lock needs: the key read and made in one transaction.
      create: (ns, key, value) =>
        (isMediums(ns) ? transaction : writing)(async (tx) => {
          if (!isMissingRow(await tx.get(SQL.kvGet, [path, ns, key]))) throw eexist(`${ns}/${key}`);
          await tx.run(SQL.kvInsert, [path, ns, key, `${value}`]);
        }),
    };

    const records = {
      get: async (sid) => {
        const row = await get(SQL.recordGet, [path, sid]);
        return isMissingRow(row) ? null : recordOf(sid, row);
      },
      raw: async (sid) => {
        const row = await get(SQL.recordGet, [path, sid]);
        return isMissingRow(row) ? null : row.text;
      },
      has: async (sid) => !isMissingRow(await get(SQL.recordHas, [path, sid])),
      // One statement over the sids (json_each), the result in the order asked.
      getMany: async (sids) => {
        const rows = await all(SQL.recordMany, [path, JSON.stringify(sids)]);
        const bySid = new Map();
        for (let i = 0; i < rows.length; i++) bySid.set(rows[i].sid, rows[i]);
        const found = new Map();
        for (let i = 0; i < sids.length; i++) {
          const row = bySid.get(sids[i]);
          if (row !== undefined) found.set(sids[i], recordOf(sids[i], row));
        }
        return found;
      },
      sids: async ({ after = null, limit = Infinity } = {}) => {
        const rows = await all(SQL.recordSids, [path, after ?? '', limit === Infinity ? -1 : limit]);
        const sids = [];
        for (let i = 0; i < rows.length; i++) sids.push(rows[i].sid);
        return sids;
      },
    };

    const pieces = {
      get: async (sid, name) => {
        const row = await get(SQL.pieceGet, [path, sid, name]);
        return isMissingRow(row) ? null : row.text;
      },
      // Every piece of the record in one statement over the key's prefix, the ones named kept.
      getMany: async (sid, names) => {
        const rows = await all(SQL.pieceAll, [path, sid]);
        const wanted = new Set(names);
        const found = new Map();
        for (let i = 0; i < rows.length; i++) {
          if (wanted.has(rows[i].name)) found.set(rows[i].name, rows[i].text);
        }
        return found;
      },
      remove: (sid, name) => put(SQL.pieceRemove, [path, sid, name]),
    };

    const copies = {
      get: async (tag, sid) => {
        const row = await get(SQL.copyGet, [path, tag, sid]);
        return isMissingRow(row) ? null : row.text;
      },
      has: async (tag, sid) => !isMissingRow(await get(SQL.copyGet, [path, tag, sid])),
      sids: async (tag) => sortedColumn(await all(SQL.copySids, [path, tag]), 'sid'),
      put: (tag, sid, text) => put(SQL.copyPut, [path, tag, sid, text]),
      remove: (tag, sid) => put(SQL.copyRemove, [path, tag, sid]),
      drop: (tag) => put(SQL.copyDrop, [path, tag]),
    };

    // A unique key's reservations: a row each, `(entity, key, value)` → sid; a listing one statement over the key.
    const uniques = {
      get: async (entity, key, value) => {
        const row = await get(SQL.uniqueGet, [path, entity, key, value]);
        return isMissingRow(row) ? null : row.sid;
      },
      list: async (entity, key, { after = null, limit = Infinity } = {}) => {
        const most = limit === Infinity ? -1 : limit;
        const rows =
          after === null
            ? await all(SQL.uniqueList, [path, entity, key, most])
            : await all(SQL.uniqueListAfter, [path, entity, key, after, most]);
        const pairs = [];
        for (let i = 0; i < rows.length; i++) pairs.push([rows[i].value, rows[i].sid]);
        return pairs;
      },
    };
    // A set's reservations, in its transaction: every row of a key dropped, a value's row removed, a holder put, a
    // claim's holder the same (checked before: `conflictsOf`).
    const landUniques = async (tx, member) => {
      const dropped = member.drop;
      if (dropped !== undefined) {
        for (let i = 0; i < dropped.length; i++) await tx.run(SQL.uniqueDrop, [path, dropped[i][0], dropped[i][1]]);
      }
      const removed = member.remove;
      if (removed !== undefined) {
        for (let i = 0; i < removed.length; i++) {
          const row = removed[i];
          // A removal that names the holder it judged takes the reservation only where it still names that sid.
          if (row.length > 3) await tx.run(SQL.uniqueRemoveHeld, [path, row[0], row[1], row[2], row[3]]);
          else await tx.run(SQL.uniqueRemove, [path, row[0], row[1], row[2]]);
        }
      }
      const members = [member.put, member.claim];
      for (let k = 0; k < members.length; k++) {
        const puts = members[k];
        if (puts === undefined) continue;
        for (let i = 0; i < puts.length; i++) {
          await tx.run(SQL.uniquePut, [path, puts[i][0], puts[i][1], puts[i][2], puts[i][3]]);
        }
      }
    };

    // Attachments' bytes: a head a row of `blobs` by digest, the bytes in rows of `blob_parts` under the head's id
    // (src/blobs/chunked.js). A head is looked for and laid in one transaction: never over another.
    const headOf = (row) => (isMissingRow(row) ? null : { id: row.id, size: row.size, count: row.count });
    const blobs = chunkedBlobs({
      partSize: BLOB_PART,
      head: async (digest) => headOf(await get(SQL.blobHead, [path, digest])),
      heads: async () => {
        const rows = await all(SQL.blobHeads, [path]);
        const named = [];
        for (let i = 0; i < rows.length; i++) named.push([rows[i].digest, rows[i].id]);
        return named;
      },
      putHead: (digest, head) =>
        transaction(async (tx) => {
          if (!isMissingRow(await tx.get(SQL.blobHead, [path, digest]))) return false;
          await tx.run(SQL.blobHeadPut, [path, digest, head.id, head.size, head.count]);
          return true;
        }),
      removeHead: (digest) =>
        transaction(async (tx) => {
          const head = headOf(await tx.get(SQL.blobHead, [path, digest]));
          if (head !== null) await tx.run(SQL.blobHeadRemove, [path, digest]);
          return head;
        }),
      part: async (id, index) => {
        const row = await get(SQL.blobPart, [path, id, index]);
        if (isMissingRow(row)) return null;
        // The driver's own bytes, as they are: a row's blob is a copy the driver made for this read, and a second
        // copy of every part was a third of a stream's read (64 MiB: 20 ms against 14).
        return row.bytes instanceof Uint8Array ? row.bytes : new Uint8Array(row.bytes);
      },
      putPart: (id, index, bytes) => run(SQL.blobPartPut, [path, id, index, bytes]),
      removeParts: (id) => run(SQL.blobPartsRemove, [path, id]),
      partIds: async () => {
        const rows = await all(SQL.blobPartIds, [path]);
        const ids = [];
        for (let i = 0; i < rows.length; i++) ids.push(rows[i].id);
        return ids;
      },
    });

    const meta = async (tx, key) => {
      const row = await tx.get(SQL.metaGet, [path, key]);
      if (isMissingRow(row)) return null;
      try {
        return JSON.parse(row.value);
      } catch (error) {
        // A meta row that does not read is none: an index that is no index, no segments — said out loud.
        logger?.warn?.({ event: 'log.meta.unreadable', key, err: error });
        return null;
      }
    };

    // The op log's medium — the slot's: a row per entry with the first seq of
    // its group, the index and the sealed segments in the meta table under the
    // slot's keys.
    const log = (() => {
      let groups = [];
      let segments = [];
      // Rows that did not read at open: counted, left out — the log holds less than it held.
      let corrupt = 0;
      let isLost = false;
      const firstOf = new Map();
      const sealedTo = () => (segments.length > 0 ? segments[segments.length - 1].to : null);
      const saveSegments = (tx, list) => tx.run(SQL.metaPut, [path, segmentsKey, JSON.stringify(list)]);
      return {
        journaled: false,
        // A read outside a transaction: nothing else runs on the lane between its statements.
        load: () =>
          read(async (tx) => {
            const index = await meta(tx, indexKey);
            const saved = await meta(tx, segmentsKey);
            segments = Array.isArray(saved) ? saved : [];
            const rows = await tx.all(SQL.logAll, [path, logSlot]);
            const entries = [];
            const byFirst = new Map();
            for (let i = 0; i < rows.length; i++) {
              const { seq, first } = rows[i];
              let entry = null;
              try {
                entry = JSON.parse(rows[i].entry);
              } catch (error) {
                corrupt++;
                isLost = true;
                logger?.warn?.({ event: 'log.row.unreadable', seq, err: error });
                continue;
              }
              entries.push(entry);
              firstOf.set(seq, first);
              let group = byFirst.get(first);
              if (group === undefined) byFirst.set(first, (group = { first, last: seq, seqs: [] }));
              if (seq > group.last) group.last = seq;
              group.seqs.push(seq);
            }
            let floor = 1;
            if (index !== null) floor = index.floor;
            else if (entries.length > 0) floor = entries[0].seq;
            const sealed = sealedTo() ?? floor - 1;
            groups = [];
            const open = [];
            for (const group of byFirst.values()) {
              if (group.last <= sealed) continue;
              groups.push({ first: group.first, last: group.last });
              const unsealed = [];
              for (let i = 0; i < group.seqs.length; i++) {
                if (group.seqs[i] > sealed) unsealed.push(group.seqs[i]);
              }
              open.push({ first: group.first, last: group.last, unsealed });
            }
            return { index, hasIndex: index !== null, entries, groups: open, floor, lost: false };
          }),
        get sealedTo() {
          return sealedTo();
        },
        get open() {
          return groups.length;
        },
        get segments() {
          return segments;
        },
        get corrupt() {
          return corrupt;
        },
        get health() {
          return { journaled: false, open: groups.length, torn: 0, lost: isLost };
        },
        // `with` is the rest of the group's landing, a write set (several
        // writers: the records the group made, their reservations, the chain's
        // block) checked and landed in the group's transaction, ahead of its
        // rows: the two land whole or not at all, and a set that finds a record
        // or a value moved fails the group (ALX_ERR_WRITE_CONFLICT to
        // `onFail`). Answers the set's `{ assigned, revs }` where it carried
        // one, true where it did not; false once `onFail` heard why.
        async append(entries, _headers, { first, last, onFail, with: landing }) {
          const isLanding = landing !== undefined && landing !== null;
          let set = null;
          try {
            const based = isLanding ? basedOf(landing) : null;
            set = await writing(async (tx) => {
              const made = isLanding ? await landSet(tx, landing, based) : null;
              for (let i = 0; i < entries.length; i++) {
                await tx.run(SQL.logPut, [path, logSlot, entries[i].seq, first, JSON.stringify(entries[i])]);
              }
              return made;
            });
          } catch (error) {
            onFail(error);
            return false;
          }
          for (let i = 0; i < entries.length; i++) firstOf.set(entries[i].seq, first);
          groups.push({ first, last });
          return set === null ? true : landed(landing, set);
        },
        // The list in memory moves once the medium has it: a seal or a drop that fails leaves it as it was.
        async seal(entries, from, to) {
          const next = segments.concat([{ from, to, count: entries.length }]);
          await writing((tx) => saveSegments(tx, next));
          segments = next;
        },
        async sealed(to) {
          const kept = [];
          for (let i = 0; i < groups.length; i++) {
            if (groups[i].last > to) kept.push(groups[i]);
          }
          groups = kept;
        },
        async drop(segment) {
          if (segments[0] !== segment) throw new ArgumentError('drop(segment): the oldest segment goes first');
          const rest = segments.slice(1);
          await writing(async (tx) => {
            await tx.run(SQL.logDrop, [path, logSlot, segment.from, segment.to]);
            await saveSegments(tx, rest);
          });
          segments = rest;
          for (let seq = segment.from; seq <= segment.to; seq++) firstOf.delete(seq);
        },
        saveIndex: (index) => put(SQL.metaPut, [path, indexKey, JSON.stringify(index)]),
        // The rows at `seqs` written again as the entries are now (a scrub stripped them).
        async scrub(seqs, { entriesBetween }) {
          if (seqs.length === 0) return;
          await writing(async (tx) => {
            for (let i = 0; i < seqs.length; i++) {
              const held = entriesBetween(seqs[i], seqs[i]);
              if (held.length === 1) {
                const firstSeq = firstOf.get(seqs[i]) ?? seqs[i];
                await tx.run(SQL.logPut, [path, logSlot, seqs[i], firstSeq, JSON.stringify(held[0])]);
              }
            }
          });
        },
      };
    })();

    // A record's row written, its rowid kept where it is there: the statement the row says is likelier first — an
    // UPDATE where the row names the `_id` the core read, an INSERT where it names none — and the other where the
    // first wrote nothing. The rowid the INSERT made is the `_id` the set assigned; the rev either answered, the one
    // the record holds now. A stored object's own `_id` and `rev` (one read back) are not written: the row's are the
    // medium's.
    const putRecord = async (tx, row, assigned, revs) => {
      const text = row.stored !== undefined ? JSON.stringify(withoutLocalId(row.stored)) : row.text;
      if (isCountedId(row._id)) {
        const updated = await tx.get(SQL.recordUpdate, [text, path, row.sid]);
        if (!isMissingRow(updated)) return void revs.set(row.sid, Number(updated.rev));
      }
      const made = await tx.get(SQL.recordInsert, [path, row.sid, text]);
      if (!isMissingRow(made)) {
        assigned.set(row.sid, Number(made.id));
        revs.set(row.sid, Number(made.rev));
        return;
      }
      const updated = await tx.get(SQL.recordUpdate, [text, path, row.sid]);
      if (!isMissingRow(updated)) revs.set(row.sid, Number(updated.rev));
    };

    // What another writer moved since the set was made, read inside its transaction — which holds the file's write
    // lock from its BEGIN IMMEDIATE — before any statement: every record whose rev is not the one its row was based
    // on (absent: 0), every value of a claim another sid holds. ALX_ERR_WRITE_CONFLICT with them all.
    const conflictsOf = async (tx, based, claims) => {
      const sids = [];
      if (based !== null) {
        const rows = await tx.all(SQL.recordRevs, [path, JSON.stringify([...based.keys()])]);
        const held = new Map();
        for (let i = 0; i < rows.length; i++) held.set(rows[i].sid, Number(rows[i].rev));
        for (const pair of based) {
          if ((held.get(pair[0]) ?? 0) !== pair[1]) sids.push(pair[0]);
        }
      }
      const refused = [];
      if (claims !== undefined) {
        for (let i = 0; i < claims.length; i++) {
          const claim = claims[i];
          const row = await tx.get(SQL.uniqueGet, [path, claim[0], claim[1], claim[2]]);
          if (!isMissingRow(row) && row.sid !== claim[3]) refused.push([claim[0], claim[1], claim[2], row.sid]);
        }
      }
      if (sids.length > 0 || refused.length > 0) throw writeConflict(sids, refused);
    };

    // A slot's set noted for the other handles: a row of `changes` naming what it wrote and removed, in its
    // transaction — the rows older than the window trimmed first at the handle's first note and every TRIM_EVERY.
    const noteChange = async (tx, batch) => {
      if (writer === null) return false;
      const sids = changedSids(batch);
      if (sids.length === 0) return false;
      const at = Date.now();
      if (noted++ % TRIM_EVERY === 0) await tx.run(SQL.changeTrim, [path, at - CHANGES_KEEP, path]);
      await tx.run(SQL.changeAdd, [path, writer, JSON.stringify(sids), at, path]);
      return true;
    };

    // The catalog's rows a set carries (`capabilities.catalogRows`): removed, then put — a row of a record the set
    // made takes the rowid the record was given, one laid at a rev (`[sid, row, rev]`) lands only where the record
    // is at it now (read under the transaction's write lock; skipped otherwise).
    const landCatalog = async (tx, rows, assigned) => {
      const removed = rows.remove;
      if (removed !== undefined) {
        for (let i = 0; i < removed.length; i++) await tx.run(SQL.catalogRemove, [path, removed[i]]);
      }
      const puts = rows.put;
      if (puts === undefined) return;
      const judged = [];
      for (let i = 0; i < puts.length; i++) {
        if (puts[i][2] !== undefined) judged.push(puts[i][0]);
      }
      const held = new Map();
      if (judged.length > 0) {
        const found = await tx.all(SQL.recordRevs, [path, JSON.stringify(judged)]);
        for (let i = 0; i < found.length; i++) held.set(found[i].sid, Number(found[i].rev));
      }
      for (let i = 0; i < puts.length; i++) {
        const sid = puts[i][0];
        if (puts[i][2] !== undefined && held.get(sid) !== puts[i][2]) continue;
        const id = assigned.get(sid);
        const row = id === undefined ? puts[i][1] : { ...puts[i][1], _id: id };
        await tx.run(SQL.catalogPut, [path, sid, JSON.stringify(row)]);
      }
    };

    // One write set's checks and statements inside its transaction: the conflicts first, then the reservations, kv
    // puts, the records with the pieces each makes and drops, removals, the catalog's rows, copies, kv removals, the
    // change noted.
    const landSet = async (tx, batch, based) => {
      await conflictsOf(tx, based, batch.uniques?.claim);
      const assigned = new Map();
      const revs = new Map();
      if (batch.uniques !== undefined) await landUniques(tx, batch.uniques);
      const puts = batch.kv?.put;
      if (puts !== undefined) {
        for (let i = 0; i < puts.length; i++) {
          await tx.run(SQL.kvPut, [path, puts[i][0], puts[i][1], `${puts[i][2]}`]);
        }
      }
      const rows = batch.records;
      if (rows !== undefined) {
        for (let i = 0; i < rows.length; i++) {
          const row = rows[i];
          const made = row.pieces?.put;
          if (made !== undefined) {
            for (let k = 0; k < made.length; k++) await tx.run(SQL.piecePut, [path, row.sid, made[k][0], made[k][1]]);
          }
          await putRecord(tx, row, assigned, revs);
          const dropped = row.pieces?.remove;
          if (dropped !== undefined) {
            for (let k = 0; k < dropped.length; k++) await tx.run(SQL.pieceRemove, [path, row.sid, dropped[k]]);
          }
        }
      }
      const removed = batch.remove;
      if (removed !== undefined) {
        for (let i = 0; i < removed.length; i++) await tx.run(SQL.recordRemove, [path, sidOfRemoval(removed[i])]);
      }
      if (batch.catalog !== undefined) await landCatalog(tx, batch.catalog, assigned);
      const copied = batch.copies?.put;
      if (copied !== undefined) {
        for (let i = 0; i < copied.length; i++) {
          await tx.run(SQL.copyPut, [path, copied[i][0], copied[i][1], copied[i][2]]);
        }
      }
      const removals = batch.kv?.remove;
      if (removals !== undefined) {
        for (let i = 0; i < removals.length; i++) await tx.run(SQL.kvRemove, [path, removals[i][0], removals[i][1]]);
      }
      const isNoted = await noteChange(tx, batch);
      return { assigned, revs, isNoted };
    };

    // What a set answers once committed: a record it made and then removed holds no `_id` and no rev; a change it
    // noted is read by the engine's other handles at once (no data_version moves for this connection's own).
    const landed = (batch, set) => {
      const removed = batch.remove;
      if (removed !== undefined) {
        for (let i = 0; i < removed.length; i++) {
          set.assigned.delete(sidOfRemoval(removed[i]));
          set.revs.delete(sidOfRemoval(removed[i]));
        }
      }
      if (set.isNoted) hub.kick(writer);
      return { assigned: set.assigned, revs: set.revs };
    };

    // One write set, one transaction: whole or not at all. Resolves `{ assigned, revs }`: sid → the rowid of every
    // record it made, and sid → the rev of every record it wrote. A row based on a rev, a claim: a set that finds one
    // moved writes nothing and rejects ALX_ERR_WRITE_CONFLICT.
    const write = async (batch) => {
      if (
        batch.kv === undefined &&
        batch.records === undefined &&
        batch.remove === undefined &&
        batch.copies === undefined &&
        batch.uniques === undefined &&
        batch.catalog === undefined
      ) {
        return { assigned: new Map(), revs: new Map() };
      }
      const based = basedOf(batch);
      return landed(batch, await writing((tx) => landSet(tx, batch, based)));
    };

    // The catalog's rows, a row of the catalog table each — a save writes the rows
    // that changed and the indexes and stamp into meta, so a catalog grows no
    // document and no text: nothing here is ever the whole catalog at once.
    const catalog = {
      load: () =>
        read(async (tx) => {
          const head = await meta(tx, 'catalog');
          if (head === null || typeof head !== 'object') return null;
          const rows = await tx.all(SQL.catalogAll, [path]);
          const out = [];
          for (let i = 0; i < rows.length; i++) {
            let row = null;
            try {
              row = JSON.parse(rows[i].row);
            } catch (error) {
              // A row that does not read: no catalog — the core rebuilds it from the records, and this save replaces every row.
              logger?.warn?.({ event: 'catalog.row.unreadable', sid: rows[i].sid, err: error });
              return null;
            }
            out.push([rows[i].sid, row]);
          }
          return { indexes: head.indexes, stamp: head.stamp, rows: out };
        }),
      // Every row the table holds for the path, whatever the head says (`capabilities.catalogRows`: several writers
      // land a row with its record, and no save ever says a stamp) — a row that does not read is no row.
      rows: () =>
        read(async (tx) => {
          const head = await meta(tx, 'catalog');
          const rows = await tx.all(SQL.catalogAll, [path]);
          const out = [];
          for (let i = 0; i < rows.length; i++) {
            try {
              out.push([rows[i].sid, JSON.parse(rows[i].row)]);
            } catch (error) {
              logger?.warn?.({ event: 'catalog.row.unreadable', sid: rows[i].sid, err: error });
            }
          }
          return { indexes: head?.indexes ?? null, rows: out };
        }),
      save: (indexes, stamp, { all: allRows, changed, whole }) =>
        writing(async (tx) => {
          if (whole) {
            await tx.run(SQL.catalogDrop, [path]);
            const rows = allRows();
            for (let i = 0; i < rows.length; i++) {
              await tx.run(SQL.catalogPut, [path, rows[i][0], JSON.stringify(rows[i][1])]);
            }
          } else {
            for (const entry of changed) {
              const sid = entry[0];
              const row = entry[1];
              if (row === null) await tx.run(SQL.catalogRemove, [path, sid]);
              else await tx.run(SQL.catalogPut, [path, sid, JSON.stringify(row)]);
            }
          }
          await tx.run(SQL.metaPut, [path, 'catalog', JSON.stringify({ indexes, stamp })]);
        }),
    };

    // The room: what the file holds (`page_count × page_size` — the whole file, every database in it) and the free
    // space of the file's volume; a `:memory:` database, or a connection given, says nothing of the volume.
    const estimate = async () => {
      const pages = await get(SQL.pageCount, []);
      const size = await get(SQL.pageSize, []);
      const usage =
        isMissingRow(pages) || isMissingRow(size) ? null : Number(pages.page_count) * Number(size.page_size);
      let quota = null;
      if (file !== MEMORY && database === null) {
        try {
          const { statfs } = require('node:fs/promises');
          const { dirname } = require('node:path');
          const stats = await statfs(dirname(file));
          quota = Number(stats.bavail) * Number(stats.bsize);
        } catch {
          // No volume to ask (a driver over another platform): the usage alone.
        }
      }
      return { usage, quota };
    };

    // What the others' slots land — `{ p, records }` a poll, this handle's own sets left out by its token — where
    // this handle is a slot's; `{ error }` once where the reader fell behind a trim or a poll failed.
    const changes = {
      subscribe(listener) {
        const subscription = hub.follow(path, writer, listener);
        following.add(subscription);
        return () => {
          following.delete(subscription);
          hub.stop(subscription);
        };
      },
    };

    const engineDb = {
      path,
      capabilities,
      kv,
      records,
      pieces,
      copies,
      uniques,
      log,
      catalog,
      blobs,
      write,
      estimate,
      // The handle's subscriptions end with it.
      close: async () => {
        for (const subscription of following) hub.stop(subscription);
        following.clear();
      },
    };
    if (writer !== null) engineDb.changes = changes;
    return Object.freeze(engineDb);
  };

  return Object.freeze({
    name: 'sqlite',
    capabilities,
    /** The file every database opened through the engine lives in. */
    file,
    /**
     * The database at `path`; `slot` names the instance's own log where several write it at once, `holder` who holds
     * the slot (`{ name, id }` of its lock in the `locks` namespace): a write of the handle lands only while the lock
     * names that holder.
     */
    async open(path, { durable: wanted = false, logger = null, slot = null, holder = null } = {}) {
      if (slot !== null && !isRecordSid(slot)) {
        throw new ArgumentError("sqliteEngine().open(): a slot is a text of a record sid's class");
      }
      if (holder !== null && !isHolder(holder)) {
        throw new ArgumentError('sqliteEngine().open(): holder is { name, id } — who holds the lock of the slot');
      }
      // `durable: true` on any database makes every write of the connection wait for the disk.
      if (wanted && !full) {
        full = true;
        if (connection !== null) await serial(() => connection.exec('PRAGMA synchronous = FULL'));
      }
      return openDb(path, logger, slot, slot === null ? null : holder);
    },
    /** Every row of the database at `path`, in every table, in one transaction. */
    remove: (path) =>
      transaction(async (tx) => {
        for (let i = 0; i < TABLES.length; i++) await tx.run(`DELETE FROM ${TABLES[i]} WHERE p = ?`, [path]);
      }),
    /**
     * Closes a connection the engine opened; the next call opens the file again. Every subscription to the changes
     * ends here, unheard: a poll would open the file again (close the databases over the engine first).
     */
    close: () => {
      hub.close();
      return serial(async () => {
        const closing = connection;
        connection = null;
        statements = new Map();
        if (closing === null || closing === database) return;
        if (typeof closing.close === 'function') await closing.close();
      });
    },
    /** Closes, then deletes the file (and its WAL) — nothing for `:memory:` or a connection given. */
    async destroy() {
      await this.close();
      if (file === MEMORY || database !== null) return;
      const { rm } = require('node:fs/promises');
      const suffixes = ['', '-wal', '-shm', '-journal'];
      for (let i = 0; i < suffixes.length; i++) await rm(`${file}${suffixes[i]}`, { force: true });
    },
  });
};

module.exports = { sqliteEngine };
