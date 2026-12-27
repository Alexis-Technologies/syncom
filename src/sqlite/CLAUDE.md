# src/sqlite/CLAUDE.md — SQLite

The engine over SQLite, Node only. The engine contract and the rules of the core are in [src/CLAUDE.md](../CLAUDE.md); what holds for the whole repository is in [CLAUDE.md](../../CLAUDE.md).

## Layout

```
src/sqlite/sqlite.js      @alexify/syncom/sqlite — sqliteEngine({ file, database, driver, durable, poll }): the engine over one SQLite database
                          — kv (p, ns, key), records (p, sid) as JSON text with the rowid its `_id` and its count of writes `rev`, pieces
                          (p, sid, name), copies (p, tag, sid), log (p, s, seq) a slot's with
                          the group's first seq, meta (p, key) for the log's index and segments and the catalog's head, catalog (p, sid) a row
                          per record, blobs (p, digest) a blob's head and blob_parts (p, id, n) its bytes, uniques (p, entity, key,
                          value) a unique key's reservation, changes (p, n) a slot's write set for the others to hear; one transaction per
                          write set and per log group, a statement per listing, every statement through the file's one lane; many writers
                          (`concurrent`): a slot's log, a set checked in its BEGIN IMMEDIATE, a group's `with`, `db.changes` polled by
                          `PRAGMA data_version` — requires engine.js, local-id.js, blobs/chunked.js, errors.js, concurrent.js, random.js, changes.js only
src/sqlite/changes.js     noteSet(tx, path, writer, sids, count): a slot's write set noted as a row of `changes` in its transaction, the
                          old rows trimmed; changesHub({ serial, statement, poll }): the rows read for every subscription of an engine
                          where `PRAGMA data_version` moved or a set of this connection's kicked, on one timer that rests; the
                          statements of the `changes` table, isMissingRow — requires errors.js only
```

## Rules

- **`node:sqlite` is required inside the factory, never at the top.** The module is experimental in Node (a warning
  at the require, which the engine does not silence: `node --no-warnings=ExperimentalWarning`, or a driver), and an
  engine given a `driver` or a `database` must load nothing of it. A driver is duck-typed — `exec(sql)`,
  `prepare(sql)` → `{ run, get, all }`, an optional `close()` — and every result is awaited, so better-sqlite3,
  expo-sqlite and a promise-returning wrapper all fit (`tests/engine.sqlite.test.js` runs one). A row for "none" is
  `undefined` or `null` (`none`). A parameter is a text, a number or null — never `undefined` or a boolean, which
  SQLite refuses to bind.
- **One connection, one lane — and one lane a file.** Every statement goes through `serial`: a transaction awaits its statements one by one
  (a driver may answer with promises), and nothing else may run on the connection between `BEGIN IMMEDIATE` and
  `COMMIT` — a read outside the lane would see the set before it is committed, a second write set would nest. A write
  set that throws is rolled back whole and the connection serves the next — a `COMMIT` that fails (BUSY, FULL, an I/O
  error) is rolled back the same, or the connection would hold an open transaction for good. A file another connection
  holds past `busy_timeout` (`BUSY_TIMEOUT`, 5 s: another process in a long transaction) is said with a code
  (`fileBusy`: ALX_ERR_ENGINE_UNREACHABLE `reason: 'busy'`, SQLite's error its `cause`) — it was the driver's bare
  "database is locked"; any other failure of the file is handed on as it is. `log.load` is a `read`:
  the lane alone, no transaction (nothing of this connection runs between its statements). A log row that does not
  parse at open is counted `corrupt`, left out and said (`log.row.unreadable`, `health.lost`); a meta row that does
  not is none (`log.meta.unreadable`). The segments list in memory moves once the medium has it. Every engine of the
  process over one file (by its name as given; `:memory:` and a `database` given have a lane of their own) shares the
  file's lane (`takeLane`, held from an engine's first statement to its close, dropped with the last engine — an entry a
  file name once lasted the process): node:sqlite answers at once, so a `BEGIN IMMEDIATE` behind another connection's open
  transaction on the same thread would sleep out its `busy_timeout` while the holder cannot go on — two engines over
  one file in one process are two connections that never interleave a statement. A lane lets the event loop run
  (`setImmediate`) between two of its steps once it kept it `YIELD_AFTER` ms (8; never inside a transaction): node:sqlite
  answers at once, so a run of awaited writes was microtasks alone and no timer fired — a slot's beat starved until an
  opener took a live writer's slot (decision 8 of review №12). `getMany` is one statement over
  `json_each(sids)` (never a spread of the sids into parameters); `sids` a range over the primary key (`sid > ?`, sids are
  ASCII, so SQLite's byte order is JavaScript's); a listing of keys or copies is sorted here.
