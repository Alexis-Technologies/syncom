# src/blobs/CLAUDE.md — A blobs store of its own

The door every blobs store stands behind, the contract of a store for the attachments' bytes and the engine wrapper that keeps a database's blobs in one. The engine contract and the rules of the core are in [src/CLAUDE.md](../CLAUDE.md); what holds for the whole repository is in [CLAUDE.md](../../CLAUDE.md).

## Layout

```
src/blobs/blobs.js        @alexify/syncom/blobs — blobsEngine, memoryBlobs, isBlobStore — requires engine.js, memory.js, store.js only
src/blobs/door.js         the door of every blobs store: MAX_BLOB_BYTES (64 MiB, the one cap on plain bytes; a store takes
                          MAX_STORED_BYTES, what the at-rest seal adds to a blob at the cap more), isDigest/checkDigest (SHA-256 as 64 lowercase hex), checkBlobBytes
                          (a Uint8Array within the cap, ALX_ERR_BLOB_TOO_LARGE past it) — the engines', attachments' and fetchBlob's;
                          apart from engine.js, which every block bundles — requires argument-errors.js only
src/blobs/store.js        the contract of a separate store — isBlobStore, checkBlobStore (a name, open(path), remove(path), and no
                          capabilities: an engine has those), checkBlobs (what open answered: the five functions) —
                          requires argument-errors.js only
src/blobs/engine.js       blobsEngine(engine, store): the engine contract with `db.blobs` the store's keyspace of the database's path
                          behind blobsDoor (the wrapper's own: a digest, a Uint8Array within the cap, the list the digests alone),
                          `capabilities.blobs` true, the engine's name kept, remove(path) the store's first —
                          requires engine.js, door.js, store.js, stream.js, bounds.js, response.js,
                          argument-errors.js only
src/blobs/memory.js       memoryBlobs(): the store in memory, heads and parts in Maps a path, the stream members over chunked.js;
                          `paths`, `size(path)` — requires chunked.js only
src/blobs/stream.js       the stream members of a keyspace (maxBytes, size, read, write, collect: all or none — hasStreams),
                          streamed(blobs): the same members over a keyspace that has the whole ones alone, letGo(chunks): a
                          reading nobody reads on, its source told so, and stoppable(signal): a signal raced with every chunk
                          asked for — requires door.js, bounds.js and argument-errors.js only
src/blobs/bounds.js       what every keyspace that streams answers with: a read's range as a slice's bounds (rangeOf), a blob
                          removed under its reader (gone), a blob past the cap (tooLarge), a session that is over (sessionOver),
                          and sessionDoor: the one door of a write session, laid over every session a keyspace makes —
                          requires door.js and errors.js only
src/blobs/chunked.js      chunkedBlobs(medium, { maxBytes }): a keyspace that streams over a medium of heads and parts (nine members) —
                          what an engine's own store is; sessions, ranges and collect written once — requires door.js, bounds.js,
                          random.js and errors.js only
src/blobs/pipe.js         keep(blobs, chunks, { digest, length, before }): a stream counted, hashed and written into a session, committed
                          only if it is what it was said to be; kept | short | long | mismatch | stalled | store, never a throw;
                          `before(digest)` awaited ahead of the commit (a put that a sweep may not overtake) — requires
                          stream.js, crypto/hasher.js and argument-errors.js only
src/blobs/response.js     responseOf(entry): what a URL to an attachment says of its response — the register's type where it is a
                          media type, its encoding, a download for all but a raster image, sound and video; variantOf(said), what
                          names a published copy beside its digest ('' or 16 hex digits of what it says), isVariant; isSeconds, the
                          one check of how long a URL may be good for (WEEK at most where nothing else is said) — no requires
src/blobs/register.js     isRegister(entry): a register as anyone may believe it — a digest, a type, a length that is a count, an
                          encoding the plugin makes, the one word of `access`; ENCODINGS, PUBLIC — the plugin's check and a sync
                          host's door; FIELD, PREFIX, isName: where a record names them; registersOf(data, found): the registers of
                          a record's data, nested or each a path — a sweep's marks and a dump's blobs — requires door.js only
src/blobs/carry.js        landBehind(db, digests, bring, land): records landed behind the bytes they name, every digest held
                          against a sweep till then; carriedFrom(db, carried): a `bring` of another open database's bytes;
                          carrying(options): the caller's signal and onProgress; carryEach: four at once between stores that stream,
                          one where either holds a blob whole, the first failure aborting the rest; attachmentsOf(db), the plugin's
                          seam — an import's, a merge move's and a branch's — requires symbols.js and argument-errors.js only
src/blobs/public.js       isPublic(publication, rule, given, onError) and copyUrl(publication, entry, onCopy, again): whether an
                          attachment is public — a rule where one is given, else the store's own — and the URL of the published
                          copy that says what the register says, laid where it is not there; the one rule of the attachments
                          plugin and of a sync host — requires register.js and response.js only
```

