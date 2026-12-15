---
title: Attachment store
description: Keep the bytes of attachments in a store of their own with blobsEngine(), so records stay in the engine and files go to a bucket, a directory or a store you write.
---

# Attachment store

Every engine keeps the bytes of [attachments](./attachments) next to the records: files under the database's
directory, rows in SQLite, an object store in IndexedDB, documents in MongoDB. `blobsEngine()` from
`@alexify/syncom/blobs` moves those bytes, and nothing else, to a store of their own. The records, the log and the
catalog stay in the engine you chose, and the files go where files belong: an [S3 bucket](./attachments-s3), a
disk with more room, a store you write.

Choose it when the files would outgrow the database (its backups, its volume, its replication), or when they
should have a storage class, a lifecycle rule or a bill of their own.

<div class="sc-steps">

### Wrap the engine

`blobsEngine(engine, store)` answers an engine. Give it to `createDatabase()` where you gave the engine before:

<<< @/examples/attachments-store.mjs#wrap

`memoryBlobs()` is a store in memory that ships with the subpath. It stands in for a real store on this page, and
it is what a test uses.

### Use attachments as before

<<< @/examples/attachments-store.mjs#put

The API does not change. The attachment's entry on the record (`_attachments`) is a field in the engine and syncs
like any field; the bytes are in the store under their digest.

</div>

## What reaches the store

Everything that touches an attachment's bytes goes through the wrapper, not only the plugin's `put()` and `get()`.
A server that [hosts other nodes](./replication-server) keeps a device's upload in the store and serves a download
from it. `sweep()` lists and removes there. [Encryption at rest](./encryption), a read-only open, an engine
[served from a worker](./storage-remote) and `copyEngine()` reach it the same way.

So only the node that opens with the wrapper knows about the store. A phone that syncs with a server keeps its own
attachments in its own engine, sends the bytes up with a push and asks for them on a read, as before; where the
server keeps them is the server's business.

## Write a store of your own

A store is an object with a `name`, an `open(path)` and a `remove(path)`. This one keeps each database's blobs in
a folder, one file per blob:

<<< @/examples/attachments-store.mjs#own

`open(path)` answers the blobs of one database: `get`, `has`, `list`, `put` and `remove`, each by digest. Three
rules hold for every store.

Each path is a keyspace of its own. `sweep()` removes whatever the list shows and no record names, and dropping a
database removes everything under its path, so a store that mixed two databases would let one delete the other's
files.

A blob is there whole or not there. Another reader may ask for a digest while its bytes are being written, which
is why the example writes beside the name and renames. And absent is an answer, not a failure: `get()` resolves to
`null` and `has()` to `false` for a digest the store does not hold, and anything else that goes wrong rejects. A
node asks its peers for bytes it does not hold, so a store that answered `null` for a disk error would hide the
error behind a download.

The wrapper does the checking, so the store does not have to. A key that is not a SHA-256 digest and a blob that is
not a `Uint8Array` within the cap never reach the store, and `list()` is filtered to digests and sorted before
anyone reads it. A stray file in the folder is neither listed nor swept:

<<< @/examples/attachments-store.mjs#use

A store has no `capabilities` member. That is how syncom tells a store from an engine, and it refuses an engine
where the store goes.

## Encrypt the bytes in the store

`atRest()` over the engine seals what the engine holds, and the store is not the engine's. Wrap the store too, or
its bytes are in the clear:

<<< @/examples/attachments-store.mjs#sealed

The two keys can be the same or different. A sealed blob is a little longer than the original (16 bytes per
mebibyte and 60 for its key) and still named by the digest of the original, so a store never checks bytes against
their name. Where the store streams, the sealed one does too: a large attachment is encrypted a mebibyte at a time
on its way in and decrypted the same way on its way out. To change the key later,
`rotateAtRest()` takes a `wrap` function that puts the store back around each side of the copy; the
[reference](../reference/api#engines-and-backends) has its shape.

## Remove a database

<<< @/examples/attachments-store.mjs#drop

Drop through the engine the database was opened with. The wrapper removes the store's blobs first and the engine's
database after, so a drop cut short can be run again. A drop through the bare engine leaves the files in the store.

## Limitations

- **A store with these five functions takes 64 MiB per attachment**, whatever it could hold: a blob is in memory
  whole on its way in and out. A store that also has the [stream members](../reference/engines#the-stream-members),
  as `memoryBlobs()` and [the S3 store](./attachments-s3#store-large-files) do, takes a
  [stream](./attachments#attach-a-large-file) a part at a time, as large as it says it takes.
- **Wrapping moves nothing.** The wrapper never reads the engine's own blob store. Attachments stored before you
  wrapped the engine stay there, unread; to move them, copy the database into a wrapped engine with `copyEngine()`
  ([storage migration](./migration-storage)).
- **A store separates databases by path alone.** Two databases that open the same `path` through one store, such
  as staging and production over different servers but one bucket, share their files, and a sweep of either removes
  what only the other names. Give each a store, or a prefix, of its own.
- **Sweep from one instance.** As without a store, a `put()` on another instance of the same database is not
  visible to a sweep here; see [Attachments](./attachments#remove-an-attachment-and-free-the-space).

The contract of a store is in the [engines reference](../reference/engines#a-store-of-their-own), and the exports of
the subpath in the [API reference](../reference/api#blobs-subpath).
