# src/blobs/CLAUDE.md — A blobs store of its own

The door every blobs store stands behind, the contract of a store for the attachments' bytes and the engine wrapper that keeps a database's blobs in one. The engine contract and the rules of the core are in [src/CLAUDE.md](../CLAUDE.md); what holds for the whole repository is in [CLAUDE.md](../../CLAUDE.md).

## Layout

```
src/blobs/blobs.js        @alexify/syncom/blobs — blobsEngine, memoryBlobs, isBlobStore — requires engine.js, memory.js, store.js only
src/blobs/door.js         the door of every blobs store: MAX_BLOB_BYTES (64 MiB, the one cap on plain bytes; a store takes
                          MAX_STORED_BYTES, the seal's 28 more), isDigest/checkDigest (SHA-256 as 64 lowercase hex), checkBlobBytes
                          (a Uint8Array within the cap, ALX_ERR_BLOB_TOO_LARGE past it) — the engines', attachments' and fetchBlob's;
                          apart from engine.js, which every block bundles — requires argument-errors.js only
src/blobs/store.js        the contract of a separate store — isBlobStore, checkBlobStore (a name, open(path), remove(path), and no
                          capabilities: an engine has those), checkBlobs (what open answered: the five functions) —
                          requires argument-errors.js only
src/blobs/engine.js       blobsEngine(engine, store): the engine contract with `db.blobs` the store's keyspace of the database's path
                          behind blobsDoor (the wrapper's own: a digest, a Uint8Array within the cap, the list the digests alone),
                          `capabilities.blobs` true, the engine's name kept, remove(path) the store's first —
                          requires engine.js, door.js, store.js, argument-errors.js only
src/blobs/memory.js       memoryBlobs(): the store in memory, a Map of digests to bytes a path; `paths`, `size(path)` — no requires
```

## Rules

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
  shared one keyspace between two paths would lose a database's blobs to each of those. `open` makes no round trip
  — a database is opened to be probed, copied and dropped — and a store has NO `capabilities`: an engine has the
  same `name`, `open` and `remove`, and that member is what `isBlobStore` tells them apart by.
- **The wrapper is the door.** `blobsDoor` checks every key (`checkDigest`) and every blob (`checkBlobBytes` within
  `MAX_STORED_BYTES`) before the store sees them, as each engine's own store does at its own door, and answers the
  list as the digests alone, sorted: a bucket's prefix may hold what is none of a database's, and a sweep removes
  what it is shown. A store checks nothing of this itself; a copy in and a copy out are still the store's to make
  (`tests/suites/engine.js` holds a wrapped engine to it).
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
  and `fsi`, `catalog`, `changes`, `estimate`, `lock` where the engine has them — as src/readonly.js and the at-rest
  wrapper do. A member added to the engine contract is added in all three, or a wrapped database loses it silently.
  The engine's own blobs store, where it has one, is left unread: what it held before the wrapper is not the wrapped
  database's, and a move is a copy (`copyEngine`: both ends through the contract).
- **Nothing outside this zone requires the contract's checks to tell a store.** `atRest(store)` of the encryption
  subpath tells a store from a backend by its `open` and checks its `name` and `remove` by hand
  (src/encryption/encryption.js `atRestStore`): the encryption block is one of `/all`'s, and a require of this zone
  there was 250 bytes in every bundle that seals a record (measured). A member added to the store's contract is
  added to that check too.