- **The file is the engine's, the path a row's first key.** Every table starts with `p`, so one file serves many
  databases (a mesh in one process over `:memory:`) — on ONE lane: a hub with many databases on one connection
  serializes every statement of every database behind every write set, so a database that must not wait on the
  others gets an engine (a connection, a file) of its own — and `remove(path)` is one `DELETE … WHERE p = ?` per table in one
  transaction. `close()` closes a connection the engine opened and the next call opens the file again (a `:memory:`
  database starts over); a `database` given is never closed and keeps its settings — no pragma of the engine's reaches
  it but `durable`. `destroy()` deletes the file with its `-wal`/`-shm`. `durable: true` on any database sets `PRAGMA
synchronous = FULL` for the connection; a connection the engine opened gets `journal_mode = WAL` for a file,
  `synchronous = NORMAL` and a `busy_timeout`.
- **A blob is a head row and its bytes rows of `blob_parts`.** `blobs` is `chunkedBlobs` (src/blobs/chunked.js) over
  two tables: `blobs (p, digest)` → `id, size, count`, and `blob_parts (p, id, n)` → a BLOB of `BLOB_PART` (1 MiB) as
  the driver's binary (`node:sqlite` answers a Uint8Array; an injected driver must take and answer one). A blob
  passes the engine a part at a time, a statement each, outside the write set; a head is looked for and laid in one
  transaction on the lane, never over another. `blob_parts` is a table WITH rowids (as `records` is, the next rule):
  a megabyte a row is no row for a key's own tree — 64 MiB of parts read in 53 ms WITHOUT ROWID against 12 with, and
  written a third slower (measured, 2026-12-12; a part of 256 KiB changed nothing). Both are in `TABLES`, so `remove(path)` sweeps them with
  the rest (a new database at the path never holds old bytes), and `has` reads a head — never a part.
  `estimate()` is `page_count × page_size` (the file, every database
  in it) and the free space of the file's volume (`statfs`; none for `:memory:` or a connection given).
- **A record's `_id` is its row's rowid, and nothing writes the row anew.** `records` is
  `id INTEGER PRIMARY KEY AUTOINCREMENT` with `UNIQUE (p, sid)`: a rowid is never handed out twice, whatever was
  deleted (a plain rowid is the largest one plus one — the newest record removed and made again got its rowid back),
  and the rowids count across every path of the file. A record is written by `UPDATE … RETURNING id, rev` where it is
  there and `INSERT … ON CONFLICT (p, sid) DO NOTHING RETURNING id, rev` where it is not (`putRecord`) — never INSERT OR
  REPLACE, which deletes the row and makes another rowid; the statement the row says is likelier goes first (an
  UPDATE where it names the `_id` the core read, an INSERT where it names none) and the other only where the first
  wrote nothing — one statement for a write the row foresaw, two for one it did not; a rowid an INSERT answered is
  what the set `assigned`. The upsert's `DO UPDATE … RETURNING` cannot be told from an insert (both answer the rowid,
  and `last_insert_rowid()` keeps an earlier insert's), which is why it is two statements. An INSERT that does nothing
  still spends a value of the sequence: a gap, never a repeat. A rowid is read back as a number, whatever the driver
  answered (`Number`, a BigInt too).
- **A reservation is a row of `uniques`, in the set's transaction.** `uniques (p, entity, key, value)` → `sid`, WITHOUT
  ROWID like the other keyed tables, in `TABLES` (swept by `remove(path)`): the set's `drop`, `remove` and `put` (an
  `INSERT OR REPLACE`: no rowid to keep) run first in its transaction and roll back with it. A listing is one statement
  over the key's range, `value > ?` only where `after` is given (a value may be `''`), in the primary key's BINARY order
  — the UTF-8 bytes', which is code-unit order but where a character past U+FFFF meets one of U+E000–U+FFFF.
