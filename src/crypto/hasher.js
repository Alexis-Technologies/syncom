'use strict';

// SHA-256 of bytes that come in pieces: `createHasher()` → `{ update(bytes), digest() }`, the digest as lowercase
// hex — what names an attachment's blob, taken as a stream of it goes by, so no one holds the whole blob to hash it.
// The Node.js half, over node:crypto. The browser half (./hasher.browser.js, through package.json#browser) hashes
// in JavaScript and lets the event loop run on the way, so its `update` answers a promise: shared code awaits
// `update`, and calls `digest` once, after the last one.

const crypto = require('node:crypto');

const createHasher = () => {
  const hash = crypto.createHash('sha256');
  return {
    update(bytes) {
      hash.update(bytes);
    },
    digest: () => hash.digest('hex'),
  };
};

module.exports = { createHasher };
