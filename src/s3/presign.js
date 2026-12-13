'use strict';

// The `presign` member of the S3 blobs keyspace (./s3.js): URLs a peer may PUT a blob to and GET one from without
// the bytes passing through this node, signed by the APPLICATION's presigner — `getSignedUrl` of
// `@aws-sdk/s3-request-presigner`, handed in as `presigner` beside the client: nothing here signs, and a keyspace of
// a store made without one has no `presign` at all.
//
//   put(digest, { length, expiresIn })   → `{ url, method: 'PUT', headers }`: one PutObject of exactly `length` bytes
//     that hash to `digest`. The URL is signed with the body's length and its SHA-256 as HEADERS — the presigner is
//     told to leave the checksum out of the query (`unhoistableHeaders`), where the service takes it for a note and
//     accepts any body (probed against a real S3 API, 2026-12-12): held in a header, another body is `BadDigest`
//     and another length or checksum no signature. The TYPE is signed too (`signableHeaders`): unsigned, the
//     uploader says its own, and the blob's object — an octet-stream by this store's word — is `text/html` for
//     whoever is handed a URL to it. A URL that came back signed without any of the three is refused here — an
//     older presigner, one that ignores `signableHeaders`, one that is no presigner — and never handed out. `headers` is what the uploader must send
//     as it was signed: the type, the checksum, and whatever of the store's `input` the service takes as a header
//     alone (server-side encryption), read off the command as the client's own serializer wrote it.
//   get(digest, { expiresIn, type, encoding, disposition }) → `{ url }`: one GetObject, the response's type, encoding
//     and disposition said by the URL where they are given (an object is an octet-stream of its own).
//   check(digest, { fresh }?)   → `{ size, sha256 }` or null: what lies under the digest, by a HEAD that asks for
//     the checksum — `sha256` hex where the service kept one of the whole object (a PUT through `put` has one),
//     null where it did not (a multipart upload has another kind). What it FOUND is remembered for CHECKED_FOR and
//     answered without a HEAD meanwhile — a link asked for cost one each, a hundred links a hundred HEADs, where a
//     published copy was remembered — and forgotten with the blob (the keyspace's `remove`, `removeMany`). Nothing
//     is remembered of a blob that is not there. `fresh: true` asks the service whatever is remembered: a peer's
//     word that its bytes went to a URL is held to what lies there NOW. A blob another process removed is taken to
//     be there until the time is up: a link to it is then a 404 of the bucket's own.
//
// `expiresIn` is seconds, 1 to 604 800 (a week: what a signature of version 4 may last); the caller says it.
// Requires session.js, failure.js only.

const { BINARY } = require('./session.js');
const { storeFailed } = require('./failure.js');

const CHECKSUM = 'x-amz-checksum-sha256';
const LENGTH = 'content-length';
const TYPE = 'content-type';
// A SHA-256 as base64: 43 characters and a pad.
const SHA256_BASE64 = /^[A-Za-z0-9+/]{43}=$/;
const HEX = 16;
// How long what a check found is taken to be there, and how many digests are remembered so.
const CHECKED_FOR = 5 * 60 * 1000;
const MAX_CHECKED = 10_000;

const base64Of = (hex) => {
  let text = '';
  for (let i = 0; i < hex.length; i += 2) text += String.fromCharCode(Number.parseInt(hex.slice(i, i + 2), HEX));
  return btoa(text);
};

const hexOf = (base64) => {
  const text = atob(base64);
  let hex = '';
  for (let i = 0; i < text.length; i++) hex += text.charCodeAt(i).toString(HEX).padStart(2, '0');
  return hex;
};

const isNotFound = (error) => error?.name === 'NotFound' || error?.$metadata?.httpStatusCode === 404;

/**
 * The `presign` of the keyspace whose keys begin with `under`. `checked` is the keyspace's: a digest → what a check
 * found under it and until when that is taken to stand — the keyspace forgets a blob it removes.
 */
const presignOf = ({ sdk, client, bucket, input, ask, presigner }, under, checked) => {
  const signed = async (key, command, options) => {
    let url = null;
    try {
      url = await presigner(client, command, options);
    } catch (error) {
      throw storeFailed('presign', key, error);
    }
    // What is no URL is no answer.
    if (typeof url !== 'string') throw storeFailed('presign', key, null, 'response');
    return url;
  };
  return {
    async put(digest, { length, expiresIn }) {
      const key = under + digest;
      const sum = base64Of(digest);
      const object = { ...input, Bucket: bucket, Key: key, ContentLength: length, ContentType: BINARY };
      object.ChecksumSHA256 = sum;
      const command = new sdk.PutObjectCommand(object);
      // The headers as the client's serializer writes them: what `input` adds is known to it alone.
      let written = {};
      command.middlewareStack?.add?.(
        (next) => async (args) => {
          written = args.request?.headers ?? written;
          return next(args);
        },
        { step: 'build', name: 'syncomSignedHeaders', priority: 'low' },
      );
      const options = { expiresIn, unhoistableHeaders: new Set([CHECKSUM]), signableHeaders: new Set([TYPE]) };
      const url = await signed(key, command, options);
      const names = new Set((new URL(url).searchParams.get('X-Amz-SignedHeaders') ?? '').split(';'));
      // Signed without the length or the checksum, the URL takes any body; without the type, any type: no URL to
      // hand out.
      if (!names.has(LENGTH) || !names.has(CHECKSUM) || !names.has(TYPE)) {
        throw storeFailed('presign', key, null, 'response');
      }
      const headers = { [TYPE]: BINARY, [CHECKSUM]: sum };
      for (const name of names) {
        if (name === 'host' || name === LENGTH || Object.hasOwn(headers, name)) continue;
        // A header it was signed with that nobody can tell the uploader: the upload could not be made.
        if (typeof written[name] !== 'string') throw storeFailed('presign', key, null, 'response');
        headers[name] = written[name];
      }
      return { url, method: 'PUT', headers };
    },
    async get(digest, { expiresIn, type, encoding, disposition } = {}) {
      const key = under + digest;
      const wanted = { Bucket: bucket, Key: key };
      if (type !== undefined) wanted.ResponseContentType = type;
      if (encoding !== undefined) wanted.ResponseContentEncoding = encoding;
      if (disposition !== undefined) wanted.ResponseContentDisposition = disposition;
      return { url: await signed(key, new sdk.GetObjectCommand(wanted), { expiresIn }) };
    },
    async check(digest, { fresh = false } = {}) {
      const known = checked.get(digest);
      if (!fresh && known !== undefined && known.until > Date.now()) return { ...known.found };
      checked.delete(digest);
      const key = under + digest;
      const head = new sdk.HeadObjectCommand({ Bucket: bucket, Key: key, ChecksumMode: 'ENABLED' });
      const answer = await ask('check', key, head, isNotFound);
      if (answer === null) return null;
      if (!Number.isSafeInteger(answer.ContentLength)) throw storeFailed('check', key, null, 'response');
      const sum = answer.ChecksumSHA256;
      const isWhole = typeof sum === 'string' && SHA256_BASE64.test(sum) && answer.ChecksumType !== 'COMPOSITE';
      const found = { size: answer.ContentLength, sha256: isWhole ? hexOf(sum) : null };
      if (checked.size >= MAX_CHECKED) checked.clear();
      checked.set(digest, { until: Date.now() + CHECKED_FOR, found });
      return { ...found };
    },
  };
};

module.exports = { CHECKED_FOR, MAX_CHECKED, presignOf };
