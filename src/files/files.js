'use strict';

// The files engine (`filesEngine(fsi)`, a root export): the engine contract of
// src/engine.js over an fsi — "a directory and a file name" — which is what
// every database was until the engines: a kv namespace is a directory under
// the path and a key a file in it, a record is `data/<sid>.json`, its pieces
// `data/<sid>~<n>.json`, a tag's copies `tags/<tag>/data/<sid>.json` — every
// name laid down as a file of its own (`fileName` below: a capital marked); the op log keeps its journals and segments
// under `log/` (src/files/journal.js). `createDatabase({ fsi })` opens through
// this engine, so node:fs, OPFS, the IndexedDB file store, memory, `layered`
// and `atRest` keep working as they are. Requires backend.js, engine.js, layout.js, write-set.js, shape.js, errors.js,
// journal.js, blobs/door.js and crypto/pem.js only.

const { checkFsi, withSync } = require('../backend.js');
const { capabilitiesOf, checkKvKey, isKvKey, isKvNamespace, unreadableRecord } = require('../engine.js');
const { checkDigest, checkBlobBytes, MAX_STORED_BYTES } = require('../blobs/door.js');
const { toBase64, fromBase64 } = require('../crypto/pem.js');
const { DIRS, tagDirs } = require('../layout.js');
const { checkWriteSet } = require('../write-set.js');
const { isRecordSid } = require('../shape.js');
const { SyncomError, ArgumentError } = require('../errors.js');
const { createJournalStore, isAbsent } = require('./journal.js');

const DATA = 'data';
const TAGS = 'tags';
const TAGS_FILE = 'tags.json';
const RECORD = '.json';
// Records of a write set written side by side, this many at a time (a file system's parallelism, bounded).
const WRITES_AT_ONCE = 8;

// The directories a database writes under its path (src/layout.js DIRS),
// besides a tag's two; `remove(path)` empties them (fsi lists files, not
// directories, and no backend has rmdir, so the empty directories stay).

// A name as a file of its own on every file system. The defaults of macOS and Windows fold case — `Abc` and `abc` are
// one file there, and one record's write was the other's — Windows keeps `con`, `nul`, `com1`… for devices (with any
// extension), drops a trailing dot or space and refuses `<>:"|?*`. A name is laid down lowercase, `^` doubled and those
// seven as `^%` with two hex digits; where it held a capital, names a device or ends in a dot or a space, `^` follows
// with the capitals' places as a bitmap in base 32 (digits and lowercase letters): `Abc` is `abc^1`, `con` is `con^`.
// A plain name (lowercase, none of the above) is itself, so every file the core names reads as it always did, and
// the bitmap keeps a record sid's file within 155 characters (128 + 1 + 26) where a mark per capital would double it.
// Past ASCII a name is as given: a file system's folding of other scripts is its own.
const BITMAP = '0123456789abcdefghijklmnopqrstuv';
const ESCAPES = {
  __proto__: null,
  '^': '^^',
  '<': '^%3c',
  '>': '^%3e',
  ':': '^%3a',
  '"': '^%22',
  '|': '^%7c',
  '?': '^%3f',
  '*': '^%2a',
};
const DEVICE = /^(?:con|prn|aux|nul|com\d|lpt\d|conin\$|conout\$)(?:\.|$)/;
const MARKED_END = /[. ]$/;
const TRAILING_ZEROS = /0+$/;
const SPELLING = /^((?:[^^]|\^\^|\^%[0-9a-f]{2})*)(?:\^([0-9a-v]*))?$/;
const ESCAPE = /\^(\^|%([0-9a-f]{2}))/g;
const unescape = (all, caret, hex) => (hex === undefined ? '^' : String.fromCharCode(Number.parseInt(hex, 16)));

const fileName = (name) => {
  let body = '';
  let bits = '';
  let group = 0;
  for (let i = 0; i < name.length; i++) {
    const char = name[i];
    const isCapital = char >= 'A' && char <= 'Z';
    if (isCapital) group |= 1 << (i % 5);
    body += isCapital ? char.toLowerCase() : (ESCAPES[char] ?? char);
    if (i % 5 === 4 || i === name.length - 1) {
      bits += BITMAP[group];
      group = 0;
    }
  }
  const capitals = bits.replace(TRAILING_ZEROS, '');
  const isMarked = capitals !== '' || MARKED_END.test(name) || DEVICE.test(body);
  return isMarked ? `${body}^${capitals}` : body;
};

