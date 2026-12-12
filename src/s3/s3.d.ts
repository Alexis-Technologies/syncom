// The `@alexify/syncom/s3` subpath: a blobs store over S3, asked through the application's own AWS SDK v3 client —
// give it to `blobsEngine(engine, store)` of `@alexify/syncom/blobs`. Nothing here requires the SDK: the client and
// its command classes are handed in, and a credential, a region, an endpoint, a retry and a timeout are the client's.

import type { BlobStore } from '../blobs/blobs.js';

export type { BlobStore } from '../blobs/blobs.js';

/** What the store asks of the client: the `send` of an `S3Client` of `@aws-sdk/client-s3`. */
export interface S3ClientLike {
  // The SDK types `send` per command; the store makes five of them and reads each answer by its field names.
  send(command: any, ...rest: any[]): Promise<any>;
}

/** A command class of `@aws-sdk/client-s3`: made with its input. */
export type S3CommandClass = new (input: any) => object;

/** The command classes the store makes: the `@aws-sdk/client-s3` module itself, or an object with these five. */
export interface S3Sdk {
  PutObjectCommand: S3CommandClass;
  GetObjectCommand: S3CommandClass;
  HeadObjectCommand: S3CommandClass;
  DeleteObjectCommand: S3CommandClass;
  ListObjectsV2Command: S3CommandClass;
}

export interface S3BlobsOptions {
  /** The application's `S3Client`: its region, endpoint, credentials, retries and request handler are its own. */
  client: S3ClientLike;
  /** `@aws-sdk/client-s3`, or an object with the five command classes (what a bundler keeps tree-shaken). */
  sdk: S3Sdk;
  bucket: string;
  /** What every key begins with — segments of letters, digits, `.`, `_` and `-`; none by default. */
  prefix?: string;
  /** Fields added to the command that makes an object: `ServerSideEncryption`, `SSEKMSKeyId`, `StorageClass`… */
  input?: Record<string, unknown>;
}

/**
 * A blobs store over a bucket: a database's blobs lie under `<prefix>blobs/<path as one segment>/<digest>`, each an
 * `application/octet-stream` of the stored bytes. A blob that is not there is `null`/`false`; whatever else the
 * service refuses is `ALX_ERR_BLOB_STORE_FAILED` (`statusCode`, `reason` — the SDK error's name —, `operation`, `key`,
 * `retry`, `attempts`, `cause`); an object past the cap of a blob under a digest's key is `ALX_ERR_BLOB_TOO_LARGE`.
 * A wrong option is a `TypeError`. The store has no `close()`: the client is the application's.
 */
export function s3Blobs(options: S3BlobsOptions): BlobStore;
