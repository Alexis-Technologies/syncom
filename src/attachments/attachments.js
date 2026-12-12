'use strict';

// Attachments (@alexify/syncom/attachments): bytes beside a record — a file,
// an image — kept in the engine's `blobs` store under their SHA-256 and named
// on the record as a register `_attachments/<name>` = `{ digest, type,
// length, encoding? }`, which replicates like any field. The bytes do not: a
// node that holds the name but not the bytes asks the peers it dials
// (`syncom/blob`, through the sync plugin), checks the digest and keeps
// them; none has them, `ALX_ERR_BLOB_NOT_FOUND`. `createDatabase({ plugins:
// [attachments()] })` hands the core `db.attachments`: `put(id, name, bytes,
// { type })`, `get(id, name, { fetch })`, `has`, `list(id)`, `remove(id,
// name)` — the engine must have a `blobs` store (`capabilities.blobs`).
// `attachments({ compression: 'gzip' | 'deflate' })` stores the bytes
// compressed through CompressionStream where the platform has it — the
// digest is the stored bytes', `encoding` on the register — and `get()`
// inflates. A removed name leaves its bytes in the store (another record,
// another name may share them) until `sweep()` — mark-and-sweep: the store
// listed first, then the live records' registers and the tags' copies marked,
// then every other digest listed removed — never one a put holds in flight or
// named while the sweep ran. A register is believed only as far as it is
// one (`validEntry`: a digest, a type, a length within MAX_BLOB_BYTES, an
// encoding the plugin knows — a peer writes registers too, and a digest is a
// key of the store): `ALX_ERR_ATTACHMENT_INVALID` from `get`/`has`, skipped by `list`.
// Requires errors.js, blobs/door.js, symbols.js, crypto/digest.js only: the id is
// checked where it enters the core (`get`, `update`, `unset`), as every id is.

const { SyncomError, ArgumentError } = require('../errors.js');
const { isDigest, checkBlobBytes, MAX_BLOB_BYTES } = require('../blobs/door.js');
const { SOURCE } = require('../symbols.js');
const { hashBytes } = require('../crypto/digest.js');
const { traced } = require('../telemetry/writer.js');

const FIELD = '_attachments';
const NAME = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,127}$/;
const ENCODINGS = new Set(['gzip', 'deflate']);
const DEFAULT_TYPE = 'application/octet-stream';
// A sweep reads the live records this many at a time (one read of the engine each page).
const SWEEP_PAGE = 500;
const TAGS_FILE = 'tags.json';
// The copies a tag has not taken yet (src/versions/tags.js PENDING): records as they were, named by no tag yet.
const PENDING_TAG = '.pending';
const encoder = new TextEncoder();

const checkName = (name) => {
  if (typeof name !== 'string' || !NAME.test(name)) {
    throw new ArgumentError(
      `attachments: a name is a text of up to 128 letters, digits, '.', '_', '@' or '-' — not ${JSON.stringify(name)}`,
    );
  }
  return name;
};
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
// A register as a reader may believe it: `{ digest, type, length, encoding? }`, each field what it says.
const isValidEntry = (entry) =>
  isPlainObject(entry) &&
  isDigest(entry.digest) &&
  typeof entry.type === 'string' &&
  entry.type.length > 0 &&
  Number.isSafeInteger(entry.length) &&
  entry.length >= 0 &&
  entry.length <= MAX_BLOB_BYTES &&
  (entry.encoding === undefined || ENCODINGS.has(entry.encoding));
// The bytes as a Uint8Array: given as one, as an ArrayBuffer, or as text (UTF-8).
const bytesOf = (value) => {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (typeof value === 'string') return encoder.encode(value);
  throw new ArgumentError('attachments: the bytes are a Uint8Array, an ArrayBuffer or a string');
};

const compress = async (bytes, encoding) => {
  const stream = new Blob([bytes]).stream().pipeThrough(new globalThis.CompressionStream(encoding));
  return new Uint8Array(await new Response(stream).arrayBuffer());
};
// The stored bytes inflated as far as the register's `length` and no further: the chunks counted as they come, the
// reader cancelled the moment they pass `limit` — null then. A register is a peer's word; a few KiB of gzip could
// name a few GiB otherwise.
const inflate = async (bytes, encoding, limit) => {
  const stream = new Blob([bytes]).stream().pipeThrough(new globalThis.DecompressionStream(encoding));
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (let i = 0; i < chunks.length; i++) {
    out.set(chunks[i], at);
    at += chunks[i].length;
  }
  return out;
};

