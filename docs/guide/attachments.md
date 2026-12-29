---
title: Attachments
description: Store files next to a record by their SHA-256, sync their names with the record, upload the bytes with a push and fetch them only when a node reads them.
---

# Attachments

A record is JSON. A screenshot on a bug report, a PDF on an invoice or a recording on a note is bytes, and bytes
do not belong in JSON. The `attachments` plugin keeps them beside the record: the bytes go into the engine's blob
store under their SHA-256 digest, and the record gets a field that names them. The field syncs like any other
field. The bytes travel apart from it: up to a host with the push that names them, and down to a node the first
time that node reads the attachment.

## Add the plugin

The plugin is not part of `@alexify/syncom/all`, so add it yourself:

<<< @/examples/attachments.mjs#open

Every engine that ships with syncom has a blob store: memory, files, IndexedDB, SQLite and MongoDB. An engine
without one is refused when the database opens.

The bytes do not have to live in the engine. An [attachment store](./attachments-store) keeps them somewhere of
their own while the records stay where they are, and [Attachments in S3](./attachments-s3) is that store over a
bucket. Nothing on this page changes with one.

## Attach bytes to a record

`put(sid, name, bytes, { type })` stores the bytes and names them on the record whose sid (the record's id) you give:

<<< @/examples/attachments.mjs#put

The bytes can be a `Uint8Array`, an `ArrayBuffer` or a string (stored as UTF-8). The name is up to 128 letters,
digits, `.`, `_`, `@` and `-`, and putting under a name that exists replaces what it names. The record must
exist; `put()` on a sid that names no record rejects with `ALX_ERR_NOT_FOUND`.

## Read them back

<<< @/examples/attachments.mjs#read

The attachment is a field of the record, `_attachments`, holding a small entry per name: the digest, the media
type and the length. That entry is an ordinary [field](./fields): it is in the record you read, it syncs to
other nodes, it shows up in [history and versions](./versions), and [undo](./undo) takes it back. A schema that
validates the record lets `_attachments` through.

A string goes in as UTF-8 and comes back as bytes; decode it yourself:

<<< @/examples/attachments.mjs#text

`get()` resolves to `null` for a name the record does not have. `list(sid)` returns every attachment of the
record, and `has(sid, name)` tells you whether this node holds the bytes right now (more on that below).

## Attach a large file

`put()` with bytes in hand and `get()` hold the whole attachment in memory. That suits a screenshot and not a
recording. For a large file, hand `put()` the file as a stream:

<<< @/examples/attachments-stream.mjs#open

<<< @/examples/attachments-stream.mjs#put

The source can be a `Blob` or a `File` (what a file input gives you), a `ReadableStream` (the body of a `fetch`
response), a Node.js `Readable` (a file, the request of an upload) or any iterable of `Uint8Array` chunks. Each
chunk is hashed and written to the blob store as it arrives, so memory holds a chunk at a time, and the entry is
written to the record once the last chunk is stored. `onProgress` is called at most once per mebibyte and once
more at the end; `size` in it is the total where the source knows it, as a `Blob` does.

Read a large attachment the same way, with `stream()`:

<<< @/examples/attachments-stream.mjs#read

`bytes` is an async iterable of chunks read from the store one part at a time. `start` and `end` cut a range out
of the attachment, which is what an HTTP `Range` request or a video player's seek needs:

<<< @/examples/attachments-stream.mjs#range

An `AbortSignal` stops either direction. A `put()` that does not finish, because it was cancelled or its source
failed, keeps nothing: no bytes in the store and no entry on the record.

<<< @/examples/attachments-stream.mjs#cancel

The example opens the [SQLite engine](./storage-sqlite) because it keeps a blob in parts and so takes a stream of
any size up to its [limit](#limits). A stream works over every engine; how large it may be depends on the engine.

## Fetch the bytes from a peer on demand

Here the server attaches a file and the phone syncs:

<FigAttachments />

<<< @/examples/attachments.mjs#peers

The name arrives with the record; the bytes stay on the server until the phone reads them. Then `get()` asks the
peers the phone is connected to, checks that what comes back hashes to the digest (a peer that answers other bytes
is not believed, and the next peer is asked), stores the bytes and returns them. The next read is local. A phone
that syncs a thousand records with photos downloads the photos it opens, not a thousand.

A host hands out bytes only to a peer that may read a record naming them: the record must be live and in the
peer's [scopes](./partial-sync). A peer that knows a digest but cannot read a record holding it gets nothing.

When no peer can be reached, or none has the bytes, `get()` rejects with `ALX_ERR_BLOB_NOT_FOUND`. Pass `{ fetch: false }`
to read only what this node holds:

<<< @/examples/attachments.mjs#offline

## Attach on a node that dials a server

Bytes go up with a push. When a node pushes the op that names an attachment and the host takes it, the node
uploads the bytes to that host too, asking first whether the host holds them so they cross once. Here a laptop and
a phone both dial a server; the laptop attaches a sketch and the phone reads it from the server:

<<< @/examples/attachments.mjs#hub

`createMesh` from `@alexify/syncom/testing` wires the three nodes in one process; an app dials a real
[server](./replication-server) the same way. The host takes the bytes only for a live record in the node's [scopes](./partial-sync) that names them under that
name, and only if they hash to the digest. A hub that relays the entry before the bytes reach it uploads them to
its own host once they arrive, so a chain of hubs carries them as well. An upload the host refuses (past
`limits.bytesPerBlob`, say) is reported on the manager's `error` event as `ALX_ERR_BLOB_UPLOAD_FAILED` and never fails the
push; one that failed on the way is tried again once it has waited — a second at first, doubling up to a minute —
when the link next shows life (a page from the host, an edit to send) or when you call `sync()`. Until then the
node is not in sync with that host: `awaitInSync()` waits, and `peers()` lists what is owed under `uploads`.

### Finish an upload after a restart

What a node still has to upload is saved with its database. If the app quits after the server took the record but
before the bytes went up, the next start uploads them as soon as it connects, without a new write:

<<< @/examples/attachments.mjs#restart

`MemoryLink` from `@alexify/syncom/testing` stands in for a slow connection here, and one `memoryEngine()` for the
tablet's disk; an app opens the same `path` over its real engine. An upload the host refused is not kept: a
restart does not ask again.

## Limit what a server accepts

A server decides what its clients may attach with two things it already has: the
[write rule](./replication-server#decide-what-a-node-may-write) of its unit and the unit's limits. An attachment's
entry is a field of the record, so the rule sees it like any other write:

<<< @/examples/attachments-rules.mjs#rule

The rule is handed the record as the write would leave it, with every path a field of its own: an entry is the
field `_attachments/<name>`, or one value of `_attachments` where a client wrote the whole field at once. Reading
the record rather than the op covers both, and every kind of write. It also means the rule holds for what the
record already carries, so loosen it for files the server attaches itself.

The rule refuses the entry, and `limits.bytesPerBlob` bounds the bytes of any one upload. A server takes bytes only
for an entry a record of its own names, so bytes whose entry was refused are refused as well. The client hears
the refusal and is set back to what the server holds:

<<< @/examples/attachments-rules.mjs#refused

`type` and `length` in an entry are what the client says they are. The server checks the bytes against the digest
and the limit; it does not look inside a file to see whether a `.png` is an image. Do that in your own code
where it matters, on the bytes the server holds.

## How the bytes travel

Over a connection that carries binary streams, the bytes cross as bytes. That is every
[wrpc](./replication-websocket) transport except Server-Sent Events: a WebSocket, WebTransport, a
[WebRTC](./replication-webrtc) data channel, a worker port. An upload and a download are each a stream of 64 KiB
chunks, and a chunk is written only when the connection has taken the one before, so a slow peer slows the sender
instead of filling its memory. Nothing is base64-encoded, and no single message holds the file: a server that
refuses messages past 16 MiB still takes a 64 MiB attachment. When the host refuses an upload, or already holds
the bytes, it lets go of the stream and the sender stops; the pieces, the pacing and the stop are wrpc's (3.1 or
later, on both ends).

Over a text-only link the bytes travel as base64 inside one call, a third larger, so only an attachment of 4 MiB
at most travels that way. See [Limits](#limits). You choose neither form: the node and the host settle it per
connection.

Where the host keeps its attachments in a bucket, it passes an upload on to the bucket while the bytes arrive, a
part at a time, and never holds the file:
[How an upload passes through the server](./attachments-s3#how-an-upload-passes-through-the-server) shows the loop.
The bytes need not cross the connection at all either: the host can sign a URL and the node sends or fetches them
there. That is off by default; see
[Send the bytes straight to the bucket](./attachments-s3#send-the-bytes-straight-to-the-bucket).

## Give a browser a link to an attachment

`db.attachments.url(sid, name, { expires })` answers `{ url, expires, public }`: a URL an `<img>`, a `<video>` or a
download link can use, good for `expires` seconds. It needs someone who can sign one, which is a blob store that
signs URLs on this node or on a server it dials. Today that is [the S3 store](./attachments-s3#hand-out-a-link-to-an-attachment),
where the page shows it. On any other store `url()` rejects with `ALX_ERR_BLOB_URL_UNAVAILABLE`; read the bytes with
`get()` or `stream()` and hand the browser an object URL instead.

An attachment can also be public: `put(sid, name, bytes, { access: 'public' })`, or `publish(sid, name)` later, marks
it, and over a store that publishes `url()` then answers a URL that does not end and needs no signature. See
[Make an attachment public](./attachments-s3#make-an-attachment-public). On a store that does not publish the mark
is kept on the record and changes nothing.

## Remove an attachment and free the space

`remove(sid, name)` takes the name off the record, and that removal syncs. The bytes stay in the blob store,
because another name or another record may hold the same digest: the same file attached twice is stored once.
`sweep()` frees what nothing names any more:

<<< @/examples/attachments.mjs#remove

A sweep keeps every blob that a live record names, that a [version tag](./versions) still names (pass
`{ tags: false }` to ignore tags), or that was attached while the sweep ran, by a `put()`, by a peer, or by restoring an
older version; it removes
the rest. `{ dryRun: true }` counts without removing. Deleting or purging a record leaves its bytes for the next sweep as well. Run a sweep
from time to time, for example next to [cleanup](./cleanup). A sweep also clears what a stream left in the store
when the process died halfway through it, once that is a day old.

When `tags.json`, the list of your tags, cannot be read, a sweep cannot tell which files only a tag still names. It
rejects with `ALX_ERR_CORRUPT` and removes nothing until you repair the file, or until you say with `{ tags: false }`
that you can do without the tags.

The log is not part of the sweep. If you restore an old version of a record whose bytes were swept, a read fetches
them from a peer that still holds them, or rejects with `ALX_ERR_BLOB_NOT_FOUND`. In a browser with several tabs open
(the [leader election](./leader-election) setup), sweep from the tab that leads while the others are not attaching
files: a sweep on a follower is refused with `ALX_ERR_READ_ONLY`, and a put in progress on another tab is not visible to it.

## Compress the stored bytes

<<< @/examples/attachments.mjs#compression

With `compression: 'gzip'` or `'deflate'`, bytes are compressed with `CompressionStream` before they are stored.
The digest is the digest of the stored bytes, the entry says `encoding: 'gzip'`, and `length` stays the length
before compression. A node without the option reads what a node with it wrote, because the entry says how to
inflate it. A stream is compressed on its way into the store and inflated on its way out, a chunk at a time.
Compression pays off for text, CSV and JSON; images and video are compressed already.

## Limits

Bytes you hand to `put()` whole are at most 64 MiB, and so is what `get()` returns; a larger `put()` is refused
with `ALX_ERR_BLOB_TOO_LARGE` before anything is stored, and `get()` of a larger attachment rejects the same way:
read it with `stream()`. A [stream](#attach-a-large-file) is as large as the blob store takes for one blob. The
memory, IndexedDB, SQLite and MongoDB engines keep a blob in parts and take 5 GiB; the 16 MiB limit of a MongoDB
document is not a bound there. [The S3 store](./attachments-s3#store-large-files) takes 5 GiB as well, as a
multipart upload. The files engine keeps each blob as one file and takes 64 MiB, and so does an attachment
[store](./attachments-store) that keeps a blob whole. A stream past the limit is refused with
`ALX_ERR_BLOB_TOO_LARGE` and keeps nothing.

In a browser the digest of a stream is computed in JavaScript on the page's thread, in slices that let the page
keep painting. V8 on an Apple-silicon laptop hashed about 200 MiB per second when this was measured, so a
gigabyte takes seconds, not a blink.

An
[encrypted](./encryption) record takes no attachments (`put()` rejects with `ALX_ERR_ENCRYPTED`): the blob store holds
bytes in the clear, which the record's key does not cover. To encrypt the bytes on disk, wrap the engine in
encryption at rest, which seals blobs as it seals records.

The bytes never come down ahead of a read. A node that must work offline with every file has to read each
attachment once while it is online.

Over a text-only transport, such as wrpc's Server-Sent Events, an attachment has to fit in one message as base64,
and syncom sends at most 4 MiB that way in either direction: one message of the whole file would sit in memory as
text and again as bytes on both ends. A larger attachment travels over a stream alone, so dial over a WebSocket
when attachments may be larger. Until then a larger upload waits in the queue, and the `error` event reports it once
per connection as `ALX_ERR_BLOB_UPLOAD_FAILED` with `retry: true` and the cause `ALX_ERR_STREAMS_UNSUPPORTED`. Over a stream neither side holds an attachment whole on its way: a host reads and
writes its store a part at a time, where the store keeps blobs in parts (every engine but the files engine).
`limits.bytesPerBlob` on the [unit](./replication-server) sets what a host accepts for one upload, 64 MiB unless
you say otherwise: raise it on a server that should take larger files from its peers. A node that reads an
attachment larger than its own store takes gets `ALX_ERR_BLOB_TOO_LARGE`; the entry stays on the record.

They go up only with the push of the entry that names them, from a node that holds them. What a node still has
to upload is saved with its database, 1,024 attachments per host at most. Past that the oldest is dropped; a read
on the host then fetches those bytes from a peer the host dials, or rejects with `ALX_ERR_BLOB_NOT_FOUND`. A
[JSON export](./import-export#bring-the-attachments-along) carries the `_attachments` entries; `exportBlobs()` hands
out the bytes beside it.

Behind a load balancer with several hubs over one database and a [shared log](./replication-nats), a node may be
connected to a follower. The follower forwards the push to the hub that writes and takes the bytes once that hub
has landed the record, usually a moment later. Until then it answers "not yet", and the node asks again when the
follower's feed goes quiet, then at its next push or connection, without reporting anything. The follower
remembers what it forwarded for 30 seconds and only in memory. If it restarts, or the load balancer moves the node
to another hub, and the node asks before the record has landed there, the upload is refused once
(`ALX_ERR_BLOB_UPLOAD_FAILED`, `retry: false`) and dropped; put the attachment again to send it. A hub that lost its lease
on the database takes no bytes at all and refuses the same way, for good, until it is restarted.

A peer's entry is believed only as far as it is a valid entry. A digest that is not 64 lowercase hex characters, or
a length that is not a count of bytes, makes `get()`, `stream()` and `has()` reject with `ALX_ERR_ATTACHMENT_INVALID`,
and bytes that do not match the entry's length reject with `ALX_ERR_BLOB_MISMATCH`. A stream checks as it goes: a
compressed attachment that inflates past the entry's length stops there, in the middle of the read.

## Coming from RxDB

RxDB stores attachments per document and needs `attachments: {}` in the collection's schema. In syncom any record
can carry attachments, the same bytes are stored once whoever names them, and replication moves the names at once
and the bytes apart: up to a host with a push, down to a node when it reads them. RxDB's replication carries
attachment data with the document on the protocols that support it.

::: code-group

<<< @/examples/attachments.mjs#put [syncom]

<<< @/examples/rxdb/attachments.mjs#put [RxDB]

:::

<FromRxdb page="rx-attachment" :rows="['attachments', 'replAttachments', 'compression', 'encAttachments']" />

Every method and its options are in the [reference](../reference/api#attachments-subpath).
