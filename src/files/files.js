'use strict';

// The files engine (`filesEngine(fsi)`, a root export): the engine contract of
// src/engine.js over an fsi — "a directory and a file name" — which is what
// every database was until the engines: a kv namespace is a directory under
// the path and a key a file in it, a record is `data/<sid>.json`, its pieces
// `data/<sid>~<n>.json`, a tag's copies `tags/<tag>/data/<sid>.json` — every
// name laid down as a file of its own (`fileName` below: a capital marked); the op log keeps its journals and segments
// under `log/` (src/files/journal.js). `createDatabase({ fsi })` opens through
// this engine, so node:fs, OPFS, the IndexedDB file store, memory, `layered`
// and `atRest` keep working as they are. A record's `_id` is a counter of the
// database, laid in its file as the last member (`,"_id":7}`) and taken out
// again for `raw(sid)`; the counter is `^ids.json` in the root, written ahead
// of the records whose `_id`s it covers. A unique key's reservation is a file
// of the `uniques` namespace named by the SHA-256 of what it reserves (a value
// may be any text, a file name may not). Requires backend.js, engine.js,
// local-id.js, layout.js, write-set.js, shape.js, errors.js, journal.js,
// blobs/door.js, crypto/pem.js and crypto/digest.js only.

const { checkFsi, withSync } = require('../backend.js');
const { capabilitiesOf, checkKvKey, isKvKey, isKvNamespace, prefixRange, unreadableRecord } = require('../engine.js');
const { isCountedId } = require('../local-id.js');
const { checkDigest, checkBlobBytes, MAX_STORED_BYTES } = require('../blobs/door.js');
const { toBase64, fromBase64 } = require('../crypto/pem.js');
const { sha256 } = require('../crypto/digest.js');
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

// A record's `_id`: a counter of the database, laid in the record's file as its LAST member — JSON.parse keeps the
// last of a key, so the medium's wins over a stored object's own — and taken out again for `raw(sid)`, which answers
// the text as it was handed in. The counter is a file of the root no key is (`^` then a letter is no spelling
// `fileName` lays down: `kv.list('')` never lists it, a copy never carries it, a key never overwrites it), swept with
// the root: `{ "to": n }`, every `_id` up to `n` handed out or about to be. It is written ahead of the record files
// that carry the `_id`s it covers, IDS_BLOCK past what a write set needs — a file write per block of new records, not
// per record — so a crash leaves it at or past every `_id` on disk: a reopen counts on from `n + 1` (the rest of a
// block is skipped, never handed out twice). Where it is not there, or does not read, the record files say how far
// the count went (the highest `_id` in them).
const IDS_FILE = '^ids.json';
const IDS_BLOCK = 256;
const ID_KEY = '"_id":';

// A unique key's reservations: a file each in the `uniques` namespace — beside the core's own keys of it
// (`keys.json`), which are no reservation — named by the 64 hex digits of the SHA-256 of `[entity, key, value]`'s
// JSON, its text `{ entity, key, value, sid }`; written whole (`atomic`), so a file is the reservation or nothing.
const UNIQUES = 'uniques';
const RESERVATION = /^[0-9a-f]{64}$/;
// The directories whose files are written in place, never through a temporary one (src/layout.js): the records'
// and their copies a tag waits for — what a sweep of temporary files leaves unread.
const WRITTEN_IN_PLACE = new Set(['data', 'tags/.pending/data']);
const reservationFile = (entity, key, value) => sha256([entity, key, value]);

// A reservation's file read back: `{ entity, key, value, sid }`, or ALX_ERR_CORRUPT for a file that is none.
const reservationOf = (file, text) => {
  let held = null;
  let cause = null;
  try {
    held = JSON.parse(text);
  } catch (error) {
    cause = error;
  }
  const isReservation =
    typeof held?.entity === 'string' &&
    typeof held.key === 'string' &&
    typeof held.value === 'string' &&
    typeof held.sid === 'string';
  if (!isReservation) {
    throw new SyncomError(`Reservation ${file} is unreadable`, { code: 'ALX_ERR_CORRUPT', key: file, cause });
  }
  return held;
};

// A record's text with its `_id` laid in as the last member: a text JSON.stringify made, which closes with `}`.
const withId = (text, id) => (text === '{}' ? `{${ID_KEY}${id}}` : `${text.slice(0, -1)},${ID_KEY}${id}}`);

// The `_id` the engine laid in a record's file, with where it begins (its `,` where it has one); null where the
// file carries none (one written by hand, a text that is no record).
const idIn = (text) => {
  const at = text.lastIndexOf(ID_KEY);
  if (at < 1 || !text.endsWith('}')) return null;
  const id = Number(text.slice(at + ID_KEY.length, -1));
  return isCountedId(id) ? { id, from: text[at - 1] === ',' ? at - 1 : at } : null;
};

