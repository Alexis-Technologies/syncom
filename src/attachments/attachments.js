'use strict';

// Attachments (@alexify/syncom/attachments): bytes beside a record — a file,
// an image — kept in the engine's `blobs` store under their SHA-256 and named
// on the record as a register `_attachments/<name>` = `{ digest, type,
// length, encoding? }`, which replicates like any field. The bytes do not: a
// node that holds the name but not the bytes asks the peers it dials
// (`syncom/blob`, through the sync plugin), checks the digest and keeps
// them; none has them, `ALX_ERR_BLOB_NOT_FOUND`. `createDatabase({ plugins:
// [attachments()] })` hands the core `db.attachments`: `put(sid, name, bytes,
// { type })`, `get(sid, name, { fetch })`, `has`, `list(sid)`, `remove(sid,
// name)` — the engine must have a `blobs` store (`capabilities.blobs`).
// Bytes in hand are put and read whole, 64 MiB at most; bytes that come in
// pieces — a Blob, a ReadableStream, an iterable of chunks — are written
// into a session of the store as they go by (src/blobs/pipe.js `keep`) and
// read back with `stream(sid, name, { start, end })`, held whole nowhere and
// as large as the store takes (./streams.js is the pieces' side of it).
// `attachments({ compression: 'gzip' | 'deflate' })` stores the bytes
// compressed through CompressionStream where the platform has it — the
// digest is the stored bytes', `encoding` on the register — and a read
// inflates. A removed name leaves its bytes in the store (another record,
// another name may share them) until `sweep()` — mark-and-sweep: the store
// listed first, then the live records' registers and the tags' copies marked,
// then every other digest listed removed — never one a put holds in flight or
// named while the sweep ran. A register is believed only as far as it is
// one (`isRegister`, src/blobs/register.js: a digest, a type, a length that is a count, an
// encoding the plugin knows — a peer writes registers too, and a digest is a
// key of the store): `ALX_ERR_ATTACHMENT_INVALID` from `get`/`has`, skipped by `list`.
// The length is no cap: a register may name more than this node reads whole
// or its store takes, and says so where the bytes are asked for.
// Requires errors.js, blobs/door.js, blobs/stream.js, blobs/bounds.js, blobs/pipe.js,
// streams.js, symbols.js, crypto/digest.js, telemetry/writer.js, blobs/response.js,
// blobs/public.js and blobs/register.js only: the sid is checked where it enters the core (`get`, `update`,
// `unset`), as every sid is.

const { SyncomError, ArgumentError, DataError } = require('../errors.js');
const { checkBlobBytes, MAX_BLOB_BYTES } = require('../blobs/door.js');
const { letGo, streamed } = require('../blobs/stream.js');
const { rangeOf, tooLarge } = require('../blobs/bounds.js');
const { keep } = require('../blobs/pipe.js');
const { isStreamSource, chunksOf, counted, compressed, inflated, sliced } = require('./streams.js');
const { WEEK, responseOf, variantOf, isSeconds } = require('../blobs/response.js');
const { isPublic, copyUrl } = require('../blobs/public.js');
const { FIELD, ENCODINGS, PUBLIC, isName, isRegister, registersOf } = require('../blobs/register.js');
const { SOURCE, LISTEN } = require('../symbols.js');
const { hashBytes } = require('../crypto/digest.js');
const { traced } = require('../telemetry/writer.js');

// How long a URL this node signs for a reader is good for where none is said: a minute.
const DEFAULT_LINK = 60;
const DEFAULT_TYPE = 'application/octet-stream';
// A sweep reads the live records this many at a time (one read of the engine each page).
const SWEEP_PAGE = 500;
// And removes this many blobs a batch, over a store that removes many at once (`removeMany`).
const REMOVED_AT_ONCE = 1000;
const TAGS_FILE = 'tags.json';
// The copies a tag has not taken yet (src/versions/tags.js PENDING): records as they were, named by no tag yet.
const PENDING_TAG = '.pending';
const encoder = new TextEncoder();

const checkName = (name) => {
  if (!isName(name)) {
    throw new ArgumentError(
      `attachments: a name is a text of up to 128 letters, digits, '.', '_', '@' or '-' — not ${JSON.stringify(name)}`,
    );
  }
  return name;
};
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
// A published copy as one key: the blob's digest and the variant of what the copy says.
const copyKey = (digest, variant) => `${digest}.${variant}`;
// A rule that says whether an attachment is public, as an option or an argument takes one: a function, or null
// where none is given.
const ruleOf = (rule, where) => {
  if (rule === undefined || rule === null) return null;
  if (typeof rule !== 'function') throw new ArgumentError(`${where}: isPublic is a function, or not given`);
  return rule;
};
// The bytes as a Uint8Array: given as one, as an ArrayBuffer, or as text (UTF-8).
const bytesOf = (value) => {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (typeof value === 'string') return encoder.encode(value);
  throw new ArgumentError('attachments: the bytes are a Uint8Array, an ArrayBuffer or a string');
};

// What `work()` answers, or the signal's reason the moment it aborts — nothing begun where it aborted already. The
// wait ends, and what was asked for goes on: a fetch is one transfer for everyone who asked, and its bytes are kept
// for the next read.
const unlessAborted = (work, signal) => {
  if (signal === null) return work();
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    work()
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', onAbort));
  });
};