## Rules

- **What a published copy says, and what names it, is decided at the door — and a register is one check.**
  `publicationDoor` (engine.js) takes a register's words at `publish(digest, { type, encoding })` — a type that is no
  text, an encoding other than the two the plugin makes: an ArgumentError — and hands the store `{ type, encoding?,
disposition?, variant }`: `responseOf` (response.js, the rule a signed link follows) and `variantOf` of it. No store
  resolves a register: the S3 store did, by a copy of the rule, and laid an `encoding` of a peer's making on a copy.
  The VARIANT names the copy beside its digest — `''` for bytes to download that say nothing else, else 16 hex digits
  of the SHA-256 of type, encoding and disposition (WebCrypto, async; worked out once a wording, `MAX_VARIANTS`
  remembered) — so `url`, `published` and `unpublish` take `(digest, variant)`, `list()` answers `{ digest, variant }`
  (`copiesOf`: what is neither is left out), and a caller that has a register asks `copyUrl` (public.js), which works
  the variant out once. `publication.access` is `'all'` or `'marked'` or the keyspace is refused at its open: read as
  `'all'`, a store's slip of the word published everything. `isRegister` (register.js) is what a register is for
  EVERYONE — the attachments plugin (`#entry`, `list`, the sweep's marks) and a sync host's door (`blobHeld`): a host
  believed a register by its digest alone, so a register without a type was a TypeError in the procedure and one with
  `encoding: 'x-evil, br'` a link's `response-content-encoding`.
- **The seam is `EngineDb.blobs`, and it is the only one.** Every reader and writer of a blob goes through that member:
  the attachments plugin (`ctx.db.blobs`), the database's raw handle and the seam's `blobStore()` a sync host keeps an
  upload in (src/database.js `#rawBlobs`), the host's `blob` (`storage[DB].blobs`), the dialer's upload and
  `fetchBlob`, a follower's own handle (src/shared/shared.js `[RAW_BLOBS]`, which opens the ENGINE again), the
  read-only and at-rest wrappers, the served engine and `copyEngine`. So a store of its own is an ENGINE WRAPPER and
  nothing in the core knows of it: never an option of `createDatabase()` (the follower's handle, `copyEngine` and
  `dropDatabase` open the engine and would not see it), never an option of the attachments plugin (the sync host
  reads the engine past the plugin). A new reader of a blob reads `db.blobs` too — one that reached the medium
  another way would miss a wrapped store.
- **A keyspace is a path's alone.** `store.open(path)` answers the blobs of ONE database and `store.remove(path)`
  takes them all: `attachments.sweep()` removes whatever the list shows and no record of its database names, a
  `copyEngine` that failed removes its target (`to.remove(targetPath)`), a dropped branch its own path. A store that
  shared one keyspace between two paths would lose a database's blobs to each of those. A keyspace MAY have
  `removeMany(digests)` — handed on behind the door (`manyDoor`: every digest checked) and by the sealed keyspace —
  which a sweep calls where it is there; it takes the BLOBS ALONE, never a published copy (store.js says why). `open`
  makes no round trip — a database is opened to be probed, copied and dropped — and a store has NO `capabilities`: an
  engine has the same `name`, `open` and `remove`, and that member is what `isBlobStore` tells them apart by.
- **A keyspace may sign URLs, and the door hands that on.** `presign` — `put`, `get`, `check`, all three or an
  ArgumentError at `open` — is what a keyspace over a bucket has where its store was given a presigner
  (src/s3/CLAUDE.md); `blobsDoor` hands it on frozen, every digest checked before the store signs anything for
  it. The sealed keyspace (`atRest(store)`) does not: a URL to ciphertext is of no use to a peer, and a peer's
  plain upload would lie in the clear.
- **A keyspace may keep published copies, and the door hands that on too.** `publication` — `url`, `publish`,
  `unpublish`, `published`, `list`, all five or an ArgumentError at `open`, with `access` (`'marked'`, anything
  else read as `'all'`) — is what a keyspace over a bucket has where its store was given `publicUrl`
  (src/s3/CLAUDE.md). `publicationDoor` hands it on frozen: a digest checked before the store is asked, `url`
  included (it is a key in a URL), the list the digests alone and in order (`digestsOf`, the blobs' own filter).
  The sealed keyspace does not hand it on, and neither does `readOnlyDb`: a reader of the copies goes through
  the seam's `blobStore()` (src/attachments/CLAUDE.md).
- **The wrapper is the door.** `blobsDoor` checks every key (`checkDigest`) and every blob (`checkBlobBytes` within
  `MAX_STORED_BYTES`) before the store sees them, as each engine's own store does at its own door, and answers the
  list as the digests alone, sorted: a bucket's prefix may hold what is none of a database's, and a sweep removes
  what it is shown. A store checks nothing of this itself; a copy in and a copy out are still the store's to make
  (`tests/suites/engine.js` holds a wrapped engine to it). Where the store's keyspace streams, the door hands the
  stream members on under the same rule (`streamDoor`, `sessionDoor`): a key and a range checked before the store
  is asked, a session's chunk a Uint8Array, its bytes counted against the STORE's `maxBytes`, a digest at the
  commit, and nothing after the session is over — not even an abort, which reaches the store once. A keyspace with
  a part of the stream members is refused at `open`; one with none is handed on whole, and whoever streams asks
  `streamed()` for the view.
- **The engine keeps its name.** The core asks the files engine BY NAME — its volume's room
  (src/database.js `quota()`), a served log's seal (src/engines/remote.js), the at-rest wrapper's refusal
  (src/encryption/at-rest-engine.js) — so the wrapper answers `inner.name`, never a name of its own: files beside a
  bucket is what a Node.js server runs, and under another name it would lose all three. `blobStore` on the engine
  says there is a wrapper (and refuses a second one).
- **The store's blobs go first.** `remove(path)` is `store.remove(path)`, THEN `inner.remove(path)`: cut short, the
  database (its `node.json`) is still there and `dropDatabase` runs again; the other way round the database is
  gone, the blobs are left and nothing says so. `close()` and `destroy()` reach both, each whatever the other did,
  the first failure thrown.
- **A wrapped database names every member it hands on** — `path`, `capabilities`, the stores, `write`, `close`,
  and `fsi`, `catalog`, `changes`, `estimate`, `lock`, `mutex`, `uniques` where the engine has them — as src/readonly.js
  and the at-rest wrapper do (the at-rest wrapper keeps no `uniques`: its capabilities say false). A member added to
  the engine contract is added in all three, or a wrapped database loses it silently. The engine's own blobs store, where it has one, is left unread: what it held before the wrapper is not the wrapped
  database's, and a move is a copy (`copyEngine`: both ends through the contract).
- **A keyspace streams with all of the stream members or with none**, and `streamed(db.blobs)` is what a reader or a
  writer of a stream asks: the keyspace's own members where it has them, else the same over its whole `get` and `put`
  (a session gathers and puts at the commit, so the cap and the memory stay a whole blob's — and the cap is
  MAX_BLOB_BYTES, the one on PLAIN bytes: whoever asks for the view hands it plain bytes, and under MAX_STORED_BYTES a
  stream of 64 MiB and a byte was kept that `get` then refused to read and a hub to take). A session shows NOTHING
  until its commit — not to `has`, `list`, `read`, `size` or `get` — and an abort leaves nothing: a host serves a blob
  by `has`, and a half of one served would be bytes that hash to nothing. A read's range is a slice's bounds and never
  fails for being past the end; the size it tells is the whole blob's.
- **A session has one door, and checks nothing itself.** `sessionDoor(session, { maxBytes, digest })` (./bounds.js) is
  laid over every session a keyspace makes — `chunkedBlobs`, the view of a whole store (`streamed`), the sealed
  keyspace, and by the wrapper over a store's — and is where a session's rules are written ONCE: a chunk a Uint8Array,
  the bytes within `maxBytes`, a commit that names a digest, nothing after the end, an abort that reaches the session
  once. Two of them are promises a caller leans on. `write({ digest })` is a PROMISE, not a hint: a commit under
  another digest is an ArgumentError in every keyspace (a bucket lays the bytes at that digest's key from the first
  part; the others once committed under whatever the commit said, and code that passed over `memoryBlobs` failed over
  S3). And a commit that FAILS aborts the session — the door calls the session's `abort()`, once — so no caller aborts
  after a commit it saw reject and no session cleans up in its `commit`: the sealed session and the wrapper used to
  mark a session over first, the abort that followed did nothing, and a blob's parts lay until a `collect` a day on.
  The one thing a session keeps to itself is whether its parts may be NAMED: `chunkedBlobs` asks the medium after a
  head that failed to lay — a head that names them is a commit that stands, none and they go, a medium that cannot say
  and they stay (parts no head names are `collect`'s; a head over no parts is a blob that reads as gone).
- **A reading is opened, so whoever does not read it to its end lets go of it.** Over a bucket a reading's chunks
  are a response's body: a connection of the client's pool, held until the last chunk was read or the iterator
  returned — fifty of them left open stopped a host's every request to its store (the SDK's pool, measured). So a
  reading is asked for where its bytes are wanted and nowhere to learn a size (`size()` says it where the keyspace
  streams; over a whole store `has()` says the blob is there, and its size is a whole read), and every way out that
  does not read it to its end calls `letGo(reading.chunks)` (./stream.js: never throws, and does nothing to a
  reading that is over) — in a `finally`, not on the paths somebody thought of. A source of chunks keeps ONE
  iterator and makes it no generator, whose `return()` before its first `next()` runs nothing: `chunksOver`
  (src/s3/store.js), `drain` (src/sync/chunks.js), a direct download's chunks (src/sync/blobs/direct.js). `keep`
  takes its stream's iterator before it opens a session and returns it where none opens; a wrapper laid over the
  chunks (a counter of bytes) may never have begun, so its caller lets go of what it wraps too.
- **A blob's parts lie under an id of their own, and time keeps a commit and `collect` apart.** In `chunkedBlobs` a
  session writes parts no head names — that is all that hides it — and its commit is ONE head laid (`medium.putHead`:
  whole in the medium, never over another head; the first commit of a digest wins and the loser's parts go — which is
  why a whole `put` of ONE part asks for no head first: it is laid and its head decides, a lookup fewer for every
  small blob, a round trip over a database; several parts are asked first). A session's buffer is as long as the blob
  was SAID to be (`write({ length })`, a hint, grown to a part where the stream runs on): a part's buffer whole was a
  mebibyte — four over MongoDB — for a blob of a kilobyte, 2.5 GiB of buffers between two collections for 5000 small
  puts. A medium's `part()` hands out the driver's own bytes: a read is a copy the driver made already. Parts under
  the digest would show a half-written blob to `has`. No lock joins a commit and `collect`, in one process or between
  several over one medium: an id carries its time (`<base 36>-<random>`), a session may commit for `COMMIT_WITHIN` (12
  h, `ALX_ERR_BLOB_SESSION_EXPIRED` after) and `collect` never takes parts younger than that, whatever `olderThan` it
  is given — a `collect({ olderThan: 0 })` that took a live session's parts would leave a head over nothing. What a
  step cut short leaves (a put, a remove between its head and its parts) is parts no head names: `collect`'s, a day
  on. A whole `get` of a blob a stream made larger than a whole blob may be is `ALX_ERR_BLOB_TOO_LARGE`; one whose
  part is gone is not there, and a stream of it fails (`ALX_ERR_BLOB_NOT_FOUND`), never ends short.
- **A store never hashes, so one writer checks: `keep`.** Under the at-rest wrapper a keyspace holds ciphertext, and a
  digest names the plain bytes — the check cannot be a store's. Every stream of bytes that ENTER a node goes through
  `keep` (src/blobs/pipe.js: a peer's upload, a fetch, a local put — a copy between engines moves what a node holds
  already, and `copyBlob` of src/engines/copy.js hashes it on its own way), which answers what happened instead of
  throwing, because the answers part ways at every caller: `short`, `long` and `mismatch` are a word on the BYTES (a
  peer is refused for good), `stalled` is the stream's own failure and `store` the keyspace's (asked again) — telling
  a broken stream as wrong bytes dropped an upload for good, the other way round retried a forgery for ever. Whatever
  is not `kept` is aborted, and the stream let go of. A chunk is read only when the one before it was written: the
  store holds the sender back. `keep` takes a `signal` and RACES it with every chunk it asks for (`stoppable`: one
  listener, a promise a chunk — raced with `Promise.race` against one promise of the signal's, every chunk stayed in
  memory for as long as the signal stood, and a host's `keep` holds the manager's for a database's life): it ends the
  stream the moment it aborts (`stalled`, its reason the `error`), whether or not a chunk comes — a source that stands
  still holds no session open past it. On every way out the session is aborted FIRST and the stream let go of after,
  and the letting go is not waited for where the stream's own answer is what never came (`isAsking`): a generator's
  `return()` stands behind the `next()` it has not answered, and waited for, it held the session open with it.
- **Nothing outside this zone requires the contract's checks to tell a store.** `atRest(store)` of the encryption
  subpath tells a store from a backend by its `open` and checks its `name` and `remove` by hand
  (src/encryption/encryption.js `atRestStore`): the encryption block is one of `/all`'s, and a require of this zone
  there was 250 bytes in every bundle that seals a record (measured). A member added to the store's contract is
  added to that check too.
