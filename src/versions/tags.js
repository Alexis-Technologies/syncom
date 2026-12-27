'use strict';

// Named versions of the whole storage, kept on this node alone. A tag
// names the log position it was taken at and keeps the record files as
// they were then, copy-on-write: the first change of a record after the
// newest tag copies the file into that tag first. Reading a record at a
// tag walks the tags from it to the newest for a copy and falls through to
// the record as it is — a record unchanged since the tag is its own copy —
// and the tag's own catalog, taken with it, says what existed then. A copy
// lands in the newest tag only: had the record changed between two tags, the
// older one took its copy when it was the newest. Tags do not replicate.
//
// Layout, in the engine's stores (the files engine: under `<path>/`):
//   tags.json                      { format: 1, tags: [{ name, eventId, seq, ts, vector, createdAt }] }, oldest first — kv, root
//   tags/<name>/index/catalog.json the catalog as of the tag (src/catalog.js), stamp = eventId — a kv namespace of its own
//   tags/<name>/data/<sid>.json    a record's file as it was at the tag, copied before its first change — `copies`, by tag
//
// An open reads tags.json and the newest tag — the one the write path
// copies into; an older tag's catalog, and the sids of its copies, are read
// when the tag is first read, once (`#catalog`, `#copies`), so an open
// costs one catalog however many tags there are. A tag whose catalog
// cannot be read is dropped then — the newest at open — with a warning.
//
// Order of writes: a tag's catalog, then tags.json, then the registration
// here; an untag moves the copies the older tag needs, then rewrites
// tags.json, then removes the files. A `tags/<name>` left without its line
// in tags.json — a crash in between — is unknown to every reader and is
// emptied when a tag of that name is taken again (fsi lists files, not
// directories, so an open cannot find it).

const { SyncomError, ArgumentError } = require('../errors.js');
const { isRecordSid } = require('../shape.js');

const FILE = 'tags.json';
// Where an unreadable tags.json is kept for a repair by hand, and where the
// copies made while it was unreadable wait (`.pending` is no sid, so
// no tag can be named so).
const CORRUPT_FILE = 'tags.corrupt.json';
const PENDING = '.pending';
const FORMAT = 1;

const isTag = (value) =>
  value !== null &&
  typeof value === 'object' &&
  typeof value.name === 'string' &&
  typeof value.eventId === 'string' &&
  Number.isInteger(value.seq) &&
  typeof value.ts === 'number' &&
  value.vector !== null &&
  typeof value.vector === 'object' &&
  typeof value.createdAt === 'number';

const info = ({ name, eventId, seq, ts, vector, createdAt }) => ({
  name,
  eventId,
  seq,
  ts,
  vector: { ...vector },
  createdAt,
});

const notFound = (name, rest = '') =>
  new SyncomError(`Tag ${name} not found${rest}`, { code: 'ALX_ERR_TAG_NOT_FOUND', tag: name });

class Tags {
  #db;
  #logger;
  #catalogOf;
  #tags = [];
  #byName = new Map();
  // tags.json could not be read: the storage runs without tags, the file is
  // kept aside, take() refuses, and the copy-on-write seam keeps every
  // changed record's file under tags/.pending for the tag a repair brings back.
  #isCorrupt = false;
  #pending = new Set();

  // `catalogOf(name)` builds a Catalog over the tag's own namespace
  // (`tags/<name>/index`) — one per tag, under the storage's own entity
  // definitions; `db` is the engine's database: tags.json and the corrupt
  // copy in its root kv namespace, the copies in its `copies` store (the
  // tag's name; `.pending` while tags.json is unreadable).
  constructor({ db, logger, catalogOf }) {
    this.#db = db;
    this.#logger = logger;
    this.#catalogOf = catalogOf;
  }

  get size() {
    return this.#tags.length;
  }

  /** Whether tags.json could not be read at open: no tags, `take()` refused until it is repaired. */
  get corrupt() {
    return this.#isCorrupt;
  }

