/**
 * Honest bundle-size measurement for the README "Bundle size" table.
 *
 * Every entry from package.json#exports is bundled the way a consumer's
 * bundler would (browser condition for the browser half, plain Node
 * resolution for the node half), then reports:
 *   - raw:      bundled, un-minified
 *   - min:      fully minified (whitespace + identifier mangling + syntax,
 *               comments stripped)
 *   - min+gzip: the number that matters for shipping to browsers
 *   - with core: what the entry adds to a bundle that has the main entry already — an entry alone brings the core
 *     modules it stands on, so `/sync` alone weighs the op model and the log of the core too
 *
 * Only the entry that DOES reach a browser carries a `budget` (min+gzip KB),
 * and exceeding it fails the run, which is what keeps CI honest about bundle
 * growth. The node entry is reported for visibility, not as a shipping cost.
 *
 * Run with `pnpm size`.
 */

'use strict';

const { gzipSync } = require('node:zlib');
const path = require('node:path');
const esbuild = require('esbuild');

const ROOT = path.join(__dirname, '..');

// One row per package.json#exports entry — tests/package/consistency.test.js
// fails if the two ever drift apart.
const ENTRIES = [
  // A ratchet, not a target: raise it deliberately, in the same change that
  // earns the bytes. 5 KB was the migrated storage/chain/crdt core; the
  // replication engine (the op model, the persisted log, the sync protocol
  // that makes `storage.sync` move data) earned the raise to 14 KB; the
  // injected OpenTelemetry writer (src/telemetry/writer.js and its call sites in
  // storage, log and sync) the raise to 17 KB; hooks (src/hooks.js and the
  // write, read, apply and sync seams they run in) the raise to 18 KB; the
  // schema layer (src/schema.js: entity definitions, the injected validator
  // normalized to one shape, validation in the write and apply paths) the
  // raise to 20 KB; schema versions (the `v` slot, `meta.v`, schema.json,
  // hello.schema and drift) the raise to 20.5 KB; reading across versions
  // (the lens, migrate(), held ops) the raise to 22 KB. Moving smart
  // contracts to their own subpath gave ~0.4 KB back; the injected backend
  // (src/backend.js, durable writes) and the exclusive open (src/lock.js)
  // spent it and earned the raise to 23 KB; the record catalog
  // (src/catalog.js, the bounded cache, integrity) the raise to 24.5 KB;
  // queries (src/query.js, unique keys, watch) the raise to 26.5 KB; the
  // actor slot, hosting limits and the reserved shared-log contract the
  // raise to 27.5 KB; purge (the op, the scrub) the raise to 28 KB; the
  // trust boundary (record ids checked at every entrance, a peer's op
  // well-formed before it is read, the skew horizon, scopes enforced by the
  // host, own-key walks in ops.js) the raise to 29 KB; the failure paths (the
  // log sealing only applied batches, a failed page as a break in the
  // stream, swap inside the queue, copies at the boundary, unreadable
  // records contained) the raise to 29.5 KB; push recovery (one push chain
  // per peer, `behind` and the vector-based catch-up, the outbox bound, the
  // vector learned from the feed, the 428 cap) the raise to 30 KB; the
  // optional chain, weak live Records, catalog saves off the queue and the
  // scrub index the raise to 30.5 KB; the bootstrap page as one batch and
  // snapshots over a catalog that keeps tombstones the raise to 31 KB; the
  // operator's signals (snapshot/scrub/rebuild spans, hook and lock
  // histograms, refusal counts, five observable gauges, identity scrubbing)
  // the raise to 32 KB; introspection (stats, hosted feeds, lastError, the
  // log event, via as a descriptor) the raise to 32.5 KB; the lock knobs and
  // its exclusive create, the OPFS handle and key caches, the ALX_ERR_CORRUPT codes
  // and the query guards the raise to 33.5 KB. Splitting the 1 900-line
  // Storage into the facade and its write paths (src/commit.js, apply.js,
  // bootstrap.js over a shared `core`, entries.js, record.js, options.js,
  // hosting.js) cost ~2.3 KB with no new behaviour: a class's private names
  // minify to one letter, the property names of a seam shared between
  // modules do not — the raise to 35.5 KB buys readable modules, not bytes.
  // The error model (src/errors.js: a code constant on every operational
  // error, a reason on every wire refusal) the raise to 36 KB; top-k and
  // parallel reads in queries, candidates narrowed through $and/$or,
  // repair(id) and the log read a scoped feed moves its cursor by, the
  // raise to 37 KB (36.5 measured). Observed-remove sets — a third field
  // kind in src/ops.js: `add`/`remove` ops, a slot per element and origin,
  // their reset and merge rules — the raise to 38 KB (37.7 measured). Signed
  // ops — Ed25519 on both crypto halves, the signing pair and the node id
  // derived from it, the canonical form and three packed slots, every own op
  // signed at its three sites, the verify pre-pass over a peer's page with
  // its two refusals and the `sync.signatures` option — the raise to 40 KB
  // (39.8 measured). The search seam — an entity's `search` fields joined
  // into its catalog row, the injected TextIndex contract, `$text`
  // seeding the candidates in the index's order — the raise to 41 KB (40.7
  // measured); the index itself is the @alexify/syncom/search subpath. The
  // fixes the RxDB comparison found — scope bounds on a push, a dialer that
  // keeps its own ops until its nodes hold them, ALX_ERR_REWOUND, a record file that
  // fails after the append held and replayed — the raise to 42 KB (41.9
  // measured). The sequence engine (src/sequence.js: Fugue runs with
  // extension, run-length tombstones, pending runs and cuts, the walk, the
  // reset rule and the join) wired into ops.js as the list and text kinds —
  // the raise to 47 KB (47.0 measured); its API — splice() and push(), the
  // index resolved inside the queue, ALX_ERR_OUT_OF_RANGE, migrate() over lists and
  // texts — the raise to 48 KB (47.7 measured). The movable list — setAt()
  // and move(), a value and a position register per element, position runs
  // — the raise to 49 KB (48.9 measured). updateText() with the Myers diff
  // behind it (src/myers.js) — the raise to 50 KB (49.7 measured). Rich text —
  // marks as anchor pairs with an expand rule, the newest per key, stacking
  // marks, spans() — the raise to 51.5 KB (51.4 measured). Cursors — a place
  // that survives edits, cursor()/index() — the raise to 52 KB (51.7 measured).
  // Trees — the move log per node, the fold with the cycle check, treeMove()/
  // treeRemove(), and src/order.js in the core for a node's place among its
  // siblings — the raise to 55 KB (54.6 measured). History — a version as a
  // cut through the log, the exact start above droppedTs, the fold and the
  // present check, history()/get(id, { at }) — the raise to 56.5 KB (56.2
  // measured). Tags — tags.json, a catalog per tag, copy-on-write record
  // files at the EntryStore seam, tag()/untag()/at() — the raise to 58 KB
  // (57.7 measured; 58.0 with the views at a tag; ≈60 KB at the end of the versions epic was agreed).
  // Diff, restore, patches and the commit event (src/patch.js) — the raise to
  // 60.5 KB (60.0 measured), the end of the versions epic. The bounds of the
  // second review's first epic — slot caps on a run and a field, a run
  // extended by its origin alone, the snapshot path under the same bound,
  // orphan registers and off-placeholders counted, a fractional index
  // checked, a tree read to a depth, a malformed payload reported, the
  // `sync.pendingMax` option — the raise to 62 KB (61.7 measured). The second
  // epic — the argument checks shared with realize(), the kind clash refused
  // before any index is read, applyPatches rehearsed before the first append,
  // a merge that asks for every stream — the raise to 62.5 KB (62.0 measured).
  // 64 KB was the ceiling set with the second review (2026-10-24); the raise
  // past it was decided the same day, for the review's maintainability epic:
  // the API of the field kinds (src/fields.js) and the versions API
  // (src/versions.js) as path modules over the lent core, the facade a
  // delegate per method — the raise to 64.5 KB (64.4 measured; the shared
  // property names of the core cost what private fields minified away). The
  // run-length content as src/rle.js, out of sequence.js (the same epic) —
  // the raise to 65 KB (64.6 measured: a module's exports and requires). The
  // bugs the docs audit found (2026-10-24), fixed one commit each: a splice's
  // content checked against the field's kind before the stamp — the raise to
  // 65.5 KB (65.0 measured); compact() laying a text's marks again
  // (sequence.js marksIn, the `mark` patch, long fields in runs) — the raise
  // to 66 KB (65.6 measured). The kinds beyond registers, counters and sets
  // became plugins (src/plugin.js; `/text`, `/tree` carry the engines) — the
  // main entry is the core alone and came DOWN to 54 KB (53.4 measured); the
  // whole of it is `/all`. The identity and the signatures (`/signing`), the
  // chain (`/chain`) and the sealing of records (`/encryption`) became
  // plugins too — the core keeps the hooks and SHA-256 through Web Crypto
  // (src/crypto/digest.js) — and came down to 52 KB (51.4 measured). The rule
  // stays: a raise names its feature here.
  // 52.8 with a write made at once (Storage#fastCommit, src/commit.js commitAtOnce, the log's enqueue, events
  // dispatched; 2026-10-31). 53, raised by name.
  // 53.1 with the log's lines: positional entries, the header text made once, a CRC-32 checked before the
  // parse (src/crc32.browser.js). 53.5, raised by name.
  // 53.8 with a field read when it is read (src/lazy.js). 54, raised by name.
  // 54.2 with keystrokes made at once grown into the op before them (coalesced, log.lastGathered). 54.5,
  // raised by name.
  // 54.6 with what a text handle stands on (core.editing, core.on, a transaction's commitResolved). 55, raised by name.
  // 55.5 with SHA-256 in JavaScript (src/crypto/sha256.js), so the browser makes a write at once. 56, raised by name.
  // 56.1 with the handles followed through one listener of the storage's, every handle flushed before a flush(), a
  // tag(), a close(), a compaction, a restore or a patch, a hook's context for an edit made elsewhere, and a write
  // that adds a `$type` kept off the fast path (review №4, E2). 56.5, raised by name.
  // 56.5 (over by bytes) with the writes counted by path (`stats().commits`, `syncom.path`), the handles' flushes
  // recorded, a peer's `actor` and `from` bounded, and one close (review №4, E3–E6). 57, raised by name.
  // 57.1 with the rename to Database / Collection / Document (`createDatabase`, `document()`) and the pre-rename
  // names kept as aliases until 1.0 (engines plan, E0). 57.5, raised by name.
  // 58.6 with the engine contract (src/engine.js) and the files engine (src/files/files.js) the core opens every fsi
  // through — a seam's property names do not minify (engines plan, E1). 59, raised by name.
  // 59.3 with the log's medium behind a store (src/files/journal.js: load, append, seal, sealed, drop, saveIndex, scrub;
  // engines plan, E1.2). 59.5, raised by name.
  // 59.7 with the database opened through its engine: the stores behind EntryStore, the catalog, the lock, the
  // identity, the tags and the chain; `createDatabase({ engine })` (engines plan, E1.3). 60, raised by name.
  // 60.6 with a follower (`readOnly`: src/readonly.js, the change stream heard) and an engine's lease (`db.lock`,
  // ALX_ERR_LEASE_LOST; engines plan, E5). 61, raised by name.
  // 61.0 with a follower refused over an engine that is not shared and from hosting, and a lost lease fenced
  // locally — the stores and the log's medium swapped for the read-only ones, every landing after it held
  // (review №5, E2: R-4, G-2, S-2). 62, raised by name.
  // 62.1 with the keys of the contract checked where they become a file name or a filter (src/engine.js isKvKey,
  // checkWriteSet; review №5 S-3/S-5) — a seam's property names do not minify; both together 63. 63.5, raised by name.
  // 63.5 with one read a record (pieces.getMany, a page of records at a time) and the engine measured (stats().engine;
  // review №5 P-3/P-4/O-4). 64, raised by name.
  // 64.1 with collections defined after the open (`collections`, `addCollections()`, `removeCollection()`,
  // `Catalog.define`) and the catalog's action stream (collections plan, C1.1). 64.5, raised by name.
  // 65.2 with records named by their data (composite ids, the id field as the id, ALX_ERR_EXISTS), the bulk writes,
  // `upsert()`/`insertIfAbsent()` and ALX_ERR_IN_TRANSACTION (collections plan, C1.2–C1.3). 65.5, raised by name.
  // 66.9 with the update operators (src/operators.js, `operate`) and `ifMatch` (collections plan, C1.5). 67, raised by name.
  // 67.0 with `delete(id, { data })` and a revival's resets; declared references, `populate()` (collections plan,
  // C1.7–C1.8). 67.5, raised by name.
  // 67.7 with an entity's methods and statics and the collection events (collections plan, C1.9–C1.10). 68, raised by name.
  // 68.2 with `collection.remove()`, `drop()`/`dropDatabase()` and src/layout.js (collections plan, C1.11). 68.5, raised by name.
  // 68.8 with the catalog's sorted indexes (compound keys, `scan`) and `compare` shared, an array keyed per element (collections plan, C3.1). 69.5, raised by name.
  // 69.8 with folded tombstones (Catalog.fold, EntryStore.fold, the row rebuilt on a read; collections plan,
  // C4.5) and the transaction event's eventId. 70, raised by name.
  // 70.0 with a tombstone's row keeping its collection and the stamp of its delete (review №6, E1.1;
  // 2026-11-02). 70.5, raised by name. 70.5 with the folded tombstones in the `tombstones` kv namespace (EntryStore.foldMany,
  // the fallback read, the rebuild over both stores; review №6, E1.2–E1.3). 71, raised by name.
  // 71.0 with a row's id laid last, writes by query matched again inside the queue, drop() under the lock, dropDatabase()
  // refusing a stray directory, composite ids refused on the separator and immutable (ALX_ERR_ID_IMMUTABLE), ALX_ERR_EXISTS by
  // `expect: ABSENT` (review №6, E2). 71.5, raised by name.
  // 72.7 with the catalog's sorted indexes on SortedIndex (src/sorted.js, chunked sorted arrays: 1.2 of it), a put that
  // re-keys only the indexes a changed field belongs to, load/define/adopt built once (review №6, E4.2; the design
  // estimated 0.6 less). 73, raised by name.
  // 73.0 with a scan that seeks a page's edge and yields lazily, a one-sided range closed at its kind's edge (review №6,
  // E4.4). 73.5, raised by name.
  // 73.5 with the planner's cost model, a plan that follows the definitions, a path split once (review №6, E4.5–E4.8).
  // 74, raised by name.
  // 74.2 with the unique keys in flight kept in a map, a purge's ids scrubbed together, remove() over the ids as the
  // call began (review №6, E5.1, E5.5; 2026-11-02). 74.5, raised by name.
  // 74.7 with the collection's events on a microtask, the unique keys in maps, one operator per field, a query's depth
  // bound (review №6, E6; 2026-11-02). 75, raised by name.
  // 75.1 with the writer's record methods, the stats fields, the error fields and the log lines of E7 (review №6, E7; 2026-11-02). 75.5, raised by name.
  // 75.5 (over by bytes) with a peer's register write that lost told as a conflict (applyFields' `lost`, apply.js
  // reportLost; sync-parity plan, S1; 2026-11-06). 76, raised by name.
  // 76.4 with the attachments getter, the files engine's blobs store and the one base64 of crypto/pem.js (sync-parity
  // plan, S4). 77, raised by name.
  // 77.2 with the sealed seam's flag and the merged sealed page, the seam's `revert` by the kinds' patches (review №7,
  // E1, E3.1; 2026-11-07). 77.5, raised by name.
  // 77.2 with the digest and the blob cap at the contract (engine.js isDigest/checkDigest/checkBlobBytes, every store's
  // door; review №7, E7.1; 2026-11-07). 77.5, raised by name.
  // 77.8 with both tracks of review №7 merged — the sealed seam, the revert by patches, the blobs' door and the moved
  // source's fence (2026-11-07). 78, raised by name.
  // 78.0 (over by bytes) with a rule's scrub withheld — slot 20's second value, a refused purge applied nowhere — and
  // a record outside the pusher's scopes logged as one (apply.js refuse, header.js withholdOp; 2026-11-15); with delete
  // wins (the guard on a field op of a deleted record) and a local write to a record of an older schema version
  // migrated first, in one transaction (2026-11-15), 78.2 together. 78.4, raised by name.
  // 78.6 with a record's schema version a register of its own — `meta.vs`, the `version` op that says it and carries
  // what a migration changed (ops.js moveVersion), a set that makes a record made as one (2026-11-16). 78.6, raised by name.
  // 78.6 (over by bytes) with that and the seam a follower hub's upload reaches the engine's blobs store through
  // (database.js blobStore; 2026-11-16) together. 78.7, raised by name.
  // 78.8 with a field that changes kind made again as what it is — a register by its put, the unsets first — the
  // commit event's `was` and a refusal's `kinds` for the revert (patch.js, commit.js, apply.js; 2026-11-16). 78.8,
  // raised by name.
  // 79.75 with the alexiskills 1.1 conventions (2026-11-25): argument-errors.js, the ALX_ERR_ codes, index reads in
  // place of array destructuring, the helpers the lint split out (79.707 KB measured). 79.75, raised by name.
  // 79.8 with a caller's sparse array read as its methods read it (alexiskills 1.1.2, 2026-11-25): a hole
  // skipped and a dense copy handed on in the schema, the query and the patches (79.775 KB measured). 79.8, raised by name.
  // 79.9 with the error classes of alexiskills 1.2 (2026-11-27): the code and the fields in the options,
  // `(message, { code, ...fields })`, at every construction (79.897 KB measured). 79.9, raised by name.
  // 80.5 with the case-safe file names of the files engine and the files the log does not replay written whole (the
  // alexiskills review, E1; 2026-11-28) (80.490 KB measured). 80.5, raised by measure.
  // 80.8 with the directory lock exclusive or refused: the takeover guard, the Web Locks timeout, the random owner id
  // (the alexiskills review, E2; 2026-11-28) (80.771 KB measured). 80.8, raised by measure.
  // 81.05 with events that never end the process: the presence and undo events contained, syncom's own listeners left
  // by a bare off(), the Emitter's ArgumentErrors (the alexiskills review, E5; 2026-11-28) (81.019 KB measured). 81.05,
  // raised by measure.
  // 81.15 with a close that lets go of everything: every step on its own, the hosted feeds ended at the close, a second
  // close the first (the alexiskills review, E6; 2026-11-28) (81.139 KB measured). 81.15, raised by measure.
  // 81.2 with the ids drawn from crypto.getRandomValues, anonymize's salted SHA-256, a remote port's errors heard (the
  // alexiskills review, E7–E8; 2026-11-28) (81.182 KB measured). 81.2, raised by measure.
  // 81.45 with the async contracts: a lock wait's signal, the delays capped at 2^31 − 1, signing in chunks, the
  // backoffs jittered, the engines' errors coded (the alexiskills review, E9; 2026-11-28) (81.404 KB measured). 81.45,
  // raised by measure.
  // 81.5 with the booleans named is/has/can/should (the alexiskills review, E14: the exported predicates and the
  // private fields, which a minifier keeps) (81.476 KB measured). 81.5, raised by measure.
  // 81.55 with a read-only database reading a blob in pieces: readonly.js hands on a keyspace's size and read and
  // refuses its sessions (2026-12-12) (81.547 KB measured, 73 B of it). 81.55, raised by measure.
  // 81.7 with a refused write of a whole field reverted to the paths the host holds under it: a touched field read
  // with every path under it, the paths made again above the floor the revert lays at it (`#revert`; 2026-12-13)
  // (81.663 KB measured, 116 B of it). 81.7, raised by measure.
  // 81.9 with a record that is not this database's read as it would read here (src/bootstrap.js `readingOf`, the seam's
  // `reading`): what a dump's insert writes (2026-12-15) (81.865 KB measured, 200 B of it). 81.9, raised
  // by measure.
  // 82.4 with one rule of what is held for a newer schema version (src/hold.js): a snapshot's record and a relay's merge
  // held as an op is, served in a snapshot, kept past any retention, judged before it is held (2026-12-15) (82.375 KB
  // measured, 522 B of it). 82.4, raised by measure.
  // 82.8 with the streams of a joined state by source and scope (src/vector.js `opKey`, `keyScope`) and a node's own
  // word for what it took (src/apply.js `vouch`), the gaps by stream (2026-12-15) (82.763 KB measured, 397 B of it). 82.8,
  // raised by measure.
  // 83.1 with one rule of what a word tells (src/vector.js `newsOf`, `wordsOf`), said a scope at a time, taken
  // whenever its own node says it and said again to a host that names the pusher only now (2026-12-15) (83.063 KB
  // measured, 307 B of it). 83.1, raised by measure.
  // 85.15 with a word on a joined state taken on proof (src/word.js), and the proofs of the streams the log let go of
  // kept (src/proofs.js) (2026-12-15) (85.119 KB measured, 2106 B of it). 85.15, raised by measure.
  // 85.2 with the vector a peer is told narrowed to its scopes (src/vector.js `scopedVector`) (2026-12-15) (85.188 KB
  // measured, 70 B of it). 85.2, raised by measure.
  // 85.45 with a joined state the receiver's vector covers left out of a push (src/sync/outbound.js `coveredBy`)
  // (2026-12-15) (85.418 KB measured, 236 B of it). 85.45, raised by measure.
  // 85.8 with what waits for a newer schema version bounded, counted and told (src/hold.js `isTooNew`, `waitingOf`;
  // `log.pinned`) (2026-12-15) (85.762 KB measured, 352 B of it). 85.8, raised by measure.
  // 87.3 with the lock key a lease that frees itself and fences its holder (src/lock.js `KvLease`, src/readonly.js
  // `leasedDb`, src/runtime.js) (2026-12-18) (87.282 KB measured, 1557 B of it). 87.3, raised by measure.
  // 88.05 with a database's name (src/options.js `name`, src/database.js `#loadName`, src/logger.js `withFields`, the
  // telemetry's `syncom.db`) and the writers of a process held by medium and path (src/registry.js, `closeDuplicates`)
  // (2026-12-18) (88.036 KB measured, 772 B of it). 88.05, raised by measure.
  // 88.1 with the record id named sid everywhere — the op's key, rows, the contract, the seam (2026-12-18) (88.098 KB
  // measured, 43 B of it — 6 B more were the registry's check of a holder that lost its lease, in the commit before,
  // which raised the budget short). 88.1, raised by measure.
  // 89.65 with every record's storage-local `_id` (src/local-id.js, the engines' counters and rowid, the catalog's
  // eighth cell, the cursor's `_id`, `localIdRule`) and MongoDB's own `_id` (2026-12-18) (89.624 KB measured, 1563 B of
  // it). 89.65, raised by measure.
  // 90 with named locks (src/named-lock.js and the keyed lease of src/lock.js, the `locks` namespace let through the
  // gated views, an engine's `mutex` carried and waited for across a port; 2026-12-19) (89.957 KB measured, 341 B of
  // it). 90, raised by measure.
  // 92.25 with the unique keys' reservations in the storage (`unique: 'storage'`, a key's `check`: the landing's write
  // set, the engines' `uniques` stores, the backfill; 2026-12-19) (92.210 KB measured, 2307 B of it). 92.25, raised by
  // measure.
  // 95.65 with several writers (`writers: 'many'`: src/slot.js and the named lock it holds a slot by, a write landed
  // with its log group, the tries again from prepare, the rev carried; 2026-12-19) (95.604 KB measured, 3476 B of it).
  // 95.65, raised by measure.
  // 96.15 with several writers hosting over the shared log and their maintenance on one instance (src/maintenance.js,
  // `db.maintenance` as a sweep's and a pipeline's leader; 2026-12-19) (96.104 KB measured, 511 B of it). 96.15, raised
  // by measure.
  // 96.2 with syncom's own locks named apart (`@slot.<name>`, `@maintenance`, refused by `db.locks`) and a conflict
  // logged at debug (2026-12-19) (96.164 KB measured, 62 B of it). 96.2, raised by measure.
  // 97.4 with the collection hook (`collection: { methods, writers }`, src/writes.js `withCollectionMethods`, bound on
  // every Collection), the operators' `$mul` and `$push` modifiers, `sid` narrowed by the catalog's rows (2026-12-19)
  // (97.393 KB measured, 1258 B of it). 97.4, raised by measure.
  // 97.5 with a slot's holder handed to its handle (`holder` of a named lock's grant, `open(path, { slot, holder })`)
  // and a medium's ALX_ERR_LEASE_LOST read-only at once (review №11, L-1; 2026-12-20) (97.490 KB measured, 94 B of
  // it). 97.5, raised by measure.
  // 98.5 with one writer and several kept apart over one database (the `writers.json` mark, `peekLock`, `heldNames`,
  // a lock read and never taken; review №11, M-1; 2026-12-20) (98.471 KB measured, 1004 B of it). 98.5, raised by
  // measure.
  // 98.85 with the slots' origins the database's own (`slot.<name>.json` in the root, `core.siblings`,
  // `core.learnOrigins`) and one name across slots (review №11, S-5 and L-7; 2026-12-20) (98.830 KB measured, 368 B
  // of it). 98.85, raised by measure.
  // 99.05 with what several writers are asked checked at the door (`lock: false`, `closeDuplicates`, a slot's option
  // with one writer, a key's `check: 'catalog'`), a wait for a slot cut by `lock.signal`, the lease's length a
  // timer's period (review №11, M-3, M-4, M-5, M-6, M-10; 2026-12-20) (99.036 KB measured, 211 B of it). 99.05,
  // raised by measure.
  // 99.1 with a peer's page marked applied by the path that landed it, a pause between the rounds of such a landing
  // (review №11, R-1; 2026-12-20) (99.081 KB measured, 46 B of it). 99.1, raised by measure.
  // 99.25 with a removal at the rev it was judged at and a reservation's removal from the holder judged (review №11,
  // R-3 and R-4; 2026-12-20) (99.215 KB measured, 137 B of it). 99.25, raised by measure.
  // 99.35 with the marker of the reserved keys only added to at an open under several writers, moved by one instance
  // at a time (`@uniques`; review №11, SC-9; 2026-12-20) (99.326 KB measured, 114 B of it). 99.35, raised by
  // measure.
  // 100.15 with the retry levers of several writers: writers.backoff, retryFor and onConflict, a call's own retries
  // and retryFor handed on by every write method (100.135 KB measured, 828 B of it). 100.15, raised by measure.
  // 100.2 with a pipeline of several writers follows the shared log's topic: the hub's turns, the seam's topic and
  // refresh, the pipeline's reader (100.192 KB measured, 59 B of it). 100.2, raised by measure.
  // 100.35 with several writers' rebuild of the catalog putting rows without the chain check, and the verified blocks
  // kept by the records they name (100.350 KB measured, 161 B of it). 100.35, raised by measure.
  // 100.85 with heard changes read again in pages; a change stream that keeps ending is one loss, asked for again
  // after a pause (100.808 KB measured, 469 B of it). 100.85, raised by measure.
  // 101.7 with the catalog's rows ride with the records of several writers: staged rows, the shared open (101.672 KB
  // measured, 885 B of it). 101.7, raised by measure.
  // 101.9 with a live thing of the maintenance contained and said; stats().maintenance (101.851 KB measured, 182 B
  // of it). 101.9, raised by measure.
  // 102.05 with mql: a large top-k gathered and sorted; a transaction reads a record's absence once; a static's
  // refusal names the plugin (102.007 KB measured, 129 B of it). 102.05, raised by measure.
  // 102.1 with _id is no field on any path: isField in the op model, every kind's key refused locally (102.077 KB
  // measured, 72 B of it). 102.1, raised by measure.
  // 102.4 with the lock's takeover under a claim on one incarnation, a store's failure no lost lease, listeners
  // contained (102.366 KB measured, 296 B of it). 102.4, raised by measure.
  // 102.45 with a fencing token is one up or the clock in ms, counted a tick past the lock's making (102.425 KB
  // measured, 56 B of it). 102.45, raised by measure.
  // 102.6 with a named lock leaves nothing behind: one async scope, the counts of a week swept (102.579 KB measured,
  // 158 B of it). 102.6, raised by measure.
  // 103.1 with a named lock's waiters stand in a line of tickets: first come first served among the instances
  // (103.088 KB measured, 521 B of it). 103.1, raised by measure.
  // 103.3 with a wait that may last for good asks further and further apart; a slot's scan tries the free ones
  // (103.259 KB measured, 182 B of it). 103.3, raised by measure.
  // 103.4 with a fresh row: an insert reads its absent record once; IndexedDB's ids from a block (103.364 KB
  // measured, 108 B of it). 103.4, raised by measure.
  // 103.45 with plain dispatchers on one writer's path; the catalog row's _id cell; a resting SQLite poll; a MongoDB
  // transaction's bound (103.430 KB measured, 67 B of it). 103.45, raised by measure.
  // 104.35 with what the instances do is told: conflicts, locks, the maintenance, the follow (104.313 KB measured,
  // 905 B of it). 104.35, raised by measure.
  // 104.65 with the reservations' upkeep moved to a module of its own, src/reservations.js: its wrapper, its
  // requires and what the facade hands it (104.610 KB measured, 304 B of it). 104.65, raised by measure.
  // 104.9 with the engines count their reservations (uniques.count), stats().uniques (104.866 KB measured, 253 B of
  // it). 104.9, raised by measure.
  // 105.05 with the instance that leads the maintenance sweeps the lock names' counts (105.043 KB measured, 177 B of
  // it). 105.05, raised by measure.
  // 105.1 with the catalog's map of local ids made at its first asking; a projected row copied as it is built
  // (105.100 KB measured, 58 B of it). 105.1, raised by measure.
  // 105.35 with a bulk reads its rows' records in one read of the engine (tx[WARM], core.warm) (105.332 KB measured,
  // 238 B of it). 105.35, raised by measure.
  // 105.45 with /mql holds an update to the fields it touched ([VIEW], tx[CHANGED]) (105.403 KB measured, 73 B of
  // it). 105.45, raised by measure.
  // 105.5 with close() awaits the blocks' closers ahead of the engine; a connector's lastPull/lastPush (105.451 KB
  // measured, 49 B of it). 105.5, raised by measure.
  // 105.7 with the temporary files a crash left are swept (fsi.sweep, db.sweep, Database#tidy) (105.658 KB measured,
  // 212 B of it). 105.7, raised by measure.
  // 106.25 with several writers land what the medium holds: a staged set the group's own, a strict reread of a
  // conflict, a reading held to this instance's landings, held batches landed again (code review №12, cluster 1)
  // (106.224 KB measured, 579 B of it). 106.25, raised by measure.
  // 106.8 with the instances of a database several write fenced by nothing from outside: the slots asked before a
  // drop's lock, a copy refused, an open's own mark taken off, an encrypted record refused and said with its sid, a
  // node's state told the slot's (code review №12, cluster 2) (106.785 KB measured, 575 B of it). 106.8, raised by
  // measure.
  // 107.2 with an open and a close in their order, their observers contained: a logger contained, a sweep listed as
  // it goes and stopped before the lock goes, a key of a temporary file refused, a stale mark of a key pair taken
  // away, an open on its way waited for, a pipeline stopped with its database, a slow close step said (code review
  // №12, cluster 3) (107.150 KB measured, 376 B of it). 107.2, raised by measure.
  // 107.25 with an insertMany's unnamed documents minted ahead and read in one read, one bound and one list (code
  // review №12, cluster 4) (107.233 KB measured, 79 B of it). 107.25, raised by measure.
  // 107.4 with a catalog row counted once, nothing kept where nobody saves, the catalog saved as of the applied
  // position (code review №12, cluster 5) (107.377 KB measured, 147 B of it). 107.4, raised by measure.
  // 107.5 with an insert reads its record once, a full cache evicts by one walk, a key pair one listing, a write's
  // keys walked once (code review №12, cluster 5) (107.494 KB measured, 120 B of it). 107.5, raised by measure.
  // 108.05 with what a slot no instance holds left out of the shared log relayed by the maintenance leader, a
  // pipeline's turn read strictly (code review №12, cluster 6) (108.021 KB measured, 539 B of it). 108.05, raised by
  // measure.
  // 108.7 with what a follower heard is read, never taken as read: the catch-up whole or made again, the storm
  // bounded, the follow event (code review №12, cluster 7) (108.676 KB measured, 671 B of it). 108.7, raised by
  // measure.
  // 109.2 with a lease neither hangs nor lies: a hung beat late at its fence, renewals bounded, torn reads read
  // twice, deep claims taken (code review №12, cluster 8) (109.185 KB measured, 521 B of it). 109.2, raised by
  // measure.
  // 109.45 with a slot's lease, the maintenance and the named locks say what happens to them (code review №12,
  // cluster 9) (109.406 KB measured, 231 B of it). 109.45, raised by measure.
  // 109.7 with who holds a lock, and what the instances count, said where it was dropped (code review №12, cluster
  // 9) (109.657 KB measured, 261 B of it). 109.7, raised by measure.
  // 109.85 with the names of locks and the slots grow without a cost that grows faster (code review №12, cluster 10)
  // (109.847 KB measured, 194 B of it). 109.85, raised by measure.
  // 110.7 with several writers under load: a hot record holds up nothing else, SQLite lets the timers run, two
  // builds share their rows (code review №12, cluster 11) (110.679 KB measured, 851 B of it). 110.7, raised by
  // measure.
  // 111.1 with a follower of a database several instances write (code review №12, cluster 12) (111.074 KB measured,
  // 405 B of it). 111.1, raised by measure.
  // 111.35 with the engine contract, its wrappers and the port (code review №12, cluster 13) (111.310 KB measured,
  // 241 B of it). 111.35, raised by measure.
  // 111.4 with one rule in one place (code review №12, cluster 14) (111.387 KB measured, 79 B of it). 111.4, raised
  // by measure.
  // 111.45 with a Web Lock taken by another context told as lost (code review №12, cluster 15) (111.421 KB measured,
  // 35 B of it). 111.45, raised by measure.
  // 111.8 with a tombstone's scope kept on its entry and handed on with a snapshot (2026-12-27) (111.758 KB measured,
  // 345 B of it). 111.8, raised by measure.
  // 112.2 with the scope an op declares held to its record's, a client without scopes refused (2026-12-27) (112.197 KB
  // measured, 450 B of it). 112.2, raised by measure.
  // 112.4 with a node bound to its user, a user's own ops and name alone (2026-12-27) (112.389 KB measured, 196 B of
  // it). 112.4, raised by measure.
  // 113.35 with a refused op undone (2026-12-27) (113.310 KB measured, 943 B of it). 113.35, raised by measure.
  // 113.9 with what a host refused, told on (2026-12-27) (113.893 KB measured, 597 B of it). 113.9, raised by measure.
  // 114.15 with what is taken back staying taken (2026-12-27) (114.119 KB measured, 232 B of it). 114.15, raised by
  // measure.
  // 114.4 with records beside a refusal within a bound (2026-12-27) (114.362 KB measured, 249 B of it). 114.4, raised
  // by measure.
  // 114.6 with a change of rights that costs its own sessions (2026-12-27) (114.587 KB measured, 230 B of it). 114.6,
  // raised by measure.
  // 114.65 with a host that says what becomes of its sessions (2026-12-27) (114.605 KB measured, 19 B of it). 114.65,
  // raised by measure.
  // 114.85 with what a walk at random found (2026-12-27) (114.809 KB measured, 208 B of it). 114.85, raised by measure.
  // 114.95 with a record read again once it is written (2026-12-28) (114.934 KB measured, 128 B of it). 114.95, raised by
  // measure.
  // 104.5 with what takes another node's state a block of its own (@alexify/syncom/replication; 2026-12-28): a database
  // that never syncs carries none of it (104.478 KB measured, 10.4 KB less).
  // 94.8 with no engine of its own in a browser (@alexify/syncom/fs; 2026-12-28): a page over IndexedDB carried the files
  // engine and OPFS (94.755 KB measured, 9.7 KB less).
  // 95.1 with the life of a database and of a connection in the log (2026-12-29) (95.053 KB measured, 267 B of it).
  // 95.1, raised by measure.
  { label: 'main entry — browser (@alexify/syncom)', entry: 'browser.js', platform: 'browser', budget: 95.1 },
  { label: 'main entry — node (@alexify/syncom)', entry: 'index.js', platform: 'node' },
  // Platform-neutral (no node builtins, no browser-only globals): one file
  // serves both, bundled as a browser entry so the self-contained check
  // guards it too.
  { label: 'wrpc adapter — browser (@alexify/syncom/wrpc)', entry: 'src/wrpc/wrpc.js', platform: 'browser', budget: 2 },
  // The files engine and OPFS, which the browser entry has no more (15.696 KB measured, 2026-12-28).
  // 15.75 with failures nobody heard said (2026-12-29) (15.727 KB measured, 31 B of it). 15.75, raised by measure.
  { label: 'fs — browser (@alexify/syncom/fs)', entry: 'src/fs/fs.js', platform: 'browser', budget: 15.75 },
  // Smart contracts: off the main entry on purpose (a `new Function` over
  // chain data), so a node that never imports the subpath never pays for it
  // — in bytes or in attack surface.
  // 1.35 with the alexiskills 1.1 conventions (2026-11-25): argument-errors.js, the ALX_ERR_ codes, index reads in
  // place of array destructuring, the helpers the lint split out (1.318 KB measured). 1.35, raised by name.
  {
    label: 'contracts — browser (@alexify/syncom/contracts)',
    entry: 'src/contracts/contracts.js',
    platform: 'browser',
    // 1.1 with isQuotaError beside the errors it shares with the core (sync-parity plan, S5). 1.2, raised by name.
    // 1.2 (at the line) with a SyncomError's fields guarded against its own name, code and `__proto__` (review №7, E11.3;
    // 2026-11-07). 1.25, raised by name.
    budget: 1.35,
  },
  // The IndexedDB backend: browser-only by nature, its own row so the main
  // entry pays nothing for it.
  // 2 was the file store alone. The engine over object stores (src/idb/engine.js: seven stores, key ranges, one transaction per
  // write set, the log's rows, a BroadcastChannel; engines plan, E3). 6, raised by name.
  // 7.6 with the engine's blobs as heads and parts — an eighth store, `blobParts` — so that a blob passes the engine
  // a part at a time (src/blobs/chunked.js with its sessions, ranges and collect, bounds.js; 2026-12-12) (7.568 KB
  // measured, 1 632 B of it). 7.6, raised by measure.
  // 7.8 with one door for every write session (blobs/bounds.js `sessionDoor`): the digest a session was opened for a
  // promise, a commit that fails aborting its session, the chunked session asking whether a head came to name its
  // parts (code review №8, M-5 / M-1 / R-10; 2026-12-13) (7.766 KB measured, 200 B of it). 7.8, raised by measure.
  // 7.9 with a session's buffer as long as the blob was said to be, a one-part put with no head asked first, a host's
  // `has` at the probe alone for a small upload (code review №8, P-7, P-8, P-9; 2026-12-13) (7.878 KB measured, 103 B
  // of it). 7.9, raised by measure.
  // 8.25 with every record's storage-local `_id` (src/local-id.js, the engines' counters and rowid, the catalog's
  // eighth cell, the cursor's `_id`, `localIdRule`) and MongoDB's own `_id` (2026-12-18) (8.209 KB measured, 326 B of
  // it). 8.25, raised by measure.
  // 8.5 with the unique keys' reservations in the storage (`unique: 'storage'`, a key's `check`: the landing's write
  // set, the engines' `uniques` stores, the backfill; 2026-12-19) (8.475 KB measured, 268 B of it). 8.5, raised by
  // measure.
  // 8.55 with several writers (`writers: 'many'`: src/slot.js and the named lock it holds a slot by, a write landed
  // with its log group, the tries again from prepare, the rev carried; 2026-12-19) (8.526 KB measured, 53 B of it).
  // 8.55, raised by measure.
  // 9.4 with several writers over IndexedDB (a slot's log, `rev` and the check of a set in its own transaction,
  // `uniques.claim`, `with`; 2026-12-19) (9.387 KB measured, 881 B of it). 9.4, raised by measure.
  // 9.65 with a slot's handle written as the holder of its lock (the lock's row read first in every readwrite
  // transaction of the handle; review №11, L-1; 2026-12-20) (9.642 KB measured, 261 B of it). 9.65, raised by measure.
  // 9.95 with a removal at the rev it was judged at and a reservation's removal from the holder judged (review №11,
  // R-3 and R-4; 2026-12-20) (9.914 KB measured, 279 B of it). 9.95, raised by measure.
  // 10.25 with the catalog's rows ride in a write set over IndexedDB (a rows store) and MongoDB (10.239 KB measured,
  // 328 B of it). 10.25, raised by measure.
  // 10.3 with a named lock's waiters stand in a line of tickets: first come first served among the instances (10.257
  // KB measured, 18 B of it). 10.3, raised by measure.
  // 10.5 with a fresh row: an insert reads its absent record once; IndexedDB's ids from a block (10.456 KB measured,
  // 204 B of it). 10.5, raised by measure.
  // 10.55 with the engines' shared module, src/concurrent.js (/idb), and the bound of an upload's call (/all)
  // (10.548 KB measured, 94 B of it). 10.55, raised by measure.
  // 10.6 with the engines count their reservations (uniques.count), stats().uniques (10.570 KB measured, 23 B of
  // it). 10.6, raised by measure.
  // 10.75 with the instances of a database several write fenced by nothing from outside: the slots asked before a
  // drop's lock, a copy refused, an open's own mark taken off, an encrypted record refused and said with its sid, a
  // node's state told the slot's (code review №12, cluster 2) (10.710 KB measured, 143 B of it). 10.75, raised by
  // measure.
  // 10.9 with the names of locks and the slots grow without a cost that grows faster (code review №12, cluster 10)
  // (10.857 KB measured, 118 B of it). 10.9, raised by measure.
  // 11 with several writers under load: a hot record holds up nothing else, SQLite lets the timers run, two builds
  // share their rows (code review №12, cluster 11) (10.952 KB measured, 98 B of it). 11, raised by measure.
  // 11.05 with one rule in one place (code review №12, cluster 14) (11.027 KB measured, 30 B of it). 11.05, raised
  // by measure.
  { label: 'idb backend — browser (@alexify/syncom/idb)', entry: 'src/idb/idb.js', platform: 'browser', budget: 11.05 },
  // The engine over SQLite (src/sqlite/sqlite.js): node:sqlite required inside the factory, so a node-only row with no
  // browser budget (engines plan, E4).
  { label: 'sqlite engine — node (@alexify/syncom/sqlite)', entry: 'src/sqlite/sqlite.js', platform: 'node' },
  // The engine over MongoDB (src/mongodb/mongodb.js): the driver injected, node-only, no browser budget (engines plan, E5).
  { label: 'mongodb engine — node (@alexify/syncom/mongodb)', entry: 'src/mongodb/mongodb.js', platform: 'node' },
  // An engine over a message port (serveEngine/remoteEngine/connectEngine) and a copy between engines (copyEngine):
  // platform-neutral, measured as a browser entry (engines plan, E6–E7). 9.1 with the served side checking every
  // call against the contract (a table of stores, methods and their arguments), the port's death and a timeout heard
  // (ALX_ERR_ENGINE_UNREACHABLE, stats()), and a copy that lands the identity last and takes a failure away (review №5 E1).
  // 9.5, raised by name. 9.7 with a lease's life crossing the port (gen, expiresAt, its events; review №5 O-2). 10, raised by name.
  // 11.35 with the alexiskills 1.1 conventions (2026-11-25): argument-errors.js, the ALX_ERR_ codes, index reads in
  // place of array destructuring, the helpers the lint split out (11.310 KB measured). 11.35, raised by name.
  {
    label: 'engines — browser (@alexify/syncom/engines)',
    entry: 'src/engines/engines.js',
    platform: 'browser',
    // 10.1 with the blobs store proxied and copied (sync-parity plan, S4). 10.5, raised by name.
    // 10.6 with the blobs' door (src/blobs/door.js) at the served store and a copy refused into a target without blobs
    // (ALX_ERR_BLOBS_UNSUPPORTED; review №7, E7.1/E7.3; 2026-11-07). 11, raised by name.
    // 11.0 (at the line) with the served store taking the seal's bytes past the cap (MAX_STORED_BYTES; review №7, E12;
    // 2026-11-07). 11.25, raised by name.
    // 11.4 with the case-safe file names of the files engine and the files the log does not replay written whole (the
    // alexiskills review, E1; 2026-11-28) (11.354 KB measured). 11.4, raised by measure.
    // 11.65 with the directory lock exclusive or refused: the takeover guard, the Web Locks timeout, the random owner
    // id (the alexiskills review, E2; 2026-11-28) (11.620 KB measured). 11.65, raised by measure.
    // 11.8 with a close that lets go of everything: every step on its own, the hosted feeds ended at the close, a
    // second close the first (the alexiskills review, E6; 2026-11-28) (11.777 KB measured). 11.8, raised by measure.
    // 11.95 with the ids drawn from crypto.getRandomValues, anonymize's salted SHA-256, a remote port's errors heard
    // (the alexiskills review, E7–E8; 2026-11-28) (11.940 KB measured). 11.95, raised by measure.
    // 12.1 with the async contracts: a lock wait's signal, the delays capped at 2^31 − 1, signing in chunks, the
    // backoffs jittered, the engines' errors coded (the alexiskills review, E9; 2026-11-28) (12.087 KB measured). 12.1,
    // raised by measure.
    // 12.15 with the modules in order: the functions above the classes, the exports in the order of the file (the
    // alexiskills review, E12; 2026-11-28) (12.112 KB measured). 12.15, raised by measure.
    // 12.3 with a copy that pipes a blob's read into a session of the target, counted — held whole by neither engine
    // where both stream (copy.js `copyBlob`; 2026-12-12) (12.288 KB measured, 179 B of it). 12.3, raised by measure.
    // 13.35 with every blob hashed as it is copied (crypto/hasher.browser.js: SHA-256 of bytes in pieces — Web
    // Crypto hashes whole bytes alone), by the user's decision (2026-12-12) (13.305 KB measured, 1 039 B of it).
    // 13.35, raised by measure.
    // 13.4 with the upload queue a kv key an entry with no bound, in a namespace of its own (`uploads` in
    // KV_NAMESPACES — 7 B in every bundle that carries engine.js), a follower hub's `lost` (code review №8, SC-2,
    // SC-3; 2026-12-13) (13.354 KB measured, 6 B of it). 13.4, raised by measure.
    // 13.45 with the browser hasher's pause by `scheduler.yield()` or a message, never a timer a browser clamps (code
    // review №8, P-5; 2026-12-13) (13.411 KB measured, 58 B of it). 13.45, raised by measure.
    // 13.5 with a word on a joined state taken on proof (src/word.js), and the proofs of the streams the log let go
    // of kept (src/proofs.js) (2026-12-15) (13.456 KB measured, 21 B of it). 13.5, raised by measure.
    // 14.55 with the lock key a lease that frees itself and fences its holder (src/lock.js `KvLease`, src/readonly.js
    // `leasedDb`, src/runtime.js) (2026-12-18) (14.542 KB measured, 1112 B of it). 14.55, raised by measure.
    // 14.75 with every record's storage-local `_id` (src/local-id.js, the engines' counters and rowid, the catalog's
    // eighth cell, the cursor's `_id`, `localIdRule`) and MongoDB's own `_id` (2026-12-18) (14.725 KB measured, 180 B
    // of it). 14.75, raised by measure.
    // 15.4 with named locks (src/named-lock.js and the keyed lease of src/lock.js, the `locks` namespace let through
    // the gated views, an engine's `mutex` carried and waited for across a port; 2026-12-19) (15.385 KB measured, 676 B
    // of it). 15.4, raised by measure.
    // 15.8 with the unique keys' reservations in the storage (`unique: 'storage'`, a key's `check`: the landing's write
    // set, the engines' `uniques` stores, the backfill; 2026-12-19) (15.763 KB measured, 387 B of it). 15.8, raised by
    // measure.
    // 15.85 with several writers (`writers: 'many'`: src/slot.js and the named lock it holds a slot by, a write landed
    // with its log group, the tries again from prepare, the rev carried; 2026-12-19) (15.846 KB measured, 85 B of it).
    // 15.85, raised by measure.
    // 16.05 with one writer and several kept apart over one database (the `writers.json` mark, `peekLock`,
    // `heldNames`, a lock read and never taken; review №11, M-1; 2026-12-20) (16.002 KB measured, 160 B of it).
    // 16.05, raised by measure.
    // 16.2 with the catalog's rows ride with the records of several writers: staged rows, the shared open (16.159 KB
    // measured, 144 B of it). 16.2, raised by measure.
    // 16.45 with the lock's takeover under a claim on one incarnation, a store's failure no lost lease, listeners
    // contained (16.429 KB measured, 276 B of it). 16.45, raised by measure.
    // 16.95 with a named lock's waiters stand in a line of tickets: first come first served among the instances
    // (16.920 KB measured, 482 B of it). 16.95, raised by measure.
    // 17.15 with a served engine's lease door; a shared channel's unsent call; shared.locks by the facade's lease
    // (17.129 KB measured, 193 B of it). 17.15, raised by measure.
    // 17.2 with a fresh row: an insert reads its absent record once; IndexedDB's ids from a block (17.163 KB
    // measured, 35 B of it). 17.2, raised by measure.
    // 17.3 with what the instances do is told: conflicts, locks, the maintenance, the follow (17.282 KB measured,
    // 122 B of it). 17.3, raised by measure.
    // 17.35 with the mark of a key pair being made (src/crypto/keys.js): a pair cut short between its halves is made
    // again (17.326 KB measured, 45 B of it). 17.35, raised by measure.
    // 17.75 with the instances of a database several write fenced by nothing from outside: the slots asked before a
    // drop's lock, a copy refused, an open's own mark taken off, an encrypted record refused and said with its sid,
    // a node's state told the slot's (code review №12, cluster 2) (17.713 KB measured, 380 B of it). 17.75, raised
    // by measure.
    // 17.8 with an insert reads its record once, a full cache evicts by one walk, a key pair one listing, a write's
    // keys walked once (code review №12, cluster 5) (17.800 KB measured, 57 B of it). 17.8, raised by measure.
    // 18.3 with a lease neither hangs nor lies: a hung beat late at its fence, renewals bounded, torn reads read
    // twice, deep claims taken (code review №12, cluster 8) (18.260 KB measured, 471 B of it). 18.3, raised by
    // measure.
    // 18.35 with who holds a lock, and what the instances count, said where it was dropped (code review №12, cluster
    // 9) (18.331 KB measured, 72 B of it). 18.35, raised by measure.
    // 18.5 with the names of locks and the slots grow without a cost that grows faster (code review №12, cluster 10)
    // (18.481 KB measured, 154 B of it). 18.5, raised by measure.
    // 18.55 with several writers under load: a hot record holds up nothing else, SQLite lets the timers run, two
    // builds share their rows (code review №12, cluster 11) (18.501 KB measured, 19 B of it). 18.55, raised by
    // measure.
    // 19.3 with the engine contract, its wrappers and the port (code review №12, cluster 13) (19.256 KB measured,
    // 773 B of it). 19.3, raised by measure.
    // 19.5 with one rule in one place (code review №12, cluster 14) (19.453 KB measured, 202 B of it). 19.5, raised
    // by measure.
    // 19.8 with one rule of a logger at every door that takes one (2026-12-29) (19.768 KB measured, 275 B of it). 19.8,
    // raised by measure.
    // 20 with whole-database operations that say what they did (2026-12-29) (19.988 KB measured, 224 B of it). 20,
    // raised by measure.
    // 20.3 with a copy that knows what its source's log lost (2026-12-29) (20.272 KB measured, 291 B of it). 20.3,
    // raised by measure.
    budget: 20.3,
  },
  // A store of their own for the attachments' bytes: the contract's check, the engine wrapper and its door, the store
  // in memory — with the engine contract (engine.js) and the blobs' door it stands on (2.633 KB measured,
  // 2026-12-12). A subpath of its own, not `/engines`: that row is at its line, and a wrapper is no port.
  // 5.45 with the stream members: the door hands on a store's size, read, write and collect with its checks (stream.js,
  // bounds.js: about 950 B), and the store in memory streams — heads and parts over chunked.js, which brings
  // errors.js and random.js (about 1 850 B) (2026-12-12) (5.441 KB measured). 5.45, raised by measure.
  // 5.55 with the door handing on a keyspace's `presign`, a digest checked before anything is signed for it
  // (2026-12-12) (5.549 KB measured, 110 B of it). 5.55, raised by measure.
  // 5.75 with the door of a keyspace's `publication`: every digest checked, the list the digests alone (2026-12-12)
  // (5.740 KB measured, 196 B of it). 5.75, raised by measure.
  // 5.8 with `letGo` beside the stream members (code review №8, R-1; 2026-12-13) (5.789 KB measured, 43 B of it).
  // 5.8, raised by measure.
  // 5.95 with one door for every write session (blobs/bounds.js `sessionDoor`): the digest a session was opened for a
  // promise, a commit that fails aborting its session, the chunked session asking whether a head came to name its
  // parts (code review №8, M-5 / M-1 / R-10; 2026-12-13) (5.911 KB measured, 125 B of it). 5.95, raised by measure.
  // 6.65 with what a published copy says decided at the door and its variant in the copy's name, a register one check
  // for the plugin and a host's door (`publicationDoor`, response.js `variantOf`, register.js; code review №8, S-4;
  // 2026-12-13) (6.610 KB measured, 716 B of it). 6.65, raised by measure.
  // 6.7 with the one check of a link's seconds (`isSeconds` of response.js), a week this node's bound only where it
  // signs (code review №8, M-9; 2026-12-13) (6.652 KB measured, 43 B of it). 6.7, raised by measure.
  // 6.8 with the transfers of blobs ended with the manager — a controller for what it makes, one for what it serves,
  // a wait for them to let go, 503 CLOSING after; a signal raced by one listener a stream (`stoppable`) (code review
  // №8, R-9; 2026-12-13) (6.773 KB measured, 117 B of it). 6.8, raised by measure.
  // 6.9 with `removeMany` in the keyspace contract — behind the door, through the sealed keyspace, DeleteObjects in
  // the S3 store — and a sweep that removes a batch at a time, copies first (code review №8, SC-6; 2026-12-13) (6.876
  // KB measured, 102 B of it). 6.9, raised by measure.
  // 7.0 with a session's buffer as long as the blob was said to be, a one-part put with no head asked first, a host's
  // `has` at the probe alone for a small upload (code review №8, P-7, P-8, P-9; 2026-12-13) (6.979 KB measured, 106 B
  // of it). 7.0, raised by measure.
  // 7.05 with the unique keys' reservations in the storage (`unique: 'storage'`, a key's `check`: the landing's write
  // set, the engines' `uniques` stores, the backfill; 2026-12-19) (7.039 KB measured, 50 B of it). 7.05, raised by
  // measure.
  // 7.1 with one writer and several kept apart over one database (the `writers.json` mark, `peekLock`, `heldNames`,
  // a lock read and never taken; review №11, M-1; 2026-12-20) (7.063 KB measured, 15 B of it). 7.1, raised by
  // measure.
  // 7.15 with a pattern refused wherever it is, a cursor builder's spec held, nothing of a stored value a prototype,
  // a filter's levels and a path's segments counted (code review №12, cluster 4) (7.104 KB measured, 12 B of it).
  // 7.15, raised by measure.
  // 7.2 with the names of locks and the slots grow without a cost that grows faster (code review №12, cluster 10)
  // (7.191 KB measured, 89 B of it). 7.2, raised by measure.
  // 7.25 with several writers under load: a hot record holds up nothing else, SQLite lets the timers run, two builds
  // share their rows (code review №12, cluster 11) (7.229 KB measured, 35 B of it). 7.25, raised by measure.
  // 7.3 with the engine contract, its wrappers and the port (code review №12, cluster 13) (7.286 KB measured, 59 B
  // of it). 7.3, raised by measure.
  // 7.35 with failures nobody heard said (2026-12-29) (7.324 KB measured, 30 B of it). 7.35, raised by measure.
  { label: 'blobs — browser (@alexify/syncom/blobs)', entry: 'src/blobs/blobs.js', platform: 'browser', budget: 7.35 },
  // The blobs store over S3, through an AWS SDK v3 client handed in: the keys, the five commands, a body read within
  // a bound, the store's failure — with errors.js for its code (3.246 KB measured, 2026-12-12). No signer and no
  // HTTP of its own: the client's.
  // 5.8 with the stream members: a write session as a multipart upload (session.js: the part's buffer, the parts on
  // their way, the commit by one PutObject or by Complete and a copy; about 1.2 KB with random.js), a ranged read
  // whose body is let go of, `collect`, the uploads listed and aborted, six more commands (2026-12-12) (5.764 KB
  // measured, 2 578 B of it). 5.8, raised by measure.
  // 6.7 with `presign` (presign.js: a PUT signed with the blob's length and SHA-256 as headers, the headers the
  // uploader must send read off the command, a GET, a check of what was uploaded; 2026-12-12) (6.654 KB measured,
  // 912 B of it). 6.7, raised by measure.
  // 7.8 with published copies: `publicUrl` and its three options held to what they are, the keyspace's
  // `publication` (publication.js: the copy with its metadata replaced, its URL, what is remembered of it, its
  // removal with its blob and its path) and the rule of what a browser may show (blobs/response.js) (2026-12-12)
  // (7.771 KB measured, 1 162 B of it). 7.8, raised by measure.
  // 8.0 with what a presign check found remembered for five minutes and forgotten with the blob, `fresh` for a host's
  // check of a peer's word; and the batch removal of the task before it, which stayed 10 B inside the budget (code
  // review №8, P-4, SC-6; 2026-12-13) (7.958 KB measured, 172 B of it). 8.0, raised by measure.
  { label: 's3 — browser (@alexify/syncom/s3)', entry: 'src/s3/s3.js', platform: 'browser', budget: 8.0 },
  // The trigram text index behind `$text`: platform-neutral, off the main
  // entry so a node that never searches pays nothing for it.
  { label: 'search — browser (@alexify/syncom/search)', entry: 'src/search/search.js', platform: 'browser', budget: 2 },
  // Fractional indexes for ordering records: a helper off the main entry.
  { label: 'order — browser (@alexify/syncom/order)', entry: 'src/order/order.js', platform: 'browser', budget: 1.5 },
  // The undo manager with the patch vocabulary, Myers, the argument checks
  // realize() shares with the write API (src/args.js) and the Emitter it
  // stands on — measured alone; in an app bundle those are shared with the
  // core. 6 KB since the shared checks (5.9 measured); 6.5 KB since the
  // `mark` patch (6.0 measured).
  // 6.5 with the unset patch and the loose inverse per field.
  // 7.4 with the paths (a reading taken back to its fields, src/compose.js).
  // 7.8 with transaction steps, groups, step meta and the scoped stack (trackedSources, records, paths).
  // 8.0 with the canonical JSON in shape.js.
  // 9.0 (over by bytes) once the docs found-bugs fixes met — delete wins, the CREATE symbol of createState's first
  // write and the withheld scrub each add to what undo bundles of the core (2026-11-15). 9.1, raised by name.
  // 9.2 with a step's two sides read by their own kinds and a kind-changing field's patches kept together
  // (2026-11-16). 9.2, raised by name.
  // 9.25 with the modules in order: the functions above the classes, the exports in the order of the file (the
  // alexiskills review, E12; 2026-11-28) (9.216 KB measured). 9.25, raised by measure.
  // 9.3 with a word on a joined state taken on proof (src/word.js), and the proofs of the streams the log let go of
  // kept (src/proofs.js) (2026-12-15) (9.260 KB measured, 17 B of it). 9.3, raised by measure.
  // 9.35 with the retry levers of several writers: writers.backoff, retryFor and onConflict, a call's own retries
  // and retryFor handed on by every write method (9.329 KB measured, 35 B of it). 9.35, raised by measure.
  // 9.4 with mql: one rule of a name from outside (names.js), own-key walks, the bounds of an array's backfill and
  // of a value's and an expression's depth (9.354 KB measured, 6 B of it). 9.4, raised by measure.
  // 9.45 with _id is no field on any path: isField in the op model, every kind's key refused locally (9.432 KB
  // measured, 79 B of it). 9.45, raised by measure.
  // 9.5 with /mql holds an update to the fields it touched ([VIEW], tx[CHANGED]) (9.479 KB measured, 33 B of it).
  // 9.5, raised by measure.
  // 9.55 with an insertMany's unnamed documents minted ahead and read in one read, one bound and one list (code
  // review №12, cluster 4) (9.503 KB measured, 14 B of it). 9.55, raised by measure.
  // 9.6 with one rule in one place (code review №12, cluster 14) (9.554 KB measured, 52 B of it). 9.6, raised by
  // measure.
  { label: 'undo — browser (@alexify/syncom/undo)', entry: 'src/undo/undo.js', platform: 'browser', budget: 9.6 },
  // A fork opened through the parent's constructor, merged as ops: the
  // selection a push makes, the shape helpers, the protocol constants.
  // 5.1 with the alexiskills 1.1 conventions (2026-11-25): argument-errors.js, the ALX_ERR_ codes, index reads in
  // place of array destructuring, the helpers the lint split out (5.064 KB measured). 5.1, raised by name.
  {
    // 8.4 with what is taken back staying taken (2026-12-27) (8.356 KB measured, 296 B of it). 8.4, raised by measure.
    label: 'branch — browser (@alexify/syncom/branch)',
    entry: 'src/branch/branch.js',
    platform: 'browser',
    // 3.6 measured once ValidationError moved into the errors module it shares.
    // 4.0 with the canonical JSON in shape.js.
    // 4.6 with the log's stream index (a push and a merge pick by stream; 2026-10-27). 5, raised by name.
    // 5.15 with a peer's query, op and hello bounded before they are read: safeRegex's rules and the matched prefix,
    // the claim's depth, the push counted at its rows (the alexiskills review, E3; 2026-11-28) (5.116 KB measured).
    // 5.15, raised by measure.
    // 5.2 with the modules in order: the functions above the classes, the exports in the order of the file (the
    // alexiskills review, E12; 2026-11-28) (5.157 KB measured). 5.2, raised by measure.
    // 6.55 with the bytes of the attachments copied at the fork and handed over by a merge (blobs/carry.js, and register.js
    // and door.js under it; 2026-12-15) (6.507 KB measured, 1 404 B of it). 6.55, raised by measure.
    // 6.75 with one rule of what a word tells (src/vector.js `newsOf`, `wordsOf`), said a scope at a time, taken
    // whenever its own node says it and said again to a host that names the pusher only now (2026-12-15) (6.730 KB
    // measured, 186 B of it). 6.75, raised by measure.
    // 7 with a joined state the receiver's vector covers left out of a push (src/sync/outbound.js `coveredBy`)
    // (2026-12-15) (6.979 KB measured, 312 B of it). 7, raised by measure.
    // 7.05 with what waits for a newer schema version bounded, counted and told (src/hold.js `isTooNew`, `waitingOf`;
    // `log.pinned`) (2026-12-15) (7.020 KB measured, 42 B of it). 7.05, raised by measure.
    // 7.7 with the attachments' bytes brought four at once, with a signal, progress, a span and a count
    // (blobs/carry.js) (2026-12-15) (7.661 KB measured, 657 B of it). 7.7, raised by measure.
    // 7.75 with a database's name (src/options.js `name`, src/database.js `#loadName`, src/logger.js `withFields`, the
    // telemetry's `syncom.db`) and the writers of a process held by medium and path (src/registry.js,
    // `closeDuplicates`) (2026-12-18) (7.700 KB measured, 40 B of it). 7.75, raised by measure.
    // 7.85 with `branch()` and `openShared()` refused under several writers (ALX_ERR_MANY_WRITERS; review №11, G-6;
    // 2026-12-20) (7.817 KB measured, 84 B of it). 7.85, raised by measure.
    // 7.9 with /mql holds an update to the fields it touched ([VIEW], tx[CHANGED]) (7.876 KB measured, 31 B of it).
    // 7.9, raised by measure.
    // 8.05 with one rule in one place (code review №12, cluster 14) (8.021 KB measured, 127 B of it). 8.05, raised
    // by measure.
    // 8.1 with a node bound to its user, a user's own ops and name alone (2026-12-27) (8.067 KB measured, 47 B of it).
    // 8.1, raised by measure.
    // 8.45 with a scope more fetched alone (2026-12-28) (8.414 KB measured, 37 B of it). 8.45, raised by measure.
    // 8.65 with whole-database operations that say what they did (2026-12-29) (8.619 KB measured, 216 B of it). 8.65,
    // raised by measure.
    budget: 8.65,
  },
  // Presence: the emitter, the bounds, the signed entries; the identity comes from the storage.
  // 4.5 (over by bytes) with the writer's new record methods it bundles (review №6, E7; 2026-11-02). 4.75, raised by name.
  {
    // 5.15 with what is taken back staying taken (2026-12-27) (5.121 KB measured, 26 B of it). 5.15, raised by measure.
    label: 'presence — browser (@alexify/syncom/presence)',
    entry: 'src/presence/presence.js',
    platform: 'browser',
    // 3.8 measured: shape.js (the canonical JSON, the stream and key checks) comes with the emitter.
    // 4.8 with the async contracts: a lock wait's signal, the delays capped at 2^31 − 1, signing in chunks, the
    // backoffs jittered, the engines' errors coded (the alexiskills review, E9; 2026-11-28) (4.765 KB measured). 4.8,
    // raised by measure.
    // 4.85 with the source of a joined state checked as a stream name (src/shape.js; 2026-12-15) (4.812 KB measured, 19 B
    // of it). 4.85, raised by measure.
    // 4.9 with the collection hook's symbol (src/symbols.js `COLLECTION_METHODS`) it bundles (2026-12-19) (4.861 KB
    // measured, 35 B of it). 4.9, raised by measure.
    // 4.95 with /mql holds an update to the fields it touched ([VIEW], tx[CHANGED]) (4.924 KB measured, 31 B of it).
    // 4.95, raised by measure.
    // 5.05 with one rule in one place (code review №12, cluster 14) (5.005 KB measured, 59 B of it). 5.05, raised by
    // measure.
    // 5.1 with a peer's rooms and its hello ended with its scope and its identity (2026-12-27) (5.096 KB measured, 93 B
    // of it). 5.1, raised by measure.
    // 5.25 with an update's checks in a module of their own (src/presence/update.js), which a client that dials carries
    // in place of the whole instance (2026-12-28) (5.217 KB measured, 91 B of it). 5.25, raised by measure.
    budget: 5.25,
  },
  // The editor binding: deltas composed and transformed, the diff between two readings (the text plugin's Myers
  // comes along, and the vector keys), the binding itself, selections and presence cursors. The plan said 4; the
  // transform and the diff are what an editor needs, so 6, raised by name (4.9 measured).
  {
    label: 'editor — browser (@alexify/syncom/editor)',
    entry: 'src/editor/editor.js',
    platform: 'browser',
    // 6.0 with a send's revision (the shadow's version, the answer held for). 6.5, raised by name.
    budget: 6.5,
  },
  // The CodeMirror adapter: the editor binding it stands on (4.9), a ChangeSet as a delta and back, the cursors'
  // decorations, the undo commands. CodeMirror itself is injected, never bundled. The plan said 3; the binding
  // under it is most of it, so 7, raised by name (6.6 measured).
  {
    label: 'codemirror — browser (@alexify/syncom/codemirror)',
    entry: 'src/codemirror/codemirror.js',
    platform: 'browser',
    // 7.5 with what the adapters share (createFit, undoSteps, failureReporter in editor.js; 2026-10-27). 8, raised by name.
    budget: 8,
  },
  // The Quill adapter: the editor binding it stands on and the document model — a line as a textblock with its
  // containers, the layout that carries an index across the markers — the placeholders, the undo bindings and the
  // cursors. Quill and quill-cursors are injected, never bundled. 11.5, set by measure (11.0 measured, 2026-12-16).
  // 14.2 with what the review of the adapter added, by measure (11.1 → 13.8, 2026-12-17): an IME's composition waited
  // for, the editor's own registry asked for every value, the field as this Quill shows it at its best, what is lost said.
  {
    label: 'quill — browser (@alexify/syncom/quill)',
    entry: 'src/quill/quill.js',
    platform: 'browser',
    budget: 14.2,
  },
  // The ProseMirror adapter: the editor binding it stands on (4.9) and the document as one text with block
  // markers, the replace step, the cursors' decorations, the undo commands. ProseMirror itself is injected, never
  // bundled. The plan said 6; the binding under it is most of it, so 8, raised by name (7.5 measured).
  {
    label: 'prosemirror — browser (@alexify/syncom/prosemirror)',
    entry: 'src/prosemirror/prosemirror.js',
    platform: 'browser',
    // 8.6 with the one delta algebra it shares with the text plugin (src/text/quill.js; 2026-10-27). 9, raised by name.
    // 9.0 with an edit sent from its steps (block sizes kept per node). 9.5, raised by name.
    budget: 9.5,
  },
  // Framework stores: one object for Svelte's contract and React's useSyncExternalStore, over a cursor, a
  // Record, get(), a presence or any emitter; no requires.
  {
    label: 'store — browser (@alexify/syncom/store)',
    entry: 'src/store/store.js',
    platform: 'browser',
    budget: 1.5,
  },
  // The inspector: a record's anatomy and an anonymized copy; the composition, the shapes and the hash come along (4.6 measured).
  {
    label: 'inspect — browser (@alexify/syncom/inspect)',
    entry: 'src/inspect/inspect.js',
    platform: 'browser',
    // 5.0 with own() from shape.js and the checksum's reused buffer (2026-10-27). 5.5, raised by name.
    // 5.6 (over by bytes) with isQuotaError's walk of the cause and SQLITE_FULL in errors.js, which it bundles (review №7,
    // E7.3; 2026-11-07). 5.75, raised by name.
    // 5.8 with one rule in one place (code review №12, cluster 14) (5.799 KB measured, 60 B of it). 5.8, raised by
    // measure.
    budget: 5.8,
  },
  // Everything in one import: the core with the text and tree plugins
  // registered — what the main entry was before the kinds became plugins.
  // 68.5 KB: what the 66 KB entry was, plus the registry and the plugins'
  // own module shells (68.0 measured).
  // The core with every shipped plugin: 68.3 at the kinds epic, 70.2 with
  // the at-rest wrapper and the plugin seams of the security blocks, 71.3
  // with the sync plugin's seam and the layered backend, 72.2 with the
  // schema, telemetry and query seams.
  // 79.8 with the rope under the sequence engine (the persistent tree, map
  // and chunked list it is made of, the walk and the hydration), 81.0 with
  // the group commit, the queue freed at the append and the public flush.
  // 82.0 with unset (the per-field reset), compareVectors and the surrogate rule.
  // 83.6 with field paths (src/paths.js, src/compose.js) and the prefix rules.
  // 85.3 with the children of a list's elements and a tree's nodes (the
  // members' seam, a compaction in rounds).
  // 87.3 with embeds and blocks in a text (the markers, the typed spans and
  // blocks, the diff context, the commit event's embeds).
  // 88.6 with transactions (transact in src/commit.js, the facade's tx, the message slot).
  // 90.2 with the change reports (applyOp changes, the plugins' changeOf, the transaction event).
  // 92.0 with observe, the deltas (toDelta's compose, applyDelta) and the cursor positions.
  // 94.6 with presence carried by the sync plugin.
  // 96.5 with a fork at any version (atVersion) and blame.
  // 98.3 with the change reports exact under concurrency (a mark less what newer ones hold, a marker set
  // in the turn that inserted it). 98.5, raised by name.
  // 100.7 with src/ in procedural loops (no array callbacks — a loop is longer than a callback; 2026-10-26). 101, raised by name.
  // 101.1 with a contained telemetry writer and a log that answers every durable group (2026-10-26). 101.5, raised by name.
  // 101.6 with the review's performance fixes (a lazy commit event, the lazy text index, the log's pending groups
  // searched by halves, a live Record patched by its delta). 102, raised by name.
  // 102.8 with the review's security fixes (merge-meta skew, own streams moved only with proof, a nesting bound) and the editors' containment (2026-10-26). 103.5, raised by name.
  // 103.6 with the tree's bounded fold and the counters per stream. 104.5, raised by name.
  // 106.4 with the text engine's indexes (the marks by anchor in walk order, pos/vals/marks in persistent maps,
  // a list's reading derived from the one before, bodies capped at SEG_MAX, one hydration per plain block;
  // 2026-10-27). 107, raised by name.
  // 108.0 with a hash chain per stream (src/header.js: the fingerprint, `prev`, the fork refused as
  // ALX_ERR_EQUIVOCATION; the log's fingerprints and heads). 108.5, raised by name.
  // 108.6 with presence refusals reported, unreadable log files kept and failing the open, a scrub that rewrites
  // what it takes and an op on a purged record stripped before the append (2026-10-27). 109, raised by name.
  // 109.1 with a bootstrap's pages checked (ALX_ERR_BAD_PAGE), a default opsPerPush and kind refusals reported once a
  // page. 110, raised by name: room for the review's remaining fixes, measured again at the end of it.
  // 110.4 with sets shared between versions, a hub's vector read key by key, the log's groups and the deferred
  // window measured (stats, three gauges, three instruments). 111.5, raised by name.
  // 113.0 with the tree's kept fold (+1.6) and a ProseMirror edit sent from its steps. 113.5, raised by name.
  // 114.6 with the sequence engine in five modules (src/text/{keys,state,splice,marks,join}.js: the names that
  // cross a module stay whole; 2026-10-27). 115, raised by name.
  // 115.3 with the text plugin in four modules beside it (src/text/{kind,diffs,methods,deltas}.js). 115.5, raised by name.
  // 115.5 with a field's revision (applyDelta's fast path past `expect`, the binding's send). 116, raised by name.
  // 117.1 with a large block written in pieces (src/entries.js, the text plugin's `pieces`). 117.5, raised by name.
  // 117.6 with the write path's first pieces at once (events dispatched, a cheap prepare, a hold and an announce
  // without a promise; 2026-10-31). 118.5, raised by name: room for the fast path, measured again at its end.
  // 118.6 with a write made at once (the fast path itself). 119, raised by name.
  // 119.3 with the log's lines and segments of them (a CRC-32 checked before the parse, positional entries, a
  // segment the journaled lines and a trailer). 120, raised by name.
  // 120.3 with a list read when it is read and keystrokes coalesced. 121, raised by name.
  // 122.6 with the synchronous text handle; 123.2 with an op's own references short (src/text/kind.js fullRefs).
  // 123.5, raised by name. 124.1 with SHA-256 in JavaScript (src/crypto/sha256.js), so the browser makes a write at once. 124.5, raised by name.
  // 124.6 with the editor binding on a handle (the handle's embeds and spans, a run's offsets reserved). 125,
  // raised by name. 128.3 with the v2 sequence engine (a copy-on-write rope, the id index, the hash tries, names
  // interned per lineage; v1's persistent tree, map and lists gone). 128.5, raised by name. 128.7 with a large
  // block's pieces by run number and a word typed backward folded by a handle. 129, raised by name.
  // 129.3 with the handles followed through one listener of the storage's, a flush cancelled behind one that could
  // not be logged, and every handle flushed at a flush(), a tag() and a close() (review №4, E2). 129.5, raised by name.
  // 129.8 with a handle's delta checked whole first, its keystrokes one change, a hook's context for its edits, the
  // handles reset by a repair, and a write that adds a `$type` kept off the fast path. 130, raised by name.
  // 130.0 (over by bytes) with a peer's `actor` and `from` bounded (MAX_ACTOR), a write made at once with a promise
  // of its own and its entry settled whatever the slot did, one close, the browser halves' buffers let go of past a
  // megabyte, and a log file told altered or torn by its shape (review №4, E3–E4). 130.5, raised by name.
  // 130.5 (over by bytes) with a failed append's line taken out of its journal, the index's counter kept, the
  // evidence copies scrubbed by a purge, a once listener added during an emit kept, and the writes counted by
  // path (review №4, E6, E9). 131, raised by name.
  // (E1, the engine agent) block's pieces by run number and a word typed backward folded by a handle. 129, raised by name. 129.1 with
  // (E1, the engine agent) the engine's bounds read before anything is written (a parked extension against MAX_RUN and MAX_FIELD, a cut's
  // (E1, the engine agent) ranges against MAX_CUTS and merged for the report) and its pending work counted as it comes (2026-10-31).
  // (E1, the engine agent) 129.5, raised by name.
  // 131.1 with the engine's bounds (E1, above) and the write path's, the handle's and the log's fixes (E2–E9) in one
  // bundle. 131.5, raised by name — M-3/M-6 (the folds written once, the two B+-trees sharing their node code) are
  // what should give some of it back.
  // 131.5 (over by bytes) with state.js split where its seams are clean — the names (src/text/names.js) and a peer's
  // block normalized (src/text/normalize.js), names across modules unminified (review №4, M-4). 132, raised by name.
  // 133.4 with the engine contract and the files engine in the core (engines plan, E1). 133.5, raised by name.
  // 134.1 with the log's store seam (engines plan, E1.2). 134.5, raised by name.
  // 136.1 with the engine in memory (src/memory/engine.js; engines plan, E2). 136.5, raised by name.
  // 137.0 with the follower and the lease (engines plan, E5). 137.5, raised by name.
  // 138.7 with atRest over an engine (src/encryption/at-rest-engine.js; engines plan, E6). 139, raised by name.
  // 139.0 with a lost lease fenced locally, the lease's renewals heard (`lease` events, `stats().lock`) and a
  // follower refused from hosting (review №5, E2: S-2, R-7, O-2, G-2). 140, raised by name.
  // 139.9 with the keys of the contract checked in the core (review №5 E1, see the main entry). 140.5, raised by name.
  // 140.6 with the catalog's delta, the at-rest place and base64 in chunks (review №5 E4); both branches together
  // 141.4. 142, raised by name. 142.0 with a follower's counts (stats().follow; review №5 O-6). 142.5, raised by name.
  // 142.7 with collections defined after the open (collections plan, C1.1). 143, raised by name.
  // 143.9 with named ids, the bulk writes and upserts (collections plan, C1.2–C1.3). 144.5, raised by name.
  // 145.7 with the update operators and `ifMatch` (collections plan, C1.5). 146, raised by name.
  // 146.0 with `delete(id, { data })`, the writes by query, declared references (collections plan, C1.6–C1.8). 147, raised by name.
  // 147.4 with methods, statics and the collection events (collections plan, C1.9–C1.10). 148, raised by name.
  // 148.4 with collection.remove/drop, immutable cursors and the six query operators (collections plan, C1.11–C2.1).
  // 149, raised by name.
  // 150.1 with live queries kept by event-reduce, watchCount and the query cache (collections plan, C2.2). 150.5,
  // raised by name.
  // 151.2 with keyset paging, distinct/countBy and nearest (collections plan, C2.3). 151.5, raised by name.
  // 152.8 with compound indexes, the planner and explain() (collections plan, C3.1–C3.2). 153.5, raised by name.
  // 153.8 with the local plugin registered (collections plan, C4.1). 154.5, raised by name.
  // 154.6 with a tombstone's row typed and stamped (review №6, E1.1; 2026-11-02). 155, raised by name.
  // 155.1 with the folded tombstones in the `tombstones` kv namespace (review №6, E1.2–E1.3). 155.5, raised by name.
  // 155.5 with the writes made safe (review №6, E2). 156, raised by name.
  // 157.5 with the sorted indexes on SortedIndex (review №6, E4.2). 158, raised by name.
  // 158.1 with the lazy, seeking scan (review №6, E4.4). 158.5, raised by name.
  // 159.2 with the planner's cost model (review №6, E4.5). 159.5, raised by name.
  // 159.8 with the unique keys of the records in flight and of a transaction's own kept in maps (review №6, E5.1;
  // 2026-11-02). 160, raised by name.
  // 160.2 with the query cache per collection and the live delivery (review №6, E5.2–E5.3). 160.5, raised by name.
  // 160.5 with a purge's ids scrubbed together through the log and the tags (review №6, E5.5). 161, raised by name.
  // 161.3 with the events, the guards and the bounds of E6 (review №6, E6). 161.5, raised by name.
  // 162.3 with the blocks recording their work (review №6, E7). 162.5, raised by name.
  // 165.9 with the shared log (src/sync/hubs/shared.js: the relay, the consumer, a read-only hub's shadow vector and its
  // forwarded pushes; the feed and the positioned snapshot in hosting.js; sync-parity plan, S0; 2026-11-04). 166.5,
  // raised by name.
  // 167.1 with one-way links, a host's `allow`, the idle page and the awaits, register conflicts (sync-parity plan,
  // S1; 2026-11-06). 167.5, raised by name.
  // 169.6 with the host's rules and the dialer's (authorizeWrite, beforeSend, prove, revoke, query/count, forget;
  // sync-parity plan, S1; 2026-11-06). 170, raised by name.
  // 170.9 with the blobs stores, fetchBlob and the host's blob procedure (sync-parity plan, S4). 172, raised by name.
  // 173.2 with the sealed records in queries, ALX_ERR_QUOTA and the storage estimate (sync-parity plan, S5). 174, raised by name.
  // 173.9 with the sealed seam and the merged sealed page, the relay's watermark by log position (review №7, E1–E2.1;
  // 2026-11-07). 174.5, raised by name.
  // 174.5 with the snapshot's relayed vector, the holes, the ring the feeds read from (review №7, E2.2–E2.4;
  // 2026-11-07). 175, raised by name.
  // 175.1 with the revert by what the op touched, through the kinds' patches (review №7, E3.1; 2026-11-07). 175.5,
  // raised by name.
  // 175.8 with the inbox under the rule, the verified forward, the dropped entries (review №7, E3.2; 2026-11-07). 176,
  // raised by name.
  // 176.5 with the $regex gate and the scoped walk (review №7, E3.3; 2026-11-07). 177, raised by name.
  // 177.1 with the durable, shared revocations and the sessions let go of (review №7, E3.4; 2026-11-07). 177.5, raised by
  // name.
  // 177.6 with the blob served by record and beforeSend on hosted pages (review №7, E3.5; 2026-11-07). 178, raised by
  // name.
  // 178.0 with the hosting side split into hosting.js, rules.js and reads.js (review №7, E11.1; 2026-11-07). 178.5, raised
  // by name.
  // 174.2 with the blobs' door (src/blobs/door.js) at every store, the engines' estimate(), isQuotaError's walk of the cause
  // (review №7, E7.1–E7.3; 2026-11-07). 174.5, raised by name.
  // 174.8 with the at-rest blobs as bytes, the copy's mark and the moved source's fence (review №7, E7.4; 2026-11-07).
  // 175, raised by name.
  // 179.3 with both tracks of review №7 merged (the sync track and the blobs/at-rest track; 2026-11-07). 179.5, raised by
  // name.
  // 180.4 with the sync blocks, the tabs and the blobs observed — the writer's methods and the shared log's, the host's
  // and the manager's call sites (review №7, E9; 2026-11-07). 181, raised by name.
  // 181.9 with the attachments' bytes uploaded on push (syncom/blobPut: the host's door, the dialer's uploads in
  // waiting and the bytes sent on as they land; 2026-11-15); 182.2 with delete wins and a write to a record of an
  // older schema version migrated first (2026-11-15). 182.4, raised by name.
  // 182.7 with a blob's bytes crossing as a stream in pieces (src/sync/chunks.js, blobPut's stream; 2026-11-15).
  // 182.9, raised by name. 182.6 with the pieces and the stop wrpc 2.1's own (writeAll, a reader's terminate;
  // 2026-11-16).
  // 183.1 (over by bytes) with the uploads that wait kept on disk (src/sync/blobs/uploads.js; 2026-11-16). 183.2, raised
  // by name. 183.6 with a follower hub taking a peer's upload (blobPut's "not yet", the hub's memory of what it
  // forwarded, the inbox's `landed` entry; 2026-11-16), over by bytes. 183.7, raised by name.
  // 184.4 with a migration that writes what the lens changed and nothing else — the `version` op, the version a
  // register of its own, a record compared name by name, a renamed or rewritten field laid again by its kind, a
  // renamed text with its marks and embeds (2026-11-16). 184.5, raised by name.
  // 184.6 with a field that changes kind made again as what it is, on a restore and on a host's revert
  // (2026-11-16). 184.6, raised by name.
  // 186.5 with the alexiskills 1.1 conventions (2026-11-25): argument-errors.js, the ALX_ERR_ codes, index reads in
  // place of array destructuring, the helpers the lint split out (186.443 KB measured). 186.5, raised by name.
  // 186.65 with a caller's sparse array read as its methods read it (alexiskills 1.1.2, 2026-11-25): a hole
  // skipped and a dense copy handed on in the schema, the query and the patches (186.630 KB measured). 186.65, raised by name.
  // 186.8 with the error classes of alexiskills 1.2 (2026-11-27): the code and the fields in the options,
  // `(message, { code, ...fields })`, at every construction (186.785 KB measured). 186.8, raised by name.
  // 187.5 with the case-safe file names of the files engine and the files the log does not replay written whole (the
  // alexiskills review, E1; 2026-11-28) (187.467 KB measured). 187.5, raised by measure.
  // 187.8 with the directory lock exclusive or refused: the takeover guard, the Web Locks timeout, the random owner id
  // (the alexiskills review, E2; 2026-11-28) (187.782 KB measured). 187.8, raised by measure.
  // 188.25 with a peer's query, op and hello bounded before they are read: safeRegex's rules and the matched prefix,
  // the claim's depth, the push counted at its rows (the alexiskills review, E3; 2026-11-28) (188.207 KB measured).
  // 188.25, raised by measure.
  // 188.85 with events that never end the process: the presence and undo events contained, syncom's own listeners left
  // by a bare off(), the Emitter's ArgumentErrors (the alexiskills review, E5; 2026-11-28) (188.844 KB measured).
  // 188.85, raised by measure.
  // 189.25 with a close that lets go of everything: every step on its own, the hosted feeds ended at the close, a
  // second close the first (the alexiskills review, E6; 2026-11-28) (189.241 KB measured). 189.25, raised by measure.
  // 189.3 with the ids drawn from crypto.getRandomValues, anonymize's salted SHA-256, a remote port's errors heard (the
  // alexiskills review, E7–E8; 2026-11-28) (189.285 KB measured). 189.3, raised by measure.
  // 189.55 with the async contracts: a lock wait's signal, the delays capped at 2^31 − 1, signing in chunks, the
  // backoffs jittered, the engines' errors coded (the alexiskills review, E9; 2026-11-28) (189.534 KB measured).
  // 189.55, raised by measure.
  // 189.6 with the modules in order: the functions above the classes, the exports in the order of the file (the
  // alexiskills review, E12; 2026-11-28) (189.596 KB measured). 189.6, raised by measure.
  // 189.65 with the booleans named is/has/can/should (the alexiskills review, E14: the exported predicates and the
  // private fields, which a minifier keeps) (189.633 KB measured). 189.65, raised by measure.
  // 189.7 with `peers()` telling `bootstrapping`, what `settle()` waits out (a CI fix, 2026-11-29) (189.650 KB
  // measured, a byte past 189.65). 189.7, raised by measure.
  // 189.9 with atRest over a blobs store of its own and rotateAtRest's `wrap`, which the encryption block carries
  // (2026-12-12) (189.897 KB measured, 253 B of it). 189.9, raised by measure.
  // 191.35 with the memory engine's blobs as heads and parts: a blob passes it in pieces (src/blobs/chunked.js with
  // its sessions, ranges and collect, bounds.js, random.js; 2026-12-12) (191.348 KB measured, 1 485 B of it). 191.35,
  // raised by measure.
  // 191.45 with a read-only database reading a blob in pieces (readonly.js; 2026-12-12) (191.418 KB measured, 72 B of
  // it). 191.45, raised by measure.
  // 193.55 with an upload held whole by neither end, which the sync block carries (2026-12-12) (193.541 KB measured,
  // 2 174 B of it). 193.55, raised by measure.
  // 194.05 with a download held whole by neither end, which the sync block carries (2026-12-12) (194.042 KB
  // measured, 513 B of it). 194.05, raised by measure.
  // 194.3 with the bytes going up on a chain of their own and the `transfer` event (2026-12-12) (194.281 KB
  // measured, 245 B of it). 194.3, raised by measure.
  // 194.5 with a copy that pipes a blob's read into a session of the target, counted — held whole by neither engine where
  // both stream (engines/copy.js `copyBlob`; 2026-12-12) (194.461 KB measured, 165 B of it; 194.300 before, with
  // `keep`'s `before`). 194.5, raised by measure.
  // 195.75 with a blob sealed at rest in segments, which the encryption block carries (2026-12-12) (195.715 KB
  // measured, 1 284 B of it). 195.75, raised by measure.
  // 197.65 with a download by a URL the host signed, which the sync block carries (2026-12-12) (197.605 KB
  // measured, 1 936 B of it). 197.65, raised by measure.
  // 198.15 with an upload by a URL the host signed, which the sync block carries (2026-12-12) (198.138 KB
  // measured, 545 B of it). 198.15, raised by measure.
  // 199 with a link for a reader, which the sync block carries (2026-12-12) (198.966 KB measured, 848 B of it).
  // 199, raised by measure.
  // 199.3 with public attachments on a host, which the sync block carries (2026-12-12) (199.287 KB measured, 329 B
  // of it). 199.3, raised by measure.
  // 199.45 with every blob hashed as it is copied — the hasher was here already, the copy's own share (2026-12-12)
  // (199.446 KB measured, 163 B of it). 199.45, raised by measure.
  // 199.6 with a refused write of a whole field reverted to the paths under it, which the core carries
  // (2026-12-13) (199.571 KB measured, 128 B of it). 199.6, raised by measure.
  // 200 with a blob's transfers in a zone of their own — src/sync/blobs/: the dialing side a class the manager
  // lends its peers to, the host's two procedures a module, each with its own requires (2026-12-13) (199.985 KB
  // measured, 424 B of it: a move, no behaviour). 200, raised by measure.
  // 200.55 with a store's readings let go of on every way out — the probe by the size, a reading opened only for
  // bytes that go, `letGo`, one iterator a source of chunks (code review №8, R-1; 2026-12-13) (200.522 KB measured,
  // 544 B of it, the sync block's). 200.55, raised by measure.
  // 200.65 with one door for every write session (blobs/bounds.js `sessionDoor`): the digest a session was opened for
  // a promise, a commit that fails aborting its session, the chunked session asking whether a head came to name its
  // parts (code review №8, M-5 / M-1 / R-10; 2026-12-13) (200.626 KB measured, 106 B of it). 200.65, raised by
  // measure.
  // 200.85 with an upload's report checked against the store only for a URL the session was signed, one check a
  // digest at a time (`state.signed`, `host.verifying`, `reported` in blobs/host.js; code review №8, S-1; 2026-12-13)
  // (200.812 KB measured, 190 B of it). 200.85, raised by measure.
  // 201.2 with a unit's transfers of blobs counted against `limits.blobsAtOnce` and `limits.blobsPerPeer`
  // (`admitted`, `taken` in blobs/host.js; `pumpLater` tells when it is over; code review №8, SC-1; 2026-12-13)
  // (201.162 KB measured, 359 B of it). 201.2, raised by measure.
  // 201.4 with bytes a host holds told as landed by the probe that finds them, once a digest (`heldHere`), a relay's
  // waiting entries asked of the store again at a hello (`recheck`), a follower's word to its writer tried three
  // times (code review №8, R-6; 2026-12-13) (201.356 KB measured, 194 B of it). 201.4, raised by measure.
  // 201.55 with an upload past one message parked where the link carries no stream (`needsStream`, `parked`), a
  // host's inline `blobPut` bound to 4 MiB (code review №8, P-2; 2026-12-13) (201.528 KB measured, 176 B of it).
  // 201.55, raised by measure.
  // 201.7 with a host's store failure said, counted and answered 503 STORE_FAILED wherever blob and blobPut ask the
  // store (`askStore`; code review №8, O-1; 2026-12-13) (201.667 KB measured, 142 B of it). 201.7, raised by measure.
  // 201.85 with what is public as one rule of the node, asked by the plugin and by a sync host alike
  // (src/blobs/public.js; `attachments({ isPublic })`, a rule of the call, the plugin's seam for a host, a follower
  // tab's refusal; code review №8, S-2; 2026-12-13) (201.845 KB measured, 182 B of it). 201.85, raised by measure.
  // 202.25 with what a published copy says decided at the door and its variant in the copy's name, a register one
  // check for the plugin and a host's door (`publicationDoor`, response.js `variantOf`, register.js; code review №8,
  // S-4; 2026-12-13) (202.205 KB measured, 369 B of it). 202.25, raised by measure.
  // 202.45 with the upload queue a kv key an entry with no bound, in a namespace of its own (`uploads` in
  // KV_NAMESPACES — 7 B in every bundle that carries engine.js), a follower hub's `lost` (code review №8, SC-2, SC-3;
  // 2026-12-13) (202.403 KB measured, 176 B of it). 202.45, raised by measure.
  // 202.7 with a page's registers noted before the page is sent and settled against its answer, an entry asked for
  // only once the host answered for it (`noteUploads`, `pushed`, `confirm`; code review №8, R-2; 2026-12-13) (202.674
  // KB measured, 277 B of it). 202.7, raised by measure.
  // 203.15 with an upload that failed owed and tried again in its time — one pass queued a peer, a wait per entry
  // that doubles, `resume` at a sign of life, `peers().uploads`, not in sync while owed (code review №8, R-4, R-5;
  // 2026-12-13) (203.100 KB measured, 436 B of it). 203.15, raised by measure.
  // 203.4 with a peer sent a few uploads at once, the smaller first, and one at a time once its host says busy
  // (`pooled`, `#sized`, `#sent`, `peer.slots`; code review №8, SC-4; 2026-12-13) (203.369 KB measured, 276 B of it).
  // 203.4, raised by measure.
  // 203.55 with the policy of a direct URL — named origins the whole list, http(s) alone, an upload's type bytes —
  // and a mismatch behind a URL told as the URL's failure (code review №8, S-3; 2026-12-13) (203.498 KB measured, 112
  // B of it). 203.55, raised by measure.
  // 203.7 with a direct upload given up where no byte moves: a browser's Blob timed by its size (`span`, `within`),
  // progress told by the request (`#teller`) (code review №8, R-8; 2026-12-13) (203.691 KB measured, 198 B of it).
  // 203.7, raised by measure.
  // 203.75 with a direct failure said by reason, direction and the cause's name and code alone, `peers().direct`,
  // `received/absent` (code review №8, O-4, O-5; 2026-12-13) (203.746 KB measured, 56 B of it). 203.75, raised by
  // measure.
  // 203.9 with a signal raced with every chunk asked for — in the stream that counts a put and in `keep` — and a
  // reader's stream cancellable while it waits (code review №8, R-7; 2026-12-13) (203.850 KB measured, 106 B of it).
  // 203.9, raised by measure.
  // 204.4 with the transfers of blobs ended with the manager — a controller for what it makes, one for what it
  // serves, a wait for them to let go, 503 CLOSING after; a signal raced by one listener a stream (`stoppable`) (code
  // review №8, R-9; 2026-12-13) (204.383 KB measured, 546 B of it). 204.4, raised by measure.
  // 204.7 with a turn per peer for a blob's fetches — six at once, first come first served — and 429/503 read as
  // WAIT, never as a blob nobody holds (code review №8, SC-5; 2026-12-13) (204.687 KB measured, 311 B of it). 204.7,
  // raised by measure.
  // 205.4 with a sealed blob's key bound to its length, its read in two asks (one in the last segment) over a reading
  // held open, failures that say why, and `gone` shared by every keyspace in blobs/bounds.js (code review №8, S-6,
  // M-4, P-3; 2026-12-13) (205.382 KB measured, 712 B of it). 205.4, raised by measure.
  // 205.6 with a peer passed by a fetch said in the log with its outcome, the fetch's error counting who failed, and
  // the plugin's error keeping what the fetch said (code review №8, O-2; 2026-12-13) (205.576 KB measured, 199 B of
  // it). 205.6, raised by measure.
  // 205.75 with a host's refusal of a blob names the blob (`saidOf`), the one removal a host makes is
  // `sync.blobPut.removed`, wrong bytes counted a mismatch (code review №8, O-3; 2026-12-13) (205.729 KB measured,
  // 157 B of it). 205.75, raised by measure.
  // 205.95 with a transfer told from its start to its end or its failure (`#begin`), a whole fetch counted too,
  // `sync.transfers()` (code review №8, O-7; 2026-12-13) (205.931 KB measured, 206 B of it). 205.95, raised by
  // measure.
  // 206.4 with a transfer as a span and timed (`syncom.blob.duration`), a served blob counted when its pump ends, the
  // sessions gauge, the node and the record on a host's failure lines (code review №8, O-9, O-11; 2026-12-13)
  // (206.393 KB measured, 473 B of it). 206.4, raised by measure.
  // 206.45 with `removeMany` in the keyspace contract — behind the door, through the sealed keyspace, DeleteObjects
  // in the S3 store — and a sweep that removes a batch at a time, copies first (code review №8, SC-6; 2026-12-13)
  // (206.436 KB measured, 44 B of it). 206.45, raised by measure.
  // 206.5 with the browser hasher's pause by `scheduler.yield()` or a message, never a timer a browser clamps (code
  // review №8, P-5; 2026-12-13) (206.494 KB measured, 51 B of it). 206.5, raised by measure.
  // 206.65 with a session's buffer as long as the blob was said to be, a one-part put with no head asked first, a
  // host's `has` at the probe alone for a small upload (code review №8, P-7, P-8, P-9; 2026-12-13) (206.622 KB
  // measured, 131 B of it). 206.65, raised by measure.
  // 206.9 with the same `readingOf` and the one definition of the attachments' field (src/blobs/register.js; 2026-12-15)
  // (206.883 KB measured, 300 B of it). 206.9, raised by measure.
  // 207.5 with the same (src/hold.js; 2026-12-15) (207.479 KB measured, 606 B of it). 207.5, raised by measure.
  // 208.75 with the same, and `relays`, the hubs' word and the gaps told as errors (2026-12-15) (208.732 KB measured,
  // 1 283 B of it). 208.75, raised by measure.
  // 209.4 with one rule of what a word tells (src/vector.js `newsOf`, `wordsOf`), said a scope at a time, taken
  // whenever its own node says it and said again to a host that names the pusher only now (2026-12-15) (209.362 KB
  // measured, 645 B of it). 209.4, raised by measure.
  // 211.65 with a word on a joined state taken on proof (src/word.js), and the proofs of the streams the log let go
  // of kept (src/proofs.js) (2026-12-15) (211.618 KB measured, 2310 B of it). 211.65, raised by measure.
  // 211.7 with the vector a peer is told narrowed to its scopes (src/vector.js `scopedVector`) (2026-12-15) (211.667
  // KB measured, 50 B of it). 211.7, raised by measure.
  // 211.95 with a joined state the receiver's vector covers left out of a push (src/sync/outbound.js `coveredBy`)
  // (2026-12-15) (211.938 KB measured, 278 B of it). 211.95, raised by measure.
  // 212 with a peer caught up until nothing is written behind the push (src/sync/manager.js `#catchUp`) (2026-12-15)
  // (211.992 KB measured, 55 B of it). 212, raised by measure.
  // 212.6 with what waits for a newer schema version bounded, counted and told (src/hold.js `isTooNew`, `waitingOf`;
  // `log.pinned`) (2026-12-15) (212.560 KB measured, 581 B of it). 212.6, raised by measure.
  // 212.75 with the streams a gap stands in kept for peers() (src/sync/manager.js `#gapsOf`) (2026-12-15) (212.726 KB
  // measured, 183 B of it). 212.75, raised by measure.
  // 212.85 with the attachments' bytes brought four at once, with a signal, progress, a span and a count
  // (blobs/carry.js) (2026-12-15) (212.816 KB measured, 98 B of it). 212.85, raised by measure.
  // 212.9 with the pushes and the uploads to a host held behind the proof of the key (src/sync/manager.js
  // `#proveFirst`) (2026-12-15) (212.862 KB measured, 47 B of it). 212.9, raised by measure.
  // 214.45 with the lock key a lease that frees itself and fences its holder (src/lock.js `KvLease`, src/readonly.js
  // `leasedDb`, src/runtime.js) (2026-12-18) (214.415 KB measured, 1590 B of it). 214.45, raised by measure.
  // 215.4 with a database's name (src/options.js `name`, src/database.js `#loadName`, src/logger.js `withFields`, the
  // telemetry's `syncom.db`) and the writers of a process held by medium and path (src/registry.js, `closeDuplicates`)
  // (2026-12-18) (215.353 KB measured, 960 B of it). 215.4, raised by measure.
  // 215.45 with the record id named sid everywhere — the op's key, rows, the contract, the seam (2026-12-18) (215.429
  // KB measured, 58 B of it). 215.45, raised by measure.
  // 217.25 with every record's storage-local `_id` (src/local-id.js, the engines' counters and rowid, the catalog's
  // eighth cell, the cursor's `_id`, `localIdRule`) and MongoDB's own `_id` (2026-12-18) (217.238 KB measured, 1852 B
  // of it). 217.25, raised by measure.
  // 219.95 with named locks (src/named-lock.js and the keyed lease of src/lock.js, the `locks` namespace let through
  // the gated views, an engine's `mutex` carried and waited for across a port; 2026-12-19) (219.938 KB measured, 2765 B
  // of it). 219.95, raised by measure.
  // 222.85 with the unique keys' reservations in the storage (`unique: 'storage'`, a key's `check`: the landing's
  // write set, the engines' `uniques` stores, the backfill; 2026-12-19) (222.814 KB measured, 2945 B of it). 222.85,
  // raised by measure.
  // 225.35 with several writers (`writers: 'many'`: src/slot.js and the named lock it holds a slot by, a write landed
  // with its log group, the tries again from prepare, the rev carried; 2026-12-19) (225.333 KB measured, 2579 B of it).
  // 225.35, raised by measure.
  // 225.95 with several writers hosting over the shared log and their maintenance on one instance (src/maintenance.js,
  // `db.maintenance` as a sweep's and a pipeline's leader; 2026-12-19) (225.927 KB measured, 608 B of it). 225.95,
  // raised by measure.
  // 226.05 with syncom's own locks named apart (`@slot.<name>`, `@maintenance`, refused by `db.locks`) and a conflict
  // logged at debug (2026-12-19) (226.008 KB measured, 83 B of it). 226.05, raised by measure.
  // 242 with MongoDB's driver syntax registered (@alexify/syncom/mql: the filter, update and pipeline translated, the
  // cursors, the expressions) and the collection hook (2026-12-19) (241.979 KB measured, 16354 B of it). 242, raised
  // by measure.
  // 242.1 with a transaction run again after a conflict telling what it did once (a bulk's verdicts, migrate()'s
  // counts, /mql's; 2026-12-19) (242.082 KB measured, 106 B of it). 242.1, raised by measure.
  // 242.2 with a slot's holder handed to its handle (review №11, L-1; 2026-12-20) (242.177 KB measured, 97 B of it).
  // 242.2, raised by measure.
  // 243.15 with one writer and several kept apart over one database (the `writers.json` mark, `peekLock`,
  // `heldNames`, a lock read and never taken; review №11, M-1; 2026-12-20) (243.132 KB measured, 978 B of it).
  // 243.15, raised by measure.
  // 243.5 with the slots' origins the database's own (`slot.<name>.json` in the root, `core.siblings`,
  // `core.learnOrigins`) and one name across slots (review №11, S-5 and L-7; 2026-12-20) (243.483 KB measured, 360 B
  // of it). 243.5, raised by measure.
  // 243.75 with what several writers are asked checked at the door (`lock: false`, `closeDuplicates`, a slot's
  // option with one writer, a key's `check: 'catalog'`), a wait for a slot cut by `lock.signal`, the lease's length
  // a timer's period (review №11, M-3, M-4, M-5, M-6, M-10; 2026-12-20) (243.721 KB measured, 243 B of it). 243.75,
  // raised by measure.
  // 243.8 with a peer's page marked applied by the path that landed it, a pause between the rounds of such a landing
  // (review №11, R-1; 2026-12-20) (243.784 KB measured, 65 B of it). 243.8, raised by measure.
  // 243.95 with a removal at the rev it was judged at and a reservation's removal from the holder judged (review
  // №11, R-3 and R-4; 2026-12-20) (243.938 KB measured, 158 B of it). 243.95, raised by measure.
  // 244.1 with the marker of the reserved keys only added to at an open under several writers, moved by one instance
  // at a time (`@uniques`; review №11, SC-9; 2026-12-20) (244.053 KB measured, 117 B of it). 244.1, raised by
  // measure.
  // 245 with the retry levers of several writers: writers.backoff, retryFor and onConflict, a call's own retries and
  // retryFor handed on by every write method (244.990 KB measured, 960 B of it). 245, raised by measure.
  // 245.1 with sync.unit() refused under several writers without a shared log (245.076 KB measured, 88 B of it).
  // 245.1, raised by measure.
  // 245.4 with a pipeline of several writers follows the shared log's topic: the hub's turns, the seam's topic and
  // refresh, the pipeline's reader (245.382 KB measured, 313 B of it). 245.4, raised by measure.
  // 245.5 with several writers' rebuild of the catalog putting rows without the chain check, and the verified blocks
  // kept by the records they name (245.490 KB measured, 111 B of it). 245.5, raised by measure.
  // 245.95 with heard changes read again in pages; a change stream that keeps ending is one loss, asked for again
  // after a pause (245.902 KB measured, 422 B of it). 245.95, raised by measure.
  // 246.8 with the catalog's rows ride with the records of several writers: staged rows, the shared open (246.798 KB
  // measured, 917 B of it). 246.8, raised by measure.
  // 247.3 with mql: one rule of a name from outside (names.js), own-key walks, the bounds of an array's backfill and
  // of a value's and an expression's depth (247.268 KB measured, 481 B of it). 247.3, raised by measure.
  // 247.45 with a live thing of the maintenance contained and said; stats().maintenance (247.425 KB measured, 161 B
  // of it). 247.45, raised by measure.
  // 247.6 with mql: a large top-k gathered and sorted; a transaction reads a record's absence once; a static's
  // refusal names the plugin (247.559 KB measured, 253 B of it). 247.6, raised by measure.
  // 247.95 with the lock's takeover under a claim on one incarnation, a store's failure no lost lease, listeners
  // contained (247.913 KB measured, 340 B of it). 247.95, raised by measure.
  // 248.15 with a named lock leaves nothing behind: one async scope, the counts of a week swept (248.136 KB
  // measured, 211 B of it). 248.15, raised by measure.
  // 248.65 with a named lock's waiters stand in a line of tickets: first come first served among the instances
  // (248.630 KB measured, 506 B of it). 248.65, raised by measure.
  // 248.85 with a wait that may last for good asks further and further apart; a slot's scan tries the free ones
  // (248.810 KB measured, 189 B of it). 248.85, raised by measure.
  // 248.9 with a served engine's lease door; a shared channel's unsent call; shared.locks by the facade's lease
  // (248.881 KB measured, 73 B of it). 248.9, raised by measure.
  // 249.05 with a fresh row: an insert reads its absent record once; IndexedDB's ids from a block (249.021 KB
  // measured, 144 B of it). 249.05, raised by measure.
  // 249.1 with plain dispatchers on one writer's path; the catalog row's _id cell; a resting SQLite poll; a MongoDB
  // transaction's bound (249.093 KB measured, 73 B of it). 249.1, raised by measure.
  // 250.55 with what the instances do is told: conflicts, locks, the maintenance, the follow (250.550 KB measured,
  // 1492 B of it). 250.55, raised by measure.
  // 250.6 with the engines' shared module, src/concurrent.js (/idb), and the bound of an upload's call (/all)
  // (250.555 KB measured, 5 B of it). 250.6, raised by measure.
  // 250.9 with the reservations' upkeep moved to a module of its own, src/reservations.js: its wrapper, its requires
  // and what the facade hands it (250.865 KB measured, 318 B of it). 250.9, raised by measure.
  // 250.95 with the mark of a key pair being made (src/crypto/keys.js): a pair cut short between its halves is made
  // again (250.918 KB measured, 54 B of it). 250.95, raised by measure.
  // 251 with db.locks.query() says since and expiresAt, stats().locks counts (250.981 KB measured, 65 B of it). 251,
  // raised by measure.
  // 251.25 with the engines count their reservations (uniques.count), stats().uniques (251.245 KB measured, 270 B of
  // it). 251.25, raised by measure.
  // 251.4 with a named lock held is a span (syncom.lock), a span says its slot (251.360 KB measured, 118 B of it).
  // 251.4, raised by measure.
  // 251.55 with the instance that leads the maintenance sweeps the lock names' counts (251.535 KB measured, 179 B of
  // it). 251.55, raised by measure.
  // 251.65 with the catalog's map of local ids made at its first asking; a projected row copied as it is built
  // (251.626 KB measured, 93 B of it). 251.65, raised by measure.
  // 251.95 with a bulk reads its rows' records in one read of the engine (tx[WARM], core.warm) (251.902 KB measured,
  // 284 B of it). 251.95, raised by measure.
  // 252.15 with /mql holds an update to the fields it touched ([VIEW], tx[CHANGED]) (252.113 KB measured, 216 B of
  // it). 252.15, raised by measure.
  // 252.2 with close() awaits the blocks' closers ahead of the engine; a connector's lastPull/lastPush (252.173 KB
  // measured, 61 B of it). 252.2, raised by measure.
  // 252.45 with the temporary files a crash left are swept (fsi.sweep, db.sweep, Database#tidy) (252.417 KB
  // measured, 250 B of it). 252.45, raised by measure.
  // 253.3 with createDatabase({ mql }) narrows what a caller may hand the driver syntax (src/mql/settings.js)
  // (253.300 KB measured, 904 B of it). 253.3, raised by measure.
  // 253.85 with several writers land what the medium holds: a staged set the group's own, a strict reread of a
  // conflict, a reading held to this instance's landings, held batches landed again (code review №12, cluster 1)
  // (253.831 KB measured, 544 B of it). 253.85, raised by measure.
  // 254.5 with the instances of a database several write fenced by nothing from outside: the slots asked before a
  // drop's lock, a copy refused, an open's own mark taken off, an encrypted record refused and said with its sid, a
  // node's state told the slot's (code review №12, cluster 2) (254.500 KB measured, 685 B of it). 254.5, raised by
  // measure.
  // 254.9 with an open and a close in their order, their observers contained: a logger contained, a sweep listed as
  // it goes and stopped before the lock goes, a key of a temporary file refused, a stale mark of a key pair taken
  // away, an open on its way waited for, a pipeline stopped with its database, a slow close step said (code review
  // №12, cluster 3) (254.878 KB measured, 389 B of it). 254.9, raised by measure.
  // 255.9 with what a pipeline makes is bounded: the letters of a value, the stages, the rows handed out, one budget
  // of nulls an update, a heap for a sort before a limit (code review №12, cluster 4) (255.888 KB measured, 1034 B
  // of it). 255.9, raised by measure.
  // 256.15 with a pattern refused wherever it is, a cursor builder's spec held, nothing of a stored value a
  // prototype, a filter's levels and a path's segments counted (code review №12, cluster 4) (256.149 KB measured,
  // 268 B of it). 256.15, raised by measure.
  // 256.35 with an insertMany's unnamed documents minted ahead and read in one read, one bound and one list (code
  // review №12, cluster 4) (256.305 KB measured, 159 B of it). 256.35, raised by measure.
  // 256.45 with a catalog row counted once, nothing kept where nobody saves, the catalog saved as of the applied
  // position (code review №12, cluster 5) (256.442 KB measured, 141 B of it). 256.45, raised by measure.
  // 256.65 with an insert reads its record once, a full cache evicts by one walk, a key pair one listing, a write's
  // keys walked once (code review №12, cluster 5) (256.631 KB measured, 193 B of it). 256.65, raised by measure.
  // 257.35 with what a slot no instance holds left out of the shared log relayed by the maintenance leader, a
  // pipeline's turn read strictly (code review №12, cluster 6) (257.340 KB measured, 726 B of it). 257.35, raised by
  // measure.
  // 257.45 with a pipeline's rebuild reads the topic on, a hub saves its cursor once a second, a turn carries its
  // stamp (code review №12, cluster 6) (257.417 KB measured, 79 B of it). 257.45, raised by measure.
  // 258.05 with what a follower heard is read, never taken as read: the catch-up whole or made again, the storm
  // bounded, the follow event (code review №12, cluster 7) (258.026 KB measured, 624 B of it). 258.05, raised by
  // measure.
  // 258.6 with a lease neither hangs nor lies: a hung beat late at its fence, renewals bounded, torn reads read
  // twice, deep claims taken (code review №12, cluster 8) (258.591 KB measured, 578 B of it). 258.6, raised by
  // measure.
  // 258.9 with a slot's lease, the maintenance and the named locks say what happens to them (code review №12,
  // cluster 9) (258.880 KB measured, 302 B of it). 258.9, raised by measure.
  // 259.15 with who holds a lock, and what the instances count, said where it was dropped (code review №12, cluster
  // 9) (259.147 KB measured, 277 B of it). 259.15, raised by measure.
  // 259.45 with the names of locks and the slots grow without a cost that grows faster (code review №12, cluster 10)
  // (259.427 KB measured, 286 B of it). 259.45, raised by measure.
  // 260.3 with several writers under load: a hot record holds up nothing else, SQLite lets the timers run, two
  // builds share their rows (code review №12, cluster 11) (260.299 KB measured, 893 B of it). 260.3, raised by
  // measure.
  // 260.7 with a follower of a database several instances write (code review №12, cluster 12) (260.696 KB measured,
  // 407 B of it). 260.7, raised by measure.
  // 261.1 with the engine contract, its wrappers and the port (code review №12, cluster 13) (261.097 KB measured,
  // 410 B of it). 261.1, raised by measure.
  // 261.15 with one rule in one place (code review №12, cluster 14) (261.140 KB measured, 44 B of it). 261.15,
  // raised by measure.
  // 261.25 with a Web Lock taken by another context told as lost (code review №12, cluster 15) (261.208 KB measured,
  // 70 B of it). 261.25, raised by measure.
  // 261.6 with a tombstone's scope kept on its entry and handed on with a snapshot (2026-12-27) (261.572 KB measured,
  // 353 B of it). 261.6, raised by measure.
  // 262.25 with the scope an op declares held to its record's, a client without scopes refused (2026-12-27) (262.240 KB
  // measured, 684 B of it). 262.25, raised by measure.
  // 262.3 with a refusal's check in the details wrpc carries (2026-12-27) (262.283 KB measured, 41 B of it). 262.3,
  // raised by measure.
  // 263.3 with a peer's rooms and its hello ended with its scope and its identity (2026-12-27) (263.286 KB measured,
  // 1027 B of it). 263.3, raised by measure.
  // 265.35 with a user's scopes asked at hello and again, a node living by its grant (2026-12-27) (265.314 KB measured,
  // 2077 B of it). 265.35, raised by measure.
  // 267.65 with a node bound to its user, a user's own ops and name alone (2026-12-27) (267.643 KB measured, 2384 B of
  // it). 267.65, raised by measure.
  // 267.9 with a word that rights changed (2026-12-27) (267.883 KB measured, 246 B of it). 267.9, raised by measure.
  // 268 with what syncom asks again itself, a feed opened by sync(url) (2026-12-27) (267.992 KB measured, 112 B of it).
  // 268, raised by measure.
  // 269.3 with a refused op undone (2026-12-27) (269.278 KB measured, 1317 B of it). 269.3, raised by measure.
  // 270.9 with what a host refused, told on (2026-12-27) (270.892 KB measured, 1652 B of it). 270.9, raised by measure.
  // 271 with one hello on a connection (2026-12-27) (270.961 KB measured, 71 B of it). 271, raised by measure.
  // 271.7 with what is taken back staying taken (2026-12-27) (271.679 KB measured, 735 B of it). 271.7, raised by
  // measure.
  // 273.3 with what the hubs say kept until it is heard (2026-12-27) (273.261 KB measured, 1619 B of it). 273.3,
  // raised by measure.
  // 273.85 with what a host lets out (2026-12-27) (273.843 KB measured, 596 B of it). 273.85, raised by measure.
  // 274.6 with records beside a refusal within a bound (2026-12-27) (274.555 KB measured, 729 B of it). 274.6, raised
  // by measure.
  // 275.3 with a change of rights that costs its own sessions (2026-12-27) (275.267 KB measured, 707 B of it). 275.3,
  // raised by measure.
  // 275.9 with a host that says what becomes of its sessions (2026-12-27) (275.894 KB measured, 639 B of it). 275.9,
  // raised by measure.
  // 276.05 with the hosted nodes and the undoing modules of their own (2026-12-27) (276.040 KB measured, 150 B of
  // it). 276.05, raised by measure.
  // 276.7 with what a walk at random found (2026-12-27) (276.666 KB measured, 641 B of it). 276.7, raised by measure.
  // 278.3 with scopes given back (2026-12-28) (278.257 KB measured, 1606 B of it). 278.3, raised by measure.
  // 278.4 with a hello that no word goes past (2026-12-28) (278.388 KB measured, 134 B of it). 278.4, raised by
  // measure.
  // 279 with a last look before an answer goes (2026-12-28) (278.979 KB measured, 606 B of it). 279, raised by measure.
  // 280.15 with a hub's words that nothing blocks (2026-12-28) (280.110 KB measured, 1158 B of it). 280.15, raised by
  // measure.
  // 280.7 with rights asked for who is there (2026-12-28) (280.666 KB measured, 569 B of it). 280.7, raised by measure.
  // 280.8 with rooms that are silent while nobody can tell (2026-12-28) (280.777 KB measured, 114 B of it). 280.8,
  // raised by measure.
  // 281.25 with a scope more fetched alone (2026-12-28) (281.200 KB measured, 433 B of it). 281.25, raised by measure.
  // 281.3 with the options of a unit a module (2026-12-28) (281.269 KB measured, 110 B of it). 281.3, raised by
  // measure.
  // 281.5 with a record read again once it is written and a pause of a hub's words that is one (2026-12-28) (281.452 KB
  // measured, 187 B of it). 281.5, raised by measure.
  // 282.2 with a host that cannot tell which record names a blob, and a sweep without its tags (2026-12-29) (282.185 KB
  // measured, 125 B of it). 282.2, raised by measure.
  // 282.55 with whole-database operations that say what they did (2026-12-29) (282.532 KB measured, 378 B of it).
  // 282.55, raised by measure.
  // 282.8 with failures nobody heard said (2026-12-29) (282.771 KB measured, 244 B of it). 282.8, raised by measure.
  // 283.25 with the life of a database and of a connection in the log (2026-12-29) (283.236 KB measured, 477 B of it).
  // 283.25, raised by measure.
  // 283.55 with a copy that knows what its source's log lost (2026-12-29) (283.514 KB measured, 284 B of it). 283.55,
  // raised by measure.
  // 283.6 with a unit's grants its own on a connection (src/host/sessions.js `greetedOn`) (2026-12-30) (283.572 KB
  // measured, 32 B of it). 283.6, raised by measure.
  // 283.8 with one node on a connection: a second refused, a goodbye (src/host/sessions.js) (2026-12-30) (283.792 KB
  // measured, 225 B of it). 283.8, raised by measure.
  // 283.95 with a goodbye over a connection the application keeps (src/sync/manager.js `#sayBye`) (2026-12-30) (283.930
  // KB measured, 139 B of it). 283.95, raised by measure.
  // 284.05 with a unit's rooms and events under its own name (src/host/sessions.js, src/wrpc/wrpc.js) (2026-12-30)
  // (284.044 KB measured, 117 B of it). 284.05, raised by measure.
  { label: 'all — browser (@alexify/syncom/all)', entry: 'src/all/all.js', platform: 'browser', budget: 284.05 },
  // The list and text kinds alone: the sequence engine over its rope
  // (src/text/rope.js, ids.js, cow.js), its patches and its methods;
  // in an app bundle the core they stand on is shared (21.4 measured).
  // 22.1 with the surrogate rule (the code-point diff, the refused indexes).
  // 22.6 with the field-path check every method takes (src/paths.js).
  // 24.6 with embeds and blocks: the markers, the six methods, the typed
  // spans and the diff that carries a slot's marker.
  // 25.2 with the change reports (changeOf: a splice's spans, marks, moves; S.spanOf).
  // 26.7 with the deltas (a Quill compose, toDelta, applyDelta) and the cursor positions.
  // 27.6 with the editor binding's needs: a cut read as one splice per stretch (spansOf), an insert's marks
  // in its change and exact in applyDelta, applyDelta's `expect` (ALX_ERR_STALE). 28, raised by name.
  // 28.1 with a mark's change less what newer marks of its key hold (S.newerRanges) and a marker set in
  // the turn that inserted it composed into the insert. 28.5, raised by name.
  // 28.7 with src/ in procedural loops (no array callbacks — a loop is longer than a callback; 2026-10-26).
  // 30.9 with the engine's indexes (the marks by anchor, persistent pos/vals/marks, a list's reading
  // derived, bodies capped at SEG_MAX, one hydration per plain block; 2026-10-27). 31.5, raised by name.
  // 32.8 with the engine in five modules (the names that cross a module are not minified). 33, raised by name.
  // 33.4 with the plugin in four modules beside text.js. 33.5, raised by name.
  // 33.6 with revision() and applyDelta's revision. 34, raised by name.
  // 34.1 with a list's reading made when it is read (deriveLater; 2026-10-31). 34.5, raised by name.
  // 36.8 with the synchronous text handle (src/text/handle.js, openText) and keystrokes coalesced; 37.4 with an op's
  // own references short (src/text/kind.js fullRefs). 37.5, raised by name. 37.7 with the handle's embeds and spans
  // and a run's next offset reserved while a handle is open (extendsRun). 38, raised by name. 38.2 with what a handle's
  // edit made carried to its flush. 38.5, raised by name. 41.6 with the v2 sequence engine (src/text/rope.js, ids.js,
  // cow.js and the state that stands on them, in place of v1's btree.js, pmap.js, plist.js). 42, raised by name.
  // 42.1 with the pieces by run number (tokens per piece, the quiet writes) and a handle's word typed backward
  // folded (prepends). 42.5, raised by name.
  // 42.7 with a handle's flushes cancelled behind one that could not be logged, a prepend held to the turns heard, a
  // delta checked whole first, keystrokes one change, the reservations per field (review №4, E2). 43, raised by name.
  // (E1, the engine agent) folded (prepends). 42.5, raised by name. 42.5 with the bounds read before anything is written (a parked
  // (E1, the engine agent) extension against MAX_RUN and MAX_FIELD, a cut's ranges against MAX_CUTS and merged for the report) and the
  // (E1, the engine agent) pending work counted as it comes (2026-10-31). 43, raised by name.
  // 43.3 with the engine's bounds (E1: a parked extension against MAX_RUN and MAX_FIELD, a zero-slot run left out, a
  // cut's ranges against MAX_CUTS and merged for the report, the pending work counted as it comes, a block rebuilt
  // once per base, MAX_MARKS) beside the handle's fixes (E2) in one bundle. 43.5, raised by name.
  // 43.5 (over by bytes) with a join that is the same on every node whatever a forged picture differs in under one
  // key (the lesser text wins; SEQ-13). 44, raised by name.
  // 44.1 with isQuotaError in the errors it shares with the core (sync-parity plan, S5). 44.5, raised by name.
  // 44.75 with the alexiskills 1.1 conventions (2026-11-25): argument-errors.js, the ALX_ERR_ codes, index reads in
  // place of array destructuring, the helpers the lint split out (44.723 KB measured). 44.75, raised by name.
  // 44.8 with a peer's query, op and hello bounded before they are read: safeRegex's rules and the matched prefix, the
  // claim's depth, the push counted at its rows (the alexiskills review, E3; 2026-11-28) (44.752 KB measured). 44.8,
  // raised by measure.
  // 45.05 with events that never end the process: the presence and undo events contained, syncom's own listeners left
  // by a bare off(), the Emitter's ArgumentErrors (the alexiskills review, E5; 2026-11-28) (45.022 KB measured). 45.05,
  // raised by measure.
  // 45.1 with the modules in order: the functions above the classes, the exports in the order of the file (the
  // alexiskills review, E12; 2026-11-28) (45.061 KB measured). 45.1, raised by measure.
  // 45.2 with the streams of a joined state by source and scope (src/vector.js `opKey`, `keyScope`; 2026-12-15) (45.160 KB
  // measured, 85 B of it). 45.2, raised by measure.
  // 45.45 with one rule of what a word tells (src/vector.js `newsOf`, `wordsOf`), said a scope at a time, taken
  // whenever its own node says it and said again to a host that names the pusher only now (2026-12-15) (45.440 KB
  // measured, 287 B of it). 45.45, raised by measure.
  // 45.55 with _id is no field on any path: isField in the op model, every kind's key refused locally (45.517 KB
  // measured, 108 B of it). 45.55, raised by measure.
  // 45.6 with /mql holds an update to the fields it touched ([VIEW], tx[CHANGED]) (45.563 KB measured, 33 B of it).
  // 45.6, raised by measure.
  // 45.65 with one rule in one place (code review №12, cluster 14) (45.645 KB measured, 52 B of it). 45.65, raised
  // by measure.
  { label: 'text — browser (@alexify/syncom/text)', entry: 'src/text/text.js', platform: 'browser', budget: 45.65 },
  // The tree kind alone, with the fractional indexes a place is made of and
  // the argument checks it shares with the core (5.1 measured).
  // 5.5 with the field-name check unset shares with it (src/args.js).
  // 5.9 with the field-path check (src/paths.js).
  // 6.1 with a node's data (the members' seam).
  // 6.3 with the change reports (treeChanges: the placements before and after).
  // 6.8 with src/ in procedural loops (no array callbacks — a loop is longer than a callback; 2026-10-26).
  // 8.6 with the fold kept per block and moved one step a move (the undo–do–redo of an older one, the reading
  // path-copied, the change report from what the move changed; 2026-10-27). 9, raised by name.
  // 9.05 with the booleans named is/has/can/should (the alexiskills review, E14: the exported predicates and the
  // private fields, which a minifier keeps) (9.001 KB measured). 9.05, raised by measure.
  // 9.1 with the streams of a joined state by source and scope (src/vector.js `opKey`, `keyScope`; 2026-12-15) (9.069 KB
  // measured, 76 B of it). 9.1, raised by measure.
  // 9.35 with one rule of what a word tells (src/vector.js `newsOf`, `wordsOf`), said a scope at a time, taken
  // whenever its own node says it and said again to a host that names the pusher only now (2026-12-15) (9.342 KB
  // measured, 279 B of it). 9.35, raised by measure.
  { label: 'tree — browser (@alexify/syncom/tree)', entry: 'src/tree/tree.js', platform: 'browser', budget: 9.35 },
  // The security blocks, each measured ALONE — with the shape checks, the
  // PEM pair, the backend contract and the errors it shares with the core,
  // which an app bundle holds once (4.2 / 2.0 / 3.6 measured; what each
  // adds to the core is the difference `/all` shows).
  // Signed ops: the Ed25519 half, the canonical form and the verdict.
  // 4.5 with src/ in procedural loops (no array callbacks — a loop is longer than a callback; 2026-10-26) (a hex table in the browser half).
  // 5.1 with the keys no one holds refused (the points of small order, a y past the prime). 5.7 with the op's
  // header hashed in JavaScript (src/crypto/sha256.js, through src/header.js). 6, raised by name.
  // 7.1 with the alexiskills 1.1 conventions (2026-11-25): argument-errors.js, the ALX_ERR_ codes, index reads in
  // place of array destructuring, the helpers the lint split out (7.078 KB measured). 7.1, raised by name.
  // 7.15 with the error classes of alexiskills 1.2 (2026-11-27): the code and the fields in the options,
  // `(message, { code, ...fields })`, at every construction (7.104 KB measured). 7.15, raised by name.
  {
    label: 'signing — browser (@alexify/syncom/signing)',
    entry: 'src/signing/signing.js',
    platform: 'browser',
    // 6.3 with the key pair read through a store (src/engine.js kvNamespace/fsiNamespace; engines plan, E1.3). 6.5, raised by name.
    // 6.6 with the engines' shared errors beside the contract (src/engine.js unreadableRecord, eexist; review №5 M-4). 6.75, raised by name.
    // 6.8 with isQuotaError in the errors it shares with the core (sync-parity plan, S5); was 6.75. 7, raised by name.
    // 7.2 with a peer's query, op and hello bounded before they are read: safeRegex's rules and the matched prefix, the
    // claim's depth, the push counted at its rows (the alexiskills review, E3; 2026-11-28) (7.162 KB measured). 7.2,
    // raised by measure.
    // 7.25 with the same check (src/shape.js; 2026-12-15) (7.210 KB measured, 18 B of it). 7.25, raised by measure.
    // 7.35 with a word on a joined state taken on proof (src/word.js), and the proofs of the streams the log let go
    // of kept (src/proofs.js) (2026-12-15) (7.312 KB measured, 104 B of it). 7.35, raised by measure.
    // 7.4 with the unique keys' reservations in the storage (`unique: 'storage'`, a key's `check`: the landing's write
    // set, the engines' `uniques` stores, the backfill; 2026-12-19) (7.359 KB measured, 38 B of it). 7.4, raised by
    // measure.
    // 7.45 with the mark of a key pair being made (src/crypto/keys.js): a pair cut short between its halves is made
    // again (7.430 KB measured, 51 B of it). 7.45, raised by measure.
    // 7.5 with an open and a close in their order, their observers contained: a logger contained, a sweep listed as
    // it goes and stopped before the lock goes, a key of a temporary file refused, a stale mark of a key pair taken
    // away, an open on its way waited for, a pipeline stopped with its database, a slow close step said (code review
    // №12, cluster 3) (7.454 KB measured, 25 B of it). 7.5, raised by measure.
    // 7.55 with an insert reads its record once, a full cache evicts by one walk, a key pair one listing, a write's
    // keys walked once (code review №12, cluster 5) (7.534 KB measured, 73 B of it). 7.55, raised by measure.
    // 7.65 with the names of locks and the slots grow without a cost that grows faster (code review №12, cluster 10)
    // (7.610 KB measured, 78 B of it). 7.65, raised by measure.
    // 7.7 with the engine contract, its wrappers and the port (code review №12, cluster 13) (7.691 KB measured, 45 B
    // of it). 7.7, raised by measure.
    // 7.8 with one rule in one place (code review №12, cluster 14) (7.753 KB measured, 63 B of it). 7.8, raised by
    // measure.
    budget: 7.8,
  },
  // The chain: the blocks, SHA-256 through Web Crypto, the plugin. 2.9 with the digest module's SHA-256 in JavaScript,
  // which the chain does not call (a browser split of its own was not worth 0.4 KB). 3, raised by name.
  // 3.4 with the blocks in a store — the database's `blockchain` namespace, or a directory (engines plan, E1.3). 3.5, raised by name.
  // 3.6 with the contract's keys (src/engine.js isKvKey, KV_NAMESPACES; review №5 E1). 3.75, raised by name.
  // 3.8 with the `tombstones` namespace among the contract's keys and a tombstone's row typed and stamped (review №6, E1.1;
  // 2026-11-02). 4, raised by name.
  // 4.15 with the alexiskills 1.1 conventions (2026-11-25): argument-errors.js, the ALX_ERR_ codes, index reads in
  // place of array destructuring, the helpers the lint split out (4.111 KB measured). 4.15, raised by name.
  // 4.25 with the case-safe file names of the files engine and the files the log does not replay written whole (the
  // alexiskills review, E1; 2026-11-28) (4.212 KB measured). 4.25, raised by measure.
  // 4.3 with the unique keys' reservations in the storage (`unique: 'storage'`, a key's `check`: the landing's write
  // set, the engines' `uniques` stores, the backfill; 2026-12-19) (4.265 KB measured, 36 B of it). 4.3, raised by
  // measure.
  // 4.35 with the temporary files a crash left are swept (fsi.sweep, db.sweep, Database#tidy) (4.301 KB measured, 14
  // B of it). 4.35, raised by measure.
  // 4.45 with the names of locks and the slots grow without a cost that grows faster (code review №12, cluster 10)
  // (4.414 KB measured, 88 B of it). 4.45, raised by measure.
  // 4.5 with several writers under load: a hot record holds up nothing else, SQLite lets the timers run, two builds
  // share their rows (code review №12, cluster 11) (4.455 KB measured, 42 B of it). 4.5, raised by measure.
  // 4.55 with a node bound to its user, a user's own ops and name alone (2026-12-27) (4.502 KB measured, 4 B of it).
  // 4.55, raised by measure.
  { label: 'chain — browser (@alexify/syncom/chain)', entry: 'src/chain/chain.js', platform: 'browser', budget: 4.55 },
  // Sealed records (the RSA half) and the at-rest wrapper (AES-GCM, PBKDF2).
  // 4.1 with the key pair read through a store (engines plan, E1.3). 4.5, raised by name.
  // 5.7 with atRest over an engine (src/encryption/at-rest-engine.js: every store's value sealed, the log's entries and
  // index; engines plan, E6). 6, raised by name.
  // 6.2 with the place bound to the database too (the path in the additional data; review №5 S-6) and base64 made in
  // chunks (P-7). 6.5, raised by name.
  {
    label: 'encryption — browser (@alexify/syncom/encryption)',
    entry: 'src/encryption/encryption.js',
    platform: 'browser',
    // 6.6 with the blobs sealed at rest (sync-parity plan, S4). 7, raised by name.
    // 9.2 with rotateAtRest: the copy (engines/copy.js, the lock, the keys) rides along for the rotation by copy (sync-parity plan, S5). 9.5, raised by name.
    // 9.6 with the blobs' door at the at-rest store, estimate() passed through and the copy's ALX_ERR_BLOBS_UNSUPPORTED it
    // bundles (review №7, E7.1/E7.3; 2026-11-07). 10.5, raised by name — E7.4's at-rest blobs as bytes land under it.
    // 10.6 with the directory lock exclusive or refused: the takeover guard, the Web Locks timeout, the random owner id
    // (the alexiskills review, E2; 2026-11-28) (10.596 KB measured). 10.6, raised by measure.
    // 10.65 with a close that lets go of everything: every step on its own, the hosted feeds ended at the close, a
    // second close the first (the alexiskills review, E6; 2026-11-28) (10.643 KB measured). 10.65, raised by measure.
    // 10.7 with the ids drawn from crypto.getRandomValues, anonymize's salted SHA-256, a remote port's errors heard
    // (the alexiskills review, E7–E8; 2026-11-28) (10.672 KB measured). 10.7, raised by measure.
    // 10.8 with the async contracts: a lock wait's signal, the delays capped at 2^31 − 1, signing in chunks, the
    // backoffs jittered, the engines' errors coded (the alexiskills review, E9; 2026-11-28) (10.795 KB measured). 10.8,
    // raised by measure.
    // 11.013 (10.799 before) with atRest over a blobs store of its own — the sealing of a store's keyspace — and
    // rotateAtRest's `wrap` (2026-12-12; 481 B as first written, 219 B once a store is told from a backend by its
    // `open` and checked by hand, nothing of the blobs zone required). 11.05, raised by measure.
    // 11.2 with a copy that pipes a blob's read into a session of the target, counted — held whole by neither engine where
    // both stream (engines/copy.js `copyBlob`; 2026-12-12) (11.169 KB measured, 160 B of it). 11.2, raised
    // by measure.
    // 12.7 with a blob sealed in segments (sealed-blobs.js: a key a blob, a segment a mebibyte, the stream members
    // of the sealed keyspace — a session that seals as it is written, a read of the key and of the segments a range
    // lies in — with blobs/bounds.js; the whole seal and the base64 fallback gone; 2026-12-12) (12.680 KB measured,
    // 1 547 B of it). 12.7, raised by measure.
    // 13.7 with every blob hashed as it is copied: the hasher rides along with the copy a rotation is (2026-12-12)
    // (13.697 KB measured, 1 042 B of it). 13.7, raised by measure.
    // 13.75 with a read's bounds taken by index where an array was destructured (sealed-blobs.js; the rule of
    // src/ that tests/package/naming.test.js holds now; 2026-12-13) (13.700 KB measured — 14 029 B, over by a
    // fraction of a byte — 3 B of it). 13.75, raised by measure.
    // 13.85 with one door for every write session (blobs/bounds.js `sessionDoor`): the digest a session was opened
    // for a promise, a commit that fails aborting its session, the chunked session asking whether a head came to name
    // its parts (code review №8, M-5 / M-1 / R-10; 2026-12-13) (13.817 KB measured, 72 B of it). 13.85, raised by
    // measure.
    // 14.65 with a sealed blob's key bound to its length, its read in two asks (one in the last segment) over a
    // reading held open, failures that say why, and `gone` shared by every keyspace in blobs/bounds.js (code review
    // №8, S-6, M-4, P-3; 2026-12-13) (14.619 KB measured, 814 B of it). 14.65, raised by measure.
    // 14.7 with `removeMany` in the keyspace contract — behind the door, through the sealed keyspace, DeleteObjects
    // in the S3 store — and a sweep that removes a batch at a time, copies first (code review №8, SC-6; 2026-12-13)
    // (14.653 KB measured, 35 B of it). 14.7, raised by measure.
    // 14.75 with the browser hasher's pause by `scheduler.yield()` or a message, never a timer a browser clamps (code
    // review №8, P-5; 2026-12-13) (14.710 KB measured, 58 B of it). 14.75, raised by measure.
    // 15.85 with the lock key a lease that frees itself and fences its holder (src/lock.js `KvLease`, src/readonly.js
    // `leasedDb`, src/runtime.js) (2026-12-18) (15.812 KB measured, 1119 B of it). 15.85, raised by measure.
    // 16.05 with every record's storage-local `_id` (src/local-id.js, the engines' counters and rowid, the catalog's
    // eighth cell, the cursor's `_id`, `localIdRule`) and MongoDB's own `_id` (2026-12-18) (16.007 KB measured, 204 B
    // of it). 16.05, raised by measure.
    // 16.35 with named locks (src/named-lock.js and the keyed lease of src/lock.js, the `locks` namespace let through
    // the gated views, an engine's `mutex` carried and waited for across a port; 2026-12-19) (16.318 KB measured, 319 B
    // of it). 16.35, raised by measure.
    // 16.45 with the unique keys' reservations in the storage (`unique: 'storage'`, a key's `check`: the landing's
    // write set, the engines' `uniques` stores, the backfill; 2026-12-19) (16.417 KB measured, 101 B of it). 16.45,
    // raised by measure.
    // 16.5 with several writers (`writers: 'many'`: src/slot.js and the named lock it holds a slot by, a write landed
    // with its log group, the tries again from prepare, the rev carried; 2026-12-19) (16.474 KB measured, 58 B of it).
    // 16.5, raised by measure.
    // 16.7 with one writer and several kept apart over one database (the `writers.json` mark, `peekLock`,
    // `heldNames`, a lock read and never taken; review №11, M-1; 2026-12-20) (16.666 KB measured, 197 B of it).
    // 16.7, raised by measure.
    // 17 with the lock's takeover under a claim on one incarnation, a store's failure no lost lease, listeners
    // contained (16.950 KB measured, 285 B of it). 17, raised by measure.
    // 17.45 with a named lock's waiters stand in a line of tickets: first come first served among the instances
    // (17.443 KB measured, 482 B of it). 17.45, raised by measure.
    // 17.5 with a wait that may last for good asks further and further apart; a slot's scan tries the free ones
    // (17.460 KB measured, 23 B of it). 17.5, raised by measure.
    // 17.6 with what the instances do is told: conflicts, locks, the maintenance, the follow (17.598 KB measured,
    // 141 B of it). 17.6, raised by measure.
    // 17.65 with the mark of a key pair being made (src/crypto/keys.js): a pair cut short between its halves is made
    // again (17.637 KB measured, 40 B of it). 17.65, raised by measure.
    // 17.7 with the temporary files a crash left are swept (fsi.sweep, db.sweep, Database#tidy) (17.663 KB measured,
    // 27 B of it). 17.7, raised by measure.
    // 18.05 with the instances of a database several write fenced by nothing from outside: the slots asked before a
    // drop's lock, a copy refused, an open's own mark taken off, an encrypted record refused and said with its sid,
    // a node's state told the slot's (code review №12, cluster 2) (18.020 KB measured, 365 B of it). 18.05, raised
    // by measure.
    // 18.15 with an insert reads its record once, a full cache evicts by one walk, a key pair one listing, a write's
    // keys walked once (code review №12, cluster 5) (18.116 KB measured, 70 B of it). 18.15, raised by measure.
    // 18.7 with a lease neither hangs nor lies: a hung beat late at its fence, renewals bounded, torn reads read
    // twice, deep claims taken (code review №12, cluster 8) (18.663 KB measured, 560 B of it). 18.7, raised by
    // measure.
    // 18.8 with the names of locks and the slots grow without a cost that grows faster (code review №12, cluster 10)
    // (18.771 KB measured, 95 B of it). 18.8, raised by measure.
    // 18.95 with the engine contract, its wrappers and the port (code review №12, cluster 13) (18.902 KB measured,
    // 109 B of it). 18.95, raised by measure.
    // 19.15 with one rule in one place (code review №12, cluster 14) (19.143 KB measured, 246 B of it). 19.15,
    // raised by measure.
    // 19.2 with a Web Lock taken by another context told as lost (code review №12, cluster 15) (19.182 KB measured,
    // 40 B of it). 19.2, raised by measure.
    // 19.5 with one rule of a logger at every door that takes one (2026-12-29) (19.486 KB measured, 300 B of it). 19.5,
    // raised by measure.
    // 19.75 with whole-database operations that say what they did (2026-12-29) (19.742 KB measured, 262 B of it).
    // 19.75, raised by measure.
    // 20.05 with a copy that knows what its source's log lost (2026-12-29) (20.041 KB measured, 306 B of it). 20.05,
    // raised by measure.
    budget: 20.05,
  },
  // The backends as blocks: the Map in memory; the multi-level cache over
  // several (with the contract check it shares with the core).
  {
    label: 'memory — browser (@alexify/syncom/memory)',
    entry: 'src/memory/memory.js',
    platform: 'browser',
    // 0.75 was the Map behind five functions. The engine in memory (src/memory/engine.js: the stores, the log's rows,
    // the catalog's rows kept as they are; engines plan, E2). 3 (2.9 measured), raised by name.
    // 3.2 with the contract's keys (src/engine.js isKvKey, KV_NAMESPACES) and a scrub that swaps a wrapper's copies
    // (review №5 E1). 3.25, raised by name.
    // 3.3 with the engines' shared errors beside the contract (review №5 M-4). 3.5, raised by name.
    // 3.5 with the blobs store and the change stream (sync-parity plan, S3/S4). 4, raised by name.
    // 4.0 (at the line) with a SyncomError's fields guarded (review №7, E11.3; 2026-11-07). 4.25, raised by name.
    // 4.3 with the case-safe file names of the files engine and the files the log does not replay written whole (the
    // alexiskills review, E1; 2026-11-28) (4.274 KB measured). 4.3, raised by measure.
    // 5.9 with its blobs as heads and parts, so that a blob passes the engine in pieces: sessions nothing sees until
    // their commit, ranges, the collecting of what nobody finished (src/blobs/chunked.js, bounds.js, random.js;
    // 2026-12-12) (5.887 KB measured, 1 649 B of it; 2 141 B before the stream view was left out of the engine's
    // bundle and the messages shortened). 5.9, raised by measure.
    // 6.1 with one door for every write session (blobs/bounds.js `sessionDoor`): the digest a session was opened for
    // a promise, a commit that fails aborting its session, the chunked session asking whether a head came to name its
    // parts (code review №8, M-5 / M-1 / R-10; 2026-12-13) (6.085 KB measured, 201 B of it). 6.1, raised by measure.
    // 6.2 with a session's buffer as long as the blob was said to be, a one-part put with no head asked first, a
    // host's `has` at the probe alone for a small upload (code review №8, P-7, P-8, P-9; 2026-12-13) (6.190 KB
    // measured, 98 B of it). 6.2, raised by measure.
    // 6.4 with every record's storage-local `_id` (src/local-id.js, the engines' counters and rowid, the catalog's
    // eighth cell, the cursor's `_id`, `localIdRule`) and MongoDB's own `_id` (2026-12-18) (6.370 KB measured, 177 B of
    // it). 6.4, raised by measure.
    // 6.75 with the unique keys' reservations in the storage (`unique: 'storage'`, a key's `check`: the landing's write
    // set, the engines' `uniques` stores, the backfill; 2026-12-19) (6.739 KB measured, 374 B of it). 6.75, raised by
    // measure.
    // 6.8 with several writers (`writers: 'many'`: src/slot.js and the named lock it holds a slot by, a write landed
    // with its log group, the tries again from prepare, the rev carried; 2026-12-19) (6.790 KB measured, 52 B of it).
    // 6.8, raised by measure.
    // 6.85 with a removal at the rev it was judged at and a reservation's removal from the holder judged (review
    // №11, R-3 and R-4; 2026-12-20) (6.808 KB measured, 18 B of it). 6.85, raised by measure.
    // 6.9 with an open and a close in their order, their observers contained: a logger contained, a sweep listed as
    // it goes and stopped before the lock goes, a key of a temporary file refused, a stale mark of a key pair taken
    // away, an open on its way waited for, a pipeline stopped with its database, a slow close step said (code review
    // №12, cluster 3) (6.854 KB measured, 17 B of it). 6.9, raised by measure.
    // 7 with the names of locks and the slots grow without a cost that grows faster (code review №12, cluster 10)
    // (6.994 KB measured, 135 B of it). 7, raised by measure.
    // 7.05 with several writers under load: a hot record holds up nothing else, SQLite lets the timers run, two
    // builds share their rows (code review №12, cluster 11) (7.026 KB measured, 34 B of it). 7.05, raised by
    // measure.
    // 7.2 with the engine contract, its wrappers and the port (code review №12, cluster 13) (7.178 KB measured, 155
    // B of it). 7.2, raised by measure.
    budget: 7.2,
  },
  // 1.7 with the alexiskills 1.1 conventions (2026-11-25): argument-errors.js, the ALX_ERR_ codes, index reads in
  // place of array destructuring, the helpers the lint split out (1.655 KB measured). 1.7, raised by name.
  {
    label: 'layered — browser (@alexify/syncom/layered)',
    entry: 'src/layered/layered.js',
    platform: 'browser',
    // 1.75 with the temporary files a crash left are swept (fsi.sweep, db.sweep, Database#tidy) (1.733 KB measured,
    // 39 B of it). 1.75, raised by measure.
    // 1.8 with an open and a close in their order, their observers contained: a logger contained, a sweep listed as
    // it goes and stopped before the lock goes, a key of a temporary file refused, a stale mark of a key pair taken
    // away, an open on its way waited for, a pipeline stopped with its database, a slow close step said (code review
    // №12, cluster 3) (1.752 KB measured, 19 B of it). 1.8, raised by measure.
    budget: 1.8,
  },
  // The sync of ops: the manager and the hosting unit, measured ALONE with
  // the op model (packOps), the vectors, the hooks, the scopes and the
  // telemetry writer they share with the core (17.7 measured; what it adds
  // to the core is the 6.8 KB the main entry came down by).
  // 20.4 with presence: the unit's inbound event, the room's memory, the manager's carrying.
  // 21.1 with a contained telemetry writer and a log that answers every durable group (2026-10-26).
  // 22.5 with the review's sync fixes: proof for own streams, the hash chain's heads, presence refusals reported,
  // a bootstrap's pages checked (ALX_ERR_BAD_PAGE, maxPageBytes; 2026-10-27). 23, raised by name.
  // 23.0 with sets shared between versions (the core's ops.js it bundles). 23.5, raised by name.
  // 25.4 with the shared log (src/sync/hubs/shared.js), one-way links, the awaits, a host's rules — authorizeWrite,
  // prove, revoke, query/count — and the dialer's beforeSend and revert (sync-parity plan, S0–S1; 2026-11-06).
  // 25.5, raised by name.
  // 26.4 with the host's `blob` procedure and the dialer's `fetchBlob` (sync-parity plan, S4). 27, raised by name.
  // 27.0 with the relay's watermark kept by log position, the recovery at every start and a bounded stop (review №7,
  // E2.1; 2026-11-07). 27.5, raised by name.
  // 27.6 with the relayed vector and the ordered marker, a hole told, the inbox trimmed, the feeds served from the
  // consumer's ring (review №7, E2.2–E2.4; 2026-11-07). 28, raised by name.
  // 28.5 with the inbox under the writer's rule, the follower's verified forward and held shadow, the dropped entries
  // (review №7, E3.2; 2026-11-07). 29, raised by name.
  // 29.2 with the $regex gate (safeRegex), the scoped walk with its budget and `capped`, Infinity kept (review №7,
  // E3.3; 2026-11-07). 29.5, raised by name.
  // 29.8 with the sessions let go of with their sockets, the thin state taken off, the revocations durable and shared
  // (review №7, E3.4; 2026-11-07). 30, raised by name.
  // 30.3 with prove gating the presence, the blob served by record, beforeSend on hosted pages (review №7, E3.5;
  // 2026-11-07). 31, raised by name.
  // 31.1 with the blobs' door (src/blobs/door.js) the dialer's fetchBlob checks a digest by (review №7, E7.1 merged;
  // 2026-11-07). 31.5, raised by name.
  // 31.5 (at the line) with proveMessage the protocol's and the blobs' MAX_STORED_BYTES (review №7, E11–E12; 2026-11-07).
  // 31.75, raised by name.
  // 32.6 with the attachments' bytes uploaded on push (hosting.js blobPut, manager.js #noteUploads/#upload/#blobLanded;
  // 2026-11-15). 32.7, raised by name.
  // 33.2 with a blob's bytes crossing as a stream of the transport's in pieces, both ways (chunks.js collect and a
  // write loop of its own, blobPut reading a stream to its size, #streamUp; 2026-11-15). 33.3, raised by name. 33.1
  // with the write loop and the stop wrpc 2.1's own (the writable's writeAll, a reader's terminate; 2026-11-16).
  // 33.6 (over by bytes) with the uploads that wait kept on disk — uploads.json of the root kv, read at the open,
  // written as an entry is noted and as one goes (src/sync/blobs/uploads.js UploadQueue; 2026-11-16). 33.7, raised by name.
  // 34.1 with a follower hub taking a peer's upload into the engine's store — blobPut's "not yet" (425) and the
  // lost lease's 403, SharedHub's expect/expects and the inbox's `landed` entry, the dialer's retry at the feed's
  // lull (2026-11-16). 34.1, raised by name.
  // 34.1 (over by bytes) with the `version` op's wire code and the fields a refused one touched (wire.js, manager.js
  // touchedBy; 2026-11-16). 34.2, raised by name.
  // 34.65 with the alexiskills 1.1 conventions (2026-11-25): argument-errors.js, the ALX_ERR_ codes, index reads in
  // place of array destructuring, the helpers the lint split out (34.591 KB measured). 34.65, raised by name.
  // 34.7 with the error classes of alexiskills 1.2 (2026-11-27): the code and the fields in the options,
  // `(message, { code, ...fields })`, at every construction (34.653 KB measured). 34.7, raised by name.
  // 35 with a peer's query, op and hello bounded before they are read: safeRegex's rules and the matched prefix, the
  // claim's depth, the push counted at its rows (the alexiskills review, E3; 2026-11-28) (34.969 KB measured). 35,
  // raised by measure.
  // 35.55 with events that never end the process: the presence and undo events contained, syncom's own listeners left
  // by a bare off(), the Emitter's ArgumentErrors (the alexiskills review, E5; 2026-11-28) (35.512 KB measured). 35.55,
  // raised by measure.
  // 35.75 with a close that lets go of everything: every step on its own, the hosted feeds ended at the close, a second
  // close the first (the alexiskills review, E6; 2026-11-28) (35.702 KB measured). 35.75, raised by measure.
  // 35.8 with the ids drawn from crypto.getRandomValues, anonymize's salted SHA-256, a remote port's errors heard (the
  // alexiskills review, E7–E8; 2026-11-28) (35.754 KB measured). 35.8, raised by measure.
  // 35.85 with the default logger quiet below warn (the alexiskills review, E11; 2026-11-28) (35.806 KB measured).
  // 35.85, raised by measure.
  // 38.3 with an upload held whole by neither end: the stream of a peer's bytes counted, hashed and written into a
  // session of the host's store (blobs/pipe.js, stream.js, bounds.js), SHA-256 of bytes that come in pieces
  // (crypto/hasher.browser.js: the rounds a second time, 671 B), the dialer's store read a part at a time, the
  // answers that tell a stream that broke from bytes that are wrong (2026-12-12) (38.255 KB measured, 2 472 B of
  // it). 38.3, raised by measure.
  // 38.8 with a download held whole by neither end: a host's blob served from its store's read, the dialer's
  // fetch into a session of its store with the answers a peer loop makes of them (next peer, or this node's own
  // trouble), one transfer a digest, the whole fetch beside it, the inline bound (2026-12-12) (38.781 KB
  // measured, 539 B of it). 38.8, raised by measure.
  // 39.05 with the bytes going up on a chain of their own beside the pushes, and the `transfer` event that counts
  // them (2026-12-12) (39.023 KB measured, 248 B of it). 39.05, raised by measure.
  // 40.95 with a download by a URL the host signed (direct.js: the dialer's option, the URL's policy, a request
  // given up when no byte moves, the PUT's half with direct-body.browser.js; the host's option and its signed
  // answer; the peer asked again over the link where a URL fails; 2026-12-12) (40.938 KB measured, 1 945 B of
  // it). 40.95, raised by measure.
  // 41.5 with an upload by a URL the host signed: the probe that asks for one, the bytes sent to it and the host
  // told, the host's check of what its store holds, the link taking over where the URL does not take them
  // (2026-12-12) (41.477 KB measured, 551 B of it). 41.5, raised by measure.
  // 42.3 with a link for a reader: `syncom/blob` with `link: true` answered through the door of the bytes
  // (`linkedBlob`), the response rule of blobs/response.js, the dialer's `blobLink` (2026-12-12) (42.265 KB
  // measured, 807 B of it). 42.3, raised by measure.
  // 42.65 with public attachments on a host: the unit's `isPublic`, the published copy's URL as a link's answer,
  // what a unit takes published at once (`publicUrl`, `publishSoon` in reads.js) (2026-12-12) (42.630 KB measured,
  // 374 B of it). 42.65, raised by measure.
  // 43.1 with a blob's transfers in a zone of their own — src/sync/blobs/transfers.js (BlobTransfers, the manager's
  // delegates beside it) and host.js (`blob`, `blobPut`), cut out of manager.js, hosting.js and reads.js as they
  // were (2026-12-13) (43.073 KB measured, 454 B of it: two modules' wrappers and requires, a class's constructor).
  // 43.1, raised by measure.
  // 43.55 with a store's readings let go of on every way out: the upload's probe by the size and its reading opened
  // only where the host lacks the bytes (`#uploadOne`), the host's `blob` asking the size before it reads, `drain`
  // and a direct download's chunks as iterators that can be returned unread (code review №8, R-1; 2026-12-13)
  // (43.512 KB measured, 447 B of it). 43.55, raised by measure.
  // 43.8 with one door for every write session (blobs/bounds.js `sessionDoor`): the digest a session was opened for a
  // promise, a commit that fails aborting its session, the chunked session asking whether a head came to name its
  // parts (code review №8, M-5 / M-1 / R-10; 2026-12-13) keep() answers for what is no stream; (43.777 KB measured,
  // 272 B of it). 43.8, raised by measure.
  // 44 with an upload's report checked against the store only for a URL the session was signed, one check a digest at
  // a time (`state.signed`, `host.verifying`, `reported` in blobs/host.js; code review №8, S-1; 2026-12-13) (43.960
  // KB measured, 187 B of it). 44, raised by measure.
  // 44.35 with a unit's transfers of blobs counted against `limits.blobsAtOnce` and `limits.blobsPerPeer`
  // (`admitted`, `taken` in blobs/host.js; `pumpLater` tells when it is over; code review №8, SC-1; 2026-12-13)
  // (44.307 KB measured, 355 B of it). 44.35, raised by measure.
  // 44.5 with bytes a host holds told as landed by the probe that finds them, once a digest (`heldHere`), a relay's
  // waiting entries asked of the store again at a hello (`recheck`), a follower's word to its writer tried three
  // times (code review №8, R-6; 2026-12-13) (44.485 KB measured, 178 B of it). 44.5, raised by measure.
  // 44.7 with an upload past one message parked where the link carries no stream (`needsStream`, `parked`), a host's
  // inline `blobPut` bound to 4 MiB (code review №8, P-2; 2026-12-13) (44.670 KB measured, 189 B of it). 44.7, raised
  // by measure.
  // 44.85 with a host's store failure said, counted and answered 503 STORE_FAILED wherever blob and blobPut ask the
  // store (`askStore`; code review №8, O-1; 2026-12-13) (44.817 KB measured, 151 B of it). 44.85, raised by measure.
  // 44.95 with what is public as one rule of the node, asked by the plugin and by a sync host alike
  // (src/blobs/public.js; `attachments({ isPublic })`, a rule of the call, the plugin's seam for a host, a follower
  // tab's refusal; code review №8, S-2; 2026-12-13) (44.944 KB measured, 130 B of it). 44.95, raised by measure.
  // 45.35 with what a published copy says decided at the door and its variant in the copy's name, a register one
  // check for the plugin and a host's door (`publicationDoor`, response.js `variantOf`, register.js; code review №8,
  // S-4; 2026-12-13) (45.319 KB measured, 384 B of it). 45.35, raised by measure.
  // 45.5 with the upload queue a kv key an entry with no bound, in a namespace of its own (`uploads` in KV_NAMESPACES
  // — 7 B in every bundle that carries engine.js), a follower hub's `lost` (code review №8, SC-2, SC-3; 2026-12-13)
  // (45.479 KB measured, 136 B of it). 45.5, raised by measure.
  // 45.8 with a page's registers noted before the page is sent and settled against its answer, an entry asked for
  // only once the host answered for it (`noteUploads`, `pushed`, `confirm`; code review №8, R-2; 2026-12-13) (45.752
  // KB measured, 279 B of it). 45.8, raised by measure.
  // 46.15 with an upload that failed owed and tried again in its time — one pass queued a peer, a wait per entry that
  // doubles, `resume` at a sign of life, `peers().uploads`, not in sync while owed (code review №8, R-4, R-5;
  // 2026-12-13) (46.147 KB measured, 405 B of it). 46.15, raised by measure.
  // 46.45 with a peer sent a few uploads at once, the smaller first, and one at a time once its host says busy
  // (`pooled`, `#sized`, `#sent`, `peer.slots`; code review №8, SC-4; 2026-12-13) (46.432 KB measured, 291 B of it).
  // 46.45, raised by measure.
  // 46.5 with a sweep that hears every op landing while it runs and a host that holds the digest it answers for
  // (`#heard`, `#hold`, host.js `held`; code review №8, R-3; 2026-12-13) (46.486 KB measured, 56 B of it). 46.5,
  // raised by measure.
  // 46.65 with the policy of a direct URL — named origins the whole list, http(s) alone, an upload's type bytes — and
  // a mismatch behind a URL told as the URL's failure (code review №8, S-3; 2026-12-13) (46.604 KB measured, 120 B of
  // it). 46.65, raised by measure.
  // 46.75 with a direct upload given up where no byte moves: a browser's Blob timed by its size (`span`, `within`),
  // progress told by the request (`#teller`) (code review №8, R-8; 2026-12-13) (46.736 KB measured, 136 B of it).
  // 46.75, raised by measure.
  // 46.8 with a direct failure said by reason, direction and the cause's name and code alone, `peers().direct`,
  // `received/absent` (code review №8, O-4, O-5; 2026-12-13) (46.797 KB measured, 62 B of it). 46.8, raised by
  // measure.
  // 46.95 with a signal raced with every chunk asked for — in the stream that counts a put and in `keep` — and a
  // reader's stream cancellable while it waits (code review №8, R-7; 2026-12-13) (46.943 KB measured, 150 B of it).
  // 46.95, raised by measure.
  // 47.5 with the transfers of blobs ended with the manager — a controller for what it makes, one for what it serves,
  // a wait for them to let go, 503 CLOSING after; a signal raced by one listener a stream (`stoppable`) (code review
  // №8, R-9; 2026-12-13) (47.460 KB measured, 529 B of it). 47.5, raised by measure.
  // 47.8 with a turn per peer for a blob's fetches — six at once, first come first served — and 429/503 read as WAIT,
  // never as a blob nobody holds (code review №8, SC-5; 2026-12-13) (47.765 KB measured, 312 B of it). 47.8, raised
  // by measure.
  // 47.85 with a sealed blob's key bound to its length, its read in two asks (one in the last segment) over a reading
  // held open, failures that say why, and `gone` shared by every keyspace in blobs/bounds.js (code review №8, S-6,
  // M-4, P-3; 2026-12-13) (47.829 KB measured, 66 B of it). 47.85, raised by measure.
  // 48.05 with a peer passed by a fetch said in the log with its outcome, the fetch's error counting who failed, and
  // the plugin's error keeping what the fetch said (code review №8, O-2; 2026-12-13) (48.012 KB measured, 187 B of
  // it). 48.05, raised by measure.
  // 48.2 with a host's refusal of a blob names the blob (`saidOf`), the one removal a host makes is
  // `sync.blobPut.removed`, wrong bytes counted a mismatch (code review №8, O-3; 2026-12-13) (48.188 KB measured, 180
  // B of it). 48.2, raised by measure.
  // 48.4 with a transfer told from its start to its end or its failure (`#begin`), a whole fetch counted too,
  // `sync.transfers()` (code review №8, O-7; 2026-12-13) (48.371 KB measured, 188 B of it). 48.4, raised by measure.
  // 48.7 with a transfer as a span and timed (`syncom.blob.duration`), a served blob counted when its pump ends, the
  // sessions gauge, the node and the record on a host's failure lines (code review №8, O-9, O-11; 2026-12-13) (48.664
  // KB measured, 300 B of it). 48.7, raised by measure.
  // 48.75 with the browser hasher's pause by `scheduler.yield()` or a message, never a timer a browser clamps (code
  // review №8, P-5; 2026-12-13) (48.727 KB measured, 55 B of it). 48.75, raised by measure.
  // 48.8 with a session's buffer as long as the blob was said to be, a one-part put with no head asked first, a
  // host's `has` at the probe alone for a small upload (code review №8, P-7, P-8, P-9; 2026-12-13) (48.759 KB
  // measured, 33 B of it). 48.8, raised by measure.
  // 48.85 with the registers of a record's data found by src/blobs/register.js (`registersOf`), which the host's door
  // bundles (2026-12-15) (48.814 KB measured, 67 B of it). 48.85, raised by measure.
  // 49.8 with `unit({ relays })`, the word of the hubs of one log, `ALX_ERR_GAP` (2026-12-15) (49.765 KB measured, 944 B
  // of it). 49.8, raised by measure.
  // 50.3 with one rule of what a word tells (src/vector.js `newsOf`, `wordsOf`), said a scope at a time, taken
  // whenever its own node says it and said again to a host that names the pusher only now (2026-12-15) (50.292 KB
  // measured, 540 B of it). 50.3, raised by measure.
  // 50.35 with a word on a joined state taken on proof (src/word.js), and the proofs of the streams the log let go of
  // kept (src/proofs.js) (2026-12-15) (50.324 KB measured, 33 B of it). 50.35, raised by measure.
  // 50.4 with the vector a peer is told narrowed to its scopes (src/vector.js `scopedVector`) (2026-12-15) (50.388 KB
  // measured, 65 B of it). 50.4, raised by measure.
  // 50.75 with a joined state the receiver's vector covers left out of a push (src/sync/outbound.js `coveredBy`)
  // (2026-12-15) (50.727 KB measured, 347 B of it). 50.75, raised by measure.
  // 50.8 with a peer caught up until nothing is written behind the push (src/sync/manager.js `#catchUp`) (2026-12-15)
  // (50.769 KB measured, 43 B of it). 50.8, raised by measure.
  // 50.9 with what waits for a newer schema version bounded, counted and told (src/hold.js `isTooNew`, `waitingOf`;
  // `log.pinned`) (2026-12-15) (50.881 KB measured, 115 B of it). 50.9, raised by measure.
  // 51.05 with the streams a gap stands in kept for peers() (src/sync/manager.js `#gapsOf`) (2026-12-15) (51.025 KB
  // measured, 148 B of it). 51.05, raised by measure.
  // 51.1 with the pushes and the uploads to a host held behind the proof of the key (src/sync/manager.js
  // `#proveFirst`) (2026-12-15) (51.059 KB measured, 36 B of it). 51.1, raised by measure.
  // 51.15 with a database's name (src/options.js `name`, src/database.js `#loadName`, src/logger.js `withFields`, the
  // telemetry's `syncom.db`) and the writers of a process held by medium and path (src/registry.js, `closeDuplicates`)
  // (2026-12-18) (51.130 KB measured, 73 B of it). 51.15, raised by measure.
  // 51.2 with named locks (src/named-lock.js and the keyed lease of src/lock.js, the `locks` namespace let through the
  // gated views, an engine's `mutex` carried and waited for across a port; 2026-12-19) (51.195 KB measured, 54 B of
  // it). 51.2, raised by measure.
  // 51.3 with several writers hosting over the shared log and their maintenance on one instance (src/maintenance.js,
  // `db.maintenance` as a sweep's and a pipeline's leader; 2026-12-19) (51.269 KB measured, 75 B of it). 51.3, raised
  // by measure.
  // 51.4 with sync.unit() refused under several writers without a shared log (51.378 KB measured, 97 B of it). 51.4,
  // raised by measure.
  // 51.6 with a pipeline of several writers follows the shared log's topic: the hub's turns, the seam's topic and
  // refresh, the pipeline's reader (51.597 KB measured, 224 B of it). 51.6, raised by measure.
  // 51.65 with a lock names the space its pid is a pid of (51.604 KB measured, 8 B of it). 51.65, raised by measure.
  // 51.7 with what the instances do is told: conflicts, locks, the maintenance, the follow (51.650 KB measured, 36 B
  // of it: 52 890 bytes against the 52 889.6 of 51.65). 51.7, raised by measure.
  // 51.75 with /mql holds an update to the fields it touched ([VIEW], tx[CHANGED]) (51.703 KB measured, 24 B of it).
  // 51.75, raised by measure.
  // 51.8 with an insertMany's unnamed documents minted ahead and read in one read, one bound and one list (code
  // review №12, cluster 4) (51.762 KB measured, 17 B of it). 51.8, raised by measure.
  // 52 with what a slot no instance holds left out of the shared log relayed by the maintenance leader, a pipeline's
  // turn read strictly (code review №12, cluster 6) (51.966 KB measured, 209 B of it). 52, raised by measure.
  // 52.1 with a pipeline's rebuild reads the topic on, a hub saves its cursor once a second, a turn carries its
  // stamp (code review №12, cluster 6) (52.067 KB measured, 104 B of it). 52.1, raised by measure.
  // 52.4 with one rule in one place (code review №12, cluster 14) (52.354 KB measured, 285 B of it). 52.4, raised by
  // measure.
  // 52.6 with the scope an op declares held to its record's, a client without scopes refused (2026-12-27) (52.586 KB
  // measured, 237 B of it). 52.6, raised by measure.
  // 52.65 with a refusal's check in the details wrpc carries (2026-12-27) (52.621 KB measured, 31 B of it). 52.65,
  // raised by measure.
  // 53.7 with a peer's rooms and its hello ended with its scope and its identity (2026-12-27) (53.664 KB measured, 1068
  // B of it). 53.7, raised by measure.
  // 55.6 with a user's scopes asked at hello and again, a node living by its grant (2026-12-27) (55.579 KB measured,
  // 1961 B of it). 55.6, raised by measure.
  // 58.9 with a node bound to its user, a user's own ops and name alone (2026-12-27) (58.869 KB measured, 3369 B of
  // it). 58.9, raised by measure.
  // 59.15 with a word that rights changed (2026-12-27) (59.120 KB measured, 257 B of it). 59.15, raised by measure.
  // 59.25 with what syncom asks again itself, a feed opened by sync(url) (2026-12-27) (59.248 KB measured, 131 B of
  // it). 59.25, raised by measure.
  // 59.55 with a refused op undone (2026-12-27) (59.538 KB measured, 297 B of it). 59.55, raised by measure.
  // 60.6 with what a host refused, told on (2026-12-27) (60.557 KB measured, 1043 B of it). 60.6, raised by measure.
  // 60.7 with one hello on a connection (2026-12-27) (60.683 KB measured, 129 B of it). 60.7, raised by measure.
  // 61.5 with what is taken back staying taken (2026-12-27) (61.450 KB measured, 786 B of it). 61.5, raised by
  // measure.
  // 62.9 with what the hubs say kept until it is heard (2026-12-27) (62.884 KB measured, 1468 B of it). 62.9, raised
  // by measure.
  // 63.5 with what a host lets out (2026-12-27) (63.466 KB measured, 596 B of it). 63.5, raised by measure.
  // 63.9 with records beside a refusal within a bound (2026-12-27) (63.893 KB measured, 437 B of it). 63.9, raised by
  // measure.
  // 63.95 with records beside a refusal within a bound (2026-12-27) (63.930 KB measured, 475 B of it). 63.95, raised
  // by measure.
  // 64.4 with a change of rights that costs its own sessions (2026-12-27) (64.371 KB measured, 461 B of it). 64.4,
  // raised by measure.
  // 64.75 with a host that says what becomes of its sessions (2026-12-27) (64.721 KB measured, 357 B of it). 64.75,
  // raised by measure.
  // 64.9 with the hosted nodes and the undoing modules of their own (2026-12-27) (64.865 KB measured, 148 B of it).
  // 64.9, raised by measure.
  // 65.3 with what a walk at random found (2026-12-27) (65.295 KB measured, 440 B of it). 65.3, raised by measure.
  // 65.35 with a revoke of everything that takes everything (2026-12-27) (65.310 KB measured, 15 B of it). 65.35,
  // raised by measure.
  // 66.5 with scopes given back (2026-12-28) (66.497 KB measured, 1216 B of it). 66.5, raised by measure.
  // 66.7 with a hello that no word goes past (2026-12-28) (66.674 KB measured, 181 B of it). 66.7, raised by measure.
  // 67.25 with a last look before an answer goes (2026-12-28) (67.206 KB measured, 545 B of it). 67.25, raised by
  // measure.
  // 68.3 with a hub's words that nothing blocks (2026-12-28) (68.259 KB measured, 1078 B of it). 68.3, raised by
  // measure.
  // 68.75 with rights asked for who is there (2026-12-28) (68.723 KB measured, 475 B of it). 68.75, raised by measure.
  // 68.9 with rooms that are silent while nobody can tell (2026-12-28) (68.881 KB measured, 163 B of it). 68.9, raised
  // by measure.
  // 69.3 with a scope more fetched alone (2026-12-28) (69.264 KB measured, 392 B of it). 69.3, raised by measure.
  // 69.4 with the options of a unit a module (2026-12-28) (69.384 KB measured, 157 B of it). 69.4, raised by measure.
  // 35.5 with the hosting side and the hubs of a shared log blocks of their own (2026-12-28): what a node that dials
  // alone never ran (35.474 KB measured, 33.9 KB less).
  // 70.7 with the paths of a peer's state, which it brings (src/replication/), and what of the core they stand on: none
  // of it new to a database that syncs — a client in one bundle weighs what it weighed (70.691 KB measured).
  // 70.85 with the life of a database and of a connection in the log (2026-12-29) (70.829 KB measured, 140 B of it).
  // 70.85, raised by measure.
  // 70.95 with a goodbye over a connection the application keeps (`#sayBye`) (2026-12-30) (70.920 KB measured, 93 B of
  // it). 70.95, raised by measure.
  { label: 'sync — browser (@alexify/syncom/sync)', entry: 'src/sync/sync.js', platform: 'browser', budget: 70.95 },
  // What takes another node's state, the core's until 2026-12-28: a peer's page, a joined snapshot, a refused op undone.
  // Alone it bundles what it folds and writes with — the op model, the log, the commit path — which every database has:
  // beside the core it is some 10 KB, the main entry's until then (43.251 KB measured).
  {
    label: 'replication — browser (@alexify/syncom/replication)',
    entry: 'src/replication/replication.js',
    platform: 'browser',
    // 43.45 with one rule of a logger at every door that takes one (2026-12-29) (43.446 KB measured, 201 B of it).
    // 43.45, raised by measure.
    budget: 43.45,
  },
  // The hosting side: the unit, the sessions, whose a node is and what was taken back from it. A browser that hosts for
  // its peers over WebRTC carries it (38.379 KB measured, 2026-12-28); most of it is beside `/sync` in one bundle.
  // 38.5 with a host that cannot tell which record names a blob, and a sweep without its tags (2026-12-29) (38.487 KB
  // measured, 90 B of it). 38.5, raised by measure.
  // 38.55 with failures nobody heard said (2026-12-29) (38.511 KB measured, 24 B of it). 38.55, raised by measure.
  // 38.6 with the life of a database and of a connection in the log (2026-12-29) (38.575 KB measured, 66 B of it).
  // 38.6, raised by measure.
  // 38.65 with a unit's grants its own on a connection (`greetedOn`) (2026-12-30) (38.635 KB measured, 61 B of it).
  // 38.65, raised by measure.
  // 38.85 with one node on a connection: a second refused, a goodbye (`checkFree`, `bye`) (2026-12-30) (38.813 KB
  // measured, 182 B of it). 38.85, raised by measure.
  // 39 with a unit's rooms and events under its own name (`unitOf`) (2026-12-30) (38.963 KB measured, 154 B of it). 39,
  // raised by measure.
  { label: 'host — browser (@alexify/syncom/host)', entry: 'src/host/host.js', platform: 'browser', budget: 39 },
  // The hubs of a shared log: servers', and self-contained all the same (25.809 KB measured, 2026-12-28).
  // 25.9 with the life of a database and of a connection in the log (2026-12-29) (25.853 KB measured, 24 B of it).
  // 25.9, raised by measure.
  // 26.05 with one node on a connection, in the host's part it carries (src/host/sessions.js) (2026-12-30) (26.030 KB
  // measured, 158 B of it). 26.05, raised by measure.
  // 26.15 with a unit's rooms and events under its own name (src/host/sessions.js) (2026-12-30) (26.141 KB measured,
  // 114 B of it). 26.15, raised by measure.
  { label: 'hubs — browser (@alexify/syncom/hubs)', entry: 'src/hubs/hubs.js', platform: 'browser', budget: 26.15 },
  // The schema: the definitions read once, the validator adapters, the lens.
  // 4.3 with a set folded back by path (src/schema/entity.js over src/paths.js).
  // 8.75 with the alexiskills 1.1 conventions (2026-11-25): argument-errors.js, the ALX_ERR_ codes, index reads in
  // place of array destructuring, the helpers the lint split out (8.697 KB measured). 8.75, raised by name.
  // 8.8 with the error classes of alexiskills 1.2 (2026-11-27): the code and the fields in the options,
  // `(message, { code, ...fields })`, at every construction (8.774 KB measured). 8.8, raised by name.
  {
    label: 'schema — browser (@alexify/syncom/schema)',
    entry: 'src/schema/schema.js',
    platform: 'browser',
    // 4.6 with the canonical JSON in shape.js.
    // 5.9 with migrate(), check() and schema.json moved out of the core (the
    // main entry 50.8 → 50.1; 2026-10-27). 6, raised by name.
    // 6.0 (over by bytes) with a peer's `actor` and `from` bounded in shape.js (MAX_ACTOR; review №4, E4). 6.5,
    // raised by name.
    // 6.6 with the id named by the data, a composite id and the declared references read off a schema's relations
    // (collections plan, C1.2–C1.8). 7, raised by name.
    // 7.0 with isQuotaError in the errors it shares with the core (sync-parity plan, S5); was 7. 7.25, raised by name.
    // 8.6 with a migration that writes what the lens changed (migrateRecord: the record compared name by name, a
    // rename told by its value) — src/compose.js rides along, which an app bundle shares with the core
    // (2026-11-16). 8.6, raised by name.
    // 8.85 with a peer's query, op and hello bounded before they are read: safeRegex's rules and the matched prefix,
    // the claim's depth, the push counted at its rows (the alexiskills review, E3; 2026-11-28) (8.827 KB measured).
    // 8.85, raised by measure.
    // 8.9 with the booleans named is/has/can/should (the alexiskills review, E14: the exported predicates and the
    // private fields, which a minifier keeps) (8.854 KB measured). 8.9, raised by measure.
    // 9 with what waits for a newer schema version bounded, counted and told (src/hold.js `isTooNew`, `waitingOf`;
    // `log.pinned`) (2026-12-15) (8.967 KB measured, 81 B of it). 9, raised by measure.
    // 9.2 with the unique keys' reservations in the storage (`unique: 'storage'`, a key's `check`: the landing's write
    // set, the engines' `uniques` stores, the backfill; 2026-12-19) (9.173 KB measured, 208 B of it). 9.2, raised by
    // measure.
    // 9.25 with mql: one rule of a name from outside (names.js), own-key walks, the bounds of an array's backfill
    // and of a value's and an expression's depth (9.206 KB measured, 7 B of it). 9.25, raised by measure.
    // 9.3 with a pattern refused wherever it is, a cursor builder's spec held, nothing of a stored value a
    // prototype, a filter's levels and a path's segments counted (code review №12, cluster 4) (9.259 KB measured, 11
    // B of it). 9.3, raised by measure.
    // 9.35 with one rule in one place (code review №12, cluster 14) (9.316 KB measured, 59 B of it). 9.35, raised by
    // measure.
    // 9.45 with whole-database operations that say what they did (2026-12-29) (9.438 KB measured, 99 B of it). 9.45,
    // raised by measure.
    budget: 9.45,
  },
  // The OpenTelemetry adapter: the tracer and meter resolved, the instruments, the gauges.
  // 4.1 with nine instruments more — the query cache, live changes, plans, bulk rows, pipeline turns and lag, cleanup, dumps, named inserts (review №6, E7; 2026-11-02). 4.5, raised by name.
  // 4.8 with ten instruments more — the shared log's ops, entries and lag, the revokes, the reads and their rows, the blobs
  // and their bytes, the tabs' calls and failovers — and a refusal's reason (review №7, E9; 2026-11-07). 5, raised by name.
  {
    // 6.35 with a host that says what becomes of its sessions (2026-12-27) (6.324 KB measured, 297 B of it). 6.35,
    // raised by measure.
    // 6.4 with scopes given back (2026-12-28) (6.371 KB measured, 48 B of it). 6.4, raised by measure.
    label: 'telemetry — browser (@alexify/syncom/telemetry)',
    entry: 'src/telemetry/telemetry.js',
    platform: 'browser',
    // 5.05 with the gauge of what is owed the dialed hosts, `syncom.uploads.pending`, and the gauges' units as a
    // table (code review №8, O-11; 2026-12-13) (5.039 KB measured, 70 B of it). 5.05, raised by measure.
    // 5.2 with a transfer as a span and timed (`syncom.blob.duration`), a served blob counted when its pump ends, the
    // sessions gauge, the node and the record on a host's failure lines (code review №8, O-9, O-11; 2026-12-13)
    // (5.168 KB measured, 132 B of it). 5.2, raised by measure.
    // 5.25 with a word on a joined state taken on proof (src/word.js), and the proofs of the streams the log let go
    // of kept (src/proofs.js) (2026-12-15) (5.243 KB measured, 77 B of it). 5.25, raised by measure.
    // 5.3 with what waits for a newer schema version bounded, counted and told (src/hold.js `isTooNew`, `waitingOf`;
    // `log.pinned`) (2026-12-15) (5.281 KB measured, 39 B of it). 5.3, raised by measure.
    // 5.4 with the attachments' bytes brought four at once, with a signal, progress, a span and a count
    // (blobs/carry.js) (2026-12-15) (5.373 KB measured, 94 B of it). 5.4, raised by measure.
    // 5.55 with a database's name (src/options.js `name`, src/database.js `#loadName`, src/logger.js `withFields`, the
    // telemetry's `syncom.db`) and the writers of a process held by medium and path (src/registry.js,
    // `closeDuplicates`) (2026-12-18) (5.529 KB measured, 160 B of it). 5.55, raised by measure.
    // 5.95 with what the instances do is told: conflicts, locks, the maintenance, the follow (5.908 KB measured, 389
    // B of it). 5.95, raised by measure.
    // 6.05 with who holds a lock, and what the instances count, said where it was dropped (code review №12, cluster
    // 9) (6.034 KB measured, 94 B of it). 6.05, raised by measure.
    // 6.45 with a hub's words that nothing blocks (2026-12-28) (6.429 KB measured, 59 B of it). 6.45, raised by
    // measure.
    // 6.5 with rights asked for who is there (2026-12-28) (6.479 KB measured, 52 B of it). 6.5, raised by measure.
    // 6.85 with failures nobody heard said (2026-12-29) (6.822 KB measured, 351 B of it). 6.85, raised by measure.
    // 6.9 with wrpc's own telemetry value read (`optionsOf`) (2026-12-30) (6.852 KB measured, 31 B of it). 6.9, raised
    // by measure.
    budget: 6.9,
  },
  // Queries: the predicate, the planner and the cursor, measured ALONE with
  // the catalog's value keys it shares with the core.
  // 6.0 with src/ in procedural loops (no array callbacks — a loop is longer than a callback; 2026-10-26).
  // 7.0 with the catalog persisted through a store (src/engine.js kvNamespace/fsiNamespace; engines plan, E1.3). 7.5, raised by name.
  // 7.6 with `Catalog.define` and the action stream (collections plan, C1.1). 7.8, raised by name.
  // 7.9 with the write terminals (update/modify/delete by query) and `matches` (collections plan, C1.5–C1.6). 8.2, raised by name.
  // 8.3 with a page's references populated (`populate`; collections plan, C1.8). 8.5, raised by name.
  // 8.7 with immutable builders, `$type`/`$size`/`$mod`/`$all`/`$elemMatch`/`$nor` and `matches` (collections plan, C2.1). 9, raised by name.
  // 10.3 with live queries kept by event-reduce (src/query/live.js), `watchCount` and the query cache
  // (src/query/cache.js; collections plan, C2.2). 10.5, raised by name.
  // 11.3 with keyset paging (`page`/`after`), `distinct`/`countBy` and `nearest` over src/search/distance.js
  // (collections plan, C2.3). 11.5, raised by name.
  // 12.8 with the planner (src/query/plan.js), `explain()` and the catalog's sorted indexes it reads (collections plan,
  // C3.1–C3.2). 13.5, raised by name.
  // 14.9 with the catalog it is measured with standing on SortedIndex (src/sorted.js, bundled alone here; in an app the
  // core shares it) (review №6, E4.2). 15, raised by name.
  // 15.5 with the cursor pulling a lazy scan, keyset by id over the postings and the collection, count() from the index,
  // stream() running once where no index sorts (review №6, E4.4). 15.5 — at the measure; 16, raised by name.
  // 16.5 with the planner's cost model — estimate, cardinality, narrow, a $in scanned value by value (review №6, E4.5;
  // the design estimated 14.5 for all of E4). 17, raised by name.
  // 17.0 with a live run delivering a row that stayed as the copy it was, nearest() streamed into its sink, the
  // cache bounded by rows and the key built once (review №6, E5.2–E5.3; 2026-11-02). 17.5, raised by name.
  // 17.5 with the sealed records joining a cursor's candidates (sync-parity plan, S5); was 17.5. 18, raised by name.
  // 18.05 with a peer's query, op and hello bounded before they are read: safeRegex's rules and the matched prefix, the
  // claim's depth, the push counted at its rows (the alexiskills review, E3; 2026-11-28) (18.031 KB measured). 18.05,
  // raised by measure.
  // 18.1 with the modules in order: the functions above the classes, the exports in the order of the file (the
  // alexiskills review, E12; 2026-11-28) (18.058 KB measured). 18.1, raised by measure.
  // 18.15 with the record id named sid everywhere — the op's key, rows, the contract, the seam (2026-12-18) (18.108 KB
  // measured, 8 B of it). 18.15, raised by measure.
  // 18.65 with every record's storage-local `_id` (src/local-id.js, the engines' counters and rowid, the catalog's
  // eighth cell, the cursor's `_id`, `localIdRule`) and MongoDB's own `_id` (2026-12-18) (18.600 KB measured, 504 B of
  // it). 18.65, raised by measure.
  // 18.7 with the unique keys' reservations in the storage (`unique: 'storage'`, a key's `check`: the landing's write
  // set, the engines' `uniques` stores, the backfill; 2026-12-19) (18.683 KB measured, 82 B of it). 18.7, raised by
  // measure.
  // 18.8 with `sid` narrowed by the catalog's rows, an `_id` of another collection left out, an `$elemMatch` of
  // `$and`/`$or`/`$nor` a filter (2026-12-19) (18.765 KB measured, 84 B of it). 18.8, raised by measure.
  // 19.1 with the catalog's rows ride with the records of several writers: staged rows, the shared open (19.063 KB
  // measured, 281 B of it). 19.1, raised by measure.
  // 19.2 with the catalog's map of local ids made at its first asking; a projected row copied as it is built (19.155
  // KB measured, 86 B of it). 19.2, raised by measure.
  // 19.25 with an insertMany's unnamed documents minted ahead and read in one read, one bound and one list (code
  // review №12, cluster 4) (19.201 KB measured, 16 B of it). 19.25, raised by measure.
  // 19.35 with a catalog row counted once, nothing kept where nobody saves, the catalog saved as of the applied
  // position (code review №12, cluster 5) (19.305 KB measured, 106 B of it). 19.35, raised by measure.
  // 19.4 with the names of locks and the slots grow without a cost that grows faster (code review №12, cluster 10)
  // (19.391 KB measured, 88 B of it). 19.4, raised by measure.
  // 19.5 with several writers under load: a hot record holds up nothing else, SQLite lets the timers run, two builds
  // share their rows (code review №12, cluster 11) (19.495 KB measured, 107 B of it). 19.5, raised by measure.
  // 19.55 with the engine contract, its wrappers and the port (code review №12, cluster 13) (19.526 KB measured, 32
  // B of it). 19.55, raised by measure.
  { label: 'query — browser (@alexify/syncom/query)', entry: 'src/query/query.js', platform: 'browser', budget: 19.55 },
  // Versions: the fold of the log, the tags, the view at a tag — measured
  // ALONE with the write path, the snapshot pages and the patches it shares
  // with the core.
  // 42.2 with the alexiskills 1.1 conventions (2026-11-25): argument-errors.js, the ALX_ERR_ codes, index reads in
  // place of array destructuring, the helpers the lint split out (42.175 KB measured). 42.2, raised by name.
  // 42.25 with a caller's sparse array read as its methods read it (alexiskills 1.1.2, 2026-11-25): a hole
  // skipped and a dense copy handed on in the schema, the query and the patches (42.213 KB measured). 42.25, raised by name.
  // 42.35 with the error classes of alexiskills 1.2 (2026-11-27): the code and the fields in the options,
  // `(message, { code, ...fields })`, at every construction (42.314 KB measured). 42.35, raised by name.
  {
    // 48.6 with what is taken back staying taken (2026-12-27) (48.589 KB measured, 186 B of it). 48.6, raised by
    // measure.
    // 48.7 with records beside a refusal within a bound (2026-12-27) (48.680 KB measured, 93 B of it). 48.7, raised by
    // measure.
    // 48.95 with a change of rights that costs its own sessions (2026-12-27) (48.948 KB measured, 275 B of it). 48.95,
    // raised by measure.
    // 49 with a host that says what becomes of its sessions (2026-12-27) (48.970 KB measured, 22 B of it). 49, raised
    // by measure.
    // 49.15 with what a walk at random found (2026-12-27) (49.105 KB measured, 139 B of it). 49.15, raised by measure.
    label: 'versions — browser (@alexify/syncom/versions)',
    entry: 'src/versions/versions.js',
    platform: 'browser',
    // 32.9 with the write path's hash chain (src/header.js, the log's fingerprints). 33.5, raised by name.
    // 33.8 with the review's write-path fixes it bundles (a transaction's records held once, sets shared
    // between versions, an op on a purged record stripped). 34.5, raised by name.
    // 34.8 with the log's stream index and the segments read from the listing; 2026-10-27. 35, raised by name.
    // 35.1 with the write path's pieces at once and the log's enqueue (a group's promise shared, its callbacks
    // once durable; 2026-10-31). 35.5, raised by name.
    // 35.5 (over by a few bytes) with a write made at once. 36, raised by name.
    // 36.1 with the log's lines and segments of them. 36.5, raised by name.
    // 36.8 with a list read when it is read and keystrokes coalesced. 37, raised by name.
    // 37.0 (over by bytes) with what a text handle stands on. 37.5, raised by name.
    // 37.9 with SHA-256 in JavaScript (src/crypto/sha256.js), so the browser makes a write at once. 38, raised by name.
    // 38.0 (over by bytes) with a handle's flush taking what its edits made. 38.5, raised by name.
    // 38.5 (over by bytes) with the log's failed line taken out, the index's counter kept, the evidence copies
    // scrubbed, the writes counted by path and one close (review №4, E3–E9). 39, raised by name.
    // 39.5 with the log's store seam the versions plugin bundles with the log (engines plan, E1.2). 40, raised by name.
    // 40.1 with the write path's `expect: ABSENT` and the immutables it bundles (review №6, E2). 40.5, raised by name.
    // 40.5 (over by bytes) with the cursor and the catalog it bundles grown through E5 (review №6, E5.6; 2026-11-02). 41,
    // raised by name.
    // 41.1 with the writer's methods for the sync blocks, the tabs and the blobs it bundles with the core's write path
    // (review №7, E9; 2026-11-07). 41.5, raised by name.
    // 41.7 with the op model's `version` op and the version's stamp (`meta.vs`) it bundles with the write path
    // (2026-11-16). 41.7, raised by name.
    // 41.8 (over by bytes) with a kind change in a diff and the refusal's kinds it bundles (2026-11-16). 41.8,
    // raised by name.
    // 42.45 with the ids drawn from crypto.getRandomValues, anonymize's salted SHA-256, a remote port's errors heard
    // (the alexiskills review, E7–E8; 2026-11-28) (42.427 KB measured). 42.45, raised by measure.
    // 42.5 with the async contracts: a lock wait's signal, the delays capped at 2^31 − 1, signing in chunks, the
    // backoffs jittered, the engines' errors coded (the alexiskills review, E9; 2026-11-28) (42.484 KB measured). 42.5,
    // raised by measure.
    // 42.55 with the modules in order: the functions above the classes, the exports in the order of the file (the
    // alexiskills review, E12; 2026-11-28) (42.528 KB measured). 42.55, raised by measure.
    // 42.7 with `readingOf` in src/bootstrap.js, which the snapshot of a tag bundles (2026-12-15) (42.678 KB measured,
    // 140 B of it). 42.7, raised by measure.
    // 43.2 with src/hold.js, which src/bootstrap.js bundles here (2026-12-15) (43.178 KB measured, 512 B of it). 43.2,
    // raised by measure.
    // 43.35 with the streams of a joined state by source and scope (src/vector.js `opKey`, `keyScope`; 2026-12-15) (43.342
    // KB measured, 168 B of it). 43.35, raised by measure.
    // 43.65 with one rule of what a word tells (src/vector.js `newsOf`, `wordsOf`), said a scope at a time, taken
    // whenever its own node says it and said again to a host that names the pusher only now (2026-12-15) (43.617 KB
    // measured, 282 B of it). 43.65, raised by measure.
    // 44.9 with a word on a joined state taken on proof (src/word.js), and the proofs of the streams the log let go
    // of kept (src/proofs.js) (2026-12-15) (44.874 KB measured, 1287 B of it). 44.9, raised by measure.
    // 44.95 with the vector a peer is told narrowed to its scopes (src/vector.js `scopedVector`) (2026-12-15) (44.936
    // KB measured, 63 B of it). 44.95, raised by measure.
    // 45 with a joined state the receiver's vector covers left out of a push (src/sync/outbound.js `coveredBy`)
    // (2026-12-15) (44.956 KB measured, 21 B of it). 45, raised by measure.
    // 45.25 with what waits for a newer schema version bounded, counted and told (src/hold.js `isTooNew`,
    // `waitingOf`; `log.pinned`) (2026-12-15) (45.203 KB measured, 253 B of it). 45.25, raised by measure.
    // 45.45 with every record's storage-local `_id` (src/local-id.js, the engines' counters and rowid, the catalog's
    // eighth cell, the cursor's `_id`, `localIdRule`) and MongoDB's own `_id` (2026-12-18) (45.421 KB measured, 197 B
    // of it). 45.45, raised by measure.
    // 45.95 with several writers (`writers: 'many'`: src/slot.js and the named lock it holds a slot by, a write landed
    // with its log group, the tries again from prepare, the rev carried; 2026-12-19) (45.922 KB measured, 513 B of it).
    // 45.95, raised by measure.
    // 46 with syncom's own locks named apart (`@slot.<name>`, `@maintenance`, refused by `db.locks`) and a conflict
    // logged at debug (2026-12-19) (45.954 KB measured, 33 B of it). 46, raised by measure.
    // 46.35 with the retry levers of several writers: writers.backoff, retryFor and onConflict, a call's own retries
    // and retryFor handed on by every write method (46.318 KB measured, 329 B of it). 46.35, raised by measure.
    // 46.4 with mql: one rule of a name from outside (names.js), own-key walks, the bounds of an array's backfill
    // and of a value's and an expression's depth (46.353 KB measured, 12 B of it). 46.4, raised by measure.
    // 46.45 with mql: a large top-k gathered and sorted; a transaction reads a record's absence once; a static's
    // refusal names the plugin (46.428 KB measured, 77 B of it). 46.45, raised by measure.
    // 46.5 with _id is no field on any path: isField in the op model, every kind's key refused locally (46.482 KB
    // measured, 56 B of it). 46.5, raised by measure.
    // 46.75 with what the instances do is told: conflicts, locks, the maintenance, the follow (46.750 KB measured,
    // 274 B of it). 46.75, raised by measure.
    // 46.8 with a named lock held is a span (syncom.lock), a span says its slot (46.757 KB measured, 7 B of it).
    // 46.8, raised by measure.
    // 46.85 with a bulk reads its rows' records in one read of the engine (tx[WARM], core.warm) (46.839 KB measured,
    // 84 B of it). 46.85, raised by measure.
    // 46.9 with /mql holds an update to the fields it touched ([VIEW], tx[CHANGED]) (46.883 KB measured, 45 B of
    // it). 46.9, raised by measure.
    // 47.25 with the instances of a database several write fenced by nothing from outside: the slots asked before a
    // drop's lock, a copy refused, an open's own mark taken off, an encrypted record refused and said with its sid,
    // a node's state told the slot's (code review №12, cluster 2) (47.223 KB measured, 348 B of it). 47.25, raised
    // by measure.
    // 47.3 with a catalog row counted once, nothing kept where nobody saves, the catalog saved as of the applied
    // position (code review №12, cluster 5) (47.265 KB measured, 23 B of it). 47.3, raised by measure.
    // 47.35 with an insert reads its record once, a full cache evicts by one walk, a key pair one listing, a write's
    // keys walked once (code review №12, cluster 5) (47.328 KB measured, 65 B of it). 47.35, raised by measure.
    // 47.5 with several writers under load: a hot record holds up nothing else, SQLite lets the timers run, two
    // builds share their rows (code review №12, cluster 11) (47.462 KB measured, 137 B of it). 47.5, raised by
    // measure.
    // 47.6 with a tombstone's scope kept on its entry and handed on with a snapshot (2026-12-27) (47.553 KB measured,
    // 262 B of it). 47.6, raised by measure.
    // 48.05 with a refused op undone (2026-12-27) (48.030 KB measured, 470 B of it). 48.05, raised by measure.
    // 48.45 with what a host refused, told on (2026-12-27) (48.407 KB measured, 386 B of it). 48.45, raised by measure.
    // 49.2 with a scope more fetched alone (2026-12-28) (49.152 KB measured, 37 B of it). 49.2, raised by measure.
    // 41.2 with one rule of a logger at every door that takes one (2026-12-29) (41.197 KB measured, 223 B of it). 41.2,
    // raised by measure.
    budget: 41.2,
  },
  // Local documents: a store over the `local` kv namespace, the plugin — measured with the kv namespace and the
  // contained event it shares with the core (collections plan, C4.1). 2.3 measured; 2.5.
  // 2.5 with the changes of a key one at a time (`set(key, fn)`), a contained observer and ALX_ERR_CORRUPT (review №6, E3b). 2.75,
  // raised by name.
  // 2.8 with a write after close() or a lost lease refused through the seam's guard (review №6, E6; 2026-11-02). 3,
  // raised by name.
  // 3.15 with the alexiskills 1.1 conventions (2026-11-25): argument-errors.js, the ALX_ERR_ codes, index reads in
  // place of array destructuring, the helpers the lint split out (3.120 KB measured). 3.15, raised by name.
  // 3.2 with the case-safe file names of the files engine and the files the log does not replay written whole (the
  // alexiskills review, E1; 2026-11-28) (3.169 KB measured). 3.2, raised by measure.
  // 3.25 with every record's storage-local `_id` (src/local-id.js, the engines' counters and rowid, the catalog's
  // eighth cell, the cursor's `_id`, `localIdRule`) and MongoDB's own `_id` (2026-12-18) (3.201 KB measured, 3 B of
  // it). 3.25, raised by measure.
  // 3.3 with the collection hook's symbol (src/symbols.js `COLLECTION_METHODS`) it bundles (2026-12-19) (3.273 KB
  // measured, 34 B of it). 3.3, raised by measure.
  // 3.35 with the catalog's rows ride with the records of several writers: staged rows, the shared open (3.304 KB
  // measured, 9 B of it). 3.35, raised by measure.
  // 3.4 with /mql holds an update to the fields it touched ([VIEW], tx[CHANGED]) (3.358 KB measured, 39 B of it).
  // 3.4, raised by measure.
  // 3.45 with an insertMany's unnamed documents minted ahead and read in one read, one bound and one list (code
  // review №12, cluster 4) (3.409 KB measured, 14 B of it). 3.45, raised by measure.
  // 3.55 with the names of locks and the slots grow without a cost that grows faster (code review №12, cluster 10)
  // (3.503 KB measured, 96 B of it). 3.55, raised by measure.
  // 3.6 with the engine contract, its wrappers and the port (code review №12, cluster 13) (3.589 KB measured, 45 B
  // of it). 3.6, raised by measure.
  { label: 'local — browser (@alexify/syncom/local)', entry: 'src/local/local.js', platform: 'browser', budget: 3.6 },
  // Named locks over the database's medium: Web Locks, the engine's own (MongoDB's mutex), or the `locks` kv
  // namespace held as the database's lock is — measured with the lock's lease it shares with the core (2026-12-18).
  // 6.453 measured; 6.5.
  // 6.55 with syncom's own locks named apart (`@slot.<name>`, `@maintenance`, refused by `db.locks`) and a conflict
  // logged at debug (2026-12-19) (6.512 KB measured, 17 B of it). 6.55, raised by measure.
  // 6.6 with a grant naming its holder (`holder`, what a slot's handle is opened with; review №11, L-1; 2026-12-20)
  // (6.559 KB measured, 48 B of it). 6.6, raised by measure.
  // 7 with one writer and several kept apart over one database (the `writers.json` mark, `peekLock`, `heldNames`, a
  // lock read and never taken; review №11, M-1; 2026-12-20) (7.000 KB measured, 452 B of it). 7, raised by measure.
  // 7.05 with what several writers are asked checked at the door (`lock: false`, `closeDuplicates`, a slot's option
  // with one writer, a key's `check: 'catalog'`), a wait for a slot cut by `lock.signal`, the lease's length a
  // timer's period (review №11, M-3, M-4, M-5, M-6, M-10; 2026-12-20) (7.007 KB measured, 7 B of it). 7.05, raised
  // by measure.
  // 7.35 with the lock's takeover under a claim on one incarnation, a store's failure no lost lease, listeners
  // contained (7.326 KB measured, 307 B of it). 7.35, raised by measure.
  // 7.4 with a fencing token is one up or the clock in ms, counted a tick past the lock's making (7.385 KB measured,
  // 49 B of it). 7.4, raised by measure.
  // 7.65 with a named lock leaves nothing behind: one async scope, the counts of a week swept (7.603 KB measured,
  // 223 B of it). 7.65, raised by measure.
  // 8.1 with a named lock's waiters stand in a line of tickets: first come first served among the instances (8.083
  // KB measured, 492 B of it). 8.1, raised by measure.
  // 8.2 with a wait that may last for good asks further and further apart; a slot's scan tries the free ones (8.162
  // KB measured, 85 B of it). 8.2, raised by measure.
  // 8.25 with a served engine's lease door; a shared channel's unsent call; shared.locks by the facade's lease
  // (8.236 KB measured, 76 B of it). 8.25, raised by measure.
  // 8.8 with what the instances do is told: conflicts, locks, the maintenance, the follow (8.776 KB measured, 553 B
  // of it). 8.8, raised by measure.
  // 8.85 with db.locks.query() says since and expiresAt, stats().locks counts (8.822 KB measured, 47 B of it). 8.85,
  // raised by measure.
  // 8.95 with a named lock held is a span (syncom.lock), a span says its slot (8.928 KB measured, 108 B of it).
  // 8.95, raised by measure.
  // 9 with /mql holds an update to the fields it touched ([VIEW], tx[CHANGED]) (8.978 KB measured, 33 B of it). 9,
  // raised by measure.
  // 9.05 with a pattern refused wherever it is, a cursor builder's spec held, nothing of a stored value a prototype,
  // a filter's levels and a path's segments counted (code review №12, cluster 4) (9.003 KB measured, 10 B of it).
  // 9.05, raised by measure.
  // 9.5 with a lease neither hangs nor lies: a hung beat late at its fence, renewals bounded, torn reads read twice,
  // deep claims taken (code review №12, cluster 8) (9.500 KB measured, 495 B of it). 9.5, raised by measure.
  // 9.6 with a slot's lease, the maintenance and the named locks say what happens to them (code review №12, cluster
  // 9) (9.571 KB measured, 77 B of it). 9.6, raised by measure.
  // 9.7 with who holds a lock, and what the instances count, said where it was dropped (code review №12, cluster 9)
  // (9.651 KB measured, 82 B of it). 9.7, raised by measure.
  // 9.8 with the names of locks and the slots grow without a cost that grows faster (code review №12, cluster 10)
  // (9.784 KB measured, 136 B of it). 9.8, raised by measure.
  // 9.85 with several writers under load: a hot record holds up nothing else, SQLite lets the timers run, two builds
  // share their rows (code review №12, cluster 11) (9.813 KB measured, 28 B of it). 9.85, raised by measure.
  // 10.05 with one rule in one place (code review №12, cluster 14) (10.021 KB measured, 175 B of it). 10.05, raised
  // by measure.
  // 10.1 with a Web Lock taken by another context told as lost (code review №12, cluster 15) (10.076 KB measured, 57
  // B of it). 10.1, raised by measure.
  { label: 'locks — browser (@alexify/syncom/locks)', entry: 'src/locks/locks.js', platform: 'browser', budget: 10.1 },
  // MongoDB's driver syntax over the collections: the filter, update and pipeline translated, the cursors, the
  // expressions — measured with the shapes, the order of values and the errors it shares with the core (2026-12-19).
  // 18.332 measured; 18.35.
  // 18.45 with its counts and ids those of the try that landed, a conflict having run a transaction again
  // (2026-12-19) (18.403 KB measured, 73 B of it). 18.45, raised by measure.
  // 19.1 with mql: one rule of a name from outside (names.js), own-key walks, the bounds of an array's backfill and
  // of a value's and an expression's depth (19.074 KB measured, 661 B of it). 19.1, raised by measure.
  // 21.7 with mql: one base module of the zone; $push, $min and $max over a path by the core's own functions (21.661
  // KB measured, 2649 B of it). 21.7, raised by measure.
  // 21.75 with mql: a large top-k gathered and sorted; a transaction reads a record's absence once; a static's
  // refusal names the plugin (21.719 KB measured, 59 B of it). 21.75, raised by measure.
  // 21.85 with _id is no field on any path: isField in the op model, every kind's key refused locally (21.809 KB
  // measured, 92 B of it). 21.85, raised by measure.
  // 22.15 with a bulk reads its rows' records in one read of the engine (tx[WARM], core.warm) (22.126 KB measured,
  // 325 B of it). 22.15, raised by measure.
  // 22.35 with /mql holds an update to the fields it touched ([VIEW], tx[CHANGED]) (22.315 KB measured, 194 B of
  // it). 22.35, raised by measure.
  // 23.3 with createDatabase({ mql }) narrows what a caller may hand the driver syntax (src/mql/settings.js) (23.252
  // KB measured, 959 B of it). 23.3, raised by measure.
  // 24.15 with what a pipeline makes is bounded: the letters of a value, the stages, the rows handed out, one budget
  // of nulls an update, a heap for a sort before a limit (code review №12, cluster 4) (24.147 KB measured, 917 B of
  // it). 24.15, raised by measure.
  // 24.5 with a pattern refused wherever it is, a cursor builder's spec held, nothing of a stored value a prototype,
  // a filter's levels and a path's segments counted (code review №12, cluster 4) (24.453 KB measured, 313 B of it).
  // 24.5, raised by measure.
  // 24.55 with one rule in one place (code review №12, cluster 14) (24.536 KB measured, 48 B of it). 24.55, raised
  // by measure.
  { label: 'mql — browser (@alexify/syncom/mql)', entry: 'src/mql/mql.js', platform: 'browser', budget: 24.55 },
  // Persistent app state by name and path, over a record or a local document — measured with the paths and the
  // shapes it shares with the core (collections plan, C4.2). 2.9 measured; 3.
  // 3.1 (over by bytes) with isQuotaError's walk of the cause in errors.js, which it bundles (review №7, E7.3; 2026-11-07).
  // 3.25, raised by name.
  // 3.3 with the first write of a path made by a set through the transaction's `[CREATE]` (symbols.js, which it now
  // bundles) and delete() written as the record emptied (fix/core-docs-bugs; 2026-11-15). 3.4, raised by name.
  { label: 'state — browser (@alexify/syncom/state)', entry: 'src/state/state.js', platform: 'browser', budget: 3.4 },
  // Dumps: export/import over snapshot pages, a move between engines — measured with the engines' copy it ships
  // (collections plan, C4.3).
  // 6.5 measured; 7.
  // 7.0 (over by bytes) with the copy's mark and the moved source's fence in engines/copy.js, which it bundles (review №7,
  // E7.4; 2026-11-07). 7.25, raised by name.
  // 7.4 with the alexiskills 1.1 conventions (2026-11-25): argument-errors.js, the ALX_ERR_ codes, index reads in
  // place of array destructuring, the helpers the lint split out (7.371 KB measured). 7.4, raised by name.
  // 7.45 with the case-safe file names of the files engine and the files the log does not replay written whole (the
  // alexiskills review, E1; 2026-11-28) (7.409 KB measured). 7.45, raised by measure.
  // 7.7 with the directory lock exclusive or refused: the takeover guard, the Web Locks timeout, the random owner id
  // (the alexiskills review, E2; 2026-11-28) (7.656 KB measured). 7.7, raised by measure.
  // 7.8 with a close that lets go of everything: every step on its own, the hosted feeds ended at the close, a second
  // close the first (the alexiskills review, E6; 2026-11-28) (7.756 KB measured). 7.8, raised by measure.
  // 7.95 with the async contracts: a lock wait's signal, the delays capped at 2^31 − 1, signing in chunks, the backoffs
  // jittered, the engines' errors coded (the alexiskills review, E9; 2026-11-28) (7.921 KB measured). 7.95, raised by
  // measure.
  // 8 with the modules in order: the functions above the classes, the exports in the order of the file (the alexiskills
  // review, E12; 2026-11-28) (7.952 KB measured). 8, raised by measure.
  // 8.15 with a copy that pipes a blob's read into a session of the target, counted — held whole by neither engine where
  // both stream (engines/copy.js `copyBlob`; 2026-12-12) (8.117 KB measured, 170 B of it). 8.15, raised by
  // measure.
  // 9.15 with every blob hashed as it is copied: the hasher rides along with `migrateStorage`'s copy (2026-12-12)
  // (9.143 KB measured, 1 050 B of it). 9.15, raised by measure.
  // 9.2 with a blob's reading let go of where the copy's target opens no session for it (engines/copy.js; code
  // review №8, R-1; 2026-12-13) (9.184 KB measured, 42 B of it). 9.2, raised by measure.
  // 9.3 with the browser hasher's pause by `scheduler.yield()` or a message, never a timer a browser clamps (code
  // review №8, P-5; 2026-12-13) (9.250 KB measured, 62 B of it). 9.3, raised by measure.
  // 10.25 with an insert that writes what a record reads as, the rule of the versions (`checkSchema`) and an attachment
  // laid as a field of its own (blobs/register.js and door.js, which it bundles; 2026-12-15) (10.208 KB measured, 981 B
  // of it). 10.25, raised by measure.
  // 11.1 with the attachments' bytes: `exportBlobs`, `importJSON({ blobs })` in either shape and the merge move bringing them
  // (2026-12-15) (11.066 KB measured, 879 B of it; the bytes' own code stays the plugin's, reached by its seam). 11.1,
  // raised by measure.
  // 11.2 with the order of an import a module a branch shares (blobs/carry.js), each blob held at its source too while a
  // move reads it (2026-12-15) (11.151 KB measured, 133 B of it). 11.2, raised by measure.
  // 11.85 with the attachments' bytes brought four at once, with a signal, progress, a span and a count
  // (blobs/carry.js) (2026-12-15) (11.828 KB measured, 655 B of it). 11.85, raised by measure.
  // 12.95 with the lock key a lease that frees itself and fences its holder (src/lock.js `KvLease`, src/readonly.js
  // `leasedDb`, src/runtime.js) (2026-12-18) (12.911 KB measured, 1109 B of it). 12.95, raised by measure.
  // 13.05 with every record's storage-local `_id` (src/local-id.js, the engines' counters and rowid, the catalog's
  // eighth cell, the cursor's `_id`, `localIdRule`) and MongoDB's own `_id` (2026-12-18) (13.020 KB measured, 105 B of
  // it). 13.05, raised by measure.
  // 13.35 with named locks (src/named-lock.js and the keyed lease of src/lock.js, the `locks` namespace let through the
  // gated views, an engine's `mutex` carried and waited for across a port; 2026-12-19) (13.312 KB measured, 300 B of
  // it). 13.35, raised by measure.
  // 13.4 with the unique keys' reservations in the storage (`unique: 'storage'`, a key's `check`: the landing's write
  // set, the engines' `uniques` stores, the backfill; 2026-12-19) (13.356 KB measured, 45 B of it). 13.4, raised by
  // measure.
  // 13.45 with several writers (`writers: 'many'`: src/slot.js and the named lock it holds a slot by, a write landed
  // with its log group, the tries again from prepare, the rev carried; 2026-12-19) (13.402 KB measured, 47 B of it).
  // 13.45, raised by measure.
  // 13.6 with one writer and several kept apart over one database (the `writers.json` mark, `peekLock`, `heldNames`,
  // a lock read and never taken; review №11, M-1; 2026-12-20) (13.574 KB measured, 139 B of it). 13.6, raised by
  // measure.
  // 13.65 with the catalog's rows ride with the records of several writers: staged rows, the shared open (13.602 KB
  // measured, 8 B of it). 13.65, raised by measure.
  // 13.9 with the lock's takeover under a claim on one incarnation, a store's failure no lost lease, listeners
  // contained (13.868 KB measured, 273 B of it). 13.9, raised by measure.
  // 14.35 with a named lock's waiters stand in a line of tickets: first come first served among the instances
  // (14.332 KB measured, 450 B of it). 14.35, raised by measure.
  // 14.5 with what the instances do is told: conflicts, locks, the maintenance, the follow (14.468 KB measured, 123
  // B of it). 14.5, raised by measure.
  // 14.55 with the mark of a key pair being made (src/crypto/keys.js): a pair cut short between its halves is made
  // again (14.511 KB measured, 44 B of it). 14.55, raised by measure.
  // 14.6 with /mql holds an update to the fields it touched ([VIEW], tx[CHANGED]) (14.562 KB measured, 35 B of it).
  // 14.6, raised by measure.
  // 14.9 with the instances of a database several write fenced by nothing from outside: the slots asked before a
  // drop's lock, a copy refused, an open's own mark taken off, an encrypted record refused and said with its sid, a
  // node's state told the slot's (code review №12, cluster 2) (14.895 KB measured, 341 B of it). 14.9, raised by
  // measure.
  // 14.95 with an open and a close in their order, their observers contained: a logger contained, a sweep listed as
  // it goes and stopped before the lock goes, a key of a temporary file refused, a stale mark of a key pair taken
  // away, an open on its way waited for, a pipeline stopped with its database, a slow close step said (code review
  // №12, cluster 3) (14.918 KB measured, 24 B of it). 14.95, raised by measure.
  // 15 with an insert reads its record once, a full cache evicts by one walk, a key pair one listing, a write's keys
  // walked once (code review №12, cluster 5) (14.995 KB measured, 58 B of it). 15, raised by measure.
  // 15.5 with a lease neither hangs nor lies: a hung beat late at its fence, renewals bounded, torn reads read
  // twice, deep claims taken (code review №12, cluster 8) (15.474 KB measured, 490 B of it). 15.5, raised by
  // measure.
  // 15.6 with the names of locks and the slots grow without a cost that grows faster (code review №12, cluster 10)
  // (15.574 KB measured, 92 B of it). 15.6, raised by measure.
  // 15.65 with the engine contract, its wrappers and the port (code review №12, cluster 13) (15.628 KB measured, 31
  // B of it). 15.65, raised by measure.
  // 15.9 with one rule in one place (code review №12, cluster 14) (15.853 KB measured, 230 B of it). 15.9, raised by
  // measure.
  // 15.95 with what is taken back staying taken (2026-12-27) (15.903 KB measured, 9 B of it). 15.95, raised by
  // measure.
  // 16.15 with one rule of a logger at every door that takes one (2026-12-29) (16.139 KB measured, 261 B of it). 16.15,
  // raised by measure.
  // 16.55 with what a dump says of itself (2026-12-29) (16.502 KB measured, 372 B of it). 16.55, raised by measure.
  // 16.75 with whole-database operations that say what they did (2026-12-29) (16.730 KB measured, 234 B of it). 16.75,
  // raised by measure.
  // 17.05 with a copy that knows what its source's log lost (2026-12-29) (17.022 KB measured, 299 B of it). 17.05,
  // raised by measure.
  { label: 'dump — browser (@alexify/syncom/dump)', entry: 'src/dump/dump.js', platform: 'browser', budget: 17.05 },
  // Connectors: a collection kept in step with a backend through pull/push handlers, the checkpoint in the `connector`
  // kv namespace (sync-parity plan, S2). The plan said 5; measured alone it brings shape.js (the id check, the canonical
  // JSON it compares a document by) and the emitter — 7.0; 7.5, raised by name.
  // 7.5 with every pulled document judged by name (another collection's, a sealed one, no JSON, the engine's refusal)
  // and the rest of the page landing; the model of review №7 E4 — the backend's state assumed and compared on pull,
  // the digests kept with the checkpoint, the probe, the frontier, one pull queue with END and the safety pull, the
  // database's close cancelling — measured 9.2 (2026-11-07). 9.5, raised by name (the plan's 9, or 9.5 if over).
  // 9.53 with modifier.pull before the JSON check on a pull and a conflict alike (`#shaped`, `textOf`) and same.js's
  // canonical reading toJSON() (fix/docs-found-bugs, 2026-11-15). 9.65, raised by name.
  // 9.93 with a refused state never learned — nobody wins: `#unlanded` kept with the checkpoint, an edit of such a
  // record pending though nothing else remembers it (`#quiet`), reSync()'s probe of them (`#reask`), a refused
  // resolution parked (fix/docs-found-bugs, 2026-11-15). 10.1, raised by name.
  // 10.2 (10 444 bytes, at the line) with the parked rows kept with the checkpoint — `parked: { id: reason }`, restored
  // still parked, the `parked` list, a parked row an edit waiting to go when its document is pulled, a reSync() retry
  // that forgets nothing (feature/leftovers, 2026-11-16). 10.2, raised by name.
  // 10.43 with what a handler that looks back read again (`reread`) passed over where its state is known or it is
  // refused as it was told — `#reread`, `#told` (feature/leftovers, 2026-11-16). 10.5, raised by name.
  // 10.58 with a page read and judged in one turn and a stream page's overtaken documents left for a pull —
  // `#pullPage`, `#judge`, `#touch` (feature/leftovers, 2026-11-16). 10.6, raised by name.
  // 10.8 with the alexiskills 1.1 conventions (2026-11-25): argument-errors.js, the ALX_ERR_ codes, index reads in
  // place of array destructuring, the helpers the lint split out (10.774 KB measured). 10.8, raised by name.
  // 10.85 with the error classes of alexiskills 1.2 (2026-11-27): the code and the fields in the options,
  // `(message, { code, ...fields })`, at every construction (10.804 KB measured). 10.85, raised by name.
  {
    label: 'connector — browser (@alexify/syncom/connector)',
    entry: 'src/connector/connector.js',
    platform: 'browser',
    // 10.9 with the connectors' fixes: a record's data never over the MongoDB adapter's fields, a conflict whose record
    // cannot be read parked, CouchDB's long poll backed off and ended at a final status (the alexiskills review, E4;
    // 2026-11-28) (10.862 KB measured). 10.9, raised by measure.
    // 11.1 with events that never end the process: the presence and undo events contained, syncom's own listeners left
    // by a bare off(), the Emitter's ArgumentErrors (the alexiskills review, E5; 2026-11-28) (11.069 KB measured).
    // 11.1, raised by measure.
    // 11.15 with the async contracts: a lock wait's signal, the delays capped at 2^31 − 1, signing in chunks, the
    // backoffs jittered, the engines' errors coded (the alexiskills review, E9; 2026-11-28) (11.125 KB measured).
    // 11.15, raised by measure.
    // 11.2 with the upload queue a kv key an entry with no bound, in a namespace of its own (`uploads` in
    // KV_NAMESPACES — 7 B in every bundle that carries engine.js), a follower hub's `lost` (code review №8, SC-2,
    // SC-3; 2026-12-13) (11.156 KB measured, 7 B of it). 11.2, raised by measure.
    // 11.25 with every record's storage-local `_id` (src/local-id.js, the engines' counters and rowid, the catalog's
    // eighth cell, the cursor's `_id`, `localIdRule`) and MongoDB's own `_id` (2026-12-18) (11.202 KB measured, 3 B of
    // it). 11.25, raised by measure.
    // 11.35 with several writers hosting over the shared log and their maintenance on one instance (src/maintenance.js,
    // `db.maintenance` as a sweep's and a pipeline's leader; 2026-12-19) (11.336 KB measured, 88 B of it). 11.35,
    // raised by measure.
    // 11.4 with the collection hook's symbol (src/symbols.js `COLLECTION_METHODS`) it bundles (2026-12-19) (11.365 KB
    // measured, 30 B of it). 11.4, raised by measure.
    // 11.45 with a bulk reads its rows' records in one read of the engine (tx[WARM], core.warm) (11.407 KB measured,
    // 14 B of it). 11.45, raised by measure.
    // 11.6 with close() awaits the blocks' closers ahead of the engine; a connector's lastPull/lastPush (11.576 KB
    // measured, 139 B of it). 11.6, raised by measure.
    // 11.65 with an open and a close in their order, their observers contained: a logger contained, a sweep listed
    // as it goes and stopped before the lock goes, a key of a temporary file refused, a stale mark of a key pair
    // taken away, an open on its way waited for, a pipeline stopped with its database, a slow close step said (code
    // review №12, cluster 3) (11.606 KB measured, 31 B of it). 11.65, raised by measure.
    // 11.75 with the names of locks and the slots grow without a cost that grows faster (code review №12, cluster
    // 10) (11.714 KB measured, 89 B of it). 11.75, raised by measure.
    // 11.8 with the engine contract, its wrappers and the port (code review №12, cluster 13) (11.785 KB measured, 49
    // B of it). 11.8, raised by measure.
    // 11.95 with one rule in one place (code review №12, cluster 14) (11.912 KB measured, 130 B of it). 11.95,
    // raised by measure.
    budget: 11.95,
  },
  // The connector's adapters, each over an injected client or fetch — the plan said 2 KB each (sync-parity plan, S2).
  { label: 'connector/couchdb — browser', entry: 'src/connector/couchdb.js', platform: 'browser', budget: 2 },
  { label: 'connector/graphql — browser', entry: 'src/connector/graphql.js', platform: 'browser', budget: 2 },
  { label: 'connector/mongodb — browser', entry: 'src/connector/mongodb.js', platform: 'browser', budget: 2 },
  { label: 'connector/supabase — browser', entry: 'src/connector/supabase.js', platform: 'browser', budget: 2 },
  // Firestore with lookback.js (the pull that starts before its checkpoint, shared by the four adapters whose cursor
  // is a timestamp): 2.05 measured (feature/leftovers, 2026-11-16). 2.1, raised by name; supabase 1.8, mongodb 1.5
  // and appwrite 1.85 with it, within theirs.
  // 2.25 with the alexiskills 1.1 conventions (2026-11-25): argument-errors.js, the ALX_ERR_ codes, index reads in
  // place of array destructuring, the helpers the lint split out (2.200 KB measured). 2.25, raised by name.
  { label: 'connector/firestore — browser', entry: 'src/connector/firestore.js', platform: 'browser', budget: 2.25 },
  // 2.05 with the alexiskills 1.1 conventions (2026-11-25): argument-errors.js, the ALX_ERR_ codes, index reads in
  // place of array destructuring, the helpers the lint split out (2.021 KB measured). 2.05, raised by name.
  { label: 'connector/appwrite — browser', entry: 'src/connector/appwrite.js', platform: 'browser', budget: 2.05 },
  // Google Drive speaks four routes (the search by name, the v2 metadata for the ETag, the create, the media upload)
  // where OneDrive speaks two: 2.1 KB measured, raised to 2.5 (sync-parity plan, S2c).
  // 2.65 with the alexiskills 1.1 conventions (2026-11-25): argument-errors.js, the ALX_ERR_ codes, index reads in
  // place of array destructuring, the helpers the lint split out (2.607 KB measured). 2.65, raised by name.
  // 2.7 with the connectors' fixes: a record's data never over the MongoDB adapter's fields, a conflict whose record
  // cannot be read parked, CouchDB's long poll backed off and ended at a final status (the alexiskills review, E4;
  // 2026-11-28) (2.689 KB measured). 2.7, raised by measure.
  // 2.75 with a pattern refused wherever it is, a cursor builder's spec held, nothing of a stored value a prototype,
  // a filter's levels and a path's segments counted (code review №12, cluster 4) (2.701 KB measured, 8 B of it).
  // 2.75, raised by measure.
  { label: 'connector/gdrive — browser', entry: 'src/connector/gdrive.js', platform: 'browser', budget: 2.75 },
  // OneDrive's first upload asks Graph to fail where the file is there (conflictBehavior=fail), and a 409 is tried
  // like a 412: 2.0 measured, at the line (review №7, E5.3; 2026-11-07). 2.25, raised by name.
  // 2.3 with the connectors' fixes: a record's data never over the MongoDB adapter's fields, a conflict whose record
  // cannot be read parked, CouchDB's long poll backed off and ended at a final status (the alexiskills review, E4;
  // 2026-11-28) (2.271 KB measured). 2.3, raised by measure.
  { label: 'connector/onedrive — browser', entry: 'src/connector/onedrive.js', platform: 'browser', budget: 2.3 },
  // Attachments: the plugin over the engine's blobs store — the plan said 2.5 KB; the browser digest half brings its
  // JavaScript SHA-256 along (hashText), 4.1 measured (sync-parity plan, S4). 4.5, raised by name.
  // 4.5 (at the limit) with the register validated, the bytes checked against it, sweep() and prepare() (review №7,
  // E7.1–E7.6; 2026-11-07). 5, raised by name.
  // 5.6 with stats(), every blob counted with its bytes and the sweep as a span — the writer contract (telemetry/writer.js)
  // bundled for `traced` (review №7, E9; 2026-11-07). 5.75, raised by name.
  // 5.8 (over by bytes) with symbols.js's `CREATE`, which it bundles (fix/core-docs-bugs; 2026-11-15). 5.9, raised by
  // name.
  // 5.95 with the error classes of alexiskills 1.2 (2026-11-27): the code and the fields in the options,
  // `(message, { code, ...fields })`, at every construction (5.903 KB measured). 5.95, raised by name.
  // 5.973 (5.920 before) with a sweep that keeps the blob of a put landing while it runs: the store listed first,
  // the marks of a running sweep a put adds to, a removal in flight a put waits for (2026-12-12; 82 B as first
  // written, 54 B once the puts marked the sweep themselves). 6, raised by measure.
  // 9.041 (5.973 before) with attachments as streams: a put of bytes that come in pieces and `stream()` bring the
  // one checked writer of a stream (blobs/pipe.js, 0.35 KB), the stream view of a keyspace (blobs/stream.js and
  // bounds.js, 1.2 KB), the SHA-256 of bytes in pieces (crypto/hasher.browser.js, 0.95 KB — Web Crypto hashes whole
  // bytes alone) and the pieces' own side (./streams.js: counted, compressed, inflated, sliced; 0.6 KB after the
  // whole compress and inflate went through it), a put refused before its bytes for a record that is not there
  // (2026-12-12; 9.087 as first written). 9.05, raised by measure.
  {
    label: 'attachments — browser (@alexify/syncom/attachments)',
    entry: 'src/attachments/attachments.js',
    platform: 'browser',
    // 9.55 with `url()`: a link signed by this node's store or asked of a host, and what its response may say
    // (blobs/response.js) (2026-12-12) (9.510 KB measured, 478 B of it). 9.55, raised by measure.
    // 10.1 with public attachments: `access` on the register, `publish`/`unpublish`, the copy laid at a put and at a
    // `url()`, the sweep of the copies nothing publishes (2026-12-12) (10.054 KB measured, 557 B of it). 10.1,
    // raised by measure.
    // 10.35 with one door for every write session (blobs/bounds.js `sessionDoor`): the digest a session was opened
    // for a promise, a commit that fails aborting its session, the chunked session asking whether a head came to name
    // its parts (code review №8, M-5 / M-1 / R-10; 2026-12-13) keep() answers for what is no stream; (10.313 KB
    // measured, 247 B of it). 10.35, raised by measure.
    // 10.65 with what is public as one rule of the node, asked by the plugin and by a sync host alike
    // (src/blobs/public.js; `attachments({ isPublic })`, a rule of the call, the plugin's seam for a host, a follower
    // tab's refusal; code review №8, S-2; 2026-12-13) (10.604 KB measured, 298 B of it). 10.65, raised by measure.
    // 10.95 with what a published copy says decided at the door and its variant in the copy's name, a register one
    // check for the plugin and a host's door (`publicationDoor`, response.js `variantOf`, register.js; code review
    // №8, S-4; 2026-12-13) (10.938 KB measured, 343 B of it). 10.95, raised by measure.
    // 11.05 with the one check of a link's seconds (`isSeconds` of response.js), a week this node's bound only where
    // it signs (code review №8, M-9; 2026-12-13) (11.006 KB measured, 69 B of it). 11.05, raised by measure.
    // 11.15 with a sweep that hears every op landing while it runs and a host that holds the digest it answers for
    // (`#heard`, `#hold`, host.js `held`; code review №8, R-3; 2026-12-13) (11.133 KB measured, 130 B of it). 11.15,
    // raised by measure.
    // 11.5 with a signal raced with every chunk asked for — in the stream that counts a put and in `keep` — and a
    // reader's stream cancellable while it waits (code review №8, R-7; 2026-12-13) (11.482 KB measured, 358 B of it).
    // 11.5, raised by measure.
    // 11.55 with a sealed blob's key bound to its length, its read in two asks (one in the last segment) over a
    // reading held open, failures that say why, and `gone` shared by every keyspace in blobs/bounds.js (code review
    // №8, S-6, M-4, P-3; 2026-12-13) (11.502 KB measured, 58 B of it). 11.55, raised by measure.
    // 11.6 with a peer passed by a fetch said in the log with its outcome, the fetch's error counting who failed, and
    // the plugin's error keeping what the fetch said (code review №8, O-2; 2026-12-13) (11.594 KB measured, 94 B of
    // it). 11.6, raised by measure.
    // 11.7 with a sweep that says what it took — a line a blob removed, `attachments.sweep.failed` where it falls
    // halfway — and `sessions` in its result (code review №8, O-6; 2026-12-13) (11.676 KB measured, 84 B of it).
    // 11.7, raised by measure.
    // 11.8 with a put's `onProgress` contained (`#progressOf`) and a put that did not land counted as aborted or
    // failed (code review №8, O-10; 2026-12-13) (11.793 KB measured, 120 B of it). 11.8, raised by measure.
    // 11.95 with `removeMany` in the keyspace contract — behind the door, through the sealed keyspace, DeleteObjects
    // in the S3 store — and a sweep that removes a batch at a time, copies first (code review №8, SC-6; 2026-12-13)
    // (11.902 KB measured, 112 B of it). 11.95, raised by measure.
    // 12 with `registersOf` and the name's rule shared with the dumps (blobs/register.js; 2026-12-15) (11.965 KB measured,
    // 60 B of it). 12, raised by measure.
    // 12.1 with a blob read and taken by digest for a dump (the seam's `read` and `take`; 2026-12-15) (12.093 KB measured,
    // 131 B of it). 12.1, raised by measure.
    // 12.15 with a sweep that marks what is held for a newer schema version (2026-12-15) (12.117 KB measured, 25 B of
    // it). 12.15, raised by measure.
    // 12.2 with the collection hook's symbol (src/symbols.js `COLLECTION_METHODS`) it bundles (2026-12-19) (12.170 KB
    // measured, 24 B of it). 12.2, raised by measure.
    // 12.25 with what the instances do is told: conflicts, locks, the maintenance, the follow (12.224 KB measured,
    // 39 B of it). 12.25, raised by measure.
    // 12.3 with /mql holds an update to the fields it touched ([VIEW], tx[CHANGED]) (12.276 KB measured, 31 B of
    // it). 12.3, raised by measure.
    // 12.35 with an insertMany's unnamed documents minted ahead and read in one read, one bound and one list (code
    // review №12, cluster 4) (12.301 KB measured, 16 B of it). 12.35, raised by measure.
    // 12.45 with a host that cannot tell which record names a blob, and a sweep without its tags (2026-12-29) (12.431
    // KB measured, 124 B of it). 12.45, raised by measure.
    budget: 12.45,
  },
  // Several instances over one database: the election, the facade over a leader or a follower, the forwarded writes
  // and the recorded transaction — the plan said 6 KB (sync-parity plan, S3).
  // 6.2 with the re-armable election (onLead/yield/request), a promotion that yields and asks again (ALX_ERR_PROMOTE_FAILED),
  // an honest START and close, one dial shared by the writes waiting on it (review №7, E6.1; 2026-11-07). 6.5, raised by name.
  // 6.6 with the forwarded call's id and `retry`, the leader's answers kept per follower and ALX_ERR_CALL_UNKNOWN (review №7,
  // E6.2; 2026-11-07). 7, raised by name.
  // 8.0 with the follower's surface — a collection's writers, the attachments and the local documents forwarded
  // (SharedCollection, SharedAttachments, SharedLocal; the collection/local/fetchBlob procedures; review №7, E6.3;
  // 2026-11-07). 8.5, raised by name.
  // 8.8 with the alexiskills 1.1 conventions (2026-11-25): argument-errors.js, the ALX_ERR_ codes, index reads in
  // place of array destructuring, the helpers the lint split out (8.760 KB measured). 8.8, raised by name.
  // 8.85 with the error classes of alexiskills 1.2 (2026-11-27): the code and the fields in the options,
  // `(message, { code, ...fields })`, at every construction (8.804 KB measured). 8.85, raised by name.
  {
    label: 'shared — browser (@alexify/syncom/shared)',
    entry: 'src/shared/shared.js',
    platform: 'browser',
    // 9 with events that never end the process: the presence and undo events contained, syncom's own listeners left by
    // a bare off(), the Emitter's ArgumentErrors (the alexiskills review, E5; 2026-11-28) (8.989 KB measured). 9,
    // raised by measure.
    // 9.1 with a close that lets go of everything: every step on its own, the hosted feeds ended at the close, a second
    // close the first (the alexiskills review, E6; 2026-11-28) (9.058 KB measured). 9.1, raised by measure.
    // 9.15 with the ids drawn from crypto.getRandomValues, anonymize's salted SHA-256, a remote port's errors heard
    // (the alexiskills review, E7–E8; 2026-11-28) (9.136 KB measured). 9.15, raised by measure.
    // 9.25 with the async contracts: a lock wait's signal, the delays capped at 2^31 − 1, signing in chunks, the
    // backoffs jittered, the engines' errors coded (the alexiskills review, E9; 2026-11-28) (9.201 KB measured). 9.25,
    // raised by measure.
    // 9.3 with `blobUrl`: a follower's `attachments.url()` got by its leader (2026-12-12) (9.284 KB measured,
    // 45 B of it). 9.3, raised by measure.
    // 9.35 with `publish`/`unpublish` beside it: one `attachment` procedure for the three (2026-12-12) (9.343 KB
    // measured, 60 B of it). 9.35, raised by measure.
    // 9.45 with what is public as one rule of the node, asked by the plugin and by a sync host alike
    // (src/blobs/public.js; `attachments({ isPublic })`, a rule of the call, the plugin's seam for a host, a follower
    // tab's refusal; code review №8, S-2; 2026-12-13) (9.429 KB measured, 88 B of it). 9.45, raised by measure.
    // 9.5 with the promise of a follower's raw blobs handle kept, so puts that come together share one (`#openRaw`;
    // code review №8, R-12; 2026-12-13) (9.483 KB measured, 56 B of it). 9.5, raised by measure.
    // 9.55 with a database's name (src/options.js `name`, src/database.js `#loadName`, src/logger.js `withFields`, the
    // telemetry's `syncom.db`) and the writers of a process held by medium and path (src/registry.js,
    // `closeDuplicates`) (2026-12-18) (9.514 KB measured, 32 B of it). 9.55, raised by measure.
    // 9.8 with `shared.locks`: the named locks over a handle of the engine of their own, through a promotion
    // (2026-12-19) (9.761 KB measured, 245 B of it). 9.8, raised by measure.
    // 10.05 with a plugin's collection methods on a SharedCollection: a reader over the current instance, a writer
    // forwarded with its RegExps portable (2026-12-19) (10.008 KB measured, 253 B of it). 10.05, raised by measure.
    // 10.15 with `branch()` and `openShared()` refused under several writers (ALX_ERR_MANY_WRITERS; review №11, G-6;
    // 2026-12-20) (10.105 KB measured, 100 B of it). 10.15, raised by measure.
    // 10.25 with the engine contract, its wrappers and the port (code review №12, cluster 13) (10.237 KB measured,
    // 95 B of it). 10.25, raised by measure.
    // 10.45 with one rule in one place (code review №12, cluster 14) (10.432 KB measured, 199 B of it). 10.45,
    // raised by measure.
    // 10.55 with failures nobody heard said (2026-12-29) (10.516 KB measured, 86 B of it). 10.55, raised by measure.
    budget: 10.55,
  },
  // What a test stands on: the in-process link, the mesh and the memory engine it re-exports (3.6 KB of the row) —
  // the plan said 3 KB for the link and the mesh alone; 6.5 measured (sync-parity plan, S6). 7, set by name.
  // 7.003 with `drop` taking the link down with the page lost (docs found-bugs, infra; 2026-11-15). 7.1, raised by name.
  // 7.5 with the link a binary transport under `streams` (wrpc's streams in process: pipe) and `maxMessage`
  // (2026-11-15). 7.6, raised by name.
  // 7.62 with the streams wrpc 2.1's: the writable's writeAll, a reader's terminate that stops its writer
  // (2026-11-16). 7.7, raised by name.
  // 7.85 with the alexiskills 1.1 conventions (2026-11-25): argument-errors.js, the ALX_ERR_ codes, index reads in
  // place of array destructuring, the helpers the lint split out (7.792 KB measured). 7.85, raised by name.
  // 8.05 with events that never end the process: the presence and undo events contained, syncom's own listeners left by
  // a bare off(), the Emitter's ArgumentErrors (the alexiskills review, E5; 2026-11-28) (8.003 KB measured). 8.05,
  // raised by measure.
  // 9.6 with the memory engine's blobs as heads and parts (src/blobs/chunked.js; 2026-12-12) (9.573 KB measured,
  // 1 578 B of it). 9.6, raised by measure.
  // 9.95 with the link's streams failing as wrpc 3.1's do: the size announced held, a sender's terminate and a
  // socket gone told to the reader, `failStream` (2026-12-12) (9.907 KB measured, 342 B of it). 9.95, raised by
  // measure.
  // 10.15 with one door for every write session (blobs/bounds.js `sessionDoor`): the digest a session was opened for
  // a promise, a commit that fails aborting its session, the chunked session asking whether a head came to name its
  // parts (code review №8, M-5 / M-1 / R-10; 2026-12-13) (10.106 KB measured, 203 B of it). 10.15, raised by measure.
  // 10.25 with a session's buffer as long as the blob was said to be, a one-part put with no head asked first, a
  // host's `has` at the probe alone for a small upload (code review №8, P-7, P-8, P-9; 2026-12-13) (10.208 KB
  // measured, 94 B of it). 10.25, raised by measure.
  // 10.3 with a database's name (src/options.js `name`, src/database.js `#loadName`, src/logger.js `withFields`, the
  // telemetry's `syncom.db`) and the writers of a process held by medium and path (src/registry.js, `closeDuplicates`)
  // (2026-12-18) (10.294 KB measured, 72 B of it). 10.3, raised by measure.
  // 10.5 with every record's storage-local `_id` (src/local-id.js, the engines' counters and rowid, the catalog's
  // eighth cell, the cursor's `_id`, `localIdRule`) and MongoDB's own `_id` (2026-12-18) (10.474 KB measured, 182 B of
  // it). 10.5, raised by measure.
  // 10.55 with named locks (src/named-lock.js and the keyed lease of src/lock.js, the `locks` namespace let through the
  // gated views, an engine's `mutex` carried and waited for across a port; 2026-12-19) (10.524 KB measured, 52 B of
  // it). 10.55, raised by measure.
  // 10.9 with the unique keys' reservations in the storage (`unique: 'storage'`, a key's `check`: the landing's write
  // set, the engines' `uniques` stores, the backfill; 2026-12-19) (10.896 KB measured, 380 B of it). 10.9, raised by
  // measure.
  // 11 with several writers (`writers: 'many'`: src/slot.js and the named lock it holds a slot by, a write landed with
  // its log group, the tries again from prepare, the rev carried; 2026-12-19) (10.951 KB measured, 57 B of it). 11,
  // raised by measure.
  // 11.05 with the engines count their reservations (uniques.count), stats().uniques (11.003 KB measured, 18 B of
  // it). 11.05, raised by measure.
  // 11.1 with a pattern refused wherever it is, a cursor builder's spec held, nothing of a stored value a prototype,
  // a filter's levels and a path's segments counted (code review №12, cluster 4) (11.054 KB measured, 11 B of it).
  // 11.1, raised by measure.
  // 11.2 with the names of locks and the slots grow without a cost that grows faster (code review №12, cluster 10)
  // (11.181 KB measured, 130 B of it). 11.2, raised by measure.
  // 11.25 with several writers under load: a hot record holds up nothing else, SQLite lets the timers run, two
  // builds share their rows (code review №12, cluster 11) (11.213 KB measured, 32 B of it). 11.25, raised by
  // measure.
  // 11.4 with the engine contract, its wrappers and the port (code review №12, cluster 13) (11.354 KB measured, 145
  // B of it). 11.4, raised by measure.
  // 11.55 with a refusal's check in the details wrpc carries (2026-12-27) (11.512 KB measured, 161 B of it). 11.55,
  // raised by measure.
  // 11.95 with a peer's rooms and its hello ended with its scope and its identity (2026-12-27) (11.901 KB measured, 399
  // B of it). 11.95, raised by measure.
  { label: 'testing — browser', entry: 'src/testing/testing.js', platform: 'browser', budget: 11.95 },
  // Agent tools: the definitions per collection and the argument check — the plan said 2 KB (sync-parity plan, S6).
  // 2.7 with `$regex` refused at the door, the `tools` allowlist, `annotations` on every tool and `changes` paged by
  // `limit` through `log.read` (review №7, E5.4; 2026-11-07). 2.75, raised by name — the plan's cap.
  // 2.8 with every call counted through the seam's writer (review №7, E9.2; 2026-11-07). 3, raised by name.
  // 3.05 with the alexiskills 1.1 conventions (2026-11-25): argument-errors.js, the ALX_ERR_ codes, index reads in
  // place of array destructuring, the helpers the lint split out (3.010 KB measured). 3.05, raised by name.
  // 3.1 with events that never end the process: the presence and undo events contained, syncom's own listeners left by
  // a bare off(), the Emitter's ArgumentErrors (the alexiskills review, E5; 2026-11-28) (3.079 KB measured). 3.1,
  // raised by measure.
  // 3.15 with the collection hook's symbol (src/symbols.js `COLLECTION_METHODS`) it bundles (2026-12-19) (3.113 KB
  // measured, 32 B of it). 3.15, raised by measure.
  // 3.2 with /mql holds an update to the fields it touched ([VIEW], tx[CHANGED]) (3.175 KB measured, 33 B of it).
  // 3.2, raised by measure.
  { label: 'mcp — browser', entry: 'src/mcp/mcp.js', platform: 'browser', budget: 3.2 },
  // Pipelines: a handler over a collection's turns, checkpointed in the `pipeline` kv namespace (collections plan, C4.7).
  // 3.0 with a replay and a rebuild paged, live turns joined while one is handled (review №6, E5.4; 2026-11-02). 3.25,
  // raised by name.
  // 3.9 with the alexiskills 1.1 conventions (2026-11-25): argument-errors.js, the ALX_ERR_ codes, index reads in
  // place of array destructuring, the helpers the lint split out (3.879 KB measured). 3.9, raised by name.
  // 3.95 with the error classes of alexiskills 1.2 (2026-11-27): the code and the fields in the options,
  // `(message, { code, ...fields })`, at every construction (3.906 KB measured). 3.95, raised by name.
  {
    label: 'pipeline — browser (@alexify/syncom/pipeline)',
    entry: 'src/pipeline/pipeline.js',
    platform: 'browser',
    // 2.8 measured; 3.
    // 3.3 (over by bytes) with isQuotaError's walk of the cause in errors.js, which it bundles (review №7, E7.3; 2026-11-07).
    // 3.5, raised by name.
    // 3.71 with `leader`: the pipeline on the leading instance of openShared(), bound again at every change of instance
    // (docs found-bugs, infra; 2026-11-15). 3.8, raised by name.
    // 4 with events that never end the process: the presence and undo events contained, syncom's own listeners left by
    // a bare off(), the Emitter's ArgumentErrors (the alexiskills review, E5; 2026-11-28) (3.952 KB measured). 4,
    // raised by measure.
    // 4.05 with the unique keys' reservations in the storage (`unique: 'storage'`, a key's `check`: the landing's write
    // set, the engines' `uniques` stores, the backfill; 2026-12-19) (4.007 KB measured, 36 B of it). 4.05, raised by
    // measure.
    // 4.1 with several writers hosting over the shared log and their maintenance on one instance (src/maintenance.js,
    // `db.maintenance` as a sweep's and a pipeline's leader; 2026-12-19) (4.079 KB measured, 65 B of it). 4.1, raised
    // by measure.
    // 4.15 with the collection hook's symbol (src/symbols.js `COLLECTION_METHODS`) it bundles (2026-12-19) (4.109 KB
    // measured, 31 B of it). 4.15, raised by measure.
    // 5 with a pipeline of several writers follows the shared log's topic: the hub's turns, the seam's topic and
    // refresh, the pipeline's reader (4.955 KB measured, 866 B of it). 5, raised by measure.
    // 5.05 with /mql holds an update to the fields it touched ([VIEW], tx[CHANGED]) (5.008 KB measured, 30 B of it).
    // 5.05, raised by measure.
    // 5.1 with an open and a close in their order, their observers contained: a logger contained, a sweep listed as
    // it goes and stopped before the lock goes, a key of a temporary file refused, a stale mark of a key pair taken
    // away, an open on its way waited for, a pipeline stopped with its database, a slow close step said (code review
    // №12, cluster 3) (5.066 KB measured, 60 B of it). 5.1, raised by measure.
    // 5.45 with a pipeline's rebuild reads the topic on, a hub saves its cursor once a second, a turn carries its
    // stamp (code review №12, cluster 6) (5.447 KB measured, 368 B of it). 5.45, raised by measure.
    // 5.55 with the names of locks and the slots grow without a cost that grows faster (code review №12, cluster 10)
    // (5.529 KB measured, 84 B of it). 5.55, raised by measure.
    // 5.6 with several writers under load: a hot record holds up nothing else, SQLite lets the timers run, two
    // builds share their rows (code review №12, cluster 11) (5.568 KB measured, 39 B of it). 5.6, raised by measure.
    // 5.65 with the engine contract, its wrappers and the port (code review №12, cluster 13) (5.611 KB measured, 44
    // B of it). 5.65, raised by measure.
    // 5.85 with one rule in one place (code review №12, cluster 14) (5.835 KB measured, 229 B of it). 5.85, raised
    // by measure.
    // 5.9 with a rebuild from a position of its own (2026-12-28) (5.891 KB measured, 49 B of it). 5.9, raised by
    // measure.
    budget: 5.9,
  },
  // Tombstone cleanup: a tombstone's file folded into its catalog row (collections plan, C4.5–C4.6).
  // 3.0 with a sweep spanned and counted through the writer (review №6, E7; 2026-11-02). 3.25, raised by name.
  // 3.29 with `leader`: the sweeps and the timer on the leading instance of openShared() (docs found-bugs, infra;
  // 2026-11-15). 3.4, raised by name.
  // 3.5 with the alexiskills 1.1 conventions (2026-11-25): argument-errors.js, the ALX_ERR_ codes, index reads in
  // place of array destructuring, the helpers the lint split out (3.474 KB measured). 3.5, raised by name.
  {
    label: 'cleanup — browser (@alexify/syncom/cleanup)',
    entry: 'src/cleanup/cleanup.js',
    platform: 'browser',
    // 3.55 with events that never end the process: the presence and undo events contained, syncom's own listeners left
    // by a bare off(), the Emitter's ArgumentErrors (the alexiskills review, E5; 2026-11-28) (3.510 KB measured). 3.55,
    // raised by measure.
    // 3.65 with the streams of a joined state by source and scope (src/vector.js `opKey`, `keyScope`; 2026-12-15) (3.637
    // KB measured, 94 B of it). 3.65, raised by measure.
    // 3.95 with one rule of what a word tells (src/vector.js `newsOf`, `wordsOf`), said a scope at a time, taken
    // whenever its own node says it and said again to a host that names the pusher only now (2026-12-15) (3.902 KB
    // measured, 272 B of it). 3.95, raised by measure.
    // 4 with /mql holds an update to the fields it touched ([VIEW], tx[CHANGED]) (3.982 KB measured, 38 B of it). 4,
    // raised by measure.
    // 4.05 with an insertMany's unnamed documents minted ahead and read in one read, one bound and one list (code
    // review №12, cluster 4) (4.006 KB measured, 14 B of it). 4.05, raised by measure.
    budget: 4.05,
  },
];

