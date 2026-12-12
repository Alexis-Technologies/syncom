'use strict';

// The AWS SDK v3 S3 client in memory — as much of it as `s3Blobs` (src/s3/s3.js) uses: the command classes, each
// keeping its `input` as the SDK's do, and a client whose `send(command)` answers in the SDK's shapes — the output
// fields by their names, a `Body` in each of the three forms the SDK hands over, an error with its `name` and
// `$metadata`. It answers `NotImplemented` for a command it does not know, so a call the store adds is added here
// first, as `tests/utils/fake-mongo.js` asks of the MongoDB engine. What the fake says of the SDK is what the test
// against a real S3 API holds it to (tests/s3.service.test.js).

const { Readable } = require('node:stream');

// An SDK error: its `name` the service's code, `$metadata` the status and how often it was tried.
const serviceError = (name, status, extra = {}) => {
  const error = new Error(`${name}: the fake S3 says no`);
  error.name = name;
  error.$fault = status >= 500 ? 'server' : 'client';
  error.$metadata = { httpStatusCode: status, attempts: 1 };
  return Object.assign(error, extra);
};

/**
 * `createFakeS3({ buckets, pageSize, body, chunk })` → `{ sdk, client, objects(bucket), sent, fail, announce }`.
 * `body` is the form a GetObject's `Body` takes: `'web'` (a ReadableStream), `'node'` (a Readable) or `'mixin'`
 * (only `transformToByteArray()`); `chunk` how many bytes a chunk of it holds.
 */
const createFakeS3 = ({ buckets = ['bucket'], pageSize = 1000, body = 'web', chunk = 65536 } = {}) => {
  const held = new Map();
  for (const name of buckets) held.set(name, new Map());
  const sent = [];
  let failure = null;
  let announced = null;

  class Command {
    constructor(input) {
      this.input = input;
    }
  }
  class PutObjectCommand extends Command {}
  class GetObjectCommand extends Command {}
  class HeadObjectCommand extends Command {}
  class DeleteObjectCommand extends Command {}
  class ListObjectsV2Command extends Command {}
  // A command of the real SDK the store does not make: what the fake answers to it is told below.
  class GetBucketLocationCommand extends Command {}

  const chunksOf = (bytes) => {
    const chunks = [];
    for (let at = 0; at < bytes.length; at += chunk) chunks.push(bytes.slice(at, at + chunk));
    return chunks;
  };
  const bodyOf = (bytes) => {
    if (body === 'mixin') return { transformToByteArray: async () => bytes.slice() };
    const chunks = chunksOf(bytes);
    if (body === 'node') return Readable.from(chunks, { objectMode: false });
    return new ReadableStream({
      pull(controller) {
        if (chunks.length === 0) controller.close();
        else controller.enqueue(chunks.shift());
      },
    });
  };

  const objectsOf = (bucket) => {
    const objects = held.get(bucket);
    if (objects === undefined) throw serviceError('NoSuchBucket', 404);
    return objects;
  };

  const handlers = {
    PutObjectCommand({ Bucket, Key, Body, ...rest }) {
      const objects = objectsOf(Bucket);
      if (!(Body instanceof Uint8Array)) throw serviceError('InvalidRequest', 400);
      if (rest.ContentLength !== Body.length) throw serviceError('IncompleteBody', 400);
      // A copy, as the service keeps what was sent and not the sender's buffer.
      objects.set(Key, { bytes: Body.slice(), input: rest });
      return {};
    },
    GetObjectCommand({ Bucket, Key }) {
      const object = objectsOf(Bucket).get(Key);
      if (object === undefined) throw serviceError('NoSuchKey', 404);
      const answer = { Body: bodyOf(object.bytes), ContentType: object.input.ContentType };
      const length = announced === null ? object.bytes.length : announced(object.bytes.length);
      if (length !== undefined) answer.ContentLength = length;
      return answer;
    },
    HeadObjectCommand({ Bucket, Key }) {
      const objects = held.get(Bucket);
      // A HEAD has no body: an absent bucket and an absent key are the same 404.
      if (objects === undefined || !objects.has(Key)) throw serviceError('NotFound', 404);
      return { ContentLength: objects.get(Key).bytes.length, ContentType: objects.get(Key).input.ContentType };
    },
    DeleteObjectCommand({ Bucket, Key }) {
      objectsOf(Bucket).delete(Key);
      return {};
    },
    ListObjectsV2Command({ Bucket, Prefix = '', ContinuationToken }) {
      const keys = [...objectsOf(Bucket).keys()].filter((key) => key.startsWith(Prefix)).sort();
      const from = ContinuationToken === undefined ? 0 : keys.findIndex((key) => key > ContinuationToken);
      const page = from === -1 ? [] : keys.slice(from, from + pageSize);
      const last = from === -1 ? keys.length : from + page.length;
      const answer = { KeyCount: page.length, IsTruncated: last < keys.length };
      // The SDK leaves `Contents` out of an empty page.
      if (page.length > 0) {
        const objects = held.get(Bucket);
        answer.Contents = page.map((key) => ({ Key: key, Size: objects.get(key).bytes.length }));
      }
      if (answer.IsTruncated) answer.NextContinuationToken = page.at(-1);
      return answer;
    },
  };

  const client = {
    async send(command) {
      const name = command?.constructor?.name;
      sent.push({ command: name, input: command?.input });
      if (failure !== null) {
        const thrown = failure(name, command.input);
        if (thrown !== null && thrown !== undefined) throw thrown;
      }
      const handler = Object.hasOwn(handlers, name) ? handlers[name] : null;
      if (handler === null) throw serviceError('NotImplemented', 501);
      return { $metadata: { httpStatusCode: 200, attempts: 1 }, ...handler(command.input) };
    },
  };

  return {
    sdk: {
      PutObjectCommand,
      GetObjectCommand,
      HeadObjectCommand,
      DeleteObjectCommand,
      ListObjectsV2Command,
      GetBucketLocationCommand,
    },
    client,
    /** The objects of a bucket: a Map of key to `{ bytes, input }`. */
    objects: (bucket = 'bucket') => held.get(bucket),
    /** Every command sent, in order: `{ command, input }`. */
    sent,
    /** `rule(command, input)` answers an error to throw for that command, or nothing; null takes the rule away. */
    fail(rule) {
      failure = rule;
    },
    /** `length(actual)` answers the ContentLength a GetObject announces — undefined for none; null for the true one. */
    announce(length) {
      announced = length;
    },
  };
};

module.exports = { createFakeS3, serviceError };
