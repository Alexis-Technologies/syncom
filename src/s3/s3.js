'use strict';

// A blobs store over S3 (@alexify/syncom/s3): `s3Blobs({ client, sdk, bucket, prefix, input, maxBytes, partSize,
// concurrency, presigner })` keeps the attachments' bytes of every database that opens through it in a bucket — give it to `blobsEngine(engine, store)`
// (@alexify/syncom/blobs). The service is asked through the application's own AWS SDK v3 client, handed in as the
// MongoDB engine is handed its driver: `client` is an `S3Client` (anything with `send(command)`), `sdk` the
// `@aws-sdk/client-s3` module, or an object with the command classes this module makes (COMMANDS). Nothing of the
// SDK is required here, and nothing of a credential, a region, an endpoint, a retry or a timeout is this module's:
// they are the client's, set where it was made. `input` is added to the command that makes an object
// (`ServerSideEncryption`, `SSEKMSKeyId`, `StorageClass`).
//
// An object is the stored bytes and nothing else: `application/octet-stream`, and never a `ContentEncoding` — a
// client that reads through `fetch` inflates what says it is deflated, and a blob's digest is of its stored bytes.
// A blob that is not there is `null` or `false`: `NoSuchKey` to a read, and to a HEAD its 404, which cannot tell an
// absent bucket from an absent key. Whatever else the service refuses is ALX_ERR_BLOB_STORE_FAILED (./failure.js).
// A whole read is bounded by MAX_STORED_BYTES, first by the length the service announces and then by the bytes
// themselves: what lies under a digest's key need not be what a database put there (ALX_ERR_BLOB_TOO_LARGE).
//
// The keyspace STREAMS (src/blobs/stream.js): a blob as large as `maxBytes` (5 GiB by default, and at most — one
// CopyObject's reach) is held whole by neither the store nor the process. A write session (./session.js) sends a
// stream as a multipart upload, `partSize` bytes a part (8 MiB by default, S3's 5 MiB at least), `concurrency` parts
// on their way at once (4); a read is ONE GetObject — ranged where a range was asked — whose body is handed on as it
// comes, the size told from the answer itself (`ContentLength`, or the total of `ContentRange`) and asked for apart
// (a HEAD) only where the answer does not say it or the range lies past the blob's end; `collect` aborts the uploads
// nobody finished and takes away what they left under `uploads/`, by the time the service says each began.
// Given a `presigner` — `getSignedUrl` of `@aws-sdk/s3-request-presigner`, the application's as the client is — the
// keyspace has `presign` (./presign.js): URLs a peer may PUT a blob to and GET one from, the bytes never passing
// through this node. Without one it has none, and nothing here signs.
// No key and no blob is checked here: the wrapper is the door of whatever store it is given (src/blobs/engine.js).
// Requires store.js, session.js, presign.js, failure.js, door.js, argument-errors.js and publication.js only.

const { keyspaceOf, uploadsOf, publishedOf, bytesOf, chunksOver, NO_CHUNKS } = require('./store.js');
const { COLLECT_AFTER, COMMIT_WITHIN, BINARY, timeOf, isNoSuchUpload, sessionOf } = require('./session.js');
const { presignOf } = require('./presign.js');
const { publicationOf } = require('./publication.js');
const { storeFailed } = require('./failure.js');
const { MAX_STORED_BYTES } = require('../blobs/door.js');
const { ArgumentError, DataError } = require('../argument-errors.js');