// A browser entry has to be self-contained: no node builtins, and no packages
// either — esbuild resolves devDependencies happily, so a stray
// `require('metautil')` would be inlined into the bundle and only show up as a
// few extra KB. Failing at RESOLVE time names the offending import and its
// importer, which a substring search over the output cannot.
const selfContained = {
  name: 'self-contained',
  setup(build) {
    build.onResolve({ filter: /.*/ }, (args) => {
      if (args.kind === 'entry-point') return null;
      if (args.path.startsWith('.') || path.isAbsolute(args.path)) return null;
      const text = `browser bundle must not import '${args.path}' (from ${path.relative(ROOT, args.importer)})`;
      return { errors: [{ text }] };
    });
  },
};

const bundle = async (entry, platform, minify) => {
  const result = await esbuild.build({
    // A string entry is a file; an object is esbuild's stdin — a bundle of
    // several entries at once, the composite below.
    ...(typeof entry === 'string' ? { entryPoints: [path.join(ROOT, entry)] } : { stdin: entry }),
    bundle: true,
    minify,
    platform,
    conditions: platform === 'browser' ? ['browser'] : [],
    plugins: platform === 'browser' ? [selfContained] : [],
    write: false,
    logLevel: 'silent',
  });
  return Buffer.from(result.outputFiles[0].contents);
};

