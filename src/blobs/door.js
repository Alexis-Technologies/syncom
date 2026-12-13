'use strict';

// The door of every blobs store (src/engine.js `blobs`): what a key and a
// blob must be before any medium sees them. A blob's key is its SHA-256 as
// hex — 64 lowercase characters, nothing else: a digest is a file name in the
// files engine and a filter everywhere else, and a register a peer wrote
// names one (src/attachments). A blob is a Uint8Array of at most
// MAX_BLOB_BYTES (64 MiB): what a peer is asked for WHOLE over `syncom/blob`,
// what every door that takes plain bytes whole takes (attachments.put of bytes in
// hand, fetchBytes, the at-rest wrapper's put, a stream into a store that keeps a
// blob whole) — the one cap, here; a blob that streams is as large as its store takes; a store under the wrapper holds
// the sealed bytes, SEAL_OVERHEAD more (what `sealedLength` of
// src/encryption/sealed-blobs.js adds to a blob at the cap), so an engine's
// store takes MAX_STORED_BYTES, and a blob at the cap is stored at rest. Required by the engines, the
// at-rest wrapper, the served store, the attachments plugin and the dialer's
// fetches; a module of its own so that engine.js, which every block
// bundles, carries none of it. ALX_ERR_BLOB_TOO_LARGE is a DataError: a size is
// data. Requires argument-errors.js only.

const { ArgumentError, DataError } = require('../argument-errors.js');

const MAX_BLOB_BYTES = 64 * 1024 * 1024;
// What sealing a blob at the cap adds: the tag of each of its 64 segments of a mebibyte, 16 bytes, and its key
// sealed, 60 — a number here and no function, so the door carries none of the format; tests/encryption.blobs.test.js
// holds it to `sealedLength(MAX_BLOB_BYTES)`.
const SEAL_OVERHEAD = 64 * 16 + 60;
const MAX_STORED_BYTES = MAX_BLOB_BYTES + SEAL_OVERHEAD;
const DIGEST = /^[0-9a-f]{64}$/;

/** Whether `value` is a blob's key: SHA-256 as 64 lowercase hex characters. */
const isDigest = (value) => typeof value === 'string' && value.length === 64 && DIGEST.test(value);

/** A digest, or a TypeError naming the store's method (`label`). */
const checkDigest = (value, label) => {
  if (!isDigest(value)) throw new ArgumentError(`${label}: ${JSON.stringify(value)} is not a digest (SHA-256 as hex)`);
  return value;
};

/**
 * A blob's bytes: a Uint8Array (a TypeError otherwise) within `max` — MAX_BLOB_BYTES at a door that takes plain bytes,
 * MAX_STORED_BYTES at an engine's store, which may hold them sealed (ALX_ERR_BLOB_TOO_LARGE past it).
 */
const checkBlobBytes = (bytes, label, max = MAX_BLOB_BYTES) => {
  if (!(bytes instanceof Uint8Array)) throw new ArgumentError(`${label}: a blob is a Uint8Array`);
  if (bytes.length > max) {
    throw new DataError(`${label}: a blob of ${bytes.length} bytes is past the cap (${max})`, {
      code: 'ALX_ERR_BLOB_TOO_LARGE',
      details: {
        length: bytes.length,
        max,
      },
    });
  }
  return bytes;
};

module.exports = { MAX_BLOB_BYTES, SEAL_OVERHEAD, MAX_STORED_BYTES, isDigest, checkDigest, checkBlobBytes };