// The command classes of `@aws-sdk/client-s3` the store makes.
const COMMANDS = [
  'PutObjectCommand',
  'GetObjectCommand',
  'HeadObjectCommand',
  'DeleteObjectCommand',
  'DeleteObjectsCommand',
  'ListObjectsV2Command',
  'CreateMultipartUploadCommand',
  'UploadPartCommand',
  'CompleteMultipartUploadCommand',
  'AbortMultipartUploadCommand',
  'ListMultipartUploadsCommand',
  'CopyObjectCommand',
];
const SEGMENT = /^[A-Za-z0-9._-]+$/;
const MAX_PREFIX = 256;
// What S3 takes as a key, in bytes of its UTF-8 — and a key here is ASCII.
const MAX_KEY = 1024;
const DIGEST_LENGTH = 64;
const NOT_FOUND = 404;
// How many keys one DeleteObjects takes: the service's own bound.
const KEYS_A_REQUEST = 1000;
const MIB = 1024 * 1024;
// What S3 takes: every part of a multipart upload but its last is 5 MiB at least, and one CopyObject — how a stream
// whose digest was not known lands under it — copies 5 GiB at most.
const MIN_PART = 5 * MIB;
const MAX_OBJECT = 5 * 1024 * MIB;
const DEFAULT_PART = 8 * MIB;
const DEFAULT_CONCURRENCY = 4;
const MAX_CONCURRENCY = 64;
// The total of a ranged answer: `bytes 5-9/20`.
const CONTENT_RANGE = /^bytes \d+-\d+\/(\d+)$/;
// A media type an operator may name in `publicTypes`: `type/subtype`, as a header carries one.
const MEDIA_TYPE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i;

// `photos` and `photos/` are the prefix `photos/`; none is the bucket's root.
const prefixOf = (prefix) => {
  if (typeof prefix !== 'string' || prefix.length > MAX_PREFIX) {
    throw new ArgumentError(`s3Blobs(): prefix must be a text of at most ${MAX_PREFIX} characters`);
  }
  if (prefix === '') return '';
  const segments = (prefix.endsWith('/') ? prefix.slice(0, -1) : prefix).split('/');
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    if (!SEGMENT.test(segment) || segment === '.' || segment === '..') {
      throw new ArgumentError(
        `s3Blobs(): prefix is segments of letters, digits, '.', '_' and '-' — not ${JSON.stringify(prefix)}`,
      );
    }
  }
  return `${segments.join('/')}/`;
};

const isNoSuchKey = (error) => error?.name === 'NoSuchKey';
const isWithin = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
// A HEAD has no body to say why: for a key and for a bucket alike the status is all there is.
const isNotFound = (error) => error?.name === 'NotFound' || error?.$metadata?.httpStatusCode === NOT_FOUND;

const pastBound = (key, length) =>
  new DataError(`s3Blobs: the object at ${key} is past the cap of a blob (${MAX_STORED_BYTES} bytes)`, {
    code: 'ALX_ERR_BLOB_TOO_LARGE',
    details: { length, max: MAX_STORED_BYTES },
  });

// How a stream is taken, held to what S3 takes.
const checkSizes = ({ maxBytes, partSize, concurrency }) => {
  if (!isWithin(maxBytes, 1, MAX_OBJECT)) {
    throw new ArgumentError(`s3Blobs(): maxBytes must be a whole number of bytes, ${MAX_OBJECT} (5 GiB) at most`);
  }
  if (!isWithin(partSize, MIN_PART, MAX_OBJECT)) {
    throw new ArgumentError(`s3Blobs(): partSize must be a whole number of bytes, ${MIN_PART} (5 MiB) at least`);
  }
  if (!isWithin(concurrency, 1, MAX_CONCURRENCY)) {
    throw new ArgumentError(`s3Blobs(): concurrency must be a whole number from 1 to ${MAX_CONCURRENCY}`);
  }
};