// The name a file was laid down for, or null for a file no name lays down (only a canonical spelling reads back).
const nameOf = (file) => {
  const spelled = SPELLING.exec(file);
  if (spelled === null) return null;
  const body = spelled[1].replace(ESCAPE, unescape);
  const bits = spelled[2] ?? '';
  let name = '';
  for (let i = 0; i < body.length; i++) {
    const isCapital = ((BITMAP.indexOf(bits[(i / 5) | 0] ?? '0') >> (i % 5)) & 1) === 1;
    name += isCapital ? body[i].toUpperCase() : body[i];
  }
  return fileName(name) === file ? name : null;
};

// A piece (`<sid>~<n>.json`, a sid holds no `~`): its record's sid laid down as a file name is, the rest as it is.
const pieceFile = (piece) => {
  const cut = piece.lastIndexOf('~');
  return cut === -1 ? fileName(piece) : `${fileName(piece.slice(0, cut))}${piece.slice(cut)}`;
};

// A name that becomes a file's: checked before it reaches the backend (src/engine.js isKvKey).
const named = (value, what) => {
  if (!isKvKey(value)) throw new ArgumentError(`filesEngine: ${JSON.stringify(value)} is not a ${what}`);
  return value;
};

const unreadable = (sid, cause) => unreadableRecord(SyncomError, sid, cause);

// A directory under `path`, each name of the namespace laid down as a file name is: the path itself for the root.
const dirOf = (path, ns) => {
  if (ns === '') return path;
  const parts = ns.split('/');
  let dir = path;
  for (let i = 0; i < parts.length; i++) dir += `/${fileName(parts[i])}`;
  return dir;
};
const BLOBS = 'blobs';

// The tag names a database holds, read from tags.json (null when unreadable).
// A file's text, or null where there is none: one read, not an `exists` and a read.
const readOrNull = async (fsi, dir, name) => {
  try {
    return await fsi.read(dir, name);
  } catch (error) {
    if (isAbsent(error)) return null;
    throw error;
  }
};

const tagNames = async (fsi, path) => {
  const text = await readOrNull(fsi, path, TAGS_FILE);
  if (text === null) return [];
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const names = [];
  const tags = parsed !== null && typeof parsed === 'object' && Array.isArray(parsed.tags) ? parsed.tags : [];
  for (let i = 0; i < tags.length; i++) {
    const tag = tags[i];
    // A name that is no kv key (a `/`, a `..`) would name a directory outside the path: not a tag's.
    const isTagName = tag !== null && typeof tag === 'object' && typeof tag.name === 'string' && isKvKey(tag.name);
    if (isTagName) names.push(tag.name);
  }
  return names;
};

// Every file of a directory removed; an absent directory is nothing.
const emptyDir = async (fsi, dir, keep = null) => {
  let names = [];
  try {
    names = await fsi.list(dir);
  } catch (error) {
    // A directory that is not there holds nothing; any other failure to list it is a sweep cut short, said so.
    if (isAbsent(error)) return;
    throw error;
  }
  for (let i = 0; i < names.length; i++) {
    if (names[i] !== keep) await fsi.remove(dir, names[i]);
  }
};