// The core and every block `/all` registers, bundled together as an app
// that imports each from its subpath: what `/all` is, built the other way.
// The two must weigh the same within a rounding — a module reached twice
// (a browser half under one path, the node half under another; a helper
// duplicated between a block and the core) would show as the difference.
const COMPOSITE = [
  'index.js',
  'src/fs/fs.js',
  'src/replication/replication.js',
  'src/text/text.js',
  'src/tree/tree.js',
  'src/signing/signing.js',
  'src/chain/chain.js',
  'src/encryption/encryption.js',
  'src/sync/sync.js',
  'src/host/host.js',
  'src/hubs/hubs.js',
  'src/schema/schema.js',
  'src/telemetry/telemetry.js',
  'src/query/query.js',
  'src/versions/versions.js',
  // The local, locks and mql plugins are registered by `/all` too (src/all/all.js PLUGINS); the other side stores
  // (state, dump, pipeline, cleanup) are functions over a database, not plugins, and `/all` ships none.
  'src/local/local.js',
  'src/locks/locks.js',
  'src/mql/mql.js',
  'src/memory/memory.js',
  'src/layered/layered.js',
];
// What the composite carries that `/all` does not is `/layered`, and what bundling the entries side by side costs:
// 256 B apart until `layered()` learned to pass a backend's `sweep` on (the temporary files a crash left), 309 B
// with it (0.302 KB, measured; held to the bytes `/all` measures, not to its row's rounded figure, which read 321).
// Raised by measure from 0.3.
const COMPOSITE_TOLERANCE_KB = 0.35;