// What `publicUrl` and its companions make of the store: null without it — and then none of them may be given.
const publicOf = ({ publicUrl, publicAccess = 'all', publicBucket, publicTypes = [] }, bucket) => {
  if (publicUrl === undefined) {
    if (publicBucket !== undefined || publicAccess !== 'all' || publicTypes.length !== 0) {
      throw new ArgumentError('s3Blobs(): publicAccess, publicBucket and publicTypes need publicUrl');
    }
    return null;
  }
  let base = null;
  try {
    base = new URL(publicUrl);
  } catch {
    // Told below.
  }
  const isWeb = base !== null && (base.protocol === 'https:' || base.protocol === 'http:');
  if (typeof publicUrl !== 'string' || !isWeb || base.search !== '' || base.hash !== '' || base.username !== '') {
    throw new ArgumentError("s3Blobs(): publicUrl is where the published copies are read: 'https://cdn.example.com'");
  }
  if (publicAccess !== 'all' && publicAccess !== 'marked') {
    throw new ArgumentError("s3Blobs(): publicAccess is 'all' or 'marked'");
  }
  if (publicBucket !== undefined && (typeof publicBucket !== 'string' || publicBucket.length === 0)) {
    throw new ArgumentError('s3Blobs(): publicBucket must be the name of a bucket');
  }
  if (!Array.isArray(publicTypes)) throw new ArgumentError('s3Blobs(): publicTypes is a list of media types');
  const types = new Set();
  for (let i = 0; i < publicTypes.length; i++) {
    if (typeof publicTypes[i] !== 'string' || !MEDIA_TYPE.test(publicTypes[i])) {
      throw new ArgumentError(`s3Blobs(): ${JSON.stringify(publicTypes[i])} in publicTypes is no media type`);
    }
    types.add(publicTypes[i]);
  }
  const text = base.href;
  return {
    base: text.endsWith('/') ? text.slice(0, -1) : text,
    into: publicBucket ?? bucket,
    access: publicAccess,
    types,
  };
};

// The options of the store, held to what they are; answers the prefix as the keys begin with it.
const checkOptions = ({ client, sdk, bucket, prefix, input, presigner }) => {
  if (client === null || typeof client !== 'object' || typeof client.send !== 'function') {
    throw new ArgumentError("s3Blobs(): client must be an S3Client of '@aws-sdk/client-s3' (send)");
  }
  if (presigner !== undefined && typeof presigner !== 'function') {
    throw new ArgumentError("s3Blobs(): presigner must be getSignedUrl of '@aws-sdk/s3-request-presigner'");
  }
  if (sdk === null || (typeof sdk !== 'object' && typeof sdk !== 'function')) {
    throw new ArgumentError("s3Blobs(): sdk must be the '@aws-sdk/client-s3' module, or an object of its commands");
  }
  for (let i = 0; i < COMMANDS.length; i++) {
    if (typeof sdk[COMMANDS[i]] !== 'function') {
      throw new ArgumentError(`s3Blobs(): sdk.${COMMANDS[i]} must be a command class of '@aws-sdk/client-s3'`);
    }
  }
  if (typeof bucket !== 'string' || bucket.length === 0) {
    throw new ArgumentError('s3Blobs(): bucket must be the name of a bucket');
  }
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new ArgumentError('s3Blobs(): input must be an object of fields for the command that makes an object');
  }
  return prefixOf(prefix);
};

// Every key that begins with `under`, page by page.
const keysOf = async ({ sdk, bucket, ask }, under) => {
  const keys = [];
  let token = null;
  for (;;) {
    const page = { Bucket: bucket, Prefix: under };
    if (token !== null) page.ContinuationToken = token;
    const answer = await ask('list', under, new sdk.ListObjectsV2Command(page));
    const contents = answer.Contents ?? [];
    for (let i = 0; i < contents.length; i++) {
      const key = contents[i].Key;
      if (typeof key === 'string' && key.startsWith(under)) keys.push(key);
    }
    if (answer.IsTruncated !== true) return keys;
    const next = answer.NextContinuationToken;
    // More to come and nowhere to go on from, or the place this page came from: never asked for ever.
    if (typeof next !== 'string' || next.length === 0 || next === token) {
      throw storeFailed('list', under, null, 'response');
    }
    token = next;
  }
};

// Every multipart upload in flight whose key begins with `under`, page by page: `{ Key, UploadId, Initiated }`.
const uploadsOver = async ({ sdk, bucket, ask }, under) => {
  const found = [];
  let marker = null;
  for (;;) {
    const page = { Bucket: bucket, Prefix: under };
    if (marker !== null) {
      page.KeyMarker = marker.key;
      page.UploadIdMarker = marker.id;
    }
    const answer = await ask('list', under, new sdk.ListMultipartUploadsCommand(page));
    const uploads = answer.Uploads ?? [];
    for (let i = 0; i < uploads.length; i++) {
      const { Key, UploadId } = uploads[i];
      if (typeof Key === 'string' && Key.startsWith(under) && typeof UploadId === 'string') found.push(uploads[i]);
    }
    if (answer.IsTruncated !== true) return found;
    const next = { key: answer.NextKeyMarker, id: answer.NextUploadIdMarker };
    // More to come and nowhere to go on from, or the place this page came from: never asked for ever.
    const isStuck = next.key === marker?.key && next.id === marker?.id;
    if (typeof next.key !== 'string' || next.key.length === 0 || isStuck) {
      throw storeFailed('list', under, null, 'response');
    }
    marker = next;
  }
};