const openDb = (fsi, path, capabilities, logger) => {
  const data = `${path}/${DATA}`;
  // The op log's medium: the journals and segments under log/ (src/log.js owns the log).
  const log = createJournalStore(fsi, `${path}/log`, { logger });
  const copiesDir = (tag) => dirOf(path, `${TAGS}/${named(tag, 'tag')}/${DATA}`);
  const recordFile = (sid) => `${fileName(sid)}${RECORD}`;

  // A namespace and a key become a directory and a file: checked first.
  const where = (ns, key) => {
    checkKvKey(ns, key, 'filesEngine');
    return dirOf(path, ns);
  };
  const kv = {
    get: async (ns, key) => readOrNull(fsi, where(ns, key), fileName(key)),
    has: async (ns, key) => fsi.exists(where(ns, key), fileName(key)),
    async list(ns) {
      if (!isKvNamespace(ns)) throw new ArgumentError(`filesEngine: ${JSON.stringify(ns)} is not a namespace`);
      const files = await fsi.list(dirOf(path, ns));
      const keys = [];
      for (let i = 0; i < files.length; i++) {
        const key = nameOf(files[i]);
        if (key !== null) keys.push(key);
      }
      return keys;
    },
    put: async (ns, key, value, options) => fsi.write(where(ns, key), fileName(key), value, options),
    remove: async (ns, key) => fsi.remove(where(ns, key), fileName(key)),
  };
  if (typeof fsi.create === 'function') {
    kv.create = async (ns, key, value) => fsi.create(where(ns, key), fileName(key), value);
  }

  const records = {
    /** The stored record — `{ data, meta, encrypted, timestamp, block, gen? }` — or null; a file that does not parse is ALX_ERR_INTEGRITY. */
    async get(sid) {
      const text = await records.raw(sid);
      if (text === null) return null;
      let stored = null;
      try {
        stored = JSON.parse(text);
      } catch (cause) {
        throw unreadable(sid, cause);
      }
      // A file that parses to anything but an object is as unreadable as one that does not parse.
      if (stored === null || typeof stored !== 'object' || Array.isArray(stored)) throw unreadable(sid, null);
      return stored;
    },
    /** The record's text as the medium holds it, or null. */
    async raw(sid) {
      return readOrNull(fsi, data, recordFile(sid));
    },
    has: (sid) => fsi.exists(data, recordFile(sid)),
    async getMany(sids) {
      const found = new Map();
      for (let i = 0; i < sids.length; i++) {
        const stored = await records.get(sids[i]);
        if (stored !== null) found.set(sids[i], stored);
      }
      return found;
    },
    /** Every record sid the medium holds — tombstones included — in sid order, after `after`, at most `limit`. */
    async sids({ after = null, limit = Infinity } = {}) {
      // The backend lists in its own order (a hash on ext4, `a-b.json` before
      // `a.json` by name): every sid first, sorted, then the page.
      const names = await fsi.list(data);
      const all = [];
      for (let i = 0; i < names.length; i++) {
        const name = names[i];
        if (!name.endsWith(RECORD)) continue;
        const sid = nameOf(name.slice(0, -RECORD.length));
        // A record's file, never one of its pieces (`<sid>~<n>.json`).
        if (sid !== null && isRecordSid(sid)) all.push(sid);
      }
      all.sort();
      const sids = [];
      for (let i = 0; i < all.length && sids.length < limit; i++) {
        if (after === null || all[i] > after) sids.push(all[i]);
      }
      return sids;
    },
  };

  const pieces = {
    /** A piece's text by the name the record's meta holds (`<sid>~<n>.json`), or null. */
    async get(sid, name) {
      return readOrNull(fsi, data, pieceFile(named(name, 'piece')));
    },
    /** The pieces named, by name — the absent left out. */
    async getMany(sid, names) {
      const found = new Map();
      for (let i = 0; i < names.length; i++) {
        const text = await readOrNull(fsi, data, pieceFile(named(names[i], 'piece')));
        if (text !== null) found.set(names[i], text);
      }
      return found;
    },
    /** A piece its record no longer names, removed — after the record's file (src/entries.js). */
    remove: async (sid, name) => fsi.remove(data, pieceFile(named(name, 'piece'))),
  };

  // Attachments' bytes by digest, as base64 text under blobs/: an fsi carries text. The digest is checked first —
  // it is a file name here, and a register a peer wrote names it.
  const blobsDir = `${path}/${BLOBS}`;
  const blobs = {
    async get(digest) {
      const text = await readOrNull(fsi, blobsDir, checkDigest(digest, 'blobs.get'));
      return text === null ? null : fromBase64(text);
    },
    has: async (digest) => fsi.exists(blobsDir, checkDigest(digest, 'blobs.has')),
    async list() {
      const digests = await fsi.list(blobsDir);
      digests.sort();
      return digests;
    },
    // Whole or not at all: a blob cut short under its digest answered `has()` for good, and nothing fetched it again.
    put: async (digest, bytes) => {
      const text = toBase64(checkBlobBytes(bytes, 'blobs.put', MAX_STORED_BYTES));
      await fsi.write(blobsDir, checkDigest(digest, 'blobs.put'), text, { atomic: true });
    },
    remove: async (digest) => fsi.remove(blobsDir, checkDigest(digest, 'blobs.remove')),
  };

  const copies = {
    async get(tag, sid) {
      return readOrNull(fsi, copiesDir(tag), recordFile(sid));
    },
    has: async (tag, sid) => fsi.exists(copiesDir(tag), recordFile(sid)),
    /** The sids a tag holds copies of, in sid order. */
    async sids(tag) {
      const names = await fsi.list(copiesDir(tag));
      const sids = [];
      for (let i = 0; i < names.length; i++) {
        const sid = names[i].endsWith(RECORD) ? nameOf(names[i].slice(0, -RECORD.length)) : null;
        if (sid !== null) sids.push(sid);
      }
      sids.sort();
      return sids;
    },
    put: async (tag, sid, text) => fsi.write(copiesDir(tag), recordFile(sid), text),
    remove: async (tag, sid) => fsi.remove(copiesDir(tag), recordFile(sid)),
    /** Every copy of the tag removed. */
    drop: async (tag) => emptyDir(fsi, copiesDir(tag)),
  };

  // One write set, in the order a crash is safest in: the kv puts first (a
  // chain block before the records it names), then a tag's copies, then each
  // record — the pieces it makes, its file, the pieces it drops — then the kv
  // removals. Not atomic: a file system has no transactions.
  const write = async (batch) => {
    checkWriteSet(batch, isRecordSid, 'filesEngine');
    const puts = batch.kv?.put;
    if (puts !== undefined) {
      for (let i = 0; i < puts.length; i++) {
        const put = puts[i];
        const ns = put[0];
        const key = put[1];
        const value = put[2];
        const options = put[3];
        await fsi.write(dirOf(path, ns), fileName(key), value, options);
      }
    }
    // A tag's copies before the records they keep the past of: a crash between leaves a copy, never a record without one.
    const copied = batch.copies?.put;
    if (copied !== undefined) {
      for (let i = 0; i < copied.length; i++) {
        await fsi.write(copiesDir(copied[i][0]), recordFile(copied[i][1]), copied[i][2]);
      }
    }
    // Each record in its own crash order — the pieces it makes, its file, the pieces it drops — and the records
    // a few at a time: the order between two records carries nothing, and a file system writes them side by side.
    const rows = batch.records;
    if (rows !== undefined) {
      const landRecord = async (row) => {
        const made = row.pieces?.put;
        if (made !== undefined) {
          for (let k = 0; k < made.length; k++) await fsi.write(data, pieceFile(made[k][0]), made[k][1]);
        }
        await fsi.write(
          data,
          recordFile(row.sid),
          typeof row.text === 'string' ? row.text : JSON.stringify(row.stored),
        );
        const dropped = row.pieces?.remove;
        if (dropped !== undefined) {
          for (let k = 0; k < dropped.length; k++) await fsi.remove(data, pieceFile(dropped[k]));
        }
      };
      for (let from = 0; from < rows.length; from += WRITES_AT_ONCE) {
        const pending = [];
        for (let i = from; i < rows.length && i < from + WRITES_AT_ONCE; i++) pending.push(landRecord(rows[i]));
        await Promise.all(pending);
      }
    }
    const removed = batch.remove;
    if (removed !== undefined) {
      for (let i = 0; i < removed.length; i++) await fsi.remove(data, recordFile(removed[i]));
    }
    const uncopied = batch.copies?.remove;
    if (uncopied !== undefined) {
      for (let i = 0; i < uncopied.length; i++) await fsi.remove(copiesDir(uncopied[i][0]), recordFile(uncopied[i][1]));
    }
    const removals = batch.kv?.remove;
    if (removals !== undefined) {
      for (let i = 0; i < removals.length; i++) await fsi.remove(dirOf(path, removals[i][0]), fileName(removals[i][1]));
    }
  };

  return Object.freeze({
    path,
    capabilities,
    fsi,
    kv,
    records,
    pieces,
    copies,
    log,
    blobs,
    write,
    // The database never closes a backend it was handed: two databases may share one. What the process holds for
    // this path alone (the journal's descriptor, src/fsi.js `forget`) is let go of.
    close: async () => {
      if (typeof fsi.forget === 'function') await fsi.forget(path);
    },
  });
};

