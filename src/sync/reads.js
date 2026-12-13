'use strict';

// The host's reads — `query`, `count` (`unit({ query })`: a thin client's door through the query plugin, in its
// scopes, never a sealed record) and `blob` (an attachment's bytes, served to a peer that names a record in its
// scopes holding the digest) — over the rules of src/sync/rules.js and the `[CURSOR]`/`[SOURCE]` seams; what a
// thin client's call carries as its hello is taken as a hello is and left on the client no longer than the call
// (`greeted`, `ungreet`). Requires rules.js, protocol.js, safe-regex.js, scope.js, shape.js, symbols.js, pem.js,
// chunks.js, blobs/door.js, blobs/response.js, blobs/stream.js and argument-errors.js only.

const { coded, refuseCall, peerOf, grant } = require('./rules.js');
const { ATTACHMENTS_FIELD } = require('./protocol.js');
const { safeRegex, boundRegex } = require('../query/safe-regex.js');
const { isInScope } = require('../scope.js');
const { isPlainObject, own } = require('../shape.js');
const { CURSOR, DB, SOURCE } = require('../symbols.js');
const { toBase64 } = require('../crypto/pem.js');
const { streams, pumpLater, collect } = require('./chunks.js');
const { isDigest } = require('../blobs/door.js');
const { responseOf } = require('../blobs/response.js');
const { streamed } = require('../blobs/stream.js');
const { ArgumentError } = require('../argument-errors.js');

// `unit({ query })`: false (the default: no `query`, no `count` mounted), true, or `{ regex }` — whether a `$regex`
// is taken from the wire: false (the default under true: refused, 400 REGEX), 'safe' (one `safeRegex` passes), or
// true (any; a pattern is a denial of the host's event loop — a trusted mesh's).
const REGEX_MODES = new Set([false, true, 'safe']);

const normalizeQuery = (query) => {
  if (query === undefined || query === false) return false;
  if (query === true) return { regex: false };
  if (!isPlainObject(query)) {
    throw new ArgumentError("unit({ query }): query must be a boolean or { regex: false | true | 'safe' }");
  }
  for (const key of Object.keys(query)) {
    if (key !== 'regex') throw new ArgumentError(`unit({ query }): unknown key '${key}'`);
  }
  const { regex = false } = query;
  if (!REGEX_MODES.has(regex)) throw new ArgumentError("unit({ query }): regex must be false, true or 'safe'");
  return { regex };
};

// Every `$regex` a query carries, down every branch and nest, judged by the unit's `regex` mode: refused where
// off, where unsafe under 'safe'. An iterative walk — a query is a peer's — bounded as the cursor bounds it.
const MAX_QUERY_NODES = 4096;

const regexRefusal = (query, mode) => {
  if (mode === true) return null;
  const stack = [query];
  let seen = 0;
  while (stack.length > 0) {
    const value = stack.pop();
    if (++seen > MAX_QUERY_NODES) return 'a query too large to read';
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        if (typeof value[i] === 'object' && value[i] !== null) stack.push(value[i]);
      }
      continue;
    }
    if (!isPlainObject(value)) continue;
    for (const key of Object.keys(value)) {
      const inner = value[key];
      if (key === '$regex' || key === '$options') {
        if (mode === false) return 'this host takes no $regex';
        if (key === '$regex' && !safeRegex(inner)) {
          return 'the $regex is not safe to run here (a nested quantifier, a backreference, a lookaround)';
        }
        continue;
      }
      if (typeof inner === 'object' && inner !== null) stack.push(inner);
    }
  }
  return null;
};

// A query whose every `$regex` (a string, with its `$options`) is compiled under the bound of src/query/safe-regex.js:
// matched over a value's first characters alone. A copy, the peer's query left as it is; called once
// `regexRefusal` has bounded its size (a recursion at most MAX_QUERY_NODES deep). A malformed `$options` is left for
// the cursor to refuse.
const boundRegexes = (value) => {
  if (Array.isArray(value)) {
    const out = [];
    for (let i = 0; i < value.length; i++) out.push(boundRegexes(value[i]));
    return out;
  }
  if (!isPlainObject(value)) return value;
  const options = value.$options;
  const isPattern = typeof value.$regex === 'string' && (options === undefined || typeof options === 'string');
  const out = {};
  for (const key of Object.keys(value)) {
    if (isPattern && key === '$options') continue;
    out[key] = isPattern && key === '$regex' ? boundRegex(value.$regex, options ?? '') : boundRegexes(value[key]);
  }
  return out;
};

