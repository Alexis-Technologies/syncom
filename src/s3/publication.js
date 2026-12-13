'use strict';

// The published copies of a keyspace (`s3Blobs({ publicUrl })`): a blob a reader fetches with no signature, as a
// COPY of its own — `<prefix>public/<pathKey>/<digest>` for bytes to download that say nothing else,
// `<prefix>public/<pathKey>/<digest>.<variant>` for a copy that says a type or an encoding (the variant: what the
// door made of the register's words, src/blobs/response.js — a copy says what it says for a year of immutable
// cache, so two registers that name the same bytes as two types read two copies) — in the store's bucket or in
// `publicBucket`, so that what an operator makes public is that prefix alone, and turning the option on opens no
// blob a database already keeps.
// The blob's own object stays what it is (an octet-stream, private); the copy says what a browser needs — one
// CopyObject with `MetadataDirective: 'REPLACE'`, without which a copy keeps its source's metadata (probed against a
// real S3 API, 2026-12-12): the type, the encoding of a compressed attachment, and a year of immutable cache, a
// digest naming its bytes for good.
//
// What a browser may SHOW under the application's own URL is decided at the door (`responseOf`, the rule a signed
// link follows: a raster image, sound, video), which hands this store the words already made — `{ type, encoding?,
// disposition?, variant }` — and the store only WIDENS them: a type the operator named (`publicTypes`) is shown
// though the door said download. Anything else that is a download is published as bytes, whatever its type.
//
//   access                    'all' | 'marked': which attachments are public where no rule says (`publicAccess`)
//   url(digest, variant)      the copy's URL: `publicUrl`, a slash, the copy's key — no request, and no word on
//                             whether the copy is there
//   publish(digest, said)     the copy made, or made again; null where the store holds no such blob
//   unpublish(digest, variant)  the copy removed
//   published(digest, variant)  whether the copy is there — remembered for PUBLISHED_FOR once it was seen or made
//   list()                    the copies there are: `{ digest, variant }`
//   unpublishAll(digest)      every copy of the blob removed (the store's own: a blob that goes takes them all)
//
// No requires.

const BINARY = 'application/octet-stream';
const CACHED = 'public, max-age=31536000, immutable';
// How long a copy seen or made is taken to be there, and how many of them are remembered: a `url()` a page asks a
// hundred times is not a hundred requests, and a copy another process took away is found gone within minutes.
const PUBLISHED_FOR = 5 * 60 * 1000;
const MAX_REMEMBERED = 10_000;

const isNoSuchKey = (error) => error?.name === 'NoSuchKey';

const DIGEST_LENGTH = 64;
// A copy's name under its keyspace: the digest, and its variant after a dot where it has one.
const nameOf = (digest, variant) => (variant === '' ? digest : `${digest}.${variant}`);
// A name as the copy it names: what stands before the first dot and what stands after it. What is no copy's name
// (a bucket's prefix may hold anything) is told apart at the door.
const copyOf = (name) =>
  name.length === DIGEST_LENGTH
    ? { digest: name, variant: '' }
    : { digest: name.slice(0, DIGEST_LENGTH), variant: name.slice(DIGEST_LENGTH + 1) };

/** The publication of the keyspace `under`, its copies under `copies` in `into` (a bucket). */
const publicationOf = ({ sdk, bucket, ask, list }, under, copies, { base, into, access, types }) => {
  // A copy's name → the time until which it is taken to be there.
  const seen = new Map();
  const remember = (name) => {
    if (seen.size >= MAX_REMEMBERED) seen.clear();
    seen.set(name, Date.now() + PUBLISHED_FOR);
  };
  const removed = async (name) => {
    seen.delete(name);
    const key = copies + name;
    await ask('unpublish', key, new sdk.DeleteObjectCommand({ Bucket: into, Key: key }));
  };
  return Object.freeze({
    access,
    url: (digest, variant = '') => `${base}/${copies}${nameOf(digest, variant)}`,
    async publish(digest, { type = BINARY, encoding, disposition, variant = '' }) {
      const name = nameOf(digest, variant);
      const key = copies + name;
      // The door's words, widened by the operator's: a type named in `publicTypes` is shown. A download is bytes.
      const isShown = disposition === undefined || types.has(type);
      const copy = { Bucket: into, Key: key, CopySource: `${bucket}/${under}${digest}`, MetadataDirective: 'REPLACE' };
      copy.ContentType = isShown ? type : BINARY;
      copy.CacheControl = CACHED;
      if (!isShown) copy.ContentDisposition = disposition;
      if (encoding !== undefined) copy.ContentEncoding = encoding;
      if ((await ask('publish', key, new sdk.CopyObjectCommand(copy), isNoSuchKey)) === null) return null;
      remember(name);
      return { url: `${base}/${key}` };
    },
    unpublish: (digest, variant = '') => removed(nameOf(digest, variant)),
    async published(digest, variant = '') {
      const name = nameOf(digest, variant);
      if (seen.get(name) > Date.now()) return true;
      const key = copies + name;
      const head = await ask('published', key, new sdk.HeadObjectCommand({ Bucket: into, Key: key }), (error) => {
        return error?.name === 'NotFound' || error?.$metadata?.httpStatusCode === 404;
      });
      if (head === null) return false;
      remember(name);
      return true;
    },
    async list() {
      const names = await list(into, copies);
      const found = [];
      for (let i = 0; i < names.length; i++) found.push(copyOf(names[i]));
      return found;
    },
    // Every copy of the blob, whatever each says: the names that begin with its digest.
    async unpublishAll(digest) {
      const names = await list(into, copies + digest);
      for (let i = 0; i < names.length; i++) await removed(digest + names[i]);
    },
  });
};

module.exports = { PUBLISHED_FOR, MAX_REMEMBERED, publicationOf };
