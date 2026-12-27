# src/memory/CLAUDE.md — The backend and the engine in memory

`memory()` is an fsi over a Map; `memoryEngine()` the engine contract over Maps. The engine contract and the rules of the core are in [src/CLAUDE.md](../CLAUDE.md); what holds for the whole repository is in [CLAUDE.md](../../CLAUDE.md).

## Layout

```
src/memory/memory.js      @alexify/syncom/memory — memory(), the backend in memory (a Map of dir/name to text; size, dump, the exclusive
                          create, append), and the engine's export — requires engine.js only
src/memory/engine.js      memoryEngine(): the engine in memory — a record as the object it was handed (its `_id` beside it, a counter of
                          the database), the pieces and a tag's copies by
                          name, kv namespaces of texts, the op log as rows (a sealed range is a segment, nothing is written), the
                          catalog's rows kept as they are (`db.catalog`), the blobs as heads and parts, a unique key's reservations as a
                          Map of its values (sorted once per change); one database per path until
                          remove(path); a set of what it does not honour refused (`refuseUnhonoured`) — requires engine.js,
                          local-id.js, blobs/chunked.js, errors.js only
```

## Rules

- **Objects, not texts.** The memory engine keeps what a write set hands it — `stored` as it is, the log's entries as
  the very objects `OpLog` holds — so nothing is stringified or parsed on the way in or out, and a scrub that strips an
  op in memory has stripped it here. That is why nothing of the core may change a stored object in place: `EntryStore`
  copies a meta at its first block in pieces (`#assemble`), and a data object is never changed after a write
  (src/CLAUDE.md). `records.raw(sid)` stringifies on demand (a tag's copy), its `_id` left out (`withoutLocalId`, src/local-id.js).
- **A record's `_id` lives on its entry, and the counter with the database.** A write lays the record down as
  `{ ...stored, _id }` — one shallow object a write, `data` and `meta` the very objects handed in, the object handed
  in never touched — and every read answers that object. The `_id` is the entry's own: a record written again keeps
  it whatever the row says (a row's `_id` is never needed here, and never taken for a record the database does not
  hold), a removal takes it along, and `lastId` only counts up — from 1, until `remove(path)` drops the database
  with it. A torn text keeps its `_id` too: written over, it is the same record.
- **A path outlives its instance.** `open(path)` answers the same database until `remove(path)`: a reopen through the
  same engine reads what the last instance wrote, which is how a test reopens a database in memory and how a mesh in one
  process shares one engine, a path per node. The index is saved as a copy (the log's vector is a live object).
- **Every write set is announced.** `db.changes.subscribe(listener)` hears `{ records: sids }` — the rows put and the
  sids removed by a write set — on a microtask after it, on every instance that listens: the writer never listens (a
  follower alone subscribes, `createDatabase({ readOnly: true })`), so there is nothing of its own to leave out, unlike
  the IndexedDB engine's token. `capabilities.changeStream` is true. The log's groups are not announced: a follower
  reads records whole.
- **Blobs are heads and parts, and a part is a copy.** `blobs` is `chunkedBlobs` (src/blobs/chunked.js) over two Maps — a
  head a digest, the bytes in parts of `BLOB_PART` (1 MiB) under the head's id — so a blob passes the engine in
  pieces, a session is seen by no one until its commit, and the sessions, ranges and `collect` are the shared
  module's. The medium answers a copy of a part (`slice()`) and takes a part as its own: what a caller changes after
  a put or a read is not in the store, as the engine suite asks of every engine. `estimate()` adds up what the
  database holds (the kv texts, the records as JSON, the pieces, the copies, every part's bytes — a session's
  parts too) and says nothing of a quota.
- **A set's reservations land last, past every step that may throw.** A write set is applied with nothing awaited in
  between, so it is whole unless a step throws — a kv value that will not be a text — and the reservations
  (`landUniques`: drop, remove, put) come after every such step: a set that fails keeps none. `list` answers the
  values in code-unit order, sorted once per change of the key, not per page.