// Chunks as one Uint8Array of `total` bytes.
const joined = (chunks, total) => {
  const out = new Uint8Array(total);
  let at = 0;
  for (let i = 0; i < chunks.length; i++) {
    out.set(chunks[i], at);
    at += chunks[i].length;
  }
  return out;
};
// Bytes in hand through one of the stream transforms (./streams.js), whole again — as far as `limit` and no
// further: the chunks counted as they come, the transform let go of the moment they pass it — null then. A register
// is a peer's word; a few KiB of gzip could name a few GiB otherwise.
const wholeOf = async (chunks, limit = Infinity) => {
  const parts = [];
  let total = 0;
  for await (const chunk of chunks) {
    total += chunk.length;
    if (total > limit) return null;
    parts.push(chunk);
  }
  return joined(parts, total);
};
const compress = (bytes, encoding) => wholeOf(compressed([bytes], encoding));
const inflate = (bytes, encoding, limit) => wholeOf(inflated([bytes], encoding), limit);

// The tags `tags.json` names, or ALX_ERR_CORRUPT where it does not read: what they alone name cannot be told then, and
// a sweep that read none of them took it — the bytes gone for good, the file kept aside to be repaired by hand.
const tagsOf = (text) => {
  let cause;
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed?.tags)) return parsed.tags;
  } catch (error) {
    cause = error;
  }
  const how = 'repair it, or sweep({ tags: false }) to do without the tags';
  throw new SyncomError(`${TAGS_FILE} does not read, so a sweep cannot tell what the tags name: ${how}`, {
    code: 'ALX_ERR_CORRUPT',
    file: TAGS_FILE,
    cause,
  });
};

// The digests a record's registers name, added to `marked`: what a sweep keeps.
const markOf = (data, marked, shown = null) => {
  if (!isPlainObject(data)) return;
  registersOf(data, (name, entry) => {
    marked.add(entry.digest);
    // What a public register says names its copy (a hash: asked for once the page is marked).
    if (shown !== null && shown.rule(name, entry, data)) shown.found.push(entry);
  });
};

const attachments = ({ compression = null, isPublic: given = null } = {}) => {
  const rule = ruleOf(given, 'attachments()');
  if (compression !== null && !ENCODINGS.has(compression)) {
    throw new ArgumentError("attachments(): compression is 'gzip', 'deflate' or null");
  }
  if (compression !== null && typeof globalThis.CompressionStream !== 'function') {
    throw new ArgumentError('attachments(): this platform has no CompressionStream');
  }
  return Object.freeze({
    name: 'attachments',
    setup({ db, storage, logger }) {
      if (db === null || db === undefined || db.blobs === undefined) {
        throw new ArgumentError('attachments: the engine has no blobs store (capabilities.blobs)');
      }
      return { attachments: new Attachments(storage, db, compression, logger, rule) };
    },
  });
};

class Attachments {
  #storage;
  #db;
  #blobs;
  // The sets of the sweeps under way that say which digests a live register publishes: a copy laid meanwhile joins.
  #showing = new Set();
  #encoding;
  #logger;
  // The node's own rule of what is public (`attachments({ isPublic })`), or null: the store's own decides.
  #rule;
  // The invalid registers warned about, once each (`<sid>/<name>`).
  #warned = new Set();
  // The digests of the puts in flight — between the blob's put and the register's landing — and how many each.
  #pending = new Map();
  // The sweeps running now, each as `{ marked, landed }`: its marks, and the digests of the registers that landed
  // while it ran. A put that ends under one adds its digest to the marks itself — landed once the sweep had read its
  // record, it is named by no mark of the scan and in flight no more as its blob is reached — and so does every op
  // announced meanwhile (`#heard`), which is how a register that came any other way is seen: a peer's page, a
  // snapshot's merge, a patch that brought one back.
  #sweeps = new Set();
  // The listener of the storage's `change` while a sweep runs (syncom's own: LISTEN), or null.
  #hearing = null;
  // The removals a sweep has in flight, by digest: a put of those very bytes waits for its own, then stores them anew.
  #removing = new Map();
  // The counts `stats()` answers.
  #stats = { puts: 0, gets: 0, fetched: 0, mismatches: 0, missing: 0, sweeps: 0 };
  constructor(storage, db, encoding, logger, rule = null) {
    this.#storage = storage;
    this.#db = db;
    this.#blobs = db.blobs;
    this.#encoding = encoding;
    this.#logger = logger;
    this.#rule = rule;
  }

