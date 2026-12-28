'use strict';

const { SyncomError, isQuotaError, ArgumentError } = require('./errors.js');

// The persisted operation log: every op this node applied — its own and the
// ones it accepted from peers — in the order they landed here. Two things read
// it: a subscriber resuming from an event id (`since`), and the node itself on
// reopen (the tail is replayed onto the records, which is what makes a crash
// between "logged" and "written to data/" recoverable).
//
// The medium is a store (`options.store`): the files engine's journals and
// segments under `<path>/log/` by default (src/files/journal.js — open files
// a group each or a journal a line per group, sealed segments, `corrupt/`,
// `index.json`), a native engine's rows otherwise. The log knows seqs, the
// vector, the streams and what is applied; every file name is the store's.
//
// Ids are `<epoch>.<seq>`. The epoch is minted once, when the log is created,
// so a subscriber holding an id from a previous incarnation (a wiped or
// restored data directory) is told to bootstrap instead of being fed a numeric
// coincidence. `floor` is the lowest seq still retained: below it, and for an
// unknown epoch, `since()` answers null — "I cannot resume you, take a
// snapshot" — never a silent gap.
//
// Every entry an append is handed a fingerprint for keeps it (`fp`, the
// SHA-256 of the op's header, src/header.js), and the log knows, by stream
// (`origin@scope`, vector.js opKey) and seq, the fingerprint of every op it
// retains — and of the newest op of every stream it ever held, its HEAD, kept
// in the index beside the vector, so a stream compacted away still has one.
// Both move with the vector, at the append, and go back with it when a group
// fails: what a writer chains its next op to (`prev`), and what a peer's op is
// held to (src/replication/apply.js).

const { formatEventId, parseEventId, vectorAdvance, opKey, seqAt } = require('./vector.js');
const { GLOBAL_SCOPE, isInScope } = require('./scope.js');
const { writerOf, traced, now } = require('./telemetry/writer.js');
const { scrubOp, proofOf } = require('./header.js');
const { fileOf, readFile, segmentOf, readSegment } = require('./files/journal.js');
const { randomText } = require('./random.js');

const DEFAULT_ROLL_AFTER = 64;
const DEFAULT_RETENTION_OPS = 10_000;

// SHA-256 as base64url (src/crypto/digest.js `hashOf`), as src/shape.js checks an op's `prev`.
const FINGERPRINT = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;

const DONE = Promise.resolve();

const ascending = (a, b) => a - b;
// How many tellings of refused ops the list of them has over twice the entries held, before it is cut to those.
const SPARE_TELLINGS = 64;
// The place in `sorted` of its first number past `value`.
const firstPast = (sorted, value) => {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (sorted[mid] <= value) low = mid + 1;
    else high = mid;
  }
  return low;
};

// The fingerprint an append is handed for its op at `i`: by index (`byIndex`), by op, or none.
const fpAt = (fps, byIndex, i, op) => {
  if (fps === null) return undefined;
  return byIndex ? fps[i] : fps.get(op);
};

// `vector` as it was before the entries from `from` on.
const takeBack = (vector, entries, from) => {
  for (let i = from; i < entries.length; i++) {
    const { op } = entries[i];
    const key = opKey(op);
    if (!(seqAt(vector, key) >= op.seq)) continue;
    if (op.seq === 1) delete vector[key];
    else vector[key] = op.seq - 1;
  }
};

const isAppliedHere = (entry, { version, ahead }) =>
  !entry.skipped || (entry.held !== undefined && (ahead !== 'hold' || entry.held <= version));

class OpLog {
  // The medium: the files engine's journals and segments (src/files/journal.js),
  // or a native engine's log store — every file name is its, the log knows seqs.
  #store;
  #entries = [];
  #next = 1;
  #latestTs = 0;
  #floor = 1;
  #epoch = null;
  #vector = {};
  // Stream → seq → fingerprint, of every op retained (and every op reserved);
  // stream → [seq, fingerprint] of the newest op ever held, compacted or not.
  #prints = new Map();
  #heads = new Map();
  // Stream → its retained entries in log order (`entries`, the live ones
  // from `head`): what a push picks the ops a peer lacks from — a binary
  // search per stream for the seq it holds — without walking the log.
  // Compaction drops a stream's first entries; a failed group never got here.
  #streams = new Map();
  #rollAfter;
  #retention;
  #log;
  #rollFailures = 0;
  #otel;
  // The newest stamp among the ops compaction dropped, or that this open
  // could not read: what a reader of the past checks before it trusts the
  // log to be whole from some point on (see `droppedTs`).
  #droppedTs = 0;
  // Whether the open lost entries it could not read (the store says), and
  // the groups whose write failed since this open: what `stats().log` says.
  #isLost = false;
  #appendFailures = 0;
  // Entries compaction keeps whatever the retention says (see `retain`),
  // and whatever a reader pinned for the time being (see `pin`).
  #keep = null;
  #pins = new Set();
  #torn = new Set();
  #writes = Promise.resolve();
  // The group of appends being gathered (its entries, with their seqs
  // reserved, and the promise its callers await) and whether a group is on
  // its way to disk: appends that come while one is written join the next,
  // which goes as one file once the first is down — group commit.
  #group = null;
  // The one on its way, from the moment it is taken until its entries are here.
  #writing = null;
  #isFlushing = false;
  // Open files whose records may not be written yet: first seq → { first,
  // last, left } with `left` the seqs not yet marked applied — kept in
  // first-seq order, so the oldest is the first value. Only under
  // `sealApplied`; a roll stops short of the oldest.
  // The open groups not applied whole, in seq order: a sorted array read
  // from `#pendingHead` (the groups before it are applied and dropped
  // lazily), so `applied` finds its groups by binary search — a Map walked
  // from its oldest group made marking a flush O(positions × groups).
  #pending = [];
  #pendingHead = 0;
  #sealApplied;
  // Record sid → the seqs of its entries: what a scrub rewrites, found
  // without a walk over everything retained.
  #bySid = new Map();
  // The entries applied here and undone since, a host having refused them (`withhold`), by seq: each as it was told of
  // last, `{ entry, seq, at }`, `at` which telling of this log's it was — what a feed that sent them before looks at.
  #undone = new Map();
  #undoings = 0;
  // The same in the order they were told of, and their seqs in order: a feed looks at what was told since it last did,
  // and at what it goes past, not at every one there is at every page — and keeps nothing of what it was told itself: a
  // number for each, in each of a hundred feeds, was 90 MB at 20 000.
  #tellings = [];
  #undoneSeqs = [];
  // The entries held for a newer schema version, by seq, in log order: few, and asked for by every page of a snapshot.
  #held = new Map();
  // Whether the log is past its retention for a pin's sake, and that was said.
  #isPinned = false;
  #onRoll = null;
  #onFail = null;
  #keepProofs = null;
  // Set by `readOnly()`: the medium refuses, close() writes nothing.
  #isFrozen = false;
  // Several writers (src/slot.js): the rest of a group's landing — `batchOf(entries)`, the records the group made —
  // rides with it into the medium as one transaction, and `landed(entries, answer)` lays what the medium answered.
  #land = null;

