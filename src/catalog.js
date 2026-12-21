'use strict';

const { fsiNamespace } = require('./engine.js');
const { SortedIndex, rankOf, compare, isBeforePosition } = require('./sorted.js');

// The record catalog: every live record's sid, collection and indexed field
// values, in memory, so `list()`, `hasRecord()` and a query by an indexed
// field cost no I/O. It is derived state — rebuilt from `data/` when it is
// missing or stale — and persisted as `<path>/index/catalog.json` stamped
// with the log position it reflects, so a reopen catches up from the log
// instead of scanning. Persisted through a store — one kv namespace
// (src/engine.js): `index` for the live catalog, `tags/<name>/index` for a
// tag's. Requires engine.js only: this file ships to the browser.
//
// Rows hold the indexed field values only (the record itself stays in the
// cache or on disk); an encrypted record is a row with no fields, so it is
// listed but never matched. A tombstone — a deleted or purged record, whose
// file stays — is a row flagged `gone`: not listed, not matched, but there,
// so a snapshot can page over every entry without listing the directory.
//
// A searchable entity (`search: [...]` fields) keeps the joined text of
// those fields on its row too, and hands it to an injected text index
// (`createDatabase({ search })`, the TextIndex contract) on every put — the index is
// rebuilt from the rows at load and never persists anything of its own.
// `$text` in a query then seeds the candidates with the index's ranking.

const FILE = 'catalog.json';
// The key `sids()` caches the whole live list under.
const ALL = Symbol('syncom.catalog.all');
// The sealed listing of a collection without sealed records: one frozen array, read by every cursor over it.
const EMPTY = Object.freeze([]);
// The file's format. A row is `[sid, type, v, encrypted, fields, _id, gone, eighth]`, cut after its last cell that
// says something: the sixth the record's `_id` — its storage's own id, never replicated (src/engine.js): what nearly
// every row ends with, so it stands before the cells few rows have (it stood last, behind a `false,null` a live
// record's row carried for nothing: 11 bytes of 77 a row) — the eighth a live record's search text, or the stamp of
// a tombstone's delete (`deleted`); a
// tombstone's row keeps its collection (`type`) too; a folded tombstone lives in the `tombstones` kv namespace,
// whole, and its row is any tombstone's. Nothing is published: the format is 1 whatever changed before the first
// release, and a file of any other is not read.
const FORMAT = 1;

const isObject = (value) => typeof value === 'object' && value !== null;

// A value by dotted path — a key spelled with the dot first (a catalog
// row, a projected row), the walk otherwise; `undefined` when a step is
// missing.
// The segments of a dotted path, split once: a predicate, a sort and an index read the same few paths over and over.
const PARTS = new Map();
const MAX_PARTS = 4096;
const partsOf = (path) => {
  let parts = PARTS.get(path);
  if (parts === undefined) {
    if (PARTS.size >= MAX_PARTS) PARTS.clear();
    parts = path.split('.');
    PARTS.set(path, parts);
  }
  return parts;
};

const valueOf = (data, path) => {
  if (isObject(data) && Object.hasOwn(data, path)) return data[path];
  const parts = partsOf(path);
  let value = data;
  // Own keys only: `{ constructor: { $exists: true } }` once matched every record through the prototype.
  for (let i = 0; i < parts.length; i++) {
    if (!isObject(value) || !Object.hasOwn(value, parts[i])) return undefined;
    value = value[parts[i]];
  }
  return value;
};

// A value with its object keys sorted at every depth: `{ a, b }` and
// `{ b, a }` are equal to the query's predicate, so they share a key. A
// prototype-less copy, so a `__proto__` field stays a field.
const canonical = (value) => {
  if (Array.isArray(value)) {
    const out = [];
    for (let i = 0; i < value.length; i++) out.push(canonical(value[i]));
    return out;
  }
  if (!isObject(value)) return value;
  const out = Object.create(null);
  const keys = Object.keys(value);
  keys.sort();
  for (let i = 0; i < keys.length; i++) out[keys[i]] = canonical(value[keys[i]]);
  return out;
};

// What `result` and `found` both hold, in `result`'s order (the `$text`
// ranking rides on it); `found` itself when there is no result yet.
// The values an equality on one field names: a value, `{ $eq }` or `{ $in: [...] }` — null for another condition.
const valuesOf = (condition) => {
  if (typeof condition === 'string' || typeof condition === 'number') return [condition];
  if (!isObject(condition) || Array.isArray(condition) || Object.keys(condition).length !== 1) return null;
  if (Object.hasOwn(condition, '$eq')) return [condition.$eq];
  return Array.isArray(condition.$in) ? condition.$in : null;
};

const meet = (result, found) => {
  if (result === null) return found;
  const next = new Set();
  for (const sid of result) {
    if (found.has(sid)) next.add(sid);
  }
  return next;
};

// Arrays and objects are keyed as values; an array is posted under each of
// its elements too (see `post`). Unique keys compare the whole value.
const keyOf = (value) => JSON.stringify(canonical(value));

// Whether two catalog rows say the same: type, version, flags, text and every
// indexed value.
// Two stamps `[ts, origin]`, or none each.
const sameStamp = (a, b) => (a === undefined ? b === undefined : b !== undefined && a[0] === b[0] && a[1] === b[1]);

const sameRow = (a, b) => {
  if (a.type !== b.type || a.v !== b.v || a.encrypted !== b.encrypted || a.gone !== b.gone || a.text !== b.text) {
    return false;
  }
  if (a._id !== b._id) {
    return false;
  }
  if (!sameStamp(a.deleted, b.deleted)) return false;
  const keys = Object.keys(a.fields);
  if (keys.length !== Object.keys(b.fields).length) return false;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (!Object.hasOwn(b.fields, key)) return false;
    const x = a.fields[key];
    const y = b.fields[key];
    if (x !== y && (typeof x !== 'object' || typeof y !== 'object' || keyOf(x) !== keyOf(y))) return false;
  }
  return true;
};

// The text `$text` searches a record by: its string fields among `fields`,
// and the string elements of its array fields, joined by a space — as the
// record reads (the lens applied). Nothing else is a word.
const textOf = (data, fields) => {
  const parts = [];
  // The strings of a value: itself, its array elements, and — four levels
  // down, for a list's elements that carry fields — the strings of its objects.
  const collect = (value, depth) => {
    if (typeof value === 'string') parts.push(value);
    else if (depth > 0 && Array.isArray(value)) {
      for (let j = 0; j < value.length; j++) collect(value[j], depth - 1);
    } else if (depth > 0 && isObject(value)) {
      for (const key of Object.keys(value)) collect(value[key], depth - 1);
    }
  };
  for (let i = 0; i < fields.length; i++) collect(valueOf(data, fields[i]), 4);
  return parts.join(' ');
};

// The TextIndex contract — what `createDatabase({ search })` must hand back for an
// entity: put(sid, text), remove(sid), query(text) → [{ sid, score }] best first.
const isTextIndex = (value) =>
  isObject(value) &&
  typeof value.put === 'function' &&
  typeof value.remove === 'function' &&
  typeof value.query === 'function';

