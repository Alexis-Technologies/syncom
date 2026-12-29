# src/attachments/CLAUDE.md — Attachments

Bytes beside a record: in the engine's blobs store by digest, named on the record, fetched on demand. The rules of the core are in [src/CLAUDE.md](../CLAUDE.md); what holds for the whole repository is in [CLAUDE.md](../../CLAUDE.md).

## Layout

```
src/attachments/attachments.js @alexify/syncom/attachments — attachments({ compression, isPublic }): the plugin, db.attachments (put, get, stream, has, list,
                          remove) over the engine's blobs store and the record's `_attachments/<name>` register; the bytes fetched through
                          sync.fetchBytes (a whole read) or sync.fetchBlob (a stream) where this node lacks them; store() and field() for a
                          follower of /shared; sweep(), the mark-and-sweep over the store (a span); stats() — requires errors.js,
                          blobs/door.js, blobs/stream.js, blobs/bounds.js, blobs/pipe.js, blobs/response.js, blobs/public.js, blobs/register.js, streams.js, symbols.js, crypto/digest.js, telemetry/writer.js only;
                          url(), a link for a reader; publish() and unpublish(), the mark of a public attachment
src/attachments/streams.js the pieces' side: isStreamSource and chunksOf (a Blob, a ReadableStream, an iterable of chunks as one async
                          iterable), counted (the bytes, the progress, the signal), compressed and inflated (the platform's transforms
                          over chunks), sliced (a range of an inflated stream, held to the register's length) — requires blobs/stream.js and argument-errors.js only
```

## Rules

- **The name is a field; the bytes are content.** `put` writes the blob first (`blobs.put(digest, bytes)`:
  content-addressed, idempotent, outside the write set — the same bytes are the same blob whoever names them) and then
  the register `_attachments/<name>` through the database's own `update`: logged, replicated, tagged, undone like any
  field. `remove` is an `unset` of the register; the bytes stay (another name, another record may share them — there
  is no reference count) until `sweep({ dryRun, tags })`: a mark-and-sweep through the `[SOURCE]` seam — `guard('a
sweep')` first (ALX_ERR_CLOSED, ALX_ERR_READ_ONLY on a follower), then `blobs.list()` FIRST, then the marks
  (`#mark`): the live rows (`all()` minus `gone`) read `SWEEP_PAGE` at a time through `loadMany` (a sealed record's
  data as the key here opens it), every valid register's digest marked, and the registers of what is held for a newer
  schema version (`heldSids`, `loadHeld`); with `tags` the copies of every tag in
  `tags.json` and of `.pending` (the engine's `copies`, the record file's `data`; a sealed copy reads as none; a
  `tags.json` that does not read is ALX_ERR_CORRUPT with nothing removed — read as no tags, it took what they alone
  name) — then
  every digest LISTED that nothing holds removed (`#remove`): A BATCH AT A TIME where the store removes many at once
  (`removeMany`, optional in the contract — a bucket's DeleteObjects; `REMOVED_AT_ONCE`), one by one where it does not
  — a request a blob was 3 s for 500 blobs 5 ms away. Three things hold one beside the marks, and the order is the
  rule: marks taken first and the list last, a put that began and landed in between was listed, unmarked and in flight
  no more, and its blob went under the register that named it (a store slow to list — an object store, pages of it —
  widens that). A put in flight is asked of `#pending` (a count per digest between the blob's put and the register's
  landing) as each blob's BATCH is REACHED, never once ahead of the loop — and every digest of the batch is in
  `#removing` from there, with no await between; a put that ENDED while the sweep ran left its digest in that sweep's
  marks (`#sweeps`: the scan had read its record already); and a removal is in flight under its digest (`#removing`)
  until it is done, so a put of those very bytes waits for it and stores them anew — `#hold` adds itself to `#pending`
  and looks at `#removing` with no await between the two, as the sweep looks at `#pending` and sets `#removing`. A
  local put is ONE way a register lands; the marks covered it alone once, and a sweep took the blob from under a
  register a peer had just pushed (the host had answered `have`, so nobody sent the bytes again). EVERY other way is
  an op the storage announces — a peer's page, a snapshot's merge, a patch (`restore`, `applyPatches`, an undo) — so
  while a sweep runs the plugin listens to `change` (`#heard`, syncom's own listener through LISTEN, on only while
  `#sweeps` is not empty) and marks what each op names in every sweep under way (and remembers it as `landed`: its
  published copy is not that sweep's to take back). And what a sync host is ANSWERING for is held as a put is (`#hold`
  through the plugin's seam, `blobPut` from the record that names the digest to its answer — src/host/blobs.js
  `held`): a sweep that reaches the digest leaves it, and one that is removing it now is waited for, so the host's
  probe then says the bytes are not here. Do not add a way for a register to land that neither announces an op nor
  holds. What stays this instance's alone: the log is NOT marked (a register restored AFTER its bytes were swept names
  bytes a peer may hold, else `ALX_ERR_BLOB_NOT_FOUND`), and a follower's put in flight is not the leader's to see —
  said in the guide. A sealed record (`row.encrypted`) takes no attachment: `put` is `ALX_ERR_ENCRYPTED` before the
  blob is stored — the store holds bytes the record's key does not cover. Nothing of a blob is an op, and a peer's op
  never carries bytes.
