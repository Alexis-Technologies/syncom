'use strict';

// Devtools — the `@alexify/syncom/inspect` subpath: what a record is made
// of, and a copy of anything with the names and words taken out.
// `inspect(storage, sid)` reads the record raw — the data in the op model's
// terms, every field with its kind, what its metadata holds for it (a
// register's stamp, a counter's sums per stream, a set's slots, a block's
// runs and marks by count), whether it is reachable in the composed
// reading — and the log's entries of it, by seq. `anonymize(value)` hands
// back the same shape with every string replaced by a stable hash — sids,
// origins, actors, text — so a dump, a page or an op can leave the machine
// for a bug report without its words. No requires beyond the shapes, the
// composition, the symbols and the hash: nothing of the engine.

const { compose, decompose } = require('../compose.js');
const { asJson, isRecordSid, invalidSid, isPlainObject, own } = require('../shape.js');
const { SOURCE, PLUGINS } = require('../symbols.js');
const { sha256Now } = require('../crypto/sha256.js');
const { ArgumentError } = require('../argument-errors.js');

const count = (object) => (object ? Object.keys(object).length : 0);

// A field's kind from the metadata alone: a counter, a set, a block of a
// registered kind, else a register.
const kindOf = (meta, field, plugins) => {
  if (own(meta.counters, field) !== undefined) return 'counter';
  if (own(meta.sets, field) !== undefined) return 'set';
  const block = own(meta.blocks, field);
  if (block !== undefined) {
    const mod = own(plugins.byCode, block.k);
    return mod === undefined ? `block:${block.k}` : (own(mod.codes, block.k) ?? mod.name);
  }
  return 'register';
};

// What the metadata holds for a field, by kind — counts, stamps, sums.
const detail = (meta, field, kind) => {
  if (kind === 'register') return { stamp: own(meta.clock, field) ?? null };
  if (kind === 'counter') return { sums: asJson(meta.counters[field]) };
  if (kind === 'set') {
    const slots = meta.sets[field];
    const elements = Object.keys(slots);
    let live = 0;
    for (const element of elements) {
      const origins = slots[element];
      const keys = Object.keys(origins);
      for (let i = 0; i < keys.length; i++) {
        const slot = origins[keys[i]];
        if (slot[0] > slot[1]) {
          live++;
          break;
        }
      }
    }
    return { elements: elements.length, live };
  }
  const block = meta.blocks[field];
  const out = { k: block.k, ts: block.ts };
  if (block.runs !== undefined) out.runs = count(block.runs);
  if (block.moves !== undefined) {
    out.nodes = count(block.moves);
    let moves = 0;
    for (const node of Object.keys(block.moves)) moves += block.moves[node].length;
    out.moves = moves;
  }
  for (const map of ['cuts', 'ext', 'pos', 'vals', 'marks']) {
    if (block[map] !== undefined) out[map] = count(block[map]);
  }
  return out;
};

const isStorage = (value) =>
  Boolean(value) && typeof value.nodeId === 'string' && value.log !== undefined && value[SOURCE] !== undefined;

/**
 * What record `sid` is made of, raw: `present`, `encrypted`, `alive`, the
 * `data` in the op model's terms (every path a field) and the composed
 * `reading`, the reset stamps (`base`, `deleted`, `purged`), the schema
 * version `v`, every field with its `kind`, what the metadata holds for it
 * and whether it is `reachable` in the reading, and the `log` entries of
 * the record this node retains, by seq. Reads nothing through the lens or
 * the hooks; nothing is written.
 */
const inspect = async (storage, sid) => {
  if (!isStorage(storage)) throw new ArgumentError('inspect() takes a storage');
  if (!isRecordSid(sid)) throw invalidSid(sid);
  const { log } = storage;
  const logged = log.entriesOf(sid);
  const entries = [];
  for (let i = 0; i < logged.length; i++) {
    const entry = logged[i];
    const { op } = entry;
    entries.push({
      seq: entry.seq,
      eventId: log.formatId(entry.seq),
      type: op.type,
      origin: op.origin,
      stream: op.seq,
      ts: op.ts,
      scope: op.scope ?? '*',
      field: typeof op.key === 'string' ? op.key : null,
      actor: op.actor ?? null,
      message: op.msg ?? null,
      signed: op.sig !== undefined,
      skipped: entry.skipped === true,
      scrubbed: entry.scrubbed === true,
    });
  }
  const entry = await storage[SOURCE].entry(sid);
  const out = {
    sid,
    present: entry !== null,
    encrypted: false,
    alive: false,
    data: null,
    reading: null,
    fields: [],
    log: entries,
  };
  if (entry === null) return out;
  if (entry.encrypted) {
    return { ...out, encrypted: true, alive: true, data: asJson(entry.data), reading: asJson(entry.data) };
  }
  const { meta } = entry;
  const plugins = storage[PLUGINS];
  out.alive = meta.deleted === null && (meta.purged === undefined || meta.purged === null);
  out.data = asJson(entry.data);
  out.reading = out.alive ? asJson(compose(entry, plugins)) : null;
  out.base = meta.base;
  out.deleted = meta.deleted;
  out.purged = meta.purged ?? null;
  out.v = meta.v ?? null;
  const shown = out.alive ? decompose(out.reading, entry, plugins) : {};
  const names = new Set();
  const maps = [entry.data, meta.clock, meta.counters, meta.sets, meta.blocks];
  for (let i = 0; i < maps.length; i++) {
    const keys = Object.keys(maps[i]);
    for (let j = 0; j < keys.length; j++) names.add(keys[j]);
  }
  const sortedNames = [...names];
  sortedNames.sort();
  for (let i = 0; i < sortedNames.length; i++) {
    const field = sortedNames[i];
    const kind = kindOf(meta, field, plugins);
    out.fields.push({ field, kind, reachable: Object.hasOwn(shown, field), ...detail(meta, field, kind) });
  }
  return out;
};