  constructor(basePath, options = {}) {
    this.#log = options.logger ?? null;
    // The medium: an engine's log store (src/engine.js `db.log` — the files
    // engine's journal, a native engine's rows). The log builds none itself.
    if (typeof options.store !== 'object' || options.store === null) {
      throw new ArgumentError('OpLog: store — the log store of an engine (src/engine.js)');
    }
    this.#store = options.store;
    this.#rollAfter = options.rollAfter ?? DEFAULT_ROLL_AFTER;
    // `'all'` keeps everything: the log of a node that must answer any version.
    const retention = options.retention === 'all' ? { ops: Infinity } : options.retention;
    this.#retention = { ops: DEFAULT_RETENTION_OPS, ...retention };
    this.#otel = writerOf(options.telemetry);
    // Handed the proofs of the streams a compaction drops the last op of (src/proofs.js), before it drops them.
    this.#keepProofs = typeof options.keepProofs === 'function' ? options.keepProofs : null;
    // The storage asks for `sealApplied`: a roll then seals only the batches
    // it has marked applied (see `applied`), so an op whose record write
    // failed stays in the open files, replayed at every reopen until it
    // lands. A log on its own seals everything, as before.
    this.#sealApplied = options.sealApplied === true;
    // Told after every seal — what the storage turns into its `log` event.
    this.#onRoll = typeof options.onRoll === 'function' ? options.onRoll : null;
    // Told the moment a group fails, with the first seq taken back — before
    // any ticket rejects — so the owner drops what it built on those seqs.
    this.#onFail = typeof options.onFail === 'function' ? options.onFail : null;
    this.#land = options.land ?? null;
    return this.#init();
  }

  async #init() {
    const loaded = await this.#store.load();
    const { index } = loaded;
    if (index) {
      this.#epoch = index.epoch;
      this.#floor = index.floor;
      this.#vector = index.vector;
      this.#takeHeads(index.heads);
      // Seeded from the index; what the files hold only moves it up.
      this.#latestTs = index.latestTs;
      this.#droppedTs = index.droppedTs;
    } else {
      // No (readable) index: a new incarnation. Existing segments are still
      // picked up below, but their ids belong to an epoch nobody can resume.
      this.#epoch = `${Date.now().toString(36)}${randomText(6)}`;
      // Without an index everything the medium holds is retained from its first entry.
      this.#floor = loaded.floor;
    }
    this.#isLost = loaded.lost;
    // The entries, sorted and unique (the store read them from segments and
    // open files alike): the vector, the clock, the index and the prints move
    // with each; the streams are made from the sorted entries, once.
    this.#take(loaded.entries);
    // An open group's seqs a segment does not hold yet wait for their records.
    if (this.#sealApplied) {
      for (let i = 0; i < loaded.groups.length; i++) this.#hold(loaded.groups[i].unsealed);
    }
    // A position handed out is never handed out again in its epoch: where the
    // newest file did not read, the counter the index kept is the floor of
    // the next — a peer that resumes from an id of this epoch gets no reused seq.
    if (index !== null && Number.isSafeInteger(index.next) && index.next > this.#next) this.#next = index.next;
    for (let i = 0; i < this.#entries.length; i++) this.#stream(this.#entries[i]);
    // Entries this open could not read, or an incarnation that starts above
    // seq 1 without an index to say what it dropped: as good as compacted,
    // up to the newest stamp known.
    if (this.#isLost || (!index && this.#floor > 1)) this.#droppedTs = Math.max(this.#droppedTs, this.#latestTs);
    if (!index) {
      // Every subscriber of this node will be told to bootstrap: worth a
      // line when there was a log here, a whisper for a brand-new one.
      const level = this.#entries.length > 0 ? 'warn' : 'debug';
      const reason = loaded.hasIndex ? 'unreadable index' : 'no index';
      this.#log?.[level]?.({ event: 'log.epoch.new', epoch: this.#epoch, reason, entries: this.#entries.length });
      await this.#writeIndex();
    }
    return this;
  }

  // The newest seq a segment holds, or below the floor when none does: what
  // a reopen replays from.
  get #sealedTo() {
    return this.#store.sealedTo ?? this.#floor - 1;
  }

  // The entries the store loaded — sorted, unique — taken in: the counter,
  // the vector, the clock, the index by sid and the fingerprints.
  #take(entries) {
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      this.#entries.push(entry);
      if (entry.seq >= this.#next) this.#next = entry.seq + 1;
      if (entry.op) {
        vectorAdvance(this.#vector, entry.op);
        this.#observe(entry.op);
        this.#indexEntry(entry);
        if (typeof entry.fp === 'string') this.#print(entry);
      }
    }
  }

  // An open file's seqs, waiting for their records.
  #hold(seqs) {
    if (seqs.length === 0) return;
    let first = Infinity;
    let last = -Infinity;
    for (const seq of seqs) {
      if (seq < first) first = seq;
      if (seq > last) last = seq;
    }
    this.#pending.push({ first, last, left: new Set(seqs) });
  }

