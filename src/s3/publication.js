'use strict';

// The published copies of a keyspace (`s3Blobs({ publicUrl })`): a blob a reader fetches with no signature, as a
// COPY of its own — `<prefix>public/<pathKey>/<digest>`, in the store's bucket or in `publicBucket` — so that what
// an operator makes public is that prefix alone, and turning the option on opens no blob a database already keeps.
// The blob's own object stays what it is (an octet-stream, private); the copy says what a browser needs — one
// CopyObject with `MetadataDirective: 'REPLACE'`, without which a copy keeps its source's metadata (probed against a
// real S3 API, 2026-12-12): the type, the encoding of a compressed attachment, and a year of immutable cache, a
// digest naming its bytes for good.
//
// What a browser may SHOW under the application's own URL is the same rule a signed link follows
// (src/blobs/response.js) — a raster image, sound, video — and whatever the operator adds (`publicTypes`); anything
// else is published as bytes to download, whatever its register says it is.
//
//   access              'all' | 'marked': which attachments are public where no rule of the host says (`publicAccess`)
//   url(digest)         the copy's URL: `publicUrl`, a slash, the copy's key — no request, and no word on whether
//                       the copy is there
//   publish(digest, { type, encoding }?)  the copy made, or made again; null where the store holds no such blob
//   unpublish(digest)   the copy removed
//   published(digest)   whether the copy is there — remembered for PUBLISHED_FOR once it was seen or made
//   list()              the digests that have a copy
//
// Requires ../blobs/response.js only.

const { responseOf } = require('../blobs/response.js');

const BINARY = 'application/octet-stream';
const CACHED = 'public, max-age=31536000, immutable';
// How long a copy seen or made is taken to be there, and how many of them are remembered: a `url()` a page asks a
// hundred times is not a hundred requests, and a copy another process took away is found gone within minutes.
const PUBLISHED_FOR = 5 * 60 * 1000;
const MAX_REMEMBERED = 10_000;

const isNoSuchKey = (error) => error?.name === 'NoSuchKey';

/** The publication of the keyspace `under`, its copies under `copies` in `into` (a bucket). */
const publicationOf = ({ sdk, bucket, ask, list }, under, copies, { base, into, access, types }) => {
  // digest → the time until which its copy is taken to be there.
  const seen = new Map();
  const remember = (digest) => {
    if (seen.size >= MAX_REMEMBERED) seen.clear();
    seen.set(digest, Date.now() + PUBLISHED_FOR);
  };
  return Object.freeze({
    access,
    url: (digest) => `${base}/${copies}${digest}`,
    async publish(digest, { type = BINARY, encoding } = {}) {
      const key = copies + digest;
      // What a signed link would say of it, unless the operator named the type: a download is published as bytes.
      const said = types.has(type) ? { type } : responseOf({ type: typeof type === 'string' ? type : BINARY });
      const copy = { Bucket: into, Key: key, CopySource: `${bucket}/${under}${digest}`, MetadataDirective: 'REPLACE' };
      copy.ContentType = said.disposition === undefined ? said.type : BINARY;
      copy.CacheControl = CACHED;
      if (said.disposition !== undefined) copy.ContentDisposition = said.disposition;
      if (encoding !== undefined) copy.ContentEncoding = encoding;
      if ((await ask('publish', key, new sdk.CopyObjectCommand(copy), isNoSuchKey)) === null) return null;
      remember(digest);
      return { url: `${base}/${key}` };
    },
    async unpublish(digest) {
      seen.delete(digest);
      const key = copies + digest;
      await ask('unpublish', key, new sdk.DeleteObjectCommand({ Bucket: into, Key: key }));
    },
    async published(digest) {
      if (seen.get(digest) > Date.now()) return true;
      const key = copies + digest;
      const head = await ask('published', key, new sdk.HeadObjectCommand({ Bucket: into, Key: key }), (error) => {
        return error?.name === 'NotFound' || error?.$metadata?.httpStatusCode === 404;
      });
      if (head === null) return false;
      remember(digest);
      return true;
    },
    list: () => list(into, copies),
  });
};

module.exports = { PUBLISHED_FOR, MAX_REMEMBERED, publicationOf };