// The digests a record's registers name, added to `marked`: what a sweep keeps. A reader's view nests the field
// (`_attachments: { name: entry }`); a stored record file keeps every path apart (`'_attachments/name': entry`).
const PREFIX = `${FIELD}/`;
const markOf = (data, marked) => {
  if (!isPlainObject(data)) return;
  const held = data[FIELD];
  if (isPlainObject(held)) {
    for (const name of Object.keys(held)) {
      if (isValidEntry(held[name])) marked.add(held[name].digest);
    }
  }
  for (const key of Object.keys(data)) {
    if (key.startsWith(PREFIX) && isValidEntry(data[key])) marked.add(data[key].digest);
  }
};

const attachments = ({ compression = null } = {}) => {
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
      return { attachments: new Attachments(storage, db, compression, logger) };
    },
  });
};

class Attachments {
  #storage;
  #db;
  #blobs;
  #encoding;
  #logger;
  // The invalid registers warned about, once each (`<id>/<name>`).
  #warned = new Set();
  // The digests of the puts in flight — between the blob's put and the register's landing — and how many each.
  #pending = new Map();
  // The sweeps running now, each as its marks: a put that ends under one adds its digest itself — landed once the
  // sweep had read its record, it is named by no mark of the scan and in flight no more as its blob is reached.
  #sweeps = new Set();
  // The removals a sweep has in flight, by digest: a put of those very bytes waits for its own, then stores them anew.
  #removing = new Map();
  // The counts `stats()` answers.
  #stats = { puts: 0, gets: 0, fetched: 0, mismatches: 0, missing: 0, sweeps: 0 };
  constructor(storage, db, encoding, logger) {
    this.#storage = storage;
    this.#db = db;
    this.#blobs = db.blobs;
    this.#encoding = encoding;
    this.#logger = logger;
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
  #invalid(id, name) {
    return new SyncomError(`The register of attachment ${name} of ${id} is no register`, {
      code: 'ALX_ERR_ATTACHMENT_INVALID',
      id,
      attachment: name,
    });
  }

