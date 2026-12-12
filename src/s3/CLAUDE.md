# src/s3/CLAUDE.md — The blobs store over S3

A store for the attachments' bytes in a bucket, asked through the application's own AWS SDK v3 client. The contract of a blobs store and the wrapper that puts one under an engine are in [src/blobs/CLAUDE.md](../blobs/CLAUDE.md); what holds for the whole repository is in [CLAUDE.md](../../CLAUDE.md).

## Layout

```
src/s3/s3.js              @alexify/syncom/s3 — s3Blobs({ client, sdk, bucket, prefix, input }): the options checked, one command
                          a call through client.send, a blob absent as null/false, a list read page by page, remove(path) eight
                          objects at a time — requires store.js, failure.js, blobs/door.js, argument-errors.js only
src/s3/store.js           what the store is whoever asks the service: pathKey and keyspaceOf (the layout of the keys), bytesOf (a
                          body read whole within a bound, in each form a client hands one over) — no requires
src/s3/failure.js         storeFailed: the one construction of ALX_ERR_BLOB_STORE_FAILED — requires errors.js only
```

## Rules

- **The SDK is the application's, handed in — and it is the only way to the service.** `client` is an `S3Client` and
  `sdk` the `@aws-sdk/client-s3` module (or an object with the command classes of `COMMANDS`; each is checked when the
  store is made), as `mongoEngine({ client })` takes the MongoDB driver: nothing under `src/` requires the SDK. There
  is NO signer and NO HTTP of syncom's own, by the user's decision (2026-12-12): a credential, a region, an
  endpoint, a retry, a timeout and the request handler are the client's, set where it was made, so the store has no
  option for any of them and never retries. An S3-compatible service is the client's `endpoint`. The SDK is
  Apache-2.0: read as a specification, never copied.
- **The layout of the keys is a stored format, version 1.** `<prefix>blobs/<pathKey>/<digest>`. `pathKey` keeps
  letters, digits and `-` and writes every other byte of the path's UTF-8 as `_XX`: injective, with no `/` — so the
  keyspace of `a` is never a prefix of the one of `a/b`, which a list and `remove(path)` rely on — and with no `.`,
  which a URL library folds. The kind (`blobs/`) comes first, so one lifecycle rule or one bucket policy names every
  database's blobs under a prefix; what a later kind needs (an upload in flight, a published copy) is a sibling of
  it, never inside a path's keyspace. A key is at most 1024 bytes: a path that leaves no room for a digest is
  refused at `open`, before any request.
- **An object is the stored bytes and nothing else.** `ContentType: application/octet-stream`, never a
  `ContentEncoding`: the SDK's handler in a browser reads through `fetch`, which inflates what says it is deflated,
  and a blob's digest is of its STORED bytes (the attachments plugin compresses before it hashes). The store's own
  fields are laid over `input`, which therefore names neither the bucket, the key, the body nor the type.
- **Absent is an answer; everything else the service refuses is one error.** A read's `NoSuchKey` is `null`; a HEAD
  has no body to say why, so its 404 is `false` whatever name the client gives it — and an absent BUCKET reads as
  an absent blob there, while a read and a write of it fail loudly. Whatever else is refused is `storeFailed`:
  `ALX_ERR_BLOB_STORE_FAILED` with the SDK error's `name` as `reason`, its status, what was asked and the error as
  `cause`. Nothing of the request — no header, no credential, no signed URL — goes into the message or a field.
- **A whole read is bounded twice.** By the `ContentLength` the service announces, before a byte is read, and by the
  bytes as they come (`bytesOf`, which lets go of the body past the bound): what lies under a digest's key need not
  be what a database put there, and an announced length is the service's word. Past the cap it is the door's own
  `ALX_ERR_BLOB_TOO_LARGE`.
- **The store checks no key and no blob.** The wrapper is the door (src/blobs/engine.js): it hands this store digests
  and `Uint8Array`s within the cap, and filters the list to digests — so `list()` here answers every name under the
  keyspace as it is, and `remove(path)` removes every object under it, a database's blob or not.
- **The fake SDK is held to the real one.** `tests/utils/fake-aws-sdk.js` answers in the SDK's shapes and
  `NotImplemented` for a command it does not know: a command the store adds is added there first. What the fake
  says of the SDK is an assumption until `tests/s3.service.test.js` runs the same suite through the real client
  against an S3 API.
