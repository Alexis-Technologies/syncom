'use strict';

// Dumps (@alexify/syncom/dump): a database as JSON and back. `exportJSON`
// is every record a snapshot would hand a peer — live ones and tombstones,
// each with its meta, so another node joins it exactly — under a header
// (the node, the schema's version and hash, the kinds, the log position);
// `meta: false` is the live records as they read, data alone, for a reader
// that is no syncom. `exportPages` is the same a page at a time.
// `importJSON` takes a dump back: `merge` joins the records with their meta
// as a bootstrap does (one op per record, this node's own, so peers that
// resume from this node's log receive them too); `insert` writes each record
// under the same id as a plain write — a new op, a new stamp — as it READS
// here (its paths composed, through the lens from the version it is of), and
// takes a foreign dump (`{ records: [{ id, data }] }`) the same way. So a dump
// of an older schema version comes in either way; what could not be read right
// is refused whole before anything lands (ALX_ERR_SCHEMA_MISMATCH, `checkSchema`). `migrateStorage`
// moves a database between engines: `copy` is `copyEngine` — the same node on
// the new engine — `merge` an export of one open database imported into
// another, a new node that holds what the old one held. A record of a dump
// says whether it is dead (`deleted`, from its meta): an insert deletes those
// and writes the rest — a record revived above its tombstone is alive.
// Requires symbols.js, shape.js, errors.js, the engines' copy.js and blobs/register.js only.

const { SOURCE } = require('../symbols.js');
const { isPlainObject, isRecordId } = require('../shape.js');
const { SyncomError, ArgumentError } = require('../errors.js');
const { copyEngine } = require('../engines/copy.js');
const { FIELD, PREFIX, isName, isRegister } = require('../blobs/register.js');

const FORMAT = 1;
const PAGE = 500;

const isDatabase = (value) =>
  value !== null &&
  typeof value === 'object' &&
  typeof value.snapshot === 'function' &&
  typeof value.mergeSnapshot === 'function' &&
  typeof value.transact === 'function';

// The collections a dump keeps to: a Set of names, or null for every record.
const collectionSet = (collections) => {
  if (collections === undefined || collections === null) return null;
  if (!Array.isArray(collections)) throw new ArgumentError('collections must be an array of names');
  const set = new Set();
  for (let i = 0; i < collections.length; i++) {
    if (typeof collections[i] !== 'string') throw new ArgumentError('collections must be an array of names');
    set.add(collections[i]);
  }
  return set;
};

/**
 * The records of `db` a page at a time, in id order: each `{ id, data,
 * meta, deleted }` as a snapshot hands it (tombstones included; `deleted`
 * whether the meta reads as dead), or — `meta: false` — `{ id, data }` of
 * the live records as they read. `collections` keeps
 * to those (by the catalog's row), `scopes` to the records in them.
 */
const exportPages = async function* (db, { collections, scopes = null, meta = true, limit = PAGE } = {}) {
  if (!isDatabase(db)) throw new ArgumentError('exportPages() takes a database');
  if (!Number.isInteger(limit) || limit < 1) throw new ArgumentError('exportPages(): limit must be a positive integer');
  const only = collectionSet(collections);
  const source = db[SOURCE];
  let cursor = null;
  for (;;) {
    const page = await db.snapshot({ cursor, limit, scopes });
    if (source.otel?.enabled) source.otel.recordDump('export');
    const records = [];
    for (let i = 0; i < page.records.length; i++) {
      const record = page.records[i];
      if (only !== null) {
        const type = source.row(record.id)?.type ?? record.data?.$type;
        if (!only.has(type)) continue;
      }
      if (meta) records.push({ ...record, deleted: !source.alive(record) });
      else {
        const data = await source.load(record.id);
        if (data !== null) records.push({ id: record.id, data });
      }
    }
    if (records.length > 0) yield records;
    if (page.cursor === null) return;
    cursor = page.cursor;
  }
};

/**
 * The whole database as one JSON value: `{ format, node, schema, kinds,
 * eventId, vector, records }` — the records as `exportPages` hands them.
 */
