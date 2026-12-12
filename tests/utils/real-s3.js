'use strict';

// The real AWS SDK v3 client over the S3 API the S3_* variables name: what tests/s3.service.test.js and the example
// of the S3 page (docs/examples/attachments-s3.mjs) run against when S3_BUCKET is set — an S3-compatible server in
// CI and on a developer's machine, AWS itself where S3_ENDPOINT names none. S3_REGION, S3_ACCESS_KEY_ID and
// S3_SECRET_ACCESS_KEY say where and as whom; without the keys the SDK's own provider chain finds them.

/** `openRealS3()` → `{ sdk, client, bucket }`: the client made, the bucket there. */
const openRealS3 = async () => {
  const sdk = require('@aws-sdk/client-s3');
  const bucket = process.env.S3_BUCKET;
  const options = { region: process.env.S3_REGION ?? 'us-east-1' };
  if (process.env.S3_ENDPOINT) {
    options.endpoint = process.env.S3_ENDPOINT;
    options.forcePathStyle = true;
  }
  if (process.env.S3_ACCESS_KEY_ID) {
    options.credentials = {
      accessKeyId: process.env.S3_ACCESS_KEY_ID,
      secretAccessKey: process.env.S3_SECRET_ACCESS_KEY,
    };
  }
  const client = new sdk.S3Client(options);
  const head = () => client.send(new sdk.HeadBucketCommand({ Bucket: bucket }));
  // A fresh server holds no bucket: made here where it is not there. Two files of one run may both find it absent;
  // the one whose create is refused finds it there after all, or fails on what the second look says.
  try {
    await head();
  } catch {
    try {
      await client.send(new sdk.CreateBucketCommand({ Bucket: bucket }));
    } catch {
      await head();
    }
  }
  return { sdk, client, bucket };
};

/** Every object under `prefix` removed, whatever a failed run left. */
const removeUnder = async ({ sdk, client, bucket }, prefix) => {
  let token;
  do {
    const page = await client.send(
      new sdk.ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }),
    );
    for (const object of page.Contents ?? []) {
      await client.send(new sdk.DeleteObjectCommand({ Bucket: bucket, Key: object.Key }));
    }
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token !== undefined);
};

module.exports = { openRealS3, removeUnder };
