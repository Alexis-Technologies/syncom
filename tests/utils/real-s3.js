'use strict';

// The real AWS SDK v3 client over the S3 API the S3_* variables name: what tests/s3.service.test.js and the example
// of the S3 page (docs/examples/attachments-s3.mjs) run against when S3_BUCKET is set — an S3-compatible server in
// CI and on a developer's machine, AWS itself where S3_ENDPOINT names none. S3_REGION, S3_ACCESS_KEY_ID and
// S3_SECRET_ACCESS_KEY say where and as whom; without the keys the SDK's own provider chain finds them.
//
// A BUCKET'S POLICY IS ITS OWNER'S. Two things here need a reader with no signature — a published copy read under
// public/ — and for that a policy that opens `*/public/*` to everyone. It REPLACES whatever policy the bucket had.
// So it is set only where that is safe to say: against an endpoint of this machine's own (a loopback address: the
// server CI starts, a developer's), or where S3_TEST_POLICY=1 says the bucket is a test's to rule — and the policy
// that was there is put back when the test is over (`openedTo`). Without either the public part is not run: with
// S3_ENDPOINT alone, a shared bucket of a staging server had its policy replaced by `Principal: *` and kept it.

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

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/** Whether this run may replace the bucket's policy: a server on this machine, or S3_TEST_POLICY=1. */
const mayOpen = () => {
  if (process.env.S3_TEST_POLICY === '1') return true;
  if (!process.env.S3_ENDPOINT) return false;
  try {
    return LOOPBACK.has(new URL(process.env.S3_ENDPOINT).hostname);
  } catch {
    return false;
  }
};

// The bucket's policy replaced by one that lets anyone read what lies under `public/` of every database, and a
// function that puts back what was there — the policy it had, or none. Call it only where `mayOpen()`.
const openedTo = async ({ sdk, client, bucket }) => {
  let before = null;
  try {
    before = (await client.send(new sdk.GetBucketPolicyCommand({ Bucket: bucket }))).Policy ?? null;
  } catch {
    // No policy there (NoSuchBucketPolicy), or a server that tells none: nothing to put back but its absence.
  }
  const policy = {
    Version: '2012-10-17',
    Statement: [
      { Effect: 'Allow', Principal: '*', Action: 's3:GetObject', Resource: `arn:aws:s3:::${bucket}/*/public/*` },
    ],
  };
  await client.send(new sdk.PutBucketPolicyCommand({ Bucket: bucket, Policy: JSON.stringify(policy) }));
  return async () => {
    if (before !== null) await client.send(new sdk.PutBucketPolicyCommand({ Bucket: bucket, Policy: before }));
    else await client.send(new sdk.DeleteBucketPolicyCommand({ Bucket: bucket })).catch(() => {});
  };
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

module.exports = { openRealS3, mayOpen, openedTo, removeUnder };
