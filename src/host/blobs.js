'use strict';

// The hosting side of a blob's bytes: the two procedures a unit mounts (src/host/unit.js) and what they stand on.
// `blob` serves an attachment's bytes — or a URL its store signed, or a link for a reader — to a peer that names a
// record in its scopes holding the digest (`blobHeld`: the one door, `blobPut`'s too). `blobPut` takes the bytes of
// an attachment whose register the peer pushed: a stream written into a session of the store (`keep`), base64 in
// the call, or the peer's word that they went to a URL this host signed (`uploaded`: never believed). `publishSoon`
// lays the published copy of what this host took. The rules are the zone's (the CLAUDE.md beside this file).
// Requires rules.js, sessions.js, chunks.js, named.js, scope.js, shape.js, symbols.js, pem.js, hasher.js, door.js, response.js,
// public.js, register.js, stream.js and pipe.js only.

const { coded, refuseCall, pushesBarred } = require('./rules.js');
const { peerOf, endOf } = require('./sessions.js');
const { streams, pumpLater, collect, drain } = require('../sync/chunks.js');
const { MAX_INLINE_BLOB } = require('../sync/blobs/named.js');
const { isInScope } = require('../scope.js');
const { isPlainObject, own } = require('../shape.js');
const { DB, SOURCE } = require('../symbols.js');
const { toBase64, fromBase64 } = require('../crypto/pem.js');
const { createHasher } = require('../crypto/hasher.js');
const { isDigest, MAX_BLOB_BYTES } = require('../blobs/door.js');
const { responseOf, isSeconds } = require('../blobs/response.js');
const { isPublic, copyUrl } = require('../blobs/public.js');
const { FIELD, isRegister } = require('../blobs/register.js');
const { hasStreams, letGo, streamed } = require('../blobs/stream.js');
const { keep } = require('../blobs/pipe.js');

// An attachment's bytes (`syncom/blob { digest, sid, name }`): a wrpc stream of the bytes where the transport carries
// one — written in pieces (`sendLater`, src/sync/chunks.js), each as the transport takes it: one message of the whole
// was what a transport's message limit refused — the bytes as base64 otherwise. Under `allow.blob` 'named' (the
// default) the call names the record and the attachment: served only where a live record in the peer's scopes names the digest under that name — a record
// forgotten, purged, sealed, out of scope, or naming another digest is one answer, 404 `BLOB_NOT_FOUND`, so nothing
// of what this host holds is told; a revoke, a purge, a forget follow the record for free. Under 'any' the digest
// alone serves (a capability: a trusted mesh's). 403 `NOT_SERVED` where `allow.blob` is off, 400 `BAD_DIGEST` for
// what is no digest, 404 where this host holds no bytes (or has no blobs store). `blobNamed` is `blobPut`'s door
// too (below): a peer uploads only the bytes a record it may read names.

const NOOP = () => {};

// What this host's blobs store answers, or its failure as this host tells one. A store that throws under a call is
// the host's trouble and no word of the peer's: thrown as it came, the transport made an internal error of it — no
// log line, no count, and nothing a dialer could tell from its own doing. So it is SAID (`sync.blob.failed`: the
// digest, the record, the peer, which ask of the store — `operation` — and the store's error), counted `failed`
// under the transfer's direction, and answered 503 `STORE_FAILED` through `coded`: no refusal, and the peer asks
// again (a fetch asks the next peer, an upload stays in its queue). Asked the same way is the record that names the
// blob (`'record'`: it did not read) and whose it is (`'scope'`: the scope function threw): read as "nothing names
// it", either was the one 404 — final to a dialer, which dropped the upload for good, the record here for ever without
// its bytes.
const troubleOf = (host, state, direction, operation, { digest, sid }, error) => {
  host.logger.warn({ event: 'sync.blob.failed', digest, sid, node: state.node, operation, err: error });
  host.otel.recordBlob(direction, 'failed', 0);
  return coded('This host failed to look for the blob: ask again', 503, 'STORE_FAILED');
};
const askStore = async (host, state, direction, operation, args, call) => {
  try {
    return await call();
  } catch (error) {
    throw troubleOf(host, state, direction, operation, args, error);
  }
};

// A slot among the transfers of a blob's bytes this unit carries at once — an upload being kept, a download being
// read out, a report being checked against the store: each holds a session's buffers or a reading of the store.
// `limits.blobsAtOnce` bounds them for the unit and `limits.blobsPerPeer` for one node; a unit that names neither
// counts nothing and takes whatever is asked of it. Past either it is 503 `BUSY` through `coded` — no refusal: the
// peer asks again — counted as `busy`. Answers the slot's release, which gives it back once.
const admitted = (host, state, direction) => {
  const { blobsAtOnce, blobsPerPeer } = host.limits;
  if (blobsAtOnce === undefined && blobsPerPeer === undefined) return NOOP;
  const slots = host.transfers;
  const { node } = state;
  const held = slots.byNode.get(node) ?? 0;
  if (slots.open >= (blobsAtOnce ?? Infinity) || held >= (blobsPerPeer ?? Infinity)) {
    host.otel.recordBlob(direction, 'busy', 0);
    throw coded('This host carries as many blobs at once as it may: ask again', 503, 'BUSY');
  }
  slots.open++;
  slots.byNode.set(node, held + 1);
  let isHeld = true;
  return () => {
    if (!isHeld) return;
    isHeld = false;
    slots.open--;
    // As the node's count stands NOW: it took and gave back other slots since.
    const left = slots.byNode.get(node) - 1;
    if (left === 0) slots.byNode.delete(node);
    else slots.byNode.set(node, left);
  };
};