// A record row's text as the file holds it, an `_id` laid in where it is a record: a stored object stringified, or
// a text row that parses to an object stringified again (as the other engines read one back); a text that is no
// record stays the text it was, and gets no `_id`.
const recordText = (row) => {
  if (row.stored !== undefined) return JSON.stringify(row.stored);
  try {
    const value = JSON.parse(row.text);
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) return JSON.stringify(value);
  } catch {
    // Torn: kept as it is.
  }
  return null;
};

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

const NOOP = () => {};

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

  // The `_id`s this instance hands out: `next` up to `ceiling`, the block the counter file says is taken. A block
  // is taken one at a time (`reserving`), from past whatever the file or the records already say.
  let nextId = 1;
  let ceiling = 0;
  let reserving = Promise.resolve();
  // The highest `_id` the record files carry: what the counter is where its file is not there.
  const highestId = async () => {
    const sids = await records.sids();
    let highest = 0;
    for (let i = 0; i < sids.length; i++) {
      const text = await readOrNull(fsi, data, recordFile(sids[i]));
      const found = text === null ? null : idIn(text);
      if (found !== null && found.id > highest) highest = found.id;
    }
    return highest;
  };
  const counted = async () => {
    const text = await readOrNull(fsi, path, IDS_FILE);
    let to = null;
    try {
      to = text === null ? null : JSON.parse(text)?.to;
    } catch {
      // A counter that does not read is none: the records say how far it went.
    }
    return isCountedId(to) ? to : highestId();
  };
  // The first of `count` new `_id`s — the counter file moved past them first where this instance's block is spent.
  const reserve = (count) => {
    const run = reserving.then(async () => {
      if (nextId + count - 1 > ceiling) {
        const from = Math.max(await counted(), ceiling, nextId - 1);
        const to = from + count + IDS_BLOCK;
        await fsi.write(path, IDS_FILE, JSON.stringify({ to }), { atomic: true });
        ceiling = to;
        nextId = from + 1;
      }
      const first = nextId;
      nextId += count;
      return first;
    });
    reserving = run.catch(() => {});
    return run;
  };

  // A namespace and a key become a directory and a file: checked first.
  const where = (ns, key) => {
    checkKvKey(ns, key, 'filesEngine');
    return dirOf(path, ns);
  };
  const kv = {
    get: async (ns, key) => readOrNull(fsi, where(ns, key), fileName(key)),
    has: async (ns, key) => fsi.exists(where(ns, key), fileName(key)),
    async list(ns, options) {
      if (!isKvNamespace(ns)) throw new ArgumentError(`filesEngine: ${JSON.stringify(ns)} is not a namespace`);
      const files = await fsi.list(dirOf(path, ns));
      // A directory is listed whole: the prefix narrows the answer, not the read.
      const prefix = prefixRange(options)?.from ?? null;
      const keys = [];
      for (let i = 0; i < files.length; i++) {
        const key = nameOf(files[i]);
        if (key !== null && (prefix === null || key.startsWith(prefix))) keys.push(key);
      }
      return keys;
    },
    put: async (ns, key, value, options) => fsi.write(where(ns, key), fileName(key), value, options),
    remove: async (ns, key) => fsi.remove(where(ns, key), fileName(key)),
  };
  if (typeof fsi.create === 'function') {
    kv.create = async (ns, key, value) => fsi.create(where(ns, key), fileName(key), value);
  }

  // The record files being written, by sid: each a write in place (src/fsi.js), cut short for whoever reads it meanwhile.
  const landing = new Map();
  const landFile = async (sid, text) => {
    const written = fsi.write(data, recordFile(sid), text);
    landing.set(sid, written);
    try {
      await written;
    } finally {
      if (landing.get(sid) === written) landing.delete(sid);
    }
  };

  const records = {
    /** The stored record — `{ data, meta, encrypted, timestamp, block, gen?, type?, _id }` — or null; a file that does not parse is ALX_ERR_INTEGRITY. */
    async get(sid) {
      let last = null;
      for (;;) {
        const text = await readOrNull(fsi, data, recordFile(sid));
        if (text === null) return null;
        let cause = null;
        try {
          const stored = JSON.parse(text);
          // A file that parses to anything but an object is as unreadable as one that does not parse.
          if (stored !== null && typeof stored === 'object' && !Array.isArray(stored)) return stored;
        } catch (error) {
          cause = error;
        }
        // Read in the middle of its write, it is read again once it is written: no record is lost, and a page landing
        // from a peer had `get()` say so. One nobody writes, that reads the same twice, is.
        const written = landing.get(sid);
        if (written !== undefined) await written.catch(NOOP);
        else if (text === last) throw unreadable(sid, cause);
        last = written === undefined ? text : null;
      }
    },
    /** The record's text as it was handed in — the file's, its `_id` taken out — or null. */
    async raw(sid) {
      const text = await readOrNull(fsi, data, recordFile(sid));
      if (text === null) return null;
      const found = idIn(text);
      return found === null ? text : `${text.slice(0, found.from)}}`;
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

  // A unique key's reservations, a file each: a point read by the file's name, a listing that reads the namespace
  // whole (the reservations of every key: a name says nothing of its key), the core's own keys of it left out.
  const uniquesDir = dirOf(path, UNIQUES);
  const reservations = async (entity, key) => {
    const files = await fsi.list(uniquesDir);
    const reserved = [];
    for (let i = 0; i < files.length; i++) {
      if (RESERVATION.test(files[i])) reserved.push(files[i]);
    }
    const found = [];
    for (let from = 0; from < reserved.length; from += WRITES_AT_ONCE) {
      const pending = [];
      for (let k = from; k < reserved.length && k < from + WRITES_AT_ONCE; k++) {
        pending.push(readOrNull(fsi, uniquesDir, reserved[k]));
      }
      const texts = await Promise.all(pending);
      for (let k = 0; k < texts.length; k++) {
        if (texts[k] === null) continue;
        const held = reservationOf(reserved[from + k], texts[k]);
        if (held.entity === entity && held.key === key) found.push({ file: reserved[from + k], held });
      }
    }
    return found;
  };
  const uniques = {
    /** The sid that holds `value` under the key, or null. */
    async get(entity, key, value) {
      const file = await reservationFile(entity, key, value);
      const text = await readOrNull(fsi, uniquesDir, file);
      if (text === null) return null;
      const held = reservationOf(file, text);
      return held.entity === entity && held.key === key && held.value === value ? held.sid : null;
    },
    /** `[[value, sid]…]` of the key in code-unit order of the values, after `after`, at most `limit`. */
    async list(entity, key, { after = null, limit = Infinity } = {}) {
      const found = await reservations(entity, key);
      const pairs = [];
      for (let i = 0; i < found.length; i++) {
        if (after === null || found[i].held.value > after) pairs.push([found[i].held.value, found[i].held.sid]);
      }
      pairs.sort((a, b) => {
        if (a[0] < b[0]) return -1;
        return a[0] > b[0] ? 1 : 0;
      });
      return Number.isFinite(limit) ? pairs.slice(0, limit) : pairs;
    },
    /** How many reservations the database holds, of every key: the namespace listed, no file read. */
    async count() {
      const files = await fsi.list(uniquesDir);
      let held = 0;
      for (let i = 0; i < files.length; i++) {
        if (RESERVATION.test(files[i])) held++;
      }
      return held;
    },
  };
  // The sid a reservation's file names; null for none, or one that does not read.
  const reservationHolder = async (file) => {
    try {
      return JSON.parse(await fsi.read(uniquesDir, file))?.sid ?? null;
    } catch {
      return null;
    }
  };

  // A holder's reservation, written whole over whatever held the value.
  const putReservation = async (put) => {
    const entity = put[0];
    const key = put[1];
    const value = put[2];
    const text = JSON.stringify({ entity, key, value, sid: put[3] });
    await fsi.write(uniquesDir, await reservationFile(entity, key, value), text, { atomic: true });
  };

  // A set's reservations, before its kv puts and records: every file of a key dropped, a value's file removed, a
  // holder's written whole over whatever held it — in that order.
  const landUniques = async (member) => {
    const dropped = member.drop;
    if (dropped !== undefined) {
      for (let i = 0; i < dropped.length; i++) {
        const found = await reservations(dropped[i][0], dropped[i][1]);
        for (let k = 0; k < found.length; k++) await fsi.remove(uniquesDir, found[k].file);
      }
    }
    const removed = member.remove;
    if (removed !== undefined) {
      for (let i = 0; i < removed.length; i++) {
        const file = await reservationFile(removed[i][0], removed[i][1], removed[i][2]);
        // A removal that names the holder it judged takes the reservation only where it still names that sid.
        if (removed[i].length > 3 && (await reservationHolder(file)) !== removed[i][3]) continue;
        await fsi.remove(uniquesDir, file);
      }
    }
    // A file a value, `WRITES_AT_ONCE` of them at a time: a key that comes to be reserved lays one for every value
    // the records hold (10 000 values were 10 000 writes one after another, at the open that backfills them).
    const puts = member.put ?? [];
    for (let from = 0; from < puts.length; from += WRITES_AT_ONCE) {
      const pending = [];
      for (let i = from; i < puts.length && i < from + WRITES_AT_ONCE; i++) pending.push(putReservation(puts[i]));
      await Promise.all(pending);
    }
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

  // Every record row's text and `_id`: the `_id` the row names, else the one its file carries (read where the row
  // names none — unless it says `fresh`: the core read the file and there was none, so there is none to keep), else
  // a new one — the counter moved past them before any file carries one. A text that is no record gets none.
  // `assigned` holds the new.
  const textsOf = async (rows, assigned) => {
    const texts = [];
    const ids = [];
    const unknown = [];
    const fresh = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const text = recordText(row);
      texts.push(text ?? row.text);
      const id = text !== null && isCountedId(row._id) ? row._id : null;
      ids.push(id);
      if (id !== null || text === null) continue;
      if (row.fresh === true) fresh.push(i);
      else unknown.push(i);
    }
    for (let from = 0; from < unknown.length; from += WRITES_AT_ONCE) {
      const pending = [];
      for (let k = from; k < unknown.length && k < from + WRITES_AT_ONCE; k++) {
        pending.push(readOrNull(fsi, data, recordFile(rows[unknown[k]].sid)));
      }
      const held = await Promise.all(pending);
      for (let k = 0; k < held.length; k++) {
        const found = held[k] === null ? null : idIn(held[k]);
        if (found === null) fresh.push(unknown[from + k]);
        else ids[unknown[from + k]] = found.id;
      }
    }
    // The new ones counted in the rows' own order, whichever way each was found new.
    if (unknown.length > 0 && fresh.length > 1) fresh.sort((a, b) => a - b);
    if (fresh.length > 0) {
      const first = await reserve(fresh.length);
      for (let k = 0; k < fresh.length; k++) {
        ids[fresh[k]] = first + k;
        assigned.set(rows[fresh[k]].sid, first + k);
      }
    }
    for (let i = 0; i < rows.length; i++) {
      if (ids[i] !== null) texts[i] = withId(texts[i], ids[i]);
    }
    return texts;
  };

  // One write set, in the order a crash is safest in: the `_id`s the records
  // take (the counter, where it moves), the reservations (a marker of the keys
  // reserved, a kv put, after the rows it names), the kv puts (a chain block
  // before the records it names), then a tag's copies, then each record — the
  // pieces it makes, its file, the pieces it drops — then the kv removals. Not
  // atomic: a file system has no transactions.
  const write = async (batch) => {
    checkWriteSet(batch, isRecordSid, 'filesEngine', capabilities);
    const assigned = new Map();
    const rows = batch.records;
    const texts = rows === undefined ? null : await textsOf(rows, assigned);
    if (batch.uniques !== undefined) {
      if (!capabilities.uniques) throw new ArgumentError('filesEngine: a sealed backend keeps no reservations');
      await landUniques(batch.uniques);
    }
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
    if (rows !== undefined) {
      const landRecord = async (row, text) => {
        const made = row.pieces?.put;
        if (made !== undefined) {
          for (let k = 0; k < made.length; k++) await fsi.write(data, pieceFile(made[k][0]), made[k][1]);
        }
        await landFile(row.sid, text);
        const dropped = row.pieces?.remove;
        if (dropped !== undefined) {
          for (let k = 0; k < dropped.length; k++) await fsi.remove(data, pieceFile(dropped[k]));
        }
      };
      for (let from = 0; from < rows.length; from += WRITES_AT_ONCE) {
        const pending = [];
        for (let i = from; i < rows.length && i < from + WRITES_AT_ONCE; i++) {
          pending.push(landRecord(rows[i], texts[i]));
        }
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
    return { assigned };
  };

  const db = {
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
  };
  // A sealed backend keeps no reservation (`capabilities.uniques`): no store to read them through.
  if (capabilities.uniques) db.uniques = uniques;
  // The temporary files a crash left of atomic writes (the backend's `sweep`, where it keeps such files), out of
  // every directory of the database that takes an atomic write — the records' take none: a record's file is written
  // in place — how many. Its caller holds the database's lock: no other process writes here.
  if (typeof fsi.sweep === 'function') {
    // `signal` (a close) stops it between two directories, and the backend between two files.
    db.sweep = async ({ signal = null } = {}) => {
      const dirs = [];
      for (let i = 0; i < DIRS.length; i++) {
        if (!WRITTEN_IN_PLACE.has(DIRS[i])) dirs.push(DIRS[i]);
      }
      const tags = (await tagNames(fsi, path)) ?? [];
      for (let i = 0; i < tags.length; i++) dirs.push(tagDirs(tags[i])[1]);
      let removed = 0;
      for (let i = 0; i < dirs.length; i++) {
        if (signal?.aborted) break;
        removed += await fsi.sweep(dirOf(path, dirs[i]), { signal });
      }
      return removed;
    };
  }
  return Object.freeze(db);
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
    localId: true,
    // A sealed backend (`atRest(fsi)`) keeps none: a reservation's file name is its value's SHA-256, in the clear.
    uniques: fsi.sealed !== true,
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
