# src/branch/CLAUDE.md — Branches

A fork opened through the parent's constructor, a merge as a push. The rules of the core — the op model, the write paths, own keys, the log — are in [src/CLAUDE.md](../CLAUDE.md); what holds for the whole repository is in [CLAUDE.md](../../CLAUDE.md).

## Layout

```
src/branch/branch.js      the @alexify/syncom/branch subpath — fork a storage, merge either way; never requires database.js
```

## Rules

- **A branch is a storage; a merge is a push.** `src/branch/branch.js` opens the
  fork through `parent.constructor` (the subpath bundles no engine), never
  copies the directory (a copied identity is `SELF`/`ALX_ERR_REWOUND`), gives it
  `retention: { ops: 0 }` + `autoStart: false`, joins the parent's (or the
  tag's) snapshot pages and adopts the vector. `merge` = `outbound(source.log,
{ exclude: into.nodeId, vector: into.vector, own: source.nodeId,
allStreams: true })` → `into.applyRemote(page, { via: { url: null, node },
adoptFrom: source })` — the one selection `#pushFromLog` uses too
  (`src/replication/outbound.js`; change one, change both: a push asks `first` of the
  sender's own streams, a merge of EVERY stream, and joins as state when one
  is out of reach). No-echo is `exclude` on `origin`/`from`, `hasInVector`, and a joined state the
  receiver's vector covers left out whole (`coveredBy`, src/sync/CLAUDE.md);
  never filter inside a stream. `drop()` refuses a storage without `branch.json`
  (`sweep` is the shared remover, used by a failed `branch()` too), and
  `branch()` refuses a path that holds files: another storage is never taken
  over.
- **The bytes of the attachments go with the records, and what is nowhere is named.** A branch's blobs keyspace is its
  path's alone, so records joined by themselves named files it did not have, and a merge back named the draft's in a
  parent that had none. `carrierOf` hands every page over behind the bytes it names (`landBehind` of
  src/blobs/carry.js; the source's by `carriedFrom`, which holds each at the SOURCE too: a fork of a version reads
  blobs no live record names). Copied at the fork, never read through to the parent (the owner's decision,
  2026-12-15): a branch is a storage of its own, opened again without its parent, and a parent's sweep knows nothing
  of it. `missing` is asked of the receiver's records AT THE END (`isNamed`, what is held for a newer version too): an
  op names what a later op took off, and its bytes may be swept by then. `attachments: false` is the fork's alone; a
  merge always carries. `branch.json` counts them and names a hundred: it is read whole at every `branchInfo()`.
- **A fork, a merge and a drop are a line each, and one that fell halfway says how far it came.** `done` (`nothingYet`) is
  counted as pages land, so `branch.merge.failed` tells what stays; the fork is said by the parent, the merge by the side
  that took it, the drop by the branch. A rollback of a fork that fails is `branch.sweep.failed`: its files are the
  reason the next `branch()` at that path is refused.
- **A branch is one writer's.** `branch()` over a database several instances write (`writers: 'many'`) is
  `ALX_ERR_MANY_WRITERS` (`details.feature: 'branch'`), asked of `parent.stats().writers` before anything is read: a
  fork is read off one writer's log and catalog at a point no other instance moves.