// `query` and `count` (`unit({ query: true })`): a thin client's read of this host's records through the query
// plugin — `{ entity, query, order, limit, offset }` — the rows narrowed to the peer's scopes (as the host scopes a
// record, the scope function reading the row; one it throws on is left out) and capped by `limits.rowsPerQuery`.
const BAD_QUERY = 'BAD_QUERY';

const cursorOf = (host, args, procedure, state) => {
  if (!host.query) throw refuseCall(host, procedure, 'This host answers no queries', 403, 'QUERY_DISABLED', state.node);
  if (!isPlainObject(args) || typeof args.entity !== 'string') {
    throw refuseCall(host, procedure, `${procedure} needs an entity`, 400, BAD_QUERY, state.node);
  }
  const query = args.query === undefined || args.query === null ? {} : args.query;
  if (!isPlainObject(query)) throw refuseCall(host, procedure, 'query must be an object', 400, BAD_QUERY, state.node);
  // A pattern from the wire runs on this host's event loop: refused unless the unit takes them (REGEX).
  const refused = regexRefusal(query, host.query.regex);
  if (refused !== null) throw refuseCall(host, procedure, refused, 400, 'REGEX', state.node);
  let cursor = null;
  try {
    // A safe pattern is at worst quadratic in what it reads: it reads a value's first characters alone.
    const asked = host.query.regex === 'safe' ? boundRegexes(query) : query;
    // Through the seam as it is: the collection's sealed records are the key holder's and never a peer's.
    cursor = host.storage[CURSOR](args.entity, asked);
    if (Array.isArray(args.order)) {
      for (let i = 0; i < args.order.length; i++) {
        const key = args.order[i];
        if (typeof key === 'string') cursor = cursor.order(key);
        else if (isPlainObject(key) && typeof key.field === 'string') {
          cursor = key.desc === true ? cursor.desc(key.field) : cursor.order(key.field);
        } else throw new ArgumentError('order: a field name or { field, desc }');
      }
    }
  } catch (error) {
    throw refuseCall(host, procedure, error.message, 400, BAD_QUERY, state.node);
  }
  return cursor;
};

// The peer of a read: greeted before, or — a thin client over a stateless transport, where one request is one
// client and no hello can come first — greeting with the call itself, `args.hello` the hello's own arguments, taken
// as a hello is (authorize, the scopes, the revocations) and kept nowhere: `ephemeral` says so, and the read takes
// the state off the client when it is done (a persistent socket greeted by a read would otherwise push and
// subscribe on a state no session knows of, which no revoke could reach).
const greeted = async (host, context, args, procedure) => {
  let isEphemeral = false;
  if (!context?.client?.data?.syncom && isPlainObject(args?.hello)) {
    await host.greet(context, args.hello, false);
    isEphemeral = true;
  }
  return { state: peerOf(host, context, procedure), ephemeral: isEphemeral };
};

// What a read greeted for the call alone leaves: nothing.
const ungreet = (context, ephemeral) => {
  if (ephemeral && context?.client?.data !== undefined) delete context.client.data.syncom;
};

// A scoped read walks the cursor — in its order, `batch` rows a page — until the window is full or the read budget
// (`limits.rowsPerQuery`: the rows READ, not answered) is spent: a peer whose rows lie past the first ones reads
// them all the same, and `capped` says when the budget ended the walk before the window was full. A sealed row is
// never a peer's (the seam leaves them out; the catalog's row is asked once more, belt and braces).
const SCOPED_BATCH = 100;

const walkScoped = async (host, cursor, scopes, { limit, offset, budget }) => {
  const { row } = host.storage[SOURCE];
  const rows = [];
  let read = 0;
  let skipped = 0;
  const bounded = budget === Infinity ? cursor : cursor.limit(budget);
  for await (const candidate of bounded.stream({ batch: SCOPED_BATCH })) {
    read++;
    if (row(candidate.id)?.encrypted === true) continue;
    let scope = undefined;
    try {
      scope = host.scopeOf(candidate.id, candidate);
    } catch (error) {
      host.logger.warn({ event: 'sync.query.scope', id: candidate.id, err: error });
      continue;
    }
    if (!isInScope(scope, scopes)) continue;
    if (skipped < offset) {
      skipped++;
      continue;
    }
    rows.push(candidate);
    if (rows.length >= limit) break;
  }
  return { rows, capped: read >= budget && rows.length < limit };
};

