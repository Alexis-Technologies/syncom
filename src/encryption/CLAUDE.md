# src/encryption/CLAUDE.md — Encryption

Encrypted records are local. The rules of the core — the op model, the write paths, own keys, the log — are in [src/CLAUDE.md](../CLAUDE.md); what holds for the whole repository is in [CLAUDE.md](../../CLAUDE.md).

## Layout

```
src/encryption/encryption.js  @alexify/syncom/encryption — the sealing plugin (encrypted: true) over src/encryption/{rsa,rsa.browser}.js,
                          and atRest(fsi | engine | store, …), the AES-256-GCM wrapper of a backend, an engine or a blobs store of
                          its own (the cipher, createCipher: seal/open for text, sealBytes/openBytes for a blob); rotateAtRest(engine |
                          { fsi, filesEngine }, { path, from, to, into, wrap }) — the at-rest key rotated by a copy (engines/copy.js),
                          the source fenced with moved.json (ALX_ERR_MOVED)
src/encryption/at-rest-engine.js  atRestEngine(engine, cipher): the engine contract over an engine, every value a ciphertext bound to
                          its place — records as text, pieces, copies, kv, the log's entries and index (its floor in the clear);
                          indexes off; a blob sealed at the blob's place (the digest a name, in the clear) — sealedBlobs, a store
                          of its own sealed by the same function; a cipher of text alone refused; estimate passed through; the
                          files engine refused (wrap its backend) — requires engine.js, sealed-blobs.js, errors.js only
src/encryption/sealed-blobs.js  sealedKeyspace(blobs, placeOf, sealKey, openKey): a blobs keyspace sealed in segments of a mebibyte under
                          a key of the blob's own, the key sealed after them at the blob's place; the stream members where the
                          keyspace under it has them (a session that seals as it is written, a read of the key and of the
                          segments a range lies in); sealedLength, plainLength — requires blobs/door.js, blobs/bounds.js,
                          errors.js only
```

## Rules

- **Encrypted records are local.** `{ encrypted: true }` seals a record for
  this node's key; it produces no op and is excluded from snapshots. Do not
  route an encrypted entry through `applyOp`.
- **At rest, a value is bound to its place — and, under an engine, to its database.** `atRest` seals with the place
  as AES-GCM's additional data — a file's name, or under an engine the database's path, length-prefixed
  (`<n>:<path>/`), then `data/<id>.json`, `data/<piece>`, `tags/<tag>/data/<id>.json`, `<ns>/<key>`, `log/<seq>`,
  `log/index.json` — so a ciphertext copied over another's place, or to the same place in another database of the
  engine (one key serves every path), does not open. What the place does not bind is the VERSION: an older
  ciphertext of the same place opens — the chain (`validate()`) tells a record rolled back, nothing tells a kv text
  or a log entry; say so where at-rest is promised. The keys (an id, a seq, a tag, a kv
  key) and the log index's `floor` stay in the clear: a medium tells a sealed seq from an open one by the floor. The
  engine wrapper writes a record as `text` and reads it through `raw` (a medium keeps a text that is no JSON as it
  is), and a blob as BYTES, never base64 (64 MiB cost 28× its size in heap as text) — the next rule. The files engine
  is never wrapped this way — its journal reads the ops it writes — but at its backend.
