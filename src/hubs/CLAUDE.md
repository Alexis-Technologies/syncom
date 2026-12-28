# src/hubs/CLAUDE.md — The hubs of a shared log

Several hosts over one log of a broker (`sync.sharedLog`): the relay, the consumer, a hub that cannot write, and what the hubs say to each other. What a host is, its sessions, scopes and feeds, is in [src/host/CLAUDE.md](../host/CLAUDE.md); what holds for the whole repository is in [CLAUDE.md](../../CLAUDE.md).

## Layout

```
src/hubs/hubs.js          @alexify/syncom/hubs — the hubs plugin: the hosting side (src/host/hosting.js) is made with its `[HUBS]`, the options of `sync.sharedLog` and the hub — requires shared.js, shared-log.js, halves.js only
src/hubs/shared.js        SharedHub — the hubs' shared log (`sync.sharedLog`): the relay (what this hub accepts → the topic, a batch an entry), the consumer (the topic and the inbox → applyRemote; a
                          read-only hub shadows the vector), the marker a snapshot is positioned at, a read-only hub's forwarded push, what its pages named (expect/expects) and the bytes a follower
                          kept (landed → the inbox); normalizeShared — requires protocol.js, shared-log.js, entry.js, feed.js, words.js, vector.js, shape.js, errors.js, hooks.js,
                          random.js, symbols.js, sleep.js only
src/hubs/entry.js         what an entry of the topic says: the one writer of its text (entryText, inboxText, refusedText…) and its one reader (parseEntry) — requires wire.js, revocations.js, shape.js only
src/hubs/feed.js          what a unit serves over the log in place of its own: sharedChanges, positioned — handed to the host by the hub (`SharedHub.changes`), so a host without one carries neither —
                          requires entry.js, wire.js, rules.js, rights.js, sessions.js, scope.js, sleep.js, symbols.js only
src/hubs/shared-log.js    isSharedLog — the shared-log contract (wrpc BrokerLog shape: append/read/parseId); the root barrel exports it — no requires
src/hubs/words.js         WordQueue — what a hub says to the others beside its ops, a key each on disk until the topic took it — no requires
```

## Rules

