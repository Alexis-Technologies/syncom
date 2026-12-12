'use strict';

// A write session of the blobs store over S3 (./s3.js): a stream into a bucket, held a part at a time.
//
// The bytes are copied into a buffer as they come — a chunk is the writer's own again once `write` resolved. A stream
// that never fills a part is ONE PutObject at the commit, under its digest. One that does is a multipart upload: a
// part is sent the moment it is full, `concurrency` of them on their way at most — `write` resolves at once while a
// slot is free and waits only when all are taken, so a reader that feeds the session is not kept waiting for the
// bucket a part at a time (a transport gives up on a reader that stands still) — and the commit sends what is left
// and completes the upload. What a session holds in memory is the part being filled and the parts on their way:
// `(concurrency + 1) * partSize` bytes at most.
//
// A stream whose digest was said at the start goes to the blob's own key: a multipart upload shows nothing — to a
// read, a HEAD or a list — until it is completed. One whose digest is known only at the commit goes to a key of its
// own under `uploads/` (./store.js) and is copied under its digest once completed, the upload's object taken away
// after: one CopyObject, which is why a blob through this store is 5 GiB at most. The store hashes nothing: under
// the at-rest wrapper it is handed ciphertext, and a digest names the plain bytes.
//
// Nothing of a session that did not commit is left: an abort — and a commit that fails — waits for the parts on
// their way and aborts the upload; one the service no longer knows (completed, aborted, collected) is as gone as
// asked. What a process that died left is `collect`'s (./s3.js), by the time the service says the upload began.
// A session commits within COMMIT_WITHIN of its start, as every keyspace's does (src/blobs/chunked.js — the same 12
// hours and the same id, `<its time, base 36>-<random>`, kept here so a store carries no engine's keyspace along;
// tests/s3.test.js holds the two equal): `collect` never takes what may still commit.
//
// A session is asked as the wrapper's door asks it (src/blobs/engine.js `sessionDoor`), which spares a store these
// checks: a chunk is a Uint8Array, the bytes are within the keyspace's `maxBytes`, nothing is written after the
// commit or the abort, and an abort comes once and never after a commit — so a commit that fails cleans up itself.
// Requires random.js, errors.js only.

const { randomText } = require('../random.js');
const { SyncomError, ArgumentError } = require('../errors.js');

const HOUR = 3600 * 1000;
// How long a session may commit, and how old what nobody finished is before `collect` takes it, by default.
const COMMIT_WITHIN = 12 * HOUR;
const COLLECT_AFTER = 24 * HOUR;
// What a session's refusals are named by.
const SESSION = 'blobs.write()';
const BINARY = 'application/octet-stream';
// The buffer of a stream whose length nobody said begins this small and doubles up to a part: a stream of a few
// bytes holds a few bytes.
const FIRST_BUFFER = 64 * 1024;
const EMPTY = new Uint8Array(0);

const newId = () => `${Date.now().toString(36)}-${randomText(10)}`;
// A time in base 36 is eight characters until 2059, nine after.
const ID = /^([0-9a-z]{8,9})-[0-9a-z]{10}$/;
/** When an id was made, or NaN for what is no id of a session. */
const timeOf = (id) => {
  const match = ID.exec(id);
  return match === null ? NaN : Number.parseInt(match[1], 36);
};

const isNoSuchUpload = (error) => error?.name === 'NoSuchUpload';

// The multipart half of a session at `key`: the parts sent as they fill, the upload begun with the first.
const uploadOf = ({ sdk, bucket, input, ask }, key) => {
  // The parts as the service named them, by their number; the sends of them on their way.
  const parts = [];
  const flying = new Set();
  // The upload's id, asked for with the first part.
  let id = null;
  let failure = null;

  const begin = async () => {
    const first = { ...input, Bucket: bucket, Key: key, ContentType: BINARY };
    return (await ask('write', key, new sdk.CreateMultipartUploadCommand(first))).UploadId;
  };
  // The upload aborted; one the service no longer knows (completed, aborted, collected) is as gone as asked.
  const drop = async () => {
    await Promise.all(flying);
    const begun = id === null ? null : await id.catch(() => null);
    if (begun === null) return;
    await ask(
      'abort',
      key,
      new sdk.AbortMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: begun }),
      isNoSuchUpload,
    );
  };

  return {
    flying,
    drop,
    isBegun: () => id !== null,
    failure: () => failure,
    // A part on its way. It never rejects: what fails is the session's failure, told by the next write or the commit.
    send(bytes) {
      const number = parts.push(null);
      id ??= begin();
      const sent = (async () => {
        try {
          const part = { Bucket: bucket, Key: key, UploadId: await id, PartNumber: number, Body: bytes };
          part.ContentLength = bytes.length;
          parts[number - 1] = {
            PartNumber: number,
            ETag: (await ask('write', key, new sdk.UploadPartCommand(part))).ETag,
          };
        } catch (error) {
          failure ??= error;
        }
        flying.delete(sent);
      })();
      flying.add(sent);
    },
    // Every part there: the upload completed and, where it lay under `uploads/`, carried to the blob's key.
    async complete(target) {
      await Promise.all(flying);
      if (failure !== null) throw failure;
      const done = { Bucket: bucket, Key: key, UploadId: await id, MultipartUpload: { Parts: parts } };
      await ask('write', key, new sdk.CompleteMultipartUploadCommand(done));
      if (key === target) return;
      const taken = new sdk.DeleteObjectCommand({ Bucket: bucket, Key: key });
      try {
        // The keys are ASCII a URL takes as it is (./store.js): the source needs no encoding.
        const copy = { ...input, Bucket: bucket, Key: target, CopySource: `${bucket}/${key}` };
        await ask('write', target, new sdk.CopyObjectCommand(copy));
      } catch (error) {
        await ask('remove', key, taken).catch(() => {});
        throw error;
      }
      // The blob is there: where this fails, what is left of the session is `collect`'s.
      await ask('remove', key, taken).catch(() => {});
    },
  };
};

