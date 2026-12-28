'use strict';

// What `sync.unit(options)` is given, checked and defaulted as the unit is made, never at a peer's call. An option it does
// not know is refused. What the procedures then stand on is src/sync/rules.js. Requires protocol.js,
// reads.js, shape.js, scope.js, symbols.js, blobs/response.js and argument-errors.js only.

const { DEFAULT_PAGE_SIZE } = require('./protocol.js');
const { normalizeQuery } = require('./reads.js');
const { isStreamName } = require('../shape.js');
const { GLOBAL_SCOPE } = require('../scope.js');
const { SIGNER, SOURCE } = require('../symbols.js');
const { WEEK, isSeconds } = require('../blobs/response.js');
const { ArgumentError } = require('../argument-errors.js');

const DEFAULT_PAGE_BYTES = 4 << 20;

// How long an answer of the unit's `scopes` function stands before it is asked again.
const REVALIDATE = 60_000;

const NODES = new Set(['bind', 'prove', 'app']);

// What `unit()` takes: an option it does not know is refused — a rule under another name would be no rule.
const UNIT_OPTIONS = new Set([
  'access',
  'scopes',
  'revalidate',
  'nodes',
  'actor',
  'forward',
  'authorizeWrite',
  'tracked',
  'pageSize',
  'pageBytes',
  'meta',
  'prove',
  'query',
  'presence',
  'relays',
  'limits',
  'allow',
  'direct',
]);

// `unit({ allow })`: which procedures this unit serves; a peer asking for one it does not is refused by code
// (403): `push` as READ_ONLY — the host takes nothing — `snapshot`, `changes` and `blob` as NOT_SERVED. `blob` is
// `'named'` (true: a digest served to a peer that names a record in its scopes holding it — a revoke, a purge, a
// forget follow the record), `'any'` (by digest alone: a capability, a trusted mesh's) or false.
const ALLOW_KEYS = new Set(['push', 'changes', 'snapshot', 'blob']);

const BLOB_MODES = new Set([false, 'named', 'any']);

const normalizeAllow = (allow) => {
  const normalized = { push: true, changes: true, snapshot: true, blob: 'named' };
  if (allow === undefined || allow === null) return normalized;
  if (typeof allow !== 'object') throw new ArgumentError('unit({ allow }): allow must be an object');
  for (const key of Object.keys(allow)) {
    if (!ALLOW_KEYS.has(key)) throw new ArgumentError(`unit({ allow }): unknown procedure '${key}'`);
    const value = allow[key];
    if (value === undefined) continue;
    if (key === 'blob') {
      const mode = value === true ? 'named' : value;
      if (!BLOB_MODES.has(mode)) throw new ArgumentError("unit({ allow }): blob is false, true ('named') or 'any'");
      normalized.blob = mode;
      continue;
    }
    if (typeof value !== 'boolean') throw new ArgumentError(`unit({ allow }): ${key} must be a boolean`);
    normalized[key] = value;
  }
  return normalized;
};

// `bytesPerBlob`: the bytes one `syncom/blobPut` may carry (413 `BYTES_PER_BLOB` past it). No default here: a unit
// that says nothing takes MAX_BLOB_BYTES (src/blobs/door.js) and one that says Infinity what its store takes, and
// `blobPut` (src/sync/blobs/host.js) tells the two apart by the key's absence — past the store's cap it is 413
// `BLOB_TOO_LARGE` whatever the unit says. `blobsAtOnce` and `blobsPerPeer`: how many transfers of a blob's bytes
// this unit carries at once, in all and for one node (503 `BUSY` past either) — whole numbers, and no default
// either: a unit that says nothing takes as many as are asked of it (the owner's decision; the guide says what
// that costs in memory). `nodesPerUser`: how many nodes one user may have bound to it (`unit({ nodes: 'bind' })`; 429
// `NODES_PER_USER` for the next), no default by the owner's decision too: a row each, kept until released.
const LIMIT_KEYS = new Set([
  'opsPerPush',
  'bytesPerPush',
  'opsPerSecond',
  'rowsPerQuery',
  'bytesPerBlob',
  'blobsAtOnce',
  'blobsPerPeer',
  'nodesPerUser',
]);
// The limits that count things: a whole number of them, or Infinity.
const COUNTED = new Set(['blobsAtOnce', 'blobsPerPeer', 'nodesPerUser']);

// The rows one `query` answers at most, and a scoped `count` reads, when the host says nothing.
const DEFAULT_ROWS_PER_QUERY = 500;

// The ops one push may carry when the host says nothing: twenty pages of a
// dialer's default size. A page that size is a peer gone wrong — or one
// that wants this node's memory — and is refused at a length check, before
// a byte of it is read. `limits: { opsPerPush: Infinity }` lifts it; the
// bytes and the rate have no default (the byte count serializes every page).
const DEFAULT_OPS_PER_PUSH = 10_000;

