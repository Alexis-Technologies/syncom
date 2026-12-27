---
layout: home

title: syncom
titleTemplate: Distributed data sync engine for Node.js and the browser

hero:
  name: syncom
  text: Distributed Data Sync Engine
  tagline: Replicate application data between servers, browsers and peers. Every write is an op in a persisted log, so peers resume where they stopped, newcomers bootstrap from a snapshot, and every replica converges without a coordinator. Storage, schema and queries are included, and there are no runtime dependencies.
  image:
    src: /logo-mark.svg
    alt: syncom
  actions:
    - theme: brand
      text: Get started
      link: /guide/quickstart
    - theme: alt
      text: Why syncom?
      link: /guide/why
    - theme: alt
      text: Coming from RxDB
      link: /guide/vs-rxdb
    - theme: alt
      text: Compare with alternatives
      link: /guide/comparison

features:
  - icon: 🔄
    title: Ops that converge
    details: "Every write is an op: last-writer-wins per field, counters whose increments add up across nodes, sets that keep every concurrent add, lists and text that merge by position with marks and cursors, trees whose moves never form a cycle, tombstones that a newer write revives. Applied in any order, any number of times, every node ends up with the same records."
    link: /guide/fields
    linkText: Fields that merge
  - icon: ⏯️
    title: Resume and bootstrap
    details: "A peer that reconnects picks up from the last event id it saw. One that was away longer than the host keeps its log, or a new one, joins from a streamed snapshot, a page at a time."
    link: /guide/replication
    linkText: Sync engine
  - icon: 🕸️
    title: Mesh, hubs, WebRTC
    details: "Every node can dial and host: a hub on a server, a tab that dials it, browsers that reach each other over WebRTC, hubs in several regions that dial each other. There is no coordinator and no service to run."
    link: /guide/server-scaling
    linkText: Scaling
  - icon: 🎯
    title: Scopes the host enforces
    details: "Partial replication: a record belongs to a scope and a peer is granted scopes. The host drops the ops a peer may not write, and its feed and snapshots serve only what that peer may read."
    link: /guide/partial-sync
    linkText: Partial sync
  - icon: 🔌
    title: wrpc as the transport
    details: "Mount storage.sync.unit() on a wrpc server and dial it with a WrpcClient, over WebSocket or a WebRTC peer link. Reconnects, resumable subscriptions, binary snapshot streams and rate limits come from wrpc."
    link: /guide/replication-websocket
    linkText: WebSocket transport
  - icon: 💾
    title: Database with schema and queries
    details: "Records on node:fs, OPFS, IndexedDB or memory. A metaschema, Standard Schema or ajv validator runs on every write and on every hub, versions ride on ops, and Mango queries come with indexes, unique keys, watch() and fuzzy full-text search."
    link: /guide/database
    linkText: Database
  - icon: 🔗
    title: A signed log you can verify, read back and purge
    details: "With the signing plugin every op is signed by its origin, whose node id is its Ed25519 key, so any peer verifies it through any relay; with the chain plugin writes are committed to a hash-linked chain that reads re-check. The log reads back: a record at any version it retains, tags of the whole storage, diff and restore, an undo stack, branches that merge back. purge() scrubs a payload out of it, and repair(sid) rebuilds a record from it."
    link: /guide/versions
    linkText: Versions and history
  - icon: 📈
    title: Observable and hookable
    details: "Hooks run your code inside a write, a read or a peer's batch, and events can never break one. OpenTelemetry spans and metrics come from what you inject, and every failure is a SyncomError with a code."
    link: /guide/telemetry
    linkText: OpenTelemetry
  - icon: 📦
    title: Zero dependencies, a core and blocks
    details: "Nothing is installed with it. The same API on Node.js and in the browser, picked by the browser export condition. The core is about 78 KB min+gzip and the rest are blocks you import: lists and text, trees, signing, the audit chain, sync, versions, undo, branches, search. Every entry point is held to a budget in CI (`node scripts/size.js`)."
    link: /guide/install
    linkText: Installation
---

<script setup>
import BenchCompare from './.vitepress/theme/components/BenchCompare.vue';
</script>

## Benchmarks

syncom is measured against Yjs, Automerge, Loro, TinyBase, PouchDB, RxDB, Fireproof, GUN and
OrbitDB on the same scenarios, in memory and on disk. Each library runs in a fresh process, is used
the way its documentation shows, and is checked to give the right answer before it is timed. The
chart shows an empty replica pulling a store of 1,000 records; pick another scenario or storage.
syncom has the fastest cold start (about 50 ms) and serves about 900,000 reads a second from
its cache. Its writes cost more, because each one is signed, logged, filed, catalogued and
chained — on disk about 4,800 new records a second, where the LevelDB-backed libraries do about
20,000 — and a replica verifies every op it receives, which holds a pull in memory to about
22,000 records a second, where Yjs and Loro do about 100,000.

<BenchCompare kind="sync" line="memory" />

[Every scenario, the method, the cold start, the bundle sizes and syncom's own benchmarks →](/guide/benchmarks)
