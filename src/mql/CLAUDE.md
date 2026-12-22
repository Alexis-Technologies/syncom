# src/mql/CLAUDE.md — MongoDB driver syntax

The driver's methods on every collection, over syncom's own. The rules of the core — the collection hook, the op model,
the write paths — are in [src/CLAUDE.md](../CLAUDE.md); the cursor in [src/query/CLAUDE.md](../query/CLAUDE.md); what
holds for the whole repository is in [CLAUDE.md](../../CLAUDE.md).

## Layout

```
src/mql/mql.js            @alexify/syncom/mql — the `mql` plugin (requires `query`): setup hands the core `collection: { methods,
                          writers }`, the readers and the writers below, WRITERS the ones a follower forwards — requires reads.js,
                          writes.js and settings.js only
src/mql/settings.js       settingsOf (`createDatabase({ mql: { regex, limits } })` checked), narrowed (the methods behind a check
                          of what they were handed, where a setting narrows), checkPatterns (every level a translation takes,
                          a cursor builder's spec too), MAX_PATTERN — requires base.js, filter.js, expressions.js and
                          aggregate.js only
src/mql/reads.js          findOf, countOf, aggregateOf; a record as a document (`documentFrom`: `{ _id, sid, ...data }`, `$type`
                          left out), `landed` (an `_id` once the record landed), `matcherOf`, `selectOf`, `optionsOf` — requires
                          filter.js, base.js, expressions.js, aggregate.js, settings.js and cursor.js only
src/mql/writes.js         writersOf: insertOne/Many, updateOne/Many, replaceOne, deleteOne/Many, findOneAnd…, bulkWrite as
                          transactions of the database's; ROW_CODES — requires filter.js, base.js, update.js, expressions.js,
                          reads.js, shape.js, errors.js and symbols.js only
src/mql/base.js           what the zone says once: refuse (its ArgumentError, `details: { setting }` where a setting refused),
                          isPlainObject (never an array, a Date or a RegExp), valueOf (a value as stored: a Date its ISO text,
                          its depth bounded, MAX_VALUE_DEPTH), and the rule of a name from outside — isName, isDotted (64
                          segments at most), isOwnKey: a path's segment of the core's (never `__proto__`), and no operator —
                          requires paths.js, shape.js and argument-errors.js only
src/mql/filter.js         toQuery (a filter of MongoDB's as syncom's query), toSort, seedOf (an upsert's equalities) — requires
                          base.js only
src/mql/update.js         updateOf (checked), deltaOf (syncom's operators over a field, a path into one in memory), upsertOf,
                          applyTo (one operator in memory, MongoDB's walk), documentOf — requires base.js, operators.js and
                          shape.js only
src/mql/expressions.js    evaluate (an aggregation expression, a text it makes held to its bound), checkExpression, projectionOf,
                          fieldValue; MAX_TEXT, boundOf, measured (the letters of a value a stage makes) — requires base.js,
                          shape.js, sorted.js and errors.js only
src/mql/aggregate.js      planOf (what the cursor answers of a pipeline, MAX_STAGES at most), runStages (the rest in memory, a
                          `$sort` before a `$limit` a heap), MAX_STAGE_ROWS, MAX_ROWS_OUT — requires filter.js, base.js,
                          expressions.js, sorted.js and errors.js only
src/mql/cursor.js         FindCursor, AggregationCursor (over a base of both) — the driver's cursor shapes, a builder's spec handed to the
                          database's check — requires argument-errors.js only
```

## Rules

