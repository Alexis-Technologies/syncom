# src/sync/blobs/CLAUDE.md — A blob's bytes between two nodes

An attachment's bytes as they cross a link: the hosting side's two procedures, the dialing side's uploads and fetches, the upload queue on disk, and a URL in place of the bytes. The rules of replication are in [src/sync/CLAUDE.md](../CLAUDE.md), an attachment's own — the register, the store, a link for a reader — in [src/attachments/CLAUDE.md](../../attachments/CLAUDE.md), a store's in [src/blobs/CLAUDE.md](../../blobs/CLAUDE.md); what holds for the whole repository is in [CLAUDE.md](../../../CLAUDE.md).

## Layout

```
src/sync/blobs/host.js    the hosting side: blob (the bytes, a signed URL or a link, served by the record that names the digest —
                          blobHeld, the one door) and blobPut (a stream kept through `keep`, base64, or the word that the bytes went
                          to a URL: uploaded); publishSoon — requires rules.js, sessions.js, chunks.js, named.js, scope.js, shape.js,
                          symbols.js, pem.js, hasher.js, door.js, response.js, public.js, register.js, stream.js and pipe.js only
src/sync/blobs/named.js   what both ends say one way: namedBlobs (the registers an op's data names), MAX_INLINE_BLOB — apart from
                          the host's half, which a node that dials alone does not carry — requires door.js, register.js and shape.js only
src/sync/blobs/transfers.js BlobTransfers — the dialing side, over the peers the manager lends: noteUploads, uploadSoon (#upload: a
                          probe, then #sendBytes — #putDirect, #streamUp or base64), blobLanded; fetchBlob, fetchBytes, blobLink
                          (#askForBlob, #blobSource); the `transfer` event (#counted) — requires direct.js, named.js, uploads.js,
                          chunks.js, hooks.js, shape.js, symbols.js, errors.js, digest.js, pem.js, door.js, response.js, stream.js,
                          bounds.js and pipe.js only
src/sync/blobs/uploads.js UploadQueue — the attachments each dialed node waits for the bytes of, on disk: a key an entry in the
                          `uploads` kv namespace (`<digest>.<node>` → `{ v, url, sid, name, at }`), written once and removed once,
                          no bound — requires door.js and digest.js only
src/sync/blobs/direct.js  a blob's bytes straight to and from a URL a host signed (`sync.direct`): dialerDirect (the dialer's
                          option), directGet and directPut over the platform's fetch — the URL held to https or a named origin,
                          followed nowhere, sent no cookies, given up when no byte moves; ALX_ERR_DIRECT_FAILED — requires direct-body.js, errors.js and sleep.js only
src/sync/blobs/direct-body.js the body of a direct upload as this platform's fetch sends one: a stream with the length said, a PIECE
                          (64 KiB) at a pull (Node.js); src/sync/blobs/direct-body.browser.js: a Blob, none past 64 MiB, with the
                          time the whole of it has (`span`); and `isPublicHost`, which hosts a peer's word may send this
                          platform's fetch to — no requires
```

The pieces of a stream — `pump`, `drain`, `collect`, `streams` — are src/sync/chunks.js: a snapshot page crosses a link the same way.

## Rules

- **A blob is served and taken through one door: the record that names it.** `blob` serves a digest under `allow.blob`
  `'named'` (the default) only where a live record in the peer's scopes names it under the name the call gives
  (`blobNamed`: the catalog's row, the seam's `load` — and `loadHeld`, for a record held for a newer schema version —
  `FIELD` and `isRegister` of src/blobs/register.js, the plugin's own check: by its digest alone a register without a type threw
  in the procedure and an `encoding` of a peer's making went into a link and onto a published copy — and the scope
  function) — one 404 for every miss, so nothing is told — and by digest alone under `'any'`. `blobPut` takes bytes
  through the same door (404 `NOT_NAMED`; `allow.push`, a blobs store, `limits.bytesPerBlob` and the cap, the digest
  hashed over the bytes; `has` asked by a probe and a LARGE stream alone: a small upload follows a probe, and asking
  again was a second HEAD) and hands what it kept to `landed` — the manager uploads it on to the hosts that wait for
  it (`blobLanded`). A refusal of either names the blob in its log line (`saidOf`: a peer's words, each null where it
  is no such shape), and the one thing a host takes away — an object behind a `done` proven not the digest's bytes —
  is `sync.blobPut.removed`, counted `received/mismatch` as wrong bytes over the link are.