const query = (host) => async (context, args) => {
  const { state, ephemeral } = await greeted(host, context, args, 'query');
  try {
    let cursor = cursorOf(host, args, 'query', state);
    const cap = host.limits.rowsPerQuery;
    const limit = Number.isInteger(args.limit) && args.limit > 0 ? Math.min(args.limit, cap) : cap;
    const offset = Number.isInteger(args.offset) && args.offset > 0 ? args.offset : 0;
    const scopes = grant(args.scopes, state.scopes);
    try {
      // A grant of everything: the window is the cursor's, the cap the rows answered. A scoped peer: the cap bounds
      // what is read, the window what goes out.
      if (scopes !== null) {
        const answer = await walkScoped(host, cursor, scopes, { limit, offset, budget: cap });
        host.otel.recordRead('query', answer.capped ? 'capped' : 'ok', answer.rows.length);
        return answer;
      }
      if (limit !== Infinity) cursor = cursor.limit(limit);
      if (offset > 0) cursor = cursor.offset(offset);
      const rows = await cursor.fetch();
      host.otel.recordRead('query', 'ok', rows.length);
      return { rows, capped: false };
    } catch (error) {
      throw refuseCall(host, 'query', error.message, 400, BAD_QUERY, state.node);
    }
  } finally {
    ungreet(context, ephemeral);
  }
};

// An attachment's bytes (`syncom/blob { digest, id, name }`): a wrpc stream of the bytes where the transport carries
// one — written in pieces (`sendLater`, src/sync/chunks.js), each as the transport takes it: one message of the whole
// was what a transport's message limit refused — the bytes as base64 otherwise. Under `allow.blob` 'named' (the
// default) the call names the record and the attachment: served only where a live record in the peer's scopes names the digest under that name — a record
// forgotten, purged, sealed, out of scope, or naming another digest is one answer, 404 `BLOB_NOT_FOUND`, so nothing
// of what this host holds is told; a revoke, a purge, a forget follow the record for free. Under 'any' the digest
// alone serves (a capability: a trusted mesh's). 403 `NOT_SERVED` where `allow.blob` is off, 400 `BAD_DIGEST` for
// what is no digest, 404 where this host holds no bytes (or has no blobs store). `blobNamed` is `blobPut`'s door
// too (src/sync/hosting.js): a peer uploads only the bytes a record it may read names.

// The attachments an op's data names — the `_attachments/<name>` registers, kept apart as an op and a record file
// keep every path — each `[name, digest]`, pushed onto `out`: what a dialer uploads after a push, and what a hub
// that forwarded the page waits for its writer to land.
const ATTACHMENTS_PREFIX = `${ATTACHMENTS_FIELD}/`;
const namedBlobs = (data, out) => {
  for (const key of Object.keys(data)) {
    const entry = data[key];
    if (key.startsWith(ATTACHMENTS_PREFIX) && isPlainObject(entry) && isDigest(entry.digest)) {
      out.push([key.slice(ATTACHMENTS_PREFIX.length), entry.digest]);
    }
  }
};

// The register that names `digest` as `name` on the live record `id` in the peer's scopes, or null: the door.
const blobHeld = async (host, state, digest, id, name) => {
  if (typeof id !== 'string' || typeof name !== 'string') return null;
  const { row, load } = host.storage[SOURCE];
  const held = row(id);
  if (held === null || held.gone === true || held.encrypted === true) return null;
  let data = null;
  try {
    data = await load(id);
  } catch {
    return null;
  }
  if (data === null) return null;
  const named = data[ATTACHMENTS_FIELD];
  const entry = isPlainObject(named) ? own(named, name) : undefined;
  if (!isPlainObject(entry) || entry.digest !== digest) return null;
  if (state.scopes === null) return { entry, data };
  try {
    return isInScope(host.scopeOf(id, data), state.scopes) ? { entry, data } : null;
  } catch {
    return null;
  }
};

const blobNamed = async (host, state, digest, id, name) => (await blobHeld(host, state, digest, id, name)) !== null;

// The published copy's URL where the attachment is public and this host's store publishes, else null: public by the
// unit's own rule (`direct.isPublic({ id, name, entry, data, node })` — the last word, whatever the register says)
// or, without one, by the store's (`publicAccess`: every attachment, or those marked `access: 'public'`). The copy
// is laid where it is not there; no such blob in the store is null too. A rule that throws publishes nothing.
const publicUrl = async (host, state, digest, id, name, { entry, data }) => {
  const publication = host.storage[SOURCE].blobStore()?.publication;
  if (publication === undefined) return null;
  const rule = host.direct.isPublic;
  let isOpen = false;
  if (rule === null) isOpen = publication.access === 'all' || entry.access === 'public';
  else {
    try {
      isOpen = rule({ id, name, entry, data, node: state.node }) === true;
    } catch (error) {
      host.logger.warn({ event: 'sync.blob.public.failed', digest, id, err: error });
    }
  }
  if (!isOpen) return null;
  if (!(await publication.published(digest)) && (await publication.publish(digest, entry)) === null) return null;
  return publication.url(digest);
};

