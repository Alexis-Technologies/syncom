// The `@alexify/syncom/s3` subpath: a blobs store over S3, asked through the application's own AWS SDK v3 client —
// give it to `blobsEngine(engine, store)` of `@alexify/syncom/blobs`. Nothing here requires the SDK: the client and
// its command classes are handed in, and a credential, a region, an endpoint, a retry and a timeout are the client's.

import type { BlobStore } from '../blobs/blobs.js';

export type { BlobStore } from '../blobs/blobs.js';

/** What the store asks of the client: the `send` of an `S3Client` of `@aws-sdk/client-s3`. */
export interface S3ClientLike {
  // The SDK types `send` per command; the store makes twelve of them and reads each answer by its field names.
  send(command: any, ...rest: any[]): Promise<any>;
}

/** A command class of `@aws-sdk/client-s3`: made with its input. */
export type S3CommandClass = new (input: any) => object;

/** The command classes the store makes: the `@aws-sdk/client-s3` module itself, or an object with these twelve. */
export interface S3Sdk {
  PutObjectCommand: S3CommandClass;
  GetObjectCommand: S3CommandClass;
  HeadObjectCommand: S3CommandClass;
  DeleteObjectCommand: S3CommandClass;
  /** A thousand keys a request: what a sweep removes blobs with, and `remove(path)` a database's. */
  DeleteObjectsCommand: S3CommandClass;
  ListObjectsV2Command: S3CommandClass;
  /** A stream is a multipart upload: begun, sent a part at a time, completed — or aborted. */
  CreateMultipartUploadCommand: S3CommandClass;
  UploadPartCommand: S3CommandClass;
  CompleteMultipartUploadCommand: S3CommandClass;
  AbortMultipartUploadCommand: S3CommandClass;
  /** What `collect()` and `remove(path)` find the uploads nobody finished with. */
  ListMultipartUploadsCommand: S3CommandClass;
  /** How a stream whose digest was not known until its end lands under it. */
  CopyObjectCommand: S3CommandClass;
}

export interface S3BlobsOptions {
  /** The application's `S3Client`: its region, endpoint, credentials, retries and request handler are its own. */
  client: S3ClientLike;
  /** `@aws-sdk/client-s3`, or an object with the twelve command classes (what a bundler keeps tree-shaken). */
  sdk: S3Sdk;
  bucket: string;
  /** What every key begins with — segments of letters, digits, `.`, `_` and `-`; none by default. */
  prefix?: string;
  /** Fields added to the command that makes an object: `ServerSideEncryption`, `SSEKMSKeyId`, `StorageClass`… */
  input?: Record<string, unknown>;
  /** What one blob may be as a stream, in bytes: 5 GiB by default, and at most (one CopyObject's reach). */
  maxBytes?: number;
  /** The bytes of a part of a multipart upload: 8 MiB by default, 5 MiB at least (S3's own floor). */
  partSize?: number;
  /**
   * How many parts of one stream are on their way at once: 4 by default, 1 to 64. A session holds
   * `(concurrency + 1) * partSize` bytes at most.
   */
  concurrency?: number;
  /**
   * `getSignedUrl` of `@aws-sdk/s3-request-presigner`: with it the store's keyspace has `presign` — URLs a peer may
   * PUT a blob to and GET one from, signed with the client's credentials. Without it the store signs nothing.
   */
  presigner?: S3Presigner;
  /**
   * Where published copies are read, with no signature: the address of the bucket or of what serves it
   * (`'https://cdn.example.com'`). With it the keyspace has `publication`, and a public attachment is a COPY under
   * `<prefix>public/<path>/` that says its type — `<digest>`, or `<digest>.<variant>` for a copy that says a type or
   * an encoding: the same bytes named as two types are two copies — the one prefix to open to the world; the blob's
   * own object stays private. Without it nothing is published.
   */
  publicUrl?: string;
  /** Which attachments are public where no rule of a host says: `'all'` (the default) or those `'marked'` `access: 'public'`. */
  publicAccess?: 'all' | 'marked';
  /** A bucket of their own for the published copies; the store's bucket by default. */
  publicBucket?: string;
  /**
   * Media types a browser may show under the public URL beside the default — raster images, audio and video; any
   * other type is published as `application/octet-stream` to download.
   */
  publicTypes?: readonly string[];
}

/** `getSignedUrl` of `@aws-sdk/s3-request-presigner`: a URL for a command, good for `expiresIn` seconds. */
export type S3Presigner = (client: any, command: any, options?: any) => Promise<string>;

/**
 * A blobs store over a bucket: a database's blobs lie under `<prefix>blobs/<path as one segment>/<digest>`, each an
 * `application/octet-stream` of the stored bytes. A blob that is not there is `null`/`false`; whatever else the
 * service refuses is `ALX_ERR_BLOB_STORE_FAILED` (`statusCode`, `reason` — the SDK error's name —, `operation`, `key`,
 * `retry`, `attempts`, `cause`); an object past the cap of a whole blob under a digest's key is
 * `ALX_ERR_BLOB_TOO_LARGE`. The keyspace streams: a blob up to `maxBytes` goes in as a multipart upload — to the
 * blob's own key where its digest is known, under `<prefix>uploads/` and copied where it is not — and comes out as
 * one GetObject, ranged where a range was asked; `collect()` aborts the uploads nobody finished.
 * A wrong option is a `TypeError`. The store has no `close()`: the client is the application's.
 */
export function s3Blobs(options: S3BlobsOptions): BlobStore;
