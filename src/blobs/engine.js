'use strict';

// blobsEngine(engine, store) (@alexify/syncom/blobs): an engine whose databases keep their attachments' bytes in a
// store of their own, and every other byte where the engine keeps it. The wrapper answers the engine contract
// (src/engine.js) with `capabilities.blobs` true, whatever the engine's own, and `db.blobs` the store's keyspace of
// the database's path behind the door (./store.js). That one member is what every reader of a blob goes through —
// the attachments plugin, a sync host's `blob` and `blobPut`, the dialer's `fetchBlob`, a follower's raw handle, the
// at-rest and read-only wrappers, the served engine, `copyEngine` — so none of them knows of the store.
// The engine keeps its NAME: the core asks the files engine by it (its volume's room, a served log's seal, the
// at-rest wrapper's refusal), and files beside a bucket is what a Node.js server runs. `remove(path)` takes the
// store's blobs FIRST and the engine's database after: cut short, the database is still there to be removed again —
// the other way round nothing would say that blobs were left. The engine's own blobs store, where it has one, is
// left unread: what it held before the wrapper is not the wrapped database's (`copyEngine` moves it).
// `blobsDoor` is what the wrapper lays over the blobs a store answered: every key a digest and every blob a
// Uint8Array within the cap before the store sees them (./door.js), and the list the digests alone, in order — a
// bucket's prefix may hold what is none of a database's. Where the store's keyspace streams (./stream.js), so does
// the door, and a session is held to the same: every chunk a Uint8Array, no more of them than the store takes for
// one blob, a digest at the commit, nothing after the session is over.
// Requires engine.js, door.js, store.js, stream.js, bounds.js, response.js and argument-errors.js only.

const { checkEngine, checkEngineDb, capabilitiesOf } = require('../engine.js');
const { isDigest, checkDigest, checkBlobBytes, MAX_STORED_BYTES } = require('./door.js');
const { checkBlobStore, checkBlobs } = require('./store.js');
const { hasStreams } = require('./stream.js');
const { rangeOf, sessionDoor } = require('./bounds.js');
const { responseOf, variantOf, isVariant } = require('./response.js');
const { ArgumentError } = require('../argument-errors.js');

const BINARY = 'application/octet-stream';

// The stream members of the door, over a store's keyspace that has them.
const streamDoor = (blobs) => ({
  maxBytes: blobs.maxBytes,
  size: async (digest) => blobs.size(checkDigest(digest, 'blobs.size')),
  read: async (digest, range) => {
    checkDigest(digest, 'blobs.read');
    // Held to a range's shape here; where it falls in the blob is the store's to say.
    rangeOf(range, 0, 'blobs.read()');
    return blobs.read(digest, range);
  },
  // The door over a store's session (./bounds.js): what a store is spared checking.
  write: async (options) =>
    sessionDoor(await blobs.write(options), { maxBytes: blobs.maxBytes, digest: options?.digest }),
  collect: async (options) => blobs.collect(options),
});

// The `presign` of the door, over a store's keyspace that signs URLs for its blobs (a bucket's): a digest checked
// before the store signs anything for it. All three or none.
const presignDoor = ({ presign }) => {
  if (presign === undefined) return null;
  if (typeof presign?.put !== 'function' || typeof presign.get !== 'function' || typeof presign.check !== 'function') {
    throw new ArgumentError('blobsEngine(): presign is put, get and check together');
  }
  return {
    presign: Object.freeze({
      put: async (digest, options) => presign.put(checkDigest(digest, 'blobs.presign.put'), options),
      get: async (digest, options) => presign.get(checkDigest(digest, 'blobs.presign.get'), options),
      check: async (digest, options) => presign.check(checkDigest(digest, 'blobs.presign.check'), options),
    }),
  };
};

// What a store listed, the digests alone and in order: a bucket's prefix may hold what is no blob.
const digestsOf = (listed) => {
  const digests = [];
  for (let i = 0; i < listed.length; i++) {
    if (isDigest(listed[i])) digests.push(listed[i]);
  }
  digests.sort();
  return digests;
};