// The objects of `keys` removed, as many a request as the service takes (DeleteObjects: a thousand). One request a
// key was a thousand round trips for a thousand blobs — a sweep of 500 took 3 s at 5 ms a request, and 11 s at 20.
// The request may go and a key of it not: the service's word for the first that did not is the failure of the whole.
const removedKeys = async ({ sdk, bucket, ask }, keys, under) => {
  for (let from = 0; from < keys.length; from += KEYS_A_REQUEST) {
    const objects = [];
    for (let i = from; i < keys.length && i < from + KEYS_A_REQUEST; i++) objects.push({ Key: keys[i] });
    const batch = { Bucket: bucket, Delete: { Objects: objects, Quiet: true } };
    const answer = await ask('remove', under, new sdk.DeleteObjectsCommand(batch));
    const refused = answer?.Errors;
    if (!Array.isArray(refused) || refused.length === 0) continue;
    const key = typeof refused[0].Key === 'string' ? refused[0].Key : under;
    throw storeFailed('remove', key, null, typeof refused[0].Code === 'string' ? refused[0].Code : 'unknown');
  }
};

// Every object whose key begins with `under` removed.
const removedUnder = async (asked, under) => removedKeys(asked, await keysOf(asked, under), under);

// Everything whose key begins with `under` gone: the uploads still on their way aborted, the objects removed.
const emptied = async (asked, under) => {
  const { sdk, bucket, ask } = asked;
  const flying = await uploadsOver(asked, under);
  for (let i = 0; i < flying.length; i++) {
    const { Key, UploadId } = flying[i];
    await ask('abort', Key, new sdk.AbortMultipartUploadCommand({ Bucket: bucket, Key, UploadId }), isNoSuchUpload);
  }
  await removedUnder(asked, under);
};

// The size of the object at `key` by a HEAD, or null where there is none.
const sizeAt = async ({ sdk, bucket, ask }, key) => {
  const answer = await ask('size', key, new sdk.HeadObjectCommand({ Bucket: bucket, Key: key }), isNotFound);
  if (answer === null) return null;
  if (!Number.isSafeInteger(answer.ContentLength)) throw storeFailed('size', key, null, 'response');
  return answer.ContentLength;
};

// A read of nothing — an empty range, or one past the blob's end — with the size asked for apart.
const nothingOf = async (asked, key) => {
  const size = await sizeAt(asked, key);
  return size === null ? null : { size, chunks: NO_CHUNKS };
};

// One GetObject as a stream read: `{ size, chunks }`, the size the whole blob's whatever the range, or null where
// there is no blob. The range is a slice's, as the door checked it.
const readAt = async (asked, key, range) => {
  const { sdk, bucket, ask } = asked;
  const start = range?.start ?? 0;
  const end = range?.end;
  if (end !== undefined && end <= start) return nothingOf(asked, key);
  const isRanged = start > 0 || end !== undefined;
  const wanted = { Bucket: bucket, Key: key };
  if (isRanged) wanted.Range = `bytes=${start}-${end === undefined ? '' : end - 1}`;
  let answer = null;
  try {
    answer = await ask('read', key, new sdk.GetObjectCommand(wanted), isNoSuchKey);
  } catch (error) {
    // A range that begins at the blob's end or past it — any range of a blob of no bytes — is no failure.
    if (error.reason !== 'InvalidRange') throw error;
    return nothingOf(asked, key);
  }
  if (answer === null) return null;
  const chunks = chunksOver(answer.Body, (error) => storeFailed('read', key, error));
  const total = isRanged ? Number(CONTENT_RANGE.exec(answer.ContentRange ?? '')?.[1]) : answer.ContentLength;
  if (Number.isSafeInteger(total)) return { size: total, chunks };
  // The answer does not say how large the blob is (a header a browser was not shown): asked for apart — and the
  // body believed to be the range only where its own length is the range's.
  try {
    const size = await sizeAt(asked, key);
    const length = Math.min(end ?? size, size) - start;
    if (size === null || (isRanged && answer.ContentLength !== length)) {
      throw storeFailed('read', key, null, 'response');
    }
    return { size, chunks };
  } catch (error) {
    await chunks[Symbol.asyncIterator]().return();
    throw error;
  }
};

