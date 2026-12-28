'use strict';

// A storage's entries: the records in the engine's `records` store (the files
// engine: `data/<sid>.json`), the bounded cache in
// front of them, and the catalog row each change leaves behind. An entry is
// `{ data, meta, encrypted, block }` — `meta` is the replication bookkeeping
// (see ops.js); an encrypted entry has none, it is stored as ciphertext for
// this node's key alone and is not replicated.
//
// This is the one seam where a record's file and its cached entry change,
// for the local write path, a peer's batch and a bootstrap page alike — so
// the catalog follows here, and nowhere else.
//
// A record file holding a large block holds its runs in PIECES: files
// `<sid>~<n>.json` beside it, `n` counting up per record (`gen` in the
// record file), named in the block (`parts`, a slot a piece, null where
// none). A write makes the file of a piece whose object is new (the kind
// plugin's `pieces`: the newest one a keystroke), then the record file, then
// removes the pieces it no longer names — so a crash leaves the old file
// whole, or the new one. A crash before the record file leaves new pieces
// no file names, written over as `n` reaches them again; one after it, old
// ones, left on disk and never read. A read assembles the block whole;
// `file()` hands it whole too, so a copy of it (a tag's) stands alone.

const { isRecordSid, isPlainObject, MAX_BATCH } = require('./shape.js');
const { leastOf } = require('./sid.js');
const { kvNamespace } = require('./engine.js');
const { isAlive } = require('./ops.js');
const { SyncomError } = require('./errors.js');
const { now } = require('./telemetry/writer.js');

// The kv namespace a folded tombstone's whole entry lives in (`foldMany`); its key is the record's sid.
const TOMBSTONES = 'tombstones';

const unreadableTombstone = (sid, cause) =>
  new SyncomError(`Tombstone ${sid} is unreadable`, { code: 'ALX_ERR_INTEGRITY', sid, cause, reason: 'unreadable' });

// A write set's kv part with the tombstones' removals added — the chain's puts never edited in place.
const withRemovals = (kv, removals) => {
  const out = kv === null ? {} : { ...kv };
  if (removals.length > 0) out.remove = kv !== null && Array.isArray(kv.remove) ? kv.remove.concat(removals) : removals;
  return out;
};

const isThenable = (value) => value !== null && typeof value === 'object' && typeof value.then === 'function';

// The collection an unpurged tombstone was of: the stored record's `type`, else the row's own.
const typeOfGone = (entry) => (typeof entry.data?.$type === 'string' ? entry.data.$type : entry.type);

// How many of the oldest cached entries one write looks at for one to evict.
const EVICT_SCAN = 64;
// How many sids read and found absent are remembered for the engine's sake (`fresh`): a transaction's whole batch.
const ABSENT_MAX = MAX_BATCH;

// A catalog view with the record's storage `_id` (src/engine.js).
const withLocalId = (view, localId) => {
  view._id = localId;
  return view;
};

// A value under a unique key, as one id: `type\0name\0value` (`name` the key's fields joined by `,`).
const pairOf = (type, name, value) => `${type}\0${name}\0${value}`;

// `sid` added to the set under `key` of `map`.
const addTo = (map, key, sid) => {
  const sids = map.get(key);
  if (sids === undefined) map.set(key, new Set([sid]));
  else sids.add(sid);
};

class EntryStore {
  #db;
  #cache = new Map();
  #max;
  #logger;
  #catalog;
  #pinned;
  #verify;
  #decrypt;
  #view;
  // Records whose ops are logged but whose file could not be written: held
  // in the cache, never evicted, until a write of theirs lands (or the next
  // open replays the log onto the file).
  #held = new Set();

  #before;
  #measure;
  #plugins;
  // The unique keys the storage keeps reservations of: `(type) => [{ name, fields }]` or undefined; null where no
  // key of any collection is (`createDatabase({ unique })`, a key's `check`) — then nothing here costs a thing.
  #reserved;
  // The values whose holder a row put before its landing moved (`hold`): pair id → [type, name, value, n], `n` the
  // note's count, so a landing takes away only the notes it wrote.
  #moved = new Map();
  #notes = 0;
  // Several writers: every entry carries the rev of the record it was read as or made from (src/engine.js `rev`,
  // src/local-id.js `keepRev`) — a write set's row is based on it.
  #isConcurrent = false;
  // Several writers over an engine that lands the catalog's rows with a set (`capabilities.catalogRows`): every
  // set that moves a record carries its row, so the rows in the engine are in step with the records.
  #isCarryingRows = false;
  // Per record in pieces: the counter of its piece files and the names its
  // file holds now — what a write keeps or removes.
  #parts = new Map();
  // A piece's object (a child of a run map) → the file it was written to.
  #written = new WeakMap();
  // A block assembled from pieces at a read → the names it came from: one
  // written again unchanged keeps them.
  #plain = new WeakMap();
  // The folded tombstones: the sids whose entry lives in the `tombstones` kv namespace (derived: listed at open).
  #tombstones;
  #folded = new Set();
  // The sids read cold and found absent, until their record is staged: what `fresh` is said of.
  #absent = new Set();
  // The walk of the oldest cached entries an eviction goes on with (`remember`), or null.
  #evicting = null;
  // Several writers: the landings of this instance while a read of what the others wrote is on its way — a record
  // read before one of its own writes landed is no newer than it, and laid over it the write is gone from here (the
  // cache, the catalog, a live Document) until the record moves again (`readMark`, `landedSince`). Kept only while a
  // read is on its way: a read that begins after a landing reads what that landing wrote.
  #landings = 0;
  #landedAt = new Map();
  #reading = 0;

