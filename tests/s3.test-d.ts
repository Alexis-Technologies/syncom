import { expectAssignable, expectError, expectType } from 'tsd';
import * as sdk from '@aws-sdk/client-s3';
import { S3Client } from '@aws-sdk/client-s3';
import { s3Blobs } from '../src/s3/s3.js';
import type { BlobStore, S3BlobsOptions, S3ClientLike, S3Presigner, S3Sdk } from '../src/s3/s3.js';
import type { BlobCopy, BlobPresign, BlobPublication } from '../src/blobs/blobs.js';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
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

// The twelve command classes alone are an sdk; the prefix, the fields of a new object and how a stream is taken
// are optional.
const {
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
} = sdk;
const whole = { PutObjectCommand, GetObjectCommand, HeadObjectCommand, DeleteObjectCommand, ListObjectsV2Command };
const twelve = {
  ...whole,
  DeleteObjectsCommand,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
  ListMultipartUploadsCommand,
  CopyObjectCommand,
};
expectAssignable<S3BlobsOptions>({
  client,
  sdk: twelve,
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
// The presigner is the SDK's own function; with it a keyspace signs URLs.
expectAssignable<S3Presigner>(getSignedUrl);
const signing = await s3Blobs({ client, sdk, bucket: 'bucket', presigner: getSignedUrl }).open('db');
expectType<BlobPresign | undefined>(signing.presign);
if (signing.presign !== undefined) {
  const put = await signing.presign.put('a'.repeat(64), { length: 10, expiresIn: 60 });
  expectType<{ url: string; method: string; headers: Record<string, string> }>(put);
  expectType<{ size: number; sha256: string | null } | null>(await signing.presign.check('a'.repeat(64)));
  expectType<{ size: number; sha256: string | null } | null>(
    await signing.presign.check('a'.repeat(64), { fresh: true }),
  );
}
expectError(s3Blobs({ client, sdk, bucket: 'bucket', presigner: 'getSignedUrl' }));

const published = await blobsEngine(
  memoryEngine(),
  s3Blobs({
    client,
    sdk,
    bucket: 'bucket',
    publicUrl: 'https://cdn.example.com',
    publicAccess: 'marked',
    publicBucket: 'assets',
    publicTypes: ['application/pdf'],
  }),
).open('app');
expectType<BlobPublication | undefined>(published.blobs?.publication);
const publication = published.blobs?.publication;
if (publication !== undefined) {
  expectType<'all' | 'marked'>(publication.access);
  expectType<string>(publication.url('a'.repeat(64)));
  expectType<string>(publication.url('a'.repeat(64), '0123456789abcdef'));
  expectType<{ url: string } | null>(
    await publication.publish('a'.repeat(64), { type: 'image/png', encoding: 'gzip' }),
  );
  expectError(publication.publish('a'.repeat(64), { type: 'image/png', encoding: 'br' }));
  expectType<boolean>(await publication.published('a'.repeat(64), '0123456789abcdef'));
  // A copy is its blob and the variant of what it says: the list is the copies, and one is removed by both.
  const copies = await publication.list();
  expectType<BlobCopy[]>(copies);
  expectType<void>(await publication.unpublish(copies[0].digest, copies[0].variant));
}
expectError(s3Blobs({ client, sdk, bucket: 'bucket', publicUrl: 'https://cdn.example.com', publicAccess: 'none' }));
expectError(s3Blobs({ client, sdk, bucket: 'bucket', publicUrl: 42 }));

expectError(s3Blobs({ client, sdk }));
expectError(s3Blobs({ client, bucket: 'bucket' }));
expectError(s3Blobs({ client: {}, sdk, bucket: 'bucket' }));
expectError(s3Blobs({ client, sdk: { PutObjectCommand }, bucket: 'bucket' }));
// The commands of a stream are asked of the sdk too.
expectError(s3Blobs({ client, sdk: whole, bucket: 'bucket' }));
expectError(s3Blobs({ client, sdk, bucket: 'bucket', partSize: '8 MiB' }));
