'use strict';

// The body of a direct upload (./direct.js) in a browser: a Blob of the blob's chunks. A browser's fetch sends no
// stream with a length it was told — `content-length` is not a script's to set, and a stream goes without one, which
// a URL signed for an exact length refuses — so the bytes are laid together first, and a blob past what a page
// should hold at once has NO direct body: null, and the caller sends it as a stream of the link's instead. A Blob
// goes with no word to the page of how far it is — no pull, no progress — so nothing can say that bytes move: the
// body answers a `span`, how many `timeout`s the whole request may take (one a mebibyte), where a stream is given
// up by how long no byte moved. (It had the one `timeout` for all of it: 30 s for 64 MiB, then given up as stalled
// on any link slower than 17 Mbit/s.)
// `isPublicHost` is every host here: where a page's fetch may go is the browser's to rule (mixed content, private
// network access), and a page stands in no network of a server's. No requires.

// What a whole blob may be (src/blobs/door.js MAX_BLOB_BYTES): what a page holds of one at once.
const MAX_BODY = 64 * 1024 * 1024;
const MIB = 1024 * 1024;

/**
 * `{ body, headers, span }` for a PUT of `reading` (`{ size, chunks }`), or null past MAX_BODY; `moved()` at every
 * chunk the store gave. Nothing is `sent` until the request is answered: a page is told nothing of a Blob on its way.
 */
const bodyOf = async ({ size, chunks }, moved) => {
  if (size > MAX_BODY) return null;
  const parts = [];
  for await (const chunk of chunks) {
    moved();
    parts.push(chunk);
  }
  return { body: new Blob(parts), headers: {}, span: Math.max(1, Math.ceil(size / MIB)) };
};

/** Whether a page's fetch may be sent to `hostname` on a peer's word: the browser's own rules decide. */
const isPublicHost = () => true;

module.exports = { MAX_BODY, bodyOf, isPublicHost };