const add = (map, key, sid) => {
  let sids = map.get(key);
  if (!sids) map.set(key, (sids = new Set()));
  sids.add(sid);
};

const drop = (map, key, sid) => {
  const sids = map.get(key);
  if (!sids) return;
  sids.delete(sid);
  if (sids.size === 0) map.delete(key);
};

// A value is posted under its own key and, for an array, under each
// element's as well: `{ tags: 'bug' }` then narrows to the arrays that hold
// it, the way the predicate matches it. Candidates are a superset the
// predicate filters — a `[1]` element and a `[1]` value share a key, and
// the extra candidate costs a read, never a wrong row.
const post = (map, value, sid, fn) => {
  fn(map, keyOf(value), sid);
  if (!Array.isArray(value)) return;
  for (let i = 0; i < value.length; i++) fn(map, keyOf(value[i]), sid);
};

// What the catalog keeps of an entity definition: the indexed fields (the
// `index` ones and every field of a unique key), the unique keys, the search fields.
const defOf = (def) => {
  const fields = new Set(def.index);
  for (const key of def.unique) {
    for (const field of key) fields.add(field);
  }
  const search = def.search ?? [];
  // The sorted keys kept: the declared indexes (singles as one-field keys), each with its name.
  let indexes = def.indexes ?? null;
  if (indexes === null) {
    indexes = [];
    for (let i = 0; i < def.index.length; i++) indexes.push([def.index[i]]);
  }
  return { index: def.index, indexes, unique: def.unique, search, fields: [...fields], indexed: fields };
};

// What a sorted index holds of a row: its keys, one per field of the index
// — and, where a field holds an array, one entry per element of it (as the
// posting lists post an array, and as the predicate matches one: by any of
// its elements), every combination of them; `multi` says an array was met.
// Bounded: past 64 entries the array is keyed whole alone — `overflow` says
// so, and every scan yields such a row for the predicate to decide.
const MAX_ENTRIES = 64;
const keysOf = (fields, index) => {
  let tuples = [[]];
  let isMulti = false;
  let hasOverflow = false;
  for (let i = 0; i < index.length; i++) {
    const value = valueOf(fields, index[i]);
    const isNonEmptyArray = Array.isArray(value) && value.length > 0;
    const elements = isNonEmptyArray && tuples.length * value.length <= MAX_ENTRIES ? value : null;
    if (isNonEmptyArray && elements === null) hasOverflow = true;
    const next = [];
    for (let j = 0; j < tuples.length; j++) {
      if (elements === null) next.push(tuples[j].concat([value]));
      else {
        isMulti = true;
        for (let k = 0; k < elements.length; k++) next.push(tuples[j].concat([elements[k]]));
      }
    }
    tuples = next;
  }
  return { tuples, multi: isMulti, overflow: hasOverflow };
};

// The entries of `sid` taken out of a bulk build's queue (a row removed before the build).
const unqueue = (pending, sid) => {
  for (let i = pending.length - 1; i >= 0; i--) {
    if (pending[i].sid === sid) pending.splice(i, 1);
  }
};

// Whether two indexed values are one: the same, or objects with one canonical text.
const isSameValue = (x, y) =>
  x === y || (typeof x === 'object' && typeof y === 'object' && x !== null && y !== null && keyOf(x) === keyOf(y));

// Whether a key (a field list) names a field among `changed`.
const touches = (fields, changed) => {
  for (let i = 0; i < fields.length; i++) {
    if (changed.has(fields[i])) return true;
  }
  return false;
};

// A range with one side open, closed at the edge of its kind: the floor of the given value's rank below, the first
// value of the next rank above — so nothing (undefined), and no value of another kind, lies within a scan of it.
// The planner admits a number, a string or a boolean as an edge (`ordered`).
const FLOORS = { boolean: false, number: -Infinity, string: '' };
const CEILINGS = { boolean: -Infinity, number: '', string: {} };
const closed = (range) => {
  if (range === null || (range.lower !== null && range.upper !== null)) return range ?? { lower: null, upper: null };
  if (range.lower === null) {
    const floor = FLOORS[typeof range.upper.value];
    return { lower: floor === undefined ? null : { value: floor, inclusive: true }, upper: range.upper };
  }
  const ceiling = CEILINGS[typeof range.lower.value];
  return { lower: range.lower, upper: ceiling === undefined ? null : { value: ceiling, inclusive: false } };
};

// A row with nothing indexed: what a record of a collection keeps while
// its definition changes (the caller indexes it again).
const bare = (row) => {
  const out = { type: row.type, v: row.v, encrypted: row.encrypted, fields: {} };
  if (row.gone) {
    out.gone = true;
    if (row.deleted !== undefined) out.deleted = row.deleted;
  }
  return out;
};

class Catalog {
  #store;
  #rowStore;
  #defs = new Map();
  #indexKey;
  // What a row several writers land with its record says it was derived under: its COLLECTION's definition and the
  // schema version, by collection (`#rowKeys`; `#noDefKey` for a record of no collection defined here) — an instance
  // whose definition of that collection is another reads the record instead of taking the row. A stamp of every
  // definition made two builds that define different collections (an API's `Task`, a worker's `Task` and `Job`) read
  // every record and lay every row again at each other's every open (decision 7 of review №12).
  #rowKeys = new Map();
  #noDefKey;
  #version = null;
  #rows = new Map();
  // The sid of every row by its storage's `_id` (src/engine.js): what `{ _id }` in a query is answered by. Made from
  // the rows the first time one is asked for (`#localIds`) and kept in step from then on — null until then: a
  // `Map.set` a row at every load, at every tag and at every open was a tenth of each, for a question most
  // databases never ask.
  #byLocalId = null;
  #byType = new Map();
  #eq = new Map();
  #unique = new Map();
  // Per type, per declared index (by its name): `{ fields, sorted, multi, overflow, pending }` — a SortedIndex
  // (src/sorted.js) of the rows' keys in key order then sid, what a range, a prefix or a sort reads in order
  // (`scan`); `multi` how many rows are keyed per element of an array, `overflow` the sids whose array passed
  // the cap (keyed whole), `pending` the entries a bulk build sorts once.
  #keyed = new Map();
  // A bulk build under way (a load, a definition, an adoption): the sorted indexes' entries wait for one sort.
  #isBulk = false;
  #watchers = new Map();
  #dirty = 0;
  // The rows put since the last save, by sid (null: removed), and whether the
  // rows store holds this catalog's rows already — what a row store writes.
  #changed = new Map();
  // Whether anybody saves this catalog: a follower's and several writers' are their own readings, never saved — they
  // count nothing and keep nothing of what changed (they kept every sid put, 101 bytes a record for good).
  #isSaved = true;
  // The sids whose row was put for a record held, not landed (src/entries.js `hold`): counted by the landing, once.
  #held = new Set();
  #isLoaded = false;
  #sorted = null;
  #sortedSids = new Map();
  // A collection's sealed records by type — a Set, kept by every insert and remove of a sealed row — and the sorted
  // listing a query reads: built from the set once, kept until a sealed record of the collection comes or goes (a
  // plain write never touches it; a collection without sealed records answers the one frozen EMPTY).
  #sealed = new Map();
  #sealedSorted = new Map();
  #text;
  #textPending = new Map();
  #logger;
  // Moved by every put, a definition, an adoption, a load: what a query result is current as of.
  #generation = 0;
  // The generation per collection — the last `#generation` a put, a definition moved it to — and the floor every
  // collection stands at since the last load or adopt: what a query result of a collection is current as of.
  #typeGen = new Map();
  #floor = 0;
  // Moved by every definition (`define`): what a cursor's plan, and a cached result's key, are made under.
  #defGeneration = 0;