const exportJSON = async (db, options = {}) => {
  if (!isDatabase(db)) throw new ArgumentError('exportJSON() takes a database');
  const records = [];
  for await (const page of exportPages(db, options)) {
    for (let i = 0; i < page.length; i++) records.push(page[i]);
  }
  const info = db.schemaInfo;
  return {
    format: FORMAT,
    node: db.nodeId,
    schema: info === null ? null : { version: info.version, hash: info.hash },
    kinds: db.kinds.slice(),
    eventId: db.log.lastEventId,
    vector: JSON.parse(JSON.stringify(db.vector)),
    meta: options.meta !== false,
    records,
  };
};

// The dump's records, checked: an array of `{ id, data }`, the id an id.
const recordsOf = (dump) => {
  if (!isPlainObject(dump) || !Array.isArray(dump.records)) {
    throw new ArgumentError('importJSON() takes a dump: { records }');
  }
  for (let i = 0; i < dump.records.length; i++) {
    const record = dump.records[i];
    if (!isPlainObject(record) || !isRecordId(record.id) || !isPlainObject(record.data)) {
      throw new ArgumentError(`importJSON(): record ${i} is not { id, data }`);
    }
  }
  return dump.records;
};

// A record's meta, or null where it carries none of syncom's: every one has a clock, and a foreign record may have a
// `meta` of its own making — read as one of ours, it would back nothing of the data and the data would be gone.
const metaOf = ({ meta }) => (isPlainObject(meta) && isPlainObject(meta.clock) ? meta : null);

// Whether a record of a dump is alive: by its meta, or by its own word where it carries none.
const isLive = (source, record) => {
  const meta = metaOf(record);
  return meta === null ? record.deleted !== true : source.alive({ meta });
};

// A reading as an insert lays it: each attachment a field of its own, `_attachments/<name>`, as a put writes it. One
// register of them all read the same, and then a `remove` of a name took nothing and no peer was sent the bytes.
// What is no register under the name (another database's stubs) stays where it was.
const laid = (data) => {
  const held = data[FIELD];
  if (!isPlainObject(held)) return data;
  const out = { ...data };
  delete out[FIELD];
  const rest = {};
  const names = Object.keys(held);
  for (let i = 0; i < names.length; i++) {
    if (isName(names[i]) && isRegister(held[names[i]])) out[PREFIX + names[i]] = held[names[i]];
    else rest[names[i]] = held[names[i]];
  }
  if (names.length === 0 || Object.keys(rest).length > 0) out[FIELD] = rest;
  return out;
};

const mismatched = (message, reason, expected, given) =>
  new SyncomError(`importJSON(): ${message}`, { code: 'ALX_ERR_SCHEMA_MISMATCH', reason, expected, given });

// Whether this database can read what the dump holds, decided whole before anything lands. An older version always:
// the lens reads it. A newer one only as a merge, which keeps the version a record is of — unless newer versions
// are held here, and a merge has no op to hold; an insert would stamp it as this version, and the next upgrade
// would migrate it twice. One version under two hashes is two schemas no migration stands between: the caller's word.
const checkSchema = (source, records, { mode, force, given, mine, version }) => {
  if (mode === 'insert' || source.isHolding()) {
    const remedy = mode === 'insert' ? 'merge it, or upgrade this node' : "ahead 'hold' takes it after an upgrade";
    for (let i = 0; i < records.length; i++) {
      const { id } = records[i];
      const meta = metaOf(records[i]);
      const held = meta === null ? version : (meta.v ?? 1);
      if (!(held > mine.version) || !isLive(source, records[i])) continue;
      const message = `record ${id} is of schema version ${held}, this database runs ${mine.version}: ${remedy}`;
      throw mismatched(message, 'version', mine.version, held);
    }
  }
  if (force || given === null || given.version !== mine.version) return;
  if (typeof given.hash !== 'string' || mine.hash === null || given.hash === mine.hash) return;
  const message = `the dump was made under another schema of version ${mine.version}; { force: true } takes it`;
  throw mismatched(message, 'hash', mine.hash, given.hash);
};

