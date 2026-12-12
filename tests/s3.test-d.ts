import { expectAssignable, expectError, expectType } from 'tsd';
import * as sdk from '@aws-sdk/client-s3';
import { S3Client } from '@aws-sdk/client-s3';
import { s3Blobs } from '../src/s3/s3.js';
import type { BlobStore, S3BlobsOptions, S3ClientLike, S3Sdk } from '../src/s3/s3.js';
import { blobsEngine } from '../src/blobs/blobs.js';
import { memoryEngine } from '../src/memory/memory.js';
import { createDatabase } from '../index.js';

// The SDK's own client and module are what the options take: nothing of the SDK is required by syncom.
const client = new S3Client({ region: 'us-east-1' });
expectAssignable<S3ClientLike>(client);
expectAssignable<S3Sdk>(sdk);
const store = s3Blobs({ client, sdk, bucket: 'bucket' });
expectType<BlobStore>(store);
await createDatabase({ engine: blobsEngine(memoryEngine(), store) });

// The eleven command classes alone are an sdk; the prefix, the fields of a new object and how a stream is taken
// are optional.
const {
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
  ListObjectsV2Command,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
  ListMultipartUploadsCommand,
  CopyObjectCommand,
} = sdk;
const whole = { PutObjectCommand, GetObjectCommand, HeadObjectCommand, DeleteObjectCommand, ListObjectsV2Command };
const eleven = {
  ...whole,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
  ListMultipartUploadsCommand,
  CopyObjectCommand,
};
expectAssignable<S3BlobsOptions>({
  client,
  sdk: eleven,
  bucket: 'bucket',
  prefix: 'attachments',
  input: { ServerSideEncryption: 'aws:kms', StorageClass: 'STANDARD_IA' },
  maxBytes: 1024 * 1024 * 1024,
  partSize: 16 * 1024 * 1024,
  concurrency: 8,
});
// The store's keyspace streams.
const blobs = await store.open('db');
expectType<number | undefined>(blobs.maxBytes);

expectError(s3Blobs({ client, sdk }));
expectError(s3Blobs({ client, bucket: 'bucket' }));
expectError(s3Blobs({ client: {}, sdk, bucket: 'bucket' }));
expectError(s3Blobs({ client, sdk: { PutObjectCommand }, bucket: 'bucket' }));
// The commands of a stream are asked of the sdk too.
expectError(s3Blobs({ client, sdk: whole, bucket: 'bucket' }));
expectError(s3Blobs({ client, sdk, bucket: 'bucket', partSize: '8 MiB' }));