- **A blob is sealed in segments, under a key of its own that is sealed at the blob's place.** src/encryption/sealed-blobs.js:
  `segment 0 ‖ … ‖ the last ‖ the key, sealed`. A segment is a mebibyte of the blob (the last what is left; a blob of
  no bytes has one of none), AES-256-GCM under the blob's own random key, 16 bytes longer; its nonce is its index
  and whether it is the last (STREAM: seven zero bytes, 32 bits of index, a byte 1 or 0 — a per-blob key is what
  lets a nonce be a counter), so a segment moved, repeated, left out or cut off the end does not open. The key is
  sealed by the wrapper's cipher (`sealBytes`: iv ‖ ciphertext, 60 bytes for a key of 32) with the place
  `<n>:<path>/blobs/<digest>` as additional data, and lies at the END: a stream's digest is known only once its last
  byte went, and the place names the digest. So `sealedLength(n)` is `n + 16 * max(1, ceil(n / MiB)) + 60`, the same
  for every blob of a length; `MAX_STORED_BYTES` of src/blobs/door.js is `sealedLength(MAX_BLOB_BYTES)`, written
  there as a number (the door carries nothing of the format; tests/encryption.blobs.test.js holds the two equal).
  There is ONE way in and one way out: a blob in hand is sealed by the session that seals a stream, over a session
  that keeps what it is handed, and opened by the read that opens one, over the bytes in hand. A session seals a
  segment only once the next byte shows it is not the last — a full segment is HELD, it may be the last — and the
  commit seals the last and lays the key; its buffer is as long as the blob was said to be (`length`, a hint: a
  stream that runs on grows it to a segment), so a small upload costs no mebibyte. A read is three asks of the
  keyspace under it — the size, the key off the end, the segments the range lies in and no others — and what the
  keyspace answers is held to the range: more, or less, is ALX_ERR_DECRYPT_FAILED, as a blob that is not the key's,
  never sealed, cut or moved is (`key`: bytes carry no mark to tell plain from sealed), told where the read reaches
  it. The sealed keyspace is its own door (a digest, a chunk a Uint8Array, the cap, nothing after a session's
  end): in `atRest(blobsEngine(E, S))` nothing above it is one. A cipher handed to `atRestEngine` by hand has
  `sealBytes`/`openBytes`: a key is sealed as bytes of one length, so a cipher of text alone is an ArgumentError.
- **A key is rotated by a copy, never in place — and the source is fenced.** `rotateAtRest(engine, …)` is
  `copyEngine(atRest(engine, from), atRest(into.engine ?? engine, to), { path, targetPath })`; over a backend — the
  default medium, the files engine, which `atRestEngine` refuses — it is `rotateAtRest({ fsi, filesEngine }, …)`:
  `copyEngine(filesEngine(atRestFsi(fsi, from)), filesEngine(atRestFsi(into.fsi ?? fsi, to)), …)`, the files engine's
  factory handed in because requiring it here would double the subpath (the journal, the log file format). The whole
  node — identity, epoch, vector, heads, every value and blob — lands sealed under the new key where `into` says. Then
  the SOURCE is fenced: `moved.json` `{ to: { path, engine }, at }` in its root namespace, sealed under `from`, which
  `loadIdentity` (src/identity.js) refuses as `ALX_ERR_MOVED { to }` at every open until `dropDatabase` takes the directory —
  the same node id never writes in two places (two instances minting one stream). A copy cut short leaves the source
  whole and its target marked (`copy.json`, copyEngine's, written first and removed last): the next copy into it takes
  the leftovers away first; the same engine and path is refused (a TypeError), as `copyEngine` refuses a target that
  is its source; `moved.json` and `copy.json` are never copied. A sealed record's pair (`encrypted: true`, the `keys/`
  namespace) is not rotated: a new pair is a new node.
- **A blobs store of its own is sealed as an engine's own is — and has to be asked.** `atRest(store)` answers a
  store whose every keyspace is `sealedBlobs` over the store's: the function the engine wrapper lays over an
  engine's own blobs, the same place (`<n>:<path>/blobs/<digest>`), so `atRest(blobsEngine(E, S))` and
  `blobsEngine(E, atRest(S))` keep the same bytes and each opens what the other sealed. The order is the caller's:
  the wrapper outside seals everything, records and blobs; inside, each side is sealed by its own `atRest` or not at
  all. The files engine is the case that bites — it is sealed at its BACKEND, a store beside it is no part of the
  backend, and `blobsEngine(filesEngine(atRest(fsi)), store)` keeps every blob in the clear until the store is
  `atRest(store)` too. A rotation meets the same seam: `rotateAtRest` copies through the engine it is given, so a
  store the caller composed outside the sealed engine is named with `wrap(engine, side)` — laid over the source
  (`'from'`) and the target (`'to'`) before the copy — or the copy carries no blob of it to the new path.