/**
 * A dump into `db`: `merge` joins the records with their meta as a
 * bootstrap does (every record needs its meta: a `meta: true` dump) —
 * what the source held, tombstones included, converged; `insert` writes
 * each record as it reads here, under its id as a plain write (a dead record
 * — by its meta, or `deleted: true` without one — is deleted; one revived
 * above its tombstone is alive) — new ops of this node — and takes a foreign
 * dump the same way. A dump of another format is a TypeError; one whose
 * records could not be read right here is ALX_ERR_SCHEMA_MISMATCH
 * (`checkSchema`; `force` takes another hash of this version, and nothing
 * else). Resolves to `{ mode, records }`.
 */
const importJSON = async (db, dump, { mode = 'merge', force = false, batch = PAGE } = {}) => {
  if (!isDatabase(db)) throw new ArgumentError('importJSON() takes a database');
  if (mode !== 'merge' && mode !== 'insert') throw new ArgumentError("importJSON(): mode is 'merge' or 'insert'");
  if (!Number.isInteger(batch) || batch < 1) throw new ArgumentError('importJSON(): batch must be a positive integer');
  if (dump.format !== undefined && dump.format !== FORMAT) {
    throw new ArgumentError(`importJSON(): a dump of format ${dump.format}; this build reads format ${FORMAT}`);
  }
  const records = recordsOf(dump);
  const given = isPlainObject(dump.schema) ? dump.schema : null;
  const source = db[SOURCE];
  const mine = db.schemaInfo;
  // What a record without a meta is of: the version of the node that read it out, or this one's where nobody says.
  const version = Number.isInteger(given?.version) ? given.version : (mine?.version ?? 1);
  if (mine !== null) checkSchema(source, records, { mode, force, given, mine, version });
  if (mode === 'merge') {
    for (let i = 0; i < records.length; i++) {
      if (!isPlainObject(records[i].meta)) {
        throw new ArgumentError(`importJSON(): record ${records[i].id} has no meta to merge`);
      }
    }
    for (let i = 0; i < records.length; i += batch) await db.mergeSnapshot(records.slice(i, i + batch));
    return { mode, records: records.length };
  }
  for (let i = 0; i < records.length; i += batch) {
    const page = records.slice(i, i + batch);
    if (source.otel?.enabled) source.otel.recordDump('import');
    // Read before the transaction, as each would read here: a migration is the application's, and may take its time.
    const readings = [];
    for (let k = 0; k < page.length; k++) {
      const { id, data } = page[k];
      const isWritten = isLive(source, page[k]);
      readings.push(isWritten ? laid(await source.reading({ id, data, meta: metaOf(page[k]) }, version)) : null);
    }
    await db.transact(async (tx) => {
      for (let k = 0; k < page.length; k++) {
        if (readings[k] === null) await tx.delete(page[k].id);
        else await tx.set(page[k].id, readings[k]);
      }
    });
  }
  return { mode, records: records.length };
};

/**
 * A database moved between engines: `copy` (`from`, `to` engines, `path`)
 * is `copyEngine` — the same node, its identity, log and vector, on the new
 * engine; `merge` (`from`, `to` open databases) exports `from` and merges
 * it into `to` — a new node that holds what the old one held. Resolves to
 * what the copy counted, or `{ mode, records }`.
 */
const migrateStorage = async ({ from, to, path, mode = 'copy', batch = PAGE, blobs } = {}) => {
  if (mode === 'copy') return copyEngine(from, to, { path, batch, blobs });
  if (mode !== 'merge') throw new ArgumentError("migrateStorage(): mode is 'copy' or 'merge'");
  if (!isDatabase(from) || !isDatabase(to)) {
    throw new ArgumentError('migrateStorage({ mode: "merge" }) takes two open databases');
  }
  let records = 0;
  for await (const page of exportPages(from, { limit: batch })) {
    await to.mergeSnapshot(page);
    records += page.length;
  }
  return { mode, records };
};

module.exports = { FORMAT, exportPages, exportJSON, importJSON, migrateStorage };
