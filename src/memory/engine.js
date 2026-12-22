'use strict';

// The engine in memory (@alexify/syncom/memory `memoryEngine()`): the engine
// contract of src/engine.js over Maps — a record as the object it was handed,
// never a JSON text; the op log as rows, no journal lines or segments to
// write and read back; the catalog's rows kept as they are. One engine object
// is shared by every database that opens through it — a mesh in one process
// — and a database at a path outlives its instance until `remove(path)`, so a
// reopen reads what the last instance wrote. Nothing survives the process.
// The blobs are heads and parts (src/blobs/chunked.js), so one passes through in pieces of BLOB_PART.
// A record's `_id` is a counter of its database, from 1, kept on the record's entry: a record written again keeps it,
// one removed takes it along, and the counter never goes back — it lives with the database, until `remove(path)`.
// A unique key's reservations are a Map of its values to their holders, the values sorted once per change.
// Requires engine.js, local-id.js, blobs/chunked.js and errors.js only.

const { capabilitiesOf, prefixRange, unreadableRecord, eexist } = require('../engine.js');
const { withoutLocalId } = require('../local-id.js');
const { chunkedBlobs } = require('../blobs/chunked.js');
const { SyncomError, ArgumentError } = require('../errors.js');

// A blob's part: what a stream of one holds in hand at a time.
const BLOB_PART = 1024 * 1024;

const CAPABILITIES = capabilitiesOf({
  atomicBatch: true,
  exclusiveCreate: true,
  indexes: true,
  shared: true,
  changeStream: true,
  blobs: true,
  localId: true,
  uniques: true,
});

// One writer's medium: what a set of several writers carries — a removal at a rev, a claim, the catalog's rows — it
// would take as something else (a removal at a rev deleted nothing, and was taken as done), so it refuses it
// (src/write-set.js `checkHonoured` for a medium that checks the whole set).
const refuseUnhonoured = (batch) => {
  const removed = batch.remove;
  for (let i = 0; i < (removed?.length ?? 0); i++) {
    if (Array.isArray(removed[i])) throw new ArgumentError("memoryEngine: a removal at a rev is several writers'");
  }
  if (batch.uniques?.claim !== undefined) throw new ArgumentError("memoryEngine: uniques.claim is several writers'");
  if (batch.catalog !== undefined) throw new ArgumentError('memoryEngine: catalog: the medium keeps no rows of it');
};

// A record handed in as text that is no record: kept as the text, read as
// ALX_ERR_INTEGRITY — what a torn file reads as under the files engine.
const unreadable = (sid) => unreadableRecord(SyncomError, sid);

const parsed = (text, id) => {
  try {
    const value = JSON.parse(text);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return new Torn(text, id);
    value._id = id;
    return value;
  } catch {
    return new Torn(text, id);
  }
};

const sorted = (keys) => {
  const names = [];
  for (const key of keys) names.push(key);
  names.sort();
  return names;
};

const frozenCopy = (value) => JSON.parse(JSON.stringify(value));

const logStore = () => {
  let index = null;
  let entries = [];
  let groups = [];
  const segments = [];
  const sealedTo = () => (segments.length > 0 ? segments[segments.length - 1].to : null);
  return {
    journaled: false,
    async load() {
      const sealed = sealedTo() ?? (index !== null ? index.floor : (entries[0]?.seq ?? 1)) - 1;
      const open = [];
      for (let i = 0; i < groups.length; i++) {
        const group = groups[i];
        const unsealed = [];
        for (let seq = Math.max(group.first, sealed + 1); seq <= group.last; seq++) unsealed.push(seq);
        open.push({ first: group.first, last: group.last, unsealed });
      }
      let floor = 1;
      if (index !== null) floor = index.floor;
      else if (entries.length > 0) floor = entries[0].seq;
      return {
        index: index === null ? null : frozenCopy(index),
        hasIndex: index !== null,
        entries: entries.slice(),
        groups: open,
        floor,
        lost: false,
      };
    },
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
      return 0;
    },
    get health() {
      return { journaled: false, open: groups.length, torn: 0, lost: false };
    },
    async append(batch, _headers, { first, last }) {
      for (let i = 0; i < batch.length; i++) entries.push(batch[i]);
      groups.push({ first, last });
      return true;
    },
    async seal(batch, from, to) {
      segments.push({ from, to, count: batch.length });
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
      segments.shift();
      let cut = 0;
      while (cut < entries.length && entries[cut].seq <= segment.to) cut++;
      if (cut > 0) entries = entries.slice(cut);
    },
    async saveIndex(next) {
      index = frozenCopy(next);
    },
    // The entries are the log's own objects, stripped by the scrub already —
    // unless a wrapper keeps copies (atRest seals them, a port clones them):
    // the entry at each seq is swapped for what it is now.
    async scrub(seqs, { entriesBetween }) {
      for (let i = 0; i < seqs.length; i++) {
        const held = entriesBetween(seqs[i], seqs[i]);
        if (held.length !== 1) continue;
        let low = 0;
        let high = entries.length;
        while (low < high) {
          const mid = (low + high) >>> 1;
          if (entries[mid].seq < seqs[i]) low = mid + 1;
          else high = mid;
        }
        if (low < entries.length && entries[low].seq === seqs[i]) entries[low] = held[0];
      }
    },
  };
};