// The backend a database opened with `durable` writes through: every write followed by the adapter's fsync, where
// it has one — said at debug level where it has none.
const durableOf = (fsi, logger) => {
  if (typeof fsi.sync === 'function') return withSync(fsi);
  logger?.debug({ event: 'durable.noop' });
  return fsi;
};

/**
 * `filesEngine(fsi)` — the engine over an fsi (the platform's by default
 * when the core builds it): `open(path, { durable })` is a database over the
 * directory — every write synced under `durable` (`withSync`, where the fsi
 * has `sync`; its `fsi` the wrapped one) — `remove(path)` empties every
 * directory of the layout, the tags' included, `branch.json` last (a removal
 * cut short leaves a directory `drop()` still takes). `engine.fsi` is the
 * backend, for what still speaks fsi.
 */
const filesEngine = (fsi) => {
  checkFsi(fsi, 'filesEngine(fsi)');
  const capabilities = capabilitiesOf({
    exclusiveCreate: typeof fsi.create === 'function',
    append: typeof fsi.append === 'function',
    blobs: true,
  });
  return Object.freeze({
    name: 'files',
    capabilities,
    fsi,
    open: async (path, { logger = null, durable = false } = {}) =>
      openDb(durable ? durableOf(fsi, logger) : fsi, path, capabilities, logger),
    async remove(path) {
      const dirs = [];
      for (let i = 0; i < DIRS.length; i++) dirs.push(DIRS[i]);
      const tags = await tagNames(fsi, path);
      if (tags !== null) {
        for (let i = 0; i < tags.length; i++) {
          const two = tagDirs(tags[i]);
          dirs.push(two[0], two[1]);
        }
      }
      for (let i = 0; i < dirs.length; i++) {
        const dir = dirs[i];
        await emptyDir(fsi, dirOf(path, dir), dir === '' ? 'branch.json' : null);
      }
      await fsi.remove(path, 'branch.json');
    },
  });
};

module.exports = { DIRS, filesEngine };
