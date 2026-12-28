'use strict';

// What both ends of a blob's way between two nodes say one way: the attachments an op's data names (`namedBlobs`), and
// how many bytes one message carries of a blob where no stream does (`MAX_INLINE_BLOB`). Apart from the host's half
// (host.js), or a node that dials alone would carry a host's sessions and rules for these two. Requires door.js,
// register.js and shape.js only.

const { isDigest } = require('../../blobs/door.js');
const { PREFIX } = require('../../blobs/register.js');
const { isPlainObject } = require('../../shape.js');

// What a host answers inline, as base64 in the call's own answer, where the connection carries no stream: a third
// larger on the wire and one message whole, in this host's memory and the peer's. Past it a blob is served over a
// binary stream alone (413 `NEEDS_STREAM`): the peer dials a transport that has one.
const MAX_INLINE_BLOB = 4 * 1024 * 1024;

// The attachments an op's data names — the `_attachments/<name>` registers, kept apart as an op and a record file
// keep every path — each `[name, digest]`, pushed onto `out`: what a dialer uploads after a push, and what a hub
// that forwarded the page waits for its writer to land.
const namedBlobs = (data, out) => {
  for (const key of Object.keys(data)) {
    const entry = data[key];
    if (key.startsWith(PREFIX) && isPlainObject(entry) && isDigest(entry.digest)) {
      out.push([key.slice(PREFIX.length), entry.digest]);
    }
  }
};

module.exports = { MAX_INLINE_BLOB, namedBlobs };