/**
 * An upload this host took, published where its record says it is public: at once, so the first reader finds the
 * copy there — and never the upload's failure, since a link asked for later lays what is missing (`linkedBlob`).
 */
const publishSoon = (host, state, digest, id, name) => {
  if (host.direct === null) return;
  const laid = async () => {
    const held = await blobHeld(host, state, digest, id, name);
    if (held !== null) await publicUrl(host, state, digest, id, name, held);
  };
  laid().catch((error) => host.logger.warn({ event: 'sync.blob.publish.failed', digest, id, err: error }));
};

// `{ digest, size, url, expires }`: the blob as a URL its store signed, good until `expires` (a time in
// milliseconds), or null where the store signs none now — it holds no such blob by its own word, or the signing
// failed (said: `sync.blob.sign.failed`) — and the bytes are served the usual way. The store is the seam's
// (`blobStore()`): a follower's own, past the wrapper that refuses its writes.
const signedBlob = async (host, digest) => {
  const presign = host.storage[SOURCE].blobStore()?.presign;
  if (presign === undefined) return null;
  const { expires } = host.direct;
  try {
    const there = await presign.check(digest);
    if (there === null) return null;
    const { url } = await presign.get(digest, { expiresIn: expires });
    host.otel.recordBlob('served', 'direct', 0);
    return { digest, size: there.size, url, expires: Date.now() + expires * 1000 };
  } catch (error) {
    host.logger.warn({ event: 'sync.blob.sign.failed', digest, err: error });
    return null;
  }
};

// `{ digest, size, type, url, expires, public }`: a URL to the blob for a reader (`db.attachments.url()` on a node
// that dials this host), signed by the store for `asked` seconds — this host's `direct.expires` where none is
// asked, `direct.maxExpires` at most — and saying of its response what the register says (src/blobs/response.js: a
// type a browser may not show is a download). Through the door of the bytes. A host that answers no URLs refuses
// (403 `NO_LINKS`), as it refuses a time that is none (400 `BAD_EXPIRES`); a store that cannot sign now is 503.
const linkedBlob = async (host, state, { digest, id, name, expires: asked }, held, notFound) => {
  const no = (message, code, reason) => refuseCall(host, 'blob', message, code, reason, state.node);
  if (host.direct === null || !host.direct.get) throw no('This host hands out no links', 403, 'NO_LINKS');
  if (asked !== undefined && !(Number.isInteger(asked) && asked >= 1)) {
    throw no('expires is whole seconds, 1 or more', 400, 'BAD_EXPIRES');
  }
  const entry = held === null ? null : held.entry;
  const said = responseOf(entry);
  // A public attachment has a URL that does not end: its published copy's, laid now where it is not there. A copy
  // that cannot be laid now is said, and the reader gets a signed link where this host signs them.
  if (held !== null) {
    let open = null;
    try {
      open = await publicUrl(host, state, digest, id, name, held);
    } catch (error) {
      host.logger.warn({ event: 'sync.blob.publish.failed', digest, id, err: error });
    }
    if (open !== null) {
      host.otel.recordBlob('served', 'public', 0);
      return { digest, size: entry.length, type: said.type, url: open, expires: null, public: true };
    }
  }
  const presign = host.storage[SOURCE].blobStore()?.presign;
  if (presign === undefined) throw no('This host hands out no links', 403, 'NO_LINKS');
  const seconds = Math.min(asked ?? host.direct.expires, host.direct.maxExpires);
  let there = null;
  let url = null;
  try {
    there = await presign.check(digest);
    if (there !== null) ({ url } = await presign.get(digest, { expiresIn: seconds, ...said }));
  } catch (error) {
    host.logger.warn({ event: 'sync.blob.sign.failed', digest, err: error });
    throw coded('This host could not sign a link now', 503, 'SIGN_FAILED');
  }
  if (there === null) throw notFound();
  host.otel.recordBlob('served', 'link', 0);
  // The size a reader gets: the attachment's own length where a register says it, the stored bytes otherwise.
  const size = entry === null ? there.size : entry.length;
  return { digest, size, type: said.type, url, expires: Date.now() + seconds * 1000, public: false };
};