// The part being filled: a buffer that begins as what the stream said it is, or a little, doubles up to a part,
// and is a part's worth from the second part on — the stream is a large one by then.
const bufferOf = (partSize, length) => {
  let bytes = null;
  let filled = 0;
  let isLarge = false;
  return {
    // As much of `chunk` from `at` as the part takes, copied; how many bytes that was.
    take(chunk, at) {
      const needed = chunk.length - at;
      if (bytes === null || (filled + needed > bytes.length && bytes.length < partSize)) {
        const first = isLarge ? partSize : (length ?? FIRST_BUFFER);
        const wanted = Math.max(filled + needed, bytes === null ? first : bytes.length * 2);
        const grown = new Uint8Array(Math.min(partSize, wanted));
        if (bytes !== null) grown.set(bytes.subarray(0, filled));
        bytes = grown;
      }
      const taken = Math.min(bytes.length - filled, needed);
      bytes.set(chunk.subarray(at, at + taken), filled);
      filled += taken;
      return taken;
    },
    isFull: () => filled === partSize,
    // What was filled, the buffer begun anew.
    cut() {
      const part = bytes === null ? EMPTY : bytes.subarray(0, filled);
      bytes = null;
      filled = 0;
      isLarge = true;
      return part;
    },
  };
};

/**
 * A session over the keyspace `under` (the blobs') and `uploads` (the streams on their way): `{ write, commit, abort
 * }`. `digest` is the digest the stream will be committed under, where it is known; `length` how many bytes it will
 * be, where that is known — a hint for the first buffer, no promise.
 */
const sessionOf = (asked, under, uploads, { digest, length } = {}) => {
  const { sdk, bucket, input, ask, partSize, concurrency } = asked;
  const started = Date.now();
  const upload = uploadOf(asked, digest === undefined ? uploads + newId() : under + digest);
  const buffer = bufferOf(partSize, length);
  // Nothing of the session left: what it held let go of, its upload aborted.
  const drop = () => {
    buffer.cut();
    return upload.drop();
  };
  return {
    async write(chunk) {
      if (upload.failure() !== null) throw upload.failure();
      for (let at = 0; at < chunk.length;) {
        at += buffer.take(chunk, at);
        if (!buffer.isFull()) continue;
        upload.send(buffer.cut());
        // Every slot taken: the writer waits for one — and so does whoever feeds it.
        if (upload.flying.size >= concurrency) await Promise.race(upload.flying);
        if (upload.failure() !== null) throw upload.failure();
      }
    },
    async commit(named) {
      const age = Date.now() - started;
      if (digest !== undefined && named !== digest) {
        await drop();
        throw new ArgumentError(`${SESSION}: the session was opened for another digest than its commit names`);
      }
      if (age > COMMIT_WITHIN) {
        await drop();
        throw new SyncomError(`${SESSION}: a session commits within 12 hours of its start`, {
          code: 'ALX_ERR_BLOB_SESSION_EXPIRED',
          age,
          max: COMMIT_WITHIN,
        });
      }
      const target = under + named;
      const last = buffer.cut();
      if (!upload.isBegun()) {
        // Never a part's worth: one object, put whole.
        const whole = { ...input, Bucket: bucket, Key: target, Body: last, ContentLength: last.length };
        whole.ContentType = BINARY;
        await ask('write', target, new sdk.PutObjectCommand(whole));
        return;
      }
      if (last.length > 0) upload.send(last);
      try {
        await upload.complete(target);
      } catch (error) {
        await upload.drop().catch(() => {});
        throw error;
      }
    },
    abort: drop,
  };
};

module.exports = { COMMIT_WITHIN, COLLECT_AFTER, SESSION, BINARY, timeOf, isNoSuchUpload, sessionOf };