- **The shared log is a bus, never a second log.** Several writers host over it alone (`unit()` without one is
  ALX_ERR_MANY_WRITERS `hosting`: a slot's log is one instance's writes). What a hub appends to the topic
  (src/hubs/shared.js) is what its own log already holds — every op it accepted, per `#fanOut`, except what came
  FROM the topic (`via.shared`) — and what it applies from the topic goes through `applyRemote` like a push
  (`via`/`peer` the appending hub, `bound` the inbox entry's scopes; `adoptFrom` as the rule of a word in src/sync/CLAUDE.md says). The
  topic's ids are the positions a client resumes by, so a hub over a shared log answers `epoch: shared:<topic>` at
  hello, serves `changes` from the topic alone (one page per entry, labelled with the entry's id — never split: a resume
  would skip the rest; through `SharedHub.read()`: the consumer's one read of the log serves every feed from the ring of
  the entries it passed last, `RING`, woken as it passes — a feed whose cursor is behind the ring, ahead of the consumer
  or on a stopped hub reads the log its own way until an entry the ring holds comes by; the ring is one run of the
  topic, begun anew where the consumer lost its place (`#ringLost`): the oldest entry laid behind the last one passed
  had every feed go on over the hole, a pipeline's 1 450 records never handed over and nothing said), tells a
  subscription with no cursor to bootstrap, and positions a snapshot's first page at a marker it appended (`mark()`: the
  tick's batch flushed first and the marker chained behind every append, refused `behind` while the relay is) and its
  consumer PASSED — the consumer applies every entry before the marker first, so nothing lands between the pages and the
  cursor — with the vector its reads reflect (`#relayed`: moved by every op offered, never `log.vector`, whose reserved
  positions are not on any page; `vector()` answers it at hello too). A read-only hub (`storage.readOnly`: a follower, a
  lost lease) applies nothing and relays nothing: it shadows the vector from the topic read whole (`vector()`), answers
  it at hello,
  verifies a push as a writer would (the seam's `checkOps`: forged and unsigned ops stop there, counted and announced),
  holds it to the shadow AND to what it forwarded before (`#forwarded`, by stream key, `FORWARD_TTL`) and forwards the
  page to the inbox — the shadow moves on topic entries alone (`#shadowAdvance`, which lets a hold go as it passes it),
  never on a forward, so a writer's refusal is never acked for good — serves no snapshot (403 `READ_ONLY`: the shadow
  runs ahead of its engine, a page could lack what the vector claims; a fresh client bootstraps from a hub that writes)
  and stops reading the inbox (the next writer takes it from the saved cursor, which only a writer saves). The writer
  rules the inbox as it rules a push — `#apply` passes the manager's `authorizeWrite` (`sync.authorizeWrite`, every
  unit's default) as `authorize`, a refusal — the rule's, or a record out of the client's scopes — logged as a withheld
  scrub and relayed — tells each kind of refusal (`refused`, `via: 'inbox'`), and names what it did not take at all (not
  in its vector after the apply: a gap, an equivocation, forged) in a `dropped` topic entry (`#judged`), which a
  follower reads to let its holds go (`#release`). The relay's WATERMARK (`#appendedSeq`, saved as `appended`) is the
  last log position every op at or below which is in the topic: every op is offered with its position (the `change`
  event's `seq`), a batch that landed covers its positions (`#cover`), an op read from the topic covers its own, and the
  watermark moves only over a contiguous run of them (`#advance`) — never to `lastEventId`, which runs ahead of ops
  still landing (a batch that failed behind one that landed was lost that way). A failure is told once and recovered
  from (`ALX_ERR_SHARED_LOG_FAILED`, `reason`): the relay falls `behind` and re-appends `log.since(watermark)` — every
  start does the same, so a stop with ops waiting loses none — and moves the watermark to the last of them (`#reached`;
  duplicates in the topic are every consumer's to drop); a watermark the log compacted past is told once (`lost`) and
  moved to the floor, what the log retains going to the topic; `stop()` waits `stopWait` for an append in flight, then
  lets go of it; a cursor gone reads from the oldest; a hole the log yields (`value: null` — a number whose entry never
  came) is told (`hole`) and passed, `stats().holes` counting; an entry the engine refuses (the medium down, a lease
  late, the log's group refused) is tried again, backed off to `MAX_BACKOFF`, told once per run (`apply`,
  `stats().retrying`), until it lands, and one a rule refuses (`ALX_ERR_HOOK_FAILED`, a `TypeError`) three times leaves
  its topic `stuck` — never skipped, a skipped entry is a gap for good. A writer trims the inbox past its cursor every
  `INBOX_TRIM_EVERY` entries passed (`log.trimBefore`, where the log has it): what it landed is no one else's to read,
  and a second writer over the same inbox reads what it missed from the topic. The loops begin a turn after `start()`
  (setImmediate), so a listener attached right after the open hears the first read's failure. A read's 410/400 means the
  position is not the log's — the codes wrpc's brokers and `mongoSharedLog` answer; a log of another shape must answer
  them too. `relayOf({ node, log, kv })` appends ANOTHER slot's tail — a slot no instance holds — under its node and
  moves its watermark (src/database.js `#relaySlot`, the maintenance leader's), on this hub's chain. Under several
  writers (`writers: 'many'`, `#isMany`) every hub writes, and what another instance appended is in the records they
  share: the topic is SHADOWED as a read-only hub's is, never applied, no inbox is read, and `vector()` answers this
  hub's relayed vector joined with the shadow. A pipeline there follows the topic through the hub (`manager[TOPIC]()` →
  the storage's seam `topic()`): `turns(after, signal)` is `#feed`, an entry as its id, its appender and the sids its
  ops name (a position the log no longer has is `gone`), `ts` its newest op's
  stamp; `position()` is a marker appended for a rebuild to read on from, never where the consumer stands (a hub behind
  the topic stands on what is gone). The cursors and the watermark are saved once a second at most
  (`SAVE_EVERY`) and at a stop: once an entry, every instance wrote at every write of any.
- **What a hub says beside its ops is said until it is heard, and taken until it lands.** What was taken back from a
  node, whose a node is, what a host refused go through `#say` (src/hubs/words.js): on disk, then appended on the
  ops' chain, behind every op offered before — a hub that heard an op refused before it had the op would take the op
  after. One the topic refuses holds up no op and no other word (one too large for the broker would stop the relay for
  good), so no word may need another before it, and each means the same said twice. A round goes by the words that
  failed least, what was refused last (`byTurn`): begun at the head every time, three the broker takes in no round —
  a client makes them, with refused ops on three large records — stood before every revoke for good. The reader takes
  them by the loop an op's entry goes by (`#land`): never catch one and pass on. The pause after a failed round grows only
  where a round failed once it was OVER (`#wordTimer`): every word that comes is a try of its own in the middle of one,
  and doubled by each of those it stood at a minute within a second of failures, a revoke waiting behind it.
- **What was refused is one word until it is said, and has its records when it is.** On disk it is the refusals and the
  sids (`tellRefused` adds to the one that waits, `amend`); the records are read as it goes (`#sayRefused`), four times
  a second at most: a client whose ops of a few bytes are refused had a record of up to 512 KB put into the topic beside
  each. Refused by the topic twice it goes without them (`records: null`, never an empty list: a hub goes by its own log
  then, src/sync/undoing.js).
- **A hub with no cursor asks for the tables, and takes the answer whenever it comes** (`#ask`), since the topic is
  trimmed. `asking` is what a load balancer goes by, never a condition of `#adoptTables`: counted from the hub's start,
  the wait was over before a topic of a few seconds' reading was read, the answer behind it was dropped, and what the
  others held back was granted for good. The wait begins as the hub's own question goes by (`#heardOwn`), and anew with
  every page. A hub that asks itself answers too, with an empty page if it has nothing: what tells a hub as new as this
  one from one that is gone (`#unanswered`).
