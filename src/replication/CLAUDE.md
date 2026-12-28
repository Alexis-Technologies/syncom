# src/replication/CLAUDE.md — Another node's state, taken

A peer's page, a joined snapshot and the word that comes with it, a refused op undone, and what a push picks of a log. The write paths, the op model and
what enters a node are the core's rules, in [src/CLAUDE.md](../CLAUDE.md); the link they come over is [src/sync/CLAUDE.md](../sync/CLAUDE.md)'s and
[src/host/CLAUDE.md](../host/CLAUDE.md)'s; what holds for the whole repository is in [CLAUDE.md](../../CLAUDE.md).

## Layout

```
src/replication/replication.js @alexify/syncom/replication — the replication plugin: its `replication` hook is the paths below, frozen; `outbound` — requires apply.js, handed.js, join.js, outbound.js, undo.js,
                          word.js only
src/replication/apply.js  a peer's batch: admit → apply one by one → persist → announce (`storage.applyRemote`)
src/replication/join.js   mergeBatch, a snapshot page joined as merges (`storage.mergeSnapshot`); adopt, the vector it covers (`adoptVector`, a rewound stream's); entryOfRecord, a record taken outside a page
src/replication/handed.js recordsOf, readableOf — the records handed over beside refused ops — requires snapshot.js, hold.js, vector.js, shape.js only
src/replication/undo.js   undo — a record without the ops of it a host refused, laid by no op — requires refold.js, join.js, remake.js, ops.js, shape.js, symbols.js only
src/replication/remake.js remade, a record as if some ops of it had never been: the host's with this log's ops past its vector over it, or the log alone — requires ops.js, log.js, refold.js, vector.js and shape.js only
src/replication/word.js   what a peer's word on a state it joined tells and on what proof: newsOf, sayingOf, takenOf, tellWords, proofsOf — requires vector.js, scope.js, header.js, shape.js, crypto/digest.js, errors.js only
src/replication/outbound.js outbound(log, { exclude, vector, scopes, own }) — the ops a receiver lacks, the first retained seq per own stream; a push and a branch merge both pick with it — requires
                          scope.js, vector.js only
```

## Rules

- **The core takes nothing of another node by itself.** A database that never syncs carries none of this folder:
  `applyRemote()`, `mergeSnapshot()` and `adoptVector()` run through the `replication` hook (`#replicate` and `#paths` in
  src/database.js) and are ALX_ERR_PLUGIN_MISSING without it; `sync` brings the same hook, so nobody who syncs names
  this plugin. What only READS this node's state is the core's (src/snapshot.js: a dump, a view of the past), and so is
  what a database left by a peer still needs without it — a held op's version reached (src/hold.js), the proofs the log
  lets go of (src/proofs.js: `OpLog` keeps them as it compacts), a record made again from the log (src/refold.js).
  Nothing of the core requires this folder: tests/package/blocks.test.js walks it.
- **A path is a function of the lent `core`.** It holds no state of its own and reaches the storage through what
  `Database#lend` names alone; what it needs beside that is lent on purpose (tests/package/core-surface.test.js) — `lay`
  and `relaid` are what an op undone is written through, since no op says it.
- **What a node joined as state is numbered by source and scope, and its word for it is its own.** `opKey`
  (src/vector.js) gives a `merge` the stream `origin@~@from@scope`: a peer is never sent its own state back nor a scope
  it does not take, and in ONE stream for them all every such op was a hole — a client of one scope behind a hub that
  had bootstrapped, or had a dump merged into it, refused what followed as gaps and was left with next to nothing. So a
  stream is withheld whole or sent whole (`outbound`); never filter ops INSIDE one. The `advance` grants only where
  `op.origin === adoptFrom` (never loosen it: a peer whose word moved a vector could have any node's later ops dropped
  as duplicates), by ONE rule, `takenOf` (src/replication/word.js: a page's, a snapshot's, a forwarding hub's, a shadow's — the copy
  that forgot the scopes held another client's ops back), and `vouch` (src/replication/apply.js) says it again as this node's own,
  of what it took, RIGHT BEHIND the host's in the log — the source's next op may be the next of the same page. Relayed
  as it came it said nothing to the node after, and two nodes from a bootstrap every later op was lost. A word is an op
  A SCOPE (`sayingOf`), in the stream of that scope's merges: whoever holds it holds the state it speaks of. It grants
  WHENEVER its origin is the one read, a DUPLICATE too (`admit`): relayed by another node first, or read for fewer
  scopes, it was logged granting nothing, and never granted again. A host that names a pusher only now has the pusher's
  word in its vector and is never offered it, so `#sayAgain` (the manager) sends the same op once a stream and a hello —
  never a new one, which would cover ops this log let go of and the host never had. A word is taken on PROOF, a stream
  at a time: the header and signature of an op of it at the seq named or past it (`proofOf`, src/header.js), in the op's
  `proofs` and on a snapshot's first page; one that does not check refuses its stream, none does under `'require'`
  (`ALX_ERR_WORD_UNPROVEN`). Said again by everybody who took it, an unproven word silenced a writer at every node
  behind one host that lied. The proofs stay with the speaker (`hear` takes them off a word handed on), and
  src/proofs.js keeps those of the streams the log holds no op of. `adoptFrom` is the host a feed is read from; over a
  shared log the hub that appended the entry (`#apply`, a page's `by`: the hubs are one host between them, and
  `#relayed`, a snapshot's vector, moves with a hub's own word); on a push only a session the unit names in `relays` and
  that proved its key (`isRelay`; an inbox entry's `relay` carries it to the writer).
- **A joined state never goes to a receiver that has it** (`coveredBy`, src/replication/outbound.js): every stream of it in the
  peer's scopes ends in a word the receiver's vector covers. Told by the VECTOR alone, never by who the state came from:
  a client that joined one hub of a shared log and reconnected to another handed it the whole state, and the hub handed
  that to every client — 80 000 merges for 20 clients of 200 records. A list of the hubs' ids would not do: a shared
  log's `epoch` is its topic's name, the same in two clusters, and the second would never be given the state. Such a
  stream is as good as acked (this log's retention waits for none of it), and one the receiver was sent a part of is
  sent to its end. `#fanOut` keeps silent on it until a word says more than the host has; the push then is by the
  vector, the stream from its start.
