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

Install `@aws-sdk/client-s3` and create a client as you do anywhere else. Any v3 release will do; the store is
tested against 3.1189:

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
default, the device's stream is ended and the device sends the file again after a wait. Keep the time the
client may spend on one request under that, or raise `streamIdleTimeout` or `concurrency`.

An upload that never finishes, because the process died or the device went away, keeps its parts in the bucket
and you pay for them. `db.attachments.sweep()` aborts the ones that are more than a day old. Add a lifecycle rule
that aborts incomplete multipart uploads after a few days as well, so they go even where nobody sweeps.

## Where each node keeps its bytes

Only the node that opens with the store talks to S3, and that is usually the server. A phone or a browser keeps
attachments in its own engine. It sends the bytes to the server after the push that names them, and the server
passes them on to the bucket while they arrive. A download is the same road back: the server reads the object
and sends it to the node that asked, a chunk at a time.

```mermaid
flowchart LR
  subgraph device["Device"]
    local[("its own engine<br/>records and blobs")]
  end
  subgraph server["Server: database + unit()"]
    direction TB
    engine[("its engine<br/>the records")]
    keep["keep<br/>counts, hashes,<br/>fills a part"]
    signer["signs URLs,<br/>checks what landed"]
  end
  bucket[("S3 bucket<br/>prefix/blobs/path/digest")]
  local -- "push: the record and its entry" --> engine
  local -- "a wrpc stream of 64 KiB pieces" --> keep
  keep -- "multipart upload:<br/>8 MiB parts, 4 at once" --> bucket
  local -. "direct: one PUT to a signed URL" .-> bucket
  signer -. "HEAD: the SHA-256 the bucket kept" .-> bucket
```

