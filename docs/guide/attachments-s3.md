---
title: Attachments in S3
description: Keep the bytes of attachments in an S3 bucket with s3Blobs() over your own AWS SDK client, while the records stay in MongoDB or any other engine.
---

# Attachments in S3

`s3Blobs()` from `@alexify/syncom/s3` is an [attachment store](./attachments-store) over a bucket. Choose it for a
server whose records live in a database, such as [MongoDB](./storage-mongodb) or [SQLite](./storage-sqlite), and
whose files should not: a bucket grows without a volume to resize and has storage classes and lifecycle rules of
its own.

The store asks S3 through the AWS SDK client your application creates. The region, the credentials, the retries
and the HTTP connections are that client's, configured where you already configure them. syncom adds no dependency
and never sees a credential.

<div class="sc-steps">

### Create the client

Install `@aws-sdk/client-s3` and create a client as you do anywhere else:

<<< @/examples/attachments-s3-connect.mjs#connect

### Create the store

<<< @/examples/attachments-s3.mjs#store

`sdk` is the module the client came from; the store takes its commands from it. `bucket` is the bucket's name, and
`prefix` an optional folder inside it, `'prod/'` on this page.

### Wrap the engine and open the database

<<< @/examples/attachments-s3.mjs#open

`mongo` is the connected driver of the [MongoDB page](./storage-mongodb). Any engine goes in its place.

### Attach a file

<<< @/examples/attachments-s3.mjs#put

</div>

The record and its `_attachments` entry are in MongoDB. The bytes are one object in the bucket, at
`<prefix>blobs/<path>/<digest>`: the digest is the SHA-256 of the stored bytes, so the same file attached to ten
records is one object. Each object is `application/octet-stream`. The attachment's name and media type are on the
record, not on the object.

## Store large files