// The register `name` of the record `sid` as `read` reads it, where it is one, names `digest` and the record is in the
// peer's scopes: `{ entry, data }`, or null. A read that failed, or a scope function that threw, is thrown as
// `trouble(operation, error)` says it: never read as null.
const namedIn = async (host, state, digest, sid, name, read, trouble) => {
  let data = null;
  try {
    data = await read(sid);
  } catch (error) {
    throw trouble('record', error);
  }
  if (data === null) return null;
  const named = data[FIELD];
  const entry = isPlainObject(named) ? own(named, name) : undefined;
  if (!isRegister(entry) || entry.digest !== digest) return null;
  if (state.scopes === null) return { entry, data };
  try {
    return isInScope(host.scopeOf(sid, data), state.scopes) ? { entry, data } : null;
  } catch (error) {
    throw trouble('scope', error);
  }
};

// The register that names `digest` as `name` on the live record `sid` in the peer's scopes, or null: the door. A
// register is a peer's word, believed only as far as it is one (`isRegister`: a type, a length, an encoding the
// plugin makes, an `access` the vocabulary has) — what is none is no register here either, the one 404. A record held
// here for a newer schema version names its blobs too: refused, an upload is dropped for good, and the record landed
// with the host's upgrade naming bytes nobody had sent. `direction` is the transfer that asks, whose failure it is where
// this host cannot tell (`troubleOf`: 503); null asks for none, and what was thrown is thrown on.
const blobHeld = async (host, state, direction, digest, sid, name) => {
  if (typeof sid !== 'string' || typeof name !== 'string') return null;
  const { row, load, loadHeld } = host.storage[SOURCE];
  const held = row(sid);
  if (held !== null && held.encrypted === true) return null;
  const isHere = held !== null && held.gone !== true;
  const trouble = (operation, error) =>
    direction === null ? error : troubleOf(host, state, direction, operation, { digest, sid }, error);
  return (
    (isHere && (await namedIn(host, state, digest, sid, name, load, trouble))) ||
    namedIn(host, state, digest, sid, name, loadHeld, trouble)
  );
};

const blobNamed = async (host, state, direction, digest, sid, name) =>
  (await blobHeld(host, state, direction, digest, sid, name)) !== null;

// What the attachments plugin lends whoever else publishes on its node (`db.attachments[SOURCE]`: `{ rule, shown }`
// — the node's public rule, and the word to its sweeps that a copy was laid), or null on a node without the plugin,
// whose `db.attachments` throws.
const publishingOf = (storage) => {
  try {
    return storage.attachments[SOURCE];
  } catch {
    return null;
  }
};

// The published copy's URL where the attachment is public and this host's store publishes, else null. Public by
// the unit's own rule (`direct.isPublic({ sid, name, entry, data, node })` — the last word for this unit's peers,
// whatever the register says), else by the NODE's (`attachments({ isPublic })`, lent by the plugin: a unit that
// names none goes by what the node's own `url()` goes by, so no peer is handed a copy the node itself would not
// lay), else by the store's (`publicAccess`: every attachment, or those marked) — src/blobs/public.js, the one
// order. The copy is laid where it is not there, and the node's sweeps under way are told of it (`shown`: a sweep
// that listed the copies before would take it back as one no register publishes); no such blob in the store is
// null too. A rule that throws publishes nothing.
const publicUrl = async (host, state, digest, sid, name, { entry, data }, again = false) => {
  const publication = host.storage[SOURCE].blobStore()?.publication;
  if (publication === undefined) return null;
  const node = publishingOf(host.storage);
  const rule = host.direct.isPublic ?? node?.rule ?? null;
  const failed = (error) =>
    host.logger.warn({ event: 'sync.blob.public.failed', digest, sid, node: state.node, err: error });
  if (!isPublic(publication, rule, { sid, name, entry, data, node: state.node }, failed)) return null;
  const url = await copyUrl(publication, entry, node === null ? NOOP : node.shown, again);
  // A copy is there: the next one that cannot be laid is said again (`publishFailed`).
  if (url !== null) host.isPublishing = true;
  return url;
};

// A published copy that could not be laid: said ONCE a run of failures, until one is laid again. A store that
// publishes nothing now fails for every upload a unit takes and every link a reader asks for, and the line of each
// said the same.
const publishFailed = (host, state, digest, sid, error) => {
  if (host.isPublishing) {
    host.logger.warn({ event: 'sync.blob.publish.failed', digest, sid, node: state.node, err: error });
  }
  host.isPublishing = false;
};