- **Bytes are believed by digest alone, and a register only as far as it is one.** A node that reads a register whose
  bytes it lacks asks the connected peers (`sync.fetchBytes(digest, { sid, name })`, `syncom/blob { digest, sid, name }`
  — a host serves a digest only where a live record in the peer's scopes names it, src/host/blobs.js `blobNamed`;
  a digest alone only under `allow.blob: 'any'`), hashes what it got and keeps it only when the hash is the digest
  (`sync.blob.mismatch` otherwise, the next peer asked; where none served them the plugin's ALX_ERR_BLOB_NOT_FOUND
  keeps what the fetch said — `asked`, `busy`, `failed`, `cause`, `#missing` — or a reader cannot tell a blob nobody
  holds from a link that broke under it); the host answers a wrpc stream where the connection carries one — the bytes
  as bytes, in pieces of 64 KiB each written as the transport takes it (src/sync/chunks.js; the rule is
  src/sync/CLAUDE.md's), an empty blob a stream of no bytes — base64 on a text transport (`toBase64` of crypto/pem.js
  — the one base64), and 404 `BLOB_NOT_FOUND` for what it lacks; a peer's answer past MAX_BLOB_BYTES (64 MiB,
  `src/blobs/door.js` — the cap of bytes held WHOLE: every store's `put`, a `put` of bytes in hand and a `get` refuse
  past it as `ALX_ERR_BLOB_TOO_LARGE`) is refused. A register is a peer's word: `#entry` takes it only where
  `isRegister` holds (src/blobs/register.js — a sync host's door goes by the same check; `isDigest` — 64 lowercase
  hex, never a path: a digest is the files engine's file name — a `type`, a `length` that is a count, a known
  `encoding`; the length is NO cap — a register may name more than this node reads whole or its store takes, and a
  sweep must mark it all the same), `ALX_ERR_ATTACHMENT_INVALID` from `get`/`has`, left out of `list` with one
  `attachments.register.invalid`; every engine's store checks the digest at its own door too (`checkDigest`). The
  bytes read are what the register says or `ALX_ERR_BLOB_MISMATCH` (`#mismatch`: a plain blob of another `length`, a
  compressed one that inflates past `length` — `inflate` counts the chunks and cancels the reader there, nothing
  inflated whole on a register's word — or to another length). A fetched blob is kept ONCE: the dialer's `fetchBytes`
  puts it (a store that refuses is `sync.blob.keep.failed`, the bytes answered all the same), the plugin never puts
  what it fetched. `fetchBytes` is the WHOLE fetch, for a reader that answers a Uint8Array; `sync.fetchBlob` fetches
  into the store in pieces and answers `{ size, via }` (src/sync/CLAUDE.md). `get(sid, name, { fetch: false })` asks
  nobody. The bytes never come DOWN ahead of a read — an attachment reaches a dialer when it reads it — and go UP with
  a push, on a chain of the peer's own, kept on disk until they went. How — the probe, the stream, a refusal against a
  failure, a follower hub, what waits — is [src/sync/blobs/CLAUDE.md](../sync/blobs/CLAUDE.md)'s, not repeated here.
- **The store is the engine's — its own, or one a wrapper put there (`blobsEngine`, src/blobs/CLAUDE.md) — and the plugin
  refuses an engine without one.** Every shipped engine keeps `blobs` (memory, IndexedDB,
  SQLite and MongoDB as heads and parts that stream — `chunkedBlobs`, src/blobs/CLAUDE.md; files: `blobs/<digest>` as
  base64 text, whole) and
  says so in `capabilities.blobs`; the read-only wrapper reads them, the at-rest wrapper seals them as text at the blob's
  place (the digest a name, in the clear), the remote engine proxies them (a Uint8Array crosses the port), `copyEngine`
  copies them one by one. Over a store that keeps a blob whole (`streamed`'s view of it) a stream put and `stream()`
  work the same, within 64 MiB. `setup()` throws a TypeError where `db.blobs` is absent — the plugin is not in `/all`, so a
  database over an engine without blobs opens as before.
- **Bytes in hand are whole; bytes that come in pieces are held whole nowhere.** `store(name, source, options)` is the
  first half of every put — the bytes into the store, the register answered and NOT written — and parts by what it was
  handed (`isStreamSource`): a Uint8Array, an ArrayBuffer, a view or a text is hashed at once and `put` whole (64
  MiB); a Blob, a ReadableStream or an iterable of chunks goes through `counted` (each chunk a Uint8Array or an
  ArgumentError; the plain length counted into the register; `onProgress` once a `PROGRESS_STEP` — a caller's
  listener, so CONTAINED (`#progressOf`: a throw or a rejection is `listener.error` and the put goes on; thrown
  through, it failed a put whose bytes were in the store already, with no register to name them); the signal RACED
  with every chunk asked for — `stoppable` of src/blobs/stream.js, one listener a stream and never a `Promise.race`
  against one promise of the signal's, which keeps every chunk raced with it: read only as a chunk came, it was not
  heard by a put whose body stood still, and neither an abort nor a timeout ended it; the source is told at once, and
  not waited for where its own answer is what never came — a `return()` stands behind the `next()` a generator has not
  answered, which is why `readerChunks` is an iterator of its own whose `return()` cancels the reader), through
  `compressed` where the plugin compresses, and into `keep` (src/blobs/pipe.js) with no digest and no length — so the
  cap is the store's `maxBytes`, `long` is `ALX_ERR_BLOB_TOO_LARGE`, and what the source or the store threw is thrown
  as it came. Nothing of a put that did not finish is kept, and a put refused before its bytes — a name that is none,
  a sealed record, a record that is not there or a sid that is none (the core's own refusal: an `update` of nothing
  where `has(sid)` is false, which changes nothing if the record came to be meanwhile), a signal aborted already —
  reads none: the source is the caller's still. A put that did not land is counted as what ended it — `put/aborted`
  for the caller's signal, `put/failed` for anything else but a refused argument. The sweep's race is closed by
  `keep`'s `before(digest)`, awaited once the digest is known and BEFORE the commit: `put` counts itself into
  `#pending` and waits for `#removing` there, with no await between the two — for a stream the digest is known only
  when the last byte went, and committed first, a removal in flight would take what the register is about to name (the
  bytes cannot be read again). `stream(sid, name, { start, end, fetch, signal })` reads through
  `streamed(blobs).read()`: a plain blob by the range itself, its size held to the register BEFORE a byte is handed
  out (the reading let go of, `letGo` — an object store's body is a connection); a compressed one from its start
  through `inflated` and `sliced`, which throws the moment the bytes pass `length` (`inflated`), where they end short
  of it (`length`), and reads no further than a range that ends before the blob does. Bytes this node lacks are
  fetched INTO its store first (`sync.fetchBlob`) and read from there; `get` stays the whole read (`sync.fetchBytes`)
  and refuses a register past 64 MiB by its length alone, before the store is asked. A signal ends a WAIT for a fetch
  (`unlessAborted`: the fetch goes on — one transfer for everyone who asked, its bytes kept) and a stream at its next
  chunk. `sweep()` ends with `streamed(blobs).collect()` — the sessions nobody finished, old enough that none may
  still commit (src/blobs/CLAUDE.md) — counted as `sessions` in the result, on the span and in `attachments.sweep`,
  never in a dry run. A sweep says what it TOOK: a debug line a blob removed and a copy taken back, and
  `attachments.sweep.failed` (`took`: how many of each by then, the error) where it falls halfway — the removals
  stand, and it had said nothing.
- **Compression is the plugin's, said on the register.** `attachments({ compression })` stores the compressed bytes, whose
  digest is the blob's, with `encoding` on the register and `length` the plain length; a read inflates by what the register
  says — and only as far as it says (`inflate(stored, encoding, limit)`, `sliced` for a stream) — so a node without the
  option reads what a node with it wrote, and a register cannot make a node inflate past its own word. Bytes in hand
  go through the same transforms as a stream of one chunk (`wholeOf`): there is one way to compress.
- **A link is a signature for a reader, and three things about it are not the register's to decide.** `url(sid, name, {
expires })` answers `{ url, expires, public }` and moves no byte: signed HERE where the engine's own store signs
  and holds the blob — the seam's `blobStore()?.presign`, past the read-only wrapper, so a follower signs as its
  writer does; `check` first, a URL to nothing is no link — else by a host this node dials
  (`sync.blobLink` → `syncom/blob { link: true, expires? }` → `linkedBlob` in src/host/reads.js: through the door
  of the bytes (`blobHeld`), only under `unit({ direct })` with `get` (403 `NO_LINKS`), the time asked clamped to
  `direct.maxExpires`, 503 `SIGN_FAILED` where the store cannot sign — there are no bytes to answer instead), and
  in a follower tab by the leader (its `attachment` procedure). Nobody: `ALX_ERR_BLOB_URL_UNAVAILABLE`. What the register does not
  decide is src/blobs/response.js, the one rule for whoever signs: (1) a `type` that is no media type is not said
  (octet-stream) — it would be a response header of the writer's making; (2) only a raster image, sound and video
  are SHOWN, everything else is `attachment` — an SVG or an HTML shown under a URL the application handed out is
  its writer's script in a reader's page; (3) the URL itself, on the dialer, is held to `urlOf` of
  src/sync/blobs/direct.js (`https:` or an origin of `sync.direct.origins`, no user or password) before it is handed on:
  a host's word must not become a `javascript:` link. The encoding IS said (`Content-Encoding`), so a reader gets
  the plain bytes of a compressed attachment. Nothing checks the bytes behind a link and nothing takes one back
  before it ends: say so wherever a link is promised. `expires` in an answer is a time or null (a URL that does not
  end), `public` true only as `true` — a host's answer is held to that shape (`blobLink`).
- **Public is a mark on the register, a copy in the store, and a rule of whoever publishes — three things, kept
  apart.** The MARK is `access: 'public'` on the register (`put(…, { access })`, `publish`/`unpublish`: an `update`,
  and none where the register says so already); it replicates like any field and decides nothing by itself.
  `isRegister` takes `'public'` or no `access` at all: a word the vocabulary does not have is no register. The COPY is
  the store's (`publication`, src/s3/CLAUDE.md) — one a blob AND a variant of what it says (src/blobs/CLAUDE.md:
  decided at the door), so a register reads the copy of its own words, never another register's — reached through the
  seam's `blobStore()` — never `this.#blobs`: the read-only wrapper hands on none. The RULE says which registers are
  public, and it is ONE rule asked in ONE order by everyone who publishes on a node (src/blobs/public.js `isPublic`,
  `copyUrl` — the plugin's `#copy` and a host's `publicUrl` are both it): a rule of the call (`url`, `publish`,
  `sweep` take `isPublic`; a unit's `direct.isPublic` stands there for that unit's peers), else the NODE's —
  `attachments({ isPublic })`, the owner's decision of 2026-12-13 — else the store's own (`publication.access`
  `'all'`, or the mark). Only `true` publishes, and a rule that throws publishes nothing, said
  (`attachments.public.failed`, once a sweep; `sync.blob.public.failed` on a host) — a sweep was rejected by a rule's
  bare error once. It was two rules: `#copy` asked the store alone, so a host whose unit published nothing laid a
  copy, with a URL that does not end, for its own `url()` (and for a tab's, through `attachment`). A unit's rule rules
  that unit ALONE — never the node's own calls — which is why the node's rule is the plugin's option, and a host
  reaches it through the plugin's own seam (`db.attachments[SOURCE]`: `{ rule, shown }`, beside `hold` and a dump's
  `read` and `take` by digest — `publishingOf` in src/host/blobs.js, null without the plugin; the core lends nothing for it). A rule is asked with the record
  (`seam.load(sid)`, read only where a rule is), `node` null for the node's own call. In a follower tab a rule of the
  call is a function, which crosses no channel: refused there (src/shared/shared.js `#leaders`), never dropped — the
  leader's rule decides. The copy is laid in four places and they must stay four: at a local put or `publish()`
  (`#lay`: awaited, its failure `attachments.publish.failed` and never the write's — the register landed); by a host
  for what it took of a peer (`publishSoon` after `landed`, both where a stream was kept and where `done` was
  verified; in the background, only under `direct`); and LAZILY at every `url()` and every `link` (`published`, else
  `publish`) — which is what makes the other three best-effort, and what serves a register that came any other way or
  changed its mark. A public `url()` is `{ url, expires: null, public: true }` and ignores `expires`; a blob the
  publishing store lacks has no copy (`publish` → null), and the link is asked of whoever signs, as before. `sweep()`
  takes back — BEFORE it removes a blob, and from the list it took: `removeMany` is the blobs alone, a sweep cut
  between the two leaves a blob nobody names and never a copy that outlives its blob, and after the blobs each copy of
  a removed blob was taken back twice — every copy no LIVE register publishes AS WHAT THE COPY SAYS (a tag's copy
  keeps a blob, never a publication; `copyKey(digest, variant)`: the public registers a page marked are gathered and
  their variants worked out after it, the hash being async) — the copies listed before the records are read, as the
  blobs are; a copy laid while it runs joins its set (`#showing`: the plugin's `#copy` adds it, and a host's
  `publicUrl` through the seam's `shown(digest, variant)`, both as `copyUrl`'s `onCopy` — it answered a peer `public:
true` for a copy the sweep under way then took back) — and says `unpublished` only over a store that publishes.
  Until a sweep, an unpublished attachment's URL is read by whoever has it: say so wherever `unpublish` is promised. A
  host whose UNIT alone names a rule passes the same function to `sweep`, or its sweep takes back what that unit
  publishes (the next link lays it again); under the node's rule there is nothing to pass.
