// docs-examples: browser-only (needs an S3 bucket and credentials)
// The S3 page (docs/guide/attachments-s3.md) shows the regions of this file: the AWS SDK's client made by the
// application. attachments-s3.mjs runs everything after it, through the real SDK when S3_BUCKET is set and through
// the SDK in memory of the repository's tests otherwise.
// #region connect
import * as sdk from '@aws-sdk/client-s3';

// The region here; the credentials from where the SDK looks for them: the environment, a profile, an instance role.
const client = new sdk.S3Client({ region: 'eu-central-1' });
// #endregion connect

// #region compatible
// An S3-compatible service is the client's endpoint, and the keys you give it.
const selfHosted = new sdk.S3Client({
  region: 'us-east-1',
  endpoint: 'http://127.0.0.1:9000',
  forcePathStyle: true, // the bucket in the path, not in the host name
  credentials: { accessKeyId: process.env.S3_ACCESS_KEY_ID, secretAccessKey: process.env.S3_SECRET_ACCESS_KEY },
  requestChecksumCalculation: 'WHEN_REQUIRED', // only for a service that refuses the SDK's checksum headers
});
// #endregion compatible

// #region presigner
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
// #endregion presigner
if (typeof getSignedUrl !== 'function') throw new Error('no presigner');

// #region commands
import {
  S3Client,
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
} from '@aws-sdk/client-s3';
import { s3Blobs } from '@alexify/syncom/s3';

// The twelve commands the store sends, so a bundler keeps these and drops the rest of the SDK.
const commands = {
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
};
const store = s3Blobs({
  client: new S3Client({ region: 'eu-central-1' }),
  sdk: commands,
  bucket: 'my-app-attachments',
});
// #endregion commands
client.destroy();
selfHosted.destroy();
await store.close?.();