  // The plugin's own seam, as a database has one: what it lends whoever else publishes on this node — a sync host
  // (src/host/blobs.js `publicUrl`) — the node's rule, and the word that a copy of `digest` was laid, which the
  // sweeps under way keep. And the bytes by digest, for a dump (src/dump/dump.js), which names blobs and no record
  // of this database: `read` a stored blob as a reading, `take` one in. A symbol keeps it off `db.attachments`' surface.
  get [SOURCE]() {
    return {
      rule: this.#rule,
      shown: (digest, variant) => this.#shown(digest, variant),
      hold: (digest) => this.#hold(digest),
      read: (digest) => streamed(this.#blobs).read(digest),
      take: (digest, source, signal) => this.#take(digest, source, signal),
    };
  }

  // The bytes of `source` kept under `digest` if they are its own, as they are stored (compressed already, where
  // the register says so); ALX_ERR_BLOB_MISMATCH where they are not, and what the source or the store threw as it came.
  async #take(digest, source, signal = null) {
    const chunks = isStreamSource(source) ? chunksOf(source) : [checkBlobBytes(bytesOf(source), 'attachments')];
    const kept = await keep(this.#blobs, chunks, { digest, signal });
    if (kept.outcome === 'kept') return;
    if (kept.outcome === 'long') throw tooLarge('attachments', kept.size, kept.limit);
    if (kept.outcome !== 'mismatch') throw kept.error;
    this.#stats.mismatches++;
    throw new SyncomError(`The bytes given for blob ${digest} hash to ${kept.actual}`, {
      code: 'ALX_ERR_BLOB_MISMATCH',
      digest,
      reason: 'digest',
    });
  }

  // Bytes somebody is about to answer for — a local put between its blob and its register, a sync host between the
  // record that names them and its answer to the peer: in flight under their digest. A sweep that reaches the digest
  // meanwhile leaves it; one that found it unnamed and is removing it NOW is waited for (it looked before this was
  // in flight), so whoever holds stores or asks for the bytes after the removal — first, the removal would take what
  // the register names. A removal that failed is the sweep's to tell. Answers the release, called once: the digest
  // is in flight no more, and marked in every sweep under way, whatever its scan had read by then.
  async #hold(digest) {
    this.#pending.set(digest, (this.#pending.get(digest) ?? 0) + 1);
    await this.#removing.get(digest)?.catch(() => {});
    let isHeld = true;
    return () => {
      if (!isHeld) return;
      isHeld = false;
      const left = this.#pending.get(digest) - 1;
      if (left === 0) this.#pending.delete(digest);
      else this.#pending.set(digest, left);
      for (const sweep of this.#sweeps) sweep.marked.add(digest);
    };
  }

  // An op announced while a sweep runs: the registers it names are marked in every sweep under way, and remembered
  // as landed — the scan may have read their record before they were there (a peer's page that the host answered
  // `have` for, a snapshot's merge, a `restore()`), and their published copy is not this sweep's to take back.
  #heard(op) {
    const data = op?.data;
    if (!isPlainObject(data)) return;
    for (const sweep of this.#sweeps) {
      markOf(data, sweep.marked);
      markOf(data, sweep.landed);
    }
  }

  #shown(digest, variant) {
    const key = copyKey(digest, variant);
    for (const shown of this.#showing) shown.add(key);
  }