// What a host answers inline, as base64 in the call's own answer, where the connection carries no stream: a third
// larger on the wire and one message whole, in this host's memory and the peer's. Past it a blob is served over a
// binary stream alone (413 `NEEDS_STREAM`): the peer dials a transport that has one.
const MAX_INLINE_BLOB = 4 * 1024 * 1024;

const blob = (host) => async (context, args) => {
  const state = peerOf(host, context, 'blob');
  if (host.allow.blob === false) {
    throw refuseCall(host, 'blob', 'This host serves no blobs', 403, 'NOT_SERVED', state.node);
  }
  const digest = args?.digest;
  if (!isDigest(digest)) {
    throw refuseCall(host, 'blob', 'blob needs a digest (SHA-256, hex)', 400, 'BAD_DIGEST', state.node);
  }
  const notFound = () => refuseCall(host, 'blob', `No blob ${digest} here`, 404, 'BLOB_NOT_FOUND', state.node);
  const held = await blobHeld(host, state, digest, args.id, args.name);
  if (host.allow.blob === 'named' && held === null) throw notFound();
  // A link for a reader — a URL to hand to a browser, good for as long as was asked within what this host allows.
  if (args.link === true) return linkedBlob(host, state, args, held, notFound);
  const store = host.storage[DB]?.blobs;
  // A URL in place of the bytes, where the peer asked for one and this host answers them (`unit({ direct })`): what
  // the store says lies under the digest, then its signature on a read of it — the bytes never pass through here.
  // Through the same door as the bytes, and no further: a store that cannot say or sign serves them the usual way.
  if (args.direct === true && host.direct !== null && host.direct.get) {
    const signed = await signedBlob(host, digest);
    if (signed !== null) return signed;
  }
  // The blob as a reading: its size at once, its bytes as they are asked for — a part at a time where the store
  // keeps it in parts, so a host serves a blob it never holds whole.
  const reading = store === undefined ? null : await streamed(store).read(digest);
  if (reading === null) throw notFound();
  const { size } = reading;
  const client = context?.client;
  if (streams(client)) {
    host.otel.recordBlob('served', 'ok', size);
    const stream = client.createStream('syncom/blob', size);
    // The opening packet is out; a piece written in this tick would race the caller's chance to attach a consumer.
    // A part is read only when the transport took the one before: a slow reader holds the store's reads back.
    pumpLater(stream, reading.chunks, (error) => host.logger.warn({ event: 'sync.blob.stream.failed', err: error }));
    return { id: stream.id, size, digest };
  }
  // No stream on this connection: the bytes in the answer itself, one message — within what one message should be.
  if (size > MAX_INLINE_BLOB) {
    const message = `A blob of ${size} bytes is served over a binary stream alone`;
    throw refuseCall(host, 'blob', message, 413, 'NEEDS_STREAM', state.node);
  }
  host.otel.recordBlob('served', 'ok', size);
  return { digest, size, base64: toBase64(await collect(reading.chunks, size)) };
};

const count = (host) => async (context, args) => {
  const { state, ephemeral } = await greeted(host, context, args, 'count');
  try {
    const cursor = cursorOf(host, args, 'count', state);
    const scopes = grant(args.scopes, state.scopes);
    try {
      if (scopes === null) {
        const total = await cursor.count();
        host.otel.recordRead('count', 'ok', total);
        return { count: total, capped: false };
      }
      // A scoped count reads the rows (the catalog knows no scopes), as many as the budget allows: `capped` says
      // when it ended the count.
      const budget = host.limits.rowsPerQuery;
      const { rows, capped } = await walkScoped(host, cursor, scopes, { limit: Infinity, offset: 0, budget });
      host.otel.recordRead('count', capped ? 'capped' : 'ok', rows.length);
      return { count: rows.length, capped };
    } catch (error) {
      throw refuseCall(host, 'count', error.message, 400, BAD_QUERY, state.node);
    }
  } finally {
    ungreet(context, ephemeral);
  }
};

/**
 * The unit `manager.unit(options)` returns. `access` defaults to wrpc's own
 * default, 'session'; `authorize(context, hello)` gates a peer by whatever
 * the transport presented. `drift(schema, peer)` is the manager's report of
 * a schema that disagrees with this node's.
 */

module.exports = { normalizeQuery, query, namedBlobs, blobNamed, publishSoon, blob, count };
