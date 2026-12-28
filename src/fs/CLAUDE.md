# src/fs/CLAUDE.md — The files engine

The engine every fsi becomes: today's layout, byte for byte. The engine contract and the rules of the core are in [src/CLAUDE.md](../CLAUDE.md); what holds for the whole repository is in [CLAUDE.md](../../CLAUDE.md).

## Layout

```
src/fs/fs.js              @alexify/syncom/fs — filesEngine() over the platform's backend or the one given, defaultFsi, read, write, exists, remove, list, isFsi; the Node.js root exports them too — requires
                          backend.js, files.js, fsi.js only
src/fs/over.js            engineOver — the engine of a database opened with a backend or with nothing: the core's default in Node.js, /all's everywhere — requires backend.js, fs.js only
src/fs/files.js           filesEngine(fsi) — open(path, { durable }) wraps the fsi with withSync (or says
                          durable.noop): a kv namespace is a directory under the path and a key a file in it,
                          a record data/<sid>.json (its `_id` the last member), its pieces data/<sid>~<n>.json, a folded tombstone
                          tombstones/<sid> (a kv key: no suffix), a tag's copies tags/<tag>/data/<sid>.json, the `_id`s' counter ^ids.json
                          in the root, a unique key's reservation uniques/<64 hex of SHA-256> (`{ entity, key, value, sid }`, written
                          whole); write(batch) moves the counter where it makes a record, then lands the reservations, then the kv puts,
                          then the copies, then each record (its new pieces, its file, the pieces it drops), then the kv
                          removals — not atomic; remove(path) is the sweep a branch drops with; db.log is the journal store below —
                          an attachment's bytes blobs/<digest> as base64 text (an fsi carries text; the digest checked at the door,
                          src/blobs/door.js) — requires backend.js, engine.js, local-id.js, blobs/door.js, layout.js, write-set.js, shape.js,
                          errors.js, journal.js, crypto/pem.js, crypto/digest.js only
src/fs/journal.js         createJournalStore(fsi, path): the op log's medium — open groups as journal lines (or a file each), sealed
                          segments with a trailer, corrupt/, index.json; load/append/seal/sealed/segments/drop/saveIndex/scrub; the
                          file format (fileOf/readFile/segmentOf/readSegment) lives here — requires crc32.js, header.js, errors.js only
```

## Rules

- **A browser database names its engine.** src/default-engine.js opens the files engine where none is given, and its
  browser twin refuses, naming `idbEngine()` and `filesEngine()`: the engine and OPFS are 10 KB a page over IndexedDB
  never runs, and nothing tells a bundler which of the two is meant. So no module the browser entry reaches requires this
  folder or src/fsi.js (tests/package/blocks.test.js) — what a file's text is, src/log.js does not know either. /all has
  both and opens over OPFS by default: it hands `engineOver` in the options (`[ENGINE_OVER]`, src/engine-over.js), never a
  global. Two files engines over one backend are one medium (`engine.fsi`, `#engineOf` in src/database.js): a second open
  of a path in one process meets the first whichever way each was opened.
- **Nothing on disk changes but a name's case — and a record's `_id`.** A database opened through `createDatabase({ fsi })` is
  `filesEngine(fsi)`, and every file is where it was before the engines: the fixture tests that alter files by hand
  (`tests/log.test.js`, `tests/storage.pieces.test.js`, `tests/suites/tags.js`) are the proof. A new store or key of the
  contract maps onto a directory and a file here, never onto a new format. The additions are the `_id` — a member of
  the record's file and a counter beside the root's keys (the next rule) — and a unique key's reservations, files of
  a kv namespace (the rule after it).