// The whole members: a blob in one request, within the cap of a whole blob.
const wholeUnder = (under, asked) => {
  const { sdk, bucket, input, ask } = asked;
  return {
    async get(digest) {
      const key = under + digest;
      const answer = await ask('get', key, new sdk.GetObjectCommand({ Bucket: bucket, Key: key }), isNoSuchKey);
      if (answer === null) return null;
      const announced = Number.isInteger(answer.ContentLength) ? answer.ContentLength : null;
      if (announced !== null && announced > MAX_STORED_BYTES) throw pastBound(key, announced);
      let bytes = null;
      try {
        bytes = await bytesOf(answer.Body, MAX_STORED_BYTES);
      } catch (error) {
        // The answer began and its body did not arrive whole.
        throw storeFailed('get', key, error);
      }
      if (bytes === null) throw pastBound(key, announced);
      return bytes;
    },
    async has(digest) {
      const key = under + digest;
      return (await ask('has', key, new sdk.HeadObjectCommand({ Bucket: bucket, Key: key }), isNotFound)) !== null;
    },
    list: () => namesUnder(asked, under),
    async put(digest, bytes) {
      const key = under + digest;
      // The store's own fields last: an `input` names neither the bucket, the key, the body nor the type.
      const object = { ...input, Bucket: bucket, Key: key, Body: bytes, ContentLength: bytes.length };
      object.ContentType = BINARY;
      await ask('put', key, new sdk.PutObjectCommand(object));
    },
    async remove(digest) {
      const key = under + digest;
      await ask('remove', key, new sdk.DeleteObjectCommand({ Bucket: bucket, Key: key }));
    },
    // The blobs ALONE (../blobs/store.js): a sweep, which calls this, takes the published copies back itself.
    async removeMany(digests) {
      const keys = [];
      for (let i = 0; i < digests.length; i++) keys.push(under + digests[i]);
      await removedKeys(asked, keys, under);
    },
  };
};

// The names under a prefix, the prefix taken off.
const namesUnder = async (asked, under) => {
  const keys = await keysOf(asked, under);
  const names = [];
  for (let i = 0; i < keys.length; i++) names.push(keys[i].slice(under.length));
  return names;
};