// A string's stand-in: stable for one salt, so the same sid or word reads
// the same everywhere in the copy — the first 64 bits of the SHA-256 of the
// salt and the text, so the stand-ins of a large dump do not collide. A short
// word is found again by whoever holds the salt and guesses it, and by no one
// else: under xxHash32 a string of 14 bytes or fewer let the 128-bit salt
// shrink to one 32-bit state, and short values (names, cities, phone numbers)
// were found again without the salt. Cut to 64 bits, no length extension
// reaches past it. At once on both halves (src/crypto/sha256.js).
const hashed = (text, salt) => {
  const digest = sha256Now(`${salt}\n${text}`);
  let out = '~';
  for (let i = 0; i < 8; i++) out += (digest[i] < 16 ? '0' : '') + digest[i].toString(16);
  return out;
};

// A salt no one else has, for a copy that needs no stable hashes across calls.
const freshSalt = () => {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
  return out;
};

/**
 * A copy of `value` — a dump, a snapshot page, an op, anything JSON — with
 * every string replaced by a stable hash of it under `salt` (the same
 * string reads the same throughout), every key too unless `keys` is false
 * (a set's element is a key, and so is an origin in a clock or a vector);
 * numbers, booleans and nulls as they are, so the shape, the counts and the
 * stamps survive for a bug report. Pseudonymous, not anonymous: lengths and
 * numbers stay, and a guessable string is found again by whoever holds the
 * salt — a fresh random one when none is given. A value JSON cannot carry is
 * a `TypeError`.
 */
const anonymize = (value, { salt, keys = true } = {}) => {
  if (salt === undefined) salt = freshSalt();
  else if (typeof salt !== 'string') throw new ArgumentError('anonymize(): salt is a string');
  const walk = (item) => {
    if (typeof item === 'string') return hashed(item, salt);
    if (item === null || typeof item === 'number' || typeof item === 'boolean') return item;
    if (Array.isArray(item)) {
      const out = [];
      for (let i = 0; i < item.length; i++) out.push(walk(item[i]));
      return out;
    }
    if (isPlainObject(item)) {
      const out = {};
      for (const key of Object.keys(item)) out[keys ? hashed(key, salt) : key] = walk(item[key]);
      return out;
    }
    throw new ArgumentError(`anonymize() takes a JSON value; got ${typeof item}`);
  };
  return walk(value);
};

// What a plan asks for and gets: the index a query would be served by —
// its equalities first, then a range field, then the sort's fields — where
// none was (`scan` other than `index`), or where the sort was not the
// index's (`sortedByIndex` false). Null for a plan that is well served, or
// asks for nothing an index could give.
const wanted = (made) => {
  if (made.scan === 'text') return null;
  const { equalities, ranges, order } = made.uses;
  if (made.scan === 'index' && made.sortedByIndex) return null;
  const fields = [];
  const seen = new Set();
  const take = (field) => {
    if (seen.has(field)) return;
    seen.add(field);
    fields.push(field);
  };
  for (let i = 0; i < equalities.length; i++) take(equalities[i]);
  if (ranges.length > 0) take(ranges[0]);
  for (let i = 0; i < order.length; i++) take(order[i]);
  return fields.length === 0 ? null : fields;
};

const compareText = (a, b) => {
  if (a < b) return -1;
  return a > b ? 1 : 0;
};

const byAsked = (a, b) => b.queries - a.queries || compareText(a.entity, b.entity);

/**
 * Watches every plan the database's cursors make from here on and suggests
 * the indexes that would serve the queries no index served (or sorted):
 * `suggest()` → `[{ entity, index, queries }]`, the index a key of the
 * equalities, a range field and the sort, most asked for first; `stop()`
 * takes the watch off. A plan well served asks for nothing.
 */
const indexAdvisor = (storage) => {
  if (!isStorage(storage)) throw new ArgumentError('indexAdvisor() takes a database');
  const asked = new Map();
  const stop = storage[SOURCE].advise((entity, made) => {
    const fields = wanted(made);
    if (fields === null) return;
    const key = `${entity}\0${fields.join(',')}`;
    const held = asked.get(key);
    if (held === undefined) asked.set(key, { entity, index: fields, queries: 1 });
    else held.queries++;
  });
  return {
    suggest() {
      const out = [];
      for (const held of asked.values()) {
        out.push({ entity: held.entity, index: held.index.slice(), queries: held.queries });
      }
      out.sort(byAsked);
      return out;
    },
    stop,
  };
};

module.exports = { inspect, anonymize, indexAdvisor };
