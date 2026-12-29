---
title: JSON import and export
description: Export a database or some collections as JSON, with or without the attachments' bytes, and import it back as a merge or as new writes.
---

# JSON import and export

`@alexify/syncom/dump` turns a database into one JSON value and back. Use it to copy data into another database,
to seed a test or a demo, to hand records to a tool that is not syncom, or to [back up](./backup) a database to a
file. Imports come in two kinds: a **merge**, which brings records over with their full sync state, and an
**insert**, which writes their data as new writes.

## Export a database

<<< @/examples/import-export.mjs#export

A dump holds every record a [snapshot](./sync-protocol) would hand a peer: live records and tombstones, each with
the metadata that lets another node merge it exactly, in sid order (a record's sid is the string that names it).
Beside the records it names the node that made it, its schema version and hash, the field kinds it holds, and its
position in the log (`eventId` and `vector`).

To export some collections, or plain data for a reader that is not syncom, narrow it down:

<<< @/examples/import-export.mjs#plain

`collections` keeps to those collections and `scopes` to the records in those [scopes](./partial-sync).
`meta: false` exports the live records as they read, data alone: no tombstones, nothing to merge with, the JSON a
spreadsheet or a script expects.

## Export a large database a page at a time

`exportJSON()` builds the whole dump in memory. `exportPages()` yields the same records a page at a time
(`limit` records, 500 by default), so you can stream them into a file or a request:

<<< @/examples/import-export.mjs#pages

## Import as a merge

<<< @/examples/import-export.mjs#merge

The default mode, `merge`, joins each record with its metadata the way a node joins a snapshot when it bootstraps.
The result is exact: a counter stays a counter (the copy above can keep counting votes), a set stays a set,
tombstones stay deleted, and merging the same dump twice changes nothing. Each record becomes one op of the
importing node, so the node's peers receive the records through sync. A merge needs a dump made with metadata.

## Import as new writes

<<< @/examples/import-export.mjs#insert

`mode: 'insert'` writes each record, as it reads, under its sid as an ordinary write of the importing node, with new
timestamps. A record that is deleted in the dump is deleted here. The record is written whole, so field
kinds are not kept: a counter or a set in the dump becomes a plain value. Use it when the imported data should
win over what the database holds, or when the dump has no metadata.

The same mode imports records from anywhere. A dump is only `{ records: [{ sid, data }] }` as far as an insert is
concerned, so data exported from another database imports once you shape it that way:

<<< @/examples/import-export.mjs#foreign

Put the collection in `data.$type`, and mark records to delete with `deleted: true`. Each `sid` must be a valid one
(letters, digits, `_`, `@`, `-` and `.`, up to 128 characters).

## Bring the attachments along

A record names its [attachments](./attachments) in its `_attachments` field: the file's name, type, length and the
SHA-256 of its bytes. Those entries are in the dump like the rest of the record. The bytes are not: they live in the
database's blob store, and one JSON value that also held every file, as text, would have to fit in memory.
`exportBlobs()` hands them out next to the dump, one file at a time, and `importJSON()` takes them in `blobs`. Here
`laptop` and `server` are two databases open with the [attachments plugin](./attachments#add-the-plugin):

<<< @/examples/import-export.mjs#blobs

`exportBlobs()` yields `{ digest, size, chunks }` for every attachment that the dump's live records name, each digest
once, and nothing else from the store. Pass it the dump, or one page of `exportPages()` as `{ records }`. Read
`chunks` before you go on to the next file. When this node has an entry but not its bytes (they
[come on demand](./attachments#fetch-the-bytes-from-a-peer-on-demand)), `chunks` is `null`, so make the export on a
node that holds the files.

`blobs` can also be a function that takes a digest and returns the bytes: a `Uint8Array`, a `Blob` or a stream, or
`null` when you do not have them. syncom calls it only for bytes the database does not hold yet, which suits files on
disk or in a bucket. [Back up the attachments too](./backup#back-up-the-attachments-too) shows it with a directory.

The bytes are checked against their SHA-256 and stored before the records. If they do not match, or your source fails,
the import rejects and no record is written; run it again and it asks only for the bytes that are still missing.

An import without the bytes still brings the records in, and tells you what it could not find:

<<< @/examples/import-export.mjs#missing

Until those bytes arrive, reading such an attachment asks the connected peers for them and rejects with
`ALX_ERR_BLOB_NOT_FOUND` when none has them.

## Import a dump of another schema version

An older backup should still restore after you ship a new [schema version](./migration-schema), so a dump of an
older version imports in either mode:

<<< @/examples/import-export.mjs#older

A merge keeps each record at the version it was written under and the database reads it through the migrations, as
it reads a record from a [peer](./replication) that has not been upgraded. An insert runs the migrations first and
writes the result as a record of the current version. A dump made with `meta: false` says in `schema.version` which
version its records are of; records from elsewhere that name no version are taken as they are.

A dump of a newer version can only be merged. The records keep their version, so they read correctly once this
database is upgraded too. An insert would mark them as the older version, and the next upgrade would migrate them
a second time, so it is refused before anything is written:

<<< @/examples/import-export.mjs#newer

A database that [holds newer versions](./migration-schema) (`ahead: 'hold'`) takes the merge and holds those records:
they appear once it is upgraded. Its own dumps carry what it holds, so a backup of it loses nothing.

One case is yours to decide. If you use `schema.snapshot`, a dump also records the hash of it, and a dump with the
same version number but another hash is refused with `reason: 'hash'`: the two schemas differ and no migration
connects them. Pass `force: true` when you know the records read the same under both, for example after adding an
optional field without raising the version.

## See what an export or an import did

Each operation writes one line to the database's [logger](./logger), at `info`: `dump.export` with the records and pages
that went out, `dump.export.blobs` with the files, and `dump.import` with the records and files that came in. No line
names a record, and none is written per page.

An import that fails or is stopped halfway leaves in the database what it had written by then. `dump.import.failed`, at
`warn`, says how much that was: `records` of `of`. Run the same import again and it goes on from there. Two more lines
are worth an alert when you back up on a schedule: `dump.export` with `whole: false`, an export that ended before its last
page, and `dump.blobs.missing`, attachments whose bytes this node does not hold. Every field is in the
[log events table](../reference/telemetry#log-events).

## Limitations

- A dump holds records, not the operation log, the [audit chain](./chain) or the node's identity. A database
  restored from a dump is a new node that holds the same records. To move a node whole, use
  [storage migration](./migration-storage).
- [Encrypted](./encryption) records are not in a dump.
- The bytes of [attachments](./attachments) are beside the dump, never in it: use `exportBlobs()`. From a database
  [encrypted at rest](./encryption) both the records and the bytes come out in the clear.
- A dump of another `format` is refused with a `TypeError`.

## Coming from RxDB

RxDB's `exportJSON()` holds the live documents and imports them as new inserts into a database with the same
schemas. syncom's dump also carries tombstones and the merge state, so the default import merges, exactly, into a
database that already has data. The insert mode is the closer match to RxDB's import.

::: code-group

<<< @/examples/import-export.mjs#export [syncom]

<<< @/examples/rxdb/import-export.mjs#export [RxDB]

:::

<FromRxdb page="json-import-export" :rows="['jsonDump', 'importFromOtherDbs', 'encExport']" />

Every option is in the [reference](../reference/api#dump-subpath).