  // `pinned(sid)` says whether the application holds a live Record of `sid`
  // (its entry stays cached); `verify(sid, data, block)` checks a cold read
  // against its chain block, or is null; `view(sid, entry)` is the lensed
  // read the catalog indexes; `before(sid, file)` runs ahead of every change
  // of a record's file with `file()` the file as it is (the tags' copy).
  constructor({
    db,
    max,
    logger,
    catalog,
    pinned,
    verify,
    decrypt,
    view,
    before = null,
    plugins = null,
    measure = null,
    reserved = null,
    concurrent = false,
    rows = false,
  }) {
    this.#db = db;
    this.#tombstones = kvNamespace(db.kv, 'tombstones');
    this.#max = max;
    this.#logger = logger;
    this.#catalog = catalog;
    this.#pinned = pinned;
    this.#verify = verify;
    this.#decrypt = decrypt;
    this.#view = view;
    this.#before = before;
    this.#plugins = plugins;
    this.#measure = measure;
    this.#reserved = reserved;
    this.#isConcurrent = concurrent;
    this.#isCarryingRows = rows;
  }

  /** A read of what other instances wrote begins: the mark its records are held to (`landedSince`), let go by `readDone`. */
  readMark() {
    this.#reading++;
    return this.#landings;
  }

  /** A read begun by `readMark` is done. */
  readDone() {
    this.#reading--;
    if (this.#reading === 0) this.#landedAt.clear();
  }

  /** Whether a write of this instance landed `sid` since `mark`: what a read begun at the mark has of it is older. */
  landedSince(sid, mark) {
    return (this.#landedAt.get(sid) ?? 0) > mark;
  }

  /** The unique keys the storage keeps reservations of, from here on: `(type) => [{ name, fields }]`, or null. */
  useReservations(reserved) {
    this.#reserved = reserved;
  }

  // The values `sid` holds under the reserved keys as its catalog row has them, into `out` (pair id → [type, name,
  // value]).
  #heldBy(sid, out) {
    const row = this.#catalog.row(sid);
    if (row === null || typeof row.type !== 'string') return;
    const keys = this.#reserved(row.type);
    if (keys === undefined) return;
    for (let k = 0; k < keys.length; k++) {
      const value = this.#catalog.rowUniqueKey(sid, keys[k].fields);
      if (value !== null) out.set(pairOf(row.type, keys[k].name, value), [row.type, keys[k].name, value]);
    }
  }

  // The values a row about to be put holds, read off its view as the catalog will read it.
  #holdsIn(row, out) {
    if (row === null || row.gone || row.encrypted || row.data === undefined || typeof row.type !== 'string') return;
    const keys = this.#reserved(row.type);
    if (keys === undefined) return;
    for (let k = 0; k < keys.length; k++) {
      const value = this.#catalog.uniqueKey(row.data, keys[k].fields);
      if (value !== null) out.set(pairOf(row.type, keys[k].name, value), [row.type, keys[k].name, value]);
    }
  }