const openDb = (path) => {
  const spaces = new Map();
  // A record by sid, as the object it was handed with its `_id` beside (or a Torn text with its own).
  const records = new Map();
  // The last `_id` handed out: never one again, whatever is removed.
  let lastId = 0;
  // The record sids sorted, until a write set changes them.
  let sortedSids = null;
  const pieces = new Map();
  const copies = new Map();
  // A unique key's reservations: entity → key → `{ held: value → sid, sorted }`, the values sorted until a set changes them.
  const reservations = new Map();
  let catalog = null;
  const space = (ns) => {
    let keys = spaces.get(ns);
    if (keys === undefined) spaces.set(ns, (keys = new Map()));
    return keys;
  };
  // Attachments' bytes: a head a digest, the bytes in parts under the head's id, a part copied out.
  const blobHeads = new Map();
  const blobParts = new Map();
  const blobStore = chunkedBlobs({
    partSize: BLOB_PART,
    head: (digest) => blobHeads.get(digest) ?? null,
    heads() {
      const named = [];
      for (const pair of blobHeads) named.push([pair[0], pair[1].id]);
      return named;
    },
    putHead(digest, head) {
      if (blobHeads.has(digest)) return false;
      blobHeads.set(digest, head);
      return true;
    },
    removeHead(digest) {
      const head = blobHeads.get(digest) ?? null;
      blobHeads.delete(digest);
      return head;
    },
    part: (id, index) => blobParts.get(id)?.[index]?.slice() ?? null,
    putPart(id, index, bytes) {
      let parts = blobParts.get(id);
      if (parts === undefined) blobParts.set(id, (parts = []));
      parts[index] = bytes;
    },
    removeParts: (id) => void blobParts.delete(id),
    partIds: () => [...blobParts.keys()],
  });
  const kv = {
    async get(ns, key) {
      return spaces.get(ns)?.get(key) ?? null;
    },
    async has(ns, key) {
      return spaces.get(ns)?.has(key) ?? false;
    },
    async list(ns, options) {
      const keys = spaces.get(ns);
      if (keys === undefined) return [];
      const range = prefixRange(options);
      if (range === null) return sorted(keys.keys());
      const under = [];
      for (const key of keys.keys()) if (key.startsWith(range.from)) under.push(key);
      return sorted(under);
    },
    async put(ns, key, value) {
      space(ns).set(key, `${value}`);
    },
    async remove(ns, key) {
      spaces.get(ns)?.delete(key);
    },
    async create(ns, key, value) {
      const keys = space(ns);
      if (keys.has(key)) throw eexist(`${ns}/${key}`);
      keys.set(key, `${value}`);
    },
  };
  const recordStore = {
    async get(sid) {
      const stored = records.get(sid);
      if (stored === undefined) return null;
      if (stored instanceof Torn) throw unreadable(sid);
      return stored;
    },
    async raw(sid) {
      const stored = records.get(sid);
      if (stored === undefined) return null;
      return stored instanceof Torn ? stored.text : JSON.stringify(withoutLocalId(stored));
    },
    async has(sid) {
      return records.has(sid);
    },
    async getMany(sids) {
      const found = new Map();
      for (let i = 0; i < sids.length; i++) {
        const stored = records.get(sids[i]);
        if (stored instanceof Torn) throw unreadable(sids[i]);
        if (stored !== undefined) found.set(sids[i], stored);
      }
      return found;
    },
    // The sids sorted once per change, not per page: a copy pages a large database by the last sid.
    async sids({ after = null, limit = Infinity } = {}) {
      const all = (sortedSids ??= sorted(records.keys()));
      let low = 0;
      if (after !== null) {
        let high = all.length;
        while (low < high) {
          const mid = (low + high) >>> 1;
          if (all[mid] <= after) low = mid + 1;
          else high = mid;
        }
      }
      const out = [];
      for (let i = low; i < all.length && out.length < limit; i++) out.push(all[i]);
      return out;
    },
  };
  const pieceStore = {
    async get(sid, name) {
      return pieces.get(sid)?.get(name) ?? null;
    },
    async getMany(sid, names) {
      const held = pieces.get(sid);
      const found = new Map();
      if (held === undefined) return found;
      for (let i = 0; i < names.length; i++) {
        if (held.has(names[i])) found.set(names[i], held.get(names[i]));
      }
      return found;
    },
    async remove(sid, name) {
      const held = pieces.get(sid);
      if (held === undefined) return;
      held.delete(name);
      if (held.size === 0) pieces.delete(sid);
    },
  };
  const tag = (name) => {
    let held = copies.get(name);
    if (held === undefined) copies.set(name, (held = new Map()));
    return held;
  };
  const copyStore = {
    async get(name, sid) {
      return copies.get(name)?.get(sid) ?? null;
    },
    async has(name, sid) {
      return copies.get(name)?.has(sid) ?? false;
    },
    async sids(name) {
      const held = copies.get(name);
      return held === undefined ? [] : sorted(held.keys());
    },
    async put(name, sid, text) {
      tag(name).set(sid, text);
    },
    async remove(name, sid) {
      copies.get(name)?.delete(sid);
    },
    async drop(name) {
      copies.delete(name);
    },
  };
  // A unique key's reservations, made where `make` asks for them.
  const reservedOf = (entity, key, make) => {
    let keys = reservations.get(entity);
    if (keys === undefined) {
      if (!make) return undefined;
      reservations.set(entity, (keys = new Map()));
    }
    let slot = keys.get(key);
    if (slot === undefined && make) keys.set(key, (slot = { held: new Map(), sorted: null }));
    return slot;
  };
  const uniqueStore = {
    async get(entity, key, value) {
      return reservedOf(entity, key, false)?.held.get(value) ?? null;
    },
    // The values in code-unit order, sorted once per change, not per page.
    async list(entity, key, { after = null, limit = Infinity } = {}) {
      const slot = reservedOf(entity, key, false);
      if (slot === undefined) return [];
      const values = (slot.sorted ??= sorted(slot.held.keys()));
      let low = 0;
      if (after !== null) {
        let high = values.length;
        while (low < high) {
          const mid = (low + high) >>> 1;
          if (values[mid] <= after) low = mid + 1;
          else high = mid;
        }
      }
      const out = [];
      for (let i = low; i < values.length && out.length < limit; i++) out.push([values[i], slot.held.get(values[i])]);
      return out;
    },
    // Every key's, added up: a map's size each.
    async count() {
      let held = 0;
      for (const keys of reservations.values()) {
        for (const slot of keys.values()) held += slot.held.size;
      }
      return held;
    },
  };
  // A set's reservations: every row of a key dropped, then a value's row removed, then a holder put over it.
  const landUniques = (uniques) => {
    const dropped = uniques.drop;
    if (dropped !== undefined) {
      for (let i = 0; i < dropped.length; i++) reservations.get(dropped[i][0])?.delete(dropped[i][1]);
    }
    const removed = uniques.remove;
    if (removed !== undefined) {
      for (let i = 0; i < removed.length; i++) {
        const slot = reservedOf(removed[i][0], removed[i][1], false);
        if (slot === undefined) continue;
        // A removal that names the holder it judged takes the reservation only where it still names that sid.
        if (removed[i].length > 3 && slot.held.get(removed[i][2]) !== removed[i][3]) continue;
        if (slot.held.delete(removed[i][2])) slot.sorted = null;
      }
    }
    const puts = uniques.put;
    if (puts !== undefined) {
      for (let i = 0; i < puts.length; i++) {
        const slot = reservedOf(puts[i][0], puts[i][1], true);
        if (!slot.held.has(puts[i][2])) slot.sorted = null;
        slot.held.set(puts[i][2], puts[i][3]);
      }
    }
  };
  // The catalog's rows, kept as they are: no text made, none parsed.
  const catalogStore = {
    async load() {
      return catalog;
    },
    async save(indexes, stamp, { all }) {
      catalog = { indexes, stamp, rows: all() };
    },
  };
  // One write set, applied with nothing awaited in between: whole, or — a
  // write set that throws before it is applied — nothing.
  // What a write set changed, told to the instances listening (`db.changes`: a follower over the same engine) on a
  // microtask — the writer's landing never runs a listener. Every instance hears every write: the writer never
  // listens (a follower alone subscribes), so there is nothing of its own to leave out.
  const listeners = new Set();
  const announce = (sids) => {
    if (sids.length === 0 || listeners.size === 0) return;
    queueMicrotask(() => {
      for (const listener of listeners) {
        try {
          listener({ records: sids });
        } catch {
          // A listener's failure is its own.
        }
      }
    });
  };
  const changes = {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const write = async (batch) => {
    refuseUnhonoured(batch);
    if (batch.records !== undefined || batch.remove !== undefined) sortedSids = null;
    const sids = [];
    const assigned = new Map();
    const puts = batch.kv?.put;
    if (puts !== undefined) {
      for (let i = 0; i < puts.length; i++) space(puts[i][0]).set(puts[i][1], `${puts[i][2]}`);
    }
    const rows = batch.records;
    if (rows !== undefined) {
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        const made = row.pieces?.put;
        if (made !== undefined) {
          let held = pieces.get(row.sid);
          if (held === undefined) pieces.set(row.sid, (held = new Map()));
          for (let k = 0; k < made.length; k++) held.set(made[k][0], made[k][1]);
        }
        // The record's own `_id`, where the database holds it; a new one where it does not.
        const held = records.get(row.sid);
        let id = held?._id;
        if (id === undefined) {
          id = ++lastId;
          assigned.set(row.sid, id);
        }
        records.set(row.sid, row.stored !== undefined ? { ...row.stored, _id: id } : parsed(row.text, id));
        sids.push(row.sid);
        const dropped = row.pieces?.remove;
        if (dropped !== undefined) {
          for (let k = 0; k < dropped.length; k++) pieces.get(row.sid)?.delete(dropped[k]);
        }
      }
    }
    const removed = batch.remove;
    if (removed !== undefined) {
      for (let i = 0; i < removed.length; i++) {
        records.delete(removed[i]);
        sids.push(removed[i]);
      }
    }
    const copied = batch.copies?.put;
    if (copied !== undefined) {
      for (let i = 0; i < copied.length; i++) tag(copied[i][0]).set(copied[i][1], copied[i][2]);
    }
    const removals = batch.kv?.remove;
    if (removals !== undefined) {
      for (let i = 0; i < removals.length; i++) spaces.get(removals[i][0])?.delete(removals[i][1]);
    }
    // Last, past every step that may throw (a kv value that will not be a text): a set that fails keeps none.
    if (batch.uniques !== undefined) landUniques(batch.uniques);
    announce(sids);
    return { assigned };
  };
  // What the database holds, as JSON would (the records are objects): an estimate, with nothing to say of a quota.
  const estimate = async () => {
    let usage = 0;
    for (const keys of spaces.values()) {
      for (const text of keys.values()) usage += text.length;
    }
    for (const stored of records.values()) usage += JSON.stringify(stored).length;
    for (const named of pieces.values()) {
      for (const text of named.values()) usage += text.length;
    }
    for (const tagged of copies.values()) {
      for (const text of tagged.values()) usage += text.length;
    }
    for (const parts of blobParts.values()) {
      for (const bytes of parts) usage += bytes.length;
    }
    for (const keys of reservations.values()) {
      for (const slot of keys.values()) {
        for (const pair of slot.held) usage += pair[0].length + pair[1].length;
      }
    }
    return { usage, quota: null };
  };
  return Object.freeze({
    path,
    capabilities: CAPABILITIES,
    kv,
    records: recordStore,
    pieces: pieceStore,
    copies: copyStore,
    uniques: uniqueStore,
    catalog: catalogStore,
    log: logStore(),
    blobs: blobStore,
    changes,
    write,
    estimate,
    close: async () => {},
    /** How many records the database holds, tombstones included. */
    get size() {
      return records.size;
    },
  });
};

const memoryEngine = () => {
  const databases = new Map();
  return Object.freeze({
    name: 'memory',
    capabilities: CAPABILITIES,
    async open(path) {
      let db = databases.get(path);
      if (db === undefined) databases.set(path, (db = openDb(path)));
      return db;
    },
    async remove(path) {
      databases.delete(path);
    },
    /** The paths open through this engine. */
    get paths() {
      return sorted(databases.keys());
    },
  });
};

class Torn {
  constructor(text, id) {
    this.text = text;
    this._id = id;
  }
}
// A record given as text: the object it parses to, or the text kept aside.
// A deep copy through JSON: what the index is saved as (the log's vector is
// a live object; the copy stands still).
// The op log's medium over arrays: `append` pushes the entries — the very
// objects the log holds, so a scrub that strips an op in memory has stripped
// it here too — `seal` records a range, `drop` takes a range away, the index
// is a copy. A reopen loads every entry back as it is.
/**
 * `memoryEngine()` — the engine in memory: `open(path)` answers the same
 * database for the same path until `remove(path)`; nothing touches the disk.
 */
module.exports = { memoryEngine };