/**
 * An upload this host took, published where its record says it is public: at once, so the first reader finds the
 * copy there — and never the upload's failure, since a link asked for later lays what is missing (`linkedBlob`).
 */
const publishSoon = (host, state, digest, sid, name) => {
  if (host.direct === null) return;
  const laid = async () => {
    const held = await blobHeld(host, state, null, digest, sid, name);
    // Laid anew (`again`): the bytes landed a moment ago, and asking first whether a copy is there costs what
    // laying one does.
    if (held !== null) await publicUrl(host, state, digest, sid, name, held, true);
  };
  laid().catch((error) => publishFailed(host, state, digest, sid, error));
};

// `{ digest, size, url, expires }`: the blob as a URL its store signed, good until `expires` (a time in
// milliseconds), or null where the store signs none now — it holds no such blob by its own word, or the signing
// failed (said: `sync.blob.sign.failed`) — and the bytes are served the usual way. The store is the seam's
// (`blobStore()`): a follower's own, past the wrapper that refuses its writes.
const signedBlob = async (host, state, digest, sid) => {
  const presign = host.storage[SOURCE].blobStore()?.presign;
  if (presign === undefined) return null;
  const { expires } = host.direct;
  try {
    const there = await presign.check(digest);
    if (there === null) return null;
    // A transfer's URL says of its response what bytes say — an octet-stream to download — whatever the object
    // says of itself: it is a peer's to fetch, never a page's to show.
    const { url } = await presign.get(digest, { expiresIn: expires, ...responseOf(null) });
    host.otel.recordBlob('served', 'direct', 0);
    return { digest, size: there.size, url, expires: Date.now() + expires * 1000 };
  } catch (error) {
    host.logger.warn({ event: 'sync.blob.sign.failed', digest, sid, node: state.node, err: error });
    return null;
  }
};

// What a call named, for the log line of its refusal: a peer's words, so each only where it is the shape it should
// be, and a text no longer than a name is. A refusal with no digest in it could not be traced to a blob.
const MAX_SAID = 256;
const saidOf = (args) => {
  const { digest, sid, name, size } = args ?? {};
  return {
    digest: isDigest(digest) ? digest : null,
    sid: typeof sid === 'string' ? sid.slice(0, MAX_SAID) : null,
    name: typeof name === 'string' ? name.slice(0, MAX_SAID) : null,
    size: Number.isSafeInteger(size) ? size : null,
  };
};