  // A row put before its record lands (`hold`): the values it moves are noted for that landing's write set.
  #note(sid, row) {
    const pairs = new Map();
    this.#heldBy(sid, pairs);
    this.#holdsIn(row, pairs);
    for (const id of pairs.keys()) {
      const pair = pairs.get(id);
      this.#moved.set(id, [pair[0], pair[1], pair[2], ++this.#notes]);
    }
  }

  // The reservations a write set moves: every value its records held (`changes[i].was`) or hold (`.next`) under a
  // reserved key, and every value a row put before its landing moved, each given the SMALLEST sid among its holders
  // once the set is in the catalog — none holds it: removed. `{ uniques, taken }`, null for none; `taken` the
  // notes it wrote, let go of once the set landed (`#landed`).
  #reserve(changes, claiming = null) {
    const pairs = new Map();
    const taken = [];
    for (const id of this.#moved.keys()) {
      const note = this.#moved.get(id);
      pairs.set(id, note);
      taken.push([id, note[3]]);
    }
    const leaving = new Map();
    const coming = new Map();
    for (let i = 0; i < changes.length; i++) {
      const { sid, was, next } = changes[i];
      for (const id of was.keys()) {
        pairs.set(id, was.get(id));
        addTo(leaving, id, sid);
      }
      for (const id of next.keys()) {
        pairs.set(id, next.get(id));
        addTo(coming, id, sid);
      }
    }
    if (pairs.size === 0) return null;
    const put = [];
    const claim = [];
    const remove = [];
    for (const id of pairs.keys()) {
      const pair = pairs.get(id);
      const holders = new Set(this.#catalog.holdersOf(pair[0], pair[1], pair[2]));
      // Several writers: the holder this instance knows of before the set — a reservation it lets go of goes only
      // where it still names that holder. Another instance's record may have taken the value since, unheard here: a
      // removal by the value alone took that one's reservation.
      const judged = this.#isConcurrent ? leastOf(holders) : null;
      for (const sid of leaving.get(id) ?? []) holders.delete(sid);
      const entering = coming.get(id);
      for (const sid of entering ?? []) holders.add(sid);
      const least = leastOf(holders);
      if (least === null && this.#isConcurrent) {
        if (judged !== null) remove.push([pair[0], pair[1], pair[2], judged]);
      } else if (least === null) remove.push([pair[0], pair[1], pair[2]]);
      // A value a local write gives a record, with several writers: claimed — another instance's holder fails the set.
      else if (claiming !== null && claiming.has(least) && entering?.has(least) === true) {
        claim.push([pair[0], pair[1], pair[2], least]);
      } else put.push([pair[0], pair[1], pair[2], least]);
    }
    const uniques = {};
    if (remove.length > 0) uniques.remove = remove;
    if (put.length > 0) uniques.put = put;
    if (claim.length > 0) uniques.claim = claim;
    return { uniques, taken };
  }

  // A write set that carried `reserving` landed: the notes it wrote are let go of (a newer note of the same value stays).
  #landed(reserving) {
    if (reserving === null) return;
    for (let i = 0; i < reserving.taken.length; i++) {
      const id = reserving.taken[i][0];
      if (this.#moved.get(id)?.[3] === reserving.taken[i][1]) this.#moved.delete(id);
    }
  }

  // One write set of the engine, its time told (`measure(ms, ok)`): what `stats().engine` and the engine's histogram count.
  // It answers the engine's `{ assigned }`: the storage ids of the records the set made (src/engine.js).
  async #write(batch) {
    if (this.#measure === null) return this.#db.write(batch);
    const startedMs = now();
    let answer;
    try {
      answer = await this.#db.write(batch);
    } catch (error) {
      this.#measure(now() - startedMs, false);
      throw error;
    }
    this.#measure(now() - startedMs, true);
    return answer;
  }

  /** The storage `_id` of a record as this node knows it: the entry's, else its catalog row's; undefined for none. */
  localIdOf(sid, entry = undefined) {
    return entry?._id ?? this.#cache.get(sid)?._id ?? this.#catalog.row(sid)?._id;
  }

  // A sid the medium was read for and held no record of: kept until its record is staged, a bounded few — a read of
  // a record that is never made leaves its note, and past the bound the OLDEST goes, one (every note went at 4 096,
  // and a transaction of more inserts paid each its read again). Several writers write no `fresh`: no note.
  #noteAbsent(sid) {
    if (this.#isConcurrent) return;
    if (this.#absent.size >= ABSENT_MAX) this.#absent.delete(this.#absent.values().next().value);
    this.#absent.add(sid);
  }

  /** The record's file as it is — its text — or null when there is none. */
  async file(sid) {
    const text = await this.#db.records.raw(sid);
    if (text === null) return null;
    // A record in pieces is handed whole: a copy of it stands alone.
    if (!text.includes('"parts":')) return text;
    let stored = null;
    try {
      stored = JSON.parse(text);
    } catch {
      return text;
    }
    if (!isPlainObject(stored) || stored.encrypted) return text;
    const whole = { ...stored, meta: await this.#assemble(sid, stored.meta, undefined, false) };
    delete whole.gen;
    return JSON.stringify(whole);
  }

  /** Whether `sid` is held: logged, in the cache, its file behind. */
  held(sid) {
    return this.#held.has(sid);
  }

  /** The held sids. */
  heldSids() {
    return new Set(this.#held);
  }

  // What the newest tag keeps of the record before its file changes —
  // `{ copy: [tag, sid, text], done }` or null: the copy rides in the write
  // set, ahead of the record, and `done()` marks it once the set is down.
  #changing(sid) {
    if (this.#before === null) return null;
    return this.#before(sid, () => this.file(sid));
  }

  get size() {
    return this.#cache.size;
  }

  get max() {
    return this.#max;
  }

  /** The cached entry as it is, or undefined — raw, for callers that know not to touch it. */
  cached(sid) {
    return this.#cache.get(sid);
  }

  forget(sid) {
    this.#cache.delete(sid);
  }

  // The newest entries stay; a live Record pins its own, a held one stays
  // until it lands. Absent sids are never cached — the catalog knows what
  // exists. The oldest are looked at a few at a time: what cannot go is
  // passed over, so a cache over its bound by what it must keep stays over
  // it, and a write never walks the whole cache. The walk is ONE, kept from a
  // write to the next (`#evicting`) and begun again once it reached the end:
  // begun at every write, it passed again every entry the walks before had
  // passed over and the holes their deletions left (an insert into a full
  // cache was a tenth slower).
  remember(sid, entry) {
    this.#cache.delete(sid);
    this.#cache.set(sid, entry);
    if (this.#cache.size <= this.#max) return;
    for (let looked = 0; looked < EVICT_SCAN && this.#cache.size > this.#max; looked++) {
      this.#evicting ??= this.#cache.keys();
      const step = this.#evicting.next();
      if (step.done) {
        this.#evicting = null;
        continue;
      }
      const key = step.value;
      if (key === sid || this.#pinned(key) || this.#held.has(key)) continue;
      this.#cache.delete(key);
    }
  }

  // A cached entry, known at once (touched as a load touches it); undefined
  // when only the file can tell.
  peek(sid) {
    const cached = this.#cache.get(sid);
    if (cached !== undefined) this.remember(sid, cached);
    return cached;
  }

  /** Lists the `tombstones` namespace once — the sids whose entry lives there. Run at open, before the catalog loads. */
  async open() {
    const sids = await this.#tombstones.list();
    for (let i = 0; i < sids.length; i++) {
      if (isRecordSid(sids[i])) this.#folded.add(sids[i]);
    }
  }

  /** Whether `sid` is a folded tombstone: its entry in the `tombstones` kv namespace, no record file. */
  folded(sid) {
    return this.#folded.has(sid);
  }

  /** How many tombstones are folded into the namespace. */
  get foldedCount() {
    return this.#folded.size;
  }

  /** The folded sids, sorted — a copy. */
  foldedSids() {
    const sids = [];
    for (const sid of this.#folded) sids.push(sid);
    sids.sort();
    return sids;
  }

  async load(sid, stored = undefined) {
    if (!isRecordSid(sid)) return null;
    // `stored` given — read by a page's `getMany` — is taken as the record; the cache is asked otherwise.
    if (stored === undefined) {
      const cached = this.#cache.get(sid);
      if (cached !== undefined) {
        this.remember(sid, cached);
        return cached;
      }
      stored = await this.#db.records.get(sid);
      // Read, and none there: said to the engine where the record is made (`fresh`), so it looks for no `_id` of a
      // row it would overwrite — an insert once read its absent record twice, here and there.
      if (stored === null) this.#noteAbsent(sid);
    }
    if (stored === null) return this.#fromTombstone(sid);
    const entry = await this.#fromStored(sid, stored);
    // Laid while this read was under way: a landing's, newer than what was read. The read put back the record as it
    // was before (a record made again — `repair()`, an op undone — is written with nothing of it in the cache).
    const laid = this.#cache.get(sid);
    if (laid !== undefined) return laid;
    this.remember(sid, entry);
    return entry;
  }

  // A tombstone whose file was folded into the `tombstones` kv namespace
  // (`foldMany`): the whole entry read back from there — dead, and what every
  // op below its stamps is moot against — or null where there is none. The
  // row gates the read for a follower, whose set is as of its open: a gone
  // row with no record file is asked of the namespace.
  async #fromTombstone(sid) {
    if (!this.#folded.has(sid) && this.#catalog.row(sid)?.gone !== true) return null;
    const text = await this.#tombstones.get(sid);
    if (text === null) return null;
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw unreadableTombstone(sid, error);
    }
    if (!isPlainObject(parsed) || !isPlainObject(parsed.meta)) throw unreadableTombstone(sid, null);
    const data = isPlainObject(parsed.data) ? parsed.data : {};
    const entry = { data, meta: parsed.meta, encrypted: false, block: null };
    if (typeof parsed.type === 'string') entry.type = parsed.type;
    if (typeof parsed.scope === 'string') entry.scope = parsed.scope;
    this.#folded.add(sid);
    this.remember(sid, entry);
    return entry;
  }

  /**
   * Folds tombstones (`@alexify/syncom/cleanup`): each record's whole entry —
   * its collection, its data, its meta — written to the `tombstones` kv
   * namespace and its file removed, in ONE write set (atomic where the engine
   * has transactions; the kv put before the file on files), so a read finds
   * the tombstone whole whichever side a crash left. The catalog row does
   * not change: the catalog is derived from the records and the tombstones
   * alike. A live, encrypted or folded record is left as it is; a gone row
   * with nothing behind it is taken off. Answers the sids folded.
   */
  async foldMany(sids) {
    const puts = [];
    const removals = [];
    const copies = [];
    const marks = [];
    const folded = [];
    for (let i = 0; i < sids.length; i++) {
      const sid = sids[i];
      if (this.#folded.has(sid)) continue;
      const entry = await this.load(sid);
      if (entry === null) {
        // A gone row and no record behind it: nothing to fold, nothing to keep.
        this.#catalog.put(sid, null);
        continue;
      }
      if (entry.encrypted || isAlive(entry) || !Array.isArray(entry.meta.deleted)) continue;
      const keeping = await this.#changing(sid);
      if (keeping !== null) {
        copies.push(keeping.copy);
        marks.push(keeping.done);
      }
      const type = typeof entry.data.$type === 'string' ? entry.data.$type : (this.#catalog.row(sid)?.type ?? null);
      const { scope, data, meta } = entry;
      puts.push([TOMBSTONES, sid, JSON.stringify({ type, scope, data, meta })]);
      // Several writers: the record goes only at the rev it was judged at — another instance may have revived it
      // since this one read it, and a removal that knew nothing of that took the revival with the tombstone.
      removals.push(this.#isConcurrent ? [sid, entry.rev ?? 0] : sid);
      folded.push([sid, entry]);
    }
    if (removals.length === 0) return [];
    const batch = { kv: { put: puts }, remove: removals };
    if (copies.length > 0) batch.copies = { put: copies };
    try {
      await this.#write(batch);
    } catch (error) {
      // A record another instance moved first: nothing of the set landed; what it read is dropped, and the sweep
      // finds the records as they are at its next pass.
      if (error?.code !== 'ALX_ERR_WRITE_CONFLICT') throw error;
      for (let i = 0; i < folded.length; i++) this.forget(folded[i][0]);
      return [];
    }
    for (let i = 0; i < marks.length; i++) marks[i]();
    const gone = [];
    for (let i = 0; i < folded.length; i++) {
      const pair = folded[i];
      const sid = pair[0];
      const entry = pair[1];
      await this.#drop(sid, new Set(), 0);
      this.#folded.add(sid);
      this.remember(sid, entry);
      gone.push(sid);
    }
    return gone;
  }

  /**
   * Takes folded tombstones away for good (`cleanup({ drop: true })`): the kv
   * entries removed in one write set, the catalog rows with them — a late op
   * then makes a new record. A sid that is not folded is left alone. With
   * `keepRows` the rows stay (an entry beside a file: the file is the record). Answers how many.
   */
  async dropMany(sids, { keepRows = false } = {}) {
    const removals = [];
    for (let i = 0; i < sids.length; i++) {
      if (this.#folded.has(sids[i])) removals.push([TOMBSTONES, sids[i]]);
    }
    if (removals.length === 0) return 0;
    const batch = { kv: { remove: removals } };
    if (this.#isCarryingRows && !keepRows) {
      const gone = [];
      for (let i = 0; i < removals.length; i++) gone.push(removals[i][1]);
      batch.catalog = { remove: gone };
    }
    await this.#write(batch);
    for (let i = 0; i < removals.length; i++) {
      const sid = removals[i][1];
      this.#folded.delete(sid);
      this.#cache.delete(sid);
      if (!keepRows) this.#catalog.put(sid, null);
    }
    return removals.length;
  }

  /**
   * Several records as `load` gives them, a Map by sid (null for one that is
   * not there): the cached ones at once, the rest in ONE read of the engine
   * (`records.getMany`). A sid that is no sid reads as absent; one that
   * fails to parse throws, as a load does.
   */
  async loadMany(sids) {
    const out = new Map();
    const wanted = [];
    for (let i = 0; i < sids.length; i++) {
      const sid = sids[i];
      if (out.has(sid)) continue;
      if (!isRecordSid(sid)) {
        out.set(sid, null);
        continue;
      }
      const cached = this.#cache.get(sid);
      if (cached !== undefined) {
        this.remember(sid, cached);
        out.set(sid, cached);
      } else {
        out.set(sid, null);
        wanted.push(sid);
      }
    }
    if (wanted.length === 0) return out;
    const found = await this.#db.records.getMany(wanted);
    for (let i = 0; i < wanted.length; i++) {
      const stored = found.get(wanted[i]) ?? null;
      if (stored === null) {
        // Read, and none there: said where the record is made, as a load says it (a bulk's page read so).
        this.#noteAbsent(wanted[i]);
        const folded = await this.#fromTombstone(wanted[i]);
        if (folded !== null) out.set(wanted[i], folded);
        continue;
      }
      const entry = await this.#fromStored(wanted[i], stored);
      this.remember(wanted[i], entry);
      out.set(wanted[i], entry);
    }
    return out;
  }

  /**
   * A record file's text as an entry: checked against its chain block,
   * decrypted when sealed. A file torn by a crash, or not ours, is evidence,
   * like a failed check — never a bare SyntaxError. `repair(sid)` rebuilds
   * the record's own file from the log.
   */
  async parse(sid, raw) {
    let stored = null;
    let cause = undefined;
    try {
      stored = JSON.parse(raw);
    } catch (error) {
      cause = error;
    }
    if (stored === null || typeof stored !== 'object' || Array.isArray(stored)) {
      throw new SyncomError(`Record ${sid} is unreadable`, { code: 'ALX_ERR_INTEGRITY', sid, cause });
    }
    return this.#fromStored(sid, stored);
  }

  // A stored record (the engine's, parsed) as an entry: checked against its
  // A sealed record's data as this node's key opens it. One the key does not open — another node sealed it (a slot of
  // several writers, a process back as another slot), or its ciphertext is torn — is said with a code and the record,
  // never as the cipher's own words (`ERR_OSSL_RSA_OAEP_DECODING_ERROR`). The plugin missing is said as it is.
  async #opened(sid, data) {
    try {
      return await this.#decrypt(data);
    } catch (cause) {
      if (cause?.code === 'ALX_ERR_PLUGIN_MISSING') throw cause;
      throw new SyncomError(
        `Record ${sid} does not open with this node's key (another node sealed it, or it is torn)`,
        {
          code: 'ALX_ERR_DECRYPT_FAILED',
          sid,
          reason: 'key',
          cause,
        },
      );
    }
  }

  // chain block (unless `isChecked` is false: a rebuild's row, never an entry
  // a reader is handed), decrypted when sealed, its pieces made whole.
  async #fromStored(sid, stored, isChecked = true) {
    const { data, meta, encrypted, block } = stored;
    if (isChecked && this.#verify !== null) {
      const isValid = await this.#verify(sid, data, block);
      if (!isValid) throw new SyncomError(`Record ${sid} is invalid`, { code: 'ALX_ERR_INTEGRITY', sid });
    }
    const rev = this.#isConcurrent && typeof stored.rev === 'number' ? stored.rev : undefined;
    if (encrypted) {
      const sealed = { data: await this.#opened(sid, data), meta: null, encrypted: true, block };
      if (stored._id !== undefined) sealed._id = stored._id;
      if (rev !== undefined) sealed.rev = rev;
      return sealed;
    }
    const entry = { data, meta: await this.#assemble(sid, meta, stored.gen, true), encrypted: false, block };
    // A tombstone's collection rides on its stored record (`type`): its data is empty.
    if (typeof stored.type === 'string') entry.type = stored.type;
    // And its scope (src/ops.js `keepScope`), a purged record's too: who may be told of it.
    if (typeof stored.scope === 'string') entry.scope = stored.scope;
    // The storage's own id of the record (src/engine.js): the catalog's row keeps it from here.
    if (stored._id !== undefined) entry._id = stored._id;
    if (rev !== undefined) entry.rev = rev;
    return entry;
  }

  // A block in pieces made whole: each named piece read and its runs laid
  // into one map. The stored record is the engine's — a native engine hands
  // out the object it holds — so the meta is copied at its first block in
  // pieces, never changed in place. With `track`, the record's pieces are
  // what its file names now.
  async #assemble(sid, stored, gen, track) {
    const blocks = stored?.blocks;
    if (!isPlainObject(blocks)) return stored;
    let meta = stored;
    let names = null;
    // Every piece the blocks name, read in ONE call of the engine: a round trip a piece was the cold read's cost.
    const wanted = [];
    for (const field of Object.keys(blocks)) {
      const held = blocks[field];
      if (!isPlainObject(held) || !Array.isArray(held.parts)) continue;
      for (let i = 0; i < held.parts.length; i++) {
        const name = held.parts[i];
        if (name === null) continue;
        if (typeof name !== 'string' || !name.startsWith(`${sid}~`) || !name.endsWith('.json')) {
          throw new SyncomError(`Record ${sid} names a piece not its own`, { code: 'ALX_ERR_INTEGRITY', sid });
        }
        wanted.push(name);
      }
    }
    const texts = wanted.length > 0 ? await this.#db.pieces.getMany(sid, wanted) : new Map();
    for (const field of Object.keys(blocks)) {
      const held = blocks[field];
      if (!isPlainObject(held) || !Array.isArray(held.parts)) continue;
      const runs = {};
      for (let i = 0; i < held.parts.length; i++) {
        const name = held.parts[i];
        if (name === null) continue;
        let piece = null;
        try {
          const text = texts.get(name) ?? null;
          if (text === null) throw new SyncomError(`piece ${name} is missing`, { code: 'ALX_ERR_INTEGRITY', sid });
          piece = JSON.parse(text);
        } catch (cause) {
          throw new SyncomError(`Record ${sid} is unreadable: its piece ${name}`, {
            code: 'ALX_ERR_INTEGRITY',
            sid,
            cause,
          });
        }
        if (!isPlainObject(piece)) {
          throw new SyncomError(`Record ${sid}: piece ${name}`, { code: 'ALX_ERR_INTEGRITY', sid });
        }
        const keys = Object.keys(piece);
        for (let k = 0; k < keys.length; k++) {
          if (keys[k] !== '__proto__') runs[keys[k]] = piece[keys[k]];
        }
        (names ??= new Set()).add(name);
      }
      const plain = {};
      const keys = Object.keys(held);
      for (let k = 0; k < keys.length; k++) {
        if (keys[k] !== 'parts') plain[keys[k]] = held[keys[k]];
      }
      plain.runs = runs;
      if (meta === stored) meta = { ...stored, blocks: { ...blocks } };
      meta.blocks[field] = plain;
      this.#plain.set(plain, held.parts);
    }
    if (track && (names !== null || Number.isSafeInteger(gen))) {
      this.#parts.set(sid, { gen: Number.isSafeInteger(gen) ? gen : 0, names: names ?? new Set() });
    }
    return meta;
  }

  // The meta as the record file holds it: every large block in pieces, the
  // files of the new ones to write first, the names it keeps, the counter.
  #split(sid, meta) {
    const known = this.#parts.get(sid);
    let gen = known === undefined ? 0 : known.gen;
    const kept = new Set();
    const writes = [];
    const blocks = meta?.blocks;
    if (!isPlainObject(blocks) || this.#plugins === null) return { meta, writes, kept, gen };
    let out = meta;
    for (const field of Object.keys(blocks)) {
      const block = blocks[field];
      let names = this.#plain.get(block);
      let head = null;
      if (names !== undefined) {
        // Read in pieces and unchanged: the same files.
        head = {};
        const keys = Object.keys(block);
        for (let k = 0; k < keys.length; k++) {
          if (keys[k] !== 'runs') head[keys[k]] = block[keys[k]];
        }
        for (let i = 0; i < names.length; i++) {
          if (names[i] !== null) kept.add(names[i]);
        }
      } else {
        const code = isPlainObject(block) ? block.k : undefined;
        const mod =
          typeof code === 'string' && Object.hasOwn(this.#plugins.byCode, code)
            ? this.#plugins.byCode[code]
            : undefined;
        if (mod === undefined || typeof mod.pieces !== 'function') continue;
        const split = mod.pieces(block);
        if (split === null) continue;
        head = split.head;
        names = [];
        for (let i = 0; i < split.slots.length; i++) {
          const slot = split.slots[i];
          if (slot === null) {
            names.push(null);
            continue;
          }
          let name = this.#written.get(slot.key);
          if (name === undefined || known === undefined || !known.names.has(name)) {
            name = `${sid}~${++gen}.json`;
            writes.push([name, slot.text()]);
            this.#written.set(slot.key, name);
          }
          names.push(name);
          kept.add(name);
        }
      }
      if (out === meta) out = { ...meta, blocks: { ...blocks } };
      out.blocks[field] = { ...head, parts: names };
    }
    // The pieces the record named and names no more: dropped in the write set, after its file.
    const dropped = [];
    if (known !== undefined) {
      for (const name of known.names) {
        if (!kept.has(name)) dropped.push(name);
      }
    }
    return { meta: out, writes, dropped, kept, gen };
  }

  // The pieces a record holds now, remembered — none, forgotten.
  #parted(sid, kept, gen) {
    if (gen > 0) this.#parts.set(sid, { gen, names: kept });
    else this.#parts.delete(sid);
  }

  // The pieces of `sid` its file no longer names, removed — after the file;
  // a sealed or a removed record's (a write set carries a record's own).
  async #drop(sid, kept, gen) {
    const known = this.#parts.get(sid);
    if (known !== undefined) {
      for (const name of known.names) {
        if (kept.has(name)) continue;
        try {
          await this.#db.pieces.remove(sid, name);
        } catch (error) {
          this.#logger.warn({ event: 'storage.piece.unremoved', sid, name, err: error });
        }
      }
    }
    this.#parted(sid, kept, gen);
  }

  // The catalog's view of an entry: what `put` takes — at once, a promise
  // only where a lens runs. Derived state never fails a write: a lens that
  // throws (a migration returning no object) indexes the raw data here and
  // throws on the read, where it is reported.
  row(sid, entry) {
    if (entry === null) return null;
    const view = this.#rowOf(sid, entry);
    // The storage's own id where the entry carries it (read or written here); the catalog keeps it otherwise.
    if (entry._id === undefined) return view;
    if (isThenable(view)) return view.then((row) => withLocalId(row, entry._id));
    return withLocalId(view, entry._id);
  }

  #rowOf(sid, entry) {
    if (entry.encrypted) return { type: entry.data?.$type, v: null, encrypted: true };
    if (!isAlive(entry)) {
      // A tombstone's row keeps the collection the record was of (its data is empty: the stored record's `type`,
      // else the row's own) and the stamp of its delete, for a reader that never opens the file (cleanup, a pipeline).
      // A purge erases the collection with the record: its row names none.
      const purged = Boolean(entry.meta.purged);
      const type = purged ? null : typeOfGone(entry);
      const row = { type, v: entry.meta.v ?? null, gone: true };
      if (purged) row.purged = true;
      const { deleted } = entry.meta;
      if (Array.isArray(deleted)) row.deleted = [deleted[0], deleted[1]];
      return row;
    }
    let data = null;
    try {
      data = this.#view(sid, entry);
    } catch (error) {
      return this.#unlensed(sid, entry, error);
    }
    if (isThenable(data)) {
      return data.then(
        (view) => ({ type: entry.data.$type, v: entry.meta.v ?? null, data: view }),
        (error) => this.#unlensed(sid, entry, error),
      );
    }
    return { type: entry.data.$type, v: entry.meta.v ?? null, data };
  }

  #unlensed(sid, entry, error) {
    this.#logger.warn({ event: 'catalog.lens', sid, err: error });
    return { type: entry.data.$type, v: entry.meta.v ?? null, data: entry.data };
  }

  // Puts what the record `sid` is now; a record that fails its integrity
  // check is left out, like a replay leaves it alone. `{ verify: false }` with
  // the record a page read (`stored`) puts its row WITHOUT the check against
  // the chain and without keeping the entry: several writers rebuild at every
  // open, a record read for its row alone, and the check — a block read and
  // two hashes a record — was most of that open; the record is verified when
  // it is read, as any cold read.
  // `isThrown`: a record that does not read rejects, for its caller to count — what hears another instance's writes
  // (src/database.js `#reread`): skipped and logged, it read as done, and the follower read the old record for good.
  // `keep`: a record read without its check (`verify: false`) kept in the cache all the same, as a load keeps it.
  async index(sid, stored = undefined, { verify = true, isThrown = false, keep = false } = {}) {
    let entry = null;
    try {
      const isBare = !verify && stored !== undefined && stored !== null;
      entry = isBare ? await this.#fromStored(sid, stored, false) : await this.load(sid, stored);
      if (isBare && keep) this.remember(sid, entry);
    } catch (error) {
      if (isThrown) throw error;
      return void this.#logger.warn({ event: 'catalog.skipped', sid, err: error });
    }
    this.#catalog.put(sid, await this.row(sid, entry));
  }

  /**
   * Puts what the records `sids` are now, read in ONE call of the engine
   * (`loadMany`) — a collection defined after the open indexes its records
   * a page at a time; a page that does not read whole falls back to a record
   * at a time, which logs what it skips.
   */
  async indexMany(sids) {
    let found = null;
    try {
      found = await this.loadMany(sids);
    } catch {
      for (let i = 0; i < sids.length; i++) await this.index(sids[i]);
      return;
    }
    for (const pair of found) {
      const sid = pair[0];
      const entry = pair[1];
      if (entry === null) continue;
      this.#catalog.put(sid, await this.row(sid, entry));
    }
  }

  // A replicated entry: the file, the cache, the catalog row — unless the
  // row is right already (the entry held by `hold` landing on its file: the
  // catalog read it then, and a watcher must not hear of it twice).
  async write(sid, entry, blockHash, kv = null) {
    await this.writeMany(new Map([[sid, entry]]), blockHash, kv);
  }

  /**
   * A batch of replicated entries landed as ONE write set of the engine
   * (atomic where the engine has transactions): each record's new pieces and
   * its stored form, in sid order as given; then, per record, the pieces its
   * file no longer names dropped, the cache and the catalog row — unless the
   * row is right already (the entry held by `hold` landing on its file: the
   * catalog read it then, and a watcher must not hear of it twice).
   */
  async writeMany(touched, blockHash, kv = null) {
    const staged = await this.stageMany(touched, blockHash, kv);
    await staged.finish(await this.#write(staged.batch));
  }

  /**
   * The write set a batch of entries lands as, and what lays the cache and the catalog once the engine answered
   * (`finish(answer)`): `writeMany` writes it at once; several writers hand it to the log with the group whose ops
   * made it (src/log.js `land`), one transaction. `claiming` names the records whose reservations the set CLAIMS
   * (a local write's: another holder fails the set) rather than puts (a peer's, the smaller sid's).
   */
  async stageMany(touched, blockHash, kv = null, claiming = null) {
    const rows = [];
    const after = [];
    const copies = [];
    const marks = [];
    // The rows the reservations were read off — and, where the rows ride with the records, the ones the set
    // carries — put once the set landed; the values each record held and holds.
    const nextRows = this.#reserved === null && !this.#isCarryingRows ? null : new Map();
    const changes = [];
    const riding = [];
    for (const pair of touched) {
      const sid = pair[0];
      const entry = pair[1];
      if (this.#reserved !== null) await this.#changesOf(sid, entry, nextRows, changes);
      if (this.#isCarryingRows) riding.push([sid, await this.#ridingRow(sid, entry, nextRows)]);
      const keeping = await this.#changing(sid);
      if (keeping !== null) {
        copies.push(keeping.copy);
        marks.push(keeping.done);
      }
      const { meta, writes, dropped, kept, gen } = this.#split(sid, entry.meta);
      const stored = { data: entry.data, meta, encrypted: false, timestamp: Date.now(), block: blockHash };
      if (gen > 0) stored.gen = gen;
      if (!isAlive(entry) && !entry.meta.purged) {
        // A tombstone's data is empty: its collection rides on the stored record, so a rebuild keeps it (a purge erases it).
        const type = typeof entry.data?.$type === 'string' ? entry.data.$type : (this.#catalog.row(sid)?.type ?? null);
        if (type !== null) stored.type = type;
      }
      if (entry.scope !== undefined) stored.scope = entry.scope;
      const row = { sid, stored };
      const known = this.localIdOf(sid, entry);
      if (known !== undefined) row._id = known;
      // The note is this set's alone: whatever comes of it, the next row of the sid says nothing.
      else if (this.#absent.delete(sid) && !this.#isConcurrent) row.fresh = true;
      // Several writers: the rev the write was made against (0, none in the storage) — another instance's write
      // since fails the set (src/engine.js, ALX_ERR_WRITE_CONFLICT).
      if (this.#isConcurrent) row.rev = entry.rev ?? 0;
      if (writes.length > 0 || dropped.length > 0) {
        row.pieces = {};
        if (writes.length > 0) row.pieces.put = writes;
        if (dropped.length > 0) row.pieces.remove = dropped;
      }
      rows.push(row);
      after.push([sid, entry, kept, gen]);
    }
    // ONE write set: the kv puts — a chain block and its tail — the tags' copies of the records as they were,
    // the records with the pieces they make and drop. Atomic where the engine has transactions.
    // A folded sid written again — a revival above its stamps, a purge, a repair: its tombstone leaves the
    // namespace in the same set.
    const unfolding = [];
    for (const pair of touched) {
      const sid = pair[0];
      if (this.#folded.has(sid)) unfolding.push([TOMBSTONES, sid]);
    }
    const batch = { records: rows };
    if (kv !== null || unfolding.length > 0) batch.kv = withRemovals(kv, unfolding);
    if (copies.length > 0) batch.copies = { put: copies };
    // The reservations the set moves ride in it: atomic with the records where the engine has transactions.
    const reserving = this.#reserved === null ? null : this.#reserve(changes, claiming);
    if (reserving !== null) batch.uniques = reserving.uniques;
    if (riding.length > 0) batch.catalog = { put: riding };
    const finish = (answer) => this.#finish(answer, { rows, after, unfolding, marks, reserving, nextRows, blockHash });
    return { batch, finish };
  }

  // A staged set landed (`answer` the engine's `{ assigned, revs }`): the notes it wrote let go of, the cache and
  // the catalog laid as the records now are.
  async #finish(answer, { rows, after, unfolding, marks, reserving, nextRows, blockHash }) {
    const assigned = answer?.assigned ?? null;
    this.#landed(reserving);
    for (let i = 0; i < unfolding.length; i++) this.#folded.delete(unfolding[i][1]);
    for (let i = 0; i < marks.length; i++) marks[i]();
    for (let i = 0; i < after.length; i++) {
      const landed = after[i];
      const sid = landed[0];
      const entry = landed[1];
      const kept = landed[2];
      const gen = landed[3];
      this.#parted(sid, kept, gen);
      if (this.#reading > 0) this.#landedAt.set(sid, ++this.#landings);
      const held = this.#held.has(sid) ? this.#cache.get(sid) : undefined;
      const isIndexed = held !== undefined && held.data === entry.data && held.meta === entry.meta;
      this.#held.delete(sid);
      // The composed view rides along: it reads data and meta alone, and both are the same objects here.
      const cached = {
        data: entry.data,
        meta: entry.meta,
        encrypted: false,
        block: blockHash,
        composed: entry.composed,
      };
      if (entry.scope !== undefined) cached.scope = entry.scope;
      const localId = assigned?.get(sid) ?? rows[i]._id;
      if (localId !== undefined) cached._id = localId;
      // The rev the record has now: the next write of it is based on it.
      const rev = answer?.revs?.get(sid);
      if (this.#isConcurrent && rev !== undefined) cached.rev = rev;
      this.remember(sid, cached);
      // A held entry's row was put before it landed, with no `_id` yet: the landing gives it the one it answered.
      if (isIndexed) this.#catalog.adoptLocalId(sid, localId);
      else this.#catalog.put(sid, await this.#landedRow(sid, cached, nextRows, localId));
    }
  }

  // What a record's landing moves of the reservations: the values its row held and the ones its next row holds —
  // that row kept in `nextRows` for the catalog's put after the landing (read once).
  async #changesOf(sid, entry, nextRows, changes) {
    const was = new Map();
    this.#heldBy(sid, was);
    const type = isAlive(entry) ? entry.data?.$type : null;
    const next = new Map();
    if (typeof type === 'string' && this.#reserved(type) !== undefined) {
      const row = await this.row(sid, entry);
      nextRows.set(sid, row);
      this.#holdsIn(row, next);
    }
    if (was.size > 0 || next.size > 0) changes.push({ sid, was, next });
  }

  // The catalog's row a record's landing carries in its set (several writers): the view read once — kept in
  // `nextRows` for the put after the landing — as the catalog will keep it, stamped with what it was derived under.
  // A record the set makes has no `_id` yet: the engine lays the one it gives the record.
  async #ridingRow(sid, entry, nextRows) {
    let view = nextRows.get(sid);
    if (view === undefined) {
      view = await this.row(sid, entry);
      nextRows.set(sid, view);
    }
    return this.#catalog.staged(sid, view);
  }

  // The row a landing puts: the one the reservations were read off, given its `_id`, else read now.
  #landedRow(sid, cached, nextRows, localId) {
    const row = nextRows?.get(sid);
    if (row === undefined || row === null) return this.row(sid, cached);
    return localId === undefined ? row : withLocalId(row, localId);
  }

  // An entry whose op is logged but whose file (or chain block) could not be
  // written: the cache and the catalog hold what the log says, so reads see
  // the write; the file catches up when a later write of it lands, or when
  // the next open replays the log.
  // At once — a promise only where the row waits for a lens.
  hold(sid, entry) {
    const cached = { data: entry.data, meta: entry.meta, encrypted: false, block: null, composed: entry.composed };
    if (entry.scope !== undefined) cached.scope = entry.scope;
    const localId = this.localIdOf(sid, entry);
    if (localId !== undefined) cached._id = localId;
    this.#held.add(sid);
    this.remember(sid, cached);
    const row = this.row(sid, cached);
    if (isThenable(row)) return row.then((value) => void this.#putHeld(sid, value));
    this.#putHeld(sid, row);
    return undefined;
  }

  // A held entry's row in the catalog — the values it moves noted first, before the catalog has it: its landing's
  // write set carries their reservations.
  #putHeld(sid, row) {
    if (this.#reserved !== null) this.#note(sid, row);
    this.#catalog.put(sid, row, true);
  }

  // An entry sealed for this node's key: `record` is the ciphertext the
  // file holds, `data` what the cache (and so a read) holds.
  async writeSealed(sid, record, data, blockHash, kv = null) {
    const keeping = await this.#changing(sid);
    const stored = { data: record, meta: null, encrypted: true, timestamp: Date.now(), block: blockHash };
    const known = this.localIdOf(sid);
    // Written past stageMany: whatever was noted of the sid's absence holds no more.
    this.#absent.delete(sid);
    const batch = { records: [known === undefined ? { sid, stored } : { sid, stored, _id: known }] };
    const unfolding = this.#folded.has(sid) ? [[TOMBSTONES, sid]] : [];
    if (kv !== null || unfolding.length > 0) batch.kv = withRemovals(kv, unfolding);
    if (keeping !== null) batch.copies = { put: [keeping.copy] };
    // A sealed record holds no value: what its plain row held is let go of, in the same set.
    let reserving = null;
    if (this.#reserved !== null) {
      const was = new Map();
      this.#heldBy(sid, was);
      reserving = this.#reserve(was.size === 0 ? [] : [{ sid, was, next: new Map() }]);
      if (reserving !== null) batch.uniques = reserving.uniques;
    }
    if (this.#isCarryingRows) {
      const sealed = { type: data?.$type, v: null, encrypted: true, _id: known };
      batch.catalog = { put: [[sid, this.#catalog.staged(sid, sealed)]] };
    }
    const localId = (await this.#write(batch))?.assigned?.get(sid) ?? known;
    this.#landed(reserving);
    this.#folded.delete(sid);
    keeping?.done();
    await this.#drop(sid, new Set(), 0);
    const cached = { data, meta: null, encrypted: true, block: blockHash };
    if (localId !== undefined) cached._id = localId;
    this.remember(sid, cached);
    this.#catalog.put(sid, { type: data?.$type, v: null, encrypted: true, _id: localId });
  }

  // A sealed entry removed: an encrypted record has no op, so no tombstone.
  async remove(sid) {
    const keeping = await this.#changing(sid);
    const batch = { remove: [sid] };
    if (this.#folded.has(sid)) batch.kv = { remove: [[TOMBSTONES, sid]] };
    if (keeping !== null) batch.copies = { put: [keeping.copy] };
    if (this.#isCarryingRows) batch.catalog = { remove: [sid] };
    await this.#write(batch);
    this.#folded.delete(sid);
    keeping?.done();
    await this.#drop(sid, new Set(), 0);
    this.#cache.delete(sid);
    this.#catalog.put(sid, null);
  }
}

module.exports = { EntryStore };