  // An entry's fingerprint, by its stream and seq; the stream's head moves
  // to it when it is the newest.
  #print(entry) {
    const { op, fp } = entry;
    const key = opKey(op);
    let seqs = this.#prints.get(key);
    if (seqs === undefined) this.#prints.set(key, (seqs = new Map()));
    seqs.set(op.seq, fp);
    // The head moves in place: a group keeps a copy of what it was (`append`).
    const head = this.#heads.get(key);
    if (head === undefined) this.#heads.set(key, [op.seq, fp]);
    else if (head[0] <= op.seq) {
      head[0] = op.seq;
      head[1] = fp;
    }
  }

  #unprint(entry) {
    if (entry.fp === undefined || !entry.op) return;
    const key = opKey(entry.op);
    const seqs = this.#prints.get(key);
    if (seqs === undefined) return;
    seqs.delete(entry.op.seq);
    if (seqs.size === 0) this.#prints.delete(key);
  }

  // Heads as the index or a ALX_ERR_REWOUND proof hands them — `{ key: [seq, fp] }`
  // — own keys, a positive safe seq, a fingerprint's shape; newer than what
  // is held.
  #takeHeads(heads) {
    if (heads === null || typeof heads !== 'object' || Array.isArray(heads)) return;
    const keys = Object.keys(heads);
    for (let i = 0; i < keys.length; i++) {
      const head = heads[keys[i]];
      if (!Array.isArray(head) || !Number.isSafeInteger(head[0]) || head[0] < 1) continue;
      if (typeof head[1] !== 'string' || !FINGERPRINT.test(head[1])) continue;
      const held = this.#heads.get(keys[i]);
      if (held === undefined || held[0] < head[0]) this.#heads.set(keys[i], [head[0], head[1]]);
    }
  }

  #indexEntry(entry) {
    if (entry.held !== undefined) this.#held.set(entry.seq, entry);
    if (entry.undone !== undefined) this.#tell(entry);
    const sid = entry.op?.sid;
    if (typeof sid !== 'string') return;
    let seqs = this.#bySid.get(sid);
    if (!seqs) this.#bySid.set(sid, (seqs = new Set()));
    seqs.add(entry.seq);
  }

  #unindexEntry(entry) {
    this.#held.delete(entry.seq);
    this.#undone.delete(entry.seq);
    const sid = entry.op?.sid;
    if (typeof sid !== 'string') return;
    const seqs = this.#bySid.get(sid);
    if (!seqs) return;
    seqs.delete(entry.seq);
    if (seqs.size === 0) this.#bySid.delete(sid);
  }

  // An entry joins its stream: last, as seqs run up a stream in log order —
  // one that would not (a log fed by hand) goes where its seq sorts.
  #stream(entry) {
    const { op } = entry;
    if (!op) return;
    const key = opKey(op);
    let stream = this.#streams.get(key);
    if (stream === undefined) this.#streams.set(key, (stream = { entries: [], head: 0 }));
    const list = stream.entries;
    let at = list.length;
    while (at > stream.head && list[at - 1].op.seq > op.seq) at--;
    if (at === list.length) list.push(entry);
    else list.splice(at, 0, entry);
  }

  // An entry compaction dropped leaves its stream: its first, as a rule.
  #unstream(entry) {
    const { op } = entry;
    if (!op) return;
    const key = opKey(op);
    const stream = this.#streams.get(key);
    if (stream === undefined) return;
    if (stream.entries[stream.head] === entry) stream.head++;
    else {
      const at = stream.entries.indexOf(entry, stream.head);
      if (at !== -1) stream.entries.splice(at, 1);
    }
    if (stream.head === stream.entries.length) this.#streams.delete(key);
    else if (stream.head >= 64 && stream.head * 2 > stream.entries.length) {
      stream.entries = stream.entries.slice(stream.head);
      stream.head = 0;
    }
  }

  /**
   * Every stream the log retains an entry of, as `[key, entries, from]`:
   * its entries in log order from index `from` on — read, never changed.
   */
  *streams() {
    for (const pair of this.#streams) {
      const key = pair[0];
      const stream = pair[1];
      yield [key, stream.entries, stream.head];
    }
  }

  /** The retained entry of stream `key` at seq `seq` (its op's), or undefined — a binary search. */
  entryOf(key, seq) {
    const stream = this.#streams.get(key);
    if (stream === undefined) return undefined;
    const list = stream.entries;
    let low = stream.head;
    let high = list.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (list[mid].op.seq < seq) low = mid + 1;
      else high = mid;
    }
    return low < list.length && list[low].op.seq === seq ? list[low] : undefined;
  }

  // The entry with `seq`, or undefined.
  #entryAt(seq) {
    const entry = this.#entries[this.#lowerBound(seq)];
    return entry?.seq === seq ? entry : undefined;
  }

  get epoch() {
    return this.#epoch;
  }

  get floor() {
    return this.#floor;
  }

  /** How many ops the log keeps at least (`retention.ops`); Infinity when no count bounds it. */
  get retainedOps() {
    const { ops } = this.#retention;
    return typeof ops === 'number' && ops > 0 ? ops : Infinity;
  }

  /** Sealed segments on disk. */
  get segments() {
    return this.#store.segments.length;
  }

  get next() {
    return this.#next;
  }

  #observe(op) {
    if (typeof op.ts === 'number' && op.ts > this.#latestTs) this.#latestTs = op.ts;
  }

  /**
   * The newest `ts` this log has held since it was opened, over everything
   * still on disk at open time and everything appended since. A reopened
   * node seeds its clock from it, so its stamps never run backwards even
   * when the wall clock did — or when a peer's ran ahead.
   */
  get latestTs() {
    return this.#latestTs;
  }

  /** The highest per-origin seq this log has ever held — survives compaction. */
  get vector() {
    return { ...this.#vector };
  }

  /** One key of the vector, without copying it: what a local write mints its seq from. */
  seqOf(key) {
    return this.#vector[key] ?? 0;
  }

  /**
   * The fingerprint of the op at `seq` of the stream `key` (an `opKey`), as
   * this log holds it — retained, reserved, or the stream's head — or
   * undefined.
   */
  fingerprintOf(key, seq) {
    const fp = this.#prints.get(key)?.get(seq);
    if (fp !== undefined) return fp;
    const head = this.#heads.get(key);
    return head !== undefined && head[0] === seq ? head[1] : undefined;
  }

  /**
   * The proof (src/header.js `proofOf`) that the stream `key` went as far as `seq`: of its newest op this log retains that
   * is signed — one on its way to the disk may not be yet — or null where it retains none so far.
   */
  proofOf(key, seq) {
    const stream = this.#streams.get(key);
    if (stream === undefined) return null;
    const { entries, head } = stream;
    for (let i = entries.length - 1; i >= head && entries[i].op.seq >= seq; i--) {
      const proof = proofOf(entries[i].op);
      if (proof !== null) return proof;
    }
    return null;
  }

  /** `[seq, fingerprint]` of the newest op of the stream `key` this log held, or undefined. */
  headOf(key) {
    const head = this.#heads.get(key);
    return head === undefined ? undefined : [head[0], head[1]];
  }

  /**
   * Heads of streams whose ops this log does not hold — this node's own, taken
   * back from a host on its proof (ALX_ERR_REWOUND) — `{ key: [seq, fingerprint] }`;
   * persisted with the next index. A head older than the one held is left.
   */
  adoptHeads(heads) {
    this.#takeHeads(heads);
  }

  get length() {
    return this.#entries.length;
  }

  /**
   * The batches within `from..to` are reflected in the records. With
   * `sealApplied` a roll seals nothing from the oldest batch not yet applied
   * onwards, so the tail a reopen replays always holds every batch whose
   * records may not have been written: the one a crash interrupted (which
   * used to be sealed by the roll its own append triggered, before its
   * records existed) and one whose record write failed while later writes
   * went through.
   */
  applied(from, to = from) {
    if (!Number.isInteger(from) || !Number.isInteger(to)) return;
    const pending = this.#pending;
    // The first group that may hold `from`: its last seq at or past it.
    let low = this.#pendingHead;
    let high = pending.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (pending[mid].last < from) low = mid + 1;
      else high = mid;
    }
    for (let i = low; i < pending.length; i++) {
      const group = pending[i];
      if (group.first > to) break;
      if (group.left.size === 0) continue;
      const end = Math.min(to, group.last);
      for (let seq = Math.max(from, group.first); seq <= end; seq++) group.left.delete(seq);
    }
    // Applied whole at the front: dropped; the array compacted now and then.
    let head = this.#pendingHead;
    while (head < pending.length && pending[head].left.size === 0) head++;
    if (head === pending.length) {
      this.#pending = [];
      this.#pendingHead = 0;
    } else if (head > 1024 && head * 2 > pending.length) {
      this.#pending = pending.slice(head);
      this.#pendingHead = 0;
    } else this.#pendingHead = head;
  }

  // The first seq of the oldest open file not applied whole, or Infinity.
  get #unappliedFrom() {
    const pending = this.#pending;
    for (let i = this.#pendingHead; i < pending.length; i++) {
      if (pending[i].left.size > 0) return pending[i].first;
    }
    return Infinity;
  }

  /** The id of the newest entry; resuming from it replays nothing. */
  get lastEventId() {
    return formatEventId(this.#epoch, this.#next - 1);
  }

  /**
   * The id of the newest entry up to which every entry is reflected in the records (`applied`): what the catalog is
   * saved as of, so a record held, or in the deferred window, is read again at the next open rather than taken from a
   * row the catalog saved before it landed. `lastEventId` without `sealApplied`.
   */
  get appliedEventId() {
    return formatEventId(this.#epoch, this.#appliedTo);
  }

  // Before the oldest batch not applied whole, and before the groups still on their way to the medium: their seqs are
  // taken already.
  get #appliedTo() {
    const reserved = (this.#writing ?? this.#group)?.from ?? this.#next;
    return Math.min(this.#unappliedFrom, reserved) - 1;
  }

  /**
   * Where whoever read the records goes on from, `{ eventId, vector }`: `appliedEventId`, and the vector as of there.
   * `lastEventId` and `vector` run ahead of the records — a seq is taken before its record is there — and a bootstrap
   * that took them was never given that record: not on its pages, and before the position it went on from. Taken before
   * the first record is read, never waited for: a medium that does not answer holds no reader up.
   */
  landed() {
    const to = this.#appliedTo;
    const vector = { ...this.#vector };
    takeBack(vector, this.#entries, this.#lowerBound(to + 1));
    if (this.#writing !== null) takeBack(vector, this.#writing.entries, 0);
    if (this.#group !== null) takeBack(vector, this.#group.entries, 0);
    return { eventId: formatEventId(this.#epoch, to), vector };
  }

  formatId(seq) {
    return formatEventId(this.#epoch, seq);
  }

  // Appends run one at a time: two batches must not race for the same seqs.
  #serialize(task) {
    const run = this.#writes.then(task, task);
    this.#writes = run.catch(() => {});
    return run;
  }

  /**
   * Appends a batch: the seqs are reserved at once — the vector moves, so
   * the next op of a stream is numbered after this one before it is on
   * disk — and the returned promise (a ticket: `ticket.entries` holds the
   * entries with their seqs from the start) resolves once the batch is on
   * disk, with the entries. Appends that come while a group is being
   * written join the next group, written as one file when the first is
   * down — a group commit — and are published (read, served, counted) in
   * seq order, each group as its file lands. A write that fails rejects
   * every ticket of its group and of the group gathered behind it, takes
   * their seqs back and leaves nothing published: the next append gets the
   * first of them again. Rolls the open files into a segment when enough
   * have accumulated. Ops in `skipped` were accepted but not applied here
   * (a beforeApply hook said no, the record failed its schema, or the op is
   * from a newer schema version — then `held` maps it to that version):
   * they are logged and served like any other, and flagged so a reopen's
   * replay of the tail leaves them alone too; a held one is applied once
   * this node runs its version.
   */
  append(ops, options) {
    const { entries, done } = this.enqueue(ops, options);
    const ticket = done.then(() => entries);
    ticket.entries = entries;
    return ticket;
  }

  /**
   * What `append` does, for the storage's write paths: `{ entries, done }` —
   * the entries, their seqs reserved, and `done`, the group's promise,
   * settled once the group is on disk (or failed) and shared by every append
   * in it, so an append makes no promise of its own. `onDurable` runs once
   * the group is durable, before `done` settles, in append order.
   */
  enqueue(ops, options = {}) {
    const skipped = options.skipped ?? null;
    const held = options.held ?? null;
    const undone = options.undone ?? null;
    const ready = options.ready ?? null;
    const fps = options.fps ?? null;
    const headers = options.headers ?? null;
    const scrubbed = options.scrubbed ?? null;
    const onDurable = options.onDurable ?? null;
    const entries = [];
    if (ops.length === 0) return { entries, done: DONE };
    const group = (this.#group ??= this.#newGroup());
    // The fingerprints by op: an array beside `ops` (what `link` hands back),
    // or a map (a peer's page, of which some ops are taken).
    const isByIndex = Array.isArray(fps);
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      const seq = this.#next++;
      const entry = { seq, op };
      if (skipped?.has(op)) entry.skipped = true;
      // Logged as a scrub leaves it (the caller took the payload): no rewrite to come.
      if (scrubbed?.has(op)) entry.scrubbed = true;
      if (held?.has(op)) entry.held = held.get(op);
      // Refused as it came: why, and whose push it was.
      if (undone?.has(op)) entry.undone = [seq, ...undone.get(op)];
      const fp = fpAt(fps, isByIndex, i, op);
      entries.push(entry);
      group.entries.push(entry);
      // The header texts a writer made (`link`): the group's line takes them as they are.
      if (headers !== null) {
        if (group.headers === null) {
          group.headers = [];
          for (let k = 0; k < group.entries.length - 1; k++) group.headers.push(undefined);
        }
        group.headers.push(headers[i]);
      } else if (group.headers !== null) group.headers.push(undefined);
      const stream = opKey(op);
      if (!group.undo.has(stream)) {
        group.undo.set(stream, Object.hasOwn(this.#vector, stream) ? this.#vector[stream] : undefined);
      }
      vectorAdvance(this.#vector, op);
      if (fp !== undefined) {
        entry.fp = fp;
        // The stream's head before the group, once: what a failure puts back.
        const key = opKey(op);
        if (!group.heads.has(key)) {
          const head = this.#heads.get(key);
          group.heads.set(key, head === undefined ? undefined : [head[0], head[1]]);
        }
        this.#print(entry);
      }
      this.#observe(op);
    }
    // What the ops still wait for before they can be written (a signature
    // being made): the group's file waits for it. A signature that fails
    // while the group before is being written is not unhandled meanwhile:
    // the group's write awaits it, and fails with it.
    if (ready !== null) {
      ready.catch(() => {});
      group.ready.push(ready);
    }
    // What runs once the group is durable, before its callers hear it: in
    // append order, the roll the group triggered done.
    if (onDurable !== null) (group.durable ??= []).push(onDurable);
    this.#schedule();
    return { entries, done: group.promise };
  }

  /**
   * The op the gathering group ends with — a group not on its way to the
   * disk yet, whose ops may still change: what a write made at once may
   * extend (src/commit.js, a plugin's `coalesce`) — or null when nothing
   * gathers or the last entry is flagged. An op is never changed once its
   * group has started writing.
   */
  lastGathered() {
    const group = this.#group;
    if (group === null) return null;
    const last = group.entries[group.entries.length - 1];
    if (last === undefined || last.skipped || last.scrubbed || last.held !== undefined) return null;
    return last.op;
  }

  // A group to gather appends into: what the vector and the counter were
  // before it, and the heads of the streams it touches, for a write that
  // fails.
  #newGroup() {
    const group = {
      entries: [],
      ready: [],
      from: this.#next,
      // What a failure puts back, key by key: the seq each stream the group
      // moved held before it (undefined: none). The whole vector was copied
      // for every group — thousands of streams on a hub, for each append.
      undo: new Map(),
      heads: new Map(),
      // Beside `entries`, where an append handed its header texts in; null where none did.
      headers: null,
      durable: null,
      resolve: null,
      reject: null,
    };
    const settled = Promise.withResolvers();
    group.promise = settled.promise;
    group.resolve = settled.resolve;
    group.reject = settled.reject;
    // A rejection nobody awaits yet is not unhandled: every ticket chains on it.
    group.promise.catch(() => {});
    return group;
  }

  // The groups go one after another, through the same lane as a scrub or a
  // roll, until none is left to write.
  #schedule() {
    if (this.#isFlushing) return;
    this.#isFlushing = true;
    const drain = async () => {
      try {
        while (this.#group !== null) await this.#flushGroup();
      } finally {
        this.#isFlushing = false;
      }
    };
    // `#flushGroup` settles every group it takes; what could still throw
    // here is a bug, said out loud rather than lost.
    this.#serialize(drain).catch((error) => this.#log?.error?.({ event: 'log.flush.failed', err: error }));
  }

  async #flushGroup() {
    const group = this.#group;
    this.#group = null;
    this.#writing = group;
    const { entries } = group;
    const first = entries[0].seq;
    const last = entries[entries.length - 1].seq;
    const startedMs = this.#otel.enabled ? now() : 0;
    // What the ops still wait for before they can be written (a signature being made).
    if (group.ready.length > 0) {
      try {
        await Promise.all(group.ready);
      } catch (error) {
        return void this.#fail(group, error);
      }
    }
    // The medium writes the group — a journal line, a file of its own, rows —
    // and tells `#fail` at once when it cannot: its seqs go to the next group,
    // and what the failed write left behind never comes back at a reopen.
    const options = {
      first,
      last,
      sealedTo: this.#sealedTo,
      onFail: (error) => this.#fail(group, error),
      entriesBetween: (from, to) => this.#between(from, to),
    };
    // The rest of the landing, with several writers: the group and the records it made are one transaction, which
    // fails whole where another instance moved a record first (ALX_ERR_WRITE_CONFLICT) — a group that failed.
    if (this.#land !== null) {
      try {
        options.with = await this.#land.batchOf(entries);
      } catch (error) {
        return void this.#fail(group, error);
      }
    }
    const landed = await this.#store.append(entries, group.headers, options);
    if (!landed) return;
    // The group is on disk: from here on its callers are answered whatever
    // happens — a throw past this point would leave them, and every write
    // landing behind them in log order, waiting for good.
    try {
      if (startedMs) this.#otel.recordAppend(now() - startedMs, entries.length);
      const seqs = this.#sealApplied ? [] : null;
      for (const entry of entries) {
        this.#entries.push(entry);
        this.#indexEntry(entry);
        this.#stream(entry);
        if (seqs !== null) seqs.push(entry.seq);
      }
      if (seqs !== null) this.#hold(seqs);
      this.#writing = null;
      // The records the group carried, laid once the medium has both — before a roll, which seals what is applied.
      if (this.#land !== null) await this.#land.landed(entries, landed);
      // A roll is what makes one append slow every `rollAfter` groups: its
      // callers wait for it, as they did before groups. A roll that fails
      // (the disk full as a segment is written) seals nothing: the groups
      // stay open, durable, and the next append rolls again.
      if (this.#store.open >= this.#rollAfter) {
        try {
          await this.#roll();
        } catch (error) {
          this.#rollFailures++;
          this.#log?.error?.({ event: 'log.roll.failed', err: error, open: this.#store.open });
        }
      }
    } catch (error) {
      this.#log?.error?.({ event: 'internal.error', name: 'log', err: error });
    }
    // A callback that throws is a bug of its caller's: said, and the rest run.
    if (group.durable !== null) {
      for (let i = 0; i < group.durable.length; i++) {
        try {
          group.durable[i]();
        } catch (error) {
          this.#log?.error?.({ event: 'internal.error', name: 'log', err: error });
        }
      }
    }
    group.resolve();
  }

  // A group that did not reach the disk, and the one gathered behind it
  // (its seqs follow): their callers told, the counter, the vector and the
  // heads put back to before the first of them, so the seqs are handed out
  // again and the next op of a stream chains to what is durable.
  #fail(group, error) {
    // Several writers: another instance moved a record the group's landing was based on — no failure of the medium,
    // the write is made again (src/commit.js); said at debug, never counted.
    if (error?.code === 'ALX_ERR_WRITE_CONFLICT') {
      this.#log?.debug?.({
        event: 'log.append.conflict',
        from: group.from,
        ops: group.entries.length,
        sids: error.sids,
      });
    } else {
      this.#appendFailures++;
      this.#otel.recordAppendFailure();
      this.#log?.error?.({ event: 'log.append.failed', from: group.from, ops: group.entries.length, err: error });
    }
    const later = this.#group;
    this.#group = null;
    this.#writing = null;
    this.#next = group.from;
    // The later group first: the seqs and heads before the first are the ones kept.
    for (const failed of later === null ? [group] : [later, group]) {
      for (const pair of failed.undo) {
        const stream = pair[0];
        const seq = pair[1];
        if (seq === undefined) delete this.#vector[stream];
        else this.#vector[stream] = seq;
      }
      for (const entry of failed.entries) this.#unprint(entry);
      for (const pair of failed.heads) {
        const key = pair[0];
        const head = pair[1];
        if (head === undefined) this.#heads.delete(key);
        else this.#heads.set(key, head);
      }
    }
    // A medium that is full is said as such: the writer hears ALX_ERR_QUOTA, with the platform's error as the cause.
    const reported = isQuotaError(error)
      ? new SyncomError('The medium is full: nothing more can be appended', { code: 'ALX_ERR_QUOTA', cause: error })
      : error;
    if (this.#onFail !== null) {
      try {
        this.#onFail(reported, group.from);
      } catch (thrown) {
        this.#log?.warn?.({ event: 'listener.error', name: 'log', err: thrown });
      }
    }
    group.reject(reported);
    if (later !== null) later.reject(reported);
  }

  // Sealing: write the segment, then the index, then remove the open files.
  // Any crash in between leaves duplicates, which the journal's `adopt` tolerates. Under
  // `sealApplied` only the batches marked applied go; a batch is applied
  // whole, so the cut never falls inside an open file.
  async #roll() {
    if (this.#store.open === 0) return;
    const sealedFrom = this.#sealedTo + 1;
    const limit = this.#sealApplied ? this.#unappliedFrom - 1 : Infinity;
    if (limit < sealedFrom) return;
    const entries = this.#entries.slice(this.#lowerBound(sealedFrom), this.#lowerBound(limit + 1));
    if (entries.length === 0) return;
    const otel = this.#otel;
    if (!otel.enabled) return void (await this.#seal(entries));
    // Spanned on its own: a roll is why one append (and so one commit) is
    // slow every `rollAfter` writes, which a duration histogram alone hides.
    const after = ({ dropped }) => ({
      'syncom.log.sealed': entries.length,
      'syncom.log.dropped': dropped,
      'syncom.log.floor': this.#floor,
    });
    const { dropped } = await traced(otel, 'syncom.log.roll', {}, () => this.#seal(entries), after);
    otel.recordLogRoll(entries.length, dropped);
  }

  async #seal(entries) {
    const from = entries[0].seq;
    const to = entries[entries.length - 1].seq;
    await this.#store.seal(entries, from, to);
    // The index changes at a roll only where compaction dropped something:
    // the vector, the heads and the newest stamp a reopen reads from the
    // files, the segment among them.
    const dropped = await this.#compact();
    if (dropped > 0) await this.#writeIndex();
    // The open files whose groups the segment holds go: a group is applied
    // whole, so the cut never falls inside one.
    await this.#store.sealed(to);
    if (this.#onRoll !== null) {
      try {
        this.#onRoll({ sealed: entries.length, dropped, floor: this.#floor, segments: this.#store.segments.length });
      } catch (error) {
        this.#log?.warn?.({ event: 'listener.error', name: 'log', err: error });
      }
    }
    return { dropped };
  }

  // The retained entries with seqs in [from, to], a copy.
  #between(from, to) {
    return this.#entries.slice(this.#lowerBound(from), this.#lowerBound(to + 1));
  }

  // Drops whole sealed segments from the front while the log exceeds its
  // retention; the floor moves up and `vector` keeps what was dropped.
  // Returns how many segments went.
  async #compact() {
    const { ops, days } = this.#retention;
    const cutoff = days ? Date.now() - days * 86_400_000 : null;
    let dropped = 0;
    // The store's list, read again after every drop: a proxy's is a copy, replaced by each answer.
    for (;;) {
      const segments = this.#store.segments;
      if (segments.length <= 1) break;
      const oldest = segments[0];
      const overOps = ops ? this.#entries.length - oldest.count >= ops : false;
      const lastTs = this.#entryAt(oldest.to)?.op?.ts ?? Infinity;
      const isOverAge = cutoff !== null && lastTs < cutoff;
      const tooMany = ops ? this.#entries.length > ops : false;
      if (!(tooMany && overOps) && !isOverAge) break;
      const keeper = this.#keeperOf(oldest.to);
      if (keeper === 'pin') this.#sayPinned();
      if (keeper !== null) break;
      this.#isPinned = false;
      // Written first: a drop that fails after it leaves proofs of what the log holds still, no harm.
      if (this.#keepProofs !== null) await this.#keepProofs(this.#lastProofs(oldest.to));
      for (const entry of this.#entries) {
        if (entry.seq > oldest.to) break;
        if (typeof entry.op?.ts === 'number' && entry.op.ts > this.#droppedTs) this.#droppedTs = entry.op.ts;
        this.#unindexEntry(entry);
        this.#unprint(entry);
        this.#unstream(entry);
      }
      this.#entries = this.#entries.slice(this.#lowerBound(oldest.to + 1));
      this.#floor = oldest.to + 1;
      await this.#store.drop(oldest);
      dropped++;
    }
    return dropped;
  }

  // The proofs of the streams whose last op is among the entries up to `to`, by stream: what their drop takes away.
  #lastProofs(to) {
    const proofs = new Map();
    for (const pair of this.#streams) {
      const { entries } = pair[1];
      const last = entries[entries.length - 1];
      if (last.seq > to) continue;
      const proof = proofOf(last.op);
      if (proof !== null) proofs.set(pair[0], proof);
    }
    return proofs;
  }

  // What an entry up to `to` must stay for, and with it the segment that holds it: a peer that has not got it yet
  // (`'retain'`), a pin (`'pin'`), or nothing (null).
  #keeperOf(to) {
    if (this.#keep === null && this.#pins.size === 0) return null;
    for (const entry of this.#entries) {
      if (entry.seq > to) return null;
      if (this.#keep !== null && this.#keep(entry)) return 'retain';
      for (const pin of this.#pins) {
        if (pin(entry)) return 'pin';
      }
    }
    return null;
  }

  // A log kept by a pin to twice what it is to retain, said once while it lasts: what is held for a newer schema version
  // holds everything behind it, and nothing else would say why the log grows. A reader of the past is done by then.
  #sayPinned() {
    const { ops } = this.#retention;
    if (this.#isPinned || !ops || this.#entries.length <= ops * 2) return;
    this.#isPinned = true;
    this.#log?.warn?.({ event: 'log.pinned', length: this.#entries.length, retention: ops, floor: this.#floor });
  }

  /**
   * Like `retain`, for a reader: entries `keep(entry)` answers true for stay,
   * with their segment and everything after it, until the returned function
   * is called. Pins add up — one per reader of the past — and leave `retain`
   * to the sync manager.
   */
  pin(keep) {
    if (typeof keep !== 'function') throw new ArgumentError('pin(keep): keep must be a function');
    this.#pins.add(keep);
    return () => void this.#pins.delete(keep);
  }

  /** How many readers hold segments past retention (`pin`). */
  get pins() {
    return this.#pins.size;
  }

  /**
   * Entries compaction must not drop, whatever the retention: `keep(entry)`
   * answers true for one that must stay, and the segment holding it stays
   * with everything after it. The sync manager of a node that dials keeps
   * its own ops until every node it syncs with has them. `null` clears it.
   */
  retain(keep) {
    if (keep !== null && typeof keep !== 'function') {
      throw new ArgumentError('retain(keep): keep must be a function or null');
    }
    this.#keep = keep;
  }

  async #writeIndex() {
    const index = {
      epoch: this.#epoch,
      floor: this.#floor,
      next: this.#next,
      vector: this.#vector,
      heads: Object.fromEntries(this.#heads),
      latestTs: this.#latestTs,
      droppedTs: this.#droppedTs,
    };
    await this.#store.saveIndex(index);
  }

  /** The entries held for a newer schema version, oldest first. */
  held() {
    return [...this.#held.values()];
  }

  /**
   * The newest `ts` among the ops this log no longer holds — compacted away,
   * or in a segment an open could not read — persisted with the index. Zero
   * while nothing was ever dropped: every op this node applied is still here,
   * and a fold of the retained entries is the whole past. Above zero, the
   * past of a record is whole only from an op stamped after it that resets
   * the record (a `write`, a `delete`, a `purge`) — everything dropped was
   * stamped at or below it, and a reset discards what is below it anyway.
   */
  get droppedTs() {
    return this.#droppedTs;
  }

  /** Files whose checksum did not match at this open — a segment lost or an open file dropped for it. */
  get corrupt() {
    return this.#store.corrupt;
  }

  /** Rolls that failed since the open (`log.roll.failed`): the groups they would have sealed stay open and durable. */
  get rollFailures() {
    return this.#rollFailures;
  }

  /**
   * What the open groups are — `{ journaled, open, unapplied, torn, lost,
   * appendFailures }`: whether the backend appends (a journal) or each
   * group is a file, the groups not sealed yet, those not yet applied to
   * the records (a reopen replays them), the journal lines an open left out
   * as torn, whether an open lost entries it could not read, and the groups
   * whose write failed since this open.
   */
  get health() {
    let unapplied = 0;
    for (let i = this.#pendingHead; i < this.#pending.length; i++) {
      if (this.#pending[i].left.size > 0) unapplied++;
    }
    const { journaled, open, torn, lost } = this.#store.health;
    return { journaled, open, unapplied, torn, lost, appendFailures: this.#appendFailures };
  }

  /** Every record sid the retained entries name, unsorted. */
  sids() {
    return [...this.#bySid.keys()];
  }

  /**
   * Adopts a peer's vector after a snapshot of its state was joined: every op
   * up to it is reflected in what was merged, so it need not be offered again.
   * Persisted with the index, like the rest of the vector.
   */
  advance(vector) {
    return this.#serialize(async () => {
      let hasMoved = false;
      const keys = Object.keys(vector);
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        const seq = vector[key];
        if (Number.isSafeInteger(seq) && (this.#vector[key] ?? 0) < seq) {
          this.#vector[key] = seq;
          hasMoved = true;
        }
      }
      if (hasMoved) await this.#writeIndex();
    });
  }

  /** Forces a roll + compaction now; otherwise they happen every rollAfter appends. */
  flush() {
    return this.#serialize(() => this.#roll());
  }

  /**
   * Strips the payload of every entry of `sid` — `data`, `meta`, `key`,
   * `value`, and the `nonce` that salted their digest — in memory and in
   * the files that hold them, flagging each `scrubbed`; the op keeps its
   * position, origin, seq and stamp, its signature and digest, so the
   * vector and a resuming peer are unaffected (a scrubbed `write` applies
   * as a no-op, and its header still verifies). Returns how many entries. A file is rewritten in place: a
   * crash in the middle tears it — a torn segment is skipped at the next
   * open (what it held is gone from `since`, and a peer resuming through it
   * bootstraps), a torn open file is dropped — the price of forgetting over
   * a backend with no rename. Takes one sid or an array of them: a file
   * holding entries of several is rewritten once.
   */
  scrub(sids, { skip = false } = {}) {
    const list = typeof sids === 'string' ? [sids] : sids;
    return this.#serialize(() => {
      const otel = this.#otel;
      if (!otel.enabled) return this.#scrub(list, skip);
      return traced(
        otel,
        'syncom.log.scrub',
        {},
        () => this.#scrub(list, skip),
        (fresh) => ({ 'syncom.log.scrubbed': fresh }),
      );
    });
  }

  /**
   * The ops of `sid` that `named` has (`<stream>:<seq>` → why a host refused it) taken back: withheld as that host left
   * them — the header alone, applied nowhere — and skipped here, by every replay, fold and feed of this log from now on.
   * Each entry says so for as long as it is held, with the position the log had then (`undone`: `[at, reason]`, another
   * one where it is said again): who reads this log is told (`undone()`), once `tellUndone(sid, named)` says the record
   * is made again — who had the op, and who had its header alone, since a record handed over may have held it.
   */
  withhold(sid, named) {
    return this.#serialize(() => this.#scrub([sid], true, named));
  }

  tellUndone(sid, named) {
    const entries = this.entriesOf(sid);
    for (let i = 0; i < entries.length; i++) {
      const { op, undone } = entries[i];
      if (undone !== undefined && named.has(`${opKey(op)}:${op.seq}`)) this.#tell(entries[i]);
    }
  }

  // An entry undone, told of from here on. What the log let go of stays in the two lists until they are twice as long as
  // what it holds.
  #tell(entry) {
    const { seq } = entry;
    if (!this.#undone.has(seq)) {
      const seqs = this.#undoneSeqs;
      const at = seqs.length === 0 || seqs.at(-1) < seq ? seqs.length : firstPast(seqs, seq - 1);
      if (seqs[at] !== seq) seqs.splice(at, 0, seq);
    }
    const telling = { entry, seq, at: ++this.#undoings };
    this.#undone.set(seq, telling);
    this.#tellings.push(telling);
    if (this.#tellings.length > 2 * this.#undone.size + SPARE_TELLINGS) this.#dropTellings();
  }

  #dropTellings() {
    const tellings = [...this.#undone.values()];
    tellings.sort((a, b) => a.at - b.at);
    this.#tellings = tellings;
    const seqs = [...this.#undone.keys()];
    seqs.sort(ascending);
    this.#undoneSeqs = seqs;
  }

  /** How many undoings were told of since the open: another number, and `undone()` may say something new. */
  get undoings() {
    return this.#undoings;
  }

  /**
   * What the feed of `node` is to tell of refused ops as it goes past `sent`: the entries up to there undone here once the
   * log was at `heed.from`, where the feed was resumed, or past it, and those `node` pushed here and was refused — of
   * them what was told of since its last look (`heed.undoings`, -1 for none) and what it goes past since (`heed.sent`).
   */
  undone(heed, sent, node) {
    const from = parseEventId(heed.from)?.seq ?? 0;
    const to = parseEventId(sent)?.seq ?? 0;
    const entries = [];
    const look = ({ entry }) => {
      const by = entry.undone[2];
      const isDue = entry.undone[0] >= from && entry.seq <= to;
      if (isDue && (by === undefined || by === node)) entries.push(entry);
    };
    const past = parseEventId(heed.sent)?.seq ?? 0;
    const seqs = this.#undoneSeqs;
    for (let i = firstPast(seqs, past); i < seqs.length && seqs[i] <= to; i++) {
      const telling = this.#undone.get(seqs[i]);
      if (telling !== undefined) look(telling);
    }
    const tellings = this.#tellings;
    for (let i = tellings.length - 1; i >= 0 && tellings[i].at > heed.undoings; i--) {
      // What the feed went past just now was looked at above; of one told of twice, the last.
      const telling = tellings[i];
      if (telling.seq <= past && this.#undone.get(telling.seq) === telling) look(telling);
    }
    return entries;
  }

  // `skip`: the entries are flagged `skipped` too — never applied here again, by a replay or a fold
  // (`forget(sid)`: the record is gone from this node, its ops stay in the stream as headers).
  async #scrub(sids, skip = false, named = null) {
    // Every entry of each sid (from the index, not a walk), for the files to
    // rewrite; the ones still holding a payload, for the count. A rewrite
    // that failed last time left the files behind memory: the sid stays
    // marked torn, and the next scrub rewrites them whether or not
    // anything is fresh.
    // The files to rewrite are the ones holding what this scrub takes —
    // every file of a sid only after a rewrite that failed: a file whose
    // entries of the sid were scrubbed before is as it should be, and a peer
    // that sends op after op for a purged sid must not cost a rewrite of
    // every segment that ever held it.
    const taken = [];
    let fresh = 0;
    for (let k = 0; k < sids.length; k++) {
      const sid = sids[k];
      const seqs = this.#bySid.get(sid);
      if (seqs === undefined) continue;
      const isTorn = this.#torn.has(sid);
      for (const seq of seqs) {
        const entry = this.#entryAt(seq);
        if (!entry || (named !== null && !named.has(`${opKey(entry.op)}:${entry.op.seq}`))) continue;
        const isSkipping = skip && entry.skipped !== true;
        if (isSkipping) entry.skipped = true;
        if (named !== null) entry.undone = [this.#next - 1, named.get(`${opKey(entry.op)}:${entry.op.seq}`)];
        if (!entry.scrubbed) {
          scrubOp(entry.op);
          entry.scrubbed = true;
          fresh++;
          taken.push(seq);
        } else if (isTorn || isSkipping || named !== null) taken.push(seq);
        if (named !== null) entry.op.withheld = true;
      }
    }
    if (taken.length === 0) return 0;
    for (let k = 0; k < sids.length; k++) this.#torn.add(sids[k]);
    // The lane is this scrub's: no append or roll changes `seqs` meanwhile.
    // The medium writes the files (or rows) holding what was taken again, as
    // the entries are now, each once; a copy kept as evidence that names one
    // of the sids goes whole.
    taken.sort(ascending);
    await this.#store.scrub(taken, {
      sid: sids.length === 1 ? sids[0] : null,
      sids: sids.slice(),
      sealedTo: this.#sealedTo,
      entriesBetween: (from, to) => this.#between(from, to),
    });
    for (let k = 0; k < sids.length; k++) this.#torn.delete(sids[k]);
    return fresh;
  }

  /**
   * Everything after `eventId`, oldest first, or `null` when the caller
   * cannot be resumed: an id from another epoch, or one that fell below the
   * floor. No id at all resumes from the very beginning — possible only while
   * nothing has been compacted away.
   */
  /**
   * The entries after `eventId` — `{ entries, last }`: the entries in
   * `scopes` (all of them, or the first `limit`), and `last`, the seq of the
   * last entry EXAMINED, in scope or not — where a reader's cursor may move
   * to, so that an entry of another scope is looked at once rather than on
   * every read; `null` when nothing was examined. A real entry's position,
   * unlike `lastEventId`, which runs ahead of the entries while an append is
   * in flight. The whole answer is `null` when the position cannot be
   * resumed: another epoch, or compacted past.
   */
  read(eventId, { scopes = null, limit = Infinity } = {}) {
    let after = 0;
    if (eventId === undefined || eventId === null) {
      if (this.#floor > 1) return null;
    } else {
      const parsed = parseEventId(eventId);
      if (!parsed || parsed.epoch !== this.#epoch) return null;
      if (parsed.seq < this.#floor - 1) return null;
      after = parsed.seq;
    }
    const entries = [];
    let last = null;
    let index = this.#lowerBound(after + 1);
    for (; index < this.#entries.length && entries.length < limit; index++) {
      const entry = this.#entries[index];
      last = entry.seq;
      // An op without a scope (or scoped '*') is global and reaches every
      // subscriber; a scoped one only those who asked for that scope.
      if (!isInScope(entry.op.scope ?? GLOBAL_SCOPE, scopes)) continue;
      entries.push(entry);
    }
    return { entries, last };
  }

  /** The entries after `eventId` in `scopes` (see `read`), or null when the position cannot be resumed. */
  since(eventId, options) {
    return this.read(eventId, options)?.entries ?? null;
  }

  /** Every retained entry, oldest first, without a copy — for a selection over the whole log (src/replication/outbound.js). */
  *scan() {
    yield* this.#entries;
  }

  /** Every retained entry of the record `sid`, oldest first — what `repair()` rebuilds from. */
  entriesOf(sid) {
    const seqs = this.#bySid.get(sid);
    if (!seqs) return [];
    const entries = [];
    const sorted = [...seqs];
    sorted.sort(ascending);
    for (let i = 0; i < sorted.length; i++) {
      const entry = this.#entryAt(sorted[i]);
      if (entry !== undefined) entries.push(entry);
    }
    return entries;
  }

  // Index of the first entry whose seq >= target (entries are sorted).
  #lowerBound(target) {
    let low = 0;
    let high = this.#entries.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (this.#entries[mid].seq < target) low = mid + 1;
      else high = mid;
    }
    return low;
  }

  /** The unsealed tail — what a reopen replays onto the records. */
  tail() {
    return this.#entries.slice(this.#lowerBound(this.#sealedTo + 1));
  }

  /**
   * From here on the log writes nothing: `store` — a medium that refuses, a
   * follower's — takes the medium's place, so a group fails through it and a
   * seal, a drop, the index and a scrub are nothing, and `close()` seals and
   * indexes nothing. What a writer whose lease was lost does.
   */
  readOnly(store) {
    this.#store = store;
    this.#isFrozen = true;
  }

  /** Seals what can be sealed and writes the index: a reopen after a clean close replays nothing it need not. */
  close() {
    return this.#serialize(async () => {
      if (this.#isFrozen) return;
      await this.#roll();
      await this.#writeIndex();
    });
  }
}

// Whether this node applied a log entry: not skipped, or held for a newer schema version and landed since —
// this node runs that version now, or holds nothing any more (`ahead` `'apply'`). `node` is `{ version, ahead }`,
// what it runs. What a replay, a repair and a version of the past read the log by.
module.exports = {
  OpLog,
  isAppliedHere,
  // A log file's text, written and read, and a segment's (src/files/journal.js): for the tests that alter one.
  fileOf,
  readFile,
  segmentOf,
  readSegment,
};