  /** The tags, oldest first — copies. */
  list() {
    const tags = [];
    for (let i = 0; i < this.#tags.length; i++) tags.push(info(this.#tags[i]));
    return tags;
  }

  has(name) {
    return this.#byName.has(name);
  }

  info(name) {
    return info(this.#tag(name));
  }

  #tag(name) {
    const tag = this.#byName.get(name);
    if (tag === undefined) throw notFound(name);
    return tag;
  }

  // Reads tags.json, and the newest tag (its catalog and copies: the write
  // path copies into it, and the pending copies go to it). A tags.json that
  // cannot be read does not stop the open: the tags are auxiliary (the
  // records, the log and the catalog are whole), and their names cannot be
  // listed back from the disk — fsi lists files, not directories — so the
  // file is kept aside for a repair by hand, and nothing here overwrites it.
  async load() {
    const text = await this.#db.kv.get('', FILE);
    let parsed = null;
    if (text !== null) {
      try {
        parsed = JSON.parse(text);
      } catch (error) {
        return this.#unreadable(text, error);
      }
      if (!parsed || parsed.format !== FORMAT || !Array.isArray(parsed.tags)) return this.#unreadable(text, null);
    }
    const lines = parsed?.tags ?? [];
    for (const raw of lines) {
      if (!isTag(raw) || this.#byName.has(raw.name)) continue;
      // The name is a path segment under tags/: the sid form `tag()`
      // takes, or the line is dropped — a file is a second way in.
      if (!isRecordSid(raw.name)) {
        this.#logger?.warn({ event: 'tags.dropped', name: raw.name, reason: 'name' });
        continue;
      }
      const tag = { ...info(raw), catalog: null, copied: null, loading: null, listing: null };
      this.#tags.push(tag);
      this.#byName.set(tag.name, tag);
    }
    // The newest tag now, or the next one when its catalog is gone.
    while (this.#tags.length > 0) {
      const newest = this.#tags[this.#tags.length - 1];
      try {
        await this.#catalog(newest);
        await this.#copies(newest);
        break;
      } catch (error) {
        if (error.code !== 'ALX_ERR_TAG_NOT_FOUND') throw error;
      }
    }
    await this.#adoptPending();
    if (this.#tags.length !== lines.length) await this.#save();
  }

  // A tag's catalog, read once, at its first use; a tag whose catalog
  // cannot be read is dropped — the line out of tags.json, a warning — and
  // the reader is told ALX_ERR_TAG_NOT_FOUND. Concurrent first readers share the one load.
  #catalog(tag) {
    if (tag.catalog !== null) return Promise.resolve(tag.catalog);
    return (tag.loading ??= this.#loadCatalog(tag));
  }

  async #loadCatalog(tag) {
    const catalog = this.#catalogOf(tag.name);
    if ((await catalog.load({ strict: false })) === null) {
      // Dropped as an untag drops: what the older tag needs of its copies
      // moves there (it was the newest then, and reads the write path from
      // now on), the rest go with the line.
      this.#logger?.warn({ event: 'tags.dropped', name: tag.name, reason: 'catalog' });
      const index = this.#tags.indexOf(tag);
      const older = index > 0 ? this.#tags[index - 1] : null;
      this.#forget(tag);
      if (older !== null) {
        try {
          await this.#moveDown(tag, older);
        } catch (error) {
          if (error.code !== 'ALX_ERR_TAG_NOT_FOUND') throw error;
        }
      }
      await this.#save();
      await this.#erase(tag.name);
      throw notFound(tag.name, ': its catalog could not be read, and the tag is dropped');
    }
    tag.catalog = catalog;
    return catalog;
  }

  // A copy `tag` holds is the state at `older` too when the record did not
  // change between them — `older` has no copy of its own then and existed to
  // have one — so it moves there. Reads `older` when it was not yet.
  async #moveDown(tag, older) {
    const read = await Promise.all([this.#copies(tag), this.#catalog(older), this.#copies(older)]);
    const copied = read[0];
    const catalog = read[1];
    const held = read[2];
    for (const sid of copied) {
      const row = catalog.row(sid);
      if (row === null || row.gone || held.has(sid)) continue;
      await this.#db.copies.put(older.name, sid, await this.#db.copies.get(tag.name, sid));
      held.add(sid);
    }
  }

  // The sids a tag holds a copy of, listed once, at the first read that walks through it.
  #copies(tag) {
    if (tag.copied !== null) return Promise.resolve(tag.copied);
    return (tag.listing ??= this.#loadCopies(tag));
  }

  async #loadCopies(tag) {
    const copied = new Set();
    for (const sid of await this.#db.copies.sids(tag.name)) copied.add(sid);
    tag.copied = copied;
    return copied;
  }

  #forget(tag) {
    const index = this.#tags.indexOf(tag);
    if (index !== -1) this.#tags.splice(index, 1);
    this.#byName.delete(tag.name);
  }

  /** Reads the tag's catalog if it is not read yet — ahead of `hasAt`, `rowAt`, `catalogOf`. Rejects with `ALX_ERR_TAG_NOT_FOUND`. */
  async ensure(name) {
    await this.#catalog(this.#tag(name));
  }

  async #unreadable(text, cause) {
    this.#isCorrupt = true;
    const event = { event: 'tags.unreadable', file: FILE, kept: CORRUPT_FILE };
    if (cause !== null) event.err = cause;
    this.#logger?.error?.(event);
    if (text !== null) await this.#db.kv.put('', CORRUPT_FILE, text);
    for (const sid of await this.#db.copies.sids(PENDING)) this.#pending.add(sid);
  }

  // Copies kept aside while tags.json was unreadable: each goes to the
  // newest tag when it holds the record live and has no copy of it yet —
  // the state before the record's first change after the tag, as
  // copyBefore would have kept it — and goes away otherwise.
  async #adoptPending() {
    const sids = await this.#db.copies.sids(PENDING);
    const newest = this.#tags[this.#tags.length - 1];
    for (const sid of sids) {
      const row = newest === undefined ? null : newest.catalog.row(sid);
      if (row !== null && !row.gone && !newest.copied.has(sid)) {
        await this.#db.copies.put(newest.name, sid, await this.#db.copies.get(PENDING, sid));
        newest.copied.add(sid);
      }
      await this.#db.copies.remove(PENDING, sid);
    }
  }

  // While tags.json is unreadable: the file as it is, kept aside once per
  // record, for the newest tag of a repaired file.
  async #keepAside(sid, file) {
    if (this.#pending.has(sid)) return null;
    const text = await file();
    if (text === null) return null;
    return { copy: [PENDING, sid, text], done: () => void this.#pending.add(sid) };
  }

  async #save() {
    const text = JSON.stringify({ format: FORMAT, tags: this.list() });
    await this.#db.kv.put('', FILE, text, { atomic: true });
  }

  // Every copy and every file of a tag's catalog namespace; the directories stay (fsi has no rmdir).
  async #erase(name) {
    await this.#db.copies.drop(name);
    const index = `tags/${name}/index`;
    for (const file of await this.#db.kv.list(index)) await this.#db.kv.remove(index, file);
  }

  /**
   * Takes a tag: the catalog's rows as they are now become the tag's
   * catalog, saved under the log position; then the tag is written to
   * tags.json and known here. Called inside the mutation queue, so no write
   * lands between the rows and the position.
   */
  async take(name, { eventId, seq, ts, vector, rows }) {
    if (this.#isCorrupt) {
      const message = `${FILE} is unreadable; repair or remove it (a copy is in ${CORRUPT_FILE}) before taking a tag`;
      throw new SyncomError(message, { code: 'ALX_ERR_CORRUPT', file: FILE });
    }
    if (this.#byName.has(name)) throw new SyncomError(`Tag ${name} exists`, { code: 'ALX_ERR_TAG_EXISTS', tag: name });
    // Whatever a crash left under this name goes first: a stale copy would
    // read as this tag's.
    await this.#erase(name);
    const tag = {
      name,
      eventId,
      seq,
      ts,
      vector: { ...vector },
      createdAt: Date.now(),
      catalog: this.#catalogOf(name),
      copied: new Set(),
      loading: null,
      listing: null,
    };
    tag.catalog.adopt(rows);
    await tag.catalog.save(eventId);
    this.#tags.push(tag);
    this.#byName.set(name, tag);
    try {
      await this.#save();
    } catch (error) {
      this.#forget(tag);
      throw error;
    }
    return info(tag);
  }

  /**
   * Drops a tag: what the next older tag needs of its copies moves there
   * (`#moveDown`; the older tag is read here when it was not yet — the
   * newest after this drop, it serves the write path from now on), the
   * rest go.
   */
  async drop(name) {
    const tag = this.#tag(name);
    const index = this.#tags.indexOf(tag);
    const older = index > 0 ? this.#tags[index - 1] : null;
    if (older !== null) await this.#moveDown(tag, older);
    this.#forget(tag);
    await this.#save();
    await this.#erase(name);
  }

  /**
   * Before a record's file changes: when the newest tag has no copy of it
   * yet and the record existed at the tag, the file as it is — `file()`,
   * null when there is none — goes into the tag, in the write set that
   * changes the file, ahead of it: `{ copy: [tag, sid, text], done }`, and
   * `done()` marks the copy once the set is down (a set that fails leaves
   * the record unchanged and the copy still to make); null when there is
   * nothing to keep. A record held since the tag (a write whose file
   * failed) still has the tag's state on disk: nothing landed on the file
   * after the tag, or the copy would be here.
   */
  async copyBefore(sid, file) {
    if (this.#isCorrupt) return this.#keepAside(sid, file);
    const tag = this.#tags[this.#tags.length - 1];
    if (tag === undefined) return null;
    // The newest tag is read at open, at take() and at the drop that made
    // it the newest: these resolve at once.
    const read = await Promise.all([this.#catalog(tag), this.#copies(tag)]);
    const catalog = read[0];
    const copied = read[1];
    if (copied.has(sid)) return null;
    const row = catalog.row(sid);
    if (row === null || row.gone) return null;
    const text = await file();
    if (text === null) return null;
    return { copy: [tag.name, sid, text], done: () => void copied.add(sid) };
  }

  /** Whether `sid` was a live record at the tag — encrypted ones included. After `ensure(name)`. */
  hasAt(name, sid) {
    const row = this.catalogOf(name).row(sid);
    return row !== null && !row.gone;
  }

  /** The tag's catalog row of `sid`, or null. After `ensure(name)`. */
  rowAt(name, sid) {
    return this.catalogOf(name).row(sid);
  }

  /**
   * The record `sid` as it was at the tag: `{ exists: false }` when it was
   * not there, else `raw` — the file's text from the first tag that holds a
   * copy, from this one on, or `null` for a record unchanged since (read it
   * as it is).
   */
  async readAt(name, sid) {
    const tag = this.#tag(name);
    const catalog = await this.#catalog(tag);
    const row = catalog.row(sid);
    if (row === null || row.gone) return { exists: false, raw: null };
    for (let i = this.#tags.indexOf(tag); i < this.#tags.length; i++) {
      const holder = this.#tags[i];
      const copied = await this.#copies(holder);
      if (copied.has(sid)) return { exists: true, raw: await this.#db.copies.get(holder.name, sid) };
    }
    return { exists: true, raw: null };
  }

  /**
   * A purge reaches the tags: every copy of each of `sids` goes — one kept aside too —
   * and every tag's catalog forgets the rows, saved once per tag; a purge reads every tag.
   */
  async scrub(sids) {
    for (let i = 0; i < sids.length; i++) {
      if (!this.#pending.has(sids[i])) continue;
      await this.#db.copies.remove(PENDING, sids[i]);
      this.#pending.delete(sids[i]);
    }
    // A copy: a tag whose catalog cannot be read is dropped from the list as the loop goes.
    const tags = this.#tags.slice();
    for (const tag of tags) {
      let copied = null;
      let catalog = null;
      try {
        const read = await Promise.all([this.#copies(tag), this.#catalog(tag)]);
        copied = read[0];
        catalog = read[1];
      } catch (error) {
        // A tag dropped for its catalog has nothing to forget; its copies went with it.
        if (error.code !== 'ALX_ERR_TAG_NOT_FOUND') throw error;
        continue;
      }
      let hasForgotten = false;
      for (let i = 0; i < sids.length; i++) {
        const sid = sids[i];
        if (copied.has(sid)) {
          await this.#db.copies.remove(tag.name, sid);
          copied.delete(sid);
        }
        if (catalog.row(sid) !== null) {
          catalog.put(sid, null);
          hasForgotten = true;
        }
      }
      if (hasForgotten) await catalog.save(tag.eventId);
    }
  }

  /** The tag's catalog — what a view at the tag reads through. After `ensure(name)`. */
  catalogOf(name) {
    const tag = this.#tag(name);
    if (tag.catalog === null) throw new ArgumentError(`Tag ${name}: ensure() first — its catalog is not read yet`);
    return tag.catalog;
  }
}

module.exports = { Tags };
