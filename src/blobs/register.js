'use strict';

// A register of an attachment as anyone may believe it: `{ digest, type, length, encoding?, access? }`, each field
// what it says — a digest (the key of the store), a type that is a text, a length that is a count, an encoding that
// is one the attachments plugin makes, an `access` that is the one word the vocabulary has. A register is a peer's
// word: the plugin reads one only so far (`get`, `has`, `list`, `url`), and a sync host serves, takes and publishes
// bytes through the same check (src/sync/blobs/host.js `blobHeld`) — it believed a register by its digest alone
// once, and an `encoding` of a peer's making went into a link's `response-content-encoding` and onto a published
// copy. The length is no cap: a register may name more than a node reads whole. Requires door.js only.

const { isDigest } = require('./door.js');

const ENCODINGS = new Set(['gzip', 'deflate']);
// What a register's `access` says where it says anything: a reader needs no signature.
const PUBLIC = 'public';

const isRegister = (entry) =>
  entry !== null &&
  typeof entry === 'object' &&
  !Array.isArray(entry) &&
  isDigest(entry.digest) &&
  typeof entry.type === 'string' &&
  entry.type.length > 0 &&
  Number.isSafeInteger(entry.length) &&
  entry.length >= 0 &&
  (entry.encoding === undefined || ENCODINGS.has(entry.encoding)) &&
  (entry.access === undefined || entry.access === PUBLIC);

module.exports = { ENCODINGS, PUBLIC, isRegister };
