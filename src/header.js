'use strict';

// What names an op: the core's, so that a node without the signing plugin
// names an op as one with it does (src/signing/sign.js signs what is here).
// The HEADER is a positional JSON array under a version number — origin, seq,
// ts, type, sid, scope, from, v, actor, the DIGEST of the payload, the message
// of a transaction (`msg`) and `prev` — and, where the node that mints the
// op signs it, the payload (`data`, `meta`, `key`, `value`, `vector`) is
// digested in canonical JSON, salted with a nonce. The FINGERPRINT of an op
// is the SHA-256 of its header: the same on every node, whole after a purge
// scrubbed the payload and the nonce (the digest stays), covering the
// payload through the digest where there is one (an unsigned op's covers its
// header alone), and — through `prev`, the fingerprint of the op before it
// in its stream (`origin@scope`, vector.js opKey; `link` in src/commit.js
// sets it) — a hash of the whole stream up to it. Two ops at one seq of one stream have two
// fingerprints, and an op whose `prev` is not the one a node holds for the
// seq before it follows another branch: both are equivocation, refused at
// src/replication/apply.js `admit`.

const { hashOf, hashText } = require('./crypto/digest.js');
const { canonical } = require('./shape.js');

const HEADER_VERSION = 1;
const PAYLOAD = ['data', 'meta', 'key', 'value', 'vector'];

// The fields a digest covers, as the op carries them; null when it carries
// none (a `delete`, a `purge`, a scrubbed op).
const payloadOf = (op) => {
  let payload = null;
  for (let i = 0; i < PAYLOAD.length; i++) {
    const name = PAYLOAD[i];
    if (op[name] === undefined) continue;
    if (payload === null) payload = {};
    payload[name] = op[name];
  }
  return payload;
};

// Positional, so the key order of the op object plays no part; `null` for
// an absent field, so a header with and without one differ in the text.
const headerOf = (op) => [
  HEADER_VERSION,
  op.origin,
  op.seq,
  op.ts,
  op.type,
  op.sid ?? null,
  op.scope ?? null,
  op.from ?? null,
  op.v ?? null,
  op.actor ?? null,
  op.digest ?? null,
  op.msg ?? null,
  op.prev ?? null,
];

// The header as JSON text: what a signature covers, what the fingerprint
// hashes, and what a log line holds of the op (src/log.js) — made once.
const headerText = (op) => JSON.stringify(headerOf(op));
const signedMessage = headerText;

// SHA-256 as base64url — a string, or a promise for a payload past 64 KiB in the browser: await it.
const digestOf = (nonce, payload) => hashOf(`${nonce}\n${canonical(payload)}`);
const fingerprintOf = (op) => hashText(headerText(op));

// The header's fields after its version, in its order: what `opOf` reads back.
const FIELDS = ['origin', 'seq', 'ts', 'type', 'sid', 'scope', 'from', 'v', 'actor', 'digest', 'msg', 'prev'];
const KNOWN = new Set(FIELDS.concat(PAYLOAD));

// What of an op is in neither its header nor its payload — the signature,
// the nonce — or null.
const restOf = (op) => {
  let rest = null;
  for (const key of Object.keys(op)) {
    if (KNOWN.has(key)) continue;
    (rest ??= {})[key] = op[key];
  }
  return rest;
};

// An op made whole from a header, a payload and the rest, as a log line
// holds them (src/log.js): null when the header is not one of this
// version. A field absent from the op is null in the header, and absent
// again here.
const opOf = (header, payload, rest) => {
  if (!Array.isArray(header) || header[0] !== HEADER_VERSION || header.length !== FIELDS.length + 1) return null;
  const op = {};
  for (let i = 0; i < FIELDS.length; i++) {
    const value = header[i + 1];
    if (value !== null) op[FIELDS[i]] = value;
  }
  if (payload !== null && typeof payload === 'object') {
    for (let i = 0; i < PAYLOAD.length; i++) {
      const name = PAYLOAD[i];
      if (payload[name] !== undefined) op[name] = payload[name];
    }
  }
  if (rest !== null && typeof rest === 'object') {
    for (const key of Object.keys(rest)) {
      if (key !== '__proto__') op[key] = rest[key];
    }
  }
  return op;
};

// An op's PROOF: its header and its signature, `[header, sig]` — that its origin made it, at its place in its stream, and
// nothing of what it says. Null for an op nobody signed.
const proofOf = (op) => (op.sig === undefined ? null : [headerOf(op), op.sig]);

// The op of a proof as far as it goes — a scrubbed one's shape — or null for what is no proof: a peer's.
const opOfProof = (proof) => {
  if (!Array.isArray(proof) || typeof proof[1] !== 'string') return null;
  const op = opOf(proof[0], null, { sig: proof[1], scrubbed: true });
  return op !== null && typeof op.origin === 'string' && Number.isSafeInteger(op.seq) ? op : null;
};

// What a scrub takes from an op, in place: its payload and the nonce that
// salted its digest. The header, the digest and the signature stay — a
// scrubbed op still verifies (src/log.js #scrub, and src/replication/apply.js for an op
// that lands on a purged record) — and the op says it was scrubbed
// (`scrubbed`, the 20th slot on the wire, in the log line's rest): a no-op
// wherever it lands, never malformed, so a withheld or refused op travels
// as a header and leaves no gap.
const scrubOp = (op) => {
  delete op.data;
  delete op.meta;
  delete op.key;
  delete op.value;
  delete op.nonce;
  op.scrubbed = true;
};

// A scrub a rule made — `beforeSend` that said no, a host's `authorizeWrite` that refused, a record outside the
// pusher's scopes — marked `withheld` (the 20th slot's second value, 2): applied nowhere, a purge included, where a
// purge's own scrub (src/log.js #scrub) still purges every node it reaches.
const withholdOp = (op) => {
  scrubOp(op);
  op.withheld = true;
};

// The op's payload digested under a fresh nonce, once: an op that has its
// digest keeps it.
const digest = async (op) => {
  if (op.digest !== undefined) return;
  const payload = payloadOf(op);
  if (payload === null) return;
  op.nonce = globalThis.crypto.randomUUID();
  op.digest = await digestOf(op.nonce, payload);
};

module.exports = {
  HEADER_VERSION,
  payloadOf,
  headerOf,
  headerText,
  signedMessage,
  digestOf,
  fingerprintOf,
  restOf,
  opOf,
  proofOf,
  opOfProof,
  scrubOp,
  withholdOp,
  digest,
};