- **A record's `_id` is its file's last member, counted by a file no key is.** `withId` lays `"_id":n` in before the
  text's closing brace — the last of a key is the one JSON.parse keeps, so a stored object's own `_id` never wins —
  and `raw(sid)` takes it out again (`idIn`), answering the text as it was handed in (a tag's copy, a copy to another
  engine carry none); a text row that parses to a record is stringified again (as the other engines read one back:
  the text the `_id` is laid in is always JSON.stringify's), one that is no record is kept as it is and gets none, a
  file written by hand without one reads without one and gets one at its next write. A row that names its `_id` (the one the core read) is taken at its word, with no
  read; one that names none costs a read of the file it rewrites — unless it says `fresh` (src/engine.js: the core read the file and found none), which is taken at its word too: an insert read its absent file twice. The counter is `^ids.json` in the root, `{ "to": n }`:
  `^` then a letter is no spelling `fileName` lays down, so no key is it, `kv.list('')` never lists it (a copy, a
  drop's look for strays, a branch's look for files see nothing of it) and `remove(path)` sweeps it with the root.
  It is written FIRST in a set that makes a record past the instance's block, `IDS_BLOCK` (256) past what the set
  needs, atomic: every `_id` a record file carries is at most `n` at every moment, so a crash or another process
  counts on from `n + 1` — a block's rest is skipped, never handed out twice — at a file write per block, not per
  record. A block is taken one at a time (`reserving`), from past the file, this instance's block and its count,
  so two instances one after the other never hand out one `_id`. Where the file is not there or does not read, the
  record files say how far the count went (`highestId`, a read of each, once per instance): the robust way over
  recovering at every open, which would read every record file of every database to open it.
- **A reservation is a file named by what it reserves, beside the core's keys of its namespace.** The `uniques` store
  is the kv namespace `uniques`: a reservation's file is the 64 hex digits of the SHA-256 of `[entity, key, value]`'s
  JSON (`reservationFile`: `sha256` of src/crypto/digest.js, a promise on both platforms) — a value is any text of
  any length, a file name is not — and its text `{ entity, key, value, sid }`, written `atomic` (a file is the reservation
  or nothing; a set's puts `WRITES_AT_ONCE` at a time, a backfill being a file a value), read back as `ALX_ERR_CORRUPT` (`key` the file) where it is none, never as a value nobody holds. The
  core keeps its own keys there too (`keys.json`, the keys reserved): `list` and `drop` take a name of 64 hex digits
  alone, and read the namespace whole — a name says nothing of its key; `count` lists those names and reads no file. `kv.list('uniques')` lists both. Over a sealed
  backend (`atRest(fsi)` says `sealed: true`) the engine keeps none (`uniques: false`): a name is an unsalted digest of
  a value, which would confirm a guessed one.
- **A name is a file of its own on every file system.** macOS and Windows fold case by default: `Abc` and `abc` were one file,
  and one record's write was the other's. `fileName`/`nameOf` (files.js) lay every key, sid, piece's name, tag and namespace part
  down lowercase with `^` and a bitmap of its capitals after it (`abc^1`), mark a Windows device name and a trailing dot or
  space the same way, double `^` and write `<>:"|?*` as `^%xx` — a plain lowercase name is itself, so every file the core
  names stays where it was. A listing reads back only a canonical spelling (`nameOf` re-encodes and compares). A bitmap, never
  a mark per capital: a peer's 128-character sid of capitals stays a 155-character name, under every file system's 255.
- **A record's file is written in place, so a read of one may find it cut short.** Never atomic (a rename at every landing
  cost a third of the disk's write rate; the log's replay mends a torn one), and what a peer's page lands is in no cache
  until it is written: `records.get` that does not parse waits for the write under way (`landing`) and reads again, and
  says `ALX_ERR_INTEGRITY` only of a file nobody writes that reads the same twice. A new write of a record's file goes
  through `landFile`.
- **The order of a write set is the crash order.** The `_id`s' counter first where the set makes a record past its
  block (the rule above), then the reservations — drop, remove, put — ahead of the kv puts and the records (the
  core's marker of the keys reserved is a kv put of the rows it names), then the kv puts (a chain block before the
  records it names), then the tags' copies (a
  record as it was, before its file changes: a crash between leaves a copy, never a changed record without one), then
  per record the pieces it makes, its file, the pieces it drops (src/entries.js says why), then the kv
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
- **A temporary file a crash left is swept by the next holder of the lock, and by nobody else.** An atomic write
  stages `<name>.<pid>_<start>-<n>.tmp~` beside its target (src/fsi.js `temporary`: the process's own mark in it, a
  pid alone being 1 in every container) and renames it; a process killed between the two left the file for good —
  nothing listed it, nothing removed it. `fsi.sweep(dir)` (optional: node:fs has it, a backend that stages none has
  none; `withSync`, `atRest()` and `layered()` pass it on) takes every temporary file but this process's own out
  of a directory; the database's `sweep()` asks it for every directory that takes an atomic write — never `data`
  nor `tags/.pending/data`, written in place (`WRITTEN_IN_PLACE`): a listing of a million records for nothing — and
  `Database#tidy` calls that once, in the background, when it holds the lock (`storage.temp.swept`, the close
  waiting for it). Never under `lock: false`, never by a reader: only the lock says no other process writes there.
- **A log file is whole or it is nothing.** `fileOf`/`readFile` in src/fs/journal.js
  are the ONLY writer and reader of a log file's text: `{"e":[…],"c":"…"}`,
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
  own entries with the scrubbed ones swapped where the log answers less (a proxy; src/fs/CLAUDE.md) — never short. A wrapper that cannot append a file in place
  (`atRest`: one ciphertext per file) must not pass `append` through.