// The copies a publication listed, as the door hands them on: `{ digest, variant }` where both are what they say,
// by digest and variant.
const copiesOf = (listed) => {
  const copies = [];
  for (let i = 0; i < listed.length; i++) {
    const copy = listed[i];
    if (isDigest(copy?.digest) && isVariant(copy.variant)) copies.push({ digest: copy.digest, variant: copy.variant });
  }
  copies.sort((a, b) => (a.digest + a.variant < b.digest + b.variant ? -1 : 1));
  return copies;
};

// The `publication` of the door, over a store's keyspace that keeps published copies of its blobs (a bucket's
// `publicUrl`). A copy is named by its blob and by the VARIANT of what it says (response.js): a digest and a variant
// are checked before the store is asked, and the list is the copies that are named so. What a copy SAYS is decided
// here and nowhere behind it: `publish(digest, { type, encoding })` takes a register's words and hands the store
// `{ type, encoding?, disposition?, variant }` — the type where it is a media type, `attachment` for whatever a
// browser may not show (`responseOf`: the rule a signed link follows) — so no store publishes a writer's type as a
// header of its own making, nor an encoding that is none. All of it or none.
const PUBLICATION = ['url', 'publish', 'unpublish', 'published', 'list'];
const ENCODINGS = new Set(['gzip', 'deflate']);
const publicationDoor = ({ publication }) => {
  if (publication === undefined) return null;
  for (let i = 0; i < PUBLICATION.length; i++) {
    if (typeof publication?.[PUBLICATION[i]] !== 'function') {
      throw new ArgumentError('blobsEngine(): publication is url, publish, unpublish, published and list together');
    }
  }
  const { access } = publication;
  if (access !== 'all' && access !== 'marked') {
    throw new ArgumentError("blobsEngine(): publication.access is 'all' or 'marked'");
  }
  const named = (digest, member) => checkDigest(digest, `blobs.publication.${member}`);
  const variantOr = (variant, member) => {
    if (!isVariant(variant)) throw new ArgumentError(`blobs.publication.${member}: a variant is '' or 16 hex digits`);
    return variant;
  };
  const wordsOf = async ({ type = BINARY, encoding } = {}) => {
    if (typeof type !== 'string' || (encoding !== undefined && !ENCODINGS.has(encoding))) {
      throw new ArgumentError("blobs.publication.publish: type is a text, encoding 'gzip' or 'deflate'");
    }
    const said = responseOf({ type, encoding });
    said.variant = await variantOf(said);
    return said;
  };
  return {
    publication: Object.freeze({
      access,
      url: (digest, variant = '') => publication.url(named(digest, 'url'), variantOr(variant, 'url')),
      publish: async (digest, words) => publication.publish(named(digest, 'publish'), await wordsOf(words)),
      unpublish: async (digest, variant = '') =>
        publication.unpublish(named(digest, 'unpublish'), variantOr(variant, 'unpublish')),
      published: async (digest, variant = '') =>
        publication.published(named(digest, 'published'), variantOr(variant, 'published')),
      list: async () => copiesOf(await publication.list()),
    }),
  };
};

// Many blobs removed at once, where the store has a way: every digest checked before the store is asked.
const manyDoor = (blobs) => async (digests) => {
  if (!Array.isArray(digests)) throw new ArgumentError('blobs.removeMany: an array of digests');
  for (let i = 0; i < digests.length; i++) checkDigest(digests[i], 'blobs.removeMany');
  return blobs.removeMany(digests);
};