So the devices need no AWS credential and the bucket needs no CORS rule and no public access. Every attachment
passes through the server, a part at a time where the connection carries a stream. [Attachments](./attachments#how-the-bytes-travel) describes the road between a
node and its server, and the next section what the server does with the bytes on their way. The dashed roads are
[direct transfers](#send-the-bytes-straight-to-the-bucket), which are off unless you turn them on.

## How an upload passes through the server

The server never receives a file and then uploads it. It reads the device's stream and writes the bucket's
multipart upload in the same loop, and each side waits for the other:

<FigS3Upload />

The device reads the attachment from its own engine a chunk at a time and writes each chunk into a
[wrpc stream](./replication-websocket#send-large-attachments-over-it), which sends it in 64 KiB pieces. The server
reads a piece only when it has stored the one before. It counts the piece, feeds it to SHA-256 and copies it into
the buffer of the current part. A full part (`partSize`, 8 MiB) goes to the bucket as an `UploadPart` in the
background, and reading goes on into a fresh buffer. When `concurrency` parts (4) are on their way and the next
buffer is full, the server stops reading until a part lands. The unread pieces fill the connection's buffer, wrpc
stops the device's writer, and the device stops reading its engine. The slowest of the three sets the pace, and
nothing piles up in front of it.

So what one upload holds in memory is set by the options, not by the size of the file:

| Where | What it holds of one upload |
| --- | --- |
| The device | The chunk it is sending: a part of the blob as its engine keeps it, 1 MiB in IndexedDB, SQLite and memory |
| The connection | What wrpc lets the device send ahead of the server: a few MiB, never more than the server's `maxStreamBuffer` for all the streams of one connection |
| The server | The part being filled and the parts on their way: `(concurrency + 1) × partSize`, 40 MiB with the defaults |
| The bucket | The parts sent so far, which nobody can read until the upload is completed |

The record's entry names the digest before the first byte arrives, so the parts go to the blob's own key and
nothing is copied at the end. After the last piece the server compares the count and the hash with the entry. If
they match, it sends the last part and completes the upload, and the object appears whole. If they do not, it
aborts the upload, so no part is left behind, and refuses those bytes for good. A stream that broke on its way, or
a bucket that refused a part, says nothing about the bytes: the server aborts the upload as well and asks for them
again, and the device sends them again after a wait that doubles at every failure, from a second up to a minute.

The server takes up to 64 MiB in one upload from a device unless its [unit](./replication-server) says more,
whatever the store takes. For videos, raise `limits.bytesPerBlob` on the unit (see [Limits](./attachments#limits)).
The device says the size before it sends anything, so a file past the limit is refused before a byte crosses.

A download is the same loop the other way. The server asks the bucket for the object with one `GetObject` and
passes the response's chunks into a stream to the device, reading the next chunk only when the connection took the
one before. The device hashes them into its own engine as they come. Under [`atRest()`](#encrypt-before-the-bytes-leave)
the server seals or opens the bytes a mebibyte at a time on the way, and the loop stays the same.

The server holds a whole attachment in two cases only. Over a text-only transport, such as Server-Sent Events,
an upload is one base64 message, of 4 MiB at most. And `get()` on the server returns
the whole attachment, up to 64 MiB; use `stream()` there for anything larger. With [direct transfers](#send-the-bytes-straight-to-the-bucket)
the bytes do not pass through the server at all: it signs the URL, and afterwards asks the bucket for the SHA-256
it computed of what landed.

### Bound what the server holds at once

One upload holds 40 MiB of the server's memory with the defaults, and a server takes as many uploads at once as
its devices start. Nothing bounds that number unless you say so: a device may open many streams over one
connection, so sixteen uploads from a single device are 640 MiB. Tell the unit how many transfers it carries at
once, in all and for one device:

<<< @/examples/attachments-s3.mjs#limits

Count a transfer as `(concurrency + 1) × partSize` of memory for an upload, and as one connection of the SDK
client's pool for a download, which the client holds until the device has read the last byte. The AWS SDK keeps 50
connections by default; raise `maxSockets` on its request handler, or keep `blobsAtOnce` under it. A device that
is told to wait (503 `BUSY`) sends the bytes again — one attachment at a time from then on, where it had sent three
at once — so a limit delays an upload and never loses one.
[Direct transfers](#send-the-bytes-straight-to-the-bucket) take no slot: the bytes do not pass through the server.

## Send the bytes straight to the bucket

A server that carries every video pays for the bytes twice: once in, once out. Give the store a presigner and the
server signs short-lived URLs instead. A device then uploads to the bucket and downloads from it, and the server
carries the records alone. It still decides everything: it signs only for a device that may read or write that
attachment, and it checks what landed in the bucket before it accepts an upload.

<div class="sc-steps">

### Give the store a presigner

The presigner is a function of the AWS SDK, handed in like the client:

<<< @/examples/attachments-s3-connect.mjs#presigner

<<< @/examples/attachments-s3-direct.mjs#store

### Let the server answer URLs

`direct` is off unless you turn it on. A server whose store has no presigner refuses the option when the unit is
made.

<<< @/examples/attachments-s3-direct.mjs#unit

### Let the devices ask for them

A device asks for URLs only with `sync.direct`. `connect` here is the test link of `@alexify/syncom/testing`; an
app dials its [server](./replication-websocket) instead.

<<< @/examples/attachments-s3-direct.mjs#device

</div>

Now an attachment goes around the server:

<<< @/examples/attachments-s3-direct.mjs#upload

The laptop pushed the record over the connection and asked the server where to send the bytes. The server signed
one `PUT` for exactly that attachment: the URL takes a body of that length and that SHA-256 and nothing else. When
the laptop says the upload is done, the server asks the bucket what lies under the digest and accepts it only if
it is those bytes. A download is the same idea the other way, and the device checks the bytes against the digest
as it keeps them:

<<< @/examples/attachments-s3-direct.mjs#download

A URL can fail where the connection works: a missing CORS rule, a firewall, a URL that ended. The transfer then
goes over the connection as before, within the same call, and the device asks that server for no more URLs until
it reconnects. The device logs it (`sync.direct.failed`), so a bucket that is misconfigured costs you bandwidth
and shows up in the logs, and loses no file.

The options that matter: `direct: { get: false }` or `{ put: false }` on either side turns one direction off;
`expires` on the unit is how long a transfer URL is good for, 60 seconds by default; `timeout` on the device gives
a transfer up when no byte has moved for that long, 30 seconds by default. A browser cannot watch an upload's bytes
leave, so there an upload has that long for every mebibyte it carries, and reports no step between its start and its end.

A URL is a request the device makes to wherever the server says, so the device holds it to a policy. Without
`origins` a URL must be `https:`, and under Node.js it may not point at an address written as numbers, at
`localhost`, or at a name of a private network such as `vault.internal`: a server you dial should not be able to
make your process call something inside its own network. When you name origins, they are the whole list, and a URL
of any other origin is refused: `direct: { origins: ['https://my-app-attachments.s3.eu-central-1.amazonaws.com'] }`.
That is also how you allow a bucket served over plain http, such as an S3 server on your machine:
`direct: { origins: ['http://127.0.0.1:9000'] }`. The check reads the URL, not the network: a public name that
resolves to a private address passes it. If that matters where your process runs, pass a `fetch` that refuses
such addresses when it connects (`direct: { fetch }`).

### Let a browser reach the bucket

A browser sends these requests from your app's origin, so the bucket needs a CORS rule for it. Without one the
browser blocks the request and every transfer falls back to the connection.

```json
[
  {
    "AllowedOrigins": ["https://app.example.com"],
    "AllowedMethods": ["GET", "PUT"],
    "AllowedHeaders": ["content-type", "x-amz-checksum-sha256"],
    "MaxAgeSeconds": 3600
  }
]
```

If the store's `input` sets server-side encryption, add the headers it sends (`x-amz-server-side-encryption`,
`x-amz-server-side-encryption-aws-kms-key-id`) to `AllowedHeaders`: the device has to send them as they were
signed. Name your origins; `*` lets any site that gets hold of a URL use it from a page.

## Hand out a link to an attachment

A record's attachment is bytes behind syncom, and an `<img>` or a `<video>` wants a URL. `url()` gives one, good
for a while:

<<< @/examples/attachments-s3-direct.mjs#link

On the node that opened with the store, the store signs the link itself: for 60 seconds unless you say, for a week
at most. On a device the server signs it, for a device whose [scopes](./partial-sync) hold the record, and for no
longer than the unit's `direct.maxExpires` (an hour by default). The link moves no bytes through syncom: the
reader's browser fetches them from the bucket. `url()` answers `null` when the record has no attachment of that
name.

The response carries the media type the attachment was put with, so a browser can play or show it. That type is
what the writer of the record said it was, so syncom lets a browser show only what cannot run in your page:
raster images, audio and video. Everything else is a download:

<<< @/examples/attachments-s3-direct.mjs#unsafe

An SVG or an HTML file that opened under a link your app handed out would run its author's script for whoever
clicked. If you need to show such a file, fetch it with `get()` and render it in a sandbox of your own.

When there is no one to sign, `url()` rejects:

<<< @/examples/attachments-s3-direct.mjs#none

That is a node whose store signs nothing and whose servers hand out no links: read the bytes with `get()` or
`stream()` there and make an object URL from them.

A link is a key. Whoever has it reads that attachment until it ends, signed in or not, and you cannot take it
back earlier. Keep the time short and ask for a new link when the page needs one. syncom does not check the bytes
behind a link either: a reader gets what the bucket holds.

## Make an attachment public

A signed link ends, which is wrong for an avatar or a logo that every visitor loads and a CDN should cache. Give
the store a `publicUrl` and such an attachment gets a URL that does not end and needs no signature:

<<< @/examples/attachments-s3-public.mjs#store

<<< @/examples/attachments-s3-public.mjs#mark

`access: 'public'` is a mark on the record's attachment entry, so it replicates with the record. When the store
sees it, it copies the object to a second key under `public/` and tells that copy its media type and a year of
immutable caching. `url()` answers the copy's address. Anyone can fetch it:

<<< @/examples/attachments-s3-public.mjs#read

The attachment's own object does not change. It stays private, without a media type, under `blobs/`. That split is
the point of the copy: you open one prefix to the world, and switching `publicUrl` on exposes nothing that is
already in the bucket. The cost is that a public attachment is stored twice.

### Open the prefix, and only the prefix

syncom never changes who may read the bucket. You do, once, with a policy that names the `public/` prefix:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "PublishedCopies",
      "Effect": "Allow",
      "Principal": "*",
      "Action": "s3:GetObject",
      "Resource": "arn:aws:s3:::my-app-attachments/prod/public/*"
    }
  ]
}
```

`publicUrl` is then the bucket's address, such as `https://my-app-attachments.s3.eu-central-1.amazonaws.com`. A
URL is `publicUrl`, a slash and the copy's key: `prod/public/<path>/<digest>`, with `.<variant>` after the digest
for a copy that says a media type or an encoding. The variant is a short hash of what the copy says, so the same
bytes attached as two types are two copies, and each reader gets the one its record names. If you serve the bucket through a
CDN, point the CDN at the bucket and set `publicUrl` to the CDN's address; with CloudFront and origin access
control the bucket needs no public policy at all. To keep the copies apart from the private objects
entirely, name a second bucket with `publicBucket`.

### Take it back

`unpublish()` removes the mark. The copy stays until a sweep finds that no attachment publishes those bytes any
more:

<<< @/examples/attachments-s3-public.mjs#toggle

Until that sweep the old URL still works for whoever has it, and a CDN may serve it for as long as it cached it.
Publishing is close to irreversible in practice: treat a file that was public for a minute as public.

### Decide on the server

The store's `publicAccess` says which attachments are public: every one (`'all'`, the default once `publicUrl` is
set) or only those marked (`'marked'`, as on this page). A device can set the mark, so a server that should not
trust it decides by a rule of its own, given to the plugin:

<<< @/examples/attachments-s3-public.mjs#rule

<<< @/examples/attachments-s3-public.mjs#device

The rule gets the record's sid, the attachment's name, its entry, the record's data and the id of the node that
asks (`null` when the server's own code asks), and only `true` publishes. It is the node's rule: the server's own
`put()`, `publish()`, `url()` and `sweep()` go by it, and so does every [unit](./replication-server) that names no
rule of its own. A rule that throws publishes nothing, and the server logs `attachments.public.failed`.

<<< @/examples/attachments-s3-public.mjs#own

One call can decide for itself: `url()`, `publish()` and `sweep()` take `isPublic` and ask it in place of the
node's rule. A unit can too, with `unit({ direct: { isPublic } })`, which then has the last word for the devices
that dial that unit and for nobody else: the server's own calls still go by the plugin's rule. The order is the
same everywhere: the rule of the call or of the unit, then the plugin's, then the store's `publicAccess`.

<<< @/examples/attachments-s3-public.mjs#sweep

In several tabs over one database ([leader election](./leader-election)) the leader's rule decides. A function does not cross
to another tab, so `url()` and `publish()` with `isPublic` reject on a follower instead of publishing by a rule
you did not pass.

A public copy is served with its own media type only where a browser cannot run it in your page: raster images,
audio and video. Anything else is published as a download. If you publish PDFs or SVGs on a domain that holds no
session, such as a CDN host of its own, list them in `publicTypes` to serve them as they are.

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
copy's source. With `publicUrl`, add `arn:aws:s3:::my-app-attachments/prod/public/*` to the first statement's
resources (or the same key in `publicBucket`): a published copy is put, read back and deleted there. Signed URLs
need no action of their own. A URL carries the permission of the credentials that
signed it, for one object and one method, so the devices get no AWS credential. If the server runs on temporary
credentials (an instance role, a web identity), a URL also ends when they do, whatever time it was signed for. `s3:ListBucket` is there for two reasons. `sweep()` and `dropDatabase()` list the keys. And without
it S3 answers 403 instead of 404 for an object that does not exist, so the store cannot tell "not here" from "not
allowed" and reports every absent attachment as a failure. `s3:ListBucketMultipartUploads` is what `sweep()` and
`dropDatabase()` find the unfinished uploads with. Both remove what they found a thousand keys a request
(`DeleteObjects`), which `s3:DeleteObject` allows: a sweep of a thousand blobs nobody names is one request, not a
thousand.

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

The store needs twelve command classes, not the whole SDK. Where a bundler builds your server or a serverless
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
into the multipart upload, so a large attachment is never held whole for it. Reading a sealed attachment of up to
a mebibyte takes one request, as a plain one does. A larger one takes two: the part you asked for, then its key off
the end of the object.

## Remove a database's files

<<< @/examples/attachments-s3.mjs#drop

`dropDatabase()` through the wrapped engine deletes every object under the database's keys, aborts its unfinished
uploads, then removes the database. Between drops, `db.attachments.sweep()` deletes the objects no record names
any more. Both list the database's keys first, a thousand per request.

## Limitations

- **A stream is at most 5 GiB.** That is what one `CopyObject` copies, and a stream whose digest is not known in
  advance ends with one. Bytes handed to `put()` whole, and what `get()` returns, are at most 64 MiB, as on every
  store.
- **The bytes pass through the server unless you turn `direct` on**, on the server and on the device.
- **A direct upload is one `PUT`.** It takes 5 GiB at most. In a browser its body is held in memory, so a file
  past 64 MiB goes over the connection as a stream instead.
- **A direct upload trusts the service to check the SHA-256 header.** AWS S3 refuses a body that does not match
  the signed checksum, and so does the gateway syncom is tested against. A service that stores the header
  without checking it would let a device leave other bytes under a digest. Send a `PUT` with a wrong checksum to
  yours once; if it answers 200, keep uploads on the connection with `direct: { put: false }`. Downloads stay
  safe either way: the device hashes what it fetched.
- **The values of `input` that travel as headers reach the devices.** A direct upload has to send them, so a
  device learns the KMS key id you set there.
- **The browser path is not part of the suite.** syncom's tests send direct transfers with Node's `fetch`; the
  CORS rule above follows S3's documentation and was not run in a browser here.
- **The objects are private and named by digest.** They carry no file name and no media type, so the bucket is not
  something to put behind a CDN or to link to. What a CDN serves is the [published copies](#make-an-attachment-public).
- **A published copy is one `CopyObject`**, so a public attachment is 5 GiB at most, and it is stored twice. One
  set of bytes has one copy: two attachments with the same bytes and different media types share the type of the
  one published last.
- **A public URL cannot be revoked at once.** The copy goes at the next `sweep()` after the mark is gone, and a CDN
  keeps what it cached.
- **Nothing is moved for you.** Attachments a database stored before it opened with the store stay in its engine;
  see [Attachment store](./attachments-store#limitations).
- **Tested against an S3-compatible server.** syncom's suite runs the store through the real AWS SDK against a
  local S3 gateway, not against AWS itself.

Every option and the layout of the keys are in the [API reference](../reference/api#s3-subpath).