  // The telemetry writer on the seam (the disabled one without the plugin): what the store counts its work through.
  #otel() {
    return this.#storage[SOURCE].otel;
  }

  /** The counts: puts, gets (the bytes read whole), the gets that fetched from a peer, the mismatches, the misses, the sweeps, the puts in flight. */
  stats() {
    return { ...this.#stats, pending: this.#pending.size };
  }

  // The attachment's name rides as `attachment`: a field named `name` would be the error's own.
  #invalid(sid, name) {
    return new SyncomError(`The register of attachment ${name} of ${sid} is no register`, {
      code: 'ALX_ERR_ATTACHMENT_INVALID',
      sid,
      attachment: name,
    });
  }

  // The register of a name on a record, as the record reads now: `{ digest, type, length, encoding? }`, null where
  // the record names none — ALX_ERR_ATTACHMENT_INVALID where it names something that is no register.
  async #entry(sid, name) {
    const data = await this.#storage.get(sid);
    const held = data?.[FIELD];
    if (!isPlainObject(held)) return null;
    const entry = held[checkName(name)];
    if (entry === undefined || entry === null) return null;
    if (!isRegister(entry)) throw this.#invalid(sid, name);
    return entry;
  }

  /** The register's field of a name: `_attachments/<name>` — a name checked. */
  field(name) {
    return `${FIELD}/${checkName(name)}`;
  }

  // A caller's `onProgress`, contained like every listener: one that throws — or answers a promise that rejects —
  // is said (`listener.error`) and the put goes on. Thrown through, it failed a put whose bytes were already in the
  // store, with no register to name them.
  #progressOf(listener) {
    if (listener === undefined || listener === null) return null;
    if (typeof listener !== 'function') throw new ArgumentError('attachments.put(): onProgress is a function');
    const failed = (error) => this.#logger.warn({ event: 'listener.error', name: 'onProgress', err: error });
    return (progress) => {
      try {
        const told = listener(progress);
        if (typeof told?.then === 'function') told.then(undefined, failed);
      } catch (error) {
        failed(error);
      }
    };
  }

  /**
   * The bytes of `source` kept in the blobs store — compressed where the plugin was told to — and the register that
   * names them, NOT written: `{ entry, field, stored }` (`stored` how many bytes the store holds). `put` is this and
   * the register's write; a follower of `@alexify/syncom/shared` stores into the shared store itself (`blobs`: a raw
   * handle of the engine) and forwards the register to the leader. Bytes in hand — a Uint8Array, an ArrayBuffer, a
   * text — are hashed at once and put whole, 64 MiB at most. Bytes that come in pieces — a Blob, a ReadableStream,
   * an iterable of chunks — are compressed, counted and hashed as they go by and written into a session of the
   * store, held whole nowhere, as many as the store takes for one blob; `signal` stops them and `onProgress({
   * bytes, size })` says how far they are. `before(digest)` is awaited once the digest is known and before the blob
   * shows.
   */
  async store(name, source, options = {}) {
    const { type = DEFAULT_TYPE, signal = null, blobs = this.#blobs, before = null } = options;
    const onProgress = this.#progressOf(options.onProgress);
    const field = this.field(name);
    if (typeof type !== 'string' || type.length === 0) {
      throw new ArgumentError('attachments.put(): type must be a media type');
    }
    if (options.access !== undefined && options.access !== PUBLIC) {
      throw new ArgumentError("attachments.put(): access is 'public', or not given");
    }
    if (signal !== null && signal.aborted) throw signal.reason;
    const entry = { digest: '', type, length: 0 };
    if (this.#encoding !== null) entry.encoding = this.#encoding;
    if (options.access === PUBLIC) entry.access = PUBLIC;
    if (!isStreamSource(source)) {
      const plain = checkBlobBytes(bytesOf(source), 'attachments.put()');
      const stored = this.#encoding === null ? plain : await compress(plain, this.#encoding);
      entry.digest = await hashBytes(stored);
      entry.length = plain.length;
      if (before !== null) await before(entry.digest);
      await blobs.put(entry.digest, stored);
      if (onProgress !== null) onProgress({ bytes: plain.length, size: plain.length });
      return { entry, field, stored: stored.length };
    }
    const size = typeof source.size === 'number' ? source.size : null;
    const onBytes = (length) => {
      entry.length += length;
    };
    const plain = counted(chunksOf(source), { signal, onProgress, onBytes, size });
    const kept = await keep(blobs, this.#encoding === null ? plain : compressed(plain, this.#encoding), { before });
    if (kept.outcome === 'long') {
      throw tooLarge('attachments.put()', kept.size, kept.limit);
    }
    // The source's own failure — a stream that broke, the signal's reason — or the store's: thrown as it came.
    if (kept.outcome !== 'kept') throw kept.error;
    entry.digest = kept.digest;
    return { entry, field, stored: kept.size };
  }

  /**
   * Keeps `bytes` under the record as `name`: the bytes in the engine's blobs store by their digest (compressed
   * where the plugin was told to), the name on the record. Answers `{ digest, type, length, encoding? }`. `bytes`
   * is bytes in hand or bytes that come in pieces (`store`); `{ type, signal, onProgress }`.
   */
  async put(sid, name, bytes, options = {}) {
    checkName(name);
    // A sealed record takes none: the blobs store holds bytes the record's key does not cover. Said before a byte
    // of a stream is read.
    const row = this.#storage[SOURCE].row(sid);
    if (row !== null && row.encrypted === true) {
      throw new SyncomError(`attachments.put(): record ${sid} is sealed — its bytes would lie in the clear`, {
        code: 'ALX_ERR_ENCRYPTED',
        sid,
      });
    }
    // Nor does a record that is not there, or a sid that is none: refused before a byte is read or stored, by the
    // core in its own words — an update of nothing, which changes nothing where the record came to be meanwhile.
    if (!(await this.#storage.has(sid))) await this.#storage.update(sid, {});
    let release = null;
    // In flight from the moment the digest is known — before the blob shows: a sweep meanwhile keeps the blob the
    // register is about to name, and one that is removing these very bytes is waited for (`#hold`). A removal that
    // failed is the sweep's to tell: the bytes are stored all the same.
    const before = async (found) => {
      release = await this.#hold(found);
    };
    try {
      const { entry, field, stored } = await this.store(name, bytes, { ...options, blobs: this.#blobs, before });
      await this.#storage.update(sid, { [field]: entry });
      // Laid anew: the blob was put a moment ago, and asking first whether a copy is there costs what laying does.
      await this.#lay(sid, name, entry, true, null);
      this.#stats.puts++;
      const otel = this.#otel();
      if (otel.enabled) otel.recordBlob('put', 'ok', stored);
      return entry;
    } catch (error) {
      // A put that did not land is counted as what ended it: the caller's signal, or anything else — but for an
      // argument that was refused, which is no put.
      if (error?.code !== 'ALX_ERR_INVALID_ARGUMENT') {
        this.#otel().recordBlob('put', options.signal?.aborted === true ? 'aborted' : 'failed', 0);
      }
      throw error;
    } finally {
      // Ended under a sweep: marked in it, whatever its scan had read by then.
      if (release !== null) release();
    }
  }

  /**
   * Mark-and-sweep over the blobs store: every digest a live record's register names, a tag's copy names (`tags`, on by
   * default; the pending copies among them) or a put holds — in flight, or ended while the sweep ran — is kept, every
   * other blob the store held as the sweep began removed. Answers `{
   * blobs, marked, removed, pending }`; `dryRun` counts and removes nothing. The log is not marked: a `restore()` or
   * `applyPatches()` that brings a swept register back names bytes a peer may still hold (fetched on the read), else
   * `ALX_ERR_BLOB_NOT_FOUND`. The writer's alone: `ALX_ERR_READ_ONLY` on a follower, `ALX_ERR_CLOSED` after close. While
   * `tags.json` does not read it is `ALX_ERR_CORRUPT` (`file`), and nothing is taken: `tags: false` does without them.
   */
  async sweep({ dryRun = false, tags = true, isPublic: given = null } = {}) {
    const seam = this.#storage[SOURCE];
    seam.guard('a sweep');
    const rule = ruleOf(given, 'attachments.sweep()') ?? this.#rule;
    const run = () => this.#sweep(seam, dryRun, tags, rule);
    const { otel } = seam;
    if (!otel.enabled) return run();
    return traced(otel, 'syncom.attachments.sweep', {}, run, (result) => ({
      'syncom.attachments.blobs': result.blobs,
      'syncom.attachments.marked': result.marked,
      'syncom.attachments.removed': result.removed,
      'syncom.attachments.sessions': result.sessions,
    }));
  }

  // Every digest a live record's register names and, with `tags`, a tag's copy names, added to `marked`; with
  // `shown`, the copies a live record's register publishes — a tag's copy publishes none.
  async #mark(seam, tags, marked, shown) {
    // The live records, a page at a time: a row that is gone names nothing.
    const sids = seam.all();
    let page = [];
    const markPage = async () => {
      const found = await seam.loadMany(page);
      for (const pair of found) {
        const sid = pair[0];
        const data = pair[1];
        const rule = shown === null ? null : (name, entry) => shown.isShown(entry, sid, name, data);
        markOf(data, marked, rule === null ? null : { rule, found: shown.found });
      }
      page = [];
      if (shown === null) return;
      for (let i = 0; i < shown.found.length; i++) {
        const entry = shown.found[i];
        shown.copies.add(copyKey(entry.digest, await variantOf(responseOf(entry))));
      }
      shown.found.length = 0;
    };
    for (let i = 0; i < sids.length; i++) {
      const row = seam.row(sids[i]);
      if (row === null || row.gone === true) continue;
      page.push(sids[i]);
      if (page.length >= SWEEP_PAGE) await markPage();
    }
    if (page.length > 0) await markPage();
    // What is held for a newer schema version names its blobs before anything of it reads here.
    for (const sid of seam.heldSids()) markOf(await seam.loadHeld(sid), marked);
    if (!tags) return;
    // A tag's copies: the records as they were, their registers too (a sealed copy reads as none here).
    const names = [PENDING_TAG];
    const text = await this.#db.kv.get('', TAGS_FILE);
    if (text !== null) {
      const held = tagsOf(text);
      for (let i = 0; i < held.length; i++) {
        if (typeof held[i]?.name === 'string') names.push(held[i].name);
      }
    }
    for (let i = 0; i < names.length; i++) {
      const copied = await this.#db.copies.sids(names[i]);
      for (let k = 0; k < copied.length; k++) {
        const raw = await this.#db.copies.get(names[i], copied[k]);
        if (raw === null) continue;
        let stored = null;
        try {
          stored = JSON.parse(raw);
        } catch (error) {
          // A copy that does not read names nothing, and nobody reads the record at that tag any more: said, passed.
          this.#logger.warn({ event: 'attachments.sweep.unread', tag: names[i], sid: copied[k], err: error });
        }
        if (stored !== null && stored.encrypted !== true) markOf(stored.data, marked);
      }
    }
  }

  // The store is listed FIRST and the records read after it: a blob a put stores from here on is no candidate, and
  // a register that lands before its record is read is marked by the scan. What the scan cannot see is a register
  // that lands once its record was read. A local put marks its digest itself as it ends, and is asked of `#pending`
  // while it is in flight; every OTHER way a register lands — a peer's page, a snapshot's merge, a patch (`restore`,
  // `applyPatches`, an undo) — is an op the storage announces, heard for as long as a sweep runs (`#heard`: the
  // marks covered a local put alone once, and a sweep took the blob from under a register a peer had just pushed —
  // the host had answered `have`, so nobody sent the bytes again). What a sync host is answering for is held as a
  // put is (`#hold`). (Marks taken first and the list last, a put that began and landed in between was listed,
  // unmarked, in flight no more — and its blob removed under the register that named it.)
  async #sweep(seam, dryRun, tags, rule) {
    const started = Date.now();
    const marked = new Set();
    const sweep = { marked, landed: new Set() };
    if (this.#sweeps.size === 0) {
      this.#hearing = (op) => this.#heard(op);
      this.#storage[LISTEN]('change', this.#hearing);
    }
    this.#sweeps.add(sweep);
    // The published copies, listed before the records are read as the blobs are, and what a live register publishes.
    // A rule that throws publishes nothing — its copy is taken back, the next link lays it again — and is said once
    // a sweep: it threw for one record, it may for every one.
    const publication = seam.blobStore()?.publication;
    let isSaid = false;
    const isShown = (entry, sid, name, data) => {
      const failed = (error) => {
        if (!isSaid) this.#ruleFailed(sid, name, entry.digest, error);
        isSaid = true;
      };
      return isPublic(publication, rule, { sid, name, entry, data, node: null }, failed);
    };
    const shown = publication === undefined ? null : { copies: new Set(), found: [], isShown };
    if (shown !== null) this.#showing.add(shown.copies);
    // What this sweep TOOK, as against what it counted: said where it fails halfway.
    const took = { removed: 0, unpublished: 0 };
    try {
      const digests = await this.#blobs.list();
      const copies = shown === null ? [] : await publication.list();
      await this.#mark(seam, tags, marked, shown);
      // A copy no live register publishes any more — its blob, as what the copy says — is taken back: until here
      // its URL was read by whoever had it. The copies go BEFORE the blobs, and from this list alone: a blob removed
      // below takes no copy with it (`removeMany` is the blobs alone), and a sweep cut between the two leaves a
      // blob nobody names — the next sweep's — never a copy that outlives its blob. (After the blobs, each copy of
      // a removed blob was taken back twice: by the store's `remove`, then here.)
      let unpublished = 0;
      for (let i = 0; i < copies.length; i++) {
        const { digest, variant } = copies[i];
        if (shown.copies.has(copyKey(digest, variant)) || this.#pending.has(digest)) continue;
        // Named by a register that landed while this sweep ran: whether it publishes is the next sweep's to say.
        if (sweep.landed.has(digest)) continue;
        unpublished++;
        if (dryRun) continue;
        await publication.unpublish(digest, variant);
        took.unpublished++;
        this.#logger.debug({ event: 'attachments.sweep.unpublished', digest, variant });
      }
      const removed = await this.#remove(digests, marked, took, dryRun);
      for (const digest of this.#pending.keys()) marked.add(digest);
      const result = { blobs: digests.length, marked: marked.size, removed, pending: this.#pending.size };
      // Counted only where the store publishes: a store that does not has no copy to speak of.
      if (shown !== null) result.unpublished = unpublished;
      // What a write session left that nobody finished — an upload cut off, a put that failed halfway — is no blob
      // and in no list: the store takes it away once it is too old to be committed.
      result.sessions = dryRun ? 0 : await streamed(this.#blobs).collect();
      this.#stats.sweeps++;
      this.#logger.info({ event: 'attachments.sweep', ...result, dryRun, ms: Date.now() - started });
      return result;
    } catch (error) {
      // A sweep that fell halfway took what it took: removed blobs are gone, and it said nothing — not how many,
      // not which (the debug lines), not why.
      this.#logger.warn({ event: 'attachments.sweep.failed', ...took, dryRun, ms: Date.now() - started, err: error });
      throw error;
    } finally {
      this.#sweeps.delete(sweep);
      if (this.#sweeps.size === 0) {
        this.#storage.off('change', this.#hearing);
        this.#hearing = null;
      }
      if (shown !== null) this.#showing.delete(shown.copies);
    }
  }

  // The blobs of `digests` that nothing holds, removed — or counted, in a dry run: answers how many. Where the store
  // removes many at once (`removeMany`: a bucket takes a thousand keys a request) they go a batch at a time, else
  // one by one. A blob is asked of the marks and of the puts in flight as its batch is REACHED, never ahead of the
  // loop, and is in flight under its digest (`#removing`) from there to the end of its batch's removal with no
  // await between the two: a put of those very bytes that begins meanwhile waits for it and stores them anew.
  async #remove(digests, marked, took, dryRun) {
    const hasMany = typeof this.#blobs.removeMany === 'function';
    const size = hasMany ? REMOVED_AT_ONCE : 1;
    let removed = 0;
    for (let from = 0; from < digests.length; from += size) {
      const batch = [];
      for (let i = from; i < digests.length && i < from + size; i++) {
        if (!marked.has(digests[i]) && !this.#pending.has(digests[i])) batch.push(digests[i]);
      }
      removed += batch.length;
      if (dryRun || batch.length === 0) continue;
      const removal = hasMany ? this.#blobs.removeMany(batch) : this.#blobs.remove(batch[0]);
      for (let i = 0; i < batch.length; i++) this.#removing.set(batch[i], removal);
      try {
        await removal;
      } finally {
        for (let i = 0; i < batch.length; i++) this.#removing.delete(batch[i]);
      }
      took.removed += batch.length;
      for (let i = 0; i < batch.length; i++) {
        this.#logger.debug({ event: 'attachments.sweep.removed', digest: batch[i] });
      }
    }
    return removed;
  }

  #ruleFailed(sid, name, digest, error) {
    this.#logger.warn({ event: 'attachments.public.failed', sid, name, digest, err: error });
  }

  // The copy of a public attachment laid where this node's store publishes — at once (`again`: laid anew, with
  // what the register says now) or only where none is there. Public by the call's rule where it has one, else by
  // the node's (`attachments({ isPublic })`), else by the store's own (src/blobs/public.js: the one order, a sync
  // host's too); a rule is asked with the record, read for it alone. Answers the copy's URL, or null: no
  // publication here, not public, or no such blob in this store. A sweep that runs meanwhile is told.
  async #copy(sid, name, entry, again, called) {
    const seam = this.#storage[SOURCE];
    const publication = seam.blobStore()?.publication;
    if (publication === undefined) return null;
    const rule = called ?? this.#rule;
    const data = rule === null ? null : await seam.load(sid);
    const failed = (error) => this.#ruleFailed(sid, name, entry.digest, error);
    if (!isPublic(publication, rule, { sid, name, entry, data, node: null }, failed)) return null;
    return copyUrl(publication, entry, (digest, variant) => this.#shown(digest, variant), again);
  }

  // The same after a write of this node's own, where a store that fails must not fail the write: the register
  // landed, and the copy is laid by the first `url()` that asks.
  async #lay(sid, name, entry, again, called) {
    try {
      await this.#copy(sid, name, entry, again, called);
    } catch (error) {
      this.#logger.warn({ event: 'attachments.publish.failed', digest: entry.digest, err: error });
    }
  }

  // `publish` and `unpublish`: the register written with or without `access`, where it says otherwise.
  async #access(sid, name, access) {
    const entry = await this.#entry(sid, name);
    if (entry === null) return null;
    if (entry.access === access) return entry;
    const next = { ...entry };
    if (access === undefined) delete next.access;
    else next.access = access;
    await this.#storage.update(sid, { [this.field(name)]: next });
    return next;
  }

  /**
   * Marks the attachment public — `access: 'public'` on its register, replicated — and, where this node's store
   * publishes (`s3Blobs({ publicUrl })`), lays its copy now, with the type the register says. Answers the register,
   * or null where the record names none. What `access` means is the rule's of whoever publishes: `isPublic` here
   * for this call, else the node's (`attachments({ isPublic })`), else the publishing store's `publicAccess` —
   * under `'all'` every attachment is public already — so a node whose rule says no writes the mark and lays nothing.
   */
  async publish(sid, name, { isPublic: given } = {}) {
    const rule = ruleOf(given, 'attachments.publish()');
    const entry = await this.#access(sid, name, PUBLIC);
    if (entry !== null) await this.#lay(sid, name, entry, true, rule);
    return entry;
  }

  /**
   * Takes the mark back (replicated). The published copy stays, and its URL is read by whoever has it, until a
   * `sweep()` finds that no live register publishes its bytes. Answers the register, or null.
   */
  unpublish(sid, name) {
    return this.#access(sid, name, undefined);
  }

  /**
   * The attachment named: `{ bytes, type, length, digest, encoding? }`, or null where the record names none. Bytes this
   * node lacks are asked of the peers it dials (`fetch: false` to skip); none has them, `ALX_ERR_BLOB_NOT_FOUND`. The
   * bytes are what the register says or ALX_ERR_BLOB_MISMATCH: a plain blob of another length (`reason: 'length'`), a
   * compressed one that inflates past `length` (`'inflated'`, the inflating stopped there) or to another length.
   * The bytes are answered WHOLE, so an attachment past 64 MiB is `ALX_ERR_BLOB_TOO_LARGE` here: `stream()` reads it.
   * `signal` ends the wait with its reason.
   */
  async get(sid, name, { fetch = true, signal = null } = {}) {
    const entry = await this.#entry(sid, name);
    if (entry === null) return null;
    if (entry.length > MAX_BLOB_BYTES) {
      throw new DataError(`attachments.get(): ${name} of ${sid} is ${entry.length} bytes — read it with stream()`, {
        code: 'ALX_ERR_BLOB_TOO_LARGE',
        details: { length: entry.length, max: MAX_BLOB_BYTES },
      });
    }
    let stored = await this.#blobs.get(entry.digest);
    if (stored === null) {
      if (fetch !== true) throw this.#missing(sid, name, entry.digest);
      stored = await unlessAborted(() => this.#fetch('fetchBytes', entry.digest, sid, name), signal);
      this.#stats.fetched++;
    }
    const bytes = entry.encoding === undefined ? stored : await inflate(stored, entry.encoding, entry.length);
    if (bytes === null) throw this.#mismatch(sid, name, entry.digest, 'inflated');
    if (bytes.length !== entry.length) throw this.#mismatch(sid, name, entry.digest, 'length');
    this.#stats.gets++;
    const otel = this.#otel();
    if (otel.enabled) otel.recordBlob('get', 'ok', bytes.length);
    const out = { bytes, type: entry.type, length: entry.length, digest: entry.digest };
    if (entry.encoding !== undefined) out.encoding = entry.encoding;
    return out;
  }

  /**
   * The attachment named as a stream: `{ bytes, type, length, digest, encoding? }` with `bytes` an async iterable of
   * Uint8Arrays, or null where the record names none — read from the store a part at a time and held whole nowhere,
   * whatever its size. `{ start, end }` is a slice of the attachment's own bytes (`length` stays the whole's). Bytes
   * this node lacks are fetched from a peer INTO its store first, in pieces (`fetch: false` to skip; none has
   * them, `ALX_ERR_BLOB_NOT_FOUND`). The bytes are held to what the register says as they go by: a plain blob of
   * another size is `ALX_ERR_BLOB_MISMATCH` before a byte is read, a compressed one that inflates past `length` the
   * moment it does, and one that ends short of it where the read reaches the end. `signal` ends the stream with
   * its reason.
   */
  async stream(sid, name, { fetch = true, start, end, signal = null } = {}) {
    const entry = await this.#entry(sid, name);
    if (entry === null) return null;
    const { digest, length, encoding } = entry;
    const range = rangeOf({ start, end }, length, 'attachments.stream()');
    const view = streamed(this.#blobs);
    // A plain blob is read by the range itself; a compressed one from its start: its bytes are not the attachment's.
    const part = encoding === undefined ? { start: range[0], end: range[1] } : undefined;
    let reading = await view.read(digest, part);
    if (reading === null) {
      if (fetch !== true) throw this.#missing(sid, name, digest);
      await unlessAborted(() => this.#fetch('fetchBlob', digest, sid, name), signal);
      this.#stats.fetched++;
      reading = await view.read(digest, part);
      if (reading === null) throw this.#missing(sid, name, digest);
    }
    let bytes = reading.chunks;
    if (encoding === undefined) {
      if (reading.size !== length) {
        await letGo(bytes);
        throw this.#mismatch(sid, name, digest, 'length');
      }
    } else {
      bytes = sliced(inflated(bytes, encoding), {
        start: range[0],
        end: range[1],
        length,
        onPast: () => this.#mismatch(sid, name, digest, 'inflated'),
        onShort: () => this.#mismatch(sid, name, digest, 'length'),
      });
    }
    this.#stats.gets++;
    const otel = this.#otel();
    if (otel.enabled) otel.recordBlob('get', 'ok', range[1] - range[0]);
    const out = { bytes: signal === null ? bytes : counted(bytes, { signal }), type: entry.type, length, digest };
    if (encoding !== undefined) out.encoding = encoding;
    return out;
  }

  /**
   * A URL to the attachment's bytes, to hand to whoever reads them without this database — a browser's `<img>`, a
   * player, a download: `{ url, expires, public }`, or null where the record names none. Signed by this node's own
   * blobs store where it signs URLs and holds the bytes (a store over a bucket, given a presigner), else by a host
   * this node dials that answers them (`unit({ direct })`); nobody does, `ALX_ERR_BLOB_URL_UNAVAILABLE`. `expires`
   * is how many seconds the URL is good for — a minute by default here, a host's own default and at most its
   * `maxExpires` there — and the answer's `expires` the time it ends, in milliseconds. The response says the
   * register's type, and is a download for a type a browser may not show (src/blobs/response.js). NOTHING checks
   * the bytes behind a URL: its reader gets what the store holds.
   */
  async url(sid, name, { expires, isPublic: given } = {}) {
    if (expires !== undefined && !isSeconds(expires, Infinity)) {
      throw new ArgumentError('attachments.url(): expires is whole seconds, 1 or more');
    }
    const rule = ruleOf(given, 'attachments.url()');
    const entry = await this.#entry(sid, name);
    if (entry === null) return null;
    const { digest } = entry;
    // Public — by this call's rule, the node's or the store's, in that order — and this node's store publishes: the
    // copy's URL, which does not end, laid now where it is not there.
    const open = await this.#copy(sid, name, entry, false, rule);
    if (open !== null) return { url: open, expires: null, public: true };
    // The engine's own store, past the wrapper that refuses a follower's writes: a signature writes nothing.
    const presign = this.#storage[SOURCE].blobStore()?.presign;
    if (presign !== undefined && (await presign.check(digest)) !== null) {
      const seconds = expires ?? DEFAULT_LINK;
      // A week is what a signature may last, so it is this node's bound only where this node signs: a host that
      // signs clamps what is asked to its own `direct.maxExpires`.
      if (!isSeconds(seconds)) {
        throw new ArgumentError(
          `attachments.url(): a URL this node signs is good for ${WEEK} seconds (a week) at most`,
        );
      }
      const { url } = await presign.get(digest, { expiresIn: seconds, ...responseOf(entry) });
      return { url, expires: Date.now() + seconds * 1000, public: false };
    }
    let sync = null;
    try {
      sync = this.#storage.sync;
    } catch {
      // No sync plugin: nobody to ask.
    }
    if (sync === null) {
      throw new SyncomError(`Nobody signs a URL to attachment ${name} of ${sid}`, {
        code: 'ALX_ERR_BLOB_URL_UNAVAILABLE',
        sid,
        attachment: name,
        digest,
        asked: 0,
      });
    }
    const link = await sync.blobLink(digest, { sid, name, expires });
    return { url: link.url, expires: link.expires, public: link.public };
  }

  /** Whether this node holds the bytes of the attachment named (not whether the record names it). */
  async has(sid, name) {
    const entry = await this.#entry(sid, name);
    return entry === null ? false : this.#blobs.has(entry.digest);
  }

  /** The record's attachments: `[{ name, digest, type, length, encoding? }]`, by name; a register that is none is left out, warned once. */
  async list(sid) {
    const data = await this.#storage.get(sid);
    const held = data?.[FIELD];
    const out = [];
    if (!isPlainObject(held)) return out;
    const names = Object.keys(held);
    names.sort();
    for (let i = 0; i < names.length; i++) {
      const entry = held[names[i]];
      if (isRegister(entry)) out.push({ name: names[i], ...entry });
      else if (entry !== null && entry !== undefined) {
        const key = `${sid}/${names[i]}`;
        if (!this.#warned.has(key)) {
          this.#warned.add(key);
          this.#logger.warn({ event: 'attachments.register.invalid', sid, name: names[i] });
        }
      }
    }
    return out;
  }

  /** Takes the name off the record (an `unset`: replicated); the bytes stay in the store. */
  async remove(sid, name) {
    await this.#storage.unset(sid, [this.field(name)]);
  }

  #mismatch(sid, name, digest, reason) {
    this.#stats.mismatches++;
    this.#otel().recordBlob('get', 'mismatch', 0);
    return new SyncomError(
      `The bytes of attachment ${name} of ${sid} (${digest}) are not what the register says (${reason})`,
      { code: 'ALX_ERR_BLOB_MISMATCH', sid, attachment: name, digest, reason },
    );
  }

  // `fetch` is what the fetch said, where one was made (`sync.fetchBlob`'s ALX_ERR_BLOB_NOT_FOUND): how many peers
  // were asked, how many said to wait or failed on the way, and the last one's reason — kept, or a reader cannot
  // tell a blob nobody holds from a link that broke under it.
  #missing(sid, name, digest, fetch = null) {
    this.#stats.missing++;
    this.#otel().recordBlob('get', 'missing', 0);
    const fields = { code: 'ALX_ERR_BLOB_NOT_FOUND', sid, attachment: name, digest };
    let asked = '';
    if (fetch !== null) {
      fields.asked = fetch.asked;
      fields.busy = fetch.busy;
      fields.failed = fetch.failed;
      fields.cause = fetch.cause ?? undefined;
      asked = `, and no connected peer served them (${fetch.asked} asked)`;
    }
    return new SyncomError(`The bytes of attachment ${name} of ${sid} (${digest}) are not here${asked}`, fields);
  }

  // The bytes asked of the peers, through the sync plugin where it runs: checked by digest and kept there (once —
  // the fetch puts them into this node's store; a store that refuses a whole fetch is its warning), answered here.
  // `fetchBytes` answers them whole, `fetchBlob` fetches them into the store in pieces.
  async #fetch(how, digest, sid, name) {
    let sync = null;
    try {
      sync = this.#storage.sync;
    } catch {
      // No sync plugin: nobody to ask.
    }
    if (sync === null || typeof sync[how] !== 'function') throw this.#missing(sid, name, digest);
    try {
      // Named: a host serves a blob to a peer that names a record in its scopes holding the digest.
      return await sync[how](digest, { sid, name });
    } catch (error) {
      if (error?.code !== 'ALX_ERR_BLOB_NOT_FOUND') throw error;
      throw this.#missing(sid, name, digest, error);
    }
  }
}

/** The plugin: `db.attachments`. `compression` is `'gzip'`, `'deflate'` or none. */
module.exports = { FIELD, attachments, Attachments };
