# src/telemetry/CLAUDE.md — Telemetry

The injected writer and its contract. The rules of the core — the op model, the write paths, own keys, the log — are in [src/CLAUDE.md](../CLAUDE.md); what holds for the whole repository is in [CLAUDE.md](../../CLAUDE.md).

## Layout

```
src/telemetry/telemetry.js  @alexify/syncom/telemetry — the OpenTelemetry adapter (createTelemetry: { api } | { tracer, meter } → writer, requires writer.js and logger.js only;
                          duck-typed; @opentelemetry/* only devDeps) and the plugin whose setup hands the core the writer
src/telemetry/writer.js   the telemetry writer contract: DISABLED, isWriter, writerOf, traced — what every write path of the core records
                          through, with the plugin or without it — no requires
```

## Rules

- **What is worth a line of the logger.** Two things, and nothing else (docs/guide/logger.md): a failure where no promise
  of the application's rejects — in the background, behind an event nobody may listen to, in a cleanup beside another
  error — and an operation over a whole database or collection, once it is done, or with how far it had come where it
  fell. An `error` event leaves a line too: without a listener it is gone. Never a line an op, a record or a page: that
  is a metric's. A `catch` that stays silent says in its comment why. The caller's own refusal is the caller's alone. A
  logger that a door takes goes through `createLogger` (src/logger.js: none given, the console hears `warn` and `error`),
  and is handed to every engine that door opens.
- **Telemetry is injected, never required.** `createTelemetry` in
  `src/telemetry/telemetry.js` (the telemetry plugin's) duck-types whatever
  `createDatabase({ telemetry })` was given — the options, or wrpc's own value around them (`{ options, client() }`, what
  a wrpc 5 client takes; `optionsOf`, by its shape, never by a require) — and returns a writer the plugin's `setup`
  hands the core (`telemetry` hook); the core takes a writer given to it
  (`isWriter`) CONTAINED by `writerOf` — a missing method is a no-op, a
  throwing one is swallowed, `withSpan` runs the work exactly once (a writer
  that threw after an append once hung every write) — and refuses an api or
  a tracer without the plugin; the lock
  wait is measured in `#init` and recorded once the writer is there.
  `DISABLED` (src/telemetry/writer.js) is a frozen null-object whose `withSpan` still
  runs its callback, so call sites bracket work the same way on or off (but
  guard with `otel.enabled` before allocating attributes or reading the
  clock). syncom never puts trace context into ops — `tp`/`ts` are wrpc's,
  ops are durable — and its spans nest under the active context instead.
  Never mint a metric label from a sid, an origin, a peer url or a
  scope. Every `catch {}` in the writer has a hostile-implementation test in
  `tests/telemetry.test.js`; keep it that way or the branch threshold drops.
  The observable gauges are registered once, in `#open`, through
  `otel.gauges(read)`; `includeIdentity: false` strips `IDENTITY_KEYS` (the
  scope among them) at span start AND end and records a failure's `code`
  rather than the exception. A new `event:` name goes into the table in
  `docs/reference/telemetry.md` — the names are a surface. A block (query, pipeline, cleanup, dump, a collection) records
  through the writer the `[SOURCE]` seam hands it (`otel`; a tag's source has none — guard with `otel?.enabled`), through
  a `record*` method of the writer (DISABLED + METHODS + the adapter), never through a require of the plugin.