// `unit({ limits })`: each a positive number (Infinity for none), unknown keys refused. A limit that is Infinity is
// kept as such: a reader tests `=== Infinity`, never the key's absence.
const normalizeLimits = (limits) => {
  const normalized = { opsPerPush: DEFAULT_OPS_PER_PUSH, rowsPerQuery: DEFAULT_ROWS_PER_QUERY };
  if (limits === undefined || limits === null) return normalized;
  if (typeof limits !== 'object') throw new ArgumentError('unit({ limits }): limits must be an object');
  for (const key of Object.keys(limits)) {
    if (!LIMIT_KEYS.has(key)) throw new ArgumentError(`unit({ limits }): unknown limit '${key}'`);
    const value = limits[key];
    if (value === undefined) continue;
    if (typeof value !== 'number' || Number.isNaN(value) || value <= 0) {
      throw new ArgumentError(`unit({ limits }): ${key} must be a positive number`);
    }
    if (COUNTED.has(key) && value !== Infinity && !Number.isInteger(value)) {
      throw new ArgumentError(`unit({ limits }): ${key} must be a whole number, or Infinity`);
    }
    normalized[key] = value;
  }
  return normalized;
};

// `unit({ direct })`: whether this host answers a URL its blobs store signed in place of the bytes — for a download
// (`get`), for an upload (`put`) — and for how long a URL is good: `expires` seconds for a transfer (60), `maxExpires`
// at most for a link a reader asked for (`attachments.url({ expires })`; 3600). `true` is both ways at the defaults;
// null is no URL at all. A week is what a signature may last.
const DIRECT_KEYS = new Set(['get', 'put', 'expires', 'maxExpires', 'isPublic']);
const DEFAULT_EXPIRES = 60;
const DEFAULT_MAX_EXPIRES = 3600;
const unitDirect = (direct) => {
  if (direct === undefined || direct === null || direct === false) return null;
  const given = direct === true ? {} : direct;
  if (typeof given !== 'object') {
    throw new ArgumentError('unit({ direct }): direct is true, false or { get, put, expires, maxExpires, isPublic }');
  }
  for (const key of Object.keys(given)) {
    if (!DIRECT_KEYS.has(key)) throw new ArgumentError(`unit({ direct }): unknown option '${key}'`);
  }
  const { get = true, put = true, expires = DEFAULT_EXPIRES } = given;
  const { maxExpires = Math.max(DEFAULT_MAX_EXPIRES, expires) } = given;
  if (typeof get !== 'boolean' || typeof put !== 'boolean') {
    throw new ArgumentError('unit({ direct }): get and put are booleans');
  }
  if (!isSeconds(expires) || !isSeconds(maxExpires) || expires > maxExpires) {
    throw new ArgumentError(
      `unit({ direct }): expires and maxExpires are whole seconds, 1 to ${WEEK} (a week), expires within maxExpires`,
    );
  }
  const { isPublic = null } = given;
  if (isPublic !== null && typeof isPublic !== 'function') {
    throw new ArgumentError('unit({ direct }): isPublic is a function');
  }
  return get || put ? { get, put, expires, maxExpires, isPublic } : null;
};

// The pushers whose word a unit takes of what their state covers (`unit({ relays })`), as a Set, or null for none. A
// node id is a claim until its key is proved, so a unit that names one asks for the proof.
const normalizeRelays = (relays, isProving) => {
  if (relays === undefined || relays === null) return null;
  if (!Array.isArray(relays)) throw new ArgumentError('unit({ relays }): an array of node ids');
  const nodes = new Set();
  for (let i = 0; i < relays.length; i++) {
    if (!isStreamName(relays[i])) throw new ArgumentError('unit({ relays }): an array of node ids');
    nodes.add(relays[i]);
  }
  if (nodes.size === 0) return null;
  if (!isProving) throw new ArgumentError('unit({ relays }): needs prove: true — a node id is a claim until then');
  return nodes;
};

// `unit({ presence })`: how long the host keeps a state for newcomers, in ms, the updates a second a node, the states a scope.
const normalizePresence = (given) => {
  const presenceOptions = given ?? {};
  if (typeof presenceOptions !== 'object' || presenceOptions === null) {
    throw new ArgumentError('unit({ presence }): presence must be an object');
  }
  const { timeout = 30_000, rate = 20, max = 1024 } = presenceOptions;
  const presence = { timeout, rate, max };
  for (const name of Object.keys(presence)) {
    if (!Number.isFinite(presence[name]) || presence[name] <= 0) {
      throw new ArgumentError(`unit({ presence: { ${name} } }): a positive number`);
    }
  }
  return presence;
};