  constructor({
    store = null,
    rows = null,
    fsi = null,
    path = null,
    entities,
    text = new Map(),
    logger = null,
    version = null,
    saved = true,
  }) {
    // A text store given (a kv namespace), a rows store (a native engine's:
    // `load()` → `{ indexes, stamp, rows }` | null, `save(indexes, stamp, { all,
    // changed, whole })` — the rows kept as they are, or a row at a time: `all()`
    // every row, `changed` the sids put since the last save, `whole` when the
    // store holds none of this catalog's rows), else the `index` directory of an fsi at `path`.
    this.#rowStore = rows;
    this.#store = store ?? (rows === null ? fsiNamespace(fsi, `${path}/index`) : null);
    this.#text = text;
    this.#logger = logger;
    this.#isSaved = saved;
    // The schema version the rows are derived under (a row is a reading through the lens): part of what a row
    // several writers share was made with (`#rowKeys`).
    this.#version = version;
    for (const entry of entities) {
      const name = entry[0];
      const def = entry[1];
      this.#defs.set(name, defOf(def));
    }
    this.#rekey();
  }

  // What a persisted catalog must have been built with to be reused: the
  // collections, their indexes, unique keys and search fields.
  #rekey() {
    const shape = [];
    for (const entry of this.#defs) {
      const name = entry[0];
      const def = entry[1];
      shape.push([name, def.index, def.indexes, def.unique, def.search]);
    }
    // The format rides in the key: rows saved in another shape are not reused, by a file or a row store.
    this.#indexKey = keyOf([FORMAT, shape]);
    this.#rowKeys = new Map();
    for (let i = 0; i < shape.length; i++) this.#rowKeys.set(shape[i][0], keyOf([FORMAT, shape[i], this.#version]));
    this.#noDefKey = keyOf([FORMAT, null, this.#version]);
  }

  // The stamp of a row of `type`, as this catalog derives one.
  #rowKeyOf(type) {
    return (type === null ? undefined : this.#rowKeys.get(type)) ?? this.#noDefKey;
  }

  /** The declared indexes of a collection — the keys as field lists, the sorted indexes kept. Shared: read it, do not edit it. */
  indexes(type) {
    return this.#defs.get(type)?.indexes ?? [];
  }

  /**
   * The rows a plan (src/query/plan.js) reads from a sorted index, in its
   * order — the rows whose first keys are `prefix`, within `range` on the
   * key after it (`{ lower: { value, inclusive }, upper }`, either side
   * open: closed at the rank's floor or ceiling, so nothing of another kind
   * lies within), forward or backward (`desc`) — as a pull: `next()` a sid,
   * or null past the last; `sorted` whether the sids come in the index's
   * order (no key holds an array); `estimate` how many entries lie between
   * the edges (the rows, where sorted). `after` (a page's edge: the order's
   * keys, which are the index's from the prefix on, and the sid) begins the
   * scan after it where it is sorted. The rows whose array passed the cap
   * (keyed whole) come last, every scan: the predicate decides.
   */
  scan(type, plan, after = null) {
    const { index, prefix, range, desc: isDescending } = plan;
    const held = this.#keyed.get(type)?.get(index.join(','));
    if (held === undefined) return { next: () => null, sorted: true, estimate: 0 };
    if (plan.in !== undefined && plan.in !== null) return this.#scanIn(type, plan, after, held);
    const { sorted } = held;
    const k = prefix.length;
    const edges = closed(range);
    let from =
      edges.lower === null
        ? sorted.seek(prefix, k, null, true)
        : sorted.seek(prefix.concat([edges.lower.value]), k + 1, null, edges.lower.inclusive);
    let to =
      edges.upper === null
        ? sorted.seek(prefix, k, null, false)
        : sorted.seek(prefix.concat([edges.upper.value]), k + 1, null, !edges.upper.inclusive);
    const isExact = held.multi === 0 && held.overflow.size === 0;
    let startAt = null;
    if (after !== null && isExact) {
      // The first entry past the edge. Forward, the scan begins there; backward, the rest of the edge's group
      // (the sids above the edge's) comes first, then the groups below it — or, the edge last of its group, the
      // groups below alone.
      const probe = prefix.concat(after.keys);
      const past = sorted.seek(probe, probe.length, after.sid, false);
      if (!isDescending) {
        if (isBeforePosition(from, past)) from = past;
      } else if (isBeforePosition(past, to) && sorted.holds(past, probe, probe.length)) startAt = past;
      else {
        const group = sorted.seek(probe, probe.length, null, true);
        if (isBeforePosition(group, to)) to = group;
      }
    }
    const estimate = Math.max(0, sorted.ordinal(to) - sorted.ordinal(from));
    const iterator = sorted.iterate(from, to, isDescending, startAt);
    // An array keyed per element lists a row once per element in range, and a row keyed whole may lie in the
    // range as well: each sid once.
    const seen = isExact ? null : new Set();
    const overflow = isExact ? null : [...held.overflow];
    let overflowIndex = 0;
    const next = () => {
      for (;;) {
        let sid = iterator.next();
        if (sid === null) {
          if (overflow === null || overflowIndex >= overflow.length) return null;
          sid = overflow[overflowIndex++];
        }
        if (seen !== null) {
          if (seen.has(sid)) continue;
          seen.add(sid);
        }
        return sid;
      }
    };
    return { next, sorted: isExact, estimate };
  }

  // A `$in` on the field after the prefix: one sub-scan per value, in key order (the values descending for
  // `desc`), concatenated. A page's edge falls in one of them — the value its first key holds — the values before
  // it are skipped whole, the ones after come whole.
  #scanIn(type, plan, after, held) {
    const { index, prefix, range, desc: isDescending } = plan;
    const values = plan.in.values.toSorted(compare);
    if (isDescending) values.reverse();
    const parts = [];
    let estimate = 0;
    for (let i = 0; i < values.length; i++) {
      let edge = null;
      if (after !== null) {
        const order = compare(values[i], after.keys[0]);
        if (isDescending ? order > 0 : order < 0) continue;
        if (order === 0) edge = { keys: after.keys.slice(1), sid: after.sid };
      }
      const part = this.scan(type, { index, prefix: prefix.concat([values[i]]), range, desc: isDescending }, edge);
      estimate += part.estimate;
      parts.push(part);
    }
    const isExact = held.multi === 0 && held.overflow.size === 0;
    const seen = isExact ? null : new Set();
    let i = 0;
    const next = () => {
      for (;;) {
        if (i >= parts.length) return null;
        const sid = parts[i].next();
        if (sid === null) {
          i++;
          continue;
        }
        if (seen !== null) {
          if (seen.has(sid)) continue;
          seen.add(sid);
        }
        return sid;
      }
    };
    return { next, sorted: isExact, estimate };
  }

  /** How many entries a plan's scan would walk: a bound on the rows it yields, exact where it comes sorted. */
  estimate(type, plan) {
    return this.scan(type, plan, null).estimate;
  }

  /** How many rows hold any of `values` under `field` — the posting lists' sizes summed; 0 where the field is not indexed. */
  cardinality(type, field, values) {
    const list = this.#eq.get(type)?.get(field);
    if (list === undefined) return 0;
    let count = 0;
    for (let i = 0; i < values.length; i++) count += list.get(keyOf(values[i]))?.size ?? 0;
    return count;
  }

  /** The sids holding any of `values` under `field`: a fresh Set, the posting lists' union (empty where none is indexed). */
  posting(type, field, values) {
    const out = new Set();
    const list = this.#eq.get(type)?.get(field);
    if (list === undefined) return out;
    for (let i = 0; i < values.length; i++) {
      const held = list.get(keyOf(values[i]));
      if (held !== undefined) {
        for (const sid of held) out.add(sid);
      }
    }
    return out;
  }

  /** How many live records the collection holds. */
  live(type) {
    return this.#byType.get(type)?.size ?? 0;
  }

  // A row's entries into the type's sorted indexes, or out of them.
  #key(type, sid, fields, def, into) {
    let byIndex = this.#keyed.get(type);
    if (byIndex === undefined) {
      if (!into) return;
      byIndex = new Map();
      for (let i = 0; i < def.indexes.length; i++) {
        const key = def.indexes[i];
        const held = { fields: key, sorted: new SortedIndex(key.length), multi: 0, overflow: new Set(), pending: null };
        if (this.#isBulk) held.pending = [];
        byIndex.set(key.join(','), held);
      }
      this.#keyed.set(type, byIndex);
    }
    for (const held of byIndex.values()) this.#keyInto(held, sid, fields, into);
  }

  // One row into one sorted index, or out of it: `multi` counts the rows keyed per element (a scan is sorted again
  // once the last leaves), `overflow` the sids whose array passed the cap (keyed whole; every scan yields them). Under
  // a bulk build the entries wait for one sort (`#endBulk`).
  #keyInto(held, sid, fields, into) {
    const { tuples, multi, overflow } = keysOf(fields, held.fields);
    if (multi) held.multi += into ? 1 : -1;
    if (overflow) {
      if (into) held.overflow.add(sid);
      else held.overflow.delete(sid);
    }
    for (let i = 0; i < tuples.length; i++) {
      if (!into) {
        if (!held.sorted.remove(tuples[i], sid) && held.pending !== null) unqueue(held.pending, sid);
      } else if (held.pending !== null) held.pending.push({ keys: tuples[i], sid });
      else held.sorted.insert(tuples[i], sid);
    }
  }

  // A bulk build begun: every sorted index queues what comes until `#endBulk` sorts it once.
  #beginBulk() {
    this.#isBulk = true;
    for (const byIndex of this.#keyed.values()) {
      for (const held of byIndex.values()) {
        if (held.pending === null) held.pending = [];
      }
    }
  }

  #endBulk() {
    this.#isBulk = false;
    for (const byIndex of this.#keyed.values()) {
      for (const held of byIndex.values()) {
        if (held.pending === null) continue;
        held.sorted.build(held.pending);
        held.pending = null;
      }
    }
  }

  /**
   * Defines collection `name` after the catalog was built (`addCollections`),
   * or forgets its definition (`def` null, `removeCollection`): the rows of
   * the type keep their place and lose what was indexed of them — the caller
   * indexes the records again — and `$text` reads `index` from then on (null:
   * no search). A catalog saved before is not reused by a reopen under
   * other definitions: it is rebuilt from the records.
   */
  define(name, def, index = null) {
    const sids = [...(this.#byType.get(name) ?? [])];
    const rows = [];
    // Under the definition the rows were posted under: the postings, the unique keys and the sorted indexes go
    // whole, first — then each row, bare.
    this.#eq.delete(name);
    this.#unique.delete(name);
    this.#keyed.delete(name);
    for (let i = 0; i < sids.length; i++) {
      const row = bare(this.#rows.get(sids[i]));
      this.#remove(sids[i]);
      rows.push(row);
    }
    if (def === null) this.#defs.delete(name);
    else this.#defs.set(name, defOf(def));
    if (index === null) this.#text.delete(name);
    else this.#text.set(name, index);
    for (const entry of this.#textPending) {
      const sid = entry[0];
      const pending = entry[1];
      if (pending.type === name) this.#textPending.delete(sid);
    }
    // The bare rows back, their sorted indexes built once (the caller indexes the records again).
    this.#beginBulk();
    for (let i = 0; i < sids.length; i++) {
      this.#insert(sids[i], rows[i]);
      this.#mark(sids[i], rows[i]);
    }
    this.#endBulk();
    this.#rekey();
    this.#bump(name);
    this.#defGeneration++;
  }

  // The row's text into the entity's text index, or out of it. Derived
  // state never fails a write — the record is durable by now — so an index
  // that throws is logged (where there is a logger) and left as it is.
  // The text index follows the rows lazily: a put or a removal waits here,
  // the last one per sid, until a `$text` query asks — re-indexing a text on
  // every keystroke cost the whole text each time.
  #index(sid, row, kept) {
    if (row.text === undefined || !this.#text.has(row.type)) return;
    this.#textPending.set(sid, { type: row.type, text: kept ? row.text : null });
  }

  #flushText() {
    if (this.#textPending.size === 0) return;
    for (const entry of this.#textPending) {
      const sid = entry[0];
      const { type, text } = entry[1];
      const index = this.#text.get(type);
      try {
        if (text === null) index.remove(sid);
        else index.put(sid, text);
      } catch (error) {
        this.#logger?.warn({ event: 'catalog.search', sid, err: error });
      }
    }
    this.#textPending.clear();
  }

  get size() {
    return this.#rows.size;
  }

  /** A number that moves with every change of a record the catalog heard of: what a result is current as of. */
  get generation() {
    return this.#generation;
  }

  /** What a query result of `type` is current as of: moved by a put of a record of the collection, its definition, a load or an adopt. */
  generationOf(type) {
    const own = this.#typeGen.get(type);
    return own === undefined || own < this.#floor ? this.#floor : own;
  }

  #bump(type) {
    this.#typeGen.set(type, ++this.#generation);
  }

  /** A number that moves with every definition (`define`): what a plan, and a cached result's key, were made under. */
  get definitions() {
    return this.#defGeneration;
  }

  /** Puts since the last save. */
  get dirty() {
    return this.#dirty;
  }

  #remove(sid) {
    const row = this.#rows.get(sid);
    if (!row) return;
    this.#rows.delete(sid);
    this.#forgetLocalId(sid, row);
    this.#sorted = null;
    if (row.gone) return;
    this.#sortedSids.delete(row.type);
    this.#sortedSids.delete(ALL);
    if (row.encrypted) {
      drop(this.#sealed, row.type, sid);
      this.#sealedSorted.delete(row.type);
    }
    drop(this.#byType, row.type, sid);
    this.#index(sid, row, false);
    const def = row.type === null ? undefined : this.#defs.get(row.type);
    if (!def) return;
    // The type's structures may be gone already (`define` takes them whole, then the rows).
    const eq = this.#eq.get(row.type);
    if (eq !== undefined) {
      for (const field of Object.keys(row.fields)) post(eq.get(field), row.fields[field], sid, drop);
    }
    const unique = this.#unique.get(row.type);
    if (unique !== undefined) {
      for (const key of def.unique) {
        const value = this.#uniqueKey(row.fields, key);
        if (value !== null) drop(unique.get(key.join(',')), value, sid);
      }
    }
    this.#key(row.type, sid, row.fields, def, false);
  }

  /** The sids that hold `value` under the unique key `name` (its fields joined by `,`) of `type`, as the rows say. */
  holdersOf(type, name, value) {
    return this.#unique.get(type)?.get(name)?.get(value);
  }

  /** Every value the unique key `name` of `type` holds, with its holders: what a backfill of its reservations reads. */
  holdings(type, name) {
    return this.#unique.get(type)?.get(name) ?? new Map();
  }

  /** What unique key `key` reads as in the row of `sid` — null without a live, plain row (or a field missing). */
  rowUniqueKey(sid, key) {
    const row = this.#rows.get(sid);
    if (row === undefined || row.gone || row.encrypted || row.fields === undefined) return null;
    return this.#uniqueKey(row.fields, key);
  }

  /** What unique key `key` (a field list) reads as in `data` — null when a field is missing. */
  uniqueKey(data, key) {
    const fields = {};
    for (const field of key) {
      const value = valueOf(data, field);
      if (value !== undefined) fields[field] = value;
    }
    return this.#uniqueKey(fields, key);
  }

  #uniqueKey(fields, key) {
    const parts = [];
    for (const field of key) {
      if (fields[field] === undefined) return null;
      parts.push(fields[field]);
    }
    return keyOf(parts);
  }

  // The map of the rows' `_id`s: made of every row at its first asking, the one kept after it.
  #localIds() {
    if (this.#byLocalId !== null) return this.#byLocalId;
    const sids = new Map();
    for (const entry of this.#rows) {
      const row = entry[1];
      if (row._id !== undefined) sids.set(row._id, entry[0]);
    }
    this.#byLocalId = sids;
    return sids;
  }

  // A row's `_id` taken out of the map and laid into it — where there is a map: none is made for a write.
  #forgetLocalId(sid, row) {
    const sids = this.#byLocalId;
    if (sids !== null && row._id !== undefined && sids.get(row._id) === sid) sids.delete(row._id);
  }

  #keepLocalId(sid, row) {
    if (this.#byLocalId !== null && row._id !== undefined) this.#byLocalId.set(row._id, sid);
  }

  #insert(sid, row) {
    this.#rows.set(sid, row);
    this.#keepLocalId(sid, row);
    this.#sorted = null;
    if (row.gone) return;
    this.#sortedSids.delete(row.type);
    this.#sortedSids.delete(ALL);
    if (row.encrypted) {
      add(this.#sealed, row.type, sid);
      this.#sealedSorted.delete(row.type);
    }
    add(this.#byType, row.type, sid);
    this.#index(sid, row, true);
    const def = row.type === null ? undefined : this.#defs.get(row.type);
    if (!def) return;
    let eq = this.#eq.get(row.type);
    if (!eq) {
      eq = new Map();
      for (let i = 0; i < def.fields.length; i++) eq.set(def.fields[i], new Map());
      this.#eq.set(row.type, eq);
    }
    for (const field of Object.keys(row.fields)) post(eq.get(field), row.fields[field], sid, add);
    let unique = this.#unique.get(row.type);
    if (!unique) {
      unique = new Map();
      for (let i = 0; i < def.unique.length; i++) unique.set(def.unique[i].join(','), new Map());
      this.#unique.set(row.type, unique);
    }
    for (const key of def.unique) {
      const value = this.#uniqueKey(row.fields, key);
      if (value !== null) add(unique.get(key.join(',')), value, sid);
    }
    this.#key(row.type, sid, row.fields, def, true);
  }

  // A row changed since the last save: counted, and kept by sid for a rows store, which writes the rows that changed
  // — never for a text store, which writes them all (a sid put was kept for good there), nor by a catalog nobody
  // saves. A row put for a record HELD is counted by its landing instead: counted at both, a record was saved twice
  // as often, and a rows store wrote it twice, once without its `_id`.
  #mark(sid, row, isHeld = false) {
    if (!this.#isSaved) return;
    if (isHeld) return void this.#held.add(sid);
    this.#held.delete(sid);
    this.#dirty++;
    if (this.#rowStore !== null) this.#changed.set(sid, row);
  }

  /**
   * Records what `sid` is now: `null` for a record with no file any more,
   * `{ type, v, gone: true }` for a tombstone (deleted or purged, the file
   * stays), `{ type, v, encrypted: true }` for a sealed record, `{ type, v,
   * data }` for a live one — `data` as it reads (the lens applied). `isHeld`: the
   * record is held, not landed — the row counted, and saved, once it lands.
   */
  put(sid, view, isHeld = false) {
    const was = this.#rows.get(sid);
    const before = was && !was.gone ? was.type : null;
    const isGone = view !== null && view.gone === true;
    // A tombstone's view may name no collection (its data is empty): the row keeps the one it had — unless the
    // record was purged, which erases the collection with it.
    const kept = isGone && view.purged !== true && was !== undefined ? was.type : null;
    let type = null;
    if (view !== null) type = typeof view.type === 'string' ? view.type : kept;
    // A result of the collection the record was of, or joins, is of before this put — a no-op put too: the record
    // may read as another where the row does not say.
    if (before !== null) this.#bump(before);
    if (type !== null && type !== before) this.#bump(type);
    const row = view === null ? null : this.#rowFrom(view, was, type);
    // The row the catalog holds already: nothing to post again, nothing to
    // sort or save — but a watcher reads more than the row, so it hears of
    // the change (`false`: the row stayed; a covered cursor need not run).
    if (was !== undefined && row !== null && sameRow(was, row)) {
      // The landing of a row put held: counted now.
      if (!isHeld && this.#held.has(sid)) this.#mark(sid, row);
      if (before !== null) this.#wake(before, false, sid, 'update');
      return;
    }
    // A live row of the collection it was of, changed: only what reads a changed field is kept up — the postings,
    // the unique keys and the sorted indexes of those fields; the sorted sid lists stay (the sid set did not move).
    const isLiveRow = was !== undefined && row !== null && !was.gone && !row.gone && !was.encrypted && !row.encrypted;
    const same = isLiveRow && type !== null && type === was.type ? this.#defs.get(type) : undefined;
    if (same !== undefined) {
      this.#update(sid, was, row, same);
      this.#mark(sid, row, isHeld);
      return void this.#wake(type, true, sid, 'update');
    }
    this.#remove(sid);
    this.#mark(sid, row, isHeld);
    // The collection the record was of hears an update, or its leaving (gone,
    // or of another collection now); the one it joins hears an insert.
    if (before !== null) this.#wake(before, true, sid, !isGone && type === before ? 'update' : 'remove');
    if (!isGone && type !== null && type !== before) this.#wake(type, true, sid, 'insert');
    if (row !== null) this.#insert(sid, row);
  }

  // The row a view is kept as: its collection (`type`, decided by the caller: a tombstone keeps the one it had), its
  // version, the values of the declared fields, the text of the search fields — and the storage's own id of the
  // record where the engine says one (src/engine.js `localId`), kept by a put that does not know it — a record
  // written before it landed, a tombstone — from the row before.
  #rowFrom(view, was, type) {
    const isGone = view.gone === true;
    const row = { type, v: view.v ?? null, encrypted: view.encrypted === true, fields: {} };
    const localId = view._id ?? was?._id;
    if (localId !== undefined) row._id = localId;
    if (isGone) {
      row.gone = true;
      if (Array.isArray(view.deleted)) row.deleted = view.deleted;
    }
    const def = type === null || isGone ? undefined : this.#defs.get(type);
    if (def && !row.encrypted) {
      for (const field of def.fields) {
        // `_id` is the row's, never the data's: an index over it (`index: ['_id']`) keys the storage's id.
        const value = field === '_id' ? row._id : valueOf(view.data, field);
        if (value !== undefined) row.fields[field] = value;
      }
      if (def.search.length > 0) {
        const text = textOf(view.data, def.search);
        if (text.length > 0) row.text = text;
      }
    }
    return row;
  }

  /**
   * The row `put(sid, view)` will keep, as several writers land it WITH the record (a write set's `catalog` member,
   * src/engine.js): stamped with what it was derived under (`h`), so an instance of another build reads the record
   * instead of taking it. Nothing of the catalog moves: the put comes once the set landed.
   */
  staged(sid, view) {
    const was = this.#rows.get(sid);
    const isGone = view.gone === true;
    const kept = isGone && view.purged !== true && was !== undefined ? was.type : null;
    const type = typeof view.type === 'string' ? view.type : kept;
    return { ...this.#rowFrom(view, was, type), h: this.#rowKeyOf(type) };
  }

  /** The row held of `sid` as `staged` stamps one — what an opener lays for a record that had none — or null. */
  shared(sid) {
    const row = this.#rows.get(sid);
    return row === undefined ? null : { ...row, h: this.#rowKeyOf(row.type) };
  }

  /**
   * Takes the rows several writers landed with their records (`[sid, row]` as the engine kept them) where they were
   * derived under this catalog's definition of their collection and its schema version — or are of a collection it
   * defines none of, whose fields and text it keeps none of — and adds the sids taken to `taken`. A row of another
   * definition, or one that is no row, is left for its record to be read. A page at a time, between `beginShared()`
   * and `endShared()`: the rows are listed in pages (`catalog.rows({ after, limit })`).
   */
  adoptShared(pairs, taken) {
    for (let i = 0; i < pairs.length; i++) {
      const sid = pairs[i][0];
      const kept = pairs[i][1];
      if (!isObject(kept)) continue;
      const type = typeof kept.type === 'string' ? kept.type : null;
      const isDefined = type !== null && this.#defs.has(type);
      if (isDefined && kept.h !== this.#rowKeys.get(type)) continue;
      const row = { type, v: kept.v ?? null, encrypted: kept.encrypted === true, fields: {} };
      if (isDefined && isObject(kept.fields)) row.fields = kept.fields;
      if (typeof kept._id === 'string' || typeof kept._id === 'number') row._id = kept._id;
      if (kept.gone === true) {
        row.gone = true;
        if (Array.isArray(kept.deleted)) row.deleted = kept.deleted;
      } else if (isDefined && typeof kept.text === 'string') row.text = kept.text;
      // A row landed with the record's making was derived before the engine gave it its `_id`: an index over the
      // id is keyed here.
      if (row._id !== undefined && !row.gone && !row.encrypted && this.#idIndexed(type)) row.fields._id = row._id;
      this.#remove(sid);
      this.#insert(sid, row);
      taken.add(sid);
    }
    return taken;
  }

  /** The rows several writers landed are taken from here on, a page at a time (`adoptShared`): one bulk build. */
  beginShared() {
    this.#isLoaded = false;
    this.#floor = ++this.#generation;
    this.#beginBulk();
  }

  /** The rows taken: the bulk build sorted once, nothing of them to save. */
  endShared() {
    this.#endBulk();
    this.#dirty = 0;
    this.#changed.clear();
  }

  // Whether a collection declares an index over the storage's own id of its records.
  #idIndexed(type) {
    const fields = type === null ? undefined : this.#defs.get(type)?.fields;
    if (fields === undefined) return false;
    for (const field of fields) {
      if (field === '_id') return true;
    }
    return false;
  }

  // A live row changed within its collection: the fields whose values moved, and what reads them — a posting
  // list, a unique key, a sorted index — taken out under the old value and put under the new; the text, where
  // it changed. Nothing else is touched.
  #update(sid, was, row, def) {
    this.#rows.set(sid, row);
    if (was._id !== row._id) {
      this.#forgetLocalId(sid, was);
      this.#keepLocalId(sid, row);
    }
    const changed = new Set();
    for (const field of Object.keys(was.fields)) {
      if (!isSameValue(was.fields[field], row.fields[field])) changed.add(field);
    }
    for (const field of Object.keys(row.fields)) {
      if (!Object.hasOwn(was.fields, field)) changed.add(field);
    }
    const eq = this.#eq.get(row.type);
    for (const field of changed) {
      const list = eq.get(field);
      if (list === undefined) continue;
      if (was.fields[field] !== undefined) post(list, was.fields[field], sid, drop);
      if (row.fields[field] !== undefined) post(list, row.fields[field], sid, add);
    }
    const unique = this.#unique.get(row.type);
    for (const key of def.unique) {
      if (!touches(key, changed)) continue;
      const before = this.#uniqueKey(was.fields, key);
      const after = this.#uniqueKey(row.fields, key);
      if (before === after) continue;
      if (before !== null) drop(unique.get(key.join(',')), before, sid);
      if (after !== null) add(unique.get(key.join(',')), after, sid);
    }
    const byIndex = this.#keyed.get(row.type);
    if (byIndex !== undefined) {
      for (const held of byIndex.values()) {
        if (!touches(held.fields, changed)) continue;
        this.#keyInto(held, sid, was.fields, false);
        this.#keyInto(held, sid, row.fields, true);
      }
    }
    if (was.text !== row.text) {
      if (row.text === undefined) this.#index(sid, was, false);
      else this.#index(sid, row, true);
    }
  }

  /** Whether `$text` can be asked of this collection: it has search fields and an index. */
  searches(type) {
    return this.#text.has(type);
  }

  /** Whether `sid` is a live record (an encrypted one counts; a tombstone does not). */
  has(sid) {
    const row = this.#rows.get(sid);
    return row !== undefined && !row.gone;
  }

  /** Every sid with a file — live, encrypted or a tombstone — sorted, cached until the next put. */
  all() {
    if (this.#sorted === null) {
      const sorted = [...this.#rows.keys()];
      sorted.sort();
      this.#sorted = sorted;
    }
    return this.#sorted;
  }

  /** The fields of a collection the catalog holds — what a covered query may read. Shared: read it, do not edit it. */
  indexed(type) {
    return this.#defs.get(type)?.indexed ?? new Set();
  }

  /**
   * Calls `fn(changed, sid, action)` after every change to a record of
   * `type` — `changed` false when the record's catalog row stayed as it was,
   * `action` what the change was to the collection: `insert`, `update` or
   * `remove` (deleted, purged, encrypted, or of another collection now);
   * returns the unsubscribe.
   */
  subscribe(type, fn) {
    let fns = this.#watchers.get(type);
    if (!fns) this.#watchers.set(type, (fns = new Set()));
    fns.add(fn);
    return () => {
      fns.delete(fn);
      if (fns.size === 0) this.#watchers.delete(type);
    };
  }

  #wake(type, changed, sid, action) {
    const fns = this.#watchers.get(type);
    if (!fns) return;
    // A copy: a watcher may unsubscribe, or subscribe another, while it is called.
    const called = [...fns];
    for (const fn of called) fn(changed, sid, action);
  }

  row(sid) {
    return this.#rows.get(sid) ?? null;
  }

  /**
   * Gives the row of `sid` the storage `_id` its landing answered (src/engine.js), and nothing else: the record did
   * not change, so no watcher hears of it and no cached result is read again — a row read before the landing keeps
   * no `_id` until the record changes (`localIdOf` is the one to ask) — and the row is saved. A row with no `_id`
   * yet, or another, only.
   */
  adoptLocalId(sid, localId) {
    const row = this.#rows.get(sid);
    if (row === undefined) return;
    if (localId === undefined || row._id === localId) {
      // The landing of a row put held, with no `_id` to give: counted now.
      if (this.#held.has(sid)) this.#mark(sid, row);
      return;
    }
    const def = row.type === null || row.gone || row.encrypted ? undefined : this.#defs.get(row.type);
    let isIndexedById = false;
    for (const field of def?.fields ?? []) {
      if (field === '_id') isIndexedById = true;
    }
    if (isIndexedById) {
      // Keyed by an index over `_id` too: the row taken out and put back under it, as a changed field is.
      this.#update(sid, row, { ...row, fields: { ...row.fields, _id: localId }, _id: localId }, def);
    } else {
      this.#forgetLocalId(sid, row);
      row._id = localId;
      this.#keepLocalId(sid, row);
    }
    this.#mark(sid, row);
  }

  /** The sid of the record whose storage `_id` is `localId`, or null. */
  sidOf(localId) {
    return this.#localIds().get(localId) ?? null;
  }

  /**
   * Every live sid (tombstones left out), or those of one collection, sorted
   * — cached until a record of the collection changes. Shared: read it, do
   * not edit it.
   */
  sids(type) {
    const key = type === undefined ? ALL : type;
    let sorted = this.#sortedSids.get(key);
    if (sorted !== undefined) return sorted;
    if (type !== undefined) {
      sorted = [...(this.#byType.get(type) ?? [])];
      sorted.sort();
    } else {
      sorted = [];
      for (const entry of this.#rows) {
        const sid = entry[0];
        const row = entry[1];
        if (!row.gone) sorted.push(sid);
      }
      sorted.sort();
    }
    this.#sortedSids.set(key, sorted);
    return sorted;
  }

  /**
   * The sealed (encrypted) records of a collection, sorted by sid — rows with no fields, which no index knows: a
   * query reads them whole at the key holder. The set is kept per put; the sorted listing is built from it once and
   * stays until a sealed record of the collection comes or goes — a plain write costs it nothing. Shared: read it.
   */
  sealed(type) {
    const set = this.#sealed.get(type);
    if (set === undefined) return EMPTY;
    let sorted = this.#sealedSorted.get(type);
    if (sorted !== undefined) return sorted;
    sorted = [...set];
    sorted.sort();
    this.#sealedSorted.set(type, sorted);
    return sorted;
  }
  /**
   * The sids a query over `entity` can only match, from the indexed fields
   * it names by equality (`field: value`, `{ $eq }`, `{ $in }`) — at the top
   * level and down every `$and` branch; an `$or` narrows when each of its
   * branches does: the intersection of their posting lists. `null` when no
   * indexed field is named — then every record of the collection is a
   * candidate.
   */
  candidates(entity, query) {
    const def = this.#defs.get(entity);
    if (!def || !isObject(query) || Array.isArray(query)) return null;
    // `$text` seeds the candidates with the index's ranking, best first;
    // every equality then narrows that order rather than replacing it.
    const index = this.#text.get(entity);
    if (index !== undefined && typeof query.$text === 'string') this.#flushText();
    let ranked = index !== undefined && typeof query.$text === 'string' ? this.#ranked(index, query.$text) : null;
    // `_id` — the storage's id (src/engine.js), one record each — by the map of every row's, and `sid` — the
    // record's own — by the rows: an equality or a `$in`, the records of this entity alone.
    const byLocalId = Object.hasOwn(query, '_id') ? this.#byLocalIdOf(entity, query._id) : null;
    if (byLocalId !== null) ranked = ranked === null ? byLocalId : meet(ranked, byLocalId);
    const bySid = Object.hasOwn(query, 'sid') ? this.#bySidOf(entity, query.sid) : null;
    if (bySid !== null) ranked = ranked === null ? bySid : meet(ranked, bySid);
    const eq = this.#eq.get(entity);
    if (!eq) return ranked;
    return this.#narrow(eq, query, ranked);
  }

  // The sids of `entity` a condition on `_id` names: a value, `{ $eq }` or `{ $in: [...] }`; null for another
  // condition. A record of another collection is no candidate: its `_id` matched a query of this one.
  #byLocalIdOf(entity, condition) {
    const values = valuesOf(condition);
    if (values === null) return null;
    const found = new Set();
    const sids = this.#localIds();
    for (let i = 0; i < values.length; i++) {
      const sid = sids.get(values[i]);
      if (sid !== undefined && this.#isLiveOf(sid, entity)) found.add(sid);
    }
    return found;
  }

  // The sids of `entity` a condition on `sid` names, as `#byLocalIdOf` reads one on `_id`.
  #bySidOf(entity, condition) {
    const values = valuesOf(condition);
    if (values === null) return null;
    const found = new Set();
    for (let i = 0; i < values.length; i++) {
      if (typeof values[i] === 'string' && this.#isLiveOf(values[i], entity)) found.add(values[i]);
    }
    return found;
  }

  #isLiveOf(sid, entity) {
    const row = this.#rows.get(sid);
    return row !== undefined && !row.gone && row.type === entity;
  }

  // A fresh Set in the index's order: never the index's own structures.
  #ranked(index, text) {
    const found = new Set();
    for (const hit of index.query(text)) {
      if (isObject(hit) && typeof hit.sid === 'string') found.add(hit.sid);
    }
    return found;
  }

  #narrow(eq, query, seed = null) {
    let result = seed;
    for (const key of Object.keys(query)) {
      const condition = query[key];
      if (key === '$and') {
        if (!Array.isArray(condition)) continue;
        for (let i = 0; i < condition.length; i++) {
          const sub = condition[i];
          const found = i in condition && isObject(sub) && !Array.isArray(sub) ? this.#narrow(eq, sub) : null;
          if (found !== null) result = meet(result, found);
        }
      } else if (key === '$or') {
        // One branch that cannot narrow is the whole collection; a hole of the caller's list is no branch, as the
        // predicate skips it (src/query/cursor.js).
        if (!Array.isArray(condition) || condition.length === 0) continue;
        const union = new Set();
        let isWhole = false;
        for (let i = 0; i < condition.length; i++) {
          if (!(i in condition)) continue;
          const sub = condition[i];
          const found = isObject(sub) && !Array.isArray(sub) ? this.#narrow(eq, sub) : null;
          if (found === null) {
            isWhole = true;
            break;
          }
          for (const sid of found) union.add(sid);
        }
        if (!isWhole) result = meet(result, union);
      } else if (eq.has(key)) {
        let values = null;
        if (!isObject(condition) || Array.isArray(condition)) values = [condition];
        else if (Object.hasOwn(condition, '$eq')) values = [condition.$eq];
        else if (Array.isArray(condition.$in)) values = condition.$in;
        else continue;
        const posting = eq.get(key);
        const found = new Set();
        for (let i = 0; i < values.length; i++) {
          if (!(i in values)) continue; // a hole of a caller's $in is no value, as the predicate skips it
          for (const sid of posting.get(keyOf(values[i])) ?? []) found.add(sid);
        }
        result = meet(result, found);
      }
      if (result !== null && result.size === 0) break;
    }
    return result;
  }

  /**
   * The unique keys `data` would collide on, were it the record `sid`:
   * `[{ fields, other }]`, `other` being a sid already holding that key.
   */
  uniqueConflicts(entity, sid, data) {
    const def = this.#defs.get(entity);
    const unique = this.#unique.get(entity);
    if (!def || !unique) return [];
    const conflicts = [];
    for (const key of def.unique) {
      const fields = {};
      for (const field of key) {
        const value = valueOf(data, field);
        if (value !== undefined) fields[field] = value;
      }
      const value = this.#uniqueKey(fields, key);
      if (value === null) continue;
      for (const other of unique.get(key.join(','))?.get(value) ?? []) {
        if (other !== sid) conflicts.push({ fields: [...key], other });
      }
    }
    return conflicts;
  }

  /**
   * Reads the persisted catalog; `{ stamp }` (the log position it reflects)
   * when it was built for these indexes, `null` when absent, unreadable or
   * built for others — a rebuild is the caller's.
   */
  /** The rows as they are, `[sid, row]` pairs — shared objects, never edited in place. */
  rows() {
    return [...this.#rows];
  }

  /** Takes rows as `rows()` hands them out — a copy of another catalog, under the same definitions. */
  adopt(rows) {
    this.#isLoaded = false;
    this.#floor = ++this.#generation;
    this.#beginBulk();
    for (const entry of rows) {
      const sid = entry[0];
      const row = entry[1];
      this.#remove(sid);
      this.#insert(sid, row);
      this.#mark(sid, row);
    }
    this.#endBulk();
  }

  // `strict: false` reuses a catalog saved under other indexes — a tag's,
  // where the rows say what existed and the indexes are those of its day.
  async load({ strict = true } = {}) {
    this.#floor = ++this.#generation;
    if (this.#rowStore !== null) return this.#loadRows(strict);
    const text = await this.#store.get(FILE);
    if (text === null) return null;
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      return null;
    }
    const isUsable =
      isObject(parsed) &&
      parsed.format === FORMAT &&
      (!strict || parsed.indexes === this.#indexKey) &&
      typeof parsed.stamp === 'string' &&
      Array.isArray(parsed.rows);
    if (!isUsable) return null;
    this.#beginBulk();
    for (const row of parsed.rows) {
      if (!Array.isArray(row) || typeof row[0] !== 'string') continue;
      const sid = row[0];
      const type = row[1];
      const version = row[2];
      const encrypted = row[3];
      const fields = row[4];
      const localId = row[5];
      const gone = row[6];
      const eighth = row[7];
      this.#remove(sid);
      const loaded = {
        type: typeof type === 'string' ? type : null,
        v: version ?? null,
        encrypted: encrypted === true,
        fields: isObject(fields) ? fields : {},
      };
      if (gone === true) {
        loaded.gone = true;
        if (Array.isArray(eighth) && typeof eighth[0] === 'number') loaded.deleted = eighth;
      } else if (typeof eighth === 'string') loaded.text = eighth;
      if (typeof localId === 'string' || typeof localId === 'number') loaded._id = localId;
      // Replayed through #insert: the text index is rebuilt here, under the
      // file's stamp, from the rows alone.
      this.#insert(sid, loaded);
    }
    this.#endBulk();
    this.#dirty = 0;
    return { stamp: parsed.stamp };
  }

  /**
   * Writes the catalog as of `stamp`, the log position it reflects. The rows
   * are taken before the first await, so a save may run while puts go on:
   * what lands during the write stays dirty for the next one.
   */
  // The rows a native engine kept, taken as they are: no text to parse.
  async #loadRows(strict) {
    const saved = await this.#rowStore.load();
    if (saved === null || (strict && saved.indexes !== this.#indexKey) || typeof saved.stamp !== 'string') return null;
    const rows = saved.rows;
    this.#beginBulk();
    for (let i = 0; i < rows.length; i++) {
      const pair = rows[i];
      const sid = pair[0];
      const row = pair[1];
      this.#remove(sid);
      this.#insert(sid, row);
    }
    this.#endBulk();
    this.#dirty = 0;
    this.#changed.clear();
    this.#isLoaded = true;
    return { stamp: saved.stamp };
  }

  async save(stamp) {
    if (this.#rowStore !== null) {
      const saved = this.#dirty;
      const changed = this.#changed;
      this.#changed = new Map();
      try {
        await this.#rowStore.save(this.#indexKey, stamp, { all: () => this.rows(), changed, whole: !this.#isLoaded });
      } catch (error) {
        // What this save carried is still to save: back under what changed since.
        for (const entry of changed) {
          const sid = entry[0];
          const row = entry[1];
          if (!this.#changed.has(sid)) this.#changed.set(sid, row);
        }
        throw error;
      }
      this.#isLoaded = true;
      this.#dirty -= saved;
      return;
    }
    const rows = [];
    for (const entry of this.#rows) {
      const sid = entry[0];
      const row = entry[1];
      const cells = [sid, row.type, row.v, row.encrypted, row.fields];
      const eighth = row.gone ? row.deleted : row.text;
      const isLonger = row.gone === true || eighth !== undefined;
      if (row._id !== undefined || isLonger) cells.push(row._id ?? null);
      if (isLonger) cells.push(row.gone === true);
      if (eighth !== undefined) cells.push(eighth);
      rows.push(cells);
    }
    const saved = this.#dirty;
    const text = JSON.stringify({ format: FORMAT, indexes: this.#indexKey, stamp, rows });
    await this.#store.put(FILE, text, { atomic: true });
    this.#dirty -= saved;
  }
}

module.exports = { rankOf, compare, valueOf, textOf, isTextIndex, Catalog };
