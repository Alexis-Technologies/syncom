'use strict';

// The AWS SDK v3 S3 client in memory — as much of it as `s3Blobs` (src/s3/s3.js) uses: the command classes, each
// keeping its `input` as the SDK's do, and a client whose `send(command)` answers in the SDK's shapes — the output
// fields by their names, a `Body` in each of the three forms the SDK hands over, an error with its `name` and
// `$metadata`. A ranged GetObject answers 206 with `ContentRange`, and `InvalidRange` (416) where the range begins
// at the object's end or past it; a multipart upload shows nothing until it is completed, holds every part but the
// last to `minPart` bytes (`EntityTooSmall`), and is listed with the time it began; a CopyObject copies the bytes
// and what the source was made with. `fetch` answers the URLs `presigner` signs as the service's HTTP side would.
// `presigner` is `getSignedUrl` of `@aws-sdk/s3-request-presigner` as it signs: a
// URL whose `X-Amz-SignedHeaders` names the host, the length, every `x-amz-server-side-encryption*` header and what
// it was told to leave a header (`unhoistableHeaders`), the type only where told to sign it (`signableHeaders`),
// every other `x-amz-*` header moved into the query — and the command's own middleware shown the request as it was
// serialized. The shapes are the real SDK's against a real S3 API, as probed (2026-12-12). It answers `NotImplemented` for a command it does not know, so a call the store adds is added here
// first, as `tests/utils/fake-mongo.js` asks of the MongoDB engine. What the fake says of the SDK is what the test
// against a real S3 API holds it to (tests/s3.service.test.js).

const { Readable } = require('node:stream');
const crypto = require('node:crypto');

const RANGE = /^bytes=(\d+)-(\d*)$/;
const etagOf = (bytes) => `"${crypto.createHash('md5').update(bytes).digest('hex')}"`;
const sha256Of = (bytes) => crypto.createHash('sha256').update(bytes).digest('base64');
// The headers a command's input is serialized as: the fields the store and its `input` name.
const HEADERS = {
  ContentLength: 'content-length',
  ContentType: 'content-type',
  ChecksumSHA256: 'x-amz-checksum-sha256',
  ServerSideEncryption: 'x-amz-server-side-encryption',
  SSEKMSKeyId: 'x-amz-server-side-encryption-aws-kms-key-id',
  StorageClass: 'x-amz-storage-class',
};
const RESPONSE = {
  ResponseContentType: 'response-content-type',
  ResponseContentEncoding: 'response-content-encoding',
  ResponseContentDisposition: 'response-content-disposition',
};
const WEEK = 604800;
// What a copy takes from its source, or from the command under `MetadataDirective: 'REPLACE'`.
const METADATA = ['ContentType', 'ContentEncoding', 'CacheControl', 'ContentDisposition'];
const SAID = {
  ContentType: 'content-type',
  ContentEncoding: 'content-encoding',
  CacheControl: 'cache-control',
  ContentDisposition: 'content-disposition',
};

// An SDK error: its `name` the service's code, `$metadata` the status and how often it was tried.
const serviceError = (name, status, extra = {}) => {
  const error = new Error(`${name}: the fake S3 says no`);
  error.name = name;
  error.$fault = status >= 500 ? 'server' : 'client';
  error.$metadata = { httpStatusCode: status, attempts: 1 };
  return Object.assign(error, extra);
};

/**
 * `createFakeS3({ buckets, pageSize, body, chunk, minPart })` → `{ sdk, client, objects(bucket), uploads(bucket),
 * sent, bodies, fail, hold, announce, hide }`. `body` is the form a GetObject's `Body` takes: `'web'` (a
 * ReadableStream), `'node'` (a Readable) or `'mixin'` (only `transformToByteArray()`); `chunk` how many bytes a
 * chunk of it holds; `pageSize` how many keys or uploads a page of a list holds; `minPart` what every part of a
 * multipart upload but its last must be (S3's 5 MiB).
 */
