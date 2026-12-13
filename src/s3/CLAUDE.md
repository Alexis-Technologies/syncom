# src/s3/CLAUDE.md — The blobs store over S3

A store for the attachments' bytes in a bucket, asked through the application's own AWS SDK v3 client. The contract of a blobs store and the wrapper that puts one under an engine are in [src/blobs/CLAUDE.md](../blobs/CLAUDE.md); what holds for the whole repository is in [CLAUDE.md](../../CLAUDE.md).

## Layout

```
src/s3/s3.js              @alexify/syncom/s3 — s3Blobs({ client, sdk, bucket, prefix, input, maxBytes, partSize, concurrency }): the
                          options checked, one command a call through client.send, a blob absent as null/false, a list read page by
                          page; the stream members — size (a HEAD), read (one GetObject, ranged), write (./session.js), collect —
                          and remove(path), a thousand keys a request, the uploads on their way aborted; `presign` where a
                          presigner was given, `publication` where a `publicUrl` was — requires store.js, session.js,
                          presign.js, publication.js, failure.js, blobs/door.js, argument-errors.js only
src/s3/presign.js         the keyspace's `presign`: put (a URL for one PutObject held to the blob's length and SHA-256 as signed
                          headers, and the headers the uploader must send), get (a URL that says what the response is), check
                          (the size and the SHA-256 the service kept) — requires store.js, failure.js only
src/s3/publication.js     the keyspace's `publication` (`publicUrl`): a copy of a blob under public/ that says what a browser needs
                          (one CopyObject, the metadata replaced), its URL, whether it is there (remembered a while), its
                          removal, the list — requires store.js only
src/s3/session.js         a write session: the bytes copied into a part's buffer, a stream that fills none one PutObject at the
                          commit, one that does a multipart upload with `concurrency` parts on their way — at the blob's key where
                          the digest is known, under uploads/ and copied where it is not; nothing left of an abort or a failed
                          commit; COMMIT_WITHIN, COLLECT_AFTER, timeOf — requires store.js, random.js, errors.js only
src/s3/store.js           what the store is whoever asks the service: pathKey, keyspaceOf, uploadsOf and publishedOf (the layout of the keys),
                          bytesOf (a body read whole within a bound, in each form a client hands one over), chunksOver (a body as
                          the chunks of a stream read, let go of by its iterator's return), and the words the service is read by, once
                          (BINARY, isNoSuchKey, isNotFound) — no requires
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
- **The layout of the keys is a stored format, version 1.** `<prefix>blobs/<pathKey>/<digest>`, and
  `<prefix>uploads/<pathKey>/<session id>` for a stream on its way whose digest is not known. `pathKey` keeps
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
  has no body to say why, so its 404 is `false` whatever name the client gives it — and an absent BUCKET reads as an
  absent blob there, while a read and a write of it fail loudly. Whatever else is refused is `storeFailed`:
  `ALX_ERR_BLOB_STORE_FAILED` with the SDK error's `name` as `reason`, its status, what was asked and the error as
  `cause`. Nothing of the request — no header, no credential, no signed URL — goes into the message or a field. MANY
  objects go a thousand keys a request (`removedKeys`: DeleteObjects, `Quiet`) — a keyspace's `removeMany`, which a
  sweep calls, and `remove(path)` — where a request a key was 3 s for 500 blobs 5 ms away; there the request may go
  and a key of it not (`Errors`): the first such key is the failure of the whole, its `Code` the `reason`.
  `removeMany` removes the blobs ALONE, never a copy (src/blobs/store.js): `remove(digest)` is what takes a blob's
  copies with it.
- **A whole read is bounded twice.** By the `ContentLength` the service announces, before a byte is read, and by the
  bytes as they come (`bytesOf`, which lets go of the body past the bound): what lies under a digest's key need not
  be what a database put there, and an announced length is the service's word. Past the cap it is the door's own
  `ALX_ERR_BLOB_TOO_LARGE`.
- **The store checks no key and no blob.** The wrapper is the door (src/blobs/engine.js): it hands this store digests
  and `Uint8Array`s within the cap, and filters the list to digests — so `list()` here answers every name under the
  keyspace as it is, and `remove(path)` removes every object under it, a database's blob or not.
- **A stream is a multipart upload, and where it lands depends on when its digest is known.** `write({ digest })` —
  a peer's upload, a fetch, a copy between engines — goes to the blob's OWN key: an upload shows nothing to a read,
  a HEAD or a list until it is completed (probed against a real S3 API), which is the contract's "nothing of a
  session before its commit" for free. `write()` with no digest — a local put of a stream, hashed as it goes by —
  goes to `<prefix>uploads/<pathKey>/<session id>`, a SIBLING of the blobs' keyspace and never inside it, and the
  completed object is carried under its digest by ONE CopyObject and removed (a copy that fails takes the upload's
  object with it; a removal that fails after the copy is no failure of the commit — the blob is there, and the
  object is `collect`'s). One CopyObject copies 5 GiB, which is why `maxBytes` is 5 GiB at most; UploadPartCopy is
  not written. A stream that never fills a part is one PutObject at the commit, under its digest whichever way. The
  store hashes NOTHING and passes no checksum of the digest: under the at-rest wrapper it is handed ciphertext.
- **A session does not keep its reader waiting for the bucket.** A chunk is copied into the part's buffer (it is the
  writer's again once `write` resolved — the buffer of a stream whose length nobody said begins at 64 KiB and
  doubles up to a part, a part's worth from the second part on) and a part is SENT the moment it is full, in the
  background: `write` resolves at once while fewer than `concurrency` parts are on their way and waits for one of
  them (`Promise.race(flying)`) only when every slot is taken. A reader that stands still loses its stream (wrpc's
  `streamIdleTimeout`), so a hub may be slower to store than to read by `concurrency` parts and no more. A send
  never rejects: what fails is kept as the session's failure and thrown by the next `write` or by the commit. What
  a session holds is `(concurrency + 1) * partSize`.
- **Nothing of a session that did not commit is left: its abort sees to it, and the door calls it.** `drop` waits
  for the parts on their way, then aborts the upload — `NoSuchUpload` is as gone as asked. The door of sessions
  (`sessionDoor`, src/blobs/bounds.js, which the wrapper lays over a store's every session) aborts a session whose
  commit FAILED, once: so a commit here only fails — a part refused, `CompleteMultipartUpload` or the copy refused,
  later than `COMMIT_WITHIN` (`ALX_ERR_BLOB_SESSION_EXPIRED`) — and cleans nothing up itself (it did, and the
  upload was aborted twice). The same door spares the session its other checks — a chunk a Uint8Array, the bytes
  within `maxBytes`, a commit under the digest the session was opened for (an ArgumentError otherwise: the bytes
  lie at that digest's key already), no write after the end — and none of them is repeated here.
- **`collect` judges an upload by the service's clock and what it left by its id's.** The uploads on their way under
  BOTH prefixes (`ListMultipartUploads`, by `KeyMarker` and `UploadIdMarker`) are aborted where `Initiated` is older
  than asked — never under `COMMIT_WITHIN` — and an object left under `uploads/` is removed by the time in its key
  (`timeOf`). `remove(path)` takes both keyspaces and every upload on its way to either, whatever its age.
  `COMMIT_WITHIN`, `COLLECT_AFTER` and the id's shape are src/blobs/chunked.js's, KEPT HERE A SECOND TIME so the
  store's bundle carries no engine's keyspace (a module of their own cost every engine's bundle about 100 B,
  measured): tests/s3.test.js holds the two equal.
- **A read is one GetObject, and a body is a connection.** Whole, the size is the answer's `ContentLength`; ranged
  (`Range: bytes=<start>-<end − 1>`), the total of its `ContentRange`. A HEAD asks for the size apart in three
  cases only: a range of no bytes (no GetObject at all), a range that begins at the blob's end or past it — S3
  answers `InvalidRange` (416), for any range of an empty object too — and an answer that does not say it (a
  browser shows `Content-Length` and not `Content-Range` unless the bucket's CORS exposes it); in the last the body
  is believed to be the range only where its own length is the range's, `storeFailed(…, 'response')` otherwise, a
  service that ignored the range being the alternative. The chunks are `chunksOver(body)`: an iterable with a REAL
  `return()` that cancels the body even where nothing was read of it — a generator's `return()` before its first
  `next()` runs no `finally` — and with ONE iterator, whoever asks for it and however often, so that the holder of
  a reading lets go of it whether or not somebody else read it (src/blobs/CLAUDE.md, `letGo`): a reader that
  leaves early (`for await … break`), `db.attachments.stream()` on a size mismatch, a host that refuses after it
  opened the reading and a dialer whose probe was answered `have` all rely on it.
- **A URL is signed by the application's presigner, and a PUT is held to its body by HEADERS.** `presigner` is
  `getSignedUrl` of `@aws-sdk/s3-request-presigner`, handed in as the client is: nothing under `src/` signs. The
  presigner moves every `x-amz-*` header into the query unless told not to, and a checksum in the query is a note the
  service does not hold the body to — a PUT of OTHER bytes was taken with 200 (probed against a real S3 API,
  2026-12-12). So `presign.put` signs with `unhoistableHeaders: { x-amz-checksum-sha256 }` and `signableHeaders: {
content-type }` (the presigner leaves the type unsigned by default), and REFUSES a URL whose `X-Amz-SignedHeaders`
  lacks the length, the checksum or the TYPE: an older presigner, one that ignores `signableHeaders`, or one that is
  none, must not make this store hand out a URL that takes any body — or any type: unsigned, the uploader says its
  own, and the blob's object, an octet-stream by this store's word, is `text/html` for whoever is handed a URL to it
  (it refused the first two alone once). Held in headers: other bytes are `BadDigest` (400), another length, checksum
  or type no signature (403). The uploader has to send every signed header as it was signed, so the answer carries
  them: the type and the checksum, which this module knows, and whatever of `input` the service takes as a header
  alone — the presigner never moves `x-amz-server-side-encryption*` — read off the command through its own middleware
  stack (`build` step: the request as the client's serializer wrote it), never by a table of the SDK's names kept
  here; a signed header nobody can tell the uploader is a refusal too. Those values reach whoever uploads: a KMS key's
  id among them. The digest goes as the checksum because a presigned upload is PLAIN bytes — which is why
  `atRest(store)` hands on no `presign`. `check` asks a HEAD with `ChecksumMode: 'ENABLED'` and answers the SHA-256
  only where it is of the whole object (not `COMPOSITE`, 44 characters of base64): a multipart upload has none. What a
  check FOUND is remembered (`checked`, the keyspace's Map: `CHECKED_FOR`, `MAX_CHECKED`, as `publication.seen` is) —
  a link asked for was a HEAD every time, a hundred links a hundred — and forgotten with the blob (`remove`,
  `removeMany` in `blobsUnder`); nothing is remembered of an absent blob. Two things keep that honest: `{ fresh: true
}` asks the service whatever is remembered — src/sync/blobs/host.js `uploaded` does, since a peer's word that its
  bytes went to a URL is held to what lies there NOW (a `done` answered `have` from memory would be an upload lost) —
  and what another process removed is taken to be there until the time is up, a link to it the bucket's own 404: say
  so where a link is promised.
- **A public blob is a COPY, and the blob's own object is never opened.** `publicUrl` gives the keyspace `publication`
  (src/s3/publication.js): `<prefix>public/<pathKey>/<digest>` for bytes to download that say nothing else,
  `…/<digest>.<variant>` for a copy that says a type or an encoding (the owner's decision of 2026-12-13: the variant
  in the key — a dot is in no digest) — a third sibling of `blobs/` and `uploads/` (`publishedOf`), in the store's
  bucket or in `publicBucket` — so what an operator makes public is that prefix ALONE, by a policy syncom never
  writes, and turning the option on opens nothing a database already keeps (probed against a real S3 API, 2026-12-12:
  with a policy on `*/public/*` an anonymous GET of a copy is 200 and of the blob's own key 403). The copy is one
  CopyObject with `MetadataDirective: 'REPLACE'` — without the directive a copy keeps its source's metadata and the
  type given is ignored (probed) — and says what the DOOR decided (`publicationDoor` of src/blobs/engine.js:
  `responseOf` of the register's words, and the variant of them — this store is handed `{ type, encoding?,
disposition?, variant }` and resolves nothing of a register itself; it had its own copy of the rule once, and took
  an `encoding` as it came): the type where it may be shown, bytes to download otherwise; the encoding; a year of
  immutable cache. The store only WIDENS: a type of `publicTypes`, the operator's own word, is shown though the door
  said download. A copy says what it says for a year, so one copy a digest said whatever the first register that asked
  for it said — two records naming the same bytes as two types, or a peer's register deciding what a reader of
  another's was served; a copy a variant is each register's own. An absent blob is `null` (`NoSuchKey` on the copy),
  never a failure. `published` remembers a copy seen or made, by its name, for `PUBLISHED_FOR` (five minutes,
  `MAX_REMEMBERED` copies, all forgotten past the bound): a page that asks a hundred URLs is not a hundred HEADs, and
  a copy another process took away is found gone within minutes — do not make it longer without a way to forget.
  `remove(digest)` takes EVERY copy of the blob before the blob (`unpublishAll`: the names that begin with the digest,
  listed — a copy with no blob behind it would be read for ever), `list()` answers `{ digest, variant }` by where the
  first dot stands (what is no copy's name is told apart at the door), `remove(path)` every copy of the path — objects
  alone: no multipart upload ever goes to `public/`, so a public bucket needs no `s3:ListBucketMultipartUploads`.
  Without `publicUrl` the other three options are refused, never ignored: a `publicAccess: 'marked'` that did nothing
  would be read as a promise.
- **The fake SDK is held to the real one.** `tests/utils/fake-aws-sdk.js` answers in the SDK's shapes and
  `NotImplemented` for a command it does not know: a command the store adds is added there first. What the fake
  says of the SDK is an assumption until `tests/s3.service.test.js` runs the same suite through the real client
  against an S3 API.
