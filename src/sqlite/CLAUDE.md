# src/sqlite/CLAUDE.md — SQLite

The engine over SQLite, Node only. The engine contract and the rules of the core are in [src/CLAUDE.md](../CLAUDE.md); what holds for the whole repository is in [CLAUDE.md](../../CLAUDE.md).

## Layout

```
src/sqlite/sqlite.js      @alexify/syncom/sqlite — sqliteEngine({ file, database, driver, durable }): the engine over one SQLite database
                          — kv (p, ns, key), records (p, sid) as JSON text with the rowid its `_id`, pieces (p, sid, name), copies
                          (p, tag, sid), log (p, seq) with
                          the group's first seq, meta (p, key) for the log's index and segments and the catalog's head, catalog (p, sid) a row
                          per record, blobs (p, digest) a blob's head and blob_parts (p, id, n) its bytes, uniques (p, entity, key,
                          value) a unique key's reservation; one transaction per write
                          set and per log group, a statement per listing, every statement through one lane — requires engine.js,
                          local-id.js, blobs/chunked.js, errors.js only
```

## Rules

- **`node:sqlite` is required inside the factory, never at the top.** The module is experimental in Node (a warning
  at the require, which the engine does not silence: `node --no-warnings=ExperimentalWarning`, or a driver), and an
  engine given a `driver` or a `database` must load nothing of it. A driver is duck-typed — `exec(sql)`,
  `prepare(sql)` → `{ run, get, all }`, an optional `close()` — and every result is awaited, so better-sqlite3,
  expo-sqlite and a promise-returning wrapper all fit (`tests/engine.sqlite.test.js` runs one). A row for "none" is
  `undefined` or `null` (`none`). A parameter is a text, a number or null — never `undefined` or a boolean, which
  SQLite refuses to bind.
- **One connection, one lane.** Every statement goes through `serial`: a transaction awaits its statements one by one
  (a driver may answer with promises), and nothing else may run on the connection between `BEGIN IMMEDIATE` and
  `COMMIT` — a read outside the lane would see the set before it is committed, a second write set would nest. A write
  set that throws is rolled back whole and the connection serves the next — a `COMMIT` that fails (BUSY, FULL, an I/O
  error) is rolled back the same, or the connection would hold an open transaction for good. `log.load` is a `read`:
  the lane alone, no transaction (nothing of this connection runs between its statements). A log row that does not
  parse at open is counted `corrupt`, left out and said (`log.row.unreadable`, `health.lost`); a meta row that does
  not is none (`log.meta.unreadable`). The segments list in memory moves once the medium has it. `getMany` is one statement over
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
  and the rowids count across every path of the file. A record is written by `UPDATE … RETURNING id` where it is
  there and `INSERT … ON CONFLICT (p, sid) DO NOTHING RETURNING id` where it is not (`putRecord`) — never INSERT OR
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
