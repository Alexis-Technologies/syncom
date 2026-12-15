'use strict';

// A register of an attachment as anyone may believe it: `{ digest, type, length, encoding?, access? }`, each field
// what it says — a digest (the key of the store), a type that is a text, a length that is a count, an encoding that
// is one the attachments plugin makes, an `access` that is the one word the vocabulary has. A register is a peer's
// word: the plugin reads one only so far (`get`, `has`, `list`, `url`), and a sync host serves, takes and publishes
// bytes through the same check (src/sync/blobs/host.js `blobHeld`) — it believed a register by its digest alone
// once, and an `encoding` of a peer's making went into a link's `response-content-encoding` and onto a published
// copy. The length is no cap: a register may name more than a node reads whole. `registersOf` finds them in a
// record's data, in either shape it comes in. Requires door.js only.

const { isDigest } = require('./door.js');

// The field a record's attachments are named under, each a path of its own: `_attachments/<name>`.
const FIELD = '_attachments';
const PREFIX = `${FIELD}/`;
// A name an attachment may have: one segment of a path.
const NAME = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,127}$/;
const isName = (value) => typeof value === 'string' && NAME.test(value);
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

/**
 * The registers a record's data names, each told as `found(name, entry)`: a reader's view nests the field
 * (`_attachments: { name: entry }`), a stored record, an op and a dump with its meta keep every path apart
 * (`'_attachments/name': entry`). What is no register is told to nobody.
 */
const registersOf = (data, found) => {
  const held = data[FIELD];
  if (held !== null && typeof held === 'object' && !Array.isArray(held)) {
    for (const name of Object.keys(held)) {
      if (isRegister(held[name])) found(name, held[name]);
    }
  }
  for (const key of Object.keys(data)) {
    if (key.startsWith(PREFIX) && isRegister(data[key])) found(key.slice(PREFIX.length), data[key]);
  }
};

module.exports = { FIELD, PREFIX, isName, ENCODINGS, PUBLIC, isRegister, registersOf };