// The same held to the store: a URL is its to sign or to publish, and a host over a store that does neither says so when
// it is made, not at a peer's call.
const directOver = (storage, given) => {
  const direct = unitDirect(given);
  const kept = storage[SOURCE].blobStore();
  if (direct !== null && kept?.presign === undefined && kept?.publication === undefined) {
    throw new ArgumentError(
      'unit({ direct }): the blobs store of this database signs no URLs and publishes none — s3Blobs({ presigner })',
    );
  }
  return direct;
};

/**
 * The options of a unit as its host reads them: `scopes` null where everybody may have everything, `actor` null where
 * nobody is held to a name, `limits`, `allow`, `presence`, `direct`, `relays` and `query` as each is read.
 */
const normalizeUnit = (options, { manager, storage, isScoped }) => {
  const {
    access = 'session',
    // What a user may have: a function of who it is and what its node said, or `'*'` for everything, said out loud.
    scopes,
    revalidate = REVALIDATE,
    // The manager's rule (`sync.authorizeWrite`) unless the unit names its own.
    authorizeWrite = manager.authorizeWrite ?? null,
    tracked = null,
    pageSize = DEFAULT_PAGE_SIZE,
    pageBytes = DEFAULT_PAGE_BYTES,
    meta,
    // Whose a node is, where the transport knows its callers: its first user's (`'bind'`), the holder's of its key
    // (`'prove'`), or the application's to say (`'app'`).
    nodes = 'bind',
    prove: proving = nodes === 'prove' || storage.signatures === 'require',
    // Who an op of a user's node may say wrote it: the user, by the principal's `id`; false holds it to nobody.
    actor = (principal) => principal.id,
    // What of the user, beside its `id`, goes with a push this hub cannot land to the one that does.
    forward = null,
  } = options;
  const serveQuery = normalizeQuery(options.query);
  if (authorizeWrite !== null && typeof authorizeWrite !== 'function') {
    throw new ArgumentError('unit({ authorizeWrite }): authorizeWrite must be a function');
  }
  if (typeof proving !== 'boolean') throw new ArgumentError('unit({ prove }): prove must be a boolean');
  if (!NODES.has(nodes)) throw new ArgumentError("unit({ nodes }): 'bind', 'prove' or 'app'");
  if (nodes === 'prove' && !proving) throw new ArgumentError("unit({ nodes: 'prove' }): not with prove: false");
  if (actor !== false && typeof actor !== 'function') {
    throw new ArgumentError('unit({ actor }): a function (principal) => the name its ops carry, or false');
  }
  if (forward !== null && typeof forward !== 'function') {
    throw new ArgumentError('unit({ forward }): a function (principal) => the fields that go with a forwarded push');
  }
  if (proving && storage[SIGNER] === null) {
    throw new ArgumentError('unit({ prove }): a proof of key needs the signing plugin (@alexify/syncom/signing)');
  }
  for (const name of Object.keys(options)) {
    if (!UNIT_OPTIONS.has(name)) throw new ArgumentError(`unit(): unknown option '${name}'`);
  }
  if (scopes !== undefined && scopes !== GLOBAL_SCOPE && typeof scopes !== 'function') {
    throw new ArgumentError("unit({ scopes }): a function (principal, hello) => [scope…], or '*' for everything");
  }
  // Records with scopes and nobody asked who may have which: every node would have what it names.
  if (isScoped && scopes === undefined) {
    throw new ArgumentError(
      "unit(): this database scopes its records (sync.scope) — scopes: (principal, hello) => [scope…] says who may have which, scopes: '*' that everybody may",
    );
  }
  if (!Number.isFinite(revalidate) || revalidate < 0) {
    throw new ArgumentError(
      'unit({ revalidate }): ms between two looks at what a user may have, 0 for one at hello alone',
    );
  }
  const presence = normalizePresence(options.presence);
  const relays = normalizeRelays(options.relays, proving);
  const limits = normalizeLimits(options.limits);
  const allow = normalizeAllow(options.allow);
  const direct = directOver(storage, options.direct);
  if (meta !== undefined && (typeof meta !== 'object' || meta === null || Array.isArray(meta))) {
    throw new ArgumentError('unit({ meta }): meta must be an object');
  }
  return {
    access,
    meta,
    tracked,
    scopes: typeof scopes === 'function' ? scopes : null,
    revalidate,
    nodes,
    prove: proving,
    actor: actor === false ? null : actor,
    forward,
    authorizeWrite,
    relays,
    query: serveQuery,
    limits,
    allow,
    presence,
    direct,
    pageSize,
    pageBytes,
  };
};

module.exports = { normalizeUnit };