// The door over a store's blobs: what `db.blobs` is under the wrapper.
const blobsDoor = (blobs) =>
  Object.freeze({
    ...(hasStreams(blobs, 'blobsEngine()') ? streamDoor(blobs) : null),
    ...presignDoor(blobs),
    ...publicationDoor(blobs),
    get: async (digest) => blobs.get(checkDigest(digest, 'blobs.get')),
    has: async (digest) => blobs.has(checkDigest(digest, 'blobs.has')),
    list: async () => digestsOf(await blobs.list()),
    put: async (digest, bytes) => {
      checkDigest(digest, 'blobs.put');
      return blobs.put(digest, checkBlobBytes(bytes, 'blobs.put', MAX_STORED_BYTES));
    },
    remove: async (digest) => blobs.remove(checkDigest(digest, 'blobs.remove')),
    ...(typeof blobs.removeMany === 'function' ? { removeMany: manyDoor(blobs) } : null),
  });

// Both closed, each whatever the other did: the first failure is the one thrown.
const closeBoth = async (closeEngine, closeStore) => {
  let failure = null;
  try {
    await closeEngine();
  } catch (error) {
    failure = error;
  }
  try {
    await closeStore();
  } catch (error) {
    failure ??= error;
  }
  if (failure !== null) throw failure;
};

/**
 * `engine` with the blobs of its every database in `store`:
 * `blobsEngine(mongoEngine({ client }), s3Blobs({ client, sdk, bucket }))`.
 */
const blobsEngine = (engine, store) => {
  const inner = checkEngine(engine, 'blobsEngine()');
  if (inner.blobStore !== undefined) {
    throw new ArgumentError('blobsEngine(): the engine keeps its blobs in a store of their own already');
  }
  checkBlobStore(store, 'blobsEngine()');
  const capabilities = capabilitiesOf({ ...inner.capabilities, blobs: true });

  const open = async (path, options = {}) => {
    const db = checkEngineDb(await inner.open(path, options), 'blobsEngine()');
    let blobs = null;
    try {
      blobs = checkBlobs(await store.open(path, { logger: options.logger ?? null }), 'blobsEngine()');
    } catch (error) {
      // Opened for nothing: let go of, and the store's failure the one told.
      await db.close().catch((cause) => options.logger?.warn?.({ event: 'open.close.failed', err: cause }));
      throw error;
    }
    const wrapped = {
      path: db.path,
      capabilities,
      kv: db.kv,
      records: db.records,
      pieces: db.pieces,
      copies: db.copies,
      log: db.log,
      blobs: blobsDoor(blobs),
      write: (batch) => db.write(batch),
      close: () =>
        closeBoth(
          () => db.close(),
          async () => blobs.close?.(),
        ),
    };
    if (db.fsi !== undefined) wrapped.fsi = db.fsi;
    if (db.catalog !== undefined) wrapped.catalog = db.catalog;
    if (db.changes !== undefined) wrapped.changes = db.changes;
    if (typeof db.estimate === 'function') wrapped.estimate = () => db.estimate();
    if (typeof db.lock === 'function') wrapped.lock = (lockOptions) => db.lock(lockOptions);
    if (typeof db.mutex === 'function') wrapped.mutex = (lockName, lockOptions) => db.mutex(lockName, lockOptions);
    if (typeof db.held === 'function') wrapped.held = (prefix) => db.held(prefix);
    // The temporary files a crash left of the database's own writes: the blobs store's are its own.
    if (typeof db.sweep === 'function') wrapped.sweep = (sweepOptions) => db.sweep(sweepOptions);
    if (db.uniques !== undefined) wrapped.uniques = db.uniques;
    return Object.freeze(wrapped);
  };

  const wrappedEngine = {
    name: inner.name,
    capabilities,
    blobStore: store,
    open,
    remove: async (path) => {
      await store.remove(path);
      await inner.remove(path);
    },
    close: () =>
      closeBoth(
        async () => inner.close?.(),
        async () => store.close?.(),
      ),
  };
  if (inner.fsi !== undefined) wrappedEngine.fsi = inner.fsi;
  if (typeof inner.destroy === 'function') {
    wrappedEngine.destroy = () =>
      closeBoth(
        () => inner.destroy(),
        async () => store.destroy?.(),
      );
  }
  return Object.freeze(wrappedEngine);
};

module.exports = { blobsEngine };