// `{ digest, size, type, url, expires, public }`: a URL to the blob for a reader (`db.attachments.url()` on a node
// that dials this host), signed by the store for `asked` seconds — this host's `direct.expires` where none is
// asked, `direct.maxExpires` at most — and saying of its response what the register says (src/blobs/response.js: a
// type a browser may not show is a download). Through the door of the bytes. A host that answers no URLs refuses
// (403 `NO_LINKS`), as it refuses a time that is none (400 `BAD_EXPIRES`); a store that cannot sign now is 503.
const linkedBlob = async (host, state, args, held, notFound) => {
  const { digest, sid, name, expires: asked } = args;
  const no = (message, code, reason) => refuseCall(host, 'blob', message, code, reason, state.node, saidOf(args));
  if (host.direct === null || !host.direct.get) throw no('This host hands out no links', 403, 'NO_LINKS');
  // No more than that: what is asked is clamped to `direct.maxExpires` below.
  if (asked !== undefined && !isSeconds(asked, Infinity)) {
    throw no('expires is whole seconds, 1 or more', 400, 'BAD_EXPIRES');
  }
  const entry = held === null ? null : held.entry;
  const said = responseOf(entry);
  // A public attachment has a URL that does not end: its published copy's, laid now where it is not there. A copy
  // that cannot be laid now is said, and the reader gets a signed link where this host signs them.
  if (held !== null) {
    let open = null;
    try {
      open = await publicUrl(host, state, digest, sid, name, held);
    } catch (error) {
      publishFailed(host, state, digest, sid, error);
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
    host.logger.warn({ event: 'sync.blob.sign.failed', digest, sid, node: state.node, err: error });
    throw coded('This host could not sign a link now', 503, 'SIGN_FAILED');
  }
  if (there === null) throw notFound();
  host.otel.recordBlob('served', 'link', 0);
  // The size a reader gets: the attachment's own length where a register says it, the stored bytes otherwise.
  const size = entry === null ? there.size : entry.length;
  return { digest, size, type: said.type, url, expires: Date.now() + seconds * 1000, public: false };
};

// Whether what is served is the peer's still, for as long as it is read and goes out: `isHeld()` asked again whenever its
// grant is another one (src/host/sessions.js: `standing`), `stop()` called where it says no, or its hello is over.
// `settled()` answers once nothing is being asked: the last thing awaited before an answer goes. `release()` ends it.
// Where this host cannot tell — `isHeld()` rejected — nothing more goes out either, and `settled()` rejects with it.
const whileHeld = (state, isHeld, stop) => {
  let signal = null;
  let looking = null;
  let isGone = false;
  let failure = null;
  const look = async (before) => {
    await before;
    if (isGone) return;
    try {
      if (!state.isOver && (await isHeld())) return;
    } catch (error) {
      failure = error;
    }
    isGone = true;
    stop();
  };
  const heard = () => {
    listen();
    const asked = look(looking).finally(() => {
      if (looking === asked) looking = null;
    });
    looking = asked;
  };
  const listen = () => {
    ({ signal } = state.standing);
    if (!signal.aborted) signal.addEventListener('abort', heard, { once: true });
  };
  listen();
  return {
    release: () => signal.removeEventListener('abort', heard),
    settled: async () => {
      for (let asked = looking; asked !== null; asked = looking) await asked;
      if (failure !== null) throw failure;
      return !isGone;
    },
  };
};

// The bytes of a blob sent as a stream of the transport's: the stream, announced, and the promise of its end.
const sendBlob = (host, state, { client, digest, sid, reading, release, started }) => {
  const { size } = reading;
  const stream = client.createStream('syncom/blob', size);
  // The opening packet is out; a piece written in this tick would race the caller's chance to attach a
  // consumer. A part is read only when the transport took the one before: a slow reader holds the reads back.
  const failed = (error) => {
    // Ended with the node: said by nobody, the close is its own word.
    if (host.ending.aborted) return;
    host.logger.warn({ event: 'sync.blob.stream.failed', digest, sid, node: state.node, err: error });
  };
  // The node closes under it: the stream is let go of, which ends the pump and hands the reading back.
  const stop = () => stream.terminate?.();
  host.ending.addEventListener('abort', stop, { once: true });
  // Counted when the pump is over, as what it was: `ok` once the last piece went — counted as the stream was
  // announced, a blob was served whose reader let go of it at the first piece, or whose read failed under it.
  const pumping = pumpLater(stream, reading.chunks, failed).then((isWhole) => {
    host.ending.removeEventListener('abort', stop);
    host.serving.delete(pumping);
    if (isWhole === true) host.otel.recordBlob('served', 'ok', size, Date.now() - started);
    else host.otel.recordBlob('served', 'failed', 0);
    return void release();
  });
  host.serving.add(pumping);
  return { stream, pumping };
};

// What a `blob` is answered with: `answer`, the bytes or a URL, or `sending`, what a stream of them is made of.
const answerBlob = async (host, context, args, state) => {
  const started = Date.now();
  const said = saidOf(args);
  const no = (message, code, reason, fields = said) =>
    refuseCall(host, 'blob', message, code, reason, state.node, fields);
  if (host.allow.blob === false) throw no('This host serves no blobs', 403, 'NOT_SERVED');
  const digest = args?.digest;
  if (!isDigest(digest)) throw no('blob needs a digest (SHA-256, hex)', 400, 'BAD_DIGEST');
  const notFound = () => no(`No blob ${digest} here`, 404, 'BLOB_NOT_FOUND');
  const held = await blobHeld(host, state, 'served', digest, args.sid, args.name);
  if (host.allow.blob === 'named' && held === null) throw notFound();
  // A link for a reader — a URL to hand to a browser, good for as long as was asked within what this host allows.
  if (args.link === true) return { answer: await linkedBlob(host, state, args, held, notFound), sending: null };
  const store = host.storage[DB]?.blobs;
  // A URL in place of the bytes, where the peer asked for one and this host answers them (`unit({ direct })`): what
  // the store says lies under the digest, then its signature on a read of it — the bytes never pass through here.
  // Through the same door as the bytes, and no further: a store that cannot say or sign serves them the usual way.
  if (args.direct === true && host.direct !== null && host.direct.get) {
    const signed = await signedBlob(host, state, digest, said.sid);
    if (signed !== null) return { answer: signed, sending: null };
  }
  const view = store === undefined ? null : streamed(store);
  const client = context?.client;
  const canStream = streams(client);
  const tooLong = (size) =>
    no(`A blob of ${size} bytes is served over a binary stream alone`, 413, 'NEEDS_STREAM', { ...said, size });
  // The bytes pass through this host from here on: a slot of its transfers, given back when the last went.
  const release = admitted(host, state, 'served');
  let reading = null;
  // The reading and the slot are the pump's once it has them; on every other way out they are let go of here.
  let isHandedOn = false;
  try {
    // No stream on this connection: the answer is one message, within what one message should be. Where the
    // keyspace tells a blob's size without its bytes it is asked FIRST, and a blob past that is refused with no
    // reading opened: over a bucket a reading is a connection held, and a peer on a text transport asked at will.
    const ask = (operation, call) => askStore(host, state, 'served', operation, args, call);
    if (view !== null && !canStream && hasStreams(store)) {
      const size = await ask('size', () => view.size(digest));
      if (size === null) throw notFound();
      if (size > MAX_INLINE_BLOB) throw tooLong(size);
    }
    // The blob as a reading: its size at once, its bytes as they are asked for — a part at a time where the store
    // keeps it in parts, so a host serves a blob it never holds whole.
    reading = view === null ? null : await ask('read', () => view.read(digest));
    if (reading === null) throw notFound();
    const { size } = reading;
    if (canStream) {
      isHandedOn = true;
      return { answer: null, sending: { client, digest, sid: args.sid, reading, release, started } };
    }
    if (size > MAX_INLINE_BLOB) throw tooLong(size);
    const bytes = await ask('read', () => collect(reading.chunks, size));
    host.otel.recordBlob('served', 'ok', size, Date.now() - started);
    return { answer: { digest, size, base64: toBase64(bytes) }, sending: null };
  } finally {
    if (!isHandedOn) {
      if (reading !== null) await letGo(reading.chunks);
      release();
    }
  }
};

const serveBlob = (host) => async (context, args) => {
  const state = await peerOf(host, context, 'blob');
  let stream = null;
  let pumping = null;
  // Opened to be sent, and not on its way yet.
  let unsent = null;
  // By its digest alone (`allow.blob: 'any'`) a blob is whoever's greeted; by the record that names it, whoever's may
  // read that.
  const isHeld = async () =>
    host.allow.blob === 'any' || (await blobNamed(host, state, 'served', args.digest, args.sid, args.name));
  const watch = whileHeld(state, isHeld, () => stream?.terminate?.());
  try {
    const { answer, sending } = await answerBlob(host, context, args, state);
    unsent = sending;
    if (!(await watch.settled())) {
      if (state.isOver) throw endOf(host, state);
      const { digest } = args;
      throw refuseCall(host, 'blob', `No blob ${digest} here`, 404, 'BLOB_NOT_FOUND', state.node, saidOf(args));
    }
    if (sending === null) return answer;
    ({ stream, pumping } = sendBlob(host, state, sending));
    unsent = null;
    return { id: stream.id, size: sending.reading.size, digest: sending.digest };
  } finally {
    if (unsent !== null) {
      await letGo(unsent.reading.chunks);
      unsent.release();
    }
    // For as long as the bytes go out.
    if (pumping === null) watch.release();
    else pumping.then(watch.release);
  }
};

// What became of the bytes a peer sent (`keep`, src/blobs/pipe.js), as this host answers it: `[message, code,
// reason]`. Bytes that are wrong are the peer's doing and final: not the size announced, by this host's count or by
// the transport's (a stream cut short of its size or run past it is failed with 400, one its sender let go of with
// 499), or not the digest. A stream that broke on its way is no word on the bytes — the reader idle too long (408),
// the sender too far ahead of it (413: a peer whose wrpc does not pace), the connection — and neither is a store
// that failed: 503 both, which a dialer tries again. Telling the two apart is the point: one as the other dropped
// an upload for good, or asked for a forgery again for ever.
const SENDERS_DOING = new Set([400, 499]);
const answerOf = (kept) => {
  const { outcome } = kept;
  if (outcome === 'mismatch') return ['The bytes are not the digest', 400, 'BLOB_MISMATCH'];
  if (outcome === 'short' || outcome === 'long' || (outcome === 'stalled' && SENDERS_DOING.has(kept.error?.code))) {
    return ['The stream is not the size it announced', 400, 'BAD_BLOB'];
  }
  if (outcome === 'stalled') return ['The stream broke on its way: send the bytes again', 503, 'STREAM_STALLED'];
  return ['This host could not store the bytes: send them again', 503, 'STORE_FAILED'];
};

// Whether a `blobPut` is one of its forms: a probe (with the size where the dialer's store tells one without the
// bytes — a URL is signed for a size, so `direct` asks for one only beside it), the word that the bytes went to a URL
// (`done`, with the size), a stream of that size, or base64.
const isShaped = ({ base64, stream, size, done }, client) => {
  const isSized = Number.isSafeInteger(size) && size >= 0;
  if (done !== undefined) return done === true && isSized && stream === undefined && base64 === undefined;
  if (stream !== undefined) return base64 === undefined && typeof stream === 'string' && isSized && streams(client);
  if (base64 === undefined) return size === undefined || isSized;
  return typeof base64 === 'string' && (size === undefined || isSized);
};

// The uploads a session was signed a URL for and has not reported: by digest, the session's own, MAX_SIGNED of them
// and the oldest forgotten past that. A `done` is checked against the store for one of these alone.
const MAX_SIGNED = 64;
const noteSigned = (state, digest) => {
  const signed = (state.signed ??= new Set());
  // Signed again, it is the newest.
  signed.delete(digest);
  signed.add(digest);
  if (signed.size > MAX_SIGNED) signed.delete(signed.values().next().value);
};

// A URL a peer may PUT the blob to, where it asked for one and this host answers them (`unit({ direct })`):
// `{ url, method, headers, expires }`, signed by the store for exactly these bytes — their length and their SHA-256
// — or undefined where the store signs none now (said: `sync.blobPut.sign.failed`) and the bytes come over the link.
const signedPut = async (host, state, store, { digest, sid }, size) => {
  if (store.presign === undefined) return undefined;
  const { expires } = host.direct;
  try {
    const put = await store.presign.put(digest, { length: size, expiresIn: expires });
    noteSigned(state, digest);
    return { ...put, expires: Date.now() + expires * 1000 };
  } catch (error) {
    host.logger.warn({ event: 'sync.blobPut.sign.failed', digest, sid, node: state.node, err: error });
    return undefined;
  }
};

// A peer's word that the bytes went to the URL (`done`), held to what the store says lies there — never believed:
// `'absent'` where nothing does, `'wrong'` where what does is not the digest's bytes (and it is taken away),
// `'kept'` where it is. The store's own SHA-256 of the object is the proof where it kept one (an upload through the
// URL has it); where it did not, the blob is read back and hashed here. Only bytes PROVEN wrong are taken away: a
// blob is one for every record that names its digest, and a peer's word — its size, say — removes nobody's.
const ABSENT = Object.freeze({ found: 'absent', size: 0 });
const uploaded = async (store, digest, ending) => {
  // Asked of the store NOW, whatever it remembers of the digest: this is a check of what a peer says it sent.
  const there = await store.presign.check(digest, { fresh: true });
  if (there === null) return ABSENT;
  let { sha256 } = there;
  if (sha256 === null) {
    const hasher = createHasher();
    const reading = await streamed(store).read(digest);
    if (reading === null) return ABSENT;
    for await (const chunk of reading.chunks) {
      // The node closes under the check: the reading is let go of by the loop's own way out.
      if (ending.aborted) throw ending.reason;
      await hasher.update(chunk);
    }
    sha256 = hasher.digest();
  }
  if (sha256 === digest) return { found: 'kept', size: there.size };
  await store.remove(digest);
  return { found: 'wrong', size: there.size };
};

// The same, one check a digest at a time on this host: whoever asks while one runs is answered by it.
const verified = (host, store, digest) => {
  const running = host.verifying.get(digest);
  if (running !== undefined) return running;
  const checking = uploaded(store, digest, host.ending).finally(() => host.verifying.delete(digest));
  host.verifying.set(digest, checking);
  return checking;
};

// Bytes this host holds and a peer was just told it need not send. They may have come by a way that told nobody: a
// direct upload whose `done` was lost with the link lies in the store, and the next probe is answered `have` — the
// peer settles, and unless the answer tells `landed` too, a hub never sends them on to its own hosts, a follower
// never tells its writer, and no public copy is laid. Told ONCE a digest (`host.told`, MAX_TOLD of them): a probe is
// cheap to repeat, and what `landed` reaches (a follower's inbox) is not.
const MAX_TOLD = 4096;
const heldHere = (host, state, digest, sid, name) => {
  const { told } = host;
  if (told.has(digest)) return;
  if (told.size >= MAX_TOLD) told.clear();
  told.add(digest);
  host.landed(digest);
  publishSoon(host, state, digest, sid, name);
};

// A peer's word that the bytes went to a URL (`done`), answered. Checked against the store only where THIS session
// was signed a URL for the digest, and once: a word about bytes costs a HEAD and, where the store kept no SHA-256 of
// the whole (whatever came over the link), a read of the blob — a peer that repeated it had the host read a blob it
// held as often as it liked. Any other `done` is answered as a probe is, with no read.
const reported = async (host, state, store, { digest, sid, name }, canSign, no) => {
  const absent = () => coded('Nothing was uploaded under that digest', 409, 'NOT_UPLOADED');
  const named = { digest, sid };
  if (!(canSign && state.signed?.delete(digest) === true)) {
    if (!(await askStore(host, state, 'received', 'has', named, () => store.has(digest)))) {
      host.otel.recordBlob('received', 'absent', 0);
      throw absent();
    }
    heldHere(host, state, digest, sid, name);
    return { digest, have: true };
  }
  // A check may read the blob back: a transfer through this host like any other.
  const release = admitted(host, state, 'received');
  let checked = ABSENT;
  try {
    checked = await askStore(host, state, 'received', 'check', named, () => verified(host, store, digest));
  } finally {
    release();
  }
  if (checked.found === 'wrong') {
    // The one thing this host TAKES AWAY: an object proven not to be the digest's bytes. Said, with what it was.
    host.logger.warn({ event: 'sync.blobPut.removed', digest, sid, name, node: state.node, size: checked.size });
    host.otel.recordBlob('received', 'mismatch', 0);
    throw no('What lies in the store is not the digest’s bytes', 400, 'BLOB_MISMATCH');
  }
  // No refusal of the bytes: they are not there, and the peer sends them over the link. Counted: a peer whose
  // uploads to a URL keep landing nowhere has a bucket, or a CORS rule, that is wrong.
  if (checked.found === 'absent') {
    host.otel.recordBlob('received', 'absent', 0);
    throw absent();
  }
  // What the store holds, never the size the peer said.
  host.otel.recordBlob('received', 'direct', checked.size);
  host.told.add(digest);
  host.landed(digest);
  publishSoon(host, state, digest, sid, name);
  return { digest, have: true };
};

// The bytes a peer sent, kept — under a slot of this host's transfers — or the answer for what was not kept.
const taken = async (host, state, store, source, said, no) => {
  const release = admitted(host, state, 'received');
  let kept = null;
  host.keeping.open++;
  try {
    kept = await keep(store, source, { digest: said.digest, length: said.length, signal: host.ending });
  } finally {
    host.keeping.open--;
    release();
  }
  if (kept.outcome === 'kept') return kept;
  const answer = answerOf(kept);
  // Bytes that are not the digest's are a mismatch, as on the dialing side; a size that is not the stream's a refusal.
  let result = kept.outcome === 'mismatch' ? 'mismatch' : 'refused';
  if (answer[1] === 503) result = 'failed';
  host.otel.recordBlob('received', result, 0);
  // Not this peer's doing, and no refusal: told as a failure of the call, which its dialer makes again.
  if (answer[1] === 503) {
    const { digest, sid } = said;
    host.logger.warn({
      event: 'sync.blobPut.failed',
      reason: answer[2],
      digest,
      sid,
      node: state.node,
      err: kept.error,
    });
    throw coded(answer[0], answer[1], answer[2]);
  }
  throw no(answer[0], answer[1], answer[2]);
};

// What one blob may be on this host — the unit's own limit where it is the lower, else what the store takes — and
// the refusal's reason past it. A unit that says nothing takes MAX_BLOB_BYTES.
const capOf = (store, limits) => {
  const cap = typeof store.maxBytes === 'number' ? store.maxBytes : MAX_BLOB_BYTES;
  const said = limits.bytesPerBlob ?? MAX_BLOB_BYTES;
  const isOwn = limits.bytesPerBlob !== undefined && said < cap;
  return { max: Math.min(said, cap), reason: isOwn ? 'BYTES_PER_BLOB' : 'BLOB_TOO_LARGE' };
};

// `syncom/blobPut { digest, sid, name, size }` and the bytes of an attachment whose register the peer pushed — the
// dialer uploads them after a push this host took (./transfers.js #upload), so a node behind this host reads them
// here. The bytes come as a stream of the transport's, announced before the call (`stream` its id, `size` its
// bytes), or as `base64` in the call where the link carries no stream. A stream is never held whole: its pieces are
// counted, hashed and written into a session of the store as they come (`keep`), each read only when the one
// before it was stored — a slow store holds the dialer back — and committed under the digest only if the count and
// the hash say so; whatever the answer, the stream is let go of (wrpc then tells the dialer to stop) and nothing of
// bytes that were not kept is left. Taken only where a live record in the peer's scopes names the digest under
// that name (`blobNamed`: one 404 `NOT_NAMED` for every miss, so nothing is told) and within what this host takes
// for one blob — `limits.bytesPerBlob` (64 MiB where the unit says nothing: a store that takes gigabytes does not
// open a host to them unasked) and the store's own cap — 413, told by the `size` before a byte is read, which is
// why a probe says it too. What the bytes then turn out to be is `answerOf`'s to say. Without bytes the call is a
// probe: `have` says whether this host holds them, so the bytes cross once, and `stream` whether this connection
// carries one. A unit that takes no pushes takes no bytes (403 `READ_ONLY`), nor a host without a blobs store (403
// `NOT_SERVED`). A hub that cannot write is one of two (the seam's `blobStore`): a FOLLOWER keeps the bytes all the
// same, in the engine's own store — the one its writer reads; a blob is content-addressed and outside every write
// set, so no lock and no op is involved — through this same door, which opens once it hears the record: until then
// a register it forwarded for the peer is 425 `NOT_YET` (`shared.expects`: FORWARD_TTL long, to the node that
// pushed it and no other — every other miss stays the one 404), so a blob is written only where the writer holds
// the record naming it; a hub whose LEASE WAS LOST writes nothing more and says so for good (403 `READ_ONLY`). Kept,
// the bytes go on to the hosts this node pushed the register to (`landed`).
//
// What this call answers for is HELD against the node's own sweep from the record that names it to the answer
// (`held`: the attachments plugin's `hold`, where the node has the plugin). A sweep that had read the record before
// the register landed found the bytes unnamed: it took the blob a moment after this host answered `have` — so
// nobody sent the bytes again — or the head a kept stream had just found there. Held, a sweep that reaches the
// digest leaves it, and one that is removing it now is waited for: the answer then says the bytes are not here.
// (A sweep of ANOTHER process — the writer's, where this is a follower — hears the register through its own
// storage; what a follower holds in flight is not its to see: the limit the guide names.)
const held = (host, digest) => {
  const node = publishingOf(host.storage);
  return node === null ? NOOP : node.hold(digest);
};

const takeBlob = (host) => async (context, args) => {
  const started = Date.now();
  const { storage, limits } = host;
  const state = await peerOf(host, context, 'blobPut');
  const said = saidOf(args);
  const no = (message, code, reason) => refuseCall(host, 'blobPut', message, code, reason, state.node, said);
  const barred = pushesBarred(host, state);
  if (barred !== null) throw no(barred, 403, 'READ_ONLY');
  const store = storage[SOURCE].blobStore();
  if (store === null) throw no('This hub lost its lease and writes nothing more: upload to another', 403, 'READ_ONLY');
  if (store === undefined) throw no('This host keeps no blobs', 403, 'NOT_SERVED');
  const { digest, sid, name, base64, stream, size, done } = args ?? {};
  if (!isDigest(digest)) throw no('blobPut needs a digest (SHA-256, hex)', 400, 'BAD_DIGEST');
  const client = context?.client;
  const isStreamed = stream !== undefined;
  if (!isShaped(args ?? {}, client)) {
    throw no('blobPut takes the size of its bytes, and the bytes as a stream or as base64', 400, 'BAD_BLOB');
  }
  const canSign = host.direct !== null && host.direct.put && store.presign !== undefined;
  let readable = null;
  let release = NOOP;
  if (isStreamed) {
    try {
      readable = client.getStream(stream);
    } catch {
      throw no('No such stream on this connection', 400, 'BAD_BLOB');
    }
  }
  try {
    // Told by the size said, or by the text's length before a byte is decoded (four characters carry three bytes),
    // then by the bytes.
    const { max, reason: pastReason } = capOf(store, limits);
    const past = () => no(`A blob past ${max} bytes`, 413, pastReason);
    if ((size !== undefined && size > max) || (base64 !== undefined && base64.length > Math.ceil(max / 3) * 4)) {
      throw past();
    }
    // Bytes in the call itself are one message, held here as text and again as bytes: within what `blob` answers
    // inline, the other way. Past it they come as a stream.
    if (base64 !== undefined && base64.length > Math.ceil(MAX_INLINE_BLOB / 3) * 4) {
      throw no(`A blob past ${MAX_INLINE_BLOB} bytes is taken over a binary stream alone`, 413, 'NEEDS_STREAM');
    }
    if (!(await blobNamed(host, state, 'received', digest, sid, name))) {
      // No refusal: the course of an upload through a follower, neither logged nor counted as one.
      if (storage.readOnly && host.shared !== null && host.shared.expects(state.node, `${digest}/${sid}/${name}`)) {
        throw coded('The writer has not landed the record that names it yet', 425, 'NOT_YET');
      }
      throw no('No record of yours names it', 404, 'NOT_NAMED');
    }
    release = await held(host, digest);
    if (done === true) return await reported(host, state, store, { digest, sid, name }, canSign, no);
    const hasBytes = isStreamed || base64 !== undefined;
    // Asked of the store by a probe, and by a call whose bytes are worth not reading: a LARGE stream, which this
    // host then lets go of before a byte of it. A small upload comes after a probe answered `have: false` a moment
    // ago, and asking again was a second HEAD for every one of them: its bytes, if they landed meanwhile another
    // way, are kept again — the same bytes under the same digest.
    const isSmall = base64 !== undefined || (isStreamed && size <= MAX_INLINE_BLOB);
    if (!isSmall && (await askStore(host, state, 'received', 'has', args, () => store.has(digest)))) {
      heldHere(host, state, digest, sid, name);
      return { digest, have: true };
    }
    if (!hasBytes) {
      const probe = { digest, have: false, stream: streams(client) };
      const isUrlAsked = canSign && args.direct === true && size !== undefined;
      const put = isUrlAsked ? await signedPut(host, state, store, said, size) : undefined;
      if (put !== undefined) probe.put = put;
      return probe;
    }
    let source = null;
    let length = size;
    if (isStreamed) source = drain(readable);
    else {
      const bytes = fromBase64(base64);
      if (bytes.length > max) throw past();
      source = [bytes];
      length = bytes.length;
    }
    const kept = await taken(host, state, store, source, { digest, sid: said.sid, length }, no);
    host.otel.recordBlob('received', 'ok', kept.size, Date.now() - started);
    host.told.add(digest);
    host.landed(digest);
    publishSoon(host, state, digest, sid, name);
    return { digest, have: true };
  } finally {
    release();
    // Read or not, the stream is let go of: the dialer is told to stop, what is still on its way is dropped.
    if (readable !== null) await readable.terminate();
  }
};

// A procedure that carries a blob's bytes, as the unit mounts it. Refused once the node closes (503 `CLOSING`, no
// refusal: the peer asks another host, or this one again) — the blobs store is the engine's, outside the queue that
// refuses a write of a closed database, and took a peer's bytes for one — and in flight for as long as it runs:
// `close()` ends what is in flight (`host.ending`) and waits for it to let go (`host.serving`).
const served = (host, handler) => async (context, args) => {
  if (host.closing()) throw coded('This host is closing', 503, 'CLOSING');
  const running = handler(context, args);
  host.serving.add(running);
  try {
    return await running;
  } finally {
    host.serving.delete(running);
  }
};

const blob = (host) => served(host, serveBlob(host));
const blobPut = (host) => served(host, takeBlob(host));

module.exports = { blobNamed, publishSoon, blob, blobPut };