  // The register of a name on a record, as the record reads now: `{ digest, type, length, encoding? }`, null where
  // the record names none — ALX_ERR_ATTACHMENT_INVALID where it names something that is no register.
  async #entry(id, name) {
    const data = await this.#storage.get(id);
    const held = data?.[FIELD];
    if (!isPlainObject(held)) return null;
    const entry = held[checkName(name)];
    if (entry === undefined || entry === null) return null;
    if (!isValidEntry(entry)) throw this.#invalid(id, name);
    return entry;
  }

  /** The register's field of a name: `_attachments/<name>` — a name checked. */
  field(name) {
    return `${FIELD}/${checkName(name)}`;
  }

  /**
   * What a `put` would store and write, made without storing or writing: `{ stored, entry, field }` — the bytes as
   * the store keeps them (compressed where the plugin was told to), the register and its field name. A follower of
   * `@alexify/syncom/shared` puts the blob into the shared store itself and forwards the register to the leader.
   */
  async prepare(name, bytes, { type = DEFAULT_TYPE } = {}) {
    checkName(name);
    if (typeof type !== 'string' || type.length === 0) {
      throw new ArgumentError('attachments.put(): type must be a media type');
    }
    const plain = checkBlobBytes(bytesOf(bytes), 'attachments.put()');
    const stored = this.#encoding === null ? plain : await compress(plain, this.#encoding);
    const digest = await hashBytes(stored);
    const entry = { digest, type, length: plain.length };
    if (this.#encoding !== null) entry.encoding = this.#encoding;
    return { stored, entry, field: this.field(name) };
  }

  /**
   * Keeps `bytes` under the record as `name`: the bytes in the engine's blobs store by their digest (compressed
   * where the plugin was told to), the name on the record. Answers `{ digest, type, length, encoding? }`.
   */
  async put(id, name, bytes, options) {
    const { stored, entry, field } = await this.prepare(name, bytes, options);
    // A sealed record takes none: the blobs store holds bytes the record's key does not cover.
    const row = this.#storage[SOURCE].row(id);
    if (row !== null && row.encrypted === true) {
      throw new SyncomError(`attachments.put(): record ${id} is sealed — its bytes would lie in the clear`, {
        code: 'ALX_ERR_ENCRYPTED',
        id,
      });
    }
    // In flight: a sweep meanwhile keeps the blob the register is about to name.
    this.#pending.set(entry.digest, (this.#pending.get(entry.digest) ?? 0) + 1);
    try {
      // A sweep that found these bytes unnamed is removing them now (it looked before this put was in flight): the
      // put waits for that removal and stores them after it — put first, the removal would take what the register names.
      // A removal that failed is the sweep's to tell: the bytes are stored all the same.
      await this.#removing.get(entry.digest)?.catch(() => {});
      await this.#blobs.put(entry.digest, stored);
      await this.#storage.update(id, { [field]: entry });
    } finally {
      const left = this.#pending.get(entry.digest) - 1;
      if (left === 0) this.#pending.delete(entry.digest);
      else this.#pending.set(entry.digest, left);
      // Ended under a sweep: marked in it, whatever its scan had read by then.
      for (const marked of this.#sweeps) marked.add(entry.digest);
    }
    this.#stats.puts++;
    const otel = this.#otel();
    if (otel.enabled) otel.recordBlob('put', 'ok', stored.length);
    return entry;
  }

  /**
   * Mark-and-sweep over the blobs store: every digest a live record's register names, a tag's copy names (`tags`, on by
   * default; the pending copies among them) or a put holds — in flight, or ended while the sweep ran — is kept, every
   * other blob the store held as the sweep began removed. Answers `{
   * blobs, marked, removed, pending }`; `dryRun` counts and removes nothing. The log is not marked: a `restore()` or
   * `applyPatches()` that brings a swept register back names bytes a peer may still hold (fetched on the read), else
   * `ALX_ERR_BLOB_NOT_FOUND`. The writer's alone: `ALX_ERR_READ_ONLY` on a follower, `ALX_ERR_CLOSED` after close.
   */
  async sweep({ dryRun = false, tags = true } = {}) {
    const seam = this.#storage[SOURCE];
    seam.guard('a sweep');
    const run = () => this.#sweep(seam, dryRun, tags);
    const { otel } = seam;
    if (!otel.enabled) return run();
    return traced(otel, 'syncom.attachments.sweep', {}, run, (result) => ({
      'syncom.attachments.blobs': result.blobs,
      'syncom.attachments.marked': result.marked,
      'syncom.attachments.removed': result.removed,
    }));
  }

  // Every digest a live record's register names and, with `tags`, a tag's copy names, added to `marked`.
  async #mark(seam, tags, marked) {
    // The live records, a page at a time: a row that is gone names nothing.
    const ids = seam.all();
    let page = [];
    const markPage = async () => {
      const found = await seam.loadMany(page);
      for (const data of found.values()) markOf(data, marked);
      page = [];
    };
    for (let i = 0; i < ids.length; i++) {
      const row = seam.row(ids[i]);
      if (row === null || row.gone === true) continue;
      page.push(ids[i]);
      if (page.length >= SWEEP_PAGE) await markPage();
    }
    if (page.length > 0) await markPage();
    if (!tags) return;
    // A tag's copies: the records as they were, their registers too (a sealed copy reads as none here).
    const names = [PENDING_TAG];
    const text = await this.#db.kv.get('', TAGS_FILE);
    if (text !== null) {
      let parsed = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        // Unreadable tags are none: nothing of them to keep.
      }
      const held = Array.isArray(parsed?.tags) ? parsed.tags : [];
      for (let i = 0; i < held.length; i++) {
        if (typeof held[i]?.name === 'string') names.push(held[i].name);
      }
    }
    for (let i = 0; i < names.length; i++) {
      const copied = await this.#db.copies.ids(names[i]);
      for (let k = 0; k < copied.length; k++) {
        const raw = await this.#db.copies.get(names[i], copied[k]);
        if (raw === null) continue;
        let stored = null;
        try {
          stored = JSON.parse(raw);
        } catch {
          // A copy that does not read names nothing.
        }
        if (stored !== null && stored.encrypted !== true) markOf(stored.data, marked);
      }
    }
  }

  // The store is listed FIRST and the records read after it: a blob a put stores from here on is no candidate, and
  // a register that lands before its record is read is marked by the scan. What the scan cannot see is a put that
  // ends once its record was read — it marks its digest itself, the marks being in `#sweeps` — and one still in
  // flight as its blob is reached, asked of `#pending` there and then. (Marks taken first and the list last, a put
  // that began and landed in between was listed, unmarked, in flight no more — and its blob removed under the
  // register that named it.)
  async #sweep(seam, dryRun, tags) {
    const started = Date.now();
    const marked = new Set();
    this.#sweeps.add(marked);
    try {
      const digests = await this.#blobs.list();
      await this.#mark(seam, tags, marked);
      let removed = 0;
      for (let i = 0; i < digests.length; i++) {
        const digest = digests[i];
        if (marked.has(digest) || this.#pending.has(digest)) continue;
        removed++;
        if (dryRun) continue;
        // In flight under its digest until it is done: a put of these bytes that begins meanwhile waits for it.
        const removal = this.#blobs.remove(digest);
        this.#removing.set(digest, removal);
        try {
          await removal;
        } finally {
          this.#removing.delete(digest);
        }
      }
      for (const digest of this.#pending.keys()) marked.add(digest);
      const result = { blobs: digests.length, marked: marked.size, removed, pending: this.#pending.size };
      this.#stats.sweeps++;
      this.#logger.info({ event: 'attachments.sweep', ...result, dryRun, ms: Date.now() - started });
      return result;
    } finally {
      this.#sweeps.delete(marked);
    }
  }

  /**
   * The attachment named: `{ bytes, type, length, digest, encoding? }`, or null where the record names none. Bytes this
   * node lacks are asked of the peers it dials (`fetch: false` to skip); none has them, `ALX_ERR_BLOB_NOT_FOUND`. The
   * bytes are what the register says or ALX_ERR_BLOB_MISMATCH: a plain blob of another length (`reason: 'length'`), a
   * compressed one that inflates past `length` (`'inflated'`, the inflating stopped there) or to another length.
   */
  async get(id, name, { fetch = true } = {}) {
    const entry = await this.#entry(id, name);
    if (entry === null) return null;
    let stored = await this.#blobs.get(entry.digest);
    if (stored === null) {
      if (fetch !== true) throw this.#missing(id, name, entry.digest);
      stored = await this.#fetch(entry.digest, id, name);
      this.#stats.fetched++;
    }
    const bytes = entry.encoding === undefined ? stored : await inflate(stored, entry.encoding, entry.length);
    if (bytes === null) throw this.#mismatch(id, name, entry.digest, 'inflated');
    if (bytes.length !== entry.length) throw this.#mismatch(id, name, entry.digest, 'length');
    this.#stats.gets++;
    const otel = this.#otel();
    if (otel.enabled) otel.recordBlob('get', 'ok', bytes.length);
    const out = { bytes, type: entry.type, length: entry.length, digest: entry.digest };
    if (entry.encoding !== undefined) out.encoding = entry.encoding;
    return out;
  }

  /** Whether this node holds the bytes of the attachment named (not whether the record names it). */
  async has(id, name) {
    const entry = await this.#entry(id, name);
    return entry === null ? false : this.#blobs.has(entry.digest);
  }

  /** The record's attachments: `[{ name, digest, type, length, encoding? }]`, by name; a register that is none is left out, warned once. */
  async list(id) {
    const data = await this.#storage.get(id);
    const held = data?.[FIELD];
    const out = [];
    if (!isPlainObject(held)) return out;
    const names = Object.keys(held);
    names.sort();
    for (let i = 0; i < names.length; i++) {
      const entry = held[names[i]];
      if (isValidEntry(entry)) out.push({ name: names[i], ...entry });
      else if (entry !== null && entry !== undefined) {
        const key = `${id}/${names[i]}`;
        if (!this.#warned.has(key)) {
          this.#warned.add(key);
          this.#logger.warn({ event: 'attachments.register.invalid', id, name: names[i] });
        }
      }
    }
    return out;
  }

  /** Takes the name off the record (an `unset`: replicated); the bytes stay in the store. */
  async remove(id, name) {
    await this.#storage.unset(id, [this.field(name)]);
  }

  #mismatch(id, name, digest, reason) {
    this.#stats.mismatches++;
    this.#otel().recordBlob('get', 'mismatch', 0);
    return new SyncomError(
      `The bytes of attachment ${name} of ${id} (${digest}) are not what the register says (${reason})`,
      { code: 'ALX_ERR_BLOB_MISMATCH', id, attachment: name, digest, reason },
    );
  }

  #missing(id, name, digest) {
    this.#stats.missing++;
    this.#otel().recordBlob('get', 'missing', 0);
    return new SyncomError(`The bytes of attachment ${name} of ${id} (${digest}) are not here`, {
      code: 'ALX_ERR_BLOB_NOT_FOUND',
      id,
      attachment: name,
      digest,
    });
  }

  // The bytes asked of the peers, through the sync plugin where it runs: checked by digest and kept there (once —
  // `fetchBytes` puts them into this node's store; a store that refuses is its warning), answered here.
  async #fetch(digest, id, name) {
    let sync = null;
    try {
      sync = this.#storage.sync;
    } catch {
      // No sync plugin: nobody to ask.
    }
    if (sync === null || typeof sync.fetchBytes !== 'function') throw this.#missing(id, name, digest);
    try {
      // Named: a host serves a blob to a peer that names a record in its scopes holding the digest.
      return await sync.fetchBytes(digest, { id, name });
    } catch (error) {
      if (error?.code !== 'ALX_ERR_BLOB_NOT_FOUND') throw error;
      throw this.#missing(id, name, digest);
    }
  }
}

/** The plugin: `db.attachments`. `compression` is `'gzip'`, `'deflate'` or none. */
module.exports = { FIELD, attachments, Attachments };
