# src/dump/CLAUDE.md — Dumps

A database as JSON and back. The rules of the core are in [src/CLAUDE.md](../CLAUDE.md); what holds for the whole repository is in [CLAUDE.md](../../CLAUDE.md).

## Layout

```
src/dump/dump.js          @alexify/syncom/dump — exportPages/exportJSON (snapshot pages: tombstones with their meta, or the live
                          data alone), exportBlobs (the attachments' bytes the records name), importJSON (merge = mergeSnapshot, insert = plain
                          writes of the readings under the same sids, `blobs` ahead of either; ALX_ERR_SCHEMA_MISMATCH),
                          migrateStorage (copy = copyEngine, merge = export into another open database) — requires symbols.js,
                          shape.js, errors.js, the engines' copy.js, blobs/door.js, blobs/carry.js, blobs/register.js only
```

## Rules

- **A merge is a bootstrap, an insert is a write.** `merge` joins records with their meta through `mergeSnapshot` — one
  `merge` op per record, this node's own, exact to the source; `insert` makes new ops with new stamps and takes a dump
  with no meta (another database's). A record is dead by what its meta reads as (`[SOURCE].alive`; the dump says so as
  `deleted`): an insert deletes those alone — a record revived above its tombstone has a `deleted` stamp and is alive.
  A dump of another `format` is refused.
- **An insert writes what the record READS as, never what it is stored as.** `[SOURCE].reading` (src/snapshot.js
  `readingOf`) is the record joined with nothing, its paths composed, through the lens from its version: `meta.v`, or
  for a record without a meta the dump's `schema.version` (a `meta: false` export is read out through the exporter's
  lens, whatever its records are stored at), or this database's where nobody says. The raw data was written once: an
  older record was stamped as this version in the old shape, and no lens ever read it again; a tree whose nodes have
  fields became an object. Each attachment is laid as a path of its own (`laid`): in one `_attachments` register a
  `remove` took nothing and no peer was sent the bytes. A `meta` without a clock is somebody else's field (`metaOf`).
- **Only what cannot be read right is refused, and before anything lands** (`checkSchema`). An older version never is.
  A newer one is refused to an insert (it would be stamped as this version, and an upgrade would migrate it twice) —
  `reason: 'version'`, which `force` does not take — and never to a merge, which keeps the version: under `ahead:
'hold'` the record is held as a bootstrap's is, and a holder's own dump, which carries what it holds, comes back. This version under another hash is two schemas with no migration between them: `reason: 'hash'`, and `force` is
  the caller's word that they read the same. The version is compared first: by the hash alone two databases without a
  snapshot, one a version behind the other, were let through, and the insert between them was wrong in silence.
- **A blob goes before the record that names it, and is held until that lands** (`landBehind` of src/blobs/carry.js,
  an import's, a merge move's and a branch's one way in). The digests the live records name are held (the plugin's `hold`) BEFORE the store is asked which
  it lacks: a sweep between the two would take one found there, and one between a blob's commit and its record would
  take what was brought. Bytes are believed by digest alone (the seam's `take`, `keep` of src/blobs/pipe.js): wrong
  bytes or a source that failed land no record, and what came before stays, so the same import goes on from there. What
  nobody brought is `missing` in the answer and `dump.blobs.missing` — never silence: the registers landed and a reader
  learned of it first. `exportBlobs` takes a DUMP, not a database alone: the store also holds blobs of records the dump
  left out and what no sweep took yet, and a partial export must hand out neither.
- **A dump is a line an operation, never one a page or a record.** `dump.export` and `dump.export.blobs` are said in the
  `finally` of their generators (`whole` false where the caller left the loop: a backup cut short looked like any other),
  so `exportJSON` and a move say one each and never two; `dump.import` where it is done; `dump.import.failed` where it
  fell once anything could have landed, with how far it had come — what landed stays, and the error, or the signal's
  reason, says nothing of it. What is refused before that (an argument, `checkSchema`) is the caller's to hear alone. A
  move is said on both databases, each by its own logger. A line names no record: a count is what an operator reads.
- **The bytes' code is the attachments plugin's, reached by its seam** (`db.attachments[SOURCE]`: `read`, `take`,
  `hold`). Required here it would be bundled a second time; a database without the plugin cannot read an attachment either, so it is
  ALX_ERR_PLUGIN_MISSING where bytes are asked for or given, and nothing where they are not.