// The blobs of one database: the keyspace over the keys that begin with `under`, the streams on their way under
// `uploads`.
const blobsUnder = (under, uploads, copies, asked) => {
  const { sdk, bucket, ask, maxBytes } = asked;
  const whole = wholeUnder(under, asked);
  let publication = null;
  if (asked.open !== null) {
    const list = (into, prefix) => namesUnder({ ...asked, bucket: into }, prefix);
    publication = publicationOf({ sdk, bucket, ask, list }, under, copies, asked.open);
    // A blob that goes takes its copy with it: nobody reads by a public URL what its database removed.
    const { remove } = whole;
    whole.remove = async (digest) => {
      await publication.unpublishAll(digest);
      await remove(digest);
    };
  }
  // What a check found under a digest (./presign.js), forgotten with the blob.
  const checked = new Map();
  if (asked.presigner !== undefined) {
    const { remove, removeMany } = whole;
    whole.remove = async (digest) => {
      checked.delete(digest);
      await remove(digest);
    };
    whole.removeMany = async (digests) => {
      for (let i = 0; i < digests.length; i++) checked.delete(digests[i]);
      await removeMany(digests);
    };
  }
  return {
    ...(asked.presigner === undefined ? null : { presign: presignOf(asked, under, checked) }),
    ...(publication === null ? null : { publication }),
    maxBytes,
    size: (digest) => sizeAt(asked, under + digest),
    read: (digest, range) => readAt(asked, under + digest, range),
    write: async (options) => sessionOf(asked, under, uploads, options),
    async collect({ olderThan = COLLECT_AFTER } = {}) {
      if (typeof olderThan !== 'number' || !(olderThan >= 0)) {
        throw new ArgumentError('blobs.collect(): olderThan is milliseconds, 0 or more');
      }
      // Never under the time a session may still commit in: its upload would go from under its commit.
      const before = Date.now() - Math.max(olderThan, COMMIT_WITHIN);
      let taken = 0;
      // The uploads nobody finished: of a digest's own key, and of a stream whose digest was not known.
      const flying = (await uploadsOver(asked, under)).concat(await uploadsOver(asked, uploads));
      for (let i = 0; i < flying.length; i++) {
        const { Key, UploadId, Initiated } = flying[i];
        // An upload whose beginning the service does not tell has no age to be judged by: left where it is.
        if (!(new Date(Initiated).getTime() < before)) continue;
        const gone = new sdk.AbortMultipartUploadCommand({ Bucket: bucket, Key, UploadId });
        if ((await ask('abort', Key, gone, isNoSuchUpload)) !== null) taken++;
      }
      // What a session completed under `uploads/` and did not carry to its blob's key, or did not take away after.
      const left = await keysOf(asked, uploads);
      for (let i = 0; i < left.length; i++) {
        if (!(timeOf(left[i].slice(uploads.length)) < before)) continue;
        await ask('remove', left[i], new sdk.DeleteObjectCommand({ Bucket: bucket, Key: left[i] }));
        taken++;
      }
      return taken;
    },
    ...whole,
  };
};

/** A blobs store over a bucket, asked through an AWS SDK v3 client the application made. */
const s3Blobs = (options = {}) => {
  const { client, sdk, bucket, prefix = '', input = {}, presigner } = options;
  const { maxBytes = MAX_OBJECT, partSize = DEFAULT_PART, concurrency = DEFAULT_CONCURRENCY } = options;
  const root = checkOptions({ client, sdk, bucket, prefix, input, presigner });
  checkSizes({ maxBytes, partSize, concurrency });
  const opened = publicOf(options, bucket);

  // One command sent. What `isAbsent` tells is no failure: the thing asked for is not there, and null says so.
  const ask = async (operation, key, command, isAbsent = null) => {
    try {
      return await client.send(command);
    } catch (error) {
      if (isAbsent !== null && isAbsent(error)) return null;
      throw storeFailed(operation, key, error);
    }
  };

  // The keys of a database: its path as a segment (./store.js), checked to fit with a digest behind it. A session's
  // id under `uploads/` is shorter than a digest.
  const keyspace = (path, label) => {
    if (typeof path !== 'string' || path.length === 0) {
      throw new ArgumentError(`s3Blobs: ${label} takes the path of a database`);
    }
    const under = keyspaceOf(root, path);
    if (under.length + DIGEST_LENGTH > MAX_KEY) {
      throw new ArgumentError(`s3Blobs: the path ${JSON.stringify(path)} makes a key past ${MAX_KEY} bytes`);
    }
    return under;
  };

  const asked = { sdk, client, bucket, input, ask, maxBytes, partSize, concurrency, presigner, open: opened };
  // No round trip: a database is opened to be probed, copied and dropped too.
  const open = async (path) =>
    blobsUnder(keyspace(path, 'open()'), uploadsOf(root, path), publishedOf(root, path), asked);

  // Everything of the path: every object under its keyspace, a database's blob or not, what its streams left under
  // `uploads/`, and every upload still on its way to either — the path is gone.
  const remove = async (path) => {
    await emptied(asked, keyspace(path, 'remove()'));
    await emptied(asked, uploadsOf(root, path));
    // The published copies too, wherever they lie: a database that is gone is read by no URL.
    if (opened !== null) await removedUnder({ ...asked, bucket: opened.into }, publishedOf(root, path));
  };

  return Object.freeze({ name: 's3', open, remove });
};

module.exports = { s3Blobs };
