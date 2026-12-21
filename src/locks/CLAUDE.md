# src/locks/CLAUDE.md — Named locks

One holder of a name at a time among the instances over one medium. The rules of the core are in
[src/CLAUDE.md](../CLAUDE.md); what holds for the whole repository is in [CLAUDE.md](../../CLAUDE.md).

## Layout

```
src/locks/locks.js        @alexify/syncom/locks — the `locks` plugin: setup hands the core `db.locks` (the `locks` hook), a Locks
                          over the engine's database: request(name, [options], fn), query(), stats(), close(), [OVER](db) — requires
                          named-lock.js, errors.js, runtime.js and symbols.js only
```

## Rules

- **The medium decides, the instance queues.** A grant is `acquireNamed` (src/named-lock.js): Web Locks in a browser,
  the engine's `mutex` where it has one (MongoDB: a lease over `{ p, name }` on the server's clock), else the `locks`
  kv namespace held as the database's lock is (a lease beaten by its holder, stale by its process or by its beat). In
  one instance the requests of a name queue FIFO (`#lanes`: a promise per name, a turn resolved whatever `fn` did), and
  only the request at the head asks the medium; `ifAvailable` answers `fn(null)` where the name is held here or there.
  A wait is bounded by `timeout` (60 s; the poll's sleep never past it) and cut by `signal` and by `close()`.
- **Among instances the name goes to the one that came first.** A waiter of the medium keeps a TICKET (src/lock.js
  `Line`: `<name>~<when>~<id>` in the `waits` kv namespace, a body as a lock's, written again every third of its
  lease, stale as a lock is and taken out by whoever meets it so; MongoDB's `lineOf`: a document of `waits`, `since`
  and `seen` the server's), and the lock is asked for only by the one with no live ticket before its own — a
  newcomer without a ticket passes none, so `ifAvailable` answers null while another instance waits. The head, whose
  place nobody takes, polls the lock alone, the k-th in line looks every k polls. The tickets ORDER; the lock's
  exclusive create (the mutex's document) still excludes. A slot stands in no line (`isQueued: false`), nor does a
  wait over a port (a try a call). A wait that may last for good (`isPatient`: `@maintenance` while another leads)
  asks twice as far apart each time, up to `PATIENT_POLLS` (20) polls; a `request()` keeps to `lock.poll`.
- **A token is a fencing token.** Above every one before at every grant of a name among every instance: the engine's
  generation, or the count `<name>~gen` the holder moves once it holds the lock, the lock read again after it (a
  count that found the lock taken hands nothing out: a number skipped, never one again). It is the larger of one up
  and the CLOCK in ms (`countGrant` in src/named-lock.js, read a tick past the lock's making; MongoDB's `$$NOW`): a
  count alone went back where a holder's write of it stalled past its lease (no compare-and-set in the kv), and
  began at 1 again where a name's count was gone. Never test a token for "one up". Hand it to what the
  lock guards; the lock itself never fences syncom's writes.
- **A loss is said, never hidden.** A lock lost while `fn` runs (another instance took it, its renewals gave up)
  aborts `lock.signal` with `ALX_ERR_LOCK_LOST`, and `request()` rejects with it whatever `fn` answered; `close()` —
  the database's, before its engine closes — rejects what waits and aborts what is held with `ALX_ERR_CLOSED`, each
  let go of at once. A release the medium failed is `locks.release.failed` (warn): the lock goes stale on its own.
  A store that fails at the fence (two thirds of the lease) IS a loss here, `late` — decided, not an omission (the
  owner, 2026-12-20): nothing gates `fn`'s work as `leasedDb` gates a database's writes, so the one protection is
  to tell `fn` while the name is still its own, a third of the lease before anyone may take it. Never make a named
  lock wait a failing store out as the database's lock and a slot do (`isGated`, src/lock.js).
- **A request from inside its own `fn` is refused** where there is an async context (`taskScope`, src/runtime.js):
  it would wait for itself. The browser half has none, and waits for good, as Web Locks would. ONE scope serves
  every name (`#scope`: `run(fn, name)`, `holds(name)` up the frames) — a scope a name was a context a name, kept
  for good (434 B each).
- **A name leaves nothing behind.** Nothing of it stays in the instance once it is let go of, and the medium keeps
  its count alone, for a week: `sweepCounts` (src/named-lock.js) takes the counts older than that out of the `locks`
  namespace, at the first release here and again once as many releases went by as the namespace held keys at the last
  sweep (`SWEEP_EVERY`, 256, at least: a sweep reads every count, and every 256th was G² / 256 reads for G names), one sweep at a time, `close()` waiting for
  it; a failure is `locks.sweep.failed` (warn), never a release's. The instance that LEADS THE MAINTENANCE sweeps
  too, plugin or not (`Database#sweepNames`: once it comes to lead — one writer at its open — and a day apart while
  it does): sweeps by releases alone left every count of a database whose instances let go of no lock any more.
  MongoDB's documents go by a TTL index. A count taken out too early costs nothing — the next token is the clock's
  — which is why a sweep needs no lock.
- **A lock store over another handle** (`[OVER](db, lock)`, `Symbol.for('syncom.locks.over')`) is what `/shared` opens for
  `shared.locks`: a handle of the engine of its own, so a lock outlives a promotion of its instance. Its owner closes it.
  `lock` is the lease the facade was asked for (`openShared({ lock })`, held to numbers a timer takes — `checkedLease`):
  a follower's own database is opened without a lock, and held its named locks by the default lease whatever was asked.
