---
title: Compared with RxDB
description: syncom and RxDB side by side, page by page and feature by feature, every cell decided from source code.
---

<script setup>
import BenchCompare from '../.vitepress/theme/components/BenchCompare.vue';
import BenchFigure from '../.vitepress/theme/components/BenchFigure.vue';
</script>

# Compared with RxDB

[RxDB](https://rxdb.info) is the alternative closest to syncom. Both keep JSON records with a
schema on the device, query them with Mango selectors, watch them live, and replicate them without
a server of the project's own. They differ in what crosses the wire and in who decides the outcome
of a conflict. RxDB replicates the latest state of each document through checkpoints, and a
conflict is settled per document: the master's state wins by default, or your handler or its
CRDT plugin decides. syncom replicates every write as an operation (signed, with the `signing` plugin) and merges concurrent
writes field by field on every node, with counters that add up and sets that keep every
concurrent add.

The two also stand in different places. RxDB has been on npm since 2016. It is a broad plugin
ecosystem with storages for every JavaScript runtime and replication plugins for a dozen backends,
and part of its storage layer is paid (RxDB Premium). syncom is a zero-dependency pre-release
(0.0.1, not on npm yet), MIT from end to end, and much narrower.

This page compares the two feature by feature, every row decided from source code: 301
rows in eight sections. [Compared with alternatives](/guide/comparison) puts both next to seventeen
other libraries, and [Benchmarks](/guide/benchmarks) measures them on the same scenarios.

## What the table shows

- **RxDB is the broader toolkit.** It has storages for more runtimes (Deno KV, FoundationDB,
  localStorage), a package per UI framework (Vue, Angular, signals) where syncom has one store and
  recipes, example apps for a dozen platforms, conditional ops that replay on every replica, a
  merge rule written per document, and commercial support. In 1 row RxDB has something where
  syncom has nothing — that merge rule, which syncom leaves to a kind plugin by design; the rows
  are not equal in weight, so read the sections that matter to you.
- **syncom is the stricter replicator.** Every write is an operation that merges field by field
  on every node, with no plugin to turn on: concurrent edits to different fields both stay,
  counters add up, sets keep every concurrent add. With the `signing` plugin every op is signed by the key that is the
  node's id, a hash-linked chain re-checks what is read, `repair(sid)` rebuilds a record from the
  log, and `purge()` erases a payload on every replica it reaches. Any node hosts, a browser
  included; the host limits, validates and reports. Its storage engines — memory, IndexedDB, SQLite
  and MongoDB in the MIT package, every one over the same contract, a database moved between them
  with `copyEngine()`, an engine served from a worker — are where RxDB sells its premium storages.
  In 26 rows syncom has something where RxDB has nothing: signatures, a tamper-evident log,
  collaborative text, multi-record transactions, unique keys, multi-entry and combined indexes,
  projection, keyset streaming and paging, text search inside a query, queries over sealed records,
  a quota said as such, revocation, OpenTelemetry, stats among them. The write API — bulk writes,
  `modify()`, the update operators, writes by query — sorted compound indexes with `explain()`, live
  queries kept by event-reduce, local documents, dumps, pipelines, tombstone cleanup, connectors to
  CouchDB, GraphQL, Firestore, Supabase, MongoDB, Appwrite, Google Drive and OneDrive, attachments,
  several tabs over one database, write rules on the host and test helpers are in both.
- **Several RxDB guarantees depend on a switch.** Without a `validate-*` storage wrapper,
  production RxDB stores documents with wrong types, unknown fields and missing required fields.
  `final` fields, frozen documents and the checks on queries and ids run only in dev-mode, and
  dev-mode in turn loads a hidden iframe from rxdb.info on any host that has no Premium flag. syncom has no such mode:
  validation is on for every entity with a schema, and the checks and full error messages are
  always on.
- **What is free.** In RxDB, disk persistence on Node.js (filesystem, SQLite), OPFS, native
  IndexedDB, WebCrypto encryption, full-text search, the worker storages and the logger are
  Premium, a yearly term license. The free core caps open collections at 13 per process (a 14th
  waits, a 15th throws), and its SQLite trial fails at the 251st serial insert. Everything in syncom is MIT, Node.js disk
  persistence and full-text search included.
- **Conflicts are settled differently.** RxDB's default handler keeps the server's document,
  whatever its time (several RxDB pages call it last-write-wins); a handler of your own, or the
  `crdt` plugin, merges instead. That plugin keeps every operation inside the document forever,
  orders concurrent ones by a random storage token, and `upsert()` writes around it. syncom's
  rules are fixed and cannot be replaced, a nested object is a single register, and a concurrent
  overwrite that loses is not reported.
- **Encryption ends at the device in both.** RxDB's free plugin is AES-CBC through crypto-js
  with an MD5 key derivation and no MAC, stores an unsalted hash of the password, and replicates
  encrypted fields in plain text. syncom seals a record with AES-GCM under an RSA key, but that key
  sits in the same directory, and a sealed record never syncs — a query reads it at the key holder
  alone. Neither has end-to-end encryption built in (syncom's guides show wrpc's sealer and opener
  in the hooks). RxDB rotates no key; syncom rotates the key at rest by a copy — `rotateAtRest()`
  seals the database whole into another path or engine under the new key, never in place.
- **Where syncom's checks stop.** A host's `authorizeWrite` refuses a peer's op before it spreads:
  the op goes on as a scrubbed header — a no-op everywhere behind the host, no gap in its origin's
  stream — and the pusher is told (`ALX_ERR_WRITE_REFUSED`) and undoes it. What a
  validator or `beforeApply` skips is still relayed whole, so the peers behind decide for
  themselves; what stops at the host is an op outside the peer's scopes (by the scope it declares
  or by its record's), a malformed or skewed one, a refused signature, and every call of a peer
  that has not proved its key where the host asks (`prove`). A nested object merges as one
  register. Writes made offline before the first node
  was registered, and compacted since, cannot reach a host (it is reported). Making this page
  turned up a dozen syncom bugs, among them scopes a peer could write around, offline writes past
  retention that never arrived and a restored directory that forked its node in silence; they are
  fixed, with tests, and the cells describe the code as it is now.
- **Neither has** aggregation or joins — syncom answers `distinct()` and `countBy()` from its
  indexes and populates the references a schema declares. syncom has list, text and tree fields
  that merge by position, with rich-text marks, cursors, history, tags, undo and branches;
  RxDB's CRDT plugin has none of them.
- **Maturity.** RxDB has been on npm since 2016, ships a minor about every month and a major
  about once a year (four of the last five asked users of some storages to migrate their stored
  data), and offers paid support. syncom is a pre-release with no users yet.

## How the table was made

- **RxDB 17.6.0, from its code.** The RxDB column is `rxdb@17.6.0`, the npm `latest` (released
  2026-10-05), read at its git tag. Every page of [rxdb.info](https://rxdb.info) was read too, all
  271 in its sitemap: the reference, the replication and storage pages, the release notes from 8.0
  to 17.0, and the articles and landing pages. So were the other repositories of the project:
  `rxdb-server` (RxServer), `event-reduce`, `broadcast-channel`, `jsonschema-key-compression`, the
  quickstart and example apps, and the issue tracker of the Premium plugins.
- **Checked by running it.** Where a claim was cheap to test, it was tested against the published
  package (memory storage, with and without dev-mode). Those runs settled the collection limit,
  the SQLite trial's caps, what production RxDB stores without a validator, and how the CRDT
  plugin keeps its operations. Where the docs and the code disagree, the cell follows the code
  and a footnote says so.
- **Premium is a feature, marked as paid.** RxDB Premium (Pro, Pro Plus) is closed source, so its
  cells follow the docs and the Premium page. They are ⚠️, say `Premium` and name the tier. Where
  the free core has a trial or a stub of a Premium plugin, the cell says what the free one does.
- **Changes after 17.6.0 are left out.** RxDB's main branch was 108 commits ahead of the tag when
  this was written. Unreleased changes stay in the data as details, never in a cell's verdict.
- **The syncom column is this repository**, at the version on the page, checked against its tests
  and by running it. Its gaps are in the table like RxDB's.
- **The data is in the repository.**
  [`docs/comparison-rxdb.json`](https://github.com/Alexis-Technologies/syncom/blob/main/docs/comparison-rxdb.json)
  keeps every cell with the file, line or page it was decided from. `pnpm docs:comparison`
  renders it into this page. If a cell is wrong, open an issue or edit the data.

## Concepts side by side

The closest syncom counterpart of each RxDB building block. Where there is none, the table says so.

| RxDB | syncom |
| --- | --- |
| `createRxDatabase({ name, storage })` | `createDatabase({ path, fsi })` |
| `RxStorage` (Dexie, memory, Premium OPFS…) | an engine (`memoryEngine`, `idbEngine`, `sqliteEngine`, `mongoEngine`) or the files engine over an `fsi` (`node:fs`, OPFS, IndexedDB, memory); see [Storage overview](./storage) |
| `addCollections({ todos: { schema } })` | `createDatabase({ schema: { entities: { Todo: { schema } } } })` → `storage.Todo`; `addCollections({ Todo: { schema } })` on an open database |
| `primaryKey` field of the document | the record's sid, outside the data (`getSid`, `set(sid, data)`); `sidField`, or `sid: { fields, separator }` for a composite one |
| `validate-ajv` storage wrapper | an entity `schema` (Standard Schema, a function, or `validator.compile()`), on by default |
| `version` + `migrationStrategies`, per collection | `schema.version` + `schema.migrations`, per storage: a lens on read, `migrate()` to rewrite |
| `RxDocument` | a live `Document` (`storage.document(sid)`) or a JSON copy (`get(sid)`); `methods` and `statics` as in RxDB |
| `insert()` / `upsert()` / `insertIfNotExists()` | `insert()` (sid generated) / `upsert(data)`, `set(sid, data)` / `insertIfAbsent(data)` |
| `bulkInsert()`, `bulkUpsert()`, `bulkRemove()` | the same, one transaction each |
| `patch()` / `incrementalPatch()` / `modify()` | `update(sid, delta)` — the operators too — or a `Document`'s fields and `save()` / `modify(sid, fn)` |
| a stale `_rev` throws 409 | `swap(sid, changes, prev)`, or `update(sid, delta, { ifMatch })`, compared inside the write queue |
| `$inc` (merges only with the `crdt` plugin) | `$inc`, or `inc(sid, field, n)`: merges always |
| `$addToSet` / `$pullAll` | the same, over `add()` / `remove()`: an observed-remove set |
| `remove()` → `_deleted`, then the `cleanup` plugin | `delete(sid, { data }?)` → a tombstone, `cleanup()` folds it; `purge(sid)` erases the payload from the log |
| `collection.find(query).exec()` | `collection.select(query).fetch()` |
| `findOne(id)` / `findByIds(ids)` | `get(sid)` / `document(sid)` / `findBySids(sids)` |
| `find(query).update()`, `.remove()` | `select(query).update()`, `.modify()`, `.delete()` |
| `sort`, `skip`, `limit` | `order()` / `desc()`, `offset()`, `limit()`; `page()` / `after()` for keyset paging |
| schema `indexes` | entity `index` — fields and compound keys — and `unique`; `explain()` shows the plan |
| schema `ref` + `populate()` | entity `refs` (or a metaschema relation) + `populate()` |
| `query.$` | `cursor.watch(listener)`, kept by event-reduce; `watchCount()` |
| `doc.$` / `collection.$` | a `Document`'s `update` event / the collection's `change`, `insert`, `update`, `remove` events |
| `insertLocal()` / `getLocal()` | `db.local.set()` / `get()` (`@alexify/syncom/local`) |
| `RxState` | `createState(db, name)` (`@alexify/syncom/state`) |
| `addPipeline()` | `createPipeline(db, { name, source, handler })` (`@alexify/syncom/pipeline`) |
| `exportJSON()` / `importJSON()` / `migrateStorage()` | the same (`@alexify/syncom/dump`) |
| Premium full-text search (FlexSearch) | `$text` with `createSearch()` from `@alexify/syncom/search` |
| `preInsert` / `preSave` / `preRemove` hooks | `beforeWrite(ctx)` |
| `postInsert` / `postSave` / `postRemove` hooks | `afterWrite(ctx, op)` |
| `replicateRxCollection({ pull, push })` | to another syncom node: `storage.sync.addNode({ url })` over an injected link; to your own backend: `replicate(db, { pull, push })` from `@alexify/syncom/connector` |
| RxServer, or your own endpoints | `storage.sync.unit()`, mounted on a wrpc server by any node |
| `conflictHandler` | native sync: none, fixed per-field rules and `beforeApply` can skip a peer's op; a [connector](./connectors): `resolve` |
| `pull.modifier` / `push.modifier` | a connector's `modifier`; native sync: `beforeApply` (a verdict, no rewrite) / `beforeSend` and scopes decide what leaves |
| RxServer `authHandler`, `queryModifier`, `changeValidator` | wrpc's `auth`, `unit({ scopes, authorizeWrite })`, the entity validators and `beforeApply` |
| schema `encrypted: ['field']` + `password` | `{ encrypted: true }` per record: sealed for this node, never synced |
| `multiInstance` + `leader-election` | `openShared()` and `elect()` from `@alexify/syncom/shared`: one leader, the other tabs follow; one instance per directory otherwise (`lock`) |
| `RxError` with a `code` (messages in dev-mode) | `SyncomError` with a `code` (messages always) |

## Page by page

Every page of RxDB's documentation (its sidebar, without the articles and release notes) and the syncom page
that answers it. Each of these syncom pages ends with a "Coming from RxDB" section that shows the difference
in code. Pages marked *Not in syncom* explain why the feature is missing and what to use instead.

<!-- rxdb-pages:start -->
<!-- generated by `pnpm docs:comparison` from docs/rxdb-map.json — edit the data, not this block -->

#### Getting Started

| RxDB page | syncom page | |
| --- | --- | --- |
| [Overview](https://rxdb.info/overview.html) | [Overview](./index) | Same idea |
| [Quickstart](https://rxdb.info/quickstart.html) | [Quickstart](./quickstart) | Same idea |
| [Installation](https://rxdb.info/install.html) | [Installation](./install) | Partly |
| [Dev Mode](https://rxdb.info/dev-mode.html) | [Development checks](./dev-mode) | Not in syncom |
| [TypeScript](https://rxdb.info/typescript.html) | [TypeScript](./typescript) | Same idea |

#### Core Entities

| RxDB page | syncom page | |
| --- | --- | --- |
| [RxDatabase](https://rxdb.info/rx-database.html) | [Database](./database) | Works differently |
| [RxSchema](https://rxdb.info/rx-schema.html) | [Schema](./schema) | Works differently |
| [RxCollection](https://rxdb.info/rx-collection.html) | [Collection](./collection) | Same idea |
| [RxDocument](https://rxdb.info/rx-document.html) | [Document](./document) | Works differently |
| [RxQuery](https://rxdb.info/rx-query.html) | [Query](./query) | Same idea |
| [Query Examples](https://rxdb.info/rx-query-examples.html) | [Query examples](./query-examples) | Same idea |
| [Query Builder](https://rxdb.info/query-builder.html) | [Query builder](./query-builder) | Partly |

#### Storages

| RxDB page | syncom page | |
| --- | --- | --- |
| [RxStorage Overview](https://rxdb.info/rx-storage.html) | [Storage overview](./storage) | Works differently |
| [LocalStorage](https://rxdb.info/rx-storage-localstorage.html) | [localStorage](./storage-localstorage) | Not in syncom |
| [IndexedDB](https://rxdb.info/rx-storage-indexeddb.html) | [IndexedDB](./storage-indexeddb) | Same idea |
| [OPFS](https://rxdb.info/rx-storage-opfs.html) | [OPFS](./storage-opfs) | Same idea |
| [Memory](https://rxdb.info/rx-storage-memory.html) | [Memory](./storage-memory) | Same idea |
| [Filesystem Node](https://rxdb.info/rx-storage-filesystem-node.html) | [Filesystem (Node.js)](./storage-filesystem) | Same idea |
| [SQLite](https://rxdb.info/rx-storage-sqlite.html) | [SQLite](./storage-sqlite) | Same idea |
| [Expo Filesystem](https://rxdb.info/rx-storage-filesystem-expo.html) | [Expo](./storage-expo) | Partly |
| [Dexie.js](https://rxdb.info/rx-storage-dexie.html) | [Dexie.js](./storage-dexie) | Not in syncom |
| [MongoDB](https://rxdb.info/rx-storage-mongodb.html) | [MongoDB](./storage-mongodb) | Same idea |
| [DenoKV](https://rxdb.info/rx-storage-denokv.html) | [DenoKV](./storage-denokv) | Not in syncom |
| [FoundationDB](https://rxdb.info/rx-storage-foundationdb.html) | [FoundationDB](./storage-foundationdb) | Not in syncom |

#### Storage Wrappers

| RxDB page | syncom page | |
| --- | --- | --- |
| [Schema Validation](https://rxdb.info/schema-validation.html) | [Schema validation](./schema-validation) | Works differently |
| [Encryption](https://rxdb.info/encryption.html) | [Encryption](./encryption) | Works differently |
| [Key Compression](https://rxdb.info/key-compression.html) | [Key compression](./key-compression) | Not in syncom |
| [Logger](https://rxdb.info/logger.html) | [Logger](./logger) | Works differently |
| [Remote RxStorage](https://rxdb.info/rx-storage-remote.html) | [Remote engine](./storage-remote) | Same idea |
| [Worker RxStorage](https://rxdb.info/rx-storage-worker.html) | [Worker](./storage-worker) | Same idea |
| [SharedWorker](https://rxdb.info/rx-storage-shared-worker.html) | [SharedWorker](./storage-shared-worker) | Works differently |
| [Memory Mapped](https://rxdb.info/rx-storage-memory-mapped.html) | [Memory over disk](./storage-layered) | Same idea |
| [Sharding](https://rxdb.info/rx-storage-sharding.html) | [Sharding](./sharding) | Not in syncom |
| [Localstorage Meta Optimizer](https://rxdb.info/rx-storage-localstorage-meta-optimizer.html) | [Faster open](./open-cost) | Not in syncom |
| [Electron](https://rxdb.info/electron.html) | [Electron](./electron) | Partly |

#### Replication

| RxDB page | syncom page | |
| --- | --- | --- |
| [Sync Engine](https://rxdb.info/replication.html) | [Sync engine](./replication) | Works differently |
| [HTTP Replication](https://rxdb.info/replication-http.html) | [HTTP](./replication-http) | Same idea |
| [RxServer Replication](https://rxdb.info/replication-server.html) | [Server replication](./replication-server) | Works differently |
| [GraphQL Replication](https://rxdb.info/replication-graphql.html) | [GraphQL](./replication-graphql) | Same idea |
| [WebSocket Replication](https://rxdb.info/replication-websocket.html) | [WebSocket](./replication-websocket) | Works differently |
| [CouchDB Replication](https://rxdb.info/replication-couchdb.html) | [CouchDB](./replication-couchdb) | Same idea |
| [WebRTC P2P Replication](https://rxdb.info/replication-webrtc.html) | [WebRTC P2P](./replication-webrtc) | Works differently |
| [Firestore Replication](https://rxdb.info/replication-firestore.html) | [Firestore](./replication-firestore) | Same idea |
| [MongoDB Replication](https://rxdb.info/replication-mongodb.html) | [MongoDB](./replication-mongodb) | Same idea |
| [Supabase Replication](https://rxdb.info/replication-supabase.html) | [Supabase](./replication-supabase) | Same idea |
| [Google Drive Replication](https://rxdb.info/replication-google-drive.html) | [Google Drive](./replication-google-drive) | Works differently |
| [Microsoft OneDrive Replication](https://rxdb.info/replication-microsoft-onedrive.html) | [OneDrive](./replication-onedrive) | Works differently |
| [NATS Replication](https://rxdb.info/replication-nats.html) | [NATS and brokers](./replication-nats) | Works differently |
| [Appwrite Replication](https://rxdb.info/replication-appwrite.html) | [Appwrite](./replication-appwrite) | Same idea |
| [Partial Sync](https://rxdb.info/partial-sync.html) | [Partial sync](./partial-sync) | Works differently |

#### Server

| RxDB page | syncom page | |
| --- | --- | --- |
| [RxServer](https://rxdb.info/rx-server.html) | [Hosting a node](./server) | Works differently |
| [RxServer Scaling](https://rxdb.info/rx-server-scaling.html) | [Scaling](./server-scaling) | Works differently |

#### How RxDB works

| RxDB page | syncom page | |
| --- | --- | --- |
| [Transactions Conflicts Revisions](https://rxdb.info/transactions-conflicts-revisions.html) | [Transactions and conflicts](./transactions-conflicts) | Works differently |
| [Query Cache](https://rxdb.info/query-cache.html) | [Query cache](./query-cache) | Same idea |
| [Creating Plugins](https://rxdb.info/plugins.html) | [Plugins](./plugins) | Works differently |
| [Errors](https://rxdb.info/errors.html) | [Errors](./errors) | Same idea |

#### Advanced Features

| RxDB page | syncom page | |
| --- | --- | --- |
| [Testing](https://rxdb.info/testing.html) | [Testing](./testing) | Same idea |
| [Schema Migration](https://rxdb.info/migration-schema.html) | [Schema migration](./migration-schema) | Works differently |
| [Storage Migration](https://rxdb.info/migration-storage.html) | [Storage migration](./migration-storage) | Same idea |
| [Attachments](https://rxdb.info/rx-attachment.html) | [Attachments](./attachments) | Works differently |
| [RxPipelines](https://rxdb.info/rx-pipeline.html) | [Pipelines](./pipeline) | Same idea |
| [Custom Reactivity](https://rxdb.info/reactivity.html) | [Reactivity](./reactivity) | Works differently |
| [RxState](https://rxdb.info/rx-state.html) | [App state](./state) | Same idea |
| [Local Documents](https://rxdb.info/rx-local-document.html) | [Local documents](./local) | Same idea |
| [Cleanup](https://rxdb.info/cleanup.html) | [Cleanup](./cleanup) | Same idea |
| [JSON Import/Export](https://rxdb.info/json-import-export.html) | [JSON import and export](./import-export) | Same idea |
| [Backup](https://rxdb.info/backup.html) | [Backup](./backup) | Partly |
| [Leader Election](https://rxdb.info/leader-election.html) | [Leader election](./leader-election) | Same idea |
| [Middleware](https://rxdb.info/middleware.html) | [Hooks and events](./hooks) | Works differently |
| [CRDT](https://rxdb.info/crdt.html) | [CRDT](./crdt) | Works differently |
| [Population](https://rxdb.info/population.html) | [Population](./population) | Same idea |
| [ORM](https://rxdb.info/orm.html) | [ORM](./orm) | Same idea |
| [Fulltext Search](https://rxdb.info/fulltext-search.html) | [Full-text search](./fulltext-search) | Works differently |
| [Vector Database](https://rxdb.info/javascript-vector-database.html) | [Vector search](./vector-search) | Partly |
| [Query Optimizer](https://rxdb.info/query-optimizer.html) | [Query optimizer](./query-optimizer) | Works differently |
| [WebMCP](https://rxdb.info/webmcp.html) | [Agent tools (MCP)](./mcp) | Same idea |
| [Third Party Plugins](https://rxdb.info/third-party-plugins.html) | [Plugins (third party plugins)](./plugins#third-party-plugins) | Not in syncom |

#### Integrations

| RxDB page | syncom page | |
| --- | --- | --- |
| [React](https://rxdb.info/react.html) | [React](./react) | Works differently |
| [TanStack DB](https://rxdb.info/rxdb-collection-for-tanstack-db.html) | [TanStack DB](./tanstack-db) | Not in syncom |

#### Performance

| RxDB page | syncom page | |
| --- | --- | --- |
| [RxStorage Performance](https://rxdb.info/rx-storage-performance.html) | [Engine performance](./storage-performance) | Partly |
| [NoSQL Performance Tips](https://rxdb.info/nosql-performance-tips.html) | [Performance tips](./performance-tips) | Works differently |
| [Slow IndexedDB](https://rxdb.info/slow-indexeddb.html) | [IndexedDB performance](./slow-indexeddb) | Works differently |
| [LocalStorage vs. IndexedDB vs. Cookies vs. OPFS vs. WASM-SQLite](https://rxdb.info/localstorage-indexeddb-cookies-opfs-sqlite-wasm.html) | [Browser storage compared](./browser-storage) | Partly |

<!-- rxdb-pages:end -->

## The matrix

<!-- comparison:start -->
<!-- generated by `pnpm docs:comparison` from docs/comparison-rxdb.json — edit the data, not this block -->

✅ built in, or in an official package of the same project (named) · ⚠️ partial, opt-in, Premium (paid), with a caveat, or through a third-party package (named) · ❌ not built in · 🔜 planned by the maintainers, no code yet · — does not apply. The RxDB column is rxdb 17.6.0 (npm `latest`, October 2026), decided from its source code at that tag, from runs of the published package and from every page of rxdb.info; Premium plugins are closed source, so their cells follow the docs. The syncom column is this repository.

### Package and platform

<div class="sc-matrix sc-matrix-duel">

<table>
<thead>
<tr>
<th>Feature</th>
<th><a href="https://github.com/Alexis-Technologies/syncom">syncom</a><br><sub>sync engine</sub></th>
<th><a href="https://github.com/pubkey/rxdb">RxDB</a><br><sub>local-first database</sub></th>
</tr>
</thead>
<tbody>
<tr class="sc-matrix-group"><td colspan="3"><strong>Package and license</strong></td></tr>
<tr><td>Version compared</td><td>0.0.1 (<code>@alexify/syncom</code>)</td><td>17.6.0 (<code>rxdb</code>), npm <code>latest</code> since 2026-10-05</td></tr>
<tr><td>Release status</td><td>pre-release, not on npm yet</td><td>stable; on npm since 2016, 652 versions</td></tr>
<tr><td>License of the core</td><td>MIT, the whole package</td><td>Apache-2.0</td></tr>
<tr><td>License of the server part</td><td>MIT: hosting (<code>sync.unit()</code>) is in the same package</td><td>⚠️ RxServer (<code>rxdb-server</code>) is SSPL; its Fastify and Koa adapters are Premium (Pro Plus)</td></tr>
<tr><td>Paid tiers and price</td><td>— none</td><td>Premium: Pro from $99/month, Pro Plus from $239/month, billed yearly; Enterprise custom</td></tr>
<tr><td>What only Premium has</td><td>— no split: every feature is in the MIT package</td><td>⚠️ Pro: OPFS, IndexedDB, SQLite, filesystem storages, WebCrypto encryption, fulltext search; Pro Plus: worker, sharding, logger…</td></tr>
<tr><td>Premium license terms</td><td>— MIT: no term, token or usage limit</td><td>⚠️ yearly term license: use must stop when it lapses; not inside a library<sup>1</sup></td></tr>
<tr><td>Open collections limit</td><td>✅ none</td><td>⚠️ free core: 13 open collections per JavaScript process; Premium lifts it<sup>2</sup></td></tr>
<tr><td>Calls to the vendor</td><td>none: no network code beyond the injected transport</td><td>⚠️ dev-mode loads a hidden rxdb.info iframe; WebRTC defaults to <code>signaling.rxdb.info</code>; Premium install reports to the vendor<sup>3</sup></td></tr>
<tr class="sc-matrix-group"><td colspan="3"><strong>Dependencies, build and size</strong></td></tr>
<tr><td>Runtime dependencies</td><td>✅ 0: devDependencies only</td><td>24 direct plus the required peer <code>rxjs</code>: 74 packages installed</td></tr>
<tr><td>Language and module format</td><td>JavaScript, CommonJS, no build step; <code>src/</code> ships as is</td><td>TypeScript, built by Babel into CommonJS and ESM; <code>sideEffects: false</code></td></tr>
<tr><td>Entry points</td><td>the core plus 56 subpaths: the plugins, the engines and backends, sync and its adapters, the connectors, the editors, testing and tooling (<code>/all</code> is everything)</td><td>54 subpath exports, one per plugin (<code>rxdb/plugins/*</code>)</td></tr>
<tr><td>TypeScript types</td><td>✅ hand-written <code>.d.ts</code>, tsd-tested; a collection's records typed from its Standard Schema or <code>Schema&lt;Shapes&gt;</code></td><td>✅ generated from the source; document type inferred from the schema</td></tr>
<tr><td>Browser bundle, minimal store</td><td>103.7 KB min+gzip: the core (95.1 KB) and the IndexedDB engine; 283.5 KB <code>@alexify/syncom/all</code>, everything</td><td>80.4 KB min+gzip: <code>createRxDatabase</code> with Dexie; 44.9 KB with localStorage</td></tr>
<tr><td>Browser bundle with sync</td><td>139.6 KB min+gzip: the core, the IndexedDB engine, the sync plugin and the wrpc link adapter</td><td>92.3 KB min+gzip with Dexie and <code>replicateRxCollection</code></td></tr>
<tr><td>Size budget in CI</td><td>✅ <code>pnpm size</code> fails CI when any entry passes its budget (the core 95.1 KB, <code>/all</code> 283.55 KB, each subpath its own, and a whole client: the core, <code>/idb</code> and <code>/sync</code> in one bundle)</td><td>⚠️ CI prints a webpack build size; no limit in 17.6.0</td></tr>
<tr class="sc-matrix-group"><td colspan="3"><strong>Runtimes</strong></td></tr>
<tr><td>Node.js</td><td>✅ ≥24; persists with <code>node:fs</code>; CI on Node 24 and 26</td><td>⚠️ ≥20; free disk persistence only via MongoDB or FoundationDB servers, or the capped SQLite trial<sup>4</sup></td></tr>
<tr><td>Deno</td><td>⚠️ a smoke runs in CI (<code>tests/smoke/smoke.js</code>: a database in memory, two nodes over the in-process link); the suite is node:test's and runs under Node alone</td><td>✅ <code>rxdb/plugins/storage-denokv</code>; CI runs the Dexie and DenoKV suites on Deno 2.6.5</td></tr>
<tr><td>Bun</td><td>⚠️ a smoke runs in CI (<code>tests/smoke/smoke.js</code>); the suite is node:test's and runs under Node alone</td><td>⚠️ CI runs the memory-storage suite on Bun 1.4.2; no Bun-specific storage</td></tr>
<tr><td>Browser persistence</td><td>✅ OPFS (<code>/fs</code>, the default of <code>/all</code>), IndexedDB (<code>/idb</code>), memory</td><td>✅ free: Dexie (IndexedDB), localStorage, memory; native IndexedDB and OPFS Premium (Pro)</td></tr>
<tr><td>Browser requirements</td><td>secure context, OPFS, Web Crypto with Ed25519 and RSA-OAEP</td><td><code>crypto.subtle</code> (secure context) or your own <code>hashFunction</code>; some bundlers need a <code>global</code> shim</td></tr>
<tr><td>Web Worker and SharedWorker</td><td>✅ the leader in a SharedWorker: <code>openShared({ election: { locks } })</code> there, its <code>serve()</code> handlers reached over the worker's port by a small channel of your own, or by wrpc's router in the worker, which lends the tabs its connection as well; every tab <code>openShared({ election: { follower: true } })</code></td><td>⚠️ Worker and SharedWorker storages are Premium (Pro Plus); the free core runs inside a worker</td></tr>
<tr><td>React Native</td><td>❌ not a target: no React Native backend or Web Crypto shim</td><td>⚠️ Premium SQLite or Expo Filesystem storage; the free SQLite trial is capped<sup>5</sup></td></tr>
<tr><td>Expo</td><td>❌ not a target</td><td>⚠️ Expo Filesystem storage is Premium (Pro); free: expo-sqlite through the SQLite trial</td></tr>
<tr><td>Capacitor and Ionic</td><td>❌ not tested; a Capacitor <code>fsi</code> adapter is yours to write</td><td>⚠️ Premium SQLite via <code>@capacitor-community/sqlite</code>; free: localStorage or Dexie in the WebView</td></tr>
<tr><td>Electron</td><td>⚠️ the main process holds the database and serves its engine to the renderers over <code>MessageChannelMain</code> (<code>remoteEngine</code>, with a six-line port adapter); no Electron run in this repository, the same wiring runs over worker_threads ports in the docs</td><td>✅ <code>rxdb/plugins/electron</code>: storage in the main process, databases in renderers over IPC</td></tr>
<tr><td>Tauri</td><td>❌ not documented or tested</td><td>⚠️ SQLite storage with <code>getSQLiteBasicsTauri()</code>: Premium, or the capped free trial</td></tr>
<tr><td>Flutter</td><td>❌ none</td><td>⚠️ <code>rxdb/plugins/flutter</code> runs RxDB in QuickJS; its recipe needs the removed LokiJS storage<sup>6</sup></td></tr>
<tr class="sc-matrix-group"><td colspan="3"><strong>Tabs and instances</strong></td></tr>
<tr><td>Several tabs on one database</td><td>✅ <code>@alexify/syncom/shared</code>: <code>openShared()</code> in every tab over one engine — one leads (a full database), the others follow (read-only over the same engine, the leader's writes heard through the engine's change stream) and write through it over a channel; the leader gone, a follower takes its place with the same node id and log</td><td>✅ <code>multiInstance: true</code> (default): every tab opens it; changes cross over BroadcastChannel</td></tr>
<tr><td>Leader election</td><td>✅ the election of <code>/shared</code>: Web Locks (<code>navigator.locks</code>) where they are, a heartbeat over a BroadcastChannel else; <code>waitForLeadership()</code>, <code>isLeader()</code>, the <code>leader</code> event; the database's own lock the last word</td><td>✅ <code>rxdb/plugins/leader-election</code>: <code>waitForLeadership()</code>, <code>isLeader()</code>; Web Locks when available</td></tr>
<tr><td>Several processes writing one database</td><td>✅ <code>writers: 'many'</code> over SQLite, MongoDB or IndexedDB: a write checked by <code>rev</code>, made again on a conflict</td><td>⚠️ tabs: <code>_rev</code> 409s and events; across Node processes the free storages fail (Mongo, SQLite)<sup>7</sup></td></tr>
<tr><td>Named locks for application code</td><td>✅ <code>@alexify/syncom/locks</code>: <code>db.locks.request(name, fn)</code> among the instances, a fencing token at every grant</td><td>⚠️ one leader per database (<code>leader-election</code>); a named election only via <code>broadcast-channel</code></td></tr>
<tr><td>A second open of one database in a process</td><td>✅ a second writer of the same path over the same engine is <code>ALX_ERR_LOCKED</code> before its engine opens; <code>closeDuplicates: true</code> closes the one before it; <code>lock: 'wait'</code> waits for it</td><td>✅ a name already used with that storage throws <code>DB8</code>; <code>closeDuplicates: true</code> closes the earlier instances first; <code>ignoreDuplicate</code> allows a second one, in dev-mode only (<code>DB9</code> otherwise)</td></tr>
</tbody>
</table>

</div>

### Storage

<div class="sc-matrix sc-matrix-duel">

<table>
<thead>
<tr>
<th>Feature</th>
<th><a href="https://github.com/Alexis-Technologies/syncom">syncom</a><br><sub>sync engine</sub></th>
<th><a href="https://github.com/pubkey/rxdb">RxDB</a><br><sub>local-first database</sub></th>
</tr>
</thead>
<tbody>
<tr class="sc-matrix-group"><td colspan="3"><strong>Backends</strong></td></tr>
<tr><td>Storage contract</td><td>✅ an engine: a factory of databases, each a set of stores — <code>kv</code> by namespace and key, <code>records</code> by sid with their <code>pieces</code>, a tag's <code>copies</code>, the op log's medium, <code>write(batch)</code> one write set — with <code>capabilities</code>; the five-function <code>fsi</code> is the files engine's backend (<code>filesEngine(fsi)</code>)</td><td>✅ <code>RxStorage</code> → <code>RxStorageInstance</code>: <code>bulkWrite</code>, Mango <code>query</code>, <code>count</code>, <code>changeStream</code>, <code>cleanup</code>…</td></tr>
<tr><td>Writing your own backend</td><td>✅ an engine (<code>tests/suites/engine.js</code> is the contract as a test, run over every engine that ships) or an <code>fsi</code> of five functions (<code>tests/suites/fsi.js</code>)</td><td>✅ implement <code>RxStorageInstance</code>; the storage suite runs from a clone of the repo</td></tr>
<tr><td>In-memory</td><td>✅ <code>memoryEngine()</code>: records as the objects handed in, the log as rows, nothing stringified; <code>memory()</code>, a <code>Map</code> of files, for the files engine; Node and browser</td><td>✅ <code>storage-memory</code> (free): plain objects, binary-search indexes; Node and browser</td></tr>
<tr><td>IndexedDB</td><td>✅ <code>idbEngine()</code>: eight object stores keyed by the database's path, one readwrite transaction per write set and per log group, key ranges for listings, a <code>BroadcastChannel</code> for another tab; <code>createIdbFsi()</code>, a file store, beside it</td><td>✅ <code>storage-dexie</code> (free, Dexie.js); native <code>storage-indexeddb</code> is Premium (Pro)<sup>8</sup></td></tr>
<tr><td>OPFS</td><td>✅ <code>filesEngine()</code> of <code>/fs</code>, the default of <code>/all</code>; async <code>createWritable()</code>, main thread or worker</td><td>⚠️ Premium (Pro) <code>storage-opfs</code>: in a worker (sync handles) or <code>getRxStorageOPFSMainThread()</code></td></tr>
<tr><td>localStorage</td><td>⚠️ none shipped; an engine (or an <code>fsi</code> of five functions) over it would do</td><td>✅ <code>storage-localstorage</code> (free): a key per document, a JSON array per index; browser</td></tr>
<tr><td>Node.js filesystem</td><td>✅ the default under Node: <code>node:fs/promises</code>, plain JSON files</td><td>⚠️ Premium (Pro) <code>storage-filesystem-node</code>; Node and Electron</td></tr>
<tr><td>SQLite</td><td>✅ <code>sqliteEngine()</code> over <code>node:sqlite</code> or a driver with <code>exec</code>/<code>prepare</code> (better-sqlite3 as is, expo-sqlite through a few lines of adapter): eleven tables in one file, one transaction per write set and per log group, WAL; MIT, no row limit</td><td>⚠️ Premium (Pro) <code>storage-sqlite</code>; the free <code>getRxStorageSQLiteTrial()</code> is capped<sup>9</sup></td></tr>
<tr><td>Expo / React Native files</td><td>⚠️ none over Expo's file system; an Expo app reaches storage through <code>sqliteEngine()</code> with an expo-sqlite adapter (untested on React Native)</td><td>⚠️ Premium (Pro) <code>storage-filesystem-expo</code>, beta since 17.0.0; needs <code>expo-opfs</code></td></tr>
<tr><td>MongoDB as storage</td><td>✅ <code>mongoEngine({ client })</code>, the driver injected: ten collections, a lease document keyed by the database's path and the named locks with their waiters beside them, a bulk write per collection per write set (one session transaction on a replica set), change streams for followers, a lease per database; an attachment's bytes in parts of 4 MiB, or out of MongoDB in a store of their own</td><td>✅ <code>storage-mongodb</code> (free), Node; no attachments<sup>10</sup></td></tr>
<tr><td>FoundationDB</td><td>⚠️ none shipped; the engine contract (<code>src/engine.js</code>, six stores and a write set) is what one would implement — <code>tests/suites/engine.js</code> is the test</td><td>✅ <code>storage-foundationdb</code> (free), Node with the native client; one process per cluster</td></tr>
<tr><td>Deno KV</td><td>⚠️ none shipped; the same engine contract</td><td>✅ <code>storage-denokv</code> (free), Deno only<sup>11</sup></td></tr>
<tr><td>LokiJS / PouchDB storages</td><td>— no legacy backends</td><td>❌ removed: PouchDB in 14.0.0; LokiJS and memory-synced in 16.0.0<sup>12</sup></td></tr>
<tr><td>Free-tier limits on storage</td><td>✅ none: every backend is in the MIT package</td><td>⚠️ SQLite trial capped; Dexie prints a Premium notice; no trial of other Premium storages</td></tr>
<tr class="sc-matrix-group"><td colspan="3"><strong>Wrappers and offloading</strong></td></tr>
<tr><td>Stacking storage wrappers</td><td>✅ an engine wraps an engine: <code>atRest(engine)</code> (every value AES-256-GCM, bound to its place), <code>remoteEngine()</code> (over a port); an <code>fsi</code> wraps an <code>fsi</code>: <code>atRest(fsi)</code>, <code>layered()</code></td><td>✅ <code>wrapRxStorageInstance</code>: validation, key compression, encryption, attachment compression stack</td></tr>
<tr><td>Remote storage (IPC, WebSocket)</td><td>✅ <code>remoteEngine()</code>/<code>serveEngine()</code> over a MessagePort or worker (the I/O out of the main thread, one database), and <code>/shared</code> for several instances: the followers' writes over the leader's served writers (wrpc on a worker port)</td><td>✅ <code>storage-remote</code> over any message channel; <code>storage-remote-websocket</code>; Electron IPC</td></tr>
<tr><td>Sharding</td><td>❌ none</td><td>⚠️ Premium (Pro Plus) <code>storage-sharding</code>; schema <code>sharding: { shards, mode }</code></td></tr>
<tr><td>In-memory layer over a disk store</td><td>✅ <code>layered([memory(), fsi], { write: 'through' | 'back' })</code>: memory read first, the disk under it</td><td>⚠️ Premium (Pro Plus) <code>storage-memory-mapped</code>; memory-synced removed in 16<sup>13</sup></td></tr>
<tr><td>What opening loads</td><td>the catalog (every sid, indexed values) and the retained log, into memory</td><td>lazy per collection; Premium (Pro Plus) meta optimizer keeps internal metadata in localStorage</td></tr>
<tr class="sc-matrix-group"><td colspan="3"><strong>Durability and recovery</strong></td></tr>
<tr><td>Write durability</td><td>✅ log batch first, then the record; <code>durable: true</code> fsyncs each file (node:fs)<sup>14</sup></td><td>⚠️ the storage's job; contract: each document atomic, no batch transaction</td></tr>
<tr><td>Crash recovery on reopen</td><td>✅ replays the log's unsealed tail; a torn newest batch is dropped</td><td>⚠️ the storage engine's own (IndexedDB, SQLite transactions); no replay in the core</td></tr>
<tr><td>Exclusive open</td><td>✅ Web Locks or <code>lock.json</code> (a lease); <code>'fail'</code> → <code>ALX_ERR_LOCKED</code>, <code>'wait'</code>, <code>false</code><sup>15</sup></td><td>⚠️ no lock: tabs and processes share a store (<code>multiInstance</code>); single-process storages unguarded</td></tr>
<tr><td>Integrity check and repair</td><td>✅ cold reads re-verified against the chain, torn files too (<code>ALX_ERR_INTEGRITY</code>); <code>repair(sid)</code> replays the log<sup>16</sup></td><td>❌ none; attachment digests serve change detection only</td></tr>
<tr><td>Quota and eviction handling</td><td>✅ <code>db.quota()</code> (<code>{ usage, quota }</code>: the engine's own <code>estimate()</code> — the Storage API's for IndexedDB, a file system's free space for the files engine, the texts and blobs held for memory, the pages and the file's disk for SQLite; <code>null</code> where the medium says nothing, MongoDB) and <code>db.persist()</code>; a log append the medium refuses for want of room is <code>ALX_ERR_QUOTA</code> (the platform's error as <code>cause</code>, SQLite's <code>SQLITE_FULL</code> and a cause's quota seen too), a record file it refuses <code>ALX_ERR_UNPERSISTED { quota: true }</code></td><td>❌ none in the core; the storage's <code>QuotaExceededError</code> reaches the caller</td></tr>
<tr class="sc-matrix-group"><td colspan="3"><strong>Data on disk</strong></td></tr>
<tr><td>On-disk format</td><td>✅ the files engine: plain JSON files (<code>data/&lt;sid&gt;.json</code>, log journals and segments, chain blocks, keys); a native engine: its own stores keyed by the database's path — object stores, tables, collections — the record as JSON, the log a row per entry</td><td>⚠️ per storage: JSON documents with <code>_rev</code>, <code>_meta</code> (Dexie, localStorage, SQLite, MongoDB); Premium formats undocumented</td></tr>
<tr><td>Files written per change</td><td>the files engine: one log line per group of appends and one record file per changed record (a chain block and its tail as kv puts of the same write set); a native engine: two transactions per write — the log group and the landing — however many records the batch holds</td><td>one document row per write, plus the storage's index entries</td></tr>
<tr><td>Compression</td><td>✅ attachments: <code>attachments({ compression: 'gzip' | 'deflate' })</code> through CompressionStream, the encoding on the register; records themselves are not compressed (the engines' own)</td><td>✅ <code>key-compression</code> wrapper (schema-derived short keys); <code>attachments-compression</code> (gzip/deflate)</td></tr>
<tr><td>In-memory document cache</td><td>✅ <code>cache: { max: 5000 }</code> entries; a live <code>Document</code> pins its own (WeakRef)</td><td>✅ <code>DocumentCache</code> per collection: RxDocuments by revision, held by WeakRef</td></tr>
<tr><td>Attachments / binary data</td><td>✅ <code>@alexify/syncom/attachments</code>: <code>db.attachments.put/get/has/list/remove</code> — the bytes in the engine's <code>blobs</code> store under their SHA-256 (every engine; sealed at rest) or in a store of their own under any engine (<code>blobsEngine(engine, store)</code>; <code>s3Blobs()</code> keeps them in an S3 bucket through the application's AWS SDK client), the name a register on the record that replicates like any field</td><td>✅ <code>attachments</code> plugin: Blobs per document, <code>putAttachment()</code>, <code>getData()</code><sup>17</sup></td></tr>
<tr><td>Local (non-replicated) documents</td><td>✅ <code>@alexify/syncom/local</code>: <code>db.local</code> and <code>collection.local</code> — <code>get</code>, <code>set</code>, <code>delete</code>, <code>list</code>, <code>observe</code>; never an op, never replicated, no schema</td><td>✅ <code>local-documents</code>: <code>insertLocal()</code>, <code>getLocal$()</code>; not replicated, no schema</td></tr>
<tr><td>Tombstone cleanup</td><td>✅ <code>cleanup(db, { minimumDeletedTime, runEach, awaitSync })</code> (<code>@alexify/syncom/cleanup</code>): an old tombstone folded whole into the <code>tombstones</code> kv namespace in one write set with its file's removal, once every enabled node acknowledged the delete — the meta stays, a late op is still moot, a catalog rebuild reads it; <code>run({ drop: true })</code> takes the entry and the row too</td><td>✅ <code>cleanup</code> plugin: purges tombstones after 31 days, once replications are in sync</td></tr>
<tr><td>Delete a whole database</td><td>✅ <code>db.drop()</code>; <code>dropDatabase(path, { engine })</code> for a closed one, held by the lock; <code>engine.remove(path)</code> and <code>engine.destroy()</code> underneath</td><td>✅ <code>db.remove()</code>, <code>removeRxDatabase(name, storage)</code>, <code>collection.remove()</code></td></tr>
<tr class="sc-matrix-group"><td colspan="3"><strong>Moving data</strong></td></tr>
<tr><td>Migrate between backends</td><td>✅ <code>migrateStorage({ from, to, path })</code> (<code>@alexify/syncom/dump</code>): <code>copyEngine</code> — the same node on the new engine, its log and identity too — or <code>mode: 'merge'</code> into a new node</td><td>✅ <code>migrateStorage()</code> (free): moves live documents batch by batch into a new database<sup>18</sup></td></tr>
<tr><td>Backup to files</td><td>⚠️ a dump written to a file is the backup and <code>importJSON()</code> restores it (what RxDB's backup lacks); no live backup writer — follow the <code>transaction</code> event and export the changed records; attachments saved by digest, the new ones alone<sup>19</sup></td><td>⚠️ <code>backup</code> plugin: Node only, one-time or live, a <code>document.json</code> per document; no restore</td></tr>
<tr><td>JSON export / import</td><td>✅ <code>exportJSON()</code> / <code>importJSON()</code> (<code>@alexify/syncom/dump</code>): records with meta, tombstones too; a dump of an older schema version is read through the migrations; <code>merge</code> or <code>insert</code>; the attachments' bytes beside it (<code>exportBlobs()</code>)</td><td>✅ <code>json-dump</code>: <code>exportJSON()</code> / <code>importJSON()</code>, schema-hash checked, attachments optional<sup>20</sup></td></tr>
</tbody>
</table>

</div>

### Data model and writes

<div class="sc-matrix sc-matrix-duel">

<table>
<thead>
<tr>
<th>Feature</th>
<th><a href="https://github.com/Alexis-Technologies/syncom">syncom</a><br><sub>sync engine</sub></th>
<th><a href="https://github.com/pubkey/rxdb">RxDB</a><br><sub>local-first database</sub></th>
</tr>
</thead>
<tbody>
<tr class="sc-matrix-group"><td colspan="3"><strong>Documents and collections</strong></td></tr>
<tr><td>Data model</td><td>JSON records addressed by sid; collections optional (<code>$type</code>)</td><td>JSON documents; every collection has a JSON Schema</td></tr>
<tr><td>Records without a schema</td><td>✅ no schema needed; <code>{}</code> is a bare collection</td><td>⚠️ schema required; an open <code>type: 'object'</code> sub-field, RxState or local docs</td></tr>
<tr><td>Collection names</td><td>✅ any non-empty string the storage does not answer to (<code>get</code>, <code>close</code>… refused at <code>createDatabase()</code>)</td><td>✅ never shadows database members; regex checked in dev-mode</td></tr>
<tr><td>Field names</td><td>✅ any JSON key; <code>__proto__</code> ignored, <code>$type</code> reserved</td><td>⚠️ letters, digits, <code>_</code>; no leading <code>_</code>; no RxDocument member names</td></tr>
<tr class="sc-matrix-group"><td colspan="3"><strong>Identity</strong></td></tr>
<tr><td>Primary key</td><td>✅ the record's sid, outside the data; the validator sees it under <code>sidField</code></td><td>✅ a top-level string field named by <code>primaryKey</code> (<code>_id</code> allowed)</td></tr>
<tr><td>Composite primary key</td><td>✅ <code>sid: { fields, separator }</code> derives the sid on insert, the fields kept; <code>sidField</code> for one field, left out of the data</td><td>✅ <code>primaryKey: { key, fields, separator }</code>, filled on insert</td></tr>
<tr><td>Id generation</td><td>✅ <code>getSid</code>: UUID by default; sync or async generator of your own</td><td>❌ the caller supplies the key; a composite key is derived</td></tr>
<tr><td>Id format rules</td><td>✅ <code>[A-Za-z0-9_@-][A-Za-z0-9._@-]{0,127}</code>, checked on every write and peer op</td><td>⚠️ string with <code>maxLength</code>; values checked only by a validator and dev-mode<sup>21</sup></td></tr>
<tr><td>Immutable fields</td><td>⚠️ only <code>$type</code> (the collection) and the sid</td><td>⚠️ <code>final: true</code>; the primary key is final — enforced in dev-mode only<sup>22</sup></td></tr>
<tr class="sc-matrix-group"><td colspan="3"><strong>Schema and validation</strong></td></tr>
<tr><td>Schema format</td><td>✅ none of its own: a Standard Schema, a function, or <code>validator.compile()</code></td><td>✅ JSON Schema (draft-04 subset) plus <code>primaryKey</code>, <code>indexes</code>, <code>final</code>, <code>ref</code></td></tr>
<tr><td>Validators</td><td>✅ whatever you inject: metaschema, zod, valibot, arktype, ajv, TypeBox; none bundled</td><td>✅ <code>validate-ajv</code>, <code>validate-z-schema</code>; <code>validate-is-my-json-valid</code> unsupported<sup>23</sup></td></tr>
<tr><td>Validation on by default</td><td>✅ on for every entity with a <code>schema</code>; <code>validate: false</code> opts out</td><td>⚠️ off until the storage is wrapped; dev-mode refuses to start without it<sup>24</sup></td></tr>
<tr><td>Validator can transform data</td><td>✅ its value is written: defaults, aliases, stripped keys, decoders</td><td>❌ validators return errors only; the data is written as given</td></tr>
<tr><td>Validate without writing</td><td>✅ <code>storage.check(entity, data)</code> returns the validated value</td><td>⚠️ <code>getValidator(schema)</code> from the validate plugin; no collection method</td></tr>
<tr><td>TypeScript types of the data</td><td>✅ from the entity's Standard Schema (<code>~standard.types</code>: zod, valibot, arktype), or a <code>Schema&lt;{ Post: Post }&gt;</code> annotation</td><td>✅ <code>ExtractDocumentTypeFromTypedRxJsonSchema</code> from an <code>as const</code> schema; typed collections</td></tr>
<tr><td>Default values</td><td>✅ from the validator (metaschema <code>default</code>, zod <code>.default()</code>), folded into the op</td><td>⚠️ <code>default</code> on top-level fields, filled by insert and upsert</td></tr>
<tr><td>Required fields</td><td>✅ as the validator declares them</td><td>✅ JSON Schema <code>required</code>; the primary key always</td></tr>
<tr><td>Nested objects</td><td>✅ a nested object is one register; a field by path (<code>profile/city</code>) merges on its own, each of any kind</td><td>✅ nested schemas; dotted paths in update operators and queries</td></tr>
<tr class="sc-matrix-group"><td colspan="3"><strong>Schema versions and migration</strong></td></tr>
<tr><td>Schema versions</td><td>✅ <code>schema.version</code> on every op (<code>v</code>) and record (<code>meta.v</code>); snapshot hash</td><td>✅ <code>version</code> per collection; a changed schema without a bump throws <code>DB6</code></td></tr>
<tr><td>Migrating stored data</td><td>✅ lens on read (migrations, then the validator); the first local write to an old record migrates it, writing only the fields the lens changed; <code>migrate()</code> does the rest, idempotent</td><td>✅ <code>migrationStrategies</code> per version, at open; returning <code>null</code> drops a document</td></tr>
<tr><td>Old data before migrating</td><td>✅ read through the lens; a write allowed, which migrates the record to the new shape first</td><td>❌ invisible until migrated; writes throw <code>COL25</code></td></tr>
<tr><td>A peer on another schema version</td><td>✅ the op carries <code>v</code>; lens for older, <code>ahead: 'apply' | 'hold'</code> for newer</td><td>⚠️ no version on documents; run the same migration on server and clients</td></tr>
<tr class="sc-matrix-group"><td colspan="3"><strong>Writes</strong></td></tr>
<tr><td>Bulk writes</td><td>✅ <code>bulkInsert</code>, <code>bulkUpsert</code>, <code>bulkRemove</code> on a collection: one transaction, <code>{ success, error }</code> with the index, sid and error of every record refused</td><td>✅ <code>bulkInsert</code>, <code>bulkUpsert</code>, <code>bulkRemove</code> with per-document success and error lists</td></tr>
<tr><td>Upsert</td><td>✅ <code>set(sid, data)</code> replaces the record wholesale; <code>Collection.set()</code></td><td>✅ <code>upsert()</code>, <code>bulkUpsert()</code>, <code>incrementalUpsert()</code></td></tr>
<tr><td>Insert only if absent</td><td>✅ <code>insertIfAbsent(data)</code> hands the live record back; <code>insert()</code> of a taken sid is <code>ALX_ERR_EXISTS</code>, decided inside the queue</td><td>✅ <code>insertIfNotExists()</code> returns the existing document; <code>insert()</code> throws 409</td></tr>
<tr><td>Update some fields</td><td>✅ <code>update(sid, delta)</code>; <code>record.field = v</code> then <code>save()</code></td><td>✅ <code>patch()</code>, <code>incrementalPatch()</code></td></tr>
<tr><td>Remove one field</td><td>✅ <code>unset(sid, fields)</code>: an <code>unset</code> op, a tombstone an older concurrent <code>set</code> loses to</td><td>✅ <code>patch({ field: undefined })</code>, <code>$unset</code></td></tr>
<tr><td>Update by function</td><td>✅ <code>modify(sid, fn)</code> over a copy inside the write queue, written as one transaction; two calls on one record compose</td><td>✅ <code>modify(fn)</code>; <code>incrementalModify(fn)</code> re-runs on the latest state</td></tr>
<tr><td>Update operators</td><td>✅ <code>$set</code>, <code>$unset</code>, <code>$inc</code>, <code>$addToSet</code>, <code>$pull</code>, <code>$push</code>, <code>$pop</code>, <code>$min</code>, <code>$max</code>, <code>$rename</code> — each expanded into the op of its field's kind (<code>$inc</code> a counter, <code>$addToSet</code> a set), as one transaction</td><td>✅ <code>update</code> plugin (mingo): <code>$set</code>, <code>$inc</code>, <code>$push</code>, <code>$addToSet</code>, <code>$pullAll</code>, <code>$min</code>…</td></tr>
<tr><td>Update or delete by query</td><td>✅ <code>select(query).update()</code>, <code>.modify()</code>, <code>.delete()</code>: every match as one transaction, <code>{ matched, written }</code></td><td>✅ <code>find().update()</code>, <code>.patch()</code>, <code>.modify()</code>, <code>.remove()</code></td></tr>
<tr><td>Compare-and-swap</td><td>✅ <code>swap(sid, changes, prev)</code> compares field values inside the write queue</td><td>✅ every non-incremental write checks <code>_rev</code>; a stale one throws 409 <code>CONFLICT</code></td></tr>
<tr><td>Concurrent writes on one node</td><td>✅ one mutation queue; no local conflict errors</td><td>⚠️ a stale <code>patch</code>/<code>modify</code>/<code>update</code> throws 409; the <code>incremental*</code> methods retry</td></tr>
<tr><td>Multi-record transactions</td><td>✅ <code>transact(fn)</code>: several writes over several records, one log append, all or none</td><td>❌ none; one document write is the atomic unit</td></tr>
<tr><td>Change and delete in one write</td><td>✅ <code>delete(sid, { data })</code>: the tombstone carries the fields, one op; a cursor's <code>delete({ data })</code> too</td><td>✅ set <code>_deleted: true</code> inside <code>modify()</code> or <code>update()</code></td></tr>
<tr class="sc-matrix-group"><td colspan="3"><strong>Counters, sets and lists</strong></td></tr>
<tr><td>Counters that converge</td><td>✅ <code>inc()</code>: one running sum per origin<sup>25</sup></td><td>⚠️ <code>$inc</code> is local; it converges only under the <code>crdt</code> plugin</td></tr>
<tr><td>Sets</td><td>✅ <code>add()</code>/<code>remove()</code>: observed-remove set, read sorted</td><td>⚠️ <code>$addToSet</code>/<code>$pullAll</code>; <code>crdt</code> replays them in creator order, not observed-remove</td></tr>
<tr><td>Ordered lists that merge</td><td>✅ list fields: <code>splice()</code>, <code>setAt()</code>, <code>move()</code> (Fugue; a concurrent move lands once)</td><td>⚠️ <code>crdt</code> plugin replays <code>$push</code>; no positional insert</td></tr>
<tr><td>Collaborative text</td><td>✅ text fields: <code>splice()</code>/<code>updateText()</code> merge by position (Fugue); marks, cursors</td><td>❌ none</td></tr>
<tr class="sc-matrix-group"><td colspan="3"><strong>Merge model</strong></td></tr>
<tr><td>Conflict-free model</td><td>✅ built into every write: register, counter or OR-set per field</td><td>⚠️ opt-in <code>crdt</code> plugin per schema; otherwise a conflict handler</td></tr>
<tr><td>Concurrent edits to different fields</td><td>✅ both kept: last writer wins per field, and a path (<code>profile/city</code>) is a field of its own</td><td>⚠️ the default handler keeps the master's whole document; merging needs a handler or <code>crdt</code></td></tr>
<tr><td>Who wins a concurrent overwrite</td><td>the later stamp <code>(ts, origin)</code>; a node's clock never falls behind what it saw</td><td><code>crdt</code>: op position, then storage-token order, not time; otherwise the master</td></tr>
<tr><td>Where the merge history lives</td><td>✅ op log beside the records, with retention; records keep per-field stamps</td><td>⚠️ <code>crdt</code>: every op stored inside the document, never compacted<sup>26</sup></td></tr>
<tr><td>Writes that bypass the merge model</td><td>✅ none: every write is an op; mixing field kinds throws <code>ALX_ERR_FIELD_KIND</code></td><td>⚠️ <code>modify()</code> is refused, but <code>upsert()</code>/<code>incrementalUpsert()</code> replace the op history<sup>27</sup></td></tr>
<tr><td>Conditional operations</td><td>⚠️ <code>update(sid, delta, { ifMatch: query })</code> is checked inside the write queue on this node; from a peer the op model merges — nothing is re-evaluated on replay</td><td>✅ <code>crdt</code>: <code>selector</code> with <code>ifMatch</code>/<code>ifNotMatch</code>, re-evaluated on every replay</td></tr>
<tr><td>Delta helpers</td><td>✅ <code>diff</code>, <code>merge</code>, <code>apply</code>: pure functions; numbers add, arrays union<sup>28</sup></td><td>❌ none; <code>mergeCRDTFields</code> merges the plugin's own field only</td></tr>
<tr class="sc-matrix-group"><td colspan="3"><strong>Revisions, deletes and document objects</strong></td></tr>
<tr><td>Per-record metadata</td><td><code>meta</code>: per-field <code>[ts, origin]</code>, reset stamp, tombstone, counters, sets, <code>v</code></td><td><code>_rev</code> (height-token, local), <code>_meta.lwt</code>, <code>_deleted</code>, <code>_attachments</code></td></tr>
<tr><td>Delete</td><td>✅ tombstone with empty data; it wins over every edit of a field, and only a newer whole-record write revives the record</td><td>✅ <code>_deleted: true</code> with the full data until <code>cleanup</code>; re-insert revives</td></tr>
<tr><td>Document objects</td><td>✅ <code>document(sid)</code>: one live, editable <code>Document</code> per sid, refreshed on any change</td><td>✅ <code>RxDocument</code>: read-only snapshot per revision; <code>getLatest()</code>, <code>$</code></td></tr>
<tr><td>Same object for the same record</td><td>✅ one <code>Document</code> per sid while referenced (WeakRef); <code>get()</code> returns new copies</td><td>✅ one <code>RxDocument</code> per revision while referenced (WeakRef cache)</td></tr>
<tr><td>Editing returned data</td><td>✅ JSON copies in and out; editing them changes nothing</td><td>⚠️ deep-frozen in dev-mode only; production <code>toJSON()</code> shares nested objects<sup>29</sup></td></tr>
<tr class="sc-matrix-group"><td colspan="3"><strong>Relations and higher-level APIs</strong></td></tr>
<tr><td>ORM methods</td><td>✅ <code>methods</code> on every <code>Document</code> (bound, non-enumerable), <code>statics</code> on the collection (bound, non-enumerable; a name of a collection member is refused)</td><td>✅ <code>statics</code>, <code>methods</code>, <code>attachments</code> per collection</td></tr>
<tr><td>References between records</td><td>✅ <code>refs: { author: 'Author', tags: ['Tag'] }</code>, or a metaschema relation; a <code>Document</code> reads a <code>Reference</code> (<code>document()</code>), a cursor <code>populate()</code>s</td><td>✅ schema <code>ref</code> with <code>populate()</code> or the <code>field_</code> getter; one or many</td></tr>
<tr><td>Persistent app state</td><td>✅ <code>createState(db, name)</code> (<code>@alexify/syncom/state</code>): by path, <code>set(path, value | fn)</code>, <code>observe()</code>, over a record (replicated) or a local document (<code>{ local: true }</code>)</td><td>✅ <code>state</code> plugin (RxState): schemaless JSON, modifier writes, replicable</td></tr>
<tr><td>Derived collections</td><td>✅ <code>createPipeline(db, { name, source, handler })</code>: every turn of the source handled in one transaction, at least once and never skipped — checkpointed after the transaction, replayed from the log on reopen; a failing handler stops the pipeline before the turn (<code>ALX_ERR_PIPELINE_FAILED</code>); reads are never held up (<code>awaitBeforeReads</code> refused by design)</td><td>✅ <code>pipeline</code> plugin: leader-run handler, checkpointed, blocks the destination</td></tr>
<tr><td>Stored procedures</td><td>⚠️ <code>@alexify/syncom/contracts</code>: arrow functions stored in the chain, run by <code>new Function</code><sup>30</sup></td><td>❌ none</td></tr>
</tbody>
</table>

</div>

### Queries and reactivity

<div class="sc-matrix sc-matrix-duel">

<table>
<thead>
<tr>
<th>Feature</th>
<th><a href="https://github.com/Alexis-Technologies/syncom">syncom</a><br><sub>sync engine</sub></th>
<th><a href="https://github.com/pubkey/rxdb">RxDB</a><br><sub>local-first database</sub></th>
</tr>
</thead>
<tbody>
<tr class="sc-matrix-group"><td colspan="3"><strong>Query language and operators</strong></td></tr>
<tr><td>Query language</td><td>✅ Mango-shaped selector: <code>collection.select(query)</code>, then cursor builders</td><td>✅ Mango query <code>{ selector, sort, skip, limit, index }</code>, matched by mingo</td></tr>
<tr><td>MongoDB driver syntax</td><td>✅ <code>@alexify/syncom/mql</code>: <code>insertOne</code>, <code>find().toArray()</code>, <code>updateMany</code>, <code>bulkWrite</code>, <code>aggregate</code> on every collection</td><td>⚠️ Mango selectors in <code>find()</code>; <code>$set</code>/<code>$inc</code> via the <code>update</code> plugin; no driver methods</td></tr>
<tr><td>Chained query builder</td><td>⚠️ cursor chains <code>order()</code>, <code>desc()</code>, <code>limit()</code>, <code>offset()</code>, <code>filter()</code>, <code>projection()</code>; the predicate is JSON only</td><td>✅ <code>query-builder</code> plugin: <code>where('f').gt(5).sort('-f').limit(n)</code></td></tr>
<tr><td><code>$eq</code> <code>$ne</code> <code>$gt</code> <code>$gte</code> <code>$lt</code> <code>$lte</code></td><td>✅ all six; <code>$gt</code>…<code>$lte</code> hold only within one kind (number, string, boolean)</td><td>✅ all six (mingo)</td></tr>
<tr><td><code>$in</code> <code>$nin</code> <code>$all</code></td><td>✅ <code>$in</code>, <code>$nin</code>, <code>$all</code></td><td>⚠️ <code>$in</code>, <code>$nin</code>; no <code>$all</code> (an <code>$and</code> of equalities instead)</td></tr>
<tr><td><code>$exists</code> <code>$type</code></td><td>✅ <code>$exists</code> (<code>null</code> counts as present); <code>$type</code> (<code>null</code>, <code>boolean</code>, <code>number</code>, <code>string</code>, <code>array</code>, <code>object</code>)</td><td>✅ <code>$exists</code>; <code>$type</code> (<code>null</code>, <code>boolean</code>, <code>number</code>, <code>string</code>, <code>array</code>, <code>object</code>)</td></tr>
<tr><td><code>$elemMatch</code> <code>$size</code></td><td>✅ element match, <code>$elemMatch</code> (objects or scalars), <code>$size</code>, <code>$all</code></td><td>✅ element match, <code>$elemMatch</code> (objects or scalars), <code>$size</code></td></tr>
<tr><td><code>$regex</code> <code>$options</code></td><td>✅ <code>RegExp</code> or source string, <code>$options</code> flags; 1000 characters at most; <code>g</code>/<code>y</code> dropped</td><td>✅ string with <code>$options</code>; a <code>RegExp</code> instance is refused in dev-mode (QU16)<sup>31</sup></td></tr>
<tr><td><code>$and</code> <code>$or</code> <code>$nor</code> <code>$not</code></td><td>✅ <code>$and</code>, <code>$or</code>, <code>$nor</code>, and <code>$not</code> over a whole query; a field-level <code>$not</code> through <code>/mql</code></td><td>✅ <code>$and</code>, <code>$or</code>, <code>$nor</code>; <code>$not</code> on a field only</td></tr>
<tr><td><code>$mod</code></td><td>✅ <code>$mod: [divisor, remainder]</code></td><td>✅ <code>$mod: [divisor, remainder]</code></td></tr>
<tr><td>Arbitrary JS predicate</td><td>✅ <code>filter(fn)</code> over the loaded row, applied before <code>limit()</code></td><td>❌ no <code>$where</code> or <code>$expr</code>; filter the results in app code</td></tr>
<tr><td>Nested fields (dotted paths)</td><td>✅ in queries, <code>order()</code>, <code>projection()</code>, <code>index</code> and <code>search</code>; <code>items.0.n</code> reaches into arrays</td><td>✅ dot notation in selectors, <code>sort</code> (<code>tags.0</code>) and indexes</td></tr>
<tr><td>Malformed query detection</td><td>✅ unknown operator or bad argument: <code>TypeError</code> at <code>select()</code>; field names are not checked</td><td>⚠️ unknown operators throw; field names, <code>RegExp</code>, <code>undefined</code> and extra keys only in dev-mode</td></tr>
<tr><td>Typed queries and rows</td><td>✅ <code>MangoQuery&lt;R&gt;</code> names the record's fields, <code>sid</code> or a dotted path; rows are <code>QueryRow&lt;R&gt;</code></td><td>✅ <code>MangoQuery&lt;RxDocType&gt;</code> checks paths and values; results are typed <code>RxDocument</code>s</td></tr>
<tr><td>Immutable query objects</td><td>✅ every builder hands back a new cursor</td><td>✅ every builder returns a new <code>RxQuery</code></td></tr>
<tr><td>Test a document against a query</td><td>✅ <code>cursor.matches(doc)</code>; <code>matches(query)</code> of <code>@alexify/syncom/query</code> is the predicate alone</td><td>✅ <code>query.doesDocumentDataMatch(doc)</code></td></tr>
<tr class="sc-matrix-group"><td colspan="3"><strong>Reading results</strong></td></tr>
<tr><td>Sort</td><td>✅ <code>order()</code>/<code>desc()</code>: several keys, any field, dotted; stable</td><td>✅ <code>sort: [{ f: 'asc' | 'desc' }]</code>: several keys, nested; primary key appended</td></tr>
<tr><td>Sort served by an index</td><td>✅ a sort on a declared index's fields walks it, forward or backward, and stops at <code>offset + limit</code></td><td>✅ an ascending sort that matches the index walks it and stops at <code>skip + limit</code><sup>32</sup></td></tr>
<tr><td>Top-k for an unindexed order</td><td>✅ <code>TopK</code> keeps the best <code>offset + limit</code> rows as candidates stream by</td><td>⚠️ sorts every match, then slices</td></tr>
<tr><td>Skip and limit</td><td>✅ <code>offset(n)</code>, <code>limit(n)</code>; an unordered cursor stops reading at enough matches</td><td>✅ <code>skip</code>, <code>limit</code>; <code>findOne()</code> refuses a <code>limit</code> (QU6)</td></tr>
<tr><td>Streaming cursor / keyset paging</td><td>✅ <code>stream({ batch })</code> / <code>for await</code> read a batch at a time by keyset; <code>page()</code> → <code>{ rows, next }</code> and <code>after(next)</code> page the same way</td><td>❌ <code>exec()</code> returns the whole page; keyset paging by hand (<code>$gt</code> on the sort key)</td></tr>
<tr><td>Count queries</td><td>✅ <code>count(query)</code> for any query; from the catalog alone when every field is indexed</td><td>⚠️ a selector no index satisfies throws <code>QU14</code> on Dexie (every storage in dev-mode) unless <code>allowSlowCount: true</code></td></tr>
<tr><td>Find by id</td><td>✅ <code>get(sid)</code> (a copy), <code>document(sid)</code> (a live Document); <code>hasRecord(sid)</code>; a collection's <code>get</code> only its own</td><td>✅ <code>findOne(id)</code>: document cache first, then <code>findDocumentsById()</code></td></tr>
<tr><td>Find many by id</td><td>✅ <code>findBySids(sids)</code> → <code>Map</code> of the live records of the collection among <code>sids</code>, one read each; not live</td><td>✅ <code>findByIds(ids)</code> → <code>Map</code>, observable like any query</td></tr>
<tr><td>First match</td><td>✅ <code>cursor.one()</code> → the row or <code>null</code></td><td>✅ <code>findOne(query)</code>; <code>exec(true)</code> throws when nothing matches</td></tr>
<tr><td>Projection (select fields)</td><td>✅ <code>projection(fields)</code>; answered from the catalog when they are indexed</td><td>❌ always whole documents, by design; a <code>fields</code> key is QU11 in dev-mode</td></tr>
<tr><td>What a query returns</td><td>plain JSON copies <code>{ ...data, sid }</code>, the lens applied; new objects per <code>fetch()</code></td><td><code>RxDocument</code> instances, one per revision, shared across queries</td></tr>
<tr><td>Aggregation and group-by</td><td>⚠️ <code>distinct(field)</code>, <code>countBy(field)</code> (from the catalog alone where covered), <code>count()</code>; no sums, averages or group pipelines — compute over <code>stream()</code></td><td>❌ none, by design</td></tr>
<tr><td>Joins and cross-collection queries</td><td>⚠️ a cursor reads one collection; <code>populate(fields)</code> resolves its declared references on every row, one read per field per page</td><td>❌ one collection per query; <code>populate()</code> follows one ref</td></tr>
<tr><td>Query on encrypted data</td><td>✅ a query over a collection with <code>encrypted: true</code> records reads them whole at the key holder and matches, orders, windows and counts them with the rest; no index knows them (a full read of the sealed records per query), <code>$text</code> leaves them out</td><td>❌ encrypted fields cannot be queried; an <code>$eq</code> on one silently matches nothing</td></tr>
<tr class="sc-matrix-group"><td colspan="3"><strong>Indexes and planning</strong></td></tr>
<tr><td>Secondary indexes</td><td>✅ entity <code>index: ['field', …]</code>, or read off a metaschema schema</td><td>✅ schema <code>indexes: ['f', ['a', 'b']]</code></td></tr>
<tr><td>Index kind</td><td>✅ a sorted key per declared <code>index</code> entry: a prefix of equalities, then <code>$gt</code>…<code>$lte</code> bound the scan; <code>$in</code> narrows through the postings<sup>33</sup></td><td>✅ sorted keys: <code>$eq</code>, <code>$gt</code>…<code>$lte</code> and <code>$in</code> (min to max) bound the scan</td></tr>
<tr><td>Compound indexes</td><td>✅ <code>index: ['orgId', ['orgId', 'createdAt']]</code>: any key is a field list; an array-valued field is entered once per element</td><td>✅ any index is a field list; <code>_deleted</code> and the primary key are added</td></tr>
<tr><td>Array (multi-entry) indexes</td><td>✅ an indexed array is posted under each element</td><td>❌ refused in dev-mode (<code>SC36</code>); an RxPipeline into a mapping collection instead<sup>34</sup></td></tr>
<tr><td>Indexable values</td><td>✅ any JSON value, keyed canonically (object keys in any order)</td><td>⚠️ strings with <code>maxLength</code>, numbers with <code>minimum</code>/<code>maximum</code>/<code>multipleOf</code>, required booleans</td></tr>
<tr><td>Where indexes live</td><td>in memory (the catalog) on every engine, saved as kv (<code>index/catalog.json</code>) or as the engine's rows (memory, IndexedDB), caught up from the log on open</td><td>in the storage: IndexedDB indexes on Dexie (disk), sorted arrays on memory</td></tr>
<tr><td>Adding or changing an index</td><td>✅ edit <code>index</code>; the catalog rebuilds once at the next open</td><td>⚠️ a schema change: bump <code>version</code> and migrate, or <code>addCollections()</code> throws DB6</td></tr>
<tr><td>Query planner</td><td>✅ indexed equalities narrow the candidates before any record is read</td><td>✅ rates one key range per index, takes the best; <code>index</code> forces one</td></tr>
<tr><td>Several indexes in one query</td><td>✅ postings intersect over <code>$and</code>, union over an <code>$or</code> whose branches are all indexed</td><td>❌ one index per query; an <code>$or</code> scans a whole index</td></tr>
<tr><td>Index-only (covered) queries</td><td>✅ query, order and projection all indexed: answered from the catalog, no record read</td><td>⚠️ <code>count()</code> on an index-satisfied selector only; <code>find()</code> always reads documents</td></tr>
<tr><td>Plan inspection</td><td>✅ <code>cursor.explain()</code>: <code>scan</code>, <code>index</code>, <code>prefix</code>, <code>range</code>, <code>desc</code>, <code>sortedByIndex</code>, <code>covered</code>, <code>residual</code>, <code>uses</code></td><td>✅ <code>query.getPreparedQuery().queryPlan</code>: index, key range, <code>sortSatisfiedByIndex</code></td></tr>
<tr><td>Index advisor</td><td>✅ <code>indexAdvisor(db)</code> (<code>@alexify/syncom/inspect</code>, MIT): watches the plans at run time and suggests the keys the queries asked for and no index served</td><td>⚠️ Premium (Pro Plus): <code>findBestIndex()</code>, run at build time on test data</td></tr>
<tr><td>Query cache</td><td>✅ <code>QueryCache</code>: every <code>watch()</code> of one query shares a live run, a <code>fetch()</code> of it reads nothing; a hundred unobserved results kept by the catalog's generation</td><td>✅ <code>QueryCache</code>: equal queries share one <code>RxQuery</code>; about 100 unobserved ones kept</td></tr>
<tr><td>Unique constraints</td><td>✅ <code>unique</code> fields and composites; a local write is refused, a peer's clash is a <code>conflict</code> event</td><td>❌ primary key only</td></tr>
<tr class="sc-matrix-group"><td colspan="3"><strong>Search</strong></td></tr>
<tr><td>Full-text search</td><td>✅ <code>$text</code> with <code>createSearch()</code> (<code>@alexify/syncom/search</code>): trigram TF-IDF, typo-tolerant</td><td>⚠️ Premium (Pro): FlexSearch plugin, <code>addFulltextSearch()</code> then <code>flexSearch.find(text)</code></td></tr>
<tr><td>Text search inside a query</td><td>✅ <code>$text</code> combines with indexed equalities, <code>order()</code>, <code>limit()</code>, <code>count()</code>, <code>watch()</code></td><td>❌ <code>flexSearch.find()</code> is a separate call; no <code>$text</code> operator</td></tr>
<tr><td>Vector / similarity search</td><td>⚠️ <code>nearest(field, vector, k, { distance })</code> over the matches: cosine, euclidean, manhattan, dot or a function (<code>@alexify/syncom/search</code> exports them); no vector index</td><td>⚠️ <code>rxdb/plugins/vector</code>: four distance functions; nearest-neighbour search is app code</td></tr>
<tr class="sc-matrix-group"><td colspan="3"><strong>Reactivity</strong></td></tr>
<tr><td>Live queries</td><td>✅ <code>cursor.watch(listener)</code>: runs now, then after every change to the collection</td><td>✅ <code>query.$</code>: the current result on subscribe, then each new result</td></tr>
<tr><td>Live update without re-querying</td><td>✅ event-reduce over the catalog's action stream: the record that changed is read once, matched and placed; the cursor runs again only for a full window that lost a row, or <code>$text</code></td><td>✅ EventReduce derives the new result from the change events</td></tr>
<tr><td>Emits only when the result changed</td><td>✅ emitted only when a sid came, went or moved, or a row reads as another (the projection applied)</td><td>✅ an unchanged result is not emitted</td></tr>
<tr><td>Live count</td><td>✅ <code>watchCount(listener)</code>: the count moved by one per change, never counted again</td><td>✅ <code>count().$</code>, adjusted from each change event without a re-count</td></tr>
<tr><td>Collection change stream</td><td>✅ <code>collection.on('change' | 'insert' | 'update' | 'remove')</code> off the catalog's action stream; the database's <code>change</code> and <code>transaction</code> events</td><td>✅ <code>collection.$</code>, <code>insert$</code>, <code>update$</code>, <code>remove$</code>; <code>database.$</code></td></tr>
<tr><td>Document observable</td><td>✅ a live <code>Document</code> emits <code>update (data, delta)</code>, <code>null</code> once deleted</td><td>✅ <code>doc.$</code>, <code>doc.get$(path)</code> / <code>doc.field$</code>, <code>doc.deleted$</code></td></tr>
<tr><td>Reactivity primitive</td><td>✅ a store (<code>/store</code>): <code>subscribe</code> with Svelte's contract, <code>getSnapshot</code> stable for React</td><td>✅ RxJS observables (<code>$</code>); a <code>reactivity</code> factory turns them into signals or refs (<code>$$</code>)</td></tr>
<tr><td>Peer writes in live results</td><td>✅ a peer's ops and snapshot pages wake <code>watch()</code>; a batch is one run</td><td>✅ replicated writes go through the collection's event stream, so <code>$</code> updates</td></tr>
</tbody>
</table>

</div>

### Replication

<div class="sc-matrix sc-matrix-duel">

<table>
<thead>
<tr>
<th>Feature</th>
<th><a href="https://github.com/Alexis-Technologies/syncom">syncom</a><br><sub>sync engine</sub></th>
<th><a href="https://github.com/pubkey/rxdb">RxDB</a><br><sub>local-first database</sub></th>
</tr>
</thead>
<tbody>
<tr class="sc-matrix-group"><td colspan="3"><strong>Model and protocol</strong></td></tr>
<tr><td>Replication model</td><td>operation log; version vectors per origin and scope; pages of ops</td><td>document state: pull by checkpoint, push with <code>assumedMasterState</code> (fork and master)</td></tr>
<tr><td>What crosses the wire</td><td>ops as positional <code>packOps</code> arrays, signed; a <code>set</code> carries only its delta</td><td>whole documents with <code>_deleted</code>; a push row carries two whole states</td></tr>
<tr><td>Intermediate writes replicated</td><td>✅ every retained op travels, intermediate writes included</td><td>❌ latest state per document; intermediate writes collapse before a push</td></tr>
<tr><td>Protocol version check</td><td>✅ <code>PROTOCOL</code> 1 in <code>hello</code>; another version is refused with 400</td><td>❌ none in the protocol; checkpoint and payload are the backend's</td></tr>
<tr><td>Schema check at connect</td><td>✅ <code>hello</code> swaps <code>{ version, hash }</code>; same version, other hash emits <code>schema</code> drift</td><td>⚠️ RxServer only: schema version in the URL; older clients get 426 (<code>outdatedClient$</code>)<sup>35</sup></td></tr>
<tr><td>Sync with an existing backend</td><td>✅ <code>replicate(db, { collection, pull, push })</code> (<code>@alexify/syncom/connector</code>): a collection kept in step with any backend through two handlers — pulled documents land as this node's writes and reach its peers, the collection's turns go out with what the backend was assumed to hold, conflicts the backend wins unless <code>resolve</code> decides</td><td>✅ any backend: pull, push and stream handlers over your own database</td></tr>
<tr><td>Writing your own transport</td><td>✅ <code>SyncLink</code>: <code>call</code>, <code>subscribe</code> with <code>lastEventId</code>, <code>on</code>/<code>off</code>, <code>close</code>; optional <code>stream</code>/<code>createStream</code> (binary streams) and <code>send</code> (presence)</td><td>✅ <code>replicateRxCollection</code>: <code>pull.handler</code>, <code>push.handler</code>, <code>pull.stream$</code> with <code>RESYNC</code></td></tr>
<tr><td>Round trips to catch up</td><td><code>hello</code>, then one <code>push</code> per 500 ops, then one <code>changes</code> subscription</td><td>pulls until a short page; one push per 100 documents; a re-push per conflict</td></tr>
<tr><td>Collections in one connection</td><td>✅ one link carries every collection of the storage, filtered by scope</td><td>⚠️ one replication per collection, each with its own requests and stream</td></tr>
<tr><td>Sync state kept on the client</td><td>a cursor per peer, the version vector, the op log within retention</td><td>per replication: two checkpoints and the last master state of every document</td></tr>
<tr class="sc-matrix-group"><td colspan="3"><strong>Topology</strong></td></tr>
<tr><td>Topology</td><td>mesh: any node dials and hosts; hubs dial each other</td><td>a star of fork–master pairs; WebRTC peers pair up in a mesh</td></tr>
<tr><td>Peers without a central server</td><td>✅ any node hosts <code>unit()</code>; peers dial each other directly</td><td>⚠️ WebRTC only; each pair has a hash-chosen master and a fork<sup>36</sup></td></tr>
<tr><td>Multi-hop relay</td><td>✅ ops relayed hop by hop; the version vector drops what a node has</td><td>✅ through the local store: a second replication pushes what the first pulled</td></tr>
<tr><td>A browser serves data</td><td>✅ <code>unit()</code> on a wrpc <code>PeerHost</code> over a data channel</td><td>⚠️ only as the master of a WebRTC pair; other servers are Node</td></tr>
<tr><td>Scaling the server out</td><td>✅ hubs dial each other, or share one log on a broker (<code>sync.sharedLog</code>): read-only hubs over one writer, or hubs that all write (<code>writers: 'many'</code>); a client resumes on any hub of a shared log</td><td>⚠️ processes share one storage; branch servers replicate to a root<sup>37</sup></td></tr>
<tr class="sc-matrix-group"><td colspan="3"><strong>Peer-to-peer (WebRTC)</strong></td></tr>
<tr><td>Browser to browser (WebRTC)</td><td>✅ wrpc <code>WrpcPeer</code>/<code>PeerLink</code> and <code>PeerHost</code> (<code>@alexify/wrpc/webrtc</code>)</td><td>✅ <code>replication-webrtc</code> (simple-peer), free; tests re-enabled in 17.6.0</td></tr>
<tr><td>Signaling</td><td>✅ wrpc's <code>createSignalingUnit</code> on your hub, or a channel you negotiated</td><td>✅ self-hosted <code>ws</code> server, a public demo server (default), or Nostr relays<sup>38</sup></td></tr>
<tr><td>Peers in a room</td><td>one link per pair you add (<code>peer.join(room)</code> + <code>addNode</code>); ops relay any path</td><td>full mesh: one replication per pair, N(N−1)/2 in all, no cap</td></tr>
<tr><td>STUN / TURN servers</td><td>your <code>iceServers</code>; wrpc sets none</td><td>simple-peer's Google and Twilio STUN by default; no TURN</td></tr>
<tr class="sc-matrix-group"><td colspan="3"><strong>Transports and backends</strong></td></tr>
<tr><td>WebSocket</td><td>✅ a wrpc <code>WrpcClient</code> through <code>createWrpcLink</code> (<code>@alexify/syncom/wrpc</code>)</td><td>⚠️ <code>replication-websocket</code>: RxDB to RxDB, a Node server, no authentication<sup>39</sup></td></tr>
<tr><td>HTTP / Server-Sent Events</td><td>✅ the protocol over wrpc's Server-Sent Events transport (<code>ClientSseTransport</code>, by itself or behind the WebSocket in a fallback list: <code>GET …/events</code> down, <code>POST</code> up) — a bootstrap from the page itself, pushes, live updates; a thin client over plain HTTP reads <code>syncom/query</code>/<code>syncom/count</code> with its hello in the call</td><td>✅ your endpoints under <code>replicateRxCollection</code>; RxServer serves pull, push and SSE</td></tr>
<tr><td>GraphQL</td><td>✅ <code>@alexify/syncom/connector/graphql</code>: the application's pull and push queries posted over <code>fetch</code> or its own client, their answers read by its functions, its subscription client the stream — one adapter for every schema</td><td>✅ <code>replication-graphql</code>; live through graphql-ws; schema and query generators<sup>40</sup></td></tr>
<tr><td>CouchDB</td><td>✅ <code>@alexify/syncom/connector/couchdb</code>: <code>_changes</code> with the documents as the pull, a long poll from the checkpoint as the stream, <code>_bulk_docs</code> with the revisions last seen as the push, a conflict read back as the database holds it, a probe read back and written nothing, a sid CouchDB refuses that row's <code>{ sid, error }</code></td><td>✅ <code>replication-couchdb</code>: <code>_changes</code> long-poll, <code>_bulk_docs</code> with <code>_rev</code></td></tr>
<tr><td>Firestore</td><td>✅ <code>@alexify/syncom/connector/firestore</code>: the injected modular SDK — the server stamp and a tombstone the adapter's fields, one cursor <code>{ seconds, nanoseconds, sid }</code> after the checkpoint (the stamp whole: milliseconds skipped a commit's documents), a transaction per 500 rows whose own reads decide a conflict, <code>onSnapshot</code> the signal and its error <code>END</code></td><td>✅ <code>replication-firestore</code> (<code>firebase</code> peer); <code>pull.filter</code>; live via <code>onSnapshot</code><sup>41</sup></td></tr>
<tr><td>Supabase</td><td>✅ <code>@alexify/syncom/connector/supabase</code>: one table through the injected client — PostgREST with the modified column as the compare-and-set (the value the database stored kept for the next match, a trigger's included), a <code>(stamp, key)</code> cursor so a transaction's rows are never skipped at a page's edge, Realtime's <code>postgres_changes</code> the signal and the channel's error <code>END</code></td><td>✅ <code>replication-supabase</code>: PostgREST compare-and-set; Realtime for live rows</td></tr>
<tr><td>Appwrite</td><td>✅ <code>@alexify/syncom/connector/appwrite</code>: the injected <code>Databases</code>, <code>Query</code> and client — <code>$updatedAt</code> the position, a boolean attribute the tombstone, a read then a write the push (Appwrite has no compare-and-set: said), a 400 (a sid past 36 letters) that row's <code>{ sid, error }</code>, Realtime the signal; Node and the browser alike</td><td>⚠️ <code>replication-appwrite</code>: browser only; updates read then write, not atomic</td></tr>
<tr><td>MongoDB</td><td>✅ <code>@alexify/syncom/connector/mongodb</code>: one collection of the injected driver — <code>_rev</code>, <code>_deleted</code>, <code>_updated</code> the adapter's fields, a <code>(stamp, sid)</code> cursor, a change stream the signal and its error or close <code>END</code> — beside the engine and the hubs' shared log over the same driver</td><td>✅ <code>replication-mongodb</code> (Node): change streams; push in a transaction; replica set</td></tr>
<tr><td>NATS JetStream</td><td>✅ a wrpc broker's log — NATS JetStream, Redis Streams, Kafka, AMQP — as the hubs' shared log (<code>sync.sharedLog: broker.log</code>): every hub appends what it accepts, serves <code>changes</code> from it, a client resumes on any hub</td><td>✅ <code>replication-nats</code>: a subject per document; updates checked by sequence</td></tr>
<tr><td>Google Drive</td><td>✅ <code>@alexify/syncom/connector/gdrive</code>: one JSON file of the collection in the application data folder through an injected <code>fetch</code> — the oldest by <code>createdTime</code>, the ETag the compare-and-set (a 412 read again; no ETag a refusal, never an unconditional write), a create listed again so two devices' first pushes end in one file, a probe of the ETag the stream; no lock file</td><td>⚠️ <code>replication-google-drive</code>, beta: JSON files and a lock file in the user's Drive</td></tr>
<tr><td>Microsoft OneDrive</td><td>✅ <code>@alexify/syncom/connector/onedrive</code>: the same file over Microsoft Graph — <code>root:/&lt;path&gt;</code> for the eTag, <code>PUT …:/content</code> under <code>If-Match</code>, or under <code>conflictBehavior=fail</code> where no file is known (a 409 another device's, read and judged)</td><td>⚠️ <code>replication-microsoft-onedrive</code>, beta: the same file-and-lock scheme over Graph</td></tr>
<tr class="sc-matrix-group"><td colspan="3"><strong>Conflicts and clocks</strong></td></tr>
<tr><td>Conflict detection</td><td>— no compare step: every op merges by its field's kind</td><td>✅ the master compares <code>assumedMasterState</code> with its own (<code>isEqual</code>, deep-equal)</td></tr>
<tr><td>Conflict resolution</td><td>built in: per-field LWW by <code>(ts, origin)</code>, per-origin counter sums, OR-sets</td><td><code>conflictHandler.resolve</code> on the client; the default keeps the master's document<sup>42</sup></td></tr>
<tr><td>Custom merge logic</td><td>❌ none: the rules are fixed — a merge rule is a kind plugin on every node; <code>beforeApply</code> skips an op, a host's <code>authorizeWrite</code> refuses one</td><td>✅ any function per collection; the <code>crdt</code> plugin brings its own</td></tr>
<tr><td>Where conflicts are settled</td><td>on every node, by the same deterministic rules</td><td>on the client (fork); the server only detects</td></tr>
<tr><td>Conflicts reported</td><td>✅ <code>conflict</code> of kind <code>unique</code> (a key shared by two records) and kind <code>register</code> (a peer's field write stamped below the one held: the op, the winner, the loser)</td><td>✅ <code>conflict$</code>: each conflict the server reported, with the handler's output</td></tr>
<tr><td>Atomic compare on the server</td><td>— nothing to compare: ops commute</td><td>⚠️ per plugin: atomic on RxDB storages, CouchDB, Supabase, MongoDB; not Firestore, Appwrite</td></tr>
<tr><td>Causality tracking</td><td>version vectors for delivery; per-field stamps; no causal context per record</td><td>none across replicas: a compare-and-set against the master's last state</td></tr>
<tr><td>Role of peer clocks</td><td>decide concurrent register writes; a clock never falls behind what it saw</td><td>unused by the protocol; backend checkpoints and LWW handlers bring their own</td></tr>
<tr class="sc-matrix-group"><td colspan="3"><strong>Delivery</strong></td></tr>
<tr><td>Realtime stream</td><td>✅ built in: the host's <code>changes</code> subscription pushes ops as they land</td><td>✅ <code>pull.stream$</code>, yours or a plugin's; <code>RESYNC</code> when events may be missed</td></tr>
<tr><td>Resume after a disconnect</td><td>✅ the link resumes the subscription from its last event id; push by vector</td><td>✅ a checkpoint pull (<code>RESYNC</code>) after each reconnect; the stream is not resumed</td></tr>
<tr><td>Resume after an app restart</td><td>✅ cursor, remote identity and vector are on disk; no bootstrap</td><td>✅ checkpoints stored per <code>replicationIdentifier</code>; a new state with the same id continues</td></tr>
<tr><td>Reconnect and backoff</td><td>✅ the link's: wrpc reconnects with backoff and a heartbeat; syncom greets again</td><td>⚠️ each plugin's own; a custom <code>stream$</code> must reconnect and emit <code>RESYNC</code></td></tr>
<tr><td>Failed requests</td><td>✅ a failed push leaves the peer <code>behind</code>, caught up later; backoff 1 s to 60 s</td><td>✅ each pull or push error goes to <code>error$</code>, retried after <code>retryTime</code> (5 s), forever</td></tr>
<tr><td>Duplicate and out-of-order delivery</td><td>✅ duplicates dropped by the vector; an op ahead of its stream dropped as a gap</td><td>✅ states, not ops: pages ordered by checkpoint, repeats harmless</td></tr>
<tr><td>Offline writes</td><td>✅ own ops kept until the registered nodes hold them; pushed when a peer is back<sup>43</sup></td><td>✅ local writes; on reconnect the latest state of each changed document is pushed</td></tr>
<tr><td>Bootstrap a new replica</td><td>✅ replays the host's log, or past its retention a streamed snapshot</td><td>✅ a checkpoint iteration from scratch over the backend's current documents</td></tr>
<tr><td>Back after a long outage</td><td>✅ a snapshot of its scopes once the host's log no longer covers it</td><td>✅ the same checkpoint pull; the backend must keep soft-deleted documents</td></tr>
<tr><td>Batch and page sizes</td><td><code>pageSize</code> 500 ops per push and per page; 500 records per snapshot page</td><td><code>pull.batchSize</code>, <code>push.batchSize</code>, 100 each; plugin defaults differ</td></tr>
<tr><td>Memory bounds</td><td>✅ per-peer outbox capped (<code>maxOutbox</code> 10 000); pages applied one at a time</td><td>⚠️ no explicit caps; four push batches in flight; queued changes coalesce per document</td></tr>
<tr class="sc-matrix-group"><td colspan="3"><strong>Partial replication</strong></td></tr>
<tr><td>Partial replication</td><td>✅ per-record scopes; the host bounds a peer's reads and writes by the record's scope</td><td>⚠️ one replication per scope, filtered by your backend; RxServer <code>queryModifier</code></td></tr>
<tr><td>Scoped realtime stream</td><td>✅ one subscription serves the granted scopes; other scopes' ops are skipped</td><td>⚠️ one stream per replication, scoped by your backend</td></tr>
<tr><td>Access lost after sync</td><td>✅ <code>sync.revoke(node, scopes)</code>: the peer's live feeds end, <code>syncom/revoke</code> reaches it, its next hello grants less; the peer forgets the records of those scopes (<code>forget(sid)</code>, no op) unless <code>onRevoke</code> decides otherwise. Revocations are durable (on the medium once the promise resolves) and shared (said to every hub of a shared log until it is heard), and stand until <code>sync.unrevoke(node, scopes)</code>; a session goes with its socket, so every live one is one a revoke reaches (<code>sync.sessions()</code>)</td><td>❌ no signal: the client keeps its copy; RxServer then refuses its pushes</td></tr>
<tr><td>Pull-only or push-only</td><td>✅ <code>addNode({ direction: 'pull' | 'push' | 'both' })</code>: a pull-only link subscribes alone (nothing of the node goes out, retention does not wait for the peer), a push-only link pushes alone; the host's <code>unit({ allow })</code> serves push, snapshot and changes each on or off</td><td>✅ omit <code>push</code> or <code>pull</code>; pull-only stores no per-document meta</td></tr>
<tr class="sc-matrix-group"><td colspan="3"><strong>Deletes and attachments</strong></td></tr>
<tr><td>Deletes over replication</td><td>✅ a <code>delete</code> op leaves a tombstone on every node; a <code>purge</code> op erases</td><td>✅ <code>_deleted: true</code> with the whole document; the backend must keep it</td></tr>
<tr><td>Attachments over replication</td><td>⚠️ the register replicates with the record; the bytes go up with a push (<code>syncom/blobPut</code>, a hub uploading on what it receives) and come down from a peer that holds them when a node reads the attachment (<code>syncom/blob</code>) — as a binary stream in 64 KiB chunks where the transport carries one, base64 only over a text link — checked by digest both ways, never sent down ahead of a read</td><td>⚠️ in the protocol; only Google Drive and OneDrive carry them intact<sup>44</sup></td></tr>
<tr class="sc-matrix-group"><td colspan="3"><strong>Control and observability</strong></td></tr>
<tr><td>Start, pause, stop</td><td>✅ <code>sync.start()</code>/<code>stop()</code> for all peers; <code>enableNode(url, false)</code> per peer</td><td>✅ per replication <code>start()</code>, <code>pause()</code>, <code>cancel()</code>, <code>remove()</code>; <code>live: false</code> runs once</td></tr>
<tr><td>Waiting until in sync</td><td>✅ <code>awaitInitialReplication()</code>, <code>awaitInSync()</code>, <code>awaitDocumentPushed(sid)</code> — the host's feed says when it is read to its end (an idle page), <code>peers()[i].caughtUp</code></td><td>✅ <code>awaitInitialReplication()</code>, <code>awaitInSync()</code>, <code>awaitDocumentPushed(doc)</code></td></tr>
<tr><td>Forcing a re-sync</td><td>✅ <code>sync()</code> pushes what peers lack; <code>enableNode</code> off and on greets again</td><td>✅ <code>reSync()</code> runs a checkpoint pull; <code>emitEvent()</code> feeds the stream by hand</td></tr>
<tr><td>Replication status and events</td><td>✅ <code>peers()</code>: connected, cursor, pending, behind, stuck, lastError; <code>hosted()</code>; events</td><td>✅ <code>received$</code>, <code>sent$</code>, <code>error$</code>, <code>active$</code>, <code>canceled$</code>, <code>conflict$</code> per replication</td></tr>
<tr><td>Replication with several tabs</td><td>✅ replication is the leader's alone: a follower neither dials nor hosts (<code>shared.sync</code> is <code>ALX_ERR_NOT_LEADER</code>); the next leader is the same node, with the same registry, so the peers see a reconnect</td><td>✅ only the elected leader tab replicates (<code>waitForLeadership: true</code>); others see its writes<sup>45</sup></td></tr>
<tr class="sc-matrix-group"><td colspan="3"><strong>Server product</strong></td></tr>
<tr><td>Server product</td><td>✅ <code>sync.unit()</code>: four procedures for any wrpc router, in the same MIT package</td><td>⚠️ RxServer: the separate <code>rxdb-server</code> package (SSPL), over an RxDatabase</td></tr>
<tr><td>Where the server runs</td><td>✅ wherever a wrpc router runs: Node servers, a browser <code>PeerHost</code></td><td>⚠️ Node, through the Express adapter; Deno, Bun and Electron claimed, untested</td></tr>
<tr><td>HTTP framework adapters</td><td>✅ any wrpc host (MIT): its own <code>Server</code>, <code>uws</code>, <code>fastify</code>, <code>express</code></td><td>⚠️ Express free (SSPL); Fastify and Koa are Premium (Pro Plus)</td></tr>
<tr><td>What the server serves</td><td><code>hello</code>, <code>push</code>, <code>snapshot</code>, <code>changes</code> (a resumable subscription)</td><td>per collection <code>pull</code>, <code>push</code>, <code>pullStream</code> (SSE); REST <code>query</code>, <code>get</code>, <code>set</code>, <code>delete</code></td></tr>
<tr><td>Queries for thin clients</td><td>✅ <code>unit({ query: true | { regex } })</code>: <code>syncom/query</code> and <code>syncom/count</code> — a Mango query over an entity, sort keys, a window — the rows in the peer's scopes, walked until the window is full or <code>limits.rowsPerQuery</code> rows were read (<code>capped</code> says so); never a sealed record; a <code>$regex</code> from the wire refused unless the unit takes them (<code>'safe'</code> rejects nested quantifiers, quantified alternations, a second unbounded quantifier, backreferences and lookarounds, and reads a value's first 1 000 characters); a thin client over plain HTTP carries its hello in the call; live results = ask again on <code>changes</code></td><td>✅ RxServer REST endpoint and <code>client-rest</code>; live results over SSE</td></tr>
<tr><td>Server-side storage</td><td>a full syncom node over any engine: node:fs, SQLite (<code>sqliteEngine</code>) or MongoDB (<code>mongoEngine</code>, one writer by lease, read-only followers over change streams); several hub processes over one shared log (<code>mongoSharedLog</code>, or a wrpc broker's)</td><td>any RxStorage of the server's RxDatabase: memory, MongoDB, FoundationDB…</td></tr>
</tbody>
</table>

</div>

### Security and integrity

<div class="sc-matrix sc-matrix-duel">

<table>
<thead>
<tr>
<th>Feature</th>
<th><a href="https://github.com/Alexis-Technologies/syncom">syncom</a><br><sub>sync engine</sub></th>
<th><a href="https://github.com/pubkey/rxdb">RxDB</a><br><sub>local-first database</sub></th>
</tr>
</thead>
<tbody>
<tr class="sc-matrix-group"><td colspan="3"><strong>Encryption</strong></td></tr>
<tr><td>Encryption at rest</td><td>✅ <code>atRest(fsi | engine, { key | password })</code>: every file of a backend, or every value of an engine's stores (records, pieces, copies, kv, the log's entries and index), AES-256-GCM under one key, bound to its place; and the record-level <code>{ encrypted: true }</code></td><td>⚠️ per field (schema <code>encrypted: [...]</code>): free <code>encryption-crypto-js</code>; WebCrypto is Premium (Pro)</td></tr>
<tr><td>What is encrypted</td><td>the record's whole data; its sid, collection and timestamps stay readable</td><td>the listed fields only; primary key, other fields, <code>_meta</code>, <code>_rev</code> stay plain</td></tr>
<tr><td>Cipher and integrity</td><td>✅ AES-256-GCM with a fresh key per record, wrapped by RSA-OAEP-256</td><td>⚠️ free: AES-256-CBC, MD5 key derivation, no MAC; AES-GCM selectable in Premium<sup>46</sup></td></tr>
<tr><td>Key kept off the disk</td><td>⚠️ the at-rest key or password is the caller's, never written; the RSA pair that seals a record is a file in <code>keys/</code></td><td>⚠️ <code>password</code> given at <code>createRxDatabase</code>, kept in memory; an unsalted SHA-256 of it is stored<sup>47</sup></td></tr>
<tr><td>Changing the key or password</td><td>⚠️ the at-rest key: <code>rotateAtRest(engine, { path, from, to, into })</code> copies the database whole into another path or engine sealed under the new key (the same node); a sealed record's pair is the directory's and is not rotated — a new pair is a new node</td><td>❌ not possible; migrate into a new database, or wrap a meta-password</td></tr>
<tr><td>Encrypted attachments</td><td>✅ the at-rest wrapper seals a blob as bytes — in segments of a mebibyte under a key of the blob's own, that key sealed at the blob's place — so a large one is encrypted as it is written and decrypted as it is read, whole or by a range; the digest stays a name; <code>rotateAtRest</code> re-seals the blobs under the new key with the rest; <code>atRest(store)</code> seals a blobs store of its own the same way</td><td>✅ schema <code>attachments: { encrypted: true }</code></td></tr>
<tr><td>Encrypted data in backups and dumps</td><td>⚠️ <code>@alexify/syncom/dump</code> exports and imports JSON; encrypted records are left out of a dump and of <code>snapshot()</code></td><td>⚠️ the <code>backup</code> plugin and <code>exportJSON()</code> write encrypted fields decrypted</td></tr>
<tr><td>Encrypted data and replication</td><td>encrypted records stay local: no op, no snapshot, no peer copy</td><td>encrypted fields replicate decrypted; the backend receives plaintext</td></tr>
<tr><td>End-to-end encryption</td><td>⚠️ recipe: seal fields in <code>beforeWrite</code>, open in <code>afterRead</code> (wrpc's HPKE sealer)<sup>48</sup></td><td>❌ none; replication reads the decrypted documents</td></tr>
<tr class="sc-matrix-group"><td colspan="3"><strong>Signatures, identity and integrity</strong></td></tr>
<tr><td>Signed changes</td><td>✅ Ed25519 per op: the header plus a salted payload digest<sup>49</sup></td><td>❌ none; Nostr keys sign WebRTC signaling, not documents</td></tr>
<tr><td>Node identity</td><td>✅ the node id is its Ed25519 public key; a swapped key is <code>ALX_ERR_IDENTITY_MISMATCH</code></td><td>⚠️ random tokens (<code>storageToken</code>, instance token); a key only through the Nostr handler</td></tr>
<tr><td>Tamper-evident history</td><td>✅ hash-linked chain of what this node applied, unsigned (optional)<sup>50</sup></td><td>❌ none; <code>_rev</code> is a height plus the writer's instance token</td></tr>
<tr class="sc-matrix-group"><td colspan="3"><strong>Access control on the serving side</strong></td></tr>
<tr><td>Authentication where data is served</td><td>✅ wrpc's <code>auth</code> knows the caller at every call, <code>unit({ scopes })</code> says what they may have, a node is its first user's (<code>unit({ nodes })</code>); <code>access: 'session'</code> refuses everyone by default<sup>51</sup></td><td>✅ RxServer <code>authHandler(headers)</code>, re-run before each streamed event<sup>52</sup></td></tr>
<tr><td>Peer validation (P2P)</td><td>✅ host <code>scopes(principal, hello)</code>, <code>unit({ prove })</code> — a challenge at hello signed under the key that is the peer's id, 403 <code>UNPROVEN</code> until then; dialer <code>beforeConnect</code>, <code>beforeBootstrap</code></td><td>✅ <code>isPeerValid(peer)</code>; the Nostr handler verifies each peer's public key<sup>53</sup></td></tr>
<tr><td>Per-client read filtering</td><td>✅ per-record scopes (<code>sync.scope</code>); a peer reads only the scopes <code>hello</code> granted<sup>54</sup></td><td>✅ RxServer <code>queryModifier(authData, query)</code>; <code>serverOnlyFields</code> hidden from clients</td></tr>
<tr><td>Per-client write rules</td><td>✅ <code>unit({ authorizeWrite({ op, peer, current, after }) })</code> — or <code>createDatabase({ sync: { authorizeWrite } })</code>, every unit's rule and the writer's over a shared log's inbox: a refused op is scrubbed (a no-op everywhere behind the host, no gap), named in the push's answer with the fields it touched, and the pusher brings those fields back through the kinds' patches (<code>ALX_ERR_WRITE_REFUSED</code>), so what the host accepted since stands; scopes bound what a peer writes beside it</td><td>✅ RxServer <code>changeValidator(authData, change)</code>: one refused row is 403 for the push</td></tr>
<tr><td>Server re-validates a client's write</td><td>✅ the host runs the entity validators on every peer op (<code>ALX_ERR_OP_INVALID</code>)</td><td>⚠️ only if the server's storage is wrapped in a <code>validate-*</code> plugin<sup>55</sup></td></tr>
<tr><td>A server can reject a write before it spreads</td><td>✅ a refused op reaches no node behind the host as a write: it goes on as a scrubbed header (no-op), the pusher is told and undoes it; an op on a record outside the pusher's scopes goes on as a header that applies nowhere (no gap); unsigned and malformed ops stop at the host<sup>56</sup></td><td>✅ RxServer is the master: a refused push reaches no client<sup>57</sup></td></tr>
<tr><td>Rate and size limits</td><td>✅ <code>unit({ limits })</code>: <code>opsPerPush</code>, <code>bytesPerPush</code> (413), <code>opsPerSecond</code> (429)</td><td>❌ none in RxServer; <code>$regex</code> queries refused against ReDoS</td></tr>
<tr class="sc-matrix-group"><td colspan="3"><strong>Erasure, history and audit</strong></td></tr>
<tr><td>Purge: the payload leaves history</td><td>✅ <code>purge(sid)</code>: a <code>purge</code> op that wins at any stamp, then a scrub of the op log<sup>58</sup></td><td>⚠️ <code>cleanup</code> plugin drops tombstones after <code>minimumDeletedTime</code> (31 days)<sup>59</sup></td></tr>
<tr><td>Erasure across replicas</td><td>✅ the purge op replicates; every peer that takes it scrubs its own log<sup>60</sup></td><td>❌ cleanup is local; a delete replicates as a tombstone with the full data</td></tr>
<tr><td>History / time travel</td><td>✅ <code>history(sid)</code>, <code>get(sid, { at })</code>, <code>diff</code>/<code>restore</code>, tags of the whole storage</td><td>⚠️ latest revision only; the <code>crdt</code> plugin keeps every op in the document<sup>61</sup></td></tr>
<tr><td>Who made a change</td><td>✅ every op names its origin key and an <code>actor</code>, kept in the log<sup>62</sup></td><td>❌ none; <code>crdt</code> ops carry the writer's storage token and a time</td></tr>
<tr class="sc-matrix-group"><td colspan="3"><strong>Input hardening</strong></td></tr>
<tr><td>Prototype pollution</td><td>✅ own keys only; <code>__proto__</code> is never a field</td><td>✅ mingo and dot-prop refuse <code>__proto__</code> paths</td></tr>
<tr><td>Malformed data from a peer or backend</td><td>✅ <code>isWellFormed</code> before anything is read; counted <code>malformed</code>, never logged or relayed</td><td>⚠️ only with a <code>validate-*</code> wrapper: the invalid document is dropped (<code>RC_PULL</code>)<sup>63</sup></td></tr>
<tr><td>Clock-skew guard</td><td>✅ stamps over <code>sync.maxSkew</code> (24 h) ahead refused (<code>ALX_ERR_SKEW</code>), never observed</td><td>— no peer clocks: conflicts compare document states</td></tr>
</tbody>
</table>

</div>

### Extensibility and operations

<div class="sc-matrix sc-matrix-duel">

<table>
<thead>
<tr>
<th>Feature</th>
<th><a href="https://github.com/Alexis-Technologies/syncom">syncom</a><br><sub>sync engine</sub></th>
<th><a href="https://github.com/pubkey/rxdb">RxDB</a><br><sub>local-first database</sub></th>
</tr>
</thead>
<tbody>
<tr class="sc-matrix-group"><td colspan="3"><strong>Hooks and events</strong></td></tr>
<tr><td>Write hooks / middleware</td><td>✅ <code>beforeWrite</code> replaces data or refuses, <code>afterWrite</code>; one function per name</td><td>✅ pre/post <code>insert</code>/<code>save</code>/<code>remove</code>, plus <code>postCreate</code>; many, series or parallel</td></tr>
<tr><td>Hooks on replicated changes</td><td>✅ <code>beforeApply</code> skips or aborts per op, <code>afterApply</code>, <code>beforeBootstrap</code></td><td>⚠️ <code>pull.modifier</code> per replication; collection hooks skip pulled documents</td></tr>
<tr><td>Filter outgoing changes</td><td>✅ <code>sync.hooks.beforeSend({ op, peer })</code>: <code>false</code> sends the op scrubbed — its header alone, a no-op where it lands, no gap in the stream</td><td>✅ <code>push.modifier</code> transforms a document or drops it (<code>null</code>)</td></tr>
<tr><td>Read hooks</td><td>⚠️ <code>beforeRead</code> / <code>afterRead</code> wrap <code>get()</code>; queries and snapshots read raw<sup>64</sup></td><td>❌ none; <code>postCreate</code> runs when a document object is built</td></tr>
<tr><td>Refusal and error events</td><td>✅ <code>error</code> with a code per refused peer op; <code>conflict</code>; host <code>refused</code>, <code>hello</code></td><td>✅ replication <code>error$</code> (<code>RC_PULL</code>, <code>RC_PUSH</code>), <code>conflict$</code>; rejected local writes throw</td></tr>
<tr class="sc-matrix-group"><td colspan="3"><strong>Extensibility and operations</strong></td></tr>
<tr><td>Plugin system</td><td>✅ <code>createDatabase({ plugins })</code>, per instance, nothing global: the kinds (<code>/text</code>, <code>/tree</code>) and the blocks (<code>/signing</code>, <code>/chain</code>, <code>/sync</code>, <code>/schema</code>, <code>/query</code>, …); a missing one is <code>ALX_ERR_PLUGIN_MISSING</code></td><td>✅ <code>addRxPlugin()</code>: prototypes, overwritables and 24 plugin hooks<sup>65</sup></td></tr>
<tr><td>Typed errors</td><td>✅ <code>SyncomError.code</code>: 70 codes, plus 8 on <code>TypeError</code>s; full messages</td><td>✅ <code>RxError.code</code>: 215 codes; the message text only with <code>dev-mode</code></td></tr>
<tr><td>Logging</td><td>✅ <code>createDatabase({ logger })</code>: a Console, a pino-shaped logger or <code>false</code>; named events</td><td>⚠️ Premium <code>logger</code> storage wrapper (Pro Plus); the core logs nothing</td></tr>
<tr><td>OpenTelemetry</td><td>✅ spans and metrics through an injected API; no OpenTelemetry dependency</td><td>❌ none</td></tr>
<tr><td>Health and stats</td><td>✅ <code>stats()</code>, <code>peers()</code>, <code>hosted()</code>, observable gauges</td><td>❌ no stats API; replication states have <code>active$</code> and <code>awaitInSync()</code></td></tr>
<tr><td>Personal data in diagnostics</td><td>✅ no sid, origin, scope or key as a metric label; <code>includeIdentity: false</code> for spans</td><td>⚠️ error messages embed their parameters: documents, pushed rows, password hashes<sup>66</sup></td></tr>
<tr class="sc-matrix-group"><td colspan="3"><strong>UI bindings</strong></td></tr>
<tr><td>React</td><td>✅ <code>/store</code>: <code>useSyncExternalStore(store.subscribe, store.getSnapshot)</code> over a query, a record or a presence</td><td>✅ <code>rxdb/plugins/react</code>: <code>RxDatabaseProvider</code>, <code>useRxQuery</code>, <code>useLiveRxQuery</code>, <code>useRxDocument</code>…</td></tr>
<tr><td>Vue</td><td>⚠️ a documented three-line <code>shallowRef</code> over <code>/store</code>; no package of its own</td><td>✅ <code>rxdb/plugins/reactivity-vue</code>: shallow refs through the <code>$$</code> accessors</td></tr>
<tr><td>Angular</td><td>⚠️ <code>toObservable(store)</code> of <code>/store</code> fits the <code>async</code> pipe and <code>toSignal()</code> (a documented recipe over the <code>Subscribable</code> contract, not run here); no Angular package</td><td>✅ <code>rxdb/plugins/reactivity-angular</code> (signals); observables fit the <code>async</code> pipe</td></tr>
<tr><td>Svelte</td><td>✅ <code>/store</code>: a store is a Svelte store (<code>$store</code>)</td><td>⚠️ no plugin; a Svelte 5 example app runs in CI</td></tr>
<tr><td>Signals and custom reactivity</td><td>⚠️ Solid's <code>from(store)</code>, Preact's <code>signal</code> fed by <code>subscribe</code>, Angular's <code>toSignal(toObservable(store))</code> — recipes over <code>/store</code>, no package per library</td><td>✅ <code>reactivity</code> option: Preact signals plugin, or your own factory; no Solid adapter</td></tr>
<tr><td>TanStack DB</td><td>❌ none</td><td>⚠️ <code>@tanstack/rxdb-db-collection</code>, published by TanStack (0.1.111)</td></tr>
<tr class="sc-matrix-group"><td colspan="3"><strong>Developer tooling</strong></td></tr>
<tr><td>Development mode</td><td>— no separate mode: argument checks and full error messages always on</td><td>✅ <code>rxdb/plugins/dev-mode</code>: readable errors, deep-freeze, schema and query checks<sup>67</sup></td></tr>
<tr><td>Test helpers</td><td>✅ <code>@alexify/syncom/testing</code>: the memory engine, an in-process link with a transport's hazards (latency, a page dropped or doubled, a disconnect and reconnect), a mesh of nodes from an adjacency list, <code>settle()</code>, <code>withDatabase()</code></td><td>✅ memory storage; <code>rxdb/plugins/test-utils</code> (fixtures, replication test suite); <code>using</code> closes databases<sup>68</sup></td></tr>
<tr><td>Own test suite and CI</td><td>2,462 <code>node:test</code> tests, every docs example among them; coverage gate 95/95/90/95; CI on Node 24 and 26, Linux</td><td>74 test files per storage; Linux, Windows, browsers, Bun, Deno, 11 example apps; no coverage gate</td></tr>
<tr><td>Documentation</td><td>110 guide pages in RxDB's order, each answering an RxDB page ending with a "Coming from RxDB" section, a reference beside them; animated figures and live demos running syncom in the page</td><td>271 pages, about 463,000 words: 98 articles, 46 landing pages</td></tr>
<tr><td>Example apps</td><td>✅ every code block of the docs is a file of <code>docs/examples/</code> that the suite runs (<code>tests/package/docs-examples.test.js</code>), RxDB's side of each comparison run against rxdb; plus two scripts in <code>examples/</code></td><td>✅ 13 example apps; 11 run in CI: Angular, React, React Native, Electron, Tauri, Vue, Svelte…</td></tr>
</tbody>
</table>

</div>

### Project and ecosystem

<div class="sc-matrix sc-matrix-duel">

<table>
<thead>
<tr>
<th>Feature</th>
<th><a href="https://github.com/Alexis-Technologies/syncom">syncom</a><br><sub>sync engine</sub></th>
<th><a href="https://github.com/pubkey/rxdb">RxDB</a><br><sub>local-first database</sub></th>
</tr>
</thead>
<tbody>
<tr class="sc-matrix-group"><td colspan="3"><strong>Releases and maintenance</strong></td></tr>
<tr><td>Breaking major releases</td><td>none yet: 0.0.1, never published</td><td>10 majors from 8.0 (2018) to 17.0 (2026); three in 2022<sup>69</sup></td></tr>
<tr><td>Minor release cadence</td><td>no release yet; cut by hand from a checklist</td><td>about monthly: 17.0 to 17.6 between March and October 2026</td></tr>
<tr><td>Free-tier changes over releases</td><td>— no paid tier (MIT)</td><td>⚠️ Premium since 12.0 (2022); Worker storage moved in at 14.0; collection cap since 16.0<sup>70</sup></td></tr>
<tr><td>Named production users</td><td>none yet (unreleased)</td><td>10 testimonials (Readwise, Nutrien, Venice.ai, …); one case study</td></tr>
<tr class="sc-matrix-group"><td colspan="3"><strong>Support and ecosystem</strong></td></tr>
<tr><td>Commercial support</td><td>❌ none offered</td><td>⚠️ paid: €180 one-hour consulting; Enterprise SLA, 24-hour first response<sup>71</sup></td></tr>
<tr><td>Community help</td><td>GitHub repository; no chat or forum</td><td>Discord, GitHub; a bug report needs a PR with a failing test</td></tr>
<tr><td>Third-party plugins</td><td>none (pre-release)</td><td>8 listed, e.g. <code>rxdb-hooks</code>, <code>rxdb-flexsearch</code>, <code>rxdb-supabase</code></td></tr>
<tr class="sc-matrix-group"><td colspan="3"><strong>Adoption and trust</strong></td></tr>
<tr><td>Adoption signals</td><td>pre-release, not on npm yet</td><td>23,412 GitHub stars; 63,815 npm downloads in the week to 2026-10-18</td></tr>
<tr><td>Import from other databases</td><td>⚠️ <code>importJSON(db, { records: [{ sid, data }] }, { mode: 'insert' })</code> takes any JSON of sids and data; no per-database importer or guide</td><td>⚠️ migration guides only; <code>importJSON()</code> takes an RxDB dump of the same schema<sup>72</sup></td></tr>
<tr><td>Published benchmarks</td><td>✅ nine libraries, nine scenarios, memory and disk; machine and date stated</td><td>⚠️ its own storages only; no machine, browser or date given<sup>73</sup></td></tr>
<tr class="sc-matrix-group"><td colspan="3"><strong>AI and coding agents</strong></td></tr>
<tr><td>WebMCP agent tools</td><td>✅ <code>@alexify/syncom/mcp</code>: <code>createTools(db, { collections, readOnly })</code>: query, count, get, changes, wait_changes, insert, upsert, delete per collection as tool definitions (<code>inputSchema</code> checked at <code>execute</code>); <code>document.modelContext</code> or an MCP server registers them</td><td>✅ <code>rxdb/plugins/webmcp</code>: query, count, changes, insert, upsert, delete tools per collection; <code>readOnly</code><sup>74</sup></td></tr>
<tr><td>Docs for coding agents</td><td>✅ <code>llms.txt</code> on the docs site; <code>CLAUDE.md</code> in the repository</td><td>✅ <code>llms.txt</code> plus three topic files; <code>ERROR-MESSAGES.md</code>, <code>CLAUDE.md</code>, <code>AGENTS.md</code> in the package<sup>75</sup></td></tr>
</tbody>
</table>

</div>

### Notes

1. The agreement also requires shipping Premium code minified without source maps, gives no technical support, and says installing it (an access-token <code>postinstall</code> downloads and decrypts it) sends the package name, dependency list, git user name and email, and IP address to the vendor.
2. Measured: the 14th collection opens after a wait of about 1.86 s and the 15th throws <code>COL23</code>. The count spans every database in the process; 17.0.0 lowered it from 16 to 13.
3. The docs say the dev-mode iframe is added on localhost only, but the <code>isLocalHost()</code> check is commented out (<code>dev-mode-tracking.ts:67</code>), so it loads on any host unless the Premium flag is set. The production core makes no such call.
4. The Filesystem and SQLite storages are Premium (Pro); the free SQLite trial stops at 500 documents and after 500 SQL calls per storage instance.
5. The page offers SQLite as 'a free solution' but its sample imports <code>rxdb-premium/plugins/storage-sqlite</code>, and the sample's <code>ignoreDuplicate: true</code> throws <code>DB9</code> without dev-mode (checked).
6. The article and examples/flutter import <code>rxdb/plugins/storage-lokijs</code>, removed in 16.0.0; the Flutter CI job is commented out, and the Dart package on pub.dev is 15.0.0-beta.31 from 2023-11-21.
7. Over the MongoDB storage a replace whose <code>_rev</code> no longer matches finds nothing, and the driver's <code>ok: 1</code> reads as success: a write another process overtook between its read and its replace is dropped while the call resolves.
8. The free Dexie storage prints a console warning advertising Premium once per process, when a database is created, unless the Premium package's <code>setPremiumFlag()</code> is called; it also refuses indexes on fields that are not required (<code>DXE1</code>).
9. The trial throws <code>SQL3</code> after 500 SQL calls per storage instance: a write runs one whole-table read plus one insert per new document, so the 251st serial insert fails (measured). <code>SQL2</code> stops it at 500 documents. It has no indexes or attachments.
10. One Node.js process per MongoDB database, per the docs; nothing in the storage enforces it (no change-stream listening, a TODO in the code).
11. Attachments are not implemented (<code>getAttachmentData()</code> throws "Method not implemented."); the DenoKV page does not say so.
12. The premium page still lists LokiJS among the free default storages.
13. By default a write resolves before it reaches the persistent storage (<code>awaitWritePersistence: true</code> waits); no attachments; one JavaScript process per store, a SharedWorker for tabs.
14. Record files are rewritten in place, with no temp file and rename: on node:fs a crash mid-write can tear a record file, which then fails to parse until <code>repair(sid)</code>. The log index, its segments, <code>node.json</code>, <code>tags.json</code>, the catalog and the registry are written atomically.
15. Two browser tabs are two instances: the second sees <code>ALX_ERR_LOCKED</code>, so one tab or a worker must own the storage.
16. <code>repair(sid)</code> rebuilds a record while the log keeps a whole-record op for it; otherwise it is <code>ALX_ERR_UNRECOVERABLE</code>, and a peer's snapshot is the way back.
17. Not supported by the SQLite trial (<code>SQL1</code>), MongoDB, DenoKV or memory-mapped storages.
18. It deletes each migrated batch from the old storage and does not check write errors on the new one (a TODO in the code); deleted documents are dropped.
19. Restoring an older copy of a node's directory is caught at the next hello (<code>ALX_ERR_REWOUND</code>): the node moves past the seqs its host holds and bootstraps the lost state back; writes made between the restore and that hello are lost to the host.
20. A dump has no deleted documents and no revisions, holds encrypted fields in plain text, and is built in memory.
21. Without dev-mode and a validator, an empty, over-long or missing key is accepted; on the memory storage an insert without the key was stored under <code>undefined</code> (IndexedDB rejects that one).
22. Without dev-mode, <code>patch()</code> overwrote a <code>final</code> field, and patching the primary key wrote a copy under the new key beside the original (checked by running); dev-mode refuses both (<code>DOC9</code>).
23. The <code>validate-ajv-standalone</code> plugin documented on rxdb.info is not in 17.6.0; it is on master, unreleased.
24. Without the wrapper, production accepts unknown top-level fields, wrong types and missing required fields (checked by running).
25. A counter that one node resets while another increments it does not converge to the intuitive value; see Guarantees and limits in the Sync guide.
26. The document grows with every write: 200 <code>$inc</code> left 201 op rows, about 18 KB (checked by running), and every replica stores and transfers them.
27. Checked by running: <code>upsert()</code> over a CRDT document reset its op list to one entry, <code>incrementalUpsert()</code> dropped the CRDT field, and with the <code>update</code> plugin added after <code>crdt</code>, <code>update()</code> wrote outside the ops. Dev-mode stops the last two, not <code>upsert()</code>.
28. Database does not replicate through them, and <code>merge({ hits: 10 }, diff({ hits: 10 }, { hits: 3 }))</code> is 13: a delta is not a plain patch.
29. Checked by running without dev-mode: editing <code>toJSON().nested</code> changed the cached document (and the memory storage's copy), though the docs call <code>toJSON()</code> immutable.
30. Load contracts only from a chain you control; the parser takes a single arrow function, and the result is written with <code>saveData()</code>.
31. Without dev-mode, a <code>RegExp</code> instance is normalized to <code>{}</code> and the query matches every document (verified on 17.6.0).
32. Any <code>desc</code> sort key forces a re-sort of every match, since most storages have no descending index (query-planner.ts:44-48).
33. A range or an <code>order()</code> on an indexed field is evaluated over every candidate: the whole collection unless an indexed equality or <code>$in</code> narrows it. Checked on 200 records: <code>$gt</code> read 200, with an indexed equality 20, a covered cursor 0.
34. Without dev-mode the memory storage fails at <code>addCollections()</code> with an uncoded <code>TypeError</code>, and Dexie accepts the index on a required field but queries through it find nothing (checked by running).
35. RxServer compares the integer version only, with no schema hash. Elsewhere every replica must run the same migration, and the backend must accept checkpoints of older versions.
36. The WebRTC page says there is "no master-slave concept"; the code makes one peer of every pair the master, and only the other side runs a replication.
37. On the MongoDB and FoundationDB storages a process sees only its own writes (MongoDB's change-stream relay is a commented-out TODO; FoundationDB has no change stream), so a live stream misses writes made through another process until its next <code>RESYNC</code>.
38. Without <code>signalingServerUrl</code> the handler uses <code>wss://signaling.rxdb.info/</code>, which the code warns is for demos only; the official quickstart app uses it.
39. The server ignores the client's <code>auth</code> message, and one message naming an unknown collection crashes the Node process (both checked by running).
40. With <code>pull.batchSize</code> unset the query asks for 20 documents while the core stops at a page under 100, so a cycle pulls only 20 (checked by running).
41. The push compare runs inside <code>runTransaction</code> without using the transaction, so a write landing between its read and commit is overwritten (code reading).
42. Some RxDB pages call the default last-write-wins; the code keeps the server's state whatever its time (https://rxdb.info/articles/zero-latency-local-first.html).
43. Ops written before any node was registered, and compacted since, cannot reach a host; it is reported once per hello (<code>ALX_ERR_UNDELIVERABLE</code>).
44. Over the WebSocket and WebRTC plugins attachment data is silently corrupted, since Blobs pass through <code>JSON.stringify</code> (checked by running); RxServer, GraphQL, Appwrite and MongoDB drop it.
45. A visible tab that is not the leader also starts replicating (<code>toggleOnDocumentVisible</code>, on by default), so two tabs can replicate at once (code reading).
46. crypto-js's passphrase mode derives key and IV with EVP_BytesToKey (MD5, one iteration) and authenticates nothing, and crypto-js is discontinued; the page calls the plugin 'tamper proof'.
47. The stored hash lets anyone with the files test password guesses offline at SHA-256 speed (checked: it equals <code>sha256(JSON.stringify(password))</code>).
48. One paragraph, with no example or test in the repository; a sealed field cannot be indexed, queried, counted or kept unique.
49. The default <code>'verify'</code> takes an unsigned op, so a relay can strip signatures; only <code>sync.signatures: 'require'</code> refuses them.
50. Whoever can write the directory can rebuild it: a read checks a record against the block its file names, not that the block is on the chain, so a planted block passes and <code>validate()</code> still answers true (checked). The ops in the log are what is signed.
51. <code>hello</code> alone does not prove the peer holds its key: that is <code>unit({ prove })</code>. The credential is the transport's; syncom neither sends nor stores one.
52. Defaults are open: with no <code>authHandler</code> every request is admitted, and the Express adapter's default CORS reflects any request origin with credentials. The documented <code>validUntil</code> is never read. The server listens on localhost unless told otherwise. The <code>replication-websocket</code> server has no auth at all.
53. Once valid, a peer reads and writes every document of the collection.
54. The peer names its scopes and is granted those its user may have (<code>unit({ scopes })</code>); a database with scopes is not hosted without that rule.
55. Collection hooks do not run on replicated writes, and a 422 throws after the valid rows of the batch were written.
56. A node's <code>beforeApply</code> skip is still local (the op is logged and relayed); <code>authorizeWrite</code> is the rule that binds everyone behind the host.
57. Over WebRTC there is no master: each peer's storage decides alone.
58. The chain keeps an unsalted SHA-256 of every version this node wrote or applied, so whoever holds the directory can confirm a guessed record; until the next catalog save, <code>index/catalog.json</code> may still hold its indexed fields.
59. A removed document keeps all its data in the tombstone until then, and forever without the plugin; <code>cleanup(0)</code> forces it once replications are in sync.
60. A peer that never comes back keeps what it had.
61. Op compaction is not implemented, so a <code>crdt</code> document carries every past value, in its tombstone too.
62. <code>actor</code> is the writer's signed claim; a host holds it to <code>peer.principal</code> in <code>authorizeWrite</code>.
63. Without a wrapper a pulled document with wrong types and extra fields is stored as sent (checked by running).
64. An <code>afterRead</code> redaction does not reach <code>select()</code> rows, so it is not a read access control.
65. Plugins are process-wide and cannot be removed.
66. Checked by running: a wrong password's <code>DB1</code> carries both the given and the stored password hash.
67. Without it an error carries only its code. With it, the storage must be wrapped in a schema validator (<code>DVM1</code>), and in browsers it adds a tracking iframe (see Calls to the vendor).
68. The testing page's multi-tab simulation needs <code>ignoreDuplicate: true</code>, which throws <code>DB9</code> unless dev-mode is on, and the 13-collection limit counts every database a test run leaves open.
69. Majors 13, 14, 16 and 17 each told users of some or all storages to move their stored data with the <code>migration-storage</code> plugin or to re-sync it from the backend.
70. The open-source cap on open collections was 16 in 16.0 and is 13 since 17.0. Two features went the other way: <code>migration-storage</code> (15.0) and the Vue and Preact signals plugins (17.0) became free.
71. The Pro and Pro Plus agreement says 'No Technical Support'; free users get GitHub and Discord, and a bug report is expected as a pull request with a failing test.
72. No converter ships: the Realm, PouchDB, Dexie, LokiJS, NeDB, GUN and other guides read the old store and call <code>bulkInsert</code>/<code>bulkUpsert</code> by hand.
73. Most measured storages are Premium (OPFS, IndexedDB, SQLite, Filesystem); the free localStorage storage that most guides use is not measured.
74. WebMCP is an experimental browser API; where <code>navigator.modelContext</code> is missing the docs point to the <code>@mcp-b/global</code> polyfill.
75. In the 17.6.0 tarball all 215 entries of ERROR-MESSAGES.md are headed <code>## undefined</code>, and COL23 states a limit of 16 collections where the code enforces 13.

<!-- comparison:end -->

## Speed

Both run the same scenarios on the [Benchmarks](/guide/benchmarks) page, in a fresh process each,
on one machine. RxDB runs in memory only there, because its Node.js disk storages are Premium.

<BenchCompare :only="['syncom', 'syncom-secure', 'rxdb']" kind="insert" line="memory" />

<BenchFigure chart="size" :only="['syncom', 'rxdb']" />

Measured in memory, the two insert a record at about the same rate. RxDB updates a field about
three times as fast and replicates a store into an empty replica about two and a half times as
fast; the `syncom-secure` line signs every op and verifies each one it receives, which the
plain `syncom` line does not. syncom reads a record by its sid about three times as fast, from its cache.
RxDB's `bulkInsert()` is two orders of magnitude ahead: a syncom bulk write is one transaction,
but each record in it is still its own logged op (signed too, in the `syncom-secure` line). On disk there is nothing to compare in Node.js, and a browser
app that keeps records in IndexedDB and syncs them ships about 140 KB of syncom against 90 KB of RxDB with
Dexie, min+gzip: syncom is the larger of the two.

## Which to choose

- **RxDB** when the data already lives in a backend (Supabase, CouchDB, Firestore, MongoDB,
  GraphQL or your own REST) and the device keeps a replica of it; when the app needs React,
  Vue or Angular bindings, React Native, Expo or Capacitor; and when a mature project with paid support matters
  more than the license of its storage layer.
- **syncom** when the nodes replicate among themselves, with no backend of record: servers,
  browser tabs and peers in a mesh, any of which can host. When concurrent edits must merge field
  by field and counters must add up, when you need to prove which node wrote what, verify what is
  stored and erase it everywhere, and when zero dependencies, a 95 KB core (min+gzip, measured by `node scripts/size.js`) with blocks you add
  one by one and an MIT license for everything, Node.js disk persistence included, are
  requirements.
- **Neither** for a very long document that many people type into at once. syncom's text fields
  type 38,000 to 74,000 keystrokes a second in memory awaited one by one and 322,000 through an editor's handle, and bind to ProseMirror and CodeMirror, where Yjs and Loro type at hundreds of
  thousands wherever the cursor is. They are built for
  that, and can hold the documents beside either one, which keeps the records around them;
  [Compared with CRDT libraries](/guide/vs-crdt) sets syncom against them.
