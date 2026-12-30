<div align="center">
  <img src="./docs/public/logo-mark.svg" width="96" height="96" alt="syncom">
  <h1>syncom</h1>
</div>

Fast, zero-dependency distributed data sync engine 🌐

[![npm](https://img.shields.io/npm/v/%40alexify%2Fsyncom)](https://www.npmjs.com/package/@alexify/syncom)
[![CI](https://github.com/Alexis-Technologies/syncom/actions/workflows/ci.yml/badge.svg)](https://github.com/Alexis-Technologies/syncom/actions/workflows/ci.yml)
[![node](https://img.shields.io/node/v/%40alexify%2Fsyncom)](#installation)
[![dependencies](https://img.shields.io/badge/runtime_dependencies-0-brightgreen)](#bundle-size)
[![docs](https://img.shields.io/badge/docs-online-blue)](https://syncomjs.vercel.app/)
[![license](https://img.shields.io/npm/l/%40alexify%2Fsyncom)](./LICENSE)

`syncom` is a local-first data engine for JavaScript. It stores records on
disk — or in the browser's origin-private filesystem — commits every write to
a hash-linked log so tampering is detectable, and replicates every write to
peers as an operation that converges without coordination: last-writer-wins
registers, per-origin counters, observed-remove sets, lists and text that merge by
position, trees whose moves never form a cycle, tombstones. The transport is injected —
[wrpc](https://wrpc.vercel.app) out of the box — and the package has no
runtime dependencies.

<!-- example: docs/examples/readme.js#intro -->
```js
'use strict';

const { createDatabase } = require('@alexify/syncom/all');

const main = async () => {
  const storage = await createDatabase({ path: 'data' });

  const sid = await storage.insert({ name: 'Ada' });
  const record = await storage.document(sid);

  record.on('update', (data, delta) => console.log('changed', delta));

  record.name = 'Ada Lovelace'; // changed { name: 'Ada Lovelace' }
  await record.save();
  await storage.inc(sid, 'hits', 1); // a counter: increments add up across nodes

  console.log(await storage.validate({ last: 10 })); // true
};

main();
```

📚 **[Documentation](https://syncomjs.vercel.app/)** ·
[Getting started](https://syncomjs.vercel.app/guide/quickstart) ·
[API reference](https://syncomjs.vercel.app/reference/api)

## Table of Contents

- [Installation](#installation)
- [Bundle size](#bundle-size)
- [Quick Start](#quick-start)
- [Features](#features)
- [Compared with alternatives](#compared-with-alternatives)
- [Benchmarks](#benchmarks)
- [Browser usage](#browser-usage)
- [Status](#status)
- [Documentation](#documentation)
- [Contributing](#contributing)
- [Changelog](#changelog)
- [Security](#security)
- [License](#license)

## Installation

Requires **Node.js ≥ 24**, or a modern browser with Web Crypto and IndexedDB or OPFS.

```bash
npm install @alexify/syncom
```

### Bundle size

Measured by `pnpm size` on every CI run. Every browser entry carries a budget
that fails the build when exceeded; a subpath is off the main entry, so an app
pays for what it imports. *min+gzip* is an entry bundled alone, with what it
stands on of the core; *with core* is what it adds to a bundle that has the core
already, which is what it costs an app. The last row is a whole browser client:
the core, IndexedDB and sync. The main entry is the core — records, the log,
the write path; lists, texts and trees are the `text` and
`tree` plugins (`@alexify/syncom/text`, `/tree`), the identity and
signatures, the chain and the sealing of records the `signing`, `chain` and
`encryption` plugins (`/signing`, `/chain`, `/encryption`), the sync
manager the `sync` plugin (`/sync`), what a node that is dialed needs beside it
the `host` one (`/host`), and `@alexify/syncom/all` is the core
with every plugin registered (see
[Entry points](https://syncomjs.vercel.app/reference/entry-points)).

| Entry | raw | min | min+gzip | with core | budget |
| ----- | ---:| ---:| --------:| ---------:| ------:|
| main entry — browser (@alexify/syncom) | 768.1 KB | 281.2 KB | 95.1 KB | — | 95.1 KB |
| main entry — node (@alexify/syncom) | 801.9 KB | 310.4 KB | 105.4 KB | — | — |
| wrpc adapter — browser (@alexify/syncom/wrpc) | 7.5 KB | 3.1 KB | 1.2 KB | 0.8 KB | 2.0 KB |
| fs — browser (@alexify/syncom/fs) | 99.2 KB | 42.0 KB | 15.7 KB | 10.2 KB | 15.8 KB |
| contracts — browser (@alexify/syncom/contracts) | 6.4 KB | 2.9 KB | 1.3 KB | 0.5 KB | 1.4 KB |
| idb backend — browser (@alexify/syncom/idb) | 70.4 KB | 29.5 KB | 11.0 KB | 8.5 KB | 11.1 KB |
| sqlite engine — node (@alexify/syncom/sqlite) | 73.4 KB | 34.6 KB | 12.4 KB | — | — |
| mongodb engine — node (@alexify/syncom/mongodb) | 105.1 KB | 47.7 KB | 17.7 KB | — | — |
| engines — browser (@alexify/syncom/engines) | 126.4 KB | 56.1 KB | 20.3 KB | 12.3 KB | 20.3 KB |
| blobs — browser (@alexify/syncom/blobs) | 43.7 KB | 19.1 KB | 7.3 KB | 5.3 KB | 7.3 KB |
| s3 — browser (@alexify/syncom/s3) | 43.7 KB | 20.2 KB | 8.0 KB | 6.9 KB | 8.0 KB |
| search — browser (@alexify/syncom/search) | 7.2 KB | 3.1 KB | 1.3 KB | 0.9 KB | 2.0 KB |
| order — browser (@alexify/syncom/order) | 6.4 KB | 2.8 KB | 1.2 KB | 0.9 KB | 1.5 KB |
| undo — browser (@alexify/syncom/undo) | 59.8 KB | 26.2 KB | 9.5 KB | 2.9 KB | 9.6 KB |
| branch — browser (@alexify/syncom/branch) | 45.3 KB | 21.2 KB | 8.6 KB | 4.7 KB | 8.7 KB |
| presence — browser (@alexify/syncom/presence) | 31.9 KB | 13.0 KB | 5.2 KB | 2.1 KB | 5.3 KB |
| editor — browser (@alexify/syncom/editor) | 33.9 KB | 14.5 KB | 5.4 KB | 4.9 KB | 6.5 KB |
| codemirror — browser (@alexify/syncom/codemirror) | 44.1 KB | 18.9 KB | 7.1 KB | 6.6 KB | 8.0 KB |
| quill — browser (@alexify/syncom/quill) | 93.9 KB | 39.5 KB | 13.8 KB | 13.3 KB | 14.2 KB |
| prosemirror — browser (@alexify/syncom/prosemirror) | 52.4 KB | 22.3 KB | 8.4 KB | 7.8 KB | 9.5 KB |
| store — browser (@alexify/syncom/store) | 9.0 KB | 3.7 KB | 1.5 KB | 1.1 KB | 1.5 KB |
| inspect — browser (@alexify/syncom/inspect) | 29.7 KB | 13.5 KB | 5.8 KB | 1.6 KB | 5.8 KB |
| all — browser (@alexify/syncom/all) | 2070.3 KB | 822.3 KB | 283.9 KB | — | 283.9 KB |
| text — browser (@alexify/syncom/text) | 301.9 KB | 129.4 KB | 45.6 KB | 38.7 KB | 45.6 KB |
| tree — browser (@alexify/syncom/tree) | 53.9 KB | 24.2 KB | 9.2 KB | 6.1 KB | 9.3 KB |
| signing — browser (@alexify/syncom/signing) | 42.6 KB | 19.4 KB | 7.8 KB | 2.8 KB | 7.8 KB |
| chain — browser (@alexify/syncom/chain) | 26.5 KB | 10.8 KB | 4.5 KB | 1.1 KB | 4.5 KB |
| encryption — browser (@alexify/syncom/encryption) | 123.1 KB | 53.6 KB | 20.0 KB | 12.7 KB | 20.1 KB |
| memory — browser (@alexify/syncom/memory) | 45.5 KB | 18.4 KB | 7.2 KB | 4.9 KB | 7.2 KB |
| layered — browser (@alexify/syncom/layered) | 10.7 KB | 4.3 KB | 1.8 KB | 1.0 KB | 1.8 KB |
| sync — browser (@alexify/syncom/sync) | 505.0 KB | 196.8 KB | 70.9 KB | 36.1 KB | 71.0 KB |
| replication — browser (@alexify/syncom/replication) | 287.2 KB | 120.4 KB | 43.4 KB | 10.3 KB | 43.5 KB |
| host — browser (@alexify/syncom/host) | 241.7 KB | 103.8 KB | 38.8 KB | 30.2 KB | 38.9 KB |
| hubs — browser (@alexify/syncom/hubs) | 184.6 KB | 71.8 KB | 26.0 KB | 18.5 KB | 26.1 KB |
| schema — browser (@alexify/syncom/schema) | 55.4 KB | 26.2 KB | 9.4 KB | 5.4 KB | 9.4 KB |
| telemetry — browser (@alexify/syncom/telemetry) | 38.8 KB | 19.3 KB | 6.9 KB | 5.4 KB | 6.9 KB |
| query — browser (@alexify/syncom/query) | 157.3 KB | 55.0 KB | 18.4 KB | 9.6 KB | 19.6 KB |
| versions — browser (@alexify/syncom/versions) | 278.7 KB | 114.3 KB | 41.2 KB | 5.6 KB | 41.2 KB |
| local — browser (@alexify/syncom/local) | 22.3 KB | 8.7 KB | 3.6 KB | 0.9 KB | 3.6 KB |
| locks — browser (@alexify/syncom/locks) | 66.9 KB | 27.1 KB | 10.1 KB | 2.1 KB | 10.1 KB |
| mql — browser (@alexify/syncom/mql) | 159.0 KB | 73.0 KB | 24.5 KB | 17.5 KB | 24.6 KB |
| state — browser (@alexify/syncom/state) | 17.8 KB | 8.3 KB | 3.3 KB | 0.9 KB | 3.4 KB |
| dump — browser (@alexify/syncom/dump) | 100.5 KB | 44.8 KB | 17.0 KB | 8.4 KB | 17.1 KB |
| connector — browser (@alexify/syncom/connector) | 100.4 KB | 35.1 KB | 11.9 KB | 7.0 KB | 11.9 KB |
| connector/couchdb — browser | 9.4 KB | 4.0 KB | 2.0 KB | 1.5 KB | 2.0 KB |
| connector/graphql — browser | 4.6 KB | 2.3 KB | 1.0 KB | 0.6 KB | 2.0 KB |
| connector/mongodb — browser | 8.7 KB | 3.6 KB | 1.7 KB | 1.3 KB | 2.0 KB |
| connector/supabase — browser | 10.0 KB | 4.2 KB | 2.0 KB | 1.6 KB | 2.0 KB |
| connector/firestore — browser | 12.1 KB | 5.3 KB | 2.2 KB | 1.8 KB | 2.3 KB |
| connector/appwrite — browser | 10.5 KB | 4.8 KB | 2.0 KB | 1.6 KB | 2.0 KB |
| connector/gdrive — browser | 13.8 KB | 6.1 KB | 2.7 KB | 2.2 KB | 2.8 KB |
| connector/onedrive — browser | 11.6 KB | 4.9 KB | 2.3 KB | 1.8 KB | 2.3 KB |
| attachments — browser (@alexify/syncom/attachments) | 82.6 KB | 31.9 KB | 12.4 KB | 9.1 KB | 12.4 KB |
| shared — browser (@alexify/syncom/shared) | 77.1 KB | 30.4 KB | 10.5 KB | 8.0 KB | 10.6 KB |
| testing — browser | 78.4 KB | 31.5 KB | 11.9 KB | 8.4 KB | 11.9 KB |
| mcp — browser | 15.2 KB | 7.3 KB | 3.2 KB | 2.4 KB | 3.2 KB |
| pipeline — browser (@alexify/syncom/pipeline) | 35.8 KB | 14.7 KB | 5.9 KB | 2.9 KB | 5.9 KB |
| cleanup — browser (@alexify/syncom/cleanup) | 20.9 KB | 9.1 KB | 3.9 KB | 1.3 KB | 4.0 KB |
| core + every block, in one bundle (= /all) | — | — | 284.0 KB | — | 283.9 KB ± 0.35 |
| a browser client: core + idb + sync, in one bundle | — | 404.2 KB | 139.4 KB | — | 139.4 KB |

## Quick Start

<!-- example: docs/examples/readme-quickstart.mjs#quickstart -->
```js
import { createDatabase, diff, merge } from '@alexify/syncom/all';

// A schema turns entity names into collections.
const storage = await createDatabase({
  path: 'data',
  schema: { entities: { Post: {}, Author: {} } },
});

const author = await storage.Author.insert({ name: 'Ada' });
const post = await storage.Post.insert({ title: 'Draft', author: author.sid });

// Records expose live properties and track their own delta.
post.title = 'Published';
console.log(post.delta()); // { title: 'Published' }
await post.save();

// Compare-and-swap, for writers that must not clobber each other.
await storage.swap(post.sid, { title: 'Final' }, { title: 'Published' });

// The CRDT helpers work standalone, on plain objects. Numbers ADD, which is
// what lets two peers each increment a counter and converge.
merge({ hits: 10 }, { hits: 1 }); // { hits: 11 }
diff({ tags: ['a'] }, { tags: ['a', 'b'] }); // { tags: ['b'] }
```

### Syncing between nodes

Host one end on a [wrpc](https://wrpc.vercel.app) server, dial it from the
other. wrpc is yours to install — syncom only takes the client you built;
the manager is the `sync` plugin (`@alexify/syncom/sync`), and what a node
that is dialed needs beside it the `host` one (`@alexify/syncom/host`) — a client
registers `sync` alone, and carries nothing of a host. `@alexify/syncom/all`
registers both:

<!-- example: docs/examples/readme-sync.mjs#hub -->
```js
import { Server, defineRouter } from '@alexify/wrpc';
import { createDatabase } from '@alexify/syncom';
import { sync } from '@alexify/syncom/sync';
import { host } from '@alexify/syncom/host';

const hub = await createDatabase({ path: 'hub', plugins: [sync, host] });
const router = defineRouter({ syncom: hub.sync.unit({ access: 'public' }) });
const server = new Server({ router, host: '127.0.0.1', port: 8010, protocol: 'http' });
await server.listen();
```

<!-- example: docs/examples/readme-sync.mjs#node -->
```js
import { WrpcClient } from '@alexify/wrpc';
import { createWrpcLink } from '@alexify/syncom/wrpc';

// A node — a server, a CLI, a browser tab — with the imports above.
const node = await createDatabase({
  path: 'data',
  plugins: [sync],
  sync: {
    connect: async (peer) => createWrpcLink(await WrpcClient.connect(peer.url, { retry: { attempts: Infinity } })),
  },
});
await node.sync.addNode({ url: 'ws://127.0.0.1:8010/api' });
```

Every node can be both, and ops relay hop by hop, so any connected graph of
nodes converges.

## Features

| Area | What you get |
| --- | --- |
| **Database** | Records with live properties and per-record deltas, schema-driven collections, compare-and-swap writes, transactions (`transact()`: several writes appended as one, all or none, with a signed message), encryption at rest (AES-256-GCM under an RSA-wrapped key), `purge()` for the right to be forgotten, `repair(sid)` from the log |
| **Field kinds** | A field is a register, a counter (`inc()`), a set (`add()`/`remove()`), a list or a text (`splice()`, `push()`, `updateText()`; `setAt()`/`move()` on a list), or a tree (`treeMove()`/`treeRemove()`). A text carries marks (`mark()`, `unmark()`, `unmarkById()`, `spans()`) and embeds and block markers (`insertEmbed()`, `splitBlock()`, `joinBlock()`, `updateBlock()`, `block()`, `blocks()`), and `cursor()`/`index()` name a place that survives edits; `@alexify/syncom/order` mints fractional indexes for ordering records. See [Lists, text and trees](https://syncomjs.vercel.app/guide/lists) |
| **Schema** | A metaschema model, any Standard Schema (zod, valibot, arktype), ajv or a compiled JSON Schema validates every write before it is stamped — locally and again on the hub. Versions ride on ops; an older record reads through a lens (migrations, then the validator's aliases and defaults); a write to it, or `migrate()`, moves it to the new shape, writing only the fields the lens changed. See [Schema and validation](https://syncomjs.vercel.app/guide/schema) |
| **TypeScript** | Hand-written, `tsd`-tested types; a storage typed by its options — a collection per entity, the methods of its plugins — and records typed from the entity's Standard Schema (`SchemaOutput`/`SchemaInput`) or a `Schema<Shapes>` annotation: `storage.Post.get(sid)` is `Post \| null`, a query names the record's fields, a live record has a property per field. See [TypeScript](https://syncomjs.vercel.app/guide/typescript) |
| **Editors** | `@alexify/syncom/codemirror` binds CodeMirror 6 (a ChangeSet as exact splices, undo through the storage, cursors as decorations); `@alexify/syncom/prosemirror` binds ProseMirror (its modules injected): the document as one text with block markers, a peer's edit as one replace step, undo through the storage, a presence room's cursors as decorations. `@alexify/syncom/quill` binds Quill 2 (its class injected) over the same block markers, so a field reads the same in Quill and ProseMirror: typing goes op by op, a line's format on any line is kept, undo is the storage's ahead of Quill's history, quill-cursors shows the room's carets. `@alexify/syncom/editor` binds any editor to a text field through three functions of an adapter: edits leave as one transaction each, a peer's land as deltas rebased over what the editor holds, a delta the field moved under is refused (`ALX_ERR_STALE`) and sent again rebased; `diffBlocks()` for an editor that hands over a whole document; selections as cursor tokens, a presence room's cursors resolved. See [Editors](https://syncomjs.vercel.app/guide/editors) |
| **Frameworks** | `@alexify/syncom/store`: a query, a live record, a record through `get()`, a presence room or any emitter as one store object — Svelte's store contract and React's `useSyncExternalStore` read it as it is, Vue and Solid wrap it in a line; no framework imported. See [Frameworks](https://syncomjs.vercel.app/guide/frameworks) |
| **Queries** | `select({ orgId, status: { $in } }).order('name').limit(20).fetch()` over an in-memory record catalog: indexed queries with no I/O, unique keys, `watch()` for live views. See [Queries](https://syncomjs.vercel.app/guide/query) |
| **MongoDB syntax** | `@alexify/syncom/mql` (in `/all`) puts the MongoDB driver's methods on every collection — `find()` with its cursor, `findOne()`, `countDocuments()`, `insertOne()`, `insertMany()`, `updateOne()`, `updateMany()`, `replaceOne()`, `deleteMany()`, `findOneAndUpdate()`, `bulkWrite()`, `aggregate()` — over syncom's query, write path and log: a document `{ _id, sid, ...data }`, a filter and an update translated with MongoDB's meaning kept, a pipeline's first stages answered from the indexes. See [MongoDB syntax](https://syncomjs.vercel.app/guide/mongodb-syntax) |
| **Full-text search** | `select({ $text: 'quick fox' })`: fuzzy, typo-tolerant, TF-IDF ranked trigram search over an entity's `search` fields, best first, narrowed by any equality — the index is `@alexify/syncom/search` (under 1 KB), injected at `createDatabase({ search })`. See [Full-text search](https://syncomjs.vercel.app/guide/fulltext-search) |
| **Backends and engines** | node:fs, OPFS, IndexedDB or memory as files — five functions injected at `createDatabase({ fsi })` — or an engine over the medium's own structures: IndexedDB object stores (`@alexify/syncom/idb`), SQLite (`@alexify/syncom/sqlite`), MongoDB (`@alexify/syncom/mongodb`), memory; one transaction per write set; `atRest(engine)` for ciphertext at rest, bound to its place and its database; an engine served over a port and a database copied between engines (`@alexify/syncom/engines`); the bytes of attachments in a store of their own under any engine (`blobsEngine(engine, store)`, `@alexify/syncom/blobs`) — an S3 bucket through your own AWS SDK client with `s3Blobs()` (`@alexify/syncom/s3`). `durable: true` for fsync, one instance per directory. See [Backends](https://syncomjs.vercel.app/guide/storage) and [Attachments in S3](https://syncomjs.vercel.app/guide/attachments-s3) |
| **Replication** | Every write is an op in a persisted log; peers exchange ops over an injected link, resume from where they stopped, and bootstrap from a streamed snapshot when they cannot; scopes for partial replication; presence (`@alexify/syncom/presence`: who is here and what they edit, relayed by a host's rooms, signed, never logged) |
| **Versions** | `history(sid)` and `get(sid, { at })` by event id, stamp or vector, folded from the log; tags of the whole storage (`tag()`, `at(name)`); `diff()`, `restore()`, `applyPatches()` and `compact(sid)`, every way back new ops that merge; an undo stack (`@alexify/syncom/undo`) and branches that merge back (`@alexify/syncom/branch`). See [Versions and history](https://syncomjs.vercel.app/guide/versions) |
| **Convergence** | Last-writer-wins registers, per-origin counters, observed-remove sets, lists and text that merge by position (Fugue — each writer's run whole), trees whose concurrent moves never form a cycle, tombstones with revival — any order, any number of times, same result. A field two nodes make as different kinds at once ends as the same kind everywhere, by a fixed precedence; what a peer can make a node hold is bounded. See [Sync](https://syncomjs.vercel.app/guide/fields) |
| **Transport** | `@alexify/syncom/wrpc` adapts a `WrpcClient` — over a WebSocket, or a WebRTC `PeerLink`'s `remote` from `@alexify/wrpc/webrtc`; `storage.sync.unit()` is the router unit a wrpc server, or a browser's `PeerHost`, mounts. Reconnects, resumable subscriptions, binary streams and rooms come from wrpc. See [WebRTC](https://syncomjs.vercel.app/guide/replication-webrtc) |
| **Integrity** | Every write appends a hash-linked block (`chain: false` turns it off for a hub); reads re-verify the record against the block that committed it and throw on a mismatch; `repair(sid)` rebuilds a record from the log |
| **Signed ops** | With the `signing` plugin (in `/all`), every op is signed with the node's Ed25519 key, and the node id *is* that key: a peer verifies an op against its origin through any relay, a purge leaves a header that still verifies, `sync.signatures: 'require'` refuses unsigned ops. See [Signatures](https://syncomjs.vercel.app/guide/signing) |
| **CRDT** | `diff` / `merge` / `apply` over plain objects — nested maps merge recursively, arrays are grow-only sets, numbers add so counters converge |
| **Contracts** | `@alexify/syncom/contracts`: store a procedure in the chain by hash, load it anywhere, run it against a read-only view of storage; failures are recorded as blocks. A subpath, so the package root never runs a block's code |
| **Portability** | One API over `node:fs` + `node:crypto` on the server and IndexedDB or OPFS + Web Crypto in the browser, chosen by the `browser` export condition; a browser database names its engine, so a page ships one |
| **Hooks and events** | `createDatabase({ hooks })` runs your code inside a write, a read or a peer's batch — validate, stamp, redact, skip — and rejects with a typed `HookError` when it throws; `on()` events (`change`, `commit`, `apply`, `peer`, `sync`, …) observe everything and can never break it. See [Hooks and events](https://syncomjs.vercel.app/guide/hooks) |
| **Observability** | Injected OpenTelemetry (`createDatabase({ telemetry })`): spans for local writes, applied batches, pushes, bootstraps, log rolls, tags, history reads and patches, plus outcome and lag metrics — nested under wrpc's spans, which carry the trace across the wire. `stats()` reports the queue, the cache, the log, the tags and the files that lag the log. See [OpenTelemetry](https://syncomjs.vercel.app/guide/telemetry); `@alexify/syncom/inspect` lays a record out raw and anonymizes a dump for a bug report |
| **Scaling** | Hubs that dial each other, scopes as buckets, per-peer push limits, a reserved shared-log contract for the broker-backed hub. See [Scaling](https://syncomjs.vercel.app/guide/server-scaling) |
| **Several writers** | `createDatabase({ writers: 'many' })` lets every server process write one database over MongoDB, one SQLite file or IndexedDB: each takes a slot — a node of its own over the records they share — a write lands with its log at the version it read, and one that met another instance's is read and made again (`retries`, `backoff`, `retryFor`, `onConflict`, per database and per call); `db.maintenance` keeps the cleanup and the pipelines on one instance at a time. See [Several writers](https://syncomjs.vercel.app/guide/several-writers) |
| **Named locks** | `@alexify/syncom/locks` (in `/all`): `db.locks.request(name, fn)` holds a name for one instance among all those over the medium — Web Locks in a browser, the engine's own lock in MongoDB, a lease in the storage elsewhere — served in the order they came, with a fencing token at every grant that never comes again. See [Locks](https://syncomjs.vercel.app/guide/locks) |
| **Dependencies** | None. wrpc, metaschema and fake-indexeddb are devDependencies for the integration tests; everything is injected at runtime |

## Compared with alternatives

syncom sits where the CRDT libraries (Yjs, Automerge, Loro), the local-first databases
(Jazz, RxDB, PouchDB, TinyBase, Dexie Cloud, Fireproof), the peer-to-peer and event-sourced stores
(GUN, OrbitDB, Evolu, LiveStore) and the sync services (ElectricSQL, PowerSync, Zero, Triplit,
InstantDB) meet. The [comparison](https://syncomjs.vercel.app/guide/comparison) puts all
nineteen in one table of forty-eight features, each cell decided from the published source. In short:
syncom is a database that merges field by field — and whose list, text and tree fields merge by
position, with marks, cursors and moves, like a text CRDT's — with tags, history, undo and
branches on top, bound to ProseMirror, CodeMirror, Quill and the UI frameworks through subpaths. It syncs
with no service to run, its hosts validate and scope what peers send, and its log is verifiable and
purgeable. It is a pre-release, not on npm yet.
RxDB, the closest of them, is compared [feature by feature](https://syncomjs.vercel.app/guide/vs-rxdb)
in 304 rows, from its code and every page of its docs, and Yjs, Automerge and Loro
[as CRDT libraries](https://syncomjs.vercel.app/guide/vs-crdt) in 141 rows, from their code.

## Benchmarks

Measured against Yjs, Automerge, Loro, TinyBase, PouchDB, RxDB, Fireproof, GUN and OrbitDB on
the same scenarios: insert, update, read, a converging counter, a batch, replicating a store,
in memory and on disk, and typing into a text, in memory. Each library runs in a fresh process,
is used the way its documentation shows, and is checked to give the right answer before it is
timed. The method and the interactive charts are on the
[Benchmarks](https://syncomjs.vercel.app/guide/benchmarks) page.

<!-- bench:compare:start -->
<!-- generated by `pnpm bench:report` from bench/results — edit the results, not this block -->

<img src="https://syncomjs.vercel.app/benchmarks/compare-sync-memory.svg" alt="Replicate a store, in memory: An empty replica pulls a store of 1,000 records, in process, through the library's own sync protocol, until every record reads back. Nothing touches the disk. records/s, log scale, higher is better. Not shown: syncom (the pure build: only its text is typed through openText()); Fireproof (syncs through a cloud or self-hosted gateway only); GUN (needs its storage adapter to answer in Node.js)." width="760" />

<img src="https://syncomjs.vercel.app/benchmarks/compare-insert-disk.svg" alt="Insert a record, on disk: Add one record to a store of 1,000. Each library's own persistence on node:fs, every write awaited. ops/s, log scale, higher is better. Not shown: syncom (the pure build: only its text is typed through openText()); Yjs (memory only — on disk the Yjs row stores every update already); Loro (memory only — on disk the Loro row appends every update already); RxDB (Node.js disk storages are Premium)." width="760" />

<details>
<summary>27 more scenarios</summary>

<img src="https://syncomjs.vercel.app/benchmarks/compare-insert-memory.svg" alt="Insert a record, in memory: Add one record to a store of 1,000. Nothing touches the disk. ops/s, log scale, higher is better. Not shown: syncom (the pure build: only its text is typed through openText()); GUN (needs its storage adapter to answer in Node.js)." width="760" />

<img src="https://syncomjs.vercel.app/benchmarks/compare-update-memory.svg" alt="Update a field, in memory: Change one field of an existing record. Nothing touches the disk. ops/s, log scale, higher is better. Not shown: syncom (the pure build: only its text is typed through openText()); GUN (needs its storage adapter to answer in Node.js)." width="760" />

<img src="https://syncomjs.vercel.app/benchmarks/compare-update-disk.svg" alt="Update a field, on disk: Change one field of an existing record. Each library's own persistence on node:fs, every write awaited. ops/s, log scale, higher is better. Not shown: syncom (the pure build: only its text is typed through openText()); Yjs (memory only — on disk the Yjs row stores every update already); Loro (memory only — on disk the Loro row appends every update already); RxDB (Node.js disk storages are Premium)." width="760" />

<img src="https://syncomjs.vercel.app/benchmarks/compare-get-memory.svg" alt="Read a record, in memory: Read one record by id, as a plain object. Nothing touches the disk. ops/s, log scale, higher is better. Not shown: syncom (the pure build: only its text is typed through openText()); GUN (needs its storage adapter to answer in Node.js)." width="760" />

<img src="https://syncomjs.vercel.app/benchmarks/compare-get-disk.svg" alt="Read a record, on disk: Read one record by id, as a plain object. Each library's own persistence on node:fs, every write awaited. ops/s, log scale, higher is better. Not shown: syncom (the pure build: only its text is typed through openText()); Yjs (memory only — on disk the Yjs row stores every update already); Loro (memory only — on disk the Loro row appends every update already); RxDB (Node.js disk storages are Premium)." width="760" />

<img src="https://syncomjs.vercel.app/benchmarks/compare-inc-memory.svg" alt="Increment a counter, in memory: Add 1 to a counter that converges when replicas increment it concurrently. Nothing touches the disk. ops/s, log scale, higher is better. Not shown: syncom (the pure build: only its text is typed through openText()); Yjs (no counter that converges); TinyBase (no counter that converges); PouchDB (no counter that converges); RxDB (no counter that converges); Fireproof (no counter that converges); GUN (needs its storage adapter to answer in Node.js); OrbitDB (no counter that converges)." width="760" />

<img src="https://syncomjs.vercel.app/benchmarks/compare-inc-disk.svg" alt="Increment a counter, on disk: Add 1 to a counter that converges when replicas increment it concurrently. Each library's own persistence on node:fs, every write awaited. ops/s, log scale, higher is better. Not shown: syncom (the pure build: only its text is typed through openText()); Yjs (no counter that converges); Yjs (memory only — on disk the Yjs row stores every update already); Loro (memory only — on disk the Loro row appends every update already); TinyBase (no counter that converges); PouchDB (no counter that converges); RxDB (Node.js disk storages are Premium); Fireproof (no counter that converges); GUN (no counter that converges); OrbitDB (no counter that converges)." width="760" />

<img src="https://syncomjs.vercel.app/benchmarks/compare-bulk-memory.svg" alt="Insert 1,000 at once, in memory: Add 1,000 records in one call or transaction. Nothing touches the disk. records/s, log scale, higher is better. Not shown: syncom (the pure build: only its text is typed through openText()); GUN (needs its storage adapter to answer in Node.js)." width="760" />

<img src="https://syncomjs.vercel.app/benchmarks/compare-bulk-disk.svg" alt="Insert 1,000 at once, on disk: Add 1,000 records in one call or transaction. Each library's own persistence on node:fs, every write awaited. records/s, log scale, higher is better. Not shown: syncom (the pure build: only its text is typed through openText()); Yjs (memory only — on disk the Yjs row stores every update already); Loro (memory only — on disk the Loro row appends every update already); RxDB (Node.js disk storages are Premium)." width="760" />

<img src="https://syncomjs.vercel.app/benchmarks/compare-sync-disk.svg" alt="Replicate a store, on disk: An empty replica pulls a store of 1,000 records, in process, through the library's own sync protocol, until every record reads back. Each library's own persistence on node:fs, every write awaited. records/s, log scale, higher is better. Not shown: syncom (the pure build: only its text is typed through openText()); Yjs (memory only — on disk the Yjs row stores every update already); Loro (memory only — on disk the Loro row appends every update already); RxDB (Node.js disk storages are Premium); Fireproof (syncs through a cloud or self-hosted gateway only); GUN (syncs over its WebSocket/WebRTC mesh only)." width="760" />

<img src="https://syncomjs.vercel.app/benchmarks/compare-append-memory.svg" alt="Type at the end of a text, in memory: Insert one character at the end of a text that merges by position — the common keystroke. Nothing touches the disk. ops/s, log scale, higher is better. Not shown: TinyBase (no text that merges by position); PouchDB (no text that merges by position); RxDB (no text that merges by position); Fireproof (no text that merges by position); GUN (needs its storage adapter to answer in Node.js); OrbitDB (no text that merges by position)." width="760" />

<img src="https://syncomjs.vercel.app/benchmarks/compare-append-disk.svg" alt="Type at the end of a text, on disk: Insert one character at the end of a text that merges by position — the common keystroke. Each library's own persistence on node:fs, every write awaited. ops/s, log scale, higher is better. Not shown: Yjs (memory only — on disk the Yjs row stores every update already); Loro (memory only — on disk the Loro row appends every update already); TinyBase (no text that merges by position); PouchDB (no text that merges by position); RxDB (Node.js disk storages are Premium); Fireproof (no text that merges by position); GUN (no text that merges by position); OrbitDB (no text that merges by position)." width="760" />

<img src="https://syncomjs.vercel.app/benchmarks/compare-prepend-memory.svg" alt="Type at the start of a text, in memory: Insert one character at the start of the text — every insert anchors into the same spot. Nothing touches the disk. ops/s, log scale, higher is better. Not shown: TinyBase (no text that merges by position); PouchDB (no text that merges by position); RxDB (no text that merges by position); Fireproof (no text that merges by position); GUN (needs its storage adapter to answer in Node.js); OrbitDB (no text that merges by position)." width="760" />

<img src="https://syncomjs.vercel.app/benchmarks/compare-prepend-disk.svg" alt="Type at the start of a text, on disk: Insert one character at the start of the text — every insert anchors into the same spot. Each library's own persistence on node:fs, every write awaited. ops/s, log scale, higher is better. Not shown: Yjs (memory only — on disk the Yjs row stores every update already); Loro (memory only — on disk the Loro row appends every update already); TinyBase (no text that merges by position); PouchDB (no text that merges by position); RxDB (Node.js disk storages are Premium); Fireproof (no text that merges by position); GUN (no text that merges by position); OrbitDB (no text that merges by position)." width="760" />

<img src="https://syncomjs.vercel.app/benchmarks/compare-random-memory.svg" alt="Type anywhere in a text, in memory: Insert one character at a random position of the text (seeded). Nothing touches the disk. ops/s, log scale, higher is better. Not shown: TinyBase (no text that merges by position); PouchDB (no text that merges by position); RxDB (no text that merges by position); Fireproof (no text that merges by position); GUN (needs its storage adapter to answer in Node.js); OrbitDB (no text that merges by position)." width="760" />

<img src="https://syncomjs.vercel.app/benchmarks/compare-random-disk.svg" alt="Type anywhere in a text, on disk: Insert one character at a random position of the text (seeded). Each library's own persistence on node:fs, every write awaited. ops/s, log scale, higher is better. Not shown: Yjs (memory only — on disk the Yjs row stores every update already); Loro (memory only — on disk the Loro row appends every update already); TinyBase (no text that merges by position); PouchDB (no text that merges by position); RxDB (Node.js disk storages are Premium); Fireproof (no text that merges by position); GUN (no text that merges by position); OrbitDB (no text that merges by position)." width="760" />

<img src="https://syncomjs.vercel.app/benchmarks/compare-trace-memory.svg" alt="Replay an editing trace, in memory: The automerge-perf trace: 259,778 keystrokes of a real paper (182,315 inserts, 77,463 deletes) replayed into one text as an editor would send them, the text read back whole at the end. Nothing touches the disk. ops/s, log scale, higher is better. Not shown: TinyBase (no text that merges by position); PouchDB (no text that merges by position); RxDB (no text that merges by position); Fireproof (no text that merges by position); GUN (needs its storage adapter to answer in Node.js); OrbitDB (no text that merges by position)." width="760" />

<img src="https://syncomjs.vercel.app/benchmarks/compare-list-push-memory.svg" alt="Push onto a list, in memory: Add one element at the end of a list of 10,000 that merges by position. Nothing touches the disk. ops/s, log scale, higher is better. Not shown: syncom (the pure build: only its text is typed through openText()); TinyBase (no list that merges by position); PouchDB (no list that merges by position); RxDB (no list that merges by position); Fireproof (no list that merges by position); GUN (needs its storage adapter to answer in Node.js); OrbitDB (no list that merges by position)." width="760" />

<img src="https://syncomjs.vercel.app/benchmarks/compare-list-push-disk.svg" alt="Push onto a list, on disk: Add one element at the end of a list of 10,000 that merges by position. Each library's own persistence on node:fs, every write awaited. ops/s, log scale, higher is better. Not shown: syncom (the pure build: only its text is typed through openText()); Yjs (memory only — on disk the Yjs row stores every update already); Loro (memory only — on disk the Loro row appends every update already); TinyBase (no list that merges by position); PouchDB (no list that merges by position); RxDB (Node.js disk storages are Premium); Fireproof (no list that merges by position); GUN (no list that merges by position); OrbitDB (no list that merges by position)." width="760" />

<img src="https://syncomjs.vercel.app/benchmarks/compare-list-insert-memory.svg" alt="Insert into a list, in memory: Insert one element at a random index of the list (seeded). Nothing touches the disk. ops/s, log scale, higher is better. Not shown: syncom (the pure build: only its text is typed through openText()); TinyBase (no list that merges by position); PouchDB (no list that merges by position); RxDB (no list that merges by position); Fireproof (no list that merges by position); GUN (needs its storage adapter to answer in Node.js); OrbitDB (no list that merges by position)." width="760" />

<img src="https://syncomjs.vercel.app/benchmarks/compare-list-insert-disk.svg" alt="Insert into a list, on disk: Insert one element at a random index of the list (seeded). Each library's own persistence on node:fs, every write awaited. ops/s, log scale, higher is better. Not shown: syncom (the pure build: only its text is typed through openText()); Yjs (memory only — on disk the Yjs row stores every update already); Loro (memory only — on disk the Loro row appends every update already); TinyBase (no list that merges by position); PouchDB (no list that merges by position); RxDB (Node.js disk storages are Premium); Fireproof (no list that merges by position); GUN (no list that merges by position); OrbitDB (no list that merges by position)." width="760" />

<img src="https://syncomjs.vercel.app/benchmarks/compare-list-remove-memory.svg" alt="Remove from a list, in memory: Remove the element at a random index, then push one, so the list keeps its length: one op is both. Nothing touches the disk. ops/s, log scale, higher is better. Not shown: syncom (the pure build: only its text is typed through openText()); TinyBase (no list that merges by position); PouchDB (no list that merges by position); RxDB (no list that merges by position); Fireproof (no list that merges by position); GUN (needs its storage adapter to answer in Node.js); OrbitDB (no list that merges by position)." width="760" />

<img src="https://syncomjs.vercel.app/benchmarks/compare-list-remove-disk.svg" alt="Remove from a list, on disk: Remove the element at a random index, then push one, so the list keeps its length: one op is both. Each library's own persistence on node:fs, every write awaited. ops/s, log scale, higher is better. Not shown: syncom (the pure build: only its text is typed through openText()); Yjs (memory only — on disk the Yjs row stores every update already); Loro (memory only — on disk the Loro row appends every update already); TinyBase (no list that merges by position); PouchDB (no list that merges by position); RxDB (Node.js disk storages are Premium); Fireproof (no list that merges by position); GUN (no list that merges by position); OrbitDB (no list that merges by position)." width="760" />

<img src="https://syncomjs.vercel.app/benchmarks/compare-list-set-memory.svg" alt="Set a list element, in memory: Give the element at a random index a new value — an element of its own, not a delete and an insert. Nothing touches the disk. ops/s, log scale, higher is better. Not shown: syncom (the pure build: only its text is typed through openText()); Yjs (no element of its own to set); TinyBase (no list that merges by position); PouchDB (no list that merges by position); RxDB (no list that merges by position); Fireproof (no list that merges by position); GUN (needs its storage adapter to answer in Node.js); OrbitDB (no list that merges by position)." width="760" />

<img src="https://syncomjs.vercel.app/benchmarks/compare-list-set-disk.svg" alt="Set a list element, on disk: Give the element at a random index a new value — an element of its own, not a delete and an insert. Each library's own persistence on node:fs, every write awaited. ops/s, log scale, higher is better. Not shown: syncom (the pure build: only its text is typed through openText()); Yjs (no element of its own to set); Yjs (memory only — on disk the Yjs row stores every update already); Loro (memory only — on disk the Loro row appends every update already); TinyBase (no list that merges by position); PouchDB (no list that merges by position); RxDB (Node.js disk storages are Premium); Fireproof (no list that merges by position); GUN (no list that merges by position); OrbitDB (no list that merges by position)." width="760" />

<img src="https://syncomjs.vercel.app/benchmarks/compare-list-move-memory.svg" alt="Move a list element, in memory: Move the element at a random index to another random index — the element itself, merged once. Nothing touches the disk. ops/s, log scale, higher is better. Not shown: syncom (the pure build: only its text is typed through openText()); Yjs (no move); Automerge (no move); TinyBase (no list that merges by position); PouchDB (no list that merges by position); RxDB (no list that merges by position); Fireproof (no list that merges by position); GUN (needs its storage adapter to answer in Node.js); OrbitDB (no list that merges by position)." width="760" />

<img src="https://syncomjs.vercel.app/benchmarks/compare-list-move-disk.svg" alt="Move a list element, on disk: Move the element at a random index to another random index — the element itself, merged once. Each library's own persistence on node:fs, every write awaited. ops/s, log scale, higher is better. Not shown: syncom (the pure build: only its text is typed through openText()); Yjs (no move); Yjs (memory only — on disk the Yjs row stores every update already); Automerge (no move); Loro (memory only — on disk the Loro row appends every update already); TinyBase (no list that merges by position); PouchDB (no list that merges by position); RxDB (Node.js disk storages are Premium); Fireproof (no list that merges by position); GUN (no list that merges by position); OrbitDB (no list that merges by position)." width="760" />

</details>

**In memory**

| Library | Insert a record<br><sub>ops/s</sub> | Update a field<br><sub>ops/s</sub> | Read a record<br><sub>ops/s</sub> | Increment a counter<br><sub>ops/s</sub> | Insert 1,000 at once<br><sub>records/s</sub> | Replicate a store<br><sub>records/s</sub> | Type at the end of a text<br><sub>ops/s</sub> | Type at the start of a text<br><sub>ops/s</sub> | Type anywhere in a text<br><sub>ops/s</sub> | Replay an editing trace<br><sub>ops/s</sub> | Push onto a list<br><sub>ops/s</sub> | Insert into a list<br><sub>ops/s</sub> | Remove from a list<br><sub>ops/s</sub> | Set a list element<br><sub>ops/s</sub> | Move a list element<br><sub>ops/s</sub> |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **syncom**<br><sub>core + text + sync, memory() · v0.0.1</sub> | 42,800 | 106,000 | 848,000 | 109,000 | 40,600 | 73,400 | 74,200 | 47,500 | 37,900 | 158,000 | 42,100 | 25,400 | 22,500 | 48,300 | 19,900 |
| **syncom**<br><sub>core + text + sync, typed through openText(), memory() · v0.0.1</sub> | — | — | — | — | — | — | 322,000 | 93,900 | 39,800 | 170,000 | — | — | — | — | — |
| **syncom**<br><sub>/all: signed, chained, memory() · v0.0.1</sub> | 15,400 | 19,200 | 821,000 | 19,400 | 25,100 | 22,000 | 17,900 | 15,500 | 13,400 | 38,000 | 15,900 | 13,200 | 7,870 | 15,800 | 11,000 |
| Yjs<br><sub>Y.Doc, a Y.Map per record · v13.6.33</sub> | 204,000 | 354,000 | 3,770,000 | — | 217,000 | 99,800 | 342,000 | 461,000 | 27,700 | 52,000 | 15,100 | 26,000 | 2,200 | — | — |
| Yjs<br><sub>Y.Doc, every update encoded (an update listener) · v13.6.33</sub> | 111,000 | 211,000 | 3,540,000 | — | 145,000 | 82,000 | 31,600 | 251,000 | 26,400 | 46,000 | 15,400 | 25,700 | 2,270 | — | — |
| Automerge<br><sub>Automerge.change, Counter · v3.5.0</sub> | 497 | 1,880 | 9,860,000 | 1,830 | 8,500 | 21,100 | 23,400 | 21,500 | 20,600 | 17,300 | 2,280 | 5,480 | 1,470 | 1,900 | — |
| Loro<br><sub>LoroDoc, a LoroMap per record · v1.16.4</sub> | 33,100 | 368,000 | 284,000 | 307,000 | 75,400 | 101,000 | 609,000 | 437,000 | 294,000 | 471,000 | 520,000 | 430,000 | 230,000 | 418,000 | 330,000 |
| Loro<br><sub>LoroDoc, every commit exported (subscribeLocalUpdates) · v1.16.4</sub> | 11,800 | 98,200 | 280,000 | 99,200 | 67,200 | 103,000 | 107,000 | 97,600 | 87,400 | 97,800 | 102,000 | 101,000 | 48,900 | 107,000 | 91,300 |
| TinyBase<br><sub>MergeableStore · v10.0.1</sub> | 22,300 | 97,300 | 1,410,000 | — | 21,600 | 11,400 | — | — | — | — | — | — | — | — | — |
| PouchDB<br><sub>pouchdb-adapter-memory · v9.0.0</sub> | 19,900 | 8,270 | 29,400 | — | 69,900 | 17,300 | — | — | — | — | — | — | — | — | — |
| RxDB<br><sub>memory storage · v17.6.0</sub> | 88,900 | 47,600 | 281,000 | — | 1,860,000 | 59,300 | — | — | — | — | — | — | — | — | — |
| Fireproof<br><sub>memory:// store · v0.24.19</sub> | 313 | 350 | 664 | — | 20,200 | — | — | — | — | — | — | — | — | — | — |
| OrbitDB<br><sub>documents, memory blockstore · v4.0.0</sub> | 995 | 29.5 | 78.1 | — | 1,020 | 206 | — | — | — | — | — | — | — | — | — |

**On disk**

| Library | Insert a record<br><sub>ops/s</sub> | Update a field<br><sub>ops/s</sub> | Read a record<br><sub>ops/s</sub> | Increment a counter<br><sub>ops/s</sub> | Insert 1,000 at once<br><sub>records/s</sub> | Replicate a store<br><sub>records/s</sub> | Type at the end of a text<br><sub>ops/s</sub> | Type at the start of a text<br><sub>ops/s</sub> | Type anywhere in a text<br><sub>ops/s</sub> | Push onto a list<br><sub>ops/s</sub> | Insert into a list<br><sub>ops/s</sub> | Remove from a list<br><sub>ops/s</sub> | Set a list element<br><sub>ops/s</sub> | Move a list element<br><sub>ops/s</sub> |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **syncom**<br><sub>core + text + sync, node:fs · v0.0.1</sub> | 5,410 | 22,100 | 885,000 | 22,700 | 6,310 | 6,540 | 30,400 | 24,500 | 20,700 | 16,600 | 10,900 | 10,600 | 14,300 | 8,560 |
| **syncom**<br><sub>core + text + sync, typed through openText(), node:fs · v0.0.1</sub> | — | — | — | — | — | — | 262,000 | 93,200 | 40,700 | — | — | — | — | — |
| **syncom**<br><sub>/all: signed, chained, node:fs · v0.0.1</sub> | 4,300 | 7,000 | 878,000 | 7,420 | 6,350 | 5,360 | 12,000 | 10,600 | 9,620 | 7,480 | 5,700 | 4,640 | 6,280 | 4,650 |
| Yjs<br><sub>y-leveldb · v13.6.33</sub> | 17,900 | 20,400 | 3,780,000 | — | 133,000 | 49,300 | 19,400 | 20,600 | 12,300 | 10,500 | 12,000 | 2,070 | — | — |
| Automerge<br><sub>automerge-repo, NodeFS storage · v3.5.0</sub> | 459 | 1,130 | 10,100,000 | 1,140 | 7,110 | 2,960 | 2,870 | 2,990 | 2,880 | 1,510 | 2,210 | 850 | 1,350 | — |
| Loro<br><sub>updates appended to a file · v1.16.4</sub> | 19,800 | 39,200 | 291,000 | 39,800 | 63,400 | 95,000 | 39,500 | 40,800 | 40,100 | 42,300 | 41,000 | 20,100 | 42,200 | 39,200 |
| TinyBase<br><sub>MergeableStore, file persister · v10.0.1</sub> | 165 | 282 | 1,330,000 | — | 14,100 | 10,600 | — | — | — | — | — | — | — | — |
| PouchDB<br><sub>LevelDB (Node default) · v9.0.0</sub> | 22,900 | 8,310 | 38,600 | — | 63,100 | 14,600 | — | — | — | — | — | — | — | — |
| Fireproof<br><sub>file:// store · v0.24.19</sub> | 289 | 301 | 686 | — | 19,500 | — | — | — | — | — | — | — | — | — |
| GUN<br><sub>RAD on node:fs · v0.2020.1241</sub> | 3.67 | 3.76 | 811 | — | 2,010 | — | — | — | — | — | — | — | — | — |
| OrbitDB<br><sub>documents, LevelDB · v4.0.0</sub> | 890 | 15.5 | 75.7 | — | 881 | 183 | — | — | — | — | — | — | — | — |

_Apple M3 Max · 16 cores · Node v24.14.1 · median of 5 × 1 s samples (5 rounds for a batch or a replication), each library in a fresh process · 2026-10-31. Medians, rounded to three significant figures; — where the library has no such operation, no such storage, or no in-process sync, failed where it did not finish twice (the chart above says why)._

<!-- bench:compare:end -->

### Cold start

<!-- bench:coldstart:start -->
<!-- generated by `pnpm bench:report` from bench/results — edit the results, not this block -->

<img src="https://syncomjs.vercel.app/benchmarks/coldstart.svg" alt="Cold start: Load the library, open a store of 1,000 records on disk, read one: a fresh process, median of 10 runs. Lower is better." width="760" />

<!-- bench:coldstart:end -->

### Bundle size

<!-- bench:size:start -->
<!-- generated by `pnpm bench:report` from bench/results — edit the results, not this block -->

<img src="https://syncomjs.vercel.app/benchmarks/size.svg" alt="Bundle size: What a browser app ships to keep records on the device and sync them (esbuild, minified, tree-shaken, the network client left out), min+gzip, WebAssembly included. Lower is better." width="760" />

| Library | What is bundled | min | min+gzip |  |
| --- | --- | ---: | ---: | --- |
| GUN<br><sub>gun@0.2020.1241</sub> | gun (localStorage; its WebSocket mesh is built in) | 42.2 KB | 17.1 KB |  |
| TinyBase<br><sub>tinybase@10.0.1</sub> | MergeableStore + IndexedDB persister + custom synchronizer | 56.4 KB | 23.8 KB |  |
| Yjs<br><sub>yjs@13.6.33, y-indexeddb@9.0.12, y-protocols@1.0.7</sub> | yjs + y-indexeddb + y-protocols/sync | 80.2 KB | 24.5 KB |  |
| PouchDB<br><sub>pouchdb-browser@9.0.0</sub> | pouchdb-browser | 117.8 KB | 40.4 KB | pouchdb-browser carries its HTTP adapter (the CouchDB client) with it |
| RxDB<br><sub>rxdb@17.6.0, dexie@4.4.6, rxjs@7.8.2</sub> | rxdb + Dexie storage + replication | 282.3 KB | 90.1 KB |  |
| **syncom**<br><sub>@alexify/syncom@0.0.1</sub> | the core + IndexedDB engine + the sync plugin + the wrpc link adapter | 404.6 KB | 139.6 KB | records, counters and sets, the op log and the sync protocol; texts and schemas are plugins of their own |
| Fireproof<br><sub>@fireproof/core@0.24.19</sub> | @fireproof/core | 784.2 KB | 204.0 KB |  |
| OrbitDB<br><sub>@orbitdb/core@4.0.0, helia@6.1.4, libp2p@3.5.1, @libp2p/gossipsub@15.0.23, blockstore-idb@4.0.1</sub> | @orbitdb/core + helia + libp2p, IndexedDB blockstore | 1185.6 KB | 353.7 KB | createHelia brings Helia's default libp2p configuration with it |
| Loro<br><sub>loro-crdt@1.16.4</sub> | loro-crdt (no persistence of its own) | 3405.0 KB<br><sub>WebAssembly 3319.1 KB</sub> | 1114.8 KB |  |
| Automerge<br><sub>@automerge/automerge@3.5.0, @automerge/automerge-repo@2.6.0-alpha.3, @automerge/automerge-repo-storage-indexeddb@2.6.0-alpha.3</sub> | automerge-repo + IndexedDB storage | 3744.5 KB<br><sub>WebAssembly 3558.8 KB</sub> | 1171.9 KB |  |

<!-- bench:size:end -->

### syncom's own hot paths

<!-- bench:engine:start -->
<!-- generated by `pnpm bench:report` from bench/results — edit the results, not this block -->

<img src="https://syncomjs.vercel.app/benchmarks/engine-storage.svg" alt="Database: syncom's own benchmarks: The public API end to end on node:fs: a write is an op appended to the log, a record file and a block. ops/s, log scale, higher is better." width="760" />

<!-- bench:engine:end -->

## Browser usage

The `browser` export condition selects `browser.js` automatically — no bundler
configuration needed.

<!-- example: docs/examples/readme-browser.mjs#esm -->
```js
import { createDatabase, diff, merge } from '@alexify/syncom';
```

Crypto is asynchronous there (`calculateHash`, `encrypt`, `decrypt`, `sign` and
`verify` return promises), and a database names the engine it stores through, so that a
page ships one alone: `createDatabase({ path, engine: idbEngine() })` from
`@alexify/syncom/idb` for IndexedDB, or `engine: filesEngine()` from `@alexify/syncom/fs` for
the origin-private filesystem, which `@alexify/syncom/all` opens by default. `browser.d.ts`
declares those signatures separately. A browser node dials the mesh through
`@alexify/syncom/wrpc` like any other, and hosts for its peers over WebRTC with the `host` plugin.
See [Browser](https://syncomjs.vercel.app/guide/browser-storage).

## Status

0.0.1 — a pre-release, not published to npm, and there is no release until the package does what it is meant
to; the API may still change. Everything on this page works today and is covered by the test suite, including
replication over real wrpc WebSockets. Known limits — a counter straddling a concurrent reset, encrypted records
staying local — are on the
[Sync](https://syncomjs.vercel.app/reference/wire#guarantees-and-limits) page.

## Documentation

- [Why syncom?](https://syncomjs.vercel.app/guide/why) ·
  [Compared with alternatives](https://syncomjs.vercel.app/guide/comparison) ·
  [Compared with RxDB](https://syncomjs.vercel.app/guide/vs-rxdb) ·
  [Compared with CRDT libraries](https://syncomjs.vercel.app/guide/vs-crdt) ·
  [Benchmarks](https://syncomjs.vercel.app/guide/benchmarks) ·
  [Architecture](https://syncomjs.vercel.app/guide/architecture)
- [Overview](https://syncomjs.vercel.app/guide/) ·
  [Quickstart](https://syncomjs.vercel.app/guide/quickstart) ·
  [Installation](https://syncomjs.vercel.app/guide/install) ·
  [TypeScript](https://syncomjs.vercel.app/guide/typescript)
- [Database](https://syncomjs.vercel.app/guide/database) ·
  [Schema](https://syncomjs.vercel.app/guide/schema) ·
  [Collection](https://syncomjs.vercel.app/guide/collection) ·
  [Document](https://syncomjs.vercel.app/guide/document) ·
  [Query](https://syncomjs.vercel.app/guide/query) ·
  [Fields that merge](https://syncomjs.vercel.app/guide/fields)
- [Storage overview](https://syncomjs.vercel.app/guide/storage) ·
  [Encryption](https://syncomjs.vercel.app/guide/encryption) ·
  [Several tabs](https://syncomjs.vercel.app/guide/leader-election)
- [Sync engine](https://syncomjs.vercel.app/guide/replication) ·
  [Partial sync](https://syncomjs.vercel.app/guide/partial-sync) ·
  [WebSocket](https://syncomjs.vercel.app/guide/replication-websocket) ·
  [WebRTC](https://syncomjs.vercel.app/guide/replication-webrtc) ·
  [Connectors](https://syncomjs.vercel.app/guide/connectors) ·
  [Hosting a node](https://syncomjs.vercel.app/guide/server) ·
  [Scaling](https://syncomjs.vercel.app/guide/server-scaling)
- [Transactions and conflicts](https://syncomjs.vercel.app/guide/transactions-conflicts) ·
  [The operation log](https://syncomjs.vercel.app/guide/operation-log) ·
  [The sync protocol](https://syncomjs.vercel.app/guide/sync-protocol)
- [Lists](https://syncomjs.vercel.app/guide/lists) ·
  [Text](https://syncomjs.vercel.app/guide/text) ·
  [Trees](https://syncomjs.vercel.app/guide/trees) ·
  [Editors](https://syncomjs.vercel.app/guide/editors) ·
  [Versions and history](https://syncomjs.vercel.app/guide/versions) ·
  [Hooks and events](https://syncomjs.vercel.app/guide/hooks) ·
  [Signing](https://syncomjs.vercel.app/guide/signing) ·
  [Audit chain](https://syncomjs.vercel.app/guide/chain) ·
  [OpenTelemetry](https://syncomjs.vercel.app/guide/telemetry)
- [API reference](https://syncomjs.vercel.app/reference/api) ·
  [Wire format](https://syncomjs.vercel.app/reference/wire)

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md).

```bash
pnpm install
pnpm test              # node --test, recursive over tests/
pnpm test:coverage     # c8 over src/
pnpm test:types        # tsd against the .d.ts files
pnpm lint              # oxlint
pnpm format            # oxfmt (format:check in CI)
pnpm size              # bundle-size report; a browser budget exceeded fails the run
pnpm bench             # every script in bench/ (--save writes bench/results/engine.json)
pnpm bench:compare:install && pnpm bench:compare   # against the alternatives
pnpm bench:report      # the charts and the tables of the docs and this README
pnpm docs:comparison   # the comparison matrix from docs/comparison.json
pnpm docs:dev          # the VitePress site
```

## Changelog

See [CHANGELOG.md](./CHANGELOG.md).

## Security

See [SECURITY.md](./SECURITY.md). Report vulnerabilities privately — do not
open a public issue.

## License

[MIT](./LICENSE) © Alexis Technologies
