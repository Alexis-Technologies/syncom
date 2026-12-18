# src/files/CLAUDE.md — The files engine

The engine every fsi becomes: today's layout, byte for byte. The engine contract and the rules of the core are in [src/CLAUDE.md](../CLAUDE.md); what holds for the whole repository is in [CLAUDE.md](../../CLAUDE.md).

## Layout

```
src/files/files.js        filesEngine(fsi), a root export of @alexify/syncom — open(path, { durable }) wraps the fsi with withSync (or says
                          durable.noop): a kv namespace is a directory under the path and a key a file in it,
                          a record data/<sid>.json, its pieces data/<sid>~<n>.json, a folded tombstone tombstones/<sid> (a kv key: no suffix),
                          a tag's copies tags/<tag>/data/<sid>.json; write(batch)
                          lands the kv puts, then the copies, then each record (its new pieces, its file, the pieces it drops), then the kv
                          removals — not atomic; remove(path) is the sweep a branch drops with; db.log is the journal store below —
                          an attachment's bytes blobs/<digest> as base64 text (an fsi carries text; the digest checked at the door,
                          src/blobs/door.js) — requires backend.js, engine.js, blobs/door.js, layout.js, write-set.js, shape.js, errors.js,
                          journal.js, crypto/pem.js only
src/files/journal.js      createJournalStore(fsi, path): the op log's medium — open groups as journal lines (or a file each), sealed
                          segments with a trailer, corrupt/, index.json; load/append/seal/sealed/segments/drop/saveIndex/scrub; the
                          file format (fileOf/readFile/segmentOf/readSegment) lives here — requires crc32.js, header.js, errors.js only
```

## Rules

- **Nothing on disk changes but a name's case.** A database opened through `createDatabase({ fsi })` is `filesEngine(fsi)`, and
  every file is where it was before the engines: the fixture tests that alter files by hand (`tests/log.test.js`,
  `tests/storage.pieces.test.js`, `tests/suites/tags.js`) are the proof. A new store or key of the contract maps onto a
  directory and a file here, never onto a new format.
- **A name is a file of its own on every file system.** macOS and Windows fold case by default: `Abc` and `abc` were one file,
  and one record's write was the other's. `fileName`/`nameOf` (files.js) lay every key, sid, piece's name, tag and namespace part
  down lowercase with `^` and a bitmap of its capitals after it (`abc^1`), mark a Windows device name and a trailing dot or
  space the same way, double `^` and write `<>:"|?*` as `^%xx` — a plain lowercase name is itself, so every file the core
  names stays where it was. A listing reads back only a canonical spelling (`nameOf` re-encodes and compares). A bitmap, never
  a mark per capital: a peer's 128-character sid of capitals stays a 155-character name, under every file system's 255.
- **The order of a write set is the crash order.** The kv puts first (a chain block before the records it names), then the
  tags' copies (a record as it was, before its file changes: a crash between leaves a copy, never a changed record
  without one), then per record the pieces it makes, its file, the pieces it drops (src/entries.js says why), then the kv
  removals. A files write set is never atomic (`capabilities.atomicBatch` false): the log append stays the commit point and
  a failed landing is `ALX_ERR_UNPERSISTED`, as it always was.
- **A name is a file: checked first, sorted after.** A namespace, a key, a tag, a piece's name reach the backend only as
  `isKvKey` admits them (src/engine.js: no separator, no `..`, no control character) — `kv.*`, `pieces.*`, `copies.*` and
  `write` refuse the rest with a `TypeError` (a rejection, never a throw) before a path is made of it. The backend lists
  in its own order (a hash on ext4; `a-b.json` before `a.json` by name), so `records.sids` and `copies.sids` collect every
  name, sort, and page after: a sid order a listing by file name would not give.
- **The journal rebuilds nothing from less than it held.** `scrub` and the rewrite after a failed append take the entries
  of a file from the log where it answers the whole range, else from the file's own text — a segment read back, a group's
  line parsed — with the entries at the scrubbed seqs swapped for what the log hands back (`entriesBetween(seq, seq)` is
  all a store is handed for certain: a proxy sends those alone). A file that is whole neither way is left as it is and
  said out loud (`log.journal.unrewritten`, `log.segment.unscrubbed`), never written short.
- **`durable` is the engine's, at `open()`.** `open(path, { durable })` wraps the backend with `withSync` (src/backend.js)
  where it has `sync` — every write, `create` and `append` followed by one fsync — and logs `durable.noop` at debug where
  it has not; the database's `fsi` (`db.fsi` of the engine's database) is the wrapped backend, `engine.fsi` the one
  given. The database never wraps: a files engine built by hand (`filesEngine(fsi)`, over `atRest(fsi)`, served over a
  port) is as durable as the one it builds, and nothing is synced twice. The root's `defaultFsi` (src/index.js) is the
  platform's backend whole — node:fs's `sync`, `create` and `append` included — what a backend built by hand starts from;
  the three are not root exports by name (`sync` is the replication plugin's in `/all` and `/sync`).
- **A log file is whole or it is nothing.** `fileOf`/`readFile` in src/files/journal.js
  (src/log.js re-exports them) are the ONLY writer and reader of a log file's text: `{"e":[…],"c":"…"}`,
  the entries positional (`[seq, fp, header, payload, rest?, flags?]` — the header the
  text `link` fingerprinted, handed to `log.enqueue` as `headers`; `opOf` in src/header.js
  reads an op back) and `c` the CRC-32 (src/crc32.js) of their text, last, checked BEFORE
  they are parsed. A segment (`segmentOf`/`readSegment`) is the lines its groups were
  journaled as — each open group keeps its `line` until sealed, and a scrub or a rewritten
  journal writes it again first (`lineOf` in journal.js, LOG-10) — and a trailer `{"lines","to","c"}`, read
  whole or not at all; a mismatch is
  `log.segment.unreadable`/`log.open.unreadable` with `reason: 'checksum'`,
  counted in `corrupt`, never read in part — an open group file so is moved to `log/corrupt/`,
  never deleted; a read that fails other than ENOENT fails the open (`readOrNull`, `ALX_ERR_CORRUPT`). A file without a hash is not
  whole. The segments are what the directory lists — the index names none and is written where
  compaction dropped something; a gap among them is `log.segment.missing`. Where the fsi has `append` the open groups are a JOURNAL, a log file per
  line: `open/<pad(first)>-<session><counter>.jsonl` — a name no failed
  group's line is in, begun again at every roll (`#seal`) and after a failed
  append (`append` in journal.js), removed once none of its groups is open. The journal's `groups`
  holds the groups `{ first, last, file, line }` — each with the line it was journaled as, until it is
  sealed (LOG-10) — never the files. `load` (`loadSegments`, then `loadOpen`)
  reads the names NEWEST FIRST and `adopt` keeps the first copy of a seq —
  that is what shadows the line of a group whose append failed after it
  landed (its seqs went to a newer journal); a torn LAST line is left out
  (`log.open.torn`), a line inside that does not read is `#isLost`; a later
  open never appends to an older journal. `scrub` rewrites a segment or a journal whole — from the file's
  own entries with the scrubbed ones swapped where the log answers less (a proxy; src/files/CLAUDE.md) — never short. A wrapper that cannot append a file in place
  (`atRest`: one ciphertext per file) must not pass `append` through.