- **A name from outside is held to one rule before it is a property's, and nothing of the input sizes the process.** A
  filter, an update, a projection and a pipeline come from a request's caller as often as from code. Every name they
  bring — a path's segment, an output field of a stage, a key of an expression's object, of a document, of a value —
  goes through ./base.js (`isName`, `isDotted`: the core's segment, never `__proto__`, no operator; `isOwnKey` for a
  key copied) where it is PARSED, and every walk that makes or reads a property on the way reads own keys alone
  (`Object.hasOwn` in `layAt`, `compute`, `withValue`, the update's `holderOf`): `out['__proto__']` read is
  `Object.prototype`, and a write under it was every object's of the process. A new place that takes a name checks it
  there; a new walker reads own keys — and a copy of a STORED value leaves its own `__proto__` key out (`isOwnKey` in
  `include`/`exclude`: a peer's record kept one, and a projection made it the copy's prototype). A dotted path has
  MAX_VALUE_DEPTH (64) segments at most, held by every check of a path (`isDotted`, the filter's and the update's
  `checkPath`), and every level of a filter is counted where it nests (`toQuery`, `fieldQuery`, `elemMatchOf`: a
  `$not` in a `$not` once went round the count). An update lays `MAX_BACKFILL` (1 000) nulls at most in a record's arrays, ONE
  budget of its paths together (`layIn` spends `room`, made once by `deltaOf`/`upsertOf` and handed on: the nulls
  between are stored and replicated — `tags.16000000` ended the process, and a ladder of paths each a bound a path
  past the one before made a million elements of 16 KB), a value nests
  `MAX_VALUE_DEPTH` (64, the core's of a local write) and an expression `MAX_EXPRESSION_DEPTH` (64), the first held
  by `valueOf`'s own count and the second ONCE where the expression is parsed (`checkExpression`, the core's
  iterative `nestsWithin`) — never by the recursion that would walk it: a RangeError of the stack has no code.
- **A plugin's method never shadows a Collection's.** The `collection` hook (src/writes.js `withCollectionMethods`)
  refuses a name a Collection answers to, so `distinct()` is the collection's own — syncom's query, an array one value,
  a record without the field `null` — and `/mql` has no `distinct` of its own. A method is bound to its collection; a
  SharedCollection runs a reader over its current instance's table (`this` the facade, whose `select` is the current
  instance's) and forwards a writer as the `collection` procedure, its arguments `portable` (a RegExp as `{ $regex,
$options }`, which the filter takes). A reader reads through `this.select` alone; a writer through `this.select`,
  `this.name` and the database's `transact`, `flush`, `localIdOf` and `readOnly` — nothing below them.
- **A document is `{ _id, sid, ...data }`, and `_id` waits for the landing.** `_id` is the storage's own id of the record
  (src/local-id.js), on the cursor's row from its catalog row; a record in the deferred window has none yet, and
  `landed` flushes once a call for it (never on a follower: its records came landed). An insert's `insertedId`, an
  upsert's `upsertedId` the same. `_id` given to an insert, a replacement's other `_id` or `sid`, `_id` or `sid` in an
  update are an ArgumentError; `$type` is left out of a document and a `$` name refused in one. In a projection `_id`
  stays unless `_id: 0`, `sid` is a field as any other.
- **A filter is translated, never evaluated here.** ./filter.js writes MongoDB's meaning into syncom's operators — null
  as nothing there, `$type` by BSON alias over an array's elements, a field-level `$not` a `$nor`, a pattern in `$in`
  an `$or`, a Date its ISO text — and the cursor runs it, planned over the catalog (an `_id` or a `sid` narrowed by its
  rows, src/catalog.js). A dotted path reads into objects and an array by index, as syncom's query does: never into an
  array's elements (that is `$elemMatch`). What has no meaning over JSON (`$where`, `$expr`, `$jsonSchema`, geospatial,
  bitwise) is refused by name.
- **An update over a field is syncom's, over a path into one is MongoDB's.** One field (`count`, `tags`): syncom's
  operators by the field's kind (src/operators.js — `$inc` a counter's, a register refuses it). A path into a field
  (`address.city`, `items.0`): the field's value changed in memory (`applyTo`, MongoDB's walk) and set whole — a
  value a register holds is one value, and a path field of syncom's beside it reads over it (an unset falls back to it,
  an index of an array makes the array an object). Never translate a dotted update path into syncom's `a/b`. What an
  operator MEANS is said once all the same: `applyTo` runs `$push` with its modifiers and `$min`/`$max` through the
  core's own `pushOf`, `pushedInto` and `better` (src/operators.js exports them), so an operator gives one verdict
  over a field and over a path into one — a second implementation here took `$sort: "asc"`, `$slice: 1.5` and a
  number against a text the core refuses. And the zone has ONE `refuse`, ONE `isPlainObject` and ONE `valueOf`
  (./base.js): a second `isPlainObject` took a Date for an object of no fields.
- **Every write is the database's transaction, matched again inside it.** The sids a filter matches are read first (the
  covered rows), each read again inside the transaction and matched by the cursor's predicate there; PAGE (500) records
  a transaction. A refusal of a row's own (ROW_CODES, kept equal to src/collection.js's by tests/mql.test.js) is a bulk's
  verdict; any other failure is thrown as it is. `ALX_ERR_BULK_WRITE`'s `writeErrors` and `result` are JSON: they cross
  /shared's channel.
- **A database may narrow what a caller hands the methods; it never widens it.** `/mql` is an API for the
  application's code (SECURITY.md), so by default a pattern runs and the bounds are the zone's own. An application
  that lets a request's caller through sets the database's `mql` option — `regex: false`, `limits.stageRows`,
  `limits.text`, `limits.stages`, `limits.rowsOut`, `limits.pattern`, `limits.batch` (./settings.js, checked at the
  open: a limit is a positive integer at most the zone's bound — lowered, never raised; `batch` has no bound of the
  zone's). `narrowed` wraps the methods ONCE a database, and only where
  a setting narrows (`isOpen`: none wrapped by default, nothing walked): every pattern in a method's filter, update,
  projection or pipeline (`checkPatterns`: a RegExp, a `$regex`, own keys, arrays, MAX_WALK deep — every level the
  translation takes, a call deeper refused, never left unwalked: walked to 64 alone, 32 `$and`s ran their pattern;
  /mcp's `forbidRegex` in this zone's words) is refused with `regex: false` or past `pattern`, a batch past `batch` — an
  ArgumentError thrown by the methods that answer a cursor (`find`, `aggregate`), a rejection of the others, its
  `details` the setting (`{ setting }`). A spec a cursor's builder takes comes after the door: FindCursor hands it to
  the database's check (`project()`; a new builder that takes a spec is held there too).
  The bounds of a pipeline are handed to it (`planOf`, `runStages`, `projectionOf`) — a lowered `stageRows` holds the
  cursor's leading `$sort` too. A new method that takes a filter gets its line in `WALKED`.
- **A pipeline is bounded in every database: what it holds, what it makes, what it hands out.** The cursor answers a
  pipeline's leading `$match`, `$sort`, `$skip`, `$limit`; the rest streams through ./aggregate.js. A stage holds
  MAX_STAGE_ROWS (100 000) rows: a `$sort` with a `$limit` after it keeps the limit in a heap, the worst on top, and
  sorts once at the end (kept sorted and cut back at every better row, a limit as large as the bound never finished),
  a `$group` counts its groups and the values it keeps. A value a stage makes holds MAX_TEXT letters (`measured`, a
  WeakMap of the sizes one run measured: a value named twice, a stage after a stage, doubles without a copy, so it is
  measured where it is laid, never where it is first read), a text held to it as it is made; a pipeline has
  MAX_STAGES stages and hands out MAX_ROWS_OUT rows. Past a bound of rows or letters, `ALX_ERR_STAGE_LIMIT` (its
  `limit` says which); past the stages, an ArgumentError. The database's `limits` only lowers each. Values sort as
  syncom's catalog sorts them (src/sorted.js `compare`), so a stage sorts as the cursor would.
- **MongoDB's is read as a specification, never copied.** The methods, the operators, the stages and the result
  shapes are written from the MongoDB manual and the Node.js driver's documented signatures (driver Apache-2.0,
  server SSPL: `THIRD_PARTY_NOTICES.md` says so); no code, no test and no message of theirs is taken. A behaviour
  the manual does not settle is settled by `tests/mql.mongodb.test.js` against a real server, and written here.
- **What is out of scope is refused by name, or absent:** an operator, a stage or an option of it is an ArgumentError
  naming it — `$out`, `$merge`, `$lookup`, `$graphLookup`, `$facet`, window functions, positional updates and
  `arrayFilters`, sessions, collations, BSON types (the numeric aliases are one `number`, the rest match nothing) —
  and a method of it is not on the collection at all: `watch()` as a change stream, `createIndex`, `listCollections`,
  `db.collection()` (no stub of each: the bundle carries none, and the guide says so).