- **Many writers: a slot's log, a record's count, a set checked inside its `BEGIN IMMEDIATE`.** `concurrent` is
  true for every SQLite engine: the instances of a database are the handles of this engine and of every other
  connection to the file — another engine of the process, another process (WAL, the `busy_timeout` the engine sets
  FIRST, before `journal_mode`, since another process may hold the file) — and for `:memory:` this engine's handles
  alone. `open(path, { slot })` (`isSlot`, an ArgumentError otherwise) keys the handle's log by the slot (`s`,
  `''` without one; every log statement names it; the index and segments are `index:<slot>`/`segments:<slot>`) and
  leaves every other store the path's. A record row carries `rev`, 1 at its INSERT and `rev + 1` at every UPDATE,
  both RETURNING it: `get`/`getMany` answer it beside `_id` (never in the text: a stored object read back is written
  `withoutLocalId`), and a set answers `revs` for EVERY record it wrote — the statement hands it, no read — where
  MongoDB answers them only where a row is based on one. A row's `rev` and a claim are checked by `conflictsOf` as the
  transaction's first statements (`basedOf` refuses a rev that is no count before it begins): the transaction holds
  the file's one write lock from its BEGIN IMMEDIATE, so what it read stays so until its COMMIT, and a conflict
  (`ALX_ERR_WRITE_CONFLICT { sids, uniques }`, everything that moved) writes nothing. `log.append`'s `with` is that set
  landed in the group's transaction ahead of its rows: the answer `{ assigned, revs }` where it was `true`, a
  conflict or any failure to `onFail`. `basedOf(batch)` takes the removals at a rev too (`[sid, rev]`,
  `sidOfRemoval` wherever a removal's sid is read), and a reservation's removal that names its holder is
  `uniqueRemoveHeld` (`AND sid = ?`). A slot's handle is opened as the HOLDER of the slot's lock
  (`open(path, { slot, holder })`, `{ name, id }` of the kv lease, `isHolder`): every writing transaction of it
  (`writing`: a group, a set, a seal, a drop, a scrub, the catalog's save) and every writing statement (`put`: a kv
  put or removal outside the `locks` and `waits` namespaces (`isMediums`: a named lock's keys and its waiters' tickets are the medium's), a piece, a copy, the index — a transaction of its own then) reads
  the lock's row of `kv` first (`holds`), under the file's write lock, and an id that is not the holder's is
  `slotLost`: ALX_ERR_LEASE_LOST with `slot`, nothing written. A handle without a holder pays nothing (`writing` is
  `transaction`, `put` is `run`). A blob's rows are not asked: content-addressed, laid never over another.
- **The catalog's rows ride in a set (`catalogRows`).** `landCatalog` runs in the set's transaction after its records: `remove`, then `put` — a row of a record the set INSERTED stored with its rowid as `_id` (`assigned`), one laid at a rev only where `recordRevs` reads that rev under the write lock (skipped otherwise). `catalog.rows()` lists the table whatever the head says; a row that does not parse is no row (`catalog.row.unreadable`), never the whole listing's failure. A set of rows alone notes no change (no record moved).
- **A slot's set is noted; the others poll for it.** A handle opened with a slot draws a writer's token
  (`randomText`) and notes every set that writes or removes a record as a row of `changes` in the set's transaction:
  `n` one up from the path's last (`MAX(n) + 1` under the write lock, so a path's rows are consecutive — never
  AUTOINCREMENT, whose numbers count across paths), the token, the sids, `Date.now()`. A handle without a slot (one
  writer, the core's lock handle, a follower) notes nothing, so one writer pays no row, and its `changes` hears every
  slot's rows (no token of its own to leave out: a follower of several writers subscribes there). `db.changes.subscribe`
  takes its cursor as the path's last `n` in a step of the lane queued at once (ahead of anything the subscriber reads
  after it); ONE timer an engine (unref'd, while anything listens — and RESTING, `restingTimer`: `poll` ms apart, 50, while there is news, twice as far after every poll that found none, up to `IDLE_POLLS` polls) reads `PRAGMA data_version` — it
  moves where ANOTHER connection committed — and a set of this connection's own kicks a poll at once where another handle of the engine listens (`kick(writer)`: the
  version does not move for it, and a handle's own rows are no news to itself); where either moved, every subscription reads the rows past its cursor and hears the
  sids of every row another token wrote as ONE message, `{ p, records }`. A row missing past the cursor (`n` not the
  cursor's next: a trim) or one that does not read ends the subscription with `{ error }` ALX_ERR_FOLLOW_LOST `reason:
'trimmed'`, and a poll that fails ends every subscription with its error: the core subscribes again and reads every
  record again. A handle trims at its first note and every 256th: rows older than a minute (`CHANGES_KEEP`), the
  path's last kept so `n` never starts over. `handle.close()` ends its subscriptions; `engine.close()` ends every one,
  unheard — a poll would open the file again (after a `destroy()`, a new empty file).
