'use strict';

// The host's rules, what the procedures of src/sync/hosting.js and src/sync/reads.js stand on: a refusal as it goes
// on the wire (`coded`, `refuse`, `refuseCall`), the refusals told (`announceRefused`, `refuseOps`), the unit's options checked (`normalizeAllow`, `normalizeLimits`),
// the push limits (`limit`), the scopes a read may cover (`grant`), what a peer's key is asked to sign
// (`challengeOf`). What a host keeps for a greeted peer is src/sync/sessions.js. Requires hooks.js, scope.js, grants.js,
// response.js and argument-errors.js only.

const { notify } = require('../hooks.js');
const { GLOBAL_SCOPE, isInScope } = require('../scope.js');
const { isEverything, isException } = require('../grants.js');
const { WEEK, isSeconds } = require('../blobs/response.js');
const { ArgumentError } = require('../argument-errors.js');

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

// A refusal as it goes on the wire: the numeric `code`, the message, and
// `details` — all that wrpc hands on of an error, any other field stays here.
// `details.check` is the constant naming which check refused, what the dialer
// tells one 503 from another by; `details.reason` is wrpc's own word, there
// for a right the caller lacks: `'forbidden'` keeps its client from renewing a
// credential that is good.
const coded = (message, code, check) => {
  const error = new Error(message);
  error.code = code;
  error.details = code === 403 ? { reason: 'forbidden', check } : { check };
  error.expose = true;
  return error;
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

// The scopes a read may cover: what hello granted, narrowed to what the
// call asks for. No list asked is the grant (`'*'`: everything); an empty
// list asks for no scope, whatever the grant — the global records alone,
// what a peer whose last scope was revoked still reads (its list is empty,
// never a reason to refuse it). A peer granted `'*'` reads what it names;
// one granted a list, or everything but some, reads the intersection —
// naming `'*'` is naming its grant, naming only scopes none of which is
// granted is 403. What a peer leaves out of what it asks for is not asked.
const grant = (asked, granted) => {
  const isWhole = isEverything(granted);
  const scopes = [];
  let named = 0;
  const count = Array.isArray(asked) ? asked.length : 0;
  for (let i = 0; i < count; i++) {
    const scope = asked[i];
    if (typeof scope !== 'string' || isException(scope)) continue;
    named++;
    if (scope === GLOBAL_SCOPE && !isWhole) return granted;
    if (isInScope(scope, granted)) scopes.push(scope);
  }
  if (named === 0) {
    if (Array.isArray(asked)) return [];
    return isWhole ? null : granted;
  }
  if (scopes.length === 0) throw coded('Scopes not granted', 403, 'SCOPES');
  return scopes;
};

// Per-peer push limits, the one place that knows the ops and the bytes:
// a page over `opsPerPush` or `bytesPerPush` is 413, a peer over
// `opsPerSecond` is 429 — a token bucket in its state, refilled at that
// rate, holding one second's worth. Codes, not a hang-up: the dialer
// reports them, marks the host behind and pushes again from the vector at
// the next sign of life on the link (`#recover` in src/sync/manager.js).
const encoder = new TextEncoder();
const limit = (otel, state, args, limits) => {
  const { opsPerPush, bytesPerPush, opsPerSecond } = limits;
  // A row a packed op: counted before one is unpacked (a push that is no list unpacks to none).
  const count = Array.isArray(args?.ops) ? args.ops.length : 0;
  if (opsPerPush !== undefined && count > opsPerPush) {
    otel.recordLimited('ops');
    throw coded(`Push of ${count} ops exceeds opsPerPush ${opsPerPush}`, 413, 'OPS_PER_PUSH');
  }
  if (bytesPerPush !== undefined) {
    // Too deep to measure (JSON.stringify recurses) is past any bound.
    let bytes = Infinity;
    try {
      bytes = encoder.encode(JSON.stringify(args?.ops ?? null)).length;
    } catch {
      // A value nested past the stack: past bytesPerPush, refused below.
    }
    if (bytes > bytesPerPush) {
      otel.recordLimited('bytes');
      throw coded(`Push of ${bytes} bytes exceeds bytesPerPush ${bytesPerPush}`, 413, 'BYTES_PER_PUSH');
    }
  }
  if (opsPerSecond !== undefined) {
    const at = Date.now();
    const bucket = (state.bucket ??= { tokens: opsPerSecond, at });
    bucket.tokens = Math.min(opsPerSecond, bucket.tokens + ((at - bucket.at) / 1000) * opsPerSecond);
    bucket.at = at;
    if (count > bucket.tokens) {
      otel.recordLimited('rate');
      throw coded(`Rate limited: ${count} ops over opsPerSecond ${opsPerSecond}`, 429, 'OPS_PER_SECOND');
    }
    bucket.tokens -= count;
  }
};

// A refusal before the handler: counted by code and reason; 428 is the normal course
// of a wrpc reconnect (a new server-side client) and only counted.
const refuse = (host, message, code, reason, node = null) => {
  host.otel.recordRefusal(code, reason);
  if (code !== 428) host.logger.warn({ event: 'sync.hello.refused', code, reason, node });
  return coded(message, code, reason);
};

// What a hello hands a peer to sign: 32 random bytes as base64url, bound to both node ids in the message.
const challengeOf = () => {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  let text = '';
  for (let i = 0; i < bytes.length; i++) text += String.fromCharCode(bytes[i]);
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

// A call this unit does not serve, or cannot: counted, logged under the procedure's event — with what the call
// named where its procedure says so (`fields`: a blob's digest, the record, the name, the size) — refused by code.
const refuseCall = (host, procedure, message, code, reason, node = null, fields = null) => {
  host.otel.recordRefusal(code, reason);
  host.logger.warn({ event: `sync.${procedure}.refused`, code, reason, node, ...fields });
  return coded(message, code, reason);
};

// Why nothing of this peer's is taken, its ops and its bytes alike, or null: the unit's word, or the peer's own at hello.
const pushesBarred = (host, state) => {
  if (!host.allow.push) return 'This host takes no pushes';
  return state.isPulling ? "This peer said at hello that it only pulls (direction: 'pull')" : null;
};

// Something of a peer this host would not take, told: logged, and announced through the `refused` event with who the
// peer is — its node, and its user where the transport knows one.
const tellRefused = (host, state, reason, count) => {
  const event = { node: state?.node ?? null, reason, count };
  if (state?.principal !== null && state?.principal !== undefined) event.principal = state.principal;
  notify(host.manager, host.logger, 'refused', event);
};

// Ops of a peer this host would not take, logged and announced through the
// `refused` event — where the host ties a refusal to the client that pushed.
const announceRefused = (host, state, reason, count) => {
  host.logger.warn({ event: 'sync.op.refused', node: state.node, reason, count });
  tellRefused(host, state, reason, count);
};

// Refused HERE, before anything sees them: counted too — `reason` is what
// the `syncom.ops.rejected` metric carries. (A signature refusal is counted
// per op in applyRemote already, and only announced here.)
const refuseOps = (host, state, reason, count) => {
  for (let i = 0; i < count; i++) host.otel.recordRejected(reason);
  announceRefused(host, state, reason, count);
};

module.exports = {
  normalizeAllow,
  coded,
  normalizeLimits,
  unitDirect,
  grant,
  limit,
  refuse,
  challengeOf,
  refuseCall,
  pushesBarred,
  tellRefused,
  announceRefused,
  refuseOps,
};