Hand `put()` a [stream](./attachments#attach-a-large-file) and the store sends it as a multipart upload: the
server holds a part of the file at a time, never the file, and `stream()` reads it back with one request, or one
ranged request where you ask for a range.

<<< @/examples/attachments-s3.mjs#stream

Three options decide how a stream is taken. `partSize` is the size of a part, 8 MiB by default and 5 MiB at least,
which is S3's own floor. `concurrency` is how many parts of one stream are on their way to the bucket at once, 4 by
default; the server reads the next chunk of the stream while a slot is free and waits when none is, so one upload
holds `(concurrency + 1) × partSize` bytes at most, 40 MiB with the defaults. `maxBytes` is the largest attachment
the store takes, 5 GiB by default and at most. A stream that fits in one part is a single `PutObject`.

A multipart upload shows nothing until it is completed, so nobody reads half a file. When the digest is known
before the bytes arrive, which is the case for an upload from a device and for a copy between engines, the parts go
straight to the object's final key. When it is not, which is the case for a stream your own code hands to `put()`,
they go to `<prefix>uploads/<path>/<a session id>` and the finished object is copied to its key by digest.

While the server takes an upload from a device, the SDK client's own retries and timeouts run inside the send of
a part. The other slots keep the device's stream moving meanwhile. If every slot waits on the bucket for longer
than the [wrpc server's `streamIdleTimeout`](./replication-websocket#send-large-attachments-over-it), 30 seconds by
default, the device's stream is ended and the device sends the file again with its next push. Keep the time the
client may spend on one request under that, or raise `streamIdleTimeout` or `concurrency`.

An upload that never finishes, because the process died or the device went away, keeps its parts in the bucket
and you pay for them. `db.attachments.sweep()` aborts the ones that are more than a day old. Add a lifecycle rule
that aborts incomplete multipart uploads after a few days as well, so they go even where nobody sweeps.

## Where each node keeps its bytes

Only the node that opens with the store talks to S3, and that is usually the server. A phone or a browser keeps
attachments in its own engine. It sends the bytes to the server with the push that names them, the server puts
them in the bucket, and a download is the same road back: the server reads the object and sends it to the node
that asked.

So the devices need no AWS credential and the bucket needs no CORS rule and no public access. Every attachment
passes through the server, a part at a time where the connection carries a stream. [Attachments](./attachments#how-the-bytes-travel) describes the road between a
node and its server.

## Give the client the permissions it needs

The store puts, gets, heads, copies and deletes objects, sends a stream as a multipart upload, and lists the keys
and the unfinished uploads of a database. A policy for the bucket and prefix of this page:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:PutObject", "s3:GetObject", "s3:DeleteObject", "s3:AbortMultipartUpload"],
      "Resource": [
        "arn:aws:s3:::my-app-attachments/prod/blobs/*",
        "arn:aws:s3:::my-app-attachments/prod/uploads/*"
      ]
    },
    {
      "Effect": "Allow",
      "Action": ["s3:ListBucket", "s3:ListBucketMultipartUploads"],
      "Resource": "arn:aws:s3:::my-app-attachments"
    }
  ]
}
```

`s3:PutObject` covers a multipart upload and the copy of a finished stream to its key; `s3:GetObject` covers the
copy's source. `s3:ListBucket` is there for two reasons. `sweep()` and `dropDatabase()` list the keys. And without
it S3 answers 403 instead of 404 for an object that does not exist, so the store cannot tell "not here" from "not
allowed" and reports every absent attachment as a failure. `s3:ListBucketMultipartUploads` is what `sweep()` and
`dropDatabase()` find the unfinished uploads with.

## Set the prefix, the encryption and the storage class

A database's keyspace is its `path` under the prefix. Two deployments that open the same path through the same
bucket and prefix share their files, and a `sweep()` in one removes what only the other names. Give each
environment a prefix (`'staging/'`, `'prod/'`) or a bucket of its own.

`input` is laid on every object the store creates. Use it for the fields S3 decides by: the encryption key and
the storage class.

<<< @/examples/attachments-s3.mjs#input

Choose a storage class that answers a read at once. An archived object has to be restored before S3 reads it, and
until then `get()` rejects.

## Use an S3-compatible service

An S3-compatible service, a self-hosted one or another cloud's, is the client's `endpoint`:

<<< @/examples/attachments-s3-connect.mjs#compatible

Recent versions of the SDK add a CRC32 checksum to every upload. Leave that on for AWS. A service that refuses the
checksum headers needs `requestChecksumCalculation: 'WHEN_REQUIRED'` on the client.

## Keep the bundle small

The store needs eleven command classes, not the whole SDK. Where a bundler builds your server or a serverless
function, hand it only those:

<<< @/examples/attachments-s3-connect.mjs#commands

A command the object lacks is named in a `TypeError` when the store is made, not at the first upload.

## Handle a failure of the store

<<< @/examples/attachments-s3.mjs#failure

Whatever S3 refuses, other than an object that is not there, is `ALX_ERR_BLOB_STORE_FAILED`. `reason` is the SDK's
name for the error (`AccessDenied`, `NoSuchBucket`, `SlowDown`), `statusCode` the HTTP status, `operation` and
`key` what was asked, `retry` whether asking again can help, and `cause` the SDK's error as it came. The store
never retries by itself: the client already did, as many times as you configured it.

A `put()` that fails names nothing on the record. On a server, a failure while it takes a device's upload fails
that upload alone: the device keeps the bytes and sends them again with a later push.

## Encrypt before the bytes leave

S3 encrypts objects at rest under its own keys or a KMS key you name in `input`. To keep the bucket from ever
holding the plain bytes, wrap the store in `atRest()` with a key of yours, as
[Attachment store](./attachments-store#encrypt-the-bytes-in-the-store) shows: `atRest(s3Blobs(…), { key })`. The
objects are then ciphertext, a little longer than the files. A stream is sealed a mebibyte at a time on its way
into the multipart upload, so a large attachment is never held whole for it. Reading a sealed attachment takes
three requests where a plain one takes one: its size, its key off the end of the object, then the part you asked
for.

## Remove a database's files

<<< @/examples/attachments-s3.mjs#drop

`dropDatabase()` through the wrapped engine deletes every object under the database's keys, aborts its unfinished
uploads, then removes the database. Between drops, `db.attachments.sweep()` deletes the objects no record names
any more. Both list the database's keys first, a thousand per request.

## Limitations

- **A stream is at most 5 GiB.** That is what one `CopyObject` copies, and a stream whose digest is not known in
  advance ends with one. Bytes handed to `put()` whole, and what `get()` returns, are at most 64 MiB, as on every
  store.
- **The bytes pass through the server.** There are no presigned URLs: a device never uploads to the bucket or
  downloads from it directly.
- **The objects are private and named by digest.** They carry no file name and no media type, so the bucket is not
  something to put behind a CDN or to link to.
- **Nothing is moved for you.** Attachments a database stored before it opened with the store stay in its engine;
  see [Attachment store](./attachments-store#limitations).
- **Tested against an S3-compatible server.** syncom's suite runs the store through the real AWS SDK against a
  local S3 gateway, not against AWS itself.

Every option and the layout of the keys are in the [API reference](../reference/api#s3-subpath).