- **A reading is opened where it is read, and let go of on every way out.** The rule is src/blobs/CLAUDE.md's; here it
  has four places. `#uploadOne` probes with the size and opens the reading after the host's answer, in a
  `try`/`finally` that lets go of it; `#sendBytes` lets go of the first reading before it reads the blob anew for the
  link; `blob` holds its reading in a `try`/`finally` until the pump has it (`isHandedOn`) — a `createStream` the
  transport refused (429) and a 413 both let go of it; `fetchBlob` lets go of the peer's stream, or of the response
  behind its URL, whenever `keep` did not keep. A probe may carry no `size` (a whole store's): the host then refuses
  by the stream's announced size or by the bytes, and signs no URL for it — the dialer asks for one again once it read
  the blob.
- **The bytes go up on a chain of their own, never on the push chain.** The dialer uploads what a page the host took
  names after the page, on the peer's chain for bytes (`noteUploads`, `uploadSoon` → `#upload`), never as a push of
  its own and never ON the push chain: `peer.sending` runs one pass at a time beside `peer.pushing`, so a gigabyte
  going up holds no op of this node back. ONE pass waits at most (`peer.passQueued`: it walks the queue as it stands
  when it starts — thirty small writes queued thirty passes behind a blob that failed). `peer.uploading` counts the
  pass running or waiting and `peer.owed` what the last pass left OWED — an upload that failed and is to be tried
  again: `awaitInSync` and `peers().pending` see both, so "in sync" means the bytes went (it counted the passes alone
  once: after a failed upload the node was in sync with nothing pending and the host without the bytes). A failure is
  no refusal: the entry stays, `attempts` counted, `retryAt` a stamp — `RETRY_BACKOFF` doubling to
  `MAX_RETRY_BACKOFF`, jittered — and a pass passes it until then (a blob that fails went up whole at every push: 4
  MiB and thirty edits were 120 MiB and thirty sessions on the host). NO TIMER: what tries again is the next sign of
  life on the link once the time came (`resume(peer)` beside `#recover` in the manager: a page of the feed, its idle
  page, an op to relay — `peer.owedAt` is the soonest stamp, 0 where nothing is owed) or `sync()` (`resume(peer,
true)`: now), and a hello, which clears the backoff with the link it was (`recheck`). What is `waiting` (this node
  lacks the bytes) or `parked` (this link carries no stream for it) is not owed: no debt this node can pay over this
  link. `peers()[i].uploads` is `{ queued, waiting, failed }`, the error says `attempt`, and `syncom.uploads.pending`
  (a gauge the manager registers beside the database's) is the queue's size. A pass sends A FEW AT ONCE, THE SMALLER
  FIRST (`#upload`: what may go is asked its size of this node's store — `#sized`, `pooled` — sorted, and sent
  `UPLOADS_AT_ONCE` (3) at a time, `#sent`; the order noted among equals and where the store tells no size): one at a
  time in the order noted, a kilobyte landed only once the half gigabyte before it had. A host that carries fewer for
  one peer (`limits.blobsPerPeer`) answers 503 `BUSY` to what set out together: no failure — the bound was this node's
  to find — the entry goes back in the line and the peer is sent one at a time until it is greeted anew (`peer.slots`,
  set at `recheck`); sent alone and still told to wait, the host is busy with others and the upload is owed like any
  failure. A TRANSFER HAS A START AND AN END (`#begin` → `{ moved, end }`): in `transfers()` from one to the other,
  and told as `transfer` with a `phase` — `start`, `progress` once a `TRANSFER_STEP` (`#counted`: a chunk counted as
  the next is asked for; a direct upload by its request's `sent`), then `end` or `failed` with the error, once. It was
  ticks alone: a download that broke left its listener at the last step for good, and a whole fetch (`fetchBytes`)
  told nothing. Every way out of a transfer ends it; one made again — the next peer, the link after a URL — is
  another. A URL's failure is handed to a listener WITHOUT its cause (`directFailed(reason)`): what a fetch threw may
  name the URL, which is signed. A transfer is a SPAN too (`syncom.blob.upload`/`download`: size, via, then result)
  and is timed by whoever counts it `ok` (`recordBlob`'s fourth argument, `syncom.blob.duration`); a host counts
  `served/ok` when its pump ends WHOLE — counted as the stream was announced, a reader that let go at the first piece
  was a blob served — and `keeping.open` (the manager's, a unit's `taken` and `fetchBlob` around `keep`) is the gauge
  `syncom.blob.sessions`.
- **`landed` is told by whoever finds the bytes here, not only by whoever kept them.** `host.landed(digest)` is what
  sends a blob on — the manager's `blobLanded` to the hosts that wait for it, a follower's word to its writer
  (`SharedHub.landed`) — and `publishSoon` what lays a public copy. Both ran only where THIS call kept the bytes, so
  bytes that came with no word to anybody were never sent on: a direct upload whose `done` was lost with the link lies
  in the store, the next probe is answered `have`, the dialer settles — and the hub held them for good. So a probe
  (and a `done` with no URL behind it) answered `have` tells too (`heldHere`), ONCE a digest (`host.told`,
  `MAX_TOLD`): a probe is cheap to repeat, and an entry in a follower's inbox is not. The dialing side has the same
  gap from the other end — a word is lost with a link — so `recheck(peer)` at every hello has the next pass ask the
  store again for what the peer waits for and this node lacked (`waiting` is derived; it was set straight by
  `blobLanded` and a restart alone). A follower tries its word to the writer `LANDED_TRIES` times (src/sync/hubs/shared.js)
  before it says `shared.landed.failed`; untold, the writer finds the bytes at its next hello.
- **A store that fails under a procedure is this host's trouble, said here.** Every ask `blob` and `blobPut` make of
  the blobs store outside `keep` goes through `askStore(host, state, direction, operation, named, call)` (host.js):
  `size` and `read` on a download (the inline `collect` too), `has` at a probe and at a report with no URL behind it,
  `check` at a report this session was signed a URL for (`verified`: the store's `presign.check`, the blob read back,
  the removal of bytes proven wrong). A store's error thrown as it came was an internal error of the transport — no
  log line on the host, no count, and at the dialer nothing to tell it from its own doing (`fetched/missing`). So it
  is `sync.blob.failed` (`digest`, `sid`, `node`, `operation`, `err`), `recordBlob(direction, 'failed', 0)` and 503
  `STORE_FAILED` through `coded` — the answer `keep`'s `store` outcome already had (`taken`, `sync.blobPut.failed`):
  no refusal, a fetch asks the next peer, an upload stays queued. A new ask of the store in these two procedures goes
  through it; what signs (`signedBlob`, `signedPut`, `linkedBlob`) keeps its own events, since a store that cannot
  sign serves the bytes instead — each with the `node` and the `sid`, like `sync.blobPut.failed`; a copy that cannot be
  laid is said ONCE a run of failures (`publishFailed`, `host.isPublishing`).
- **A unit may bound the transfers it carries at once; by default it bounds none.** A transfer is bytes passing
  through the host: an upload being kept, a download being read out, a report of a direct upload being checked — each
  holds a session's buffers or a reading of the store (over a bucket `(concurrency + 1) × partSize`, or a connection
  of the client's pool). `admitted(host, state, direction)` (host.js) takes a slot under `limits.blobsAtOnce` (the
  unit's) and `limits.blobsPerPeer` (one node's) and answers its release, called once — in a `finally`, or by the pump
  when it is over (`pumpLater` resolves then); past either it is 503 `BUSY` through `coded`: no refusal, counted
  `busy`, asked again by the dialer. A probe, a signed URL and a link take no slot: no byte passes. NO DEFAULT, by the
  owner's decision (2026-12-13): `normalizeLimits` sets neither key, and `admitted` counts nothing where both are
  absent — so a unit that names none takes as many as its peers start. Say so wherever the limits are promised (the S3
  guide's "Bound what the server holds at once", SECURITY.md), and never write a default into `normalizeLimits`
  without the owner's word.
- **A hub that cannot write is one of two, and the seam says which.** The seam is `storage[SOURCE].blobStore()` — the
  engine's own store, undefined where it keeps none, NULL once the lease was lost — never `storage.readOnly`, which is
  true of both. A FOLLOWER takes the bytes into the engine's store — the one its writer reads, a blob content-addressed and
  outside every write set, no lock, no op — through the same door, which opens only once it HEARS the record (the
  engine's change stream), so a blob is written only where the writer holds the record naming it; a register it
  forwarded for the peer is 425 `NOT_YET` until then (`SharedHub.expect`/`expects`: the host's key
  `<digest>/<sid>/<name>` by the node that pushed it, `FORWARD_TTL` long, `MAX_EXPECTED` a node, in memory — to that
  node and no other, every other miss the one 404; thrown through `coded`, never `refuseCall`: no refusal, neither
  logged nor counted), and what it kept it tells the writer through the inbox (`SharedHub.landed`, the `{ v, node,
landed }` entry → `manager.adoptBlob` → `blobLanded`: a writer that dials relayed the register before the bytes were
  in its store). A hub whose LEASE WAS LOST writes nothing more and refuses for good (403 `READ_ONLY`, final at the
  dialer — never 503, which the dialer tried again at every push for ever). The dialer notes a forwarded page like any
  other; 425 leaves the entry and reports nothing (`peer.deferred`), and the host's next IDLE page asks again
  (`#receive`, on the chain for bytes) — which is why `sharedChanges` resets `idle` on the peer's own op: the lull
  after an echo is told, though the echo makes no page. No timer and no count on the dialer: the wait is the host's to
  end.
- **A register is owed from the moment the host MAY have its page, and asked for only once the host answered for it.**
  `#sendPages` (src/sync/manager.js) notes what a page names BEFORE it sends the page (`noteUploads(peer, page)` →
  what is new of it; `noted()` awaited — the keys on disk — by the push of that page and by no other), and settles it
  against the answer (`pushed`: the entry of an op the host refused goes, unless another op of the page names the
  digest and was taken — then the entry is that op's record and name). Noted from the answer, an entry was lost with
  the answer: the host took the page, the link went before its word came back, the next hello found the host's vector
  covering the ops — nothing pushed again, nothing noted, the bytes never sent and the dialer in sync. The other half
  is `entry.pushed`: an entry noted and not yet answered for is asked for by NO pass (`#upload` passes it) — a pass
  that ran while its page was on its way, or after a push that never arrived, got the host's one answer for every
  miss, 404 `NOT_NAMED`, which is final, and dropped the upload. It turns true at the page's answer (not where the
  answer says gaps), and for every entry of the peer once a push went WHOLE (`confirm`: every page answered, none with
  a gap — a failed push leaves the peer `behind`, and the push that recovers it is from the vector, so the host then
  holds every op this node had for it: what an answer lost and what a restart found on disk are confirmed there,
  before `uploadSoon`). Never set it at hello: the handshake's push is what brings the page.
- **A transfer ends with the manager, and a close waits for it to let go.** Closing the links ended nothing that goes
  over no link: a request to a signed URL ran on to its own timeout, a stream was kept by a store that knows no link,
  and a peer's upload went on INTO THE ENGINE once `close()` had answered (the blobs store is the engine's, outside
  the queue that refuses a write of a closed database: over SQLite the engine opened its file again for it). The
  manager holds two controllers (src/sync/manager.js). `#dialing` ends what this node MAKES — `ending()` in
  transfers.js, handed to `keep` (a fetch), `directGet` and `directPut` (`watched(timeout, ending)`: the caller's
  reason is thrown as it came, no failure of the URL) — aborted AND MADE ANEW at every `stop()`, so a transfer holds
  the signal of its own run (`#askForBlob` reads it once: asked for anew after a stop, it would be the next run's, not
  aborted); a fetch under way rejects with the stop's `ALX_ERR_CLOSED`, and an upload whose peer was let go of under
  it is no failure (`peer.closed` in `#sent`): its entry waits on disk. `#hosting` ends what this node SERVES, at
  `close()` alone — a unit serves for as long as the database is open: `host.ending` is `keep`'s signal in `taken`
  (the answer 503 `STREAM_STALLED`), ends the check of a reported upload, and terminates the stream a download is
  pumped into (which hands the reading back); and `served` (host.js) refuses a `blob` or a `blobPut` that comes after
  with 503 `CLOSING` through `coded`. `stop()` and `close()` then WAIT for what they ended — the passes, the fetches,
  `host.serving` — `STOP_WAIT` at most (`#within`): a session aborted and a reading handed back before the answer,
  never a wait for ever. No timer but that one.
- **A peer is asked for a few blobs at once, and a peer that says WAIT has said nothing of the blob.** A fetch bounded
  nothing: a gallery that read four hundred attachments made four hundred `syncom/blob` calls together, and past what
  a connection carries of streams (wrpc: 256) the transport's 429 was the host's "not there" —
  `ALX_ERR_BLOB_NOT_FOUND`, counted `missing`, for blobs the host held. `#askPeer` (transfers.js) takes a TURN of the
  peer for the call and the bytes that follow it (`#turnsOf`: `FETCHES_AT_ONCE` (6) open, the rest in a queue, first
  come first served; `#passOn` hands a turn to whoever waits first), and reads 429 and 503 (`WAIT`: the transport's or
  the host's rate, `BUSY`, `CLOSING`, `STORE_FAILED`) as no word on the blob. Told it is FULL (429, `BUSY`) while
  other asks of this node are in flight to that peer, the bound was this node's to find: the peer is sent one fewer at
  once from here on (`turns.most`, back to six at `recheck`) and this ask goes again in its turn, `MAX_ASKS` times at
  most; told so when asked ALONE — or told anything else of the two codes — it is the next peer's turn — NO TIMER, as
  everywhere here. A peer PASSED is said, by `#passed`: `sync.blob.fetch.failed` with the peer, the digest, the
  `outcome` (`outcomeOf`: `busy`, `failed` — a stream that broke, a link's failure — `large`) and what it said — a
  stream cut a third of the way was a peer passed without a word, and the fetch "no peer holds it"; one that says the
  blob is not there (404, 403) is no failure and no line, and wrong bytes are `sync.blob.mismatch`'s (their `next` an
  ALX_ERR_BLOB_MISMATCH, never null: it is the fetch's `cause`). Where nobody served the blob the error says `asked`,
  `busy`, `failed` and the last `cause` — the attachments plugin keeps all four on its own (`#missing`) — and the
  count is `fetched/failed` or `fetched/busy`: `missing` is a blob every peer said it lacks. The uploads' own bound is
  `UPLOADS_AT_ONCE` and `peer.slots`, above; a host's is `admitted`.
- **What waits is the node's, and on disk.** What waits is the NODE's, not the peer's, and on disk, EVERY entry of it
  (uploads.js: a key an entry in the `uploads` kv namespace — `<digest>.<node>`, the node 20 characters of the SHA-256
  of its url, lower case; the value `{ v, url, sid, name, at }`, `at` the order noted — written ONCE when the entry is
  noted and removed ONCE when it goes: uploaded, refused for good, its node removed; on a chain of the queue's own,
  never awaited by a push, a failed write logged). NO BOUND, by the owner's decision of 2026-12-13: it was one file
  and 1024 a node, the oldest let go without a word — of 1500 attachments made offline 476 never reached the host,
  `pending: 0`, no event — and the file written whole at every note and every settle, O(n²) bytes. A cap here is a
  silent loss: never bring one back without a way to say what it let go. The bound that remains is the other side's
  and is no loss — a follower hub remembers `MAX_EXPECTED` registers a node (src/sync/hubs/shared.js) and FORGETS the rest:
  a node some of whose registers it let go is answered 425 for every miss until they are past their time (`lost`),
  since the 404 it answered once is final at a dialer that now asks for all it owes. So `peer.uploads` is the node's
  Map, so a peer dialed again — a reconnect, a restart — takes up what the one before left, at its hello's push, empty
  or not (`#serializePush` stays the one door). Not a field of the registry entry: that file is rewritten at every
  page received, and a relay holds thousands of these for long. `waiting` (this node lacks the bytes) is derived,
  never stored: the store's read says it at the first pass after an open, `blobLanded` clears it on every node's entry
  — a link that is down takes the bytes up at its next push — and an entry named again is looked at again (`note`).
- **A blob crosses as bytes, in pieces, and neither end holds it whole.** Where the transport carries a stream the
  bytes cross as BYTES, IN PIECES (src/sync/chunks.js over wrpc's binary streams, 3.1 or later: the pieces, the pacing
  and the stop are wrpc's): a download is the host's `client.createStream` written through the writable's own
  `writeAll` (`sendAll`: 64 KiB pieces, each as the transport takes it, false once the transport closed or the reader
  let go), and an upload the link's `createStream` — announced, then the `blobPut` call naming it (`stream`, `size`),
  then the pieces (`#streamUp`) — which the probe's answer allows (`stream: true`: a persistent, binary connection —
  `streams(client)`); an empty blob is a stream of no bytes like any other. AN UPLOAD IS HELD WHOLE BY NEITHER END:
  the dialer asks its store for the blob's SIZE — `size()` where the keyspace streams; a store that keeps a blob whole
  says only that it holds it (`has`), since its size is a whole read — which the PROBE says, so a host refuses by it
  (413) before a byte crosses; only once the host answered that it lacks the bytes is a reading opened (`#uploadOne`:
  the rule above), and the dialer pumps the store's chunks into the stream, one read only when the link took the one
  before (`pump`); the host hands the stream to `keep` (src/blobs/pipe.js), a chunk read only when the one before it
  was stored, so a slow store holds the dialer back. What `keep` answers the host maps ONCE (`answerOf` in host.js),
  and the map is the rule: bytes that are wrong are the sender's doing and FINAL — `short`, `long`, `mismatch`, and a
  stream the transport failed with 400 (cut short of its announced size, or past it) or 499 (its sender let go): 400
  `BAD_BLOB`/`BLOB_MISMATCH` through `refuseCall`. A stream that broke on its way is NO word on the bytes — 408 (this
  reader idle past wrpc's `streamIdleTimeout`), 413 (the sender too far ahead: a peer whose wrpc is older than 3.1 and
  does not pace), the connection — and neither is a store that failed: 503 `STREAM_STALLED`/`STORE_FAILED` through
  `coded` (no refusal: `sync.blobPut.failed`, never counted as one), which the dialer tries again (`FINAL_UPLOAD` is
  400, 403, 404, 413 and stays so — a 413 from a host is always a size). One told as the other dropped an upload for
  good, or asked for a forgery again for ever. The dialer's own read failing under the pump lets go of the stream and
  throws THE READ'S error — the host's 400 for a stream its sender cut is swallowed — so the upload is kept. The cap
  of one upload is the lower of `limits.bytesPerBlob` and the store's `maxBytes` (MAX_BLOB_BYTES where the store keeps
  a blob whole), and 64 MiB where the unit says NOTHING (`normalizeLimits` sets no default, the key's absence is what
  `blobPut` reads): a store that takes gigabytes does not open a host to them unasked. The host lets go of the stream
  whatever it answers (`terminate()` in a `finally`), which wrpc tells the dialer: its writer stops, so a refusal or
  bytes the host holds already leave the rest unsent — syncom keeps no stop of its own. A DOWNLOAD is the same the
  other way: the host's `blob` — over a connection without a stream it asks the SIZE first where the keyspace tells
  one, and refuses a blob past `MAX_INLINE_BLOB` with no reading opened — asks `streamed(store).read()` and pumps the
  store's chunks into the stream it announced, a tick on (`pumpLater`: the caller attaches its reader first), a read
  failing under it letting go of the stream — the reader hears wrpc's 499; and the dialer's `fetchBlob` hands the
  stream to `keep` over ITS store and answers `{ size, via }`. What `keep` answers there means something else than at
  a host, and the map is `fetchBlob`'s: `stalled` (the stream broke — never `sync.blob.mismatch`) and bytes that are
  wrong (`short`, `long`, `mismatch`: warned) are both THE NEXT PEER'S TURN — and so is a peer that names a size past
  what this node's store takes: a SIZE IS A PEER'S WORD (`{ next }` with `ALX_ERR_BLOB_TOO_LARGE`, the stream let go
  of: thrown, one hub's `size: 2**40` kept an honest hub behind it from ever being asked), which the fetch throws only
  where no peer served the blob — while what is this node's own, its store failing (`store`, thrown as it is), ends
  the fetch: no other peer mends it (`#askForBlob`: `take` answers `{ done }` or `{ next }`, and what it throws is the
  fetch's). One transfer a digest (`#fetching`): whoever asks meanwhile waits for it. `fetchBytes` is the WHOLE fetch
  — collected, hashed, put, the bytes answered even where the put failed — for a reader that answers a Uint8Array
  (`db.attachments.get`), within MAX_BLOB_BYTES. Over a connection without a stream a host answers base64 inline up to
  `MAX_INLINE_BLOB` (4 MiB; named.js) and 413 `NEEDS_STREAM` past it — the size known from the reading, the blob never
  read whole to be refused. Base64 in the call is what remains where no stream goes (a text-only transport — SSE — a
  `MemoryLink` without `streams`), and it is bound the same in BOTH directions: a host refuses a `blobPut` whose text
  is past `MAX_INLINE_BLOB` (413 `NEEDS_STREAM`), and a dialer reads no such blob at all — `needsStream` is thrown
  from the size the probe was made with, before a reading is opened (it was `collect` and `toBase64` of the whole: a
  gibibyte was this node's memory three times over) — the entry `parked` (said once: `ALX_ERR_BLOB_UPLOAD_FAILED`,
  `retry: true`, the cause `ALX_ERR_STREAMS_UNSUPPORTED`) until the peer is greeted anew (`recheck`: the link is
  another, and may carry a stream). One message of the whole blob was what a transport's message limit refused (16 MiB
  on wrpc's uWebSockets.js engine; a blob may be 64 MiB) and what nothing paced.
- **A URL is a request this node makes, so a host's answer is held to what a URL may be.** Under `sync.direct` a
  dialer adds `direct: true` to `syncom/blob`, and a host that answers URLs (`unit({ direct })`, refused when made
  over a store without `presign`) answers `{ digest, size, url, expires }` in place of the bytes (`signedBlob`,
  host.js: the URL says of its response what bytes say, `responseOf(null)` — an octet-stream to download, whatever the
  object says of itself: a transfer's URL is a peer's to fetch, never a page's to show) — AFTER the door and through
  the store's own `check`, so a blob not named or not there stays the one 404, and a store that cannot sign
  (`sync.blob.sign.failed`) serves the bytes: `direct: true` asks, never requires. The store is the seam's
  `blobStore()`, a follower's too. The dialer takes a URL ONLY as the answer to a call that asked for one (unasked:
  `ALX_ERR_BAD_PAGE`, the next peer's turn) and asks it through direct.js, the whole policy (`urlOf`, the owner's
  decision of 2026-12-13): `http(s):` and nothing else (`blob:<a named origin>/…` has that origin and is no request to
  it); `origins`, where any is named, the WHOLE list; none named, `https:` and — under Node.js, `isPublicHost` of
  direct-body.js, the browser's half taking every host — no address written as numbers, no loopback, no name of a
  private network (any `https:` was asked once: a host answered `https://10.0.0.7:6443/…` or a cloud's metadata
  address and this node made the request from inside its network; a NAME that resolves there is not told apart — the
  `fetch`'s to guard, said in the guide and SECURITY.md); no user or password, `redirect: 'error'`, `credentials:
'omit'`, an upload a PUT whose headers are the store's own (`x-amz-*`) and a type that is `application/octet-stream`
  alone, an idle timer rearmed whenever a byte is SEEN to move (a blob of gigabytes has no total time): a download's
  chunks as they come, and an upload's body as the request pulls it — which is why the Node.js body goes a `PIECE` at
  a pull whatever the store's chunks are (handed a chunk whole, a store that reads a blob as one chunk had one pull,
  and `timeout` was the time of the whole upload). A browser's Blob goes with no word to the page at all, so nothing
  can be seen to move: its body answers `span` and `directPut` gives the request `timeout` a mebibyte for the whole of
  it (`within`) instead. Progress is the request's to say for the same reason (`sent(bytes)` from the body's pulls,
  `#teller` in transfers.js — never the chunks the body was handed: laid together first, a Blob had told the whole
  upload done before a byte left; in a browser a direct upload tells once, when it went). Nothing trusts the bytes: a
  download goes through `keep`. A URL that fails is `ALX_ERR_DIRECT_FAILED`, never thrown to a caller: `#noDirect`
  says it (`sync.direct.failed`: the peer's url, the digest, the `direction`, the `reason` — `'absent'` for the host's
  409 — and of what the fetch threw `cause: { name, code }` ALONE: a fetch's message names the URL it could not reach,
  a browser's and many an application's wrapper, and that URL is signed — never log the error, its message or its
  stack there), sets `peer.direct` false until the next hello (`peers()[i].direct`, `asksDirect`), and the SAME peer
  is asked once more without `direct`; bytes that are not the digest are a mismatch like any other AND a URL that
  failed (`directFailed('mismatch')` from `#mismatched`): the same peer is asked once more without `direct`, exactly
  as after a URL that answered nothing — what a host sees next must not tell it whether its URL answered (next peer
  after a mismatch, the same peer after a failure, was an oracle for what answers inside this node's network). AN
  UPLOAD is the same the other way: `#upload`'s probe says `direct: true`, `blobPut` answers `put` (`signedPut`, for
  exactly `size` bytes of the digest) only after ITS door, and the dialer sends the bytes (`#putDirect`) and says
  `done: true`. THAT WORD IS NEVER BELIEVED, AND CHECKED ONLY FOR A URL THIS SESSION WAS SIGNED (`uploaded`, host.js):
  `signedPut` notes the digest on the session (`state.signed`, `MAX_SIGNED` of them, one use each), and a `done` with
  no such note is answered as a probe is — `store.has`, nothing read — because the check is a HEAD and, where the
  store kept no SHA-256 of the whole (every blob that came over the link), a read of the blob: a peer that repeated a
  150-byte call had a host read a blob it held as often as it liked. One check a digest at a time (`host.verifying`).
  Nothing under the digest is 409 `NOT_UPLOADED` through `coded` — no refusal; `#sendBytes` reads the blob ANEW and
  sends it over the link, what the URL's request read being spent — and the store's own SHA-256 of the object, or the
  blob read back and hashed, decides between `have: true` (then `landed`) and 400 `BLOB_MISMATCH` with the object
  removed. Only bytes PROVEN wrong are removed, never by the `size` a peer says: a blob is one for every record naming
  its digest. The cap is held where the URL is signed. The body is the platform's split (direct-body.js; the browser
  half a Blob, none past 64 MiB). `transfer` says `via: 'direct'`. A LINK for a reader (`link: true`, `blobLink`) is
  src/attachments/CLAUDE.md's rule.
