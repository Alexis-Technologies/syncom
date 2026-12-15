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
// An attachment is a register on its record and bytes in the blobs store, and a
// dump holds the first alone: `exportBlobs` hands out the bytes its records
// name, by digest, and `importJSON({ blobs })` takes them, checked, ahead of
// the records — and says which are nowhere. The bytes go through the
// attachments plugin's seam: none of its code is bundled here.
// Requires symbols.js, shape.js, errors.js, the engines' copy.js, blobs/door.js and blobs/register.js only.

const { SOURCE } = require('../symbols.js');
const { isPlainObject, isRecordId } = require('../shape.js');
const { SyncomError, ArgumentError } = require('../errors.js');
const { letGo, copyEngine } = require('../engines/copy.js');
const { isDigest } = require('../blobs/door.js');
const { FIELD, PREFIX, isName, isRegister, registersOf } = require('../blobs/register.js');

const FORMAT = 1;
const PAGE = 500;
// The blobs a store is asked about at once, before an import: over a bucket each is a request.
const ASKED_AT_ONCE = 16;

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
const recordsOf = (dump, what = 'importJSON()') => {
  if (!isPlainObject(dump) || !Array.isArray(dump.records)) {
    throw new ArgumentError(`${what} takes a dump: { records }`);
  }
  for (let i = 0; i < dump.records.length; i++) {
    const record = dump.records[i];
    if (!isPlainObject(record) || !isRecordId(record.id) || !isPlainObject(record.data)) {
      throw new ArgumentError(`${what}: record ${i} is not { id, data }`);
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

// The digests the live records of a dump name, each once.
const digestsOf = (source, records) => {
  const digests = new Set();
  for (let i = 0; i < records.length; i++) {
    if (isLive(source, records[i])) registersOf(records[i].data, (name, entry) => digests.add(entry.digest));
  }
  return digests;
};

/**
 * The bytes of the attachments a dump names — the whole of it, or a page as
 * `{ records }` — one blob at a time: `{ digest, size, chunks }`, each digest
 * once, as the store holds it (compressed where its register says so), so its
 * bytes hash to its digest; `size` and `chunks` null where this node does not
 * hold it, and no peer is asked. Nothing else of the store is handed out: a
 * blob of a record the dump left out is not in it. `skip(digest)` leaves out
 * what the caller has. A blob is read while its turn of the loop runs: what is
 * not read of it by then is let go of.
 */
const exportBlobs = async function* (db, dump, { skip = null } = {}) {
  if (!isDatabase(db)) throw new ArgumentError('exportBlobs() takes a database');
  if (skip !== null && typeof skip !== 'function') throw new ArgumentError('exportBlobs(): skip is a function');
  const digests = digestsOf(db[SOURCE], recordsOf(dump, 'exportBlobs()'));
  if (digests.size === 0) return;
  const { read } = db.attachments[SOURCE];
  for (const digest of digests) {
    if (skip !== null && (await skip(digest))) continue;
    const reading = await read(digest);
    if (reading === null) {
      yield { digest, size: null, chunks: null };
      continue;
    }
    try {
      yield { digest, size: reading.size, chunks: reading.chunks };
    } finally {
      await letGo(reading);
    }
  }
};

// The attachments plugin's seam, or null on a database without the plugin, whose `db.attachments` throws.
const attachmentsOf = (db) => {
  try {
    return db.attachments[SOURCE];
  } catch {
    return null;
  }
};

// The digests the store does not hold, of those named.
const lackedOf = async (store, digests) => {
  const all = [...digests];
  if (store === undefined || store === null) return new Set(all);
  const lacked = new Set();
  for (let from = 0; from < all.length; from += ASKED_AT_ONCE) {
    const page = all.slice(from, from + ASKED_AT_ONCE);
    const asked = [];
    for (let i = 0; i < page.length; i++) asked.push(store.has(page[i]));
    const held = await Promise.all(asked);
    for (let i = 0; i < page.length; i++) {
      if (!held[i]) lacked.add(page[i]);
    }
  }
  return lacked;
};

const isNone = (value) => value === undefined || value === null;

const isIterable = (value) =>
  typeof value === 'object' &&
  (typeof value[Symbol.asyncIterator] === 'function' || typeof value[Symbol.iterator] === 'function');

// Bytes offered that nobody wants, let go of unread: a Node.js stream opens its file whether or not it is read, and
// an iterator made of it and returned at once closes nothing.
const dismiss = async (chunks) => {
  if (typeof chunks.destroy === 'function') chunks.destroy();
  else if (typeof chunks.cancel === 'function') await chunks.cancel().catch(() => {});
  else await letGo({ chunks });
};

// The blobs lacked, asked for by digest: each taken is lacked no more (a Set is walked whole under a delete).
const pull = async (lent, blobs, lacked) => {
  for (const digest of lacked) {
    const bytes = await blobs(digest);
    if (isNone(bytes)) continue;
    await lent.take(digest, bytes);
    lacked.delete(digest);
  }
};

// The blobs lacked, picked out of what comes (`exportBlobs`' own shape), and the source left once there is none.
const pick = async (lent, blobs, lacked) => {
  if (lacked.size === 0) return;
  for await (const blob of blobs) {
    if (isNone(blob) || !isDigest(blob.digest)) {
      throw new ArgumentError('importJSON(): blobs come as { digest, chunks }, the digest a SHA-256 as hex');
    }
    const { digest, chunks } = blob;
    if (isNone(chunks)) continue;
    if (!lacked.has(digest)) {
      await dismiss(chunks);
      continue;
    }
    await lent.take(digest, chunks);
    lacked.delete(digest);
    if (lacked.size === 0) return;
  }
};

// `land()` — the records — behind the bytes they name: a blob no record names yet is a sweep's to take, a record
// whose bytes never came is a name of nothing. So every digest is held from before the store is asked for it until
// the records have landed, and bytes that are wrong or whose source failed land no record. What came stays: the
// same import again asks for the rest. `blobs` null asks nobody. Answers the blobs brought and the digests lacked.
const landBehind = async (db, records, blobs, land) => {
  const source = db[SOURCE];
  const digests = digestsOf(source, records);
  // Bytes to take and no plugin to take them: ALX_ERR_PLUGIN_MISSING, where the dump names any.
  const lent = blobs === null || digests.size === 0 ? attachmentsOf(db) : db.attachments[SOURCE];
  const releases = [];
  try {
    if (lent !== null) {
      for (const digest of digests) releases.push(await lent.hold(digest));
    }
    const lacked = digests.size === 0 ? digests : await lackedOf(source.blobStore(), digests);
    const before = lacked.size;
    if (typeof blobs === 'function') await pull(lent, blobs, lacked);
    else if (blobs !== null) await pick(lent, blobs, lacked);
    await land();
    return { brought: before - lacked.size, lacked };
  } finally {
    for (let i = 0; i < releases.length; i++) releases[i]();
  }
};

// What an import or a move answers of the blobs — and its warning where some are nowhere: their records read, their
// bytes do not, until a peer or another import brings them.
const toldOf = (db, brought, lacked) => {
  const missing = [...lacked];
  missing.sort();
  if (missing.length > 0) db[SOURCE].logger.warn({ event: 'dump.blobs.missing', blobs: missing.length });
  return { blobs: brought, missing };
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

// A page of records as plain writes: each as it would read here, read before the transaction — a migration is the
// application's, and may take its time.
const insertPage = async (db, page, version) => {
  const source = db[SOURCE];
  const readings = [];
  for (let i = 0; i < page.length; i++) {
    const { id, data } = page[i];
    const isWritten = isLive(source, page[i]);
    readings.push(isWritten ? laid(await source.reading({ id, data, meta: metaOf(page[i]) }, version)) : null);
  }
  await db.transact(async (tx) => {
    for (let i = 0; i < page.length; i++) {
      if (readings[i] === null) await tx.delete(page[i].id);
      else await tx.set(page[i].id, readings[i]);
    }
  });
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
 * else). `blobs` brings the bytes of the attachments the records name that
 * are not here: a function of a digest, or `{ digest, chunks }` as they come
 * (`exportBlobs`). Resolves to `{ mode, records, blobs, missing }`: the blobs
 * brought, and the digests whose bytes are nowhere.
 */
const importJSON = async (db, dump, { mode = 'merge', force = false, batch = PAGE, blobs = null } = {}) => {
  if (!isDatabase(db)) throw new ArgumentError('importJSON() takes a database');
  if (mode !== 'merge' && mode !== 'insert') throw new ArgumentError("importJSON(): mode is 'merge' or 'insert'");
  if (!Number.isInteger(batch) || batch < 1) throw new ArgumentError('importJSON(): batch must be a positive integer');
  if (dump.format !== undefined && dump.format !== FORMAT) {
    throw new ArgumentError(`importJSON(): a dump of format ${dump.format}; this build reads format ${FORMAT}`);
  }
  if (blobs !== null && typeof blobs !== 'function' && !isIterable(blobs)) {
    throw new ArgumentError('importJSON(): blobs is a function of a digest, or an iterable of { digest, chunks }');
  }
  const records = recordsOf(dump);
  const given = isPlainObject(dump.schema) ? dump.schema : null;
  const source = db[SOURCE];
  source.guard('importJSON()');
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
  }
  const land = async () => {
    for (let i = 0; i < records.length; i += batch) {
      const page = records.slice(i, i + batch);
      if (source.otel?.enabled) source.otel.recordDump('import');
      if (mode === 'merge') await db.mergeSnapshot(page);
      else await insertPage(db, page, version);
    }
  };
  const { brought, lacked } = await landBehind(db, records, blobs, land);
  return { mode, records: records.length, ...toldOf(db, brought, lacked) };
};

/**
 * A database moved between engines: `copy` (`from`, `to` engines, `path`)
 * is `copyEngine` — the same node, its identity, log and vector, on the new
 * engine; `merge` (`from`, `to` open databases) exports `from` and merges
 * it into `to`, the attachments' bytes ahead of each page — a new node that
 * holds what the old one held. Resolves to what the copy counted, or `{ mode,
 * records, blobs, missing }`.
 */
const migrateStorage = async ({ from, to, path, mode = 'copy', batch = PAGE, blobs } = {}) => {
  if (mode === 'copy') return copyEngine(from, to, { path, batch, blobs });
  if (mode !== 'merge') throw new ArgumentError("migrateStorage(): mode is 'copy' or 'merge'");
  if (!isDatabase(from) || !isDatabase(to)) {
    throw new ArgumentError('migrateStorage({ mode: "merge" }) takes two open databases');
  }
  // The bytes go from one plugin to the other; where either is without it, the digests are told as missing.
  const lent = attachmentsOf(to) === null ? null : attachmentsOf(from);
  const bytesOf = lent === null ? null : async (digest) => (await lent.read(digest))?.chunks;
  const missing = new Set();
  let records = 0;
  let moved = 0;
  for await (const page of exportPages(from, { limit: batch })) {
    const { brought, lacked } = await landBehind(to, page, bytesOf, () => to.mergeSnapshot(page));
    records += page.length;
    moved += brought;
    for (const digest of lacked) missing.add(digest);
  }
  return { mode, records, ...toldOf(to, moved, missing) };
};

module.exports = { FORMAT, exportPages, exportJSON, exportBlobs, importJSON, migrateStorage };
