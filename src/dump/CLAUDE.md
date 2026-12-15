# src/dump/CLAUDE.md — Dumps

A database as JSON and back. The rules of the core are in [src/CLAUDE.md](../CLAUDE.md); what holds for the whole repository is in [CLAUDE.md](../../CLAUDE.md).

## Layout

```
src/dump/dump.js          @alexify/syncom/dump — exportPages/exportJSON (snapshot pages: tombstones with their meta, or the live
                          data alone), importJSON (merge = mergeSnapshot, insert = plain writes of the readings under the same ids; ALX_ERR_SCHEMA_MISMATCH),
                          migrateStorage (copy = copyEngine, merge = export into another open database) — requires symbols.js,
                          shape.js, errors.js, the engines' copy.js, blobs/register.js only
```

## Rules

- **A merge is a bootstrap, an insert is a write.** `merge` joins records with their meta through `mergeSnapshot` — one
  `merge` op per record, this node's own, exact to the source; `insert` makes new ops with new stamps and takes a dump
  with no meta (another database's). A record is dead by what its meta reads as (`[SOURCE].alive`; the dump says so as
  `deleted`): an insert deletes those alone — a record revived above its tombstone has a `deleted` stamp and is alive.
  A dump of another `format` is refused.
- **An insert writes what the record READS as, never what it is stored as.** `[SOURCE].reading` (src/bootstrap.js
  `readingOf`) is the record joined with nothing, its paths composed, through the lens from its version: `meta.v`, or
  for a record without a meta the dump's `schema.version` (a `meta: false` export is read out through the exporter's
  lens, whatever its records are stored at), or this database's where nobody says. The raw data was written once: an
  older record was stamped as this version in the old shape, and no lens ever read it again; a tree whose nodes have
  fields became an object. Each attachment is laid as a path of its own (`laid`): in one `_attachments` register a
  `remove` took nothing and no peer was sent the bytes. A `meta` without a clock is somebody else's field (`metaOf`).
- **Only what cannot be read right is refused, and before anything lands** (`checkSchema`). An older version never is.
  A newer one: an insert always (it would be stamped as this version, and an upgrade would migrate it twice), a merge
  only under `ahead: 'hold'` (a merge op has no version to hold it by) — `reason: 'version'`, which `force` does not
  take. This version under another hash is two schemas with no migration between them: `reason: 'hash'`, and `force` is
  the caller's word that they read the same. The version is compared first: by the hash alone two databases without a
  snapshot, one a version behind the other, were let through, and the insert between them was wrong in silence.