const createFakeS3 = (options = {}) => {
  const { buckets = ['bucket'], pageSize = 1000, body = 'web', chunk = 65536, minPart = 5 * 1024 * 1024 } = options;
  const held = new Map();
  const flying = new Map();
  for (const name of buckets) {
    held.set(name, new Map());
    flying.set(name, new Map());
  }
  const sent = [];
  // The bodies handed out: how many, how many of them were read to their end, and how many let go of before it. A
  // body that is neither is a connection still held: `opened - ended - released`.
  const bodies = { opened: 0, ended: 0, released: 0 };
  let failure = null;
  const refused = new Set();
  let held2 = null;
  let announced = null;
  let hidden = [];
  let uploadCount = 0;

  class Command {
    constructor(input) {
      this.input = input;
      // The SDK's commands carry a middleware stack: what is added to it sees the request as it was serialized.
      const added = [];
      this.middlewareStack = { added, add: (middleware) => void added.push(middleware) };
    }
  }
  class PutObjectCommand extends Command {}
  class GetObjectCommand extends Command {}
  class HeadObjectCommand extends Command {}
  class DeleteObjectCommand extends Command {}
  class DeleteObjectsCommand extends Command {}
  class ListObjectsV2Command extends Command {}
  class CreateMultipartUploadCommand extends Command {}
  class UploadPartCommand extends Command {}
  class CompleteMultipartUploadCommand extends Command {}
  class AbortMultipartUploadCommand extends Command {}
  class ListMultipartUploadsCommand extends Command {}
  class CopyObjectCommand extends Command {}
  // A command of the real SDK the store does not make: what the fake answers to it is told below.
  class GetBucketLocationCommand extends Command {}

  const chunksOf = (bytes) => {
    const chunks = [];
    for (let at = 0; at < bytes.length; at += chunk) chunks.push(bytes.slice(at, at + chunk));
    return chunks;
  };
  const bodyOf = (bytes) => {
    if (body === 'mixin') return { transformToByteArray: async () => bytes.slice() };
    bodies.opened++;
    const chunks = chunksOf(bytes);
    if (body === 'node') {
      const readable = Readable.from(chunks, { objectMode: false });
      readable.once('close', () => {
        if (readable.readableEnded) bodies.ended++;
        else bodies.released++;
      });
      return readable;
    }
    return new ReadableStream({
      pull(controller) {
        if (chunks.length > 0) return void controller.enqueue(chunks.shift());
        bodies.ended++;
        controller.close();
      },
      cancel() {
        bodies.released++;
      },
    });
  };
  const uploadsOf = (bucket) => {
    objectsOf(bucket);
    return flying.get(bucket);
  };
  const uploadOf = (Bucket, Key, UploadId) => {
    const upload = uploadsOf(Bucket).get(UploadId);
    if (upload === undefined || upload.Key !== Key) throw serviceError('NoSuchUpload', 404);
    return upload;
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
      if (rest.ChecksumSHA256 !== undefined && rest.ChecksumSHA256 !== sha256Of(Body)) {
        throw serviceError('BadDigest', 400);
      }
      // A copy, as the service keeps what was sent and not the sender's buffer.
      objects.set(Key, { bytes: Body.slice(), input: rest, modified: new Date() });
      return {};
    },
    GetObjectCommand({ Bucket, Key, Range }) {
      const object = objectsOf(Bucket).get(Key);
      if (object === undefined) throw serviceError('NoSuchKey', 404);
      let bytes = object.bytes;
      const answer = { ContentType: object.input.ContentType, AcceptRanges: 'bytes' };
      if (Range !== undefined) {
        const match = RANGE.exec(Range);
        if (match === null) throw serviceError('InvalidArgument', 400);
        const start = Number(match[1]);
        // A range that begins at the object's end or past it — any range of an object of no bytes.
        if (start >= bytes.length) throw serviceError('InvalidRange', 416);
        const end = match[2] === '' ? bytes.length : Math.min(Number(match[2]) + 1, bytes.length);
        answer.ContentRange = `bytes ${start}-${end - 1}/${bytes.length}`;
        answer.$metadata = { httpStatusCode: 206, attempts: 1 };
        bytes = bytes.subarray(start, end);
      }
      answer.Body = bodyOf(bytes);
      const length = announced === null ? bytes.length : announced(bytes.length);
      if (length !== undefined) answer.ContentLength = length;
      for (const name of hidden) delete answer[name];
      return answer;
    },
    HeadObjectCommand({ Bucket, Key, ChecksumMode }) {
      const objects = held.get(Bucket);
      // A HEAD has no body: an absent bucket and an absent key are the same 404.
      if (objects === undefined || !objects.has(Key)) throw serviceError('NotFound', 404);
      const object = objects.get(Key);
      const answer = { ContentLength: object.bytes.length, ContentType: object.input.ContentType };
      // The checksum an object was put with, told where it is asked for: of the whole object for one PUT.
      if (ChecksumMode === 'ENABLED' && object.input.ChecksumSHA256 !== undefined) {
        answer.ChecksumSHA256 = object.input.ChecksumSHA256;
        answer.ChecksumType = object.input.ChecksumType ?? 'FULL_OBJECT';
      }
      return answer;
    },
    DeleteObjectCommand({ Bucket, Key }) {
      objectsOf(Bucket).delete(Key);
      return {};
    },
    // A thousand keys a request, as the service takes them; a key `refuse(key)` named is answered as an error of
    // its own beside the keys that went — the request itself succeeds.
    DeleteObjectsCommand({ Bucket, Delete }) {
      const asked = Delete?.Objects;
      if (!Array.isArray(asked) || asked.length === 0 || asked.length > 1000) throw serviceError('MalformedXML', 400);
      const objects = objectsOf(Bucket);
      const answer = { Deleted: [], Errors: [] };
      for (const { Key } of asked) {
        if (refused.has(Key)) answer.Errors.push({ Key, Code: 'AccessDenied', Message: 'Access Denied' });
        else {
          objects.delete(Key);
          if (Delete.Quiet !== true) answer.Deleted.push({ Key });
        }
      }
      return answer;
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
        answer.Contents = page.map((key) => ({
          Key: key,
          Size: objects.get(key).bytes.length,
          LastModified: objects.get(key).modified,
        }));
      }
      if (answer.IsTruncated) answer.NextContinuationToken = page.at(-1);
      return answer;
    },
    CreateMultipartUploadCommand({ Bucket, Key, ...rest }) {
      const UploadId = `upload-${++uploadCount}`;
      uploadsOf(Bucket).set(UploadId, { Key, input: rest, parts: new Map(), Initiated: new Date() });
      return { Bucket, Key, UploadId };
    },
    UploadPartCommand({ Bucket, Key, UploadId, PartNumber, Body, ContentLength }) {
      const upload = uploadOf(Bucket, Key, UploadId);
      if (!(Body instanceof Uint8Array) || !Number.isInteger(PartNumber) || PartNumber < 1) {
        throw serviceError('InvalidRequest', 400);
      }
      if (ContentLength !== Body.length) throw serviceError('IncompleteBody', 400);
      const bytes = Body.slice();
      upload.parts.set(PartNumber, { bytes, ETag: etagOf(bytes) });
      return { ETag: etagOf(bytes) };
    },
    CompleteMultipartUploadCommand({ Bucket, Key, UploadId, MultipartUpload }) {
      const upload = uploadOf(Bucket, Key, UploadId);
      const named = MultipartUpload?.Parts ?? [];
      if (named.length === 0) throw serviceError('MalformedXML', 400);
      const pieces = [];
      for (let i = 0; i < named.length; i++) {
        const part = upload.parts.get(named[i]?.PartNumber);
        if (i > 0 && named[i].PartNumber <= named[i - 1].PartNumber) throw serviceError('InvalidPartOrder', 400);
        if (part === undefined || part.ETag !== named[i].ETag) throw serviceError('InvalidPart', 400);
        if (i < named.length - 1 && part.bytes.length < minPart) throw serviceError('EntityTooSmall', 400);
        pieces.push(part.bytes);
      }
      const bytes = new Uint8Array(Buffer.concat(pieces));
      objectsOf(Bucket).set(Key, { bytes, input: upload.input, modified: new Date() });
      uploadsOf(Bucket).delete(UploadId);
      return { Bucket, Key, ETag: `${etagOf(bytes).slice(0, -1)}-${named.length}"` };
    },
    AbortMultipartUploadCommand({ Bucket, Key, UploadId }) {
      uploadOf(Bucket, Key, UploadId);
      uploadsOf(Bucket).delete(UploadId);
      return {};
    },
    ListMultipartUploadsCommand({ Bucket, Prefix = '', KeyMarker, UploadIdMarker }) {
      const all = [...uploadsOf(Bucket)]
        .map(([UploadId, upload]) => ({ Key: upload.Key, UploadId, Initiated: upload.Initiated }))
        .filter((upload) => upload.Key.startsWith(Prefix))
        .sort((a, b) => {
          if (a.Key === b.Key) return a.UploadId.localeCompare(b.UploadId);
          return a.Key < b.Key ? -1 : 1;
        });
      const isAfter = (upload) =>
        upload.Key > KeyMarker || (upload.Key === KeyMarker && upload.UploadId > (UploadIdMarker ?? ''));
      const rest = KeyMarker === undefined ? all : all.filter(isAfter);
      const page = rest.slice(0, pageSize);
      const answer = { Bucket, Prefix, IsTruncated: page.length < rest.length };
      // The SDK leaves `Uploads` out of an empty page.
      if (page.length > 0) {
        answer.Uploads = page;
        answer.NextKeyMarker = page.at(-1).Key;
        answer.NextUploadIdMarker = page.at(-1).UploadId;
      }
      return answer;
    },
    CopyObjectCommand({ Bucket, Key, CopySource, ...rest }) {
      const slash = String(CopySource).indexOf('/');
      const from = held.get(String(CopySource).slice(0, slash))?.get(String(CopySource).slice(slash + 1));
      if (from === undefined) throw serviceError('NoSuchKey', 404);
      // The metadata is the source's unless the command REPLACEs it — then it is the command's alone, and a field
      // it does not name is gone; whatever else the command says of the new object (its encryption, its class) is
      // the object's either way.
      const { MetadataDirective, ...said } = rest;
      const input = { ...from.input, ...said };
      for (const field of METADATA) {
        const kept = MetadataDirective === 'REPLACE' ? said[field] : from.input[field];
        if (kept === undefined) delete input[field];
        else input[field] = kept;
      }
      objectsOf(Bucket).set(Key, { bytes: from.bytes.slice(), input, modified: new Date() });
      return { CopyObjectResult: { ETag: etagOf(from.bytes) } };
    },
  };

  const client = {
    async send(command) {
      const name = command?.constructor?.name;
      sent.push({ command: name, input: command?.input });
      if (held2 !== null) await held2(name, command.input);
      if (failure !== null) {
        const thrown = failure(name, command.input);
        if (thrown !== null && thrown !== undefined) throw thrown;
      }
      const handler = Object.hasOwn(handlers, name) ? handlers[name] : null;
      if (handler === null) throw serviceError('NotImplemented', 501);
      return { $metadata: { httpStatusCode: 200, attempts: 1 }, ...handler(command.input) };
    },
  };

  // What was asked to be signed, in order: `{ command, input, options }`.
  const signed = [];
  const presigner = async (given, command, signing = {}) => {
    const name = command?.constructor?.name;
    const { input } = command;
    signed.push({ command: name, input, options: signing });
    const { expiresIn = 900, unhoistableHeaders = new Set(), signableHeaders = new Set() } = signing;
    if (expiresIn > WEEK) {
      throw new Error('Signature version 4 presigned URLs must have an expiration date less than one week in future');
    }
    const headers = { host: `${input.Bucket}.s3.fake` };
    for (const [field, header] of Object.entries(HEADERS)) {
      if (input[field] !== undefined) headers[header] = String(input[field]);
    }
    for (const middleware of command.middlewareStack.added) {
      await middleware(async () => ({}))({ request: { headers } });
    }
    const names = [];
    const query = new URLSearchParams();
    for (const [header, value] of Object.entries(headers)) {
      const isKept =
        header === 'host' ||
        header === 'content-length' ||
        header.startsWith('x-amz-server-side-encryption') ||
        unhoistableHeaders.has(header) ||
        (header === 'content-type' && signableHeaders.has(header));
      if (isKept) names.push(header);
      else if (header.startsWith('x-amz-')) query.set(header, value);
    }
    for (const [field, parameter] of Object.entries(RESPONSE)) {
      if (input[field] !== undefined) query.set(parameter, input[field]);
    }
    query.set('X-Amz-Expires', String(expiresIn));
    query.set('X-Amz-SignedHeaders', names.sort().join(';'));
    query.set('X-Amz-Signature', 'fake');
    return `https://${input.Bucket}.s3.fake/${input.Key}?${query}`;
  };

  // The service's HTTP side for the URLs `presigner` signs — what the platform's `fetch` is answered: a PUT held to
  // the headers its URL signed (the length, the checksum, the type; another value is no signature, other bytes a
  // bad digest), a GET that says of its response what the URL asks. A URL past its time is not modelled.
  const answered = (status, content = null, headers = {}) => new Response(content, { status, headers });
  // The prefixes a bucket policy lets anyone read: `{ bucket, prefix }`.
  const opened = [];
  const fetcher = async (url, init = {}) => {
    const { hostname, pathname, searchParams: query } = new URL(url);
    const Bucket = hostname.slice(0, -'.s3.fake'.length);
    const Key = decodeURIComponent(pathname.slice(1));
    const object = held.get(Bucket)?.get(Key);
    // A request with no signature: answered only under a prefix a policy opened, with what the object says of itself.
    if (hostname.endsWith('.s3.fake') && !query.has('X-Amz-Signature')) {
      const isOpen = opened.some((policy) => policy.bucket === Bucket && Key.startsWith(policy.prefix));
      if (!isOpen || (init.method ?? 'GET') !== 'GET') return answered(403);
      if (object === undefined) return answered(404);
      const told = {};
      for (const field of METADATA) {
        if (object.input[field] !== undefined) told[SAID[field]] = object.input[field];
      }
      return answered(200, object.bytes.slice(), told);
    }
    if (!hostname.endsWith('.s3.fake') || query.get('X-Amz-Signature') !== 'fake') return answered(403);
    if ((init.method ?? 'GET') === 'GET') {
      if (object === undefined) return answered(404);
      const said = { 'content-type': query.get('response-content-type') ?? object.input.ContentType };
      const disposition = query.get('response-content-disposition');
      if (disposition !== null) said['content-disposition'] = disposition;
      return answered(200, object.bytes.slice(), said);
    }
    const given = new Headers(init.headers);
    const names = (query.get('X-Amz-SignedHeaders') ?? '').split(';');
    const Body = new Uint8Array(await new Response(init.body).arrayBuffer());
    const input = { ContentLength: Body.length, ContentType: given.get('content-type') ?? undefined };
    const checksum = given.get('x-amz-checksum-sha256');
    if (checksum !== null) input.ChecksumSHA256 = checksum;
    if (names.includes('x-amz-checksum-sha256') && checksum === null) return answered(403);
    if (names.includes('content-length') && given.get('content-length') !== String(Body.length)) return answered(403);
    try {
      handlers.PutObjectCommand({ Bucket, Key, Body, ...input });
    } catch (error) {
      return answered(error.$metadata.httpStatusCode);
    }
    return answered(200);
  };

  return {
    presigner,
    /** `fetch` for the URLs `presigner` signs: the bucket's HTTP side, in memory. */
    fetch: fetcher,
    /** A bucket policy: anyone may GET what lies under `prefix` of `bucket` (`https://<bucket>.s3.fake/<key>`). */
    allowPublic(bucket, prefix) {
      opened.push({ bucket, prefix });
    },
    signed,
    sdk: {
      PutObjectCommand,
      GetObjectCommand,
      HeadObjectCommand,
      DeleteObjectCommand,
      DeleteObjectsCommand,
      ListObjectsV2Command,
      CreateMultipartUploadCommand,
      UploadPartCommand,
      CompleteMultipartUploadCommand,
      AbortMultipartUploadCommand,
      ListMultipartUploadsCommand,
      CopyObjectCommand,
      GetBucketLocationCommand,
    },
    client,
    /** The objects of a bucket: a Map of key to `{ bytes, input, modified }`. */
    objects: (bucket = 'bucket') => held.get(bucket),
    /** The multipart uploads in flight in a bucket: a Map of upload id to `{ Key, input, parts, Initiated }`. */
    uploads: (bucket = 'bucket') => flying.get(bucket),
    /** Every command sent, in order: `{ command, input }`. */
    sent,
    /** The bodies handed out, those read to their end and those let go of before it: `{ opened, ended, released }`. */
    bodies,
    /** `wait(command, input)` answers a promise the command waits for before it is handled; null takes it away. */
    hold(wait) {
      held2 = wait;
    },
    /** The fields a GetObject's answer leaves out, as a browser does of a header it was not shown. */
    hide(...names) {
      hidden = names;
    },
    /** The keys a DeleteObjects answers an error of their own for (`AccessDenied`), the rest of its keys going. */
    refuse(...keys) {
      refused.clear();
      for (const key of keys) refused.add(key);
    },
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
