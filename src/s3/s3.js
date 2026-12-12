'use strict';

// A blobs store over S3 (@alexify/syncom/s3): `s3Blobs({ client, sdk, bucket, prefix, input })` keeps the
// attachments' bytes of every database that opens through it in a bucket — give it to `blobsEngine(engine, store)`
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
// No key and no blob is checked here: the wrapper is the door of whatever store it is given (src/blobs/engine.js).
// Requires store.js, failure.js, door.js and argument-errors.js only.

const { keyspaceOf, bytesOf } = require('./store.js');
const { storeFailed } = require('./failure.js');
const { MAX_STORED_BYTES } = require('../blobs/door.js');
const { ArgumentError, DataError } = require('../argument-errors.js');

// The command classes of `@aws-sdk/client-s3` the store makes.
const COMMANDS = [
  'PutObjectCommand',
  'GetObjectCommand',
  'HeadObjectCommand',
  'DeleteObjectCommand',
  'ListObjectsV2Command',
];
const SEGMENT = /^[A-Za-z0-9._-]+$/;
const MAX_PREFIX = 256;
// What S3 takes as a key, in bytes of its UTF-8 — and a key here is ASCII.
const MAX_KEY = 1024;
const DIGEST_LENGTH = 64;
const NOT_FOUND = 404;
// How many objects of a path are removed at a time.
const REMOVALS_AT_ONCE = 8;
const BINARY = 'application/octet-stream';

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
// A HEAD has no body to say why: for a key and for a bucket alike the status is all there is.
const isNotFound = (error) => error?.name === 'NotFound' || error?.$metadata?.httpStatusCode === NOT_FOUND;

const pastBound = (key, length) =>
  new DataError(`s3Blobs: the object at ${key} is past the cap of a blob (${MAX_STORED_BYTES} bytes)`, {
    code: 'ALX_ERR_BLOB_TOO_LARGE',
    details: { length, max: MAX_STORED_BYTES },
  });

// The options of the store, held to what they are; answers the prefix as the keys begin with it.
const checkOptions = ({ client, sdk, bucket, prefix, input }) => {
  if (client === null || typeof client !== 'object' || typeof client.send !== 'function') {
    throw new ArgumentError("s3Blobs(): client must be an S3Client of '@aws-sdk/client-s3' (send)");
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

// The blobs of one database: the five functions over the keys that begin with `under`.
const blobsUnder = (under, { sdk, bucket, input, ask, keysUnder }) => ({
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
  async list() {
    const keys = await keysUnder(under);
    const names = [];
    for (let i = 0; i < keys.length; i++) names.push(keys[i].slice(under.length));
    return names;
  },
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
});

/** A blobs store over a bucket, asked through an AWS SDK v3 client the application made. */
const s3Blobs = ({ client, sdk, bucket, prefix = '', input = {} } = {}) => {
  const root = checkOptions({ client, sdk, bucket, prefix, input });

  // One command sent. What `isAbsent` tells is no failure: the thing asked for is not there, and null says so.
  const ask = async (operation, key, command, isAbsent = null) => {
    try {
      return await client.send(command);
    } catch (error) {
      if (isAbsent !== null && isAbsent(error)) return null;
      throw storeFailed(operation, key, error);
    }
  };

  // Every key under `under`, page by page.
  const keysUnder = async (under) => {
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

  // The keys of a database: its path as a segment (./store.js), checked to fit with a digest behind it.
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

  const asked = { sdk, bucket, input, ask, keysUnder };
  // No round trip: a database is opened to be probed, copied and dropped too.
  const open = async (path) => blobsUnder(keyspace(path, 'open()'), asked);

  // Everything under the path's keyspace, a database's blob or not: the path is gone.
  const remove = async (path) => {
    const keys = await keysUnder(keyspace(path, 'remove()'));
    for (let from = 0; from < keys.length; from += REMOVALS_AT_ONCE) {
      const removals = [];
      for (let i = from; i < keys.length && i < from + REMOVALS_AT_ONCE; i++) {
        const key = keys[i];
        removals.push(ask('remove', key, new sdk.DeleteObjectCommand({ Bucket: bucket, Key: key })));
      }
      await Promise.all(removals);
    }
  };

  return Object.freeze({ name: 's3', open, remove });
};

module.exports = { s3Blobs };