// What a browser app that keeps its records in IndexedDB and dials a host ships, in one bundle: the entries weigh less
// together than their rows add up to, and code moved from one of them to another changes nothing here — so this row,
// not theirs, says whether a client got lighter.
const CLIENT = ['index.js', 'src/idb/idb.js', 'src/sync/sync.js'];
// 138.95 since the host's side and the files engine left it (138.914 KB measured, 2026-12-28); 181.5 before.
// 139.3 with the life of a database and of a connection in the log (2026-12-29) (139.297 KB measured, 424 B of it).
// 139.3, raised by measure.
// 139.45 with a goodbye over a connection the application keeps (2026-12-30) (139.413 KB measured, 119 B of it).
const CLIENT_BUDGET_KB = 139.45;

const together = (entries) => ({
  contents: entries.map((entry, i) => `import * as m${i} from './${entry}'; globalThis.m${i} = m${i};`).join('\n'),
  resolveDir: ROOT,
  sourcefile: 'together.js',
});

const kb = (bytes) => {
  return `${(bytes / 1024).toFixed(1)} KB`;
};

const main = async () => {
  const rows = [];
  const over = [];
  // `/all`'s bytes as measured: the composite is held to them, not to the row's figure rounded to a tenth of a KB.
  let allBytes = 0;
  // The main entry through the same glue as an entry beside it, so that the two differ by the entry alone.
  const weigh = async (entries) => gzipSync(await bundle(together(entries), 'browser', true), { level: 9 }).length;
  const coreBytes = await weigh(['index.js']);
  for (const { label, entry, platform, budget } of ENTRIES) {
    // The browser entry is bundled through the self-contained plugin, so an
    // import that does not belong fails the build here rather than inflating a
    // number nobody reads.
    const raw = await bundle(entry, platform, false);
    const min = await bundle(entry, platform, true);
    const gzip = gzipSync(min, { level: 9 }).length;
    if (budget !== undefined && gzip > budget * 1024) {
      over.push(`${entry}: ${kb(gzip)} min+gzip is over its ${budget} KB budget`);
    }
    if (label.startsWith('all — browser')) allBytes = gzip;
    // Of the main entry, and of /all, which is made of it, there is nothing to say beside it.
    const isBeside = platform === 'browser' && entry !== 'browser.js' && entry !== 'src/all/all.js';
    const beside = isBeside ? kb((await weigh(['index.js', entry])) - coreBytes) : '—';
    rows.push({
      label,
      raw: kb(raw.length),
      min: kb(min.length),
      gzip: kb(gzip),
      beside,
      budget: budget === undefined ? '—' : `${budget.toFixed(1)} KB`,
    });
  }

  // The composite against `/all`: nothing bundled twice.
  const allRow = rows.find((row) => row.label.startsWith('all — browser'));
  const whole = gzipSync(await bundle(together(COMPOSITE), 'browser', true), { level: 9 }).length;
  if (Math.abs(whole - allBytes) > COMPOSITE_TOLERANCE_KB * 1024) {
    over.push(
      `the core and every block together weigh ${kb(whole)}, /all ${allRow.gzip}: more than ${COMPOSITE_TOLERANCE_KB} KB apart — something is bundled twice`,
    );
  }
  rows.push({
    label: 'core + every block, in one bundle (= /all)',
    raw: '—',
    min: '—',
    gzip: kb(whole),
    beside: '—',
    budget: `${allRow.gzip} ± ${COMPOSITE_TOLERANCE_KB}`,
  });

  const client = await bundle(together(CLIENT), 'browser', true);
  const clientGzip = gzipSync(client, { level: 9 }).length;
  if (clientGzip > CLIENT_BUDGET_KB * 1024) {
    over.push(`a browser client: ${kb(clientGzip)} min+gzip is over its ${CLIENT_BUDGET_KB} KB budget`);
  }
  rows.push({
    label: 'a browser client: core + idb + sync, in one bundle',
    raw: '—',
    min: kb(client.length),
    gzip: kb(clientGzip),
    beside: '—',
    budget: `${CLIENT_BUDGET_KB.toFixed(1)} KB`,
  });

  console.log('| Entry | raw | min | min+gzip | with core | budget |');
  console.log('| ----- | ---:| ---:| --------:| ---------:| ------:|');
  for (const row of rows) {
    console.log(`| ${row.label} | ${row.raw} | ${row.min} | ${row.gzip} | ${row.beside} | ${row.budget} |`);
  }

  // Reported after the table: seeing every number is what makes a budget
  // failure actionable.
  if (over.length > 0) throw new Error(`bundle size budget exceeded\n  ${over.join('\n  ')}`);
};

main().catch((error) => {
  // esbuild rejects with an object whose useful part is `errors[].text`; the
  // object itself prints as a wall of getters, which is how a clear "you
  // imported a package into the browser bundle" turns into noise.
  const reported = Array.isArray(error?.errors) ? error.errors : null;
  if (reported) {
    for (const { text } of reported) console.error(text);
  } else console.error(error);
  process.exitCode = 1;
});
