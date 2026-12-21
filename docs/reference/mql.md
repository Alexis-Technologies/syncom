---
title: MongoDB syntax
description: "The rules of @alexify/syncom/mql: every driver method, option, filter and update operator, pipeline stage and expression it takes, how each is translated, and what it refuses."
---

# MongoDB syntax

The specification of `@alexify/syncom/mql` (`src/mql/`): the MongoDB driver's methods on every collection. The
guide's [MongoDB syntax](../guide/mongodb-syntax) page teaches them; this page records the rules. The plugin needs
the [query plugin](./api#query-subpath) registered before it (`createDatabase({ plugins: [query, mql] })`, an
`ArgumentError` otherwise); `@alexify/syncom/all` registers both. The methods are put on every collection through the
plugin's `collection` hook (see [Plugins](./api#plugins)), and on a collection of
[`@alexify/syncom/shared`](./api#shared-subpath).

## The document

A record reads as `{ _id, sid, ...data }`, the collection's `$type` left out.

| Field | What it is |
| --- | --- |
| `_id` | The record's storage-local id (`db.localIdOf(sid)`): MongoDB's ObjectId as 24 hex digits over the MongoDB engine, an integer over the others, `null` where the engine keeps none. Never replicated. A record still in the deferred window (`createDatabase({ defer })`) has none yet: an answer that carries it flushes the window first (`flush()`, once a call; never on a read-only follower, whose records come landed) |
| `sid` | The record's sid. A document given to an insert names it through the collection's sid field (`sid` unless the entity says otherwise), or syncom mints one |
| the rest | The record's data as it reads (the lens applied, the fields' kinds composed) |

An insert's or a replacement's top-level field named with `$` is an `ArgumentError`, and so is `_id` in a document
given to an insert. A replacement may name the record's own `_id` and `sid`, never others. An update may name
neither `_id` nor `sid`. A `Date` anywhere in a document, a filter or an update is the ISO text it is stored as.

## Readers

| Method | Answers |
| --- | --- |
| `find(filter?, options?)` | A `FindCursor` over the documents `filter` matches. `options`: `sort`, `skip`, `limit` (0 none; a negative limit its absolute value), `projection`. The filter, the sort and the projection are checked at the call (an `ArgumentError`), the records read at the first read |
| `findOne(filter?, options?)` | The first document `filter` matches in `sort`'s order (by sid without one), or `null` |
| `countDocuments(filter?, { skip, limit }?)` | How many documents `filter` matches, `skip` and `limit` applied — the cursor's `count()`, from the catalog where the query is covered |
| `estimatedDocumentCount()` | How many documents the collection holds |
| `aggregate(pipeline?, options?)` | An `AggregationCursor` over the [pipeline](#aggregation)'s output |
| `distinct(field, query?)` | The collection's own (`Collection.distinct`): the filter is syncom's query, untranslated; an array is one value; a record without the field adds `null`. A plugin's method never takes a name a collection answers to |

### Cursors

`FindCursor` and `AggregationCursor` share one iteration:

| Member | What it does |
| --- | --- |
| `hasNext()` | Whether a document is left (it is read ahead) |
| `next()`, `tryNext()` | The next document, or `null` past the last (a cursor is never tailable: the two are one) |
| `toArray()` | Every document left; a cursor not read yet reads them in one run of the collection's cursor |
| `forEach(fn)` | `fn(doc)` for every document left, awaited; a function that answers `false` stops there |
| `map(fn)` | Hands every document out through `fn` from here, transforms in the order given; the cursor itself back. Before the first read |
| `rewind()` | The cursor as before its first read, open again |
| `close()` | Stops it: what is left is never read; `next()` answers `null`, `closed` is `true` |
| `[Symbol.asyncIterator]` | `for await`: the documents left, the cursor closed after |

A `FindCursor` adds `sort(spec, direction?)`, `skip(n)`, `limit(n)` and `project(spec)` — each before the first
read (an `ArgumentError` after, until `rewind()`), the cursor itself back — and `clone()`, a new cursor of the same
shape, not read. The rows come from the collection's cursor `stream()`, 100 a page by keyset where the order is an
index's or none; an order no index sorts is one run of the cursor.

### Options

| Option | Taken by | |
| --- | --- | --- |
| `sort` | `find`, `findOne`, `updateOne`, `updateMany`, `replaceOne`, the `findOneAnd…` | `{ field: 1 \| -1 }` (also `'asc'`, `'desc'`, `'ascending'`, `'descending'`), `[[field, 1]]`, `[field, -1]` or a field. A dotted path; `_id` and `sid` too |
| `skip`, `limit` | `find`, `countDocuments` | Non-negative integers (a `find` limit may be negative) |
| `projection` | `find`, the `findOneAnd…` | See [Projections](#projections) |
| `upsert` | `updateOne`, `updateMany`, `replaceOne`, `findOneAndUpdate`, `findOneAndReplace` | See [Upserts](#upserts) |
| `returnDocument` | `findOneAndUpdate`, `findOneAndReplace` | `'before'` (the default) or `'after'` |
| `includeResultMetadata` | the `findOneAnd…` | `{ value, ok: 1, lastErrorObject: { n, updatedExisting?, upserted? } }` in place of the document |
| `ordered` | `insertMany`, `bulkWrite` | `true` (the default): stop at the first refused write |
| `actor`, `message` | every writer | syncom's: who wrote, the transaction's message |
| `retries`, `retryFor` | every writer | syncom's, with several writers: how often and for how long the method's transaction is made again after a conflict, over the database's `writers` |
| `comment`, `batchSize`, `maxTimeMS`, `maxAwaitTimeMS`, `timeoutMS`, `hint`, `allowDiskUse`, `noCursorTimeout`, `allowPartialResults`, `readPreference`, `readConcern`, `writeConcern` | any | Taken and ignored: they change nothing here |
| `session`, `collation`, `arrayFilters`, `let`, `bypassDocumentValidation` | any | An `ArgumentError` naming why: a transaction is `transact()`'s, values compare as syncom sorts them, positional updates are not supported, variables are not supported, a collection's validator always runs |

Any other option is an `ArgumentError` naming it.

## Filters

A filter is translated into syncom's [query](./api#query-subpath) and run by the collection's cursor, planned over
its indexes; an equality or an `$in` on `_id` or `sid` is answered from the catalog's rows, the records of this
collection alone. A malformed filter is an `ArgumentError` at the call.

| Operator | Translation |
| --- | --- |
| `{ field: value }`, `$eq` | Equality, an array matching by an element; an object compared whole. `null` matches a field that is null or not there |
| `$ne` | Not equal; `$ne: null` matches a field that holds a value |
| `$gt`, `$gte`, `$lt`, `$lte` | Within the value's own kind (a number with numbers, a string with strings, a boolean with booleans), an array by any element |
| `$in`, `$nin` | A list; a `RegExp` in it (or `{ $regex, $options }`) a pattern, `null` in it a field that is null or not there |
| `$exists` | Any truthy value is `true`, `false`, `0` and `null` are `false` |
| `$type` | A BSON alias or number, or a list of them: `double`, `int`, `long`, `decimal`, `number` (1, 16, 18, 19) are a number; `string` (2), `object` (3), `array` (4), `bool` (8), `null` (10) their JSON kind; the rest (`binData`, `undefined`, `objectId`, `date`, `regex`, `dbPointer`, `javascript`, `symbol`, `javascriptWithScope`, `timestamp`, `minKey`, `maxKey`) match nothing. Every type but `array` matches an array that holds an element of it. Another name is an `ArgumentError` |
| `$regex`, `$options` | A `RegExp` or a source; `$options` `i`, `m`, `s`, `u` (`x` has no JavaScript flag: refused); 1 000 characters at most. A `RegExp` as a value is a pattern |
| `$not` | Field-level: the condition negated — a pattern, or operators; a field that is not there matches |
| `$size`, `$mod`, `$all`, `$elemMatch` | As MongoDB's; an empty `$all` matches nothing, `$all` of `$elemMatch` conditions each an `$elemMatch`, `$elemMatch` over values (operators) or over an element's fields (a filter, `$and`/`$or`/`$nor` in it) |
| `$and`, `$or`, `$nor` | Non-empty lists of filters |
| `$text: { $search }` | The catalog's [full-text search](./api#search-subpath) over the entity's `search` fields; `$language` ignored, `$caseSensitive`/`$diacriticSensitive` `true` refused; a first `$match` stage alone |
| `$comment` | Dropped |

A dotted path reads into objects and into an array by an index (`'tags.0'`), never into an array's elements:
`{ 'items.name': 'a' }` does not match `items: [{ name: 'a' }]` — `$elemMatch` does. A path segment that starts with
`$` (the positional `$`) is refused. `$where`, `$expr`, `$jsonSchema`, the geospatial operators (`$near`,
`$nearSphere`, `$geoWithin`, `$geoIntersects`, `$geometry`, `$box`, `$center`, `$centerSphere`, `$polygon`,
`$maxDistance`, `$minDistance`), the bitwise ones (`$bitsAllSet`, `$bitsAnySet`, `$bitsAllClear`, `$bitsAnyClear`),
a top-level `$not` and any other operator are an `ArgumentError` naming it.

Values sort in syncom's order (src/sorted.js `compare`): nothing, then booleans, numbers, strings, then everything
else, equal among themselves; a result without a sort is in sid order.

## Projections

| Spec | Result |
| --- | --- |
| `{}` or none | The whole document |
| `{ a: 1, 'b.c': 1 }` | Inclusion: the fields named, in the document's order, a dotted path nested (through an array's documents); `_id` unless `_id: 0`. The top-level fields are handed to the cursor's `projection()`, so a covered query reads the catalog alone |
| `{ a: 0, 'b.c': 0 }` | Exclusion: everything else |
| `{ a: <expression> }` | A computed field (an [expression](#expressions)): inclusion's |
| `{ a: { $slice: n } }`, `{ a: { $slice: [skip, n] } }` | The first `n` elements (the last `-n`); from `skip` (from the end where negative), `n` above 0. Neither inclusion nor exclusion |
| `{ a: { $elemMatch: condition } }` | The first element that matches, as a one-element array, or no field: inclusion's |

`sid` is a field as any other: an inclusion names it to keep it. A spec that keeps and drops (`_id` aside), a
positional `field.$`, `$meta`, a path named twice or under another is an `ArgumentError`. In a `findOneAnd…`
projection and a `$project` stage, `$slice` and `$elemMatch` are expressions, not projection operators.

## Writers

| Method | Answers |
| --- | --- |
| `insertOne(doc, options?)` | `{ acknowledged: true, insertedId, insertedSid }` once the record landed |
| `insertMany(docs, { ordered }?)` | `{ acknowledged: true, insertedCount, insertedIds, insertedSids }` (by index); every document checked before any is written. A refused one: [`ALX_ERR_BULK_WRITE`](#bulk-writes) |
| `updateOne(filter, update, options?)` | `{ acknowledged: true, matchedCount, modifiedCount, upsertedCount, upsertedId, upsertedSid }` — the first match in `sort`'s order |
| `updateMany(filter, update, options?)` | The same over every match |
| `replaceOne(filter, replacement, options?)` | The same: the record written whole, as `set()` writes it |
| `deleteOne(filter?)`, `deleteMany(filter?)` | `{ acknowledged: true, deletedCount }`: tombstones that replicate |
| `findOneAndUpdate(filter, update, options?)` | The first match's document before (`returnDocument: 'before'`) or after, projected, or `null` |
| `findOneAndReplace(filter, replacement, options?)` | The same for a replacement |
| `findOneAndDelete(filter, options?)` | The first match's document as it was, or `null` |
| `bulkWrite(operations, { ordered }?)` | `{ acknowledged: true, insertedCount, matchedCount, modifiedCount, deletedCount, upsertedCount, insertedIds, insertedSids, upsertedIds, upsertedSids }` (the ids by the operation's index) |

Every write is a transaction of the database's (`transact`): the sids the filter matches are read first (the rows
alone, from the catalog where the query is covered), and inside the transaction each record is read again and
matched again by the cursor's predicate before it changes — one that no longer matches is not counted.
`updateMany` and `deleteMany` take 500 records a transaction: not atomic across pages, as MongoDB's are not across
documents. `modifiedCount` counts the records whose reading the update changed. An update that is no object of
operators (a replacement: `replaceOne()`'s), an empty one, a pipeline (an array) or one of an unknown operator is an
`ArgumentError`, before anything is read.

### Update operators

| Operator | Over a field of the record | Over a path into a field (`a.b`, `items.0`) |
| --- | --- | --- |
| `$set`, `$unset`, `$rename` | syncom's operators ([`update()`](./api#database)): a register written, a field unset | In memory, as MongoDB: the key set, removed (an array's element left `null`), moved |
| `$min`, `$max` | A set only where the comparison holds: a number, a string or a boolean against a value of the same type, anything else an `ArgumentError` | In memory, by the same rule |
| `$inc` | A counter's `inc()`; over a register (a number written as a value) `ALX_ERR_FIELD_KIND` | In memory: the number added, nothing there the amount |
| `$mul` | A register's number multiplied, nothing there `0`; another kind an `ArgumentError` | In memory, the same |
| `$push` | A list's `push()` (`$position` a `splice`, `$slice` the cuts after; `$sort` an `ArgumentError`: a list keeps its order), a text's, a register's array rewritten with `$each`, `$position`, `$slice` and `$sort` as MongoDB lays them | In memory, the same modifiers by the same checks: `$position` and `$slice` integers, `$sort` `1`, `-1` or `{ field: 1 \| -1 }`, a modifier only beside `$each` |
| `$addToSet` | A set's `add()`, a register's array rewritten; `$each` | In memory |
| `$pull` | A value removed — a set's `remove()`, a register's array rewritten; a condition (a pattern, operators, a filter of an element's fields) the elements it matches now | In memory |
| `$pullAll`, `$pop` | A `$pull` of the list; the last (`1`) or first (`-1`) element | In memory |
| `$currentDate` | `$set` of the ISO time (`true` or `{ $type: 'date' }`; `timestamp` refused) | In memory, the same |
| `$setOnInsert` | Laid on an upsert's insert alone | The same |

A path into a field writes the field whole (last writer wins at the field), since a value a register holds is one
value: a path field of syncom's beside it would read over it, not change it. A path through a value that holds no
fields (`a.b` where `a` is 5), a key of an array that is no index, `_id` or `sid`, a positional segment (`$`, `$[]`,
`$[id]`), `$bit`, a path named under two operators or one under another, a non-finite `$inc`/`$mul` and a
`$push`/`$addToSet` over a value that is no array are an `ArgumentError`.

### Upserts

Where nothing matches, `upsert: true` inserts in one transaction: the filter's equalities (a value or `$eq`, down
`$and`, nested by their dotted paths), then `$setOnInsert`, `$set` and `$currentDate` laid on them, and every other
operator that names a field of that record run on it in memory; the rest then run over the inserted record as an
update — so an `$inc` of a field the filter does not name makes a counter the next `$inc` adds to. A replacement's
upsert inserts the replacement, the filter's `sid` equality its sid where it names none. An `_id` equality in the
filter is an `ArgumentError`: the storage mints `_id`.

### Bulk writes

`insertMany()` and `bulkWrite()` check every operation first (`insertOne`, `updateOne`, `updateMany`, `replaceOne`,
`deleteOne`, `deleteMany`, each `{ document }`, `{ filter, update | replacement, upsert, sort }` or `{ filter }`;
anything else an `ArgumentError`), then run them in order, a run of `insertOne`s as one transaction of 500 documents
a page. A write refused on its own account — `ALX_ERR_EXISTS`, `ALX_ERR_VALIDATION_FAILED`, `ALX_ERR_FIELD_KIND`,
`ALX_ERR_NOT_FOUND`, `ALX_ERR_INVALID_SID`, `ALX_ERR_TYPE_IMMUTABLE`, `ALX_ERR_HOOK_FAILED` and the collection's other
row verdicts, or an `ArgumentError` its data met — stops an ordered bulk there; under `ordered: false` the rest run.
Once they ran, any refusal rejects with `ALX_ERR_BULK_WRITE`: `writeErrors` (`[{ index, code, message, sid? }]`) and
`result` (the counts and ids of what ran), both JSON, and the first refusal as `cause`. A failure of the batch (the
engine, the log, the database closed) is thrown as it is, the writes before it landed.

## Aggregation

A pipeline is an array of stages, every one checked at the call. A leading `$match`, then a `$sort`, a `$skip` and a
`$limit` after it in that order, are the collection's cursor's (its indexes, its window); the rest runs in memory
over the documents it streams.

| Stage | |
| --- | --- |
| `$match` | A [filter](#filters) over the document as it is at that stage (`$text` a first stage's alone) |
| `$project` | A [projection](#projections) of inclusion, exclusion and expressions (`_id` kept unless `_id: 0`) |
| `$addFields`, `$set` | `{ path: expression }` laid on the document |
| `$unset` | A path or a list of them |
| `$group` | `{ _id: expression, field: { accumulator: expression } }`; the groups in the order first met |
| `$sort` | `{ field: 1 \| -1 }`; with a `$limit` right after it, only the limit is held |
| `$skip`, `$limit` | A non-negative, a positive integer |
| `$count` | `{ name: n }`, nothing for no document |
| `$unwind` | `'$path'` or `{ path, includeArrayIndex, preserveNullAndEmptyArrays }`: one document per element; a value that is no array as itself |

Accumulators: `$sum` (of the numbers; `$sum: 1` counts), `$avg` (`null` for none), `$min`, `$max` (null and
nothing passed over), `$first`, `$last` (`null` for nothing), `$push`, `$addToSet` (nothing passed over; by JSON
equality), `$count: {}`. A stage that holds rows holds `MAX_STAGE_ROWS` (100 000) at most — a `$sort`'s rows (or its
`$limit`), a `$group`'s groups and the values its `$push`/`$addToSet` keep — and rejects with `ALX_ERR_STAGE_LIMIT`
(`stage`, `max`) past it. `$out`, `$merge`, `$lookup`, `$graphLookup`, `$facet`, `$setWindowFields`, `$bucket` and
every other stage, and any other accumulator, are an `ArgumentError` naming it.

### Expressions

| | |
| --- | --- |
| Field paths | `'$a.b'` through objects, and through an array's documents (the values found, as an array); `$$ROOT`, `$$CURRENT` (and a path after them), `$$REMOVE` (the field left out); another variable refused |
| Literals | A number, a boolean, `null`, a string not starting with `$`, an array or an object of expressions; `$literal` |
| Arithmetic | `$add`, `$subtract`, `$multiply`, `$divide`, `$mod`: numbers, `null` where one is null or nothing; by zero refused |
| Comparison | `$eq`, `$ne` (JSON equality), `$gt`, `$gte`, `$lt`, `$lte`, `$cmp` (the order values sort in) |
| Boolean | `$and`, `$or`, `$not` — false, `null`, `0` and nothing are false |
| Conditional | `$cond` (`[if, then, else]` or `{ if, then, else }`), `$ifNull` |
| Strings | `$concat` (`null` where one is null or nothing), `$toLower`, `$toUpper` (`''` for nothing, a number as its text) |
| Arrays | `$size`, `$arrayElemAt` (from the end where negative; nothing past it), `$in` |

An operator over a value of another type, the wrong number of arguments and any other operator are an
`ArgumentError` naming it — raised when a document reaches it, so `toArray()` rejects with it.

## Across instances

On a collection of a shared database (`shared.collection(name)`) the readers run over the current instance's
collection, the writers are forwarded to the leader as the `collection` procedure — their arguments as JSON, a
`RegExp` as `{ $regex, $options }` — and answered as the leader's own: `insertedId` the leader's landing names,
`ALX_ERR_BULK_WRITE` with its `writeErrors` and `result` made again.

## Reserved names

The plugin puts sixteen methods on every collection: `find`, `findOne`, `countDocuments`,
`estimatedDocumentCount`, `aggregate`, `insertOne`, `insertMany`, `updateOne`, `updateMany`, `replaceOne`,
`deleteOne`, `deleteMany`, `findOneAndUpdate`, `findOneAndReplace`, `findOneAndDelete` and `bulkWrite`. An entity
whose `statics` name one of them is refused at the open (an `ArgumentError` naming the static and the `mql`
plugin): rename the static, or open without the plugin — `@alexify/syncom/all` registers it.

## Names and bounds

A filter, an update, a projection and a pipeline often come from the caller of a request, so every name in them is
held to one rule before it is used, and no number in them sizes what the process holds:

| What | Rule |
| --- | --- |
| A field name: a segment of a dotted path, an output field of a stage, a key of an expression's object | Non-empty, no `$` first, no control character, never `__proto__`; anything else is an `ArgumentError` before a record is read or written |
| A key of a document or of a value (an insert, a replacement, an operator's value) | Never `__proto__` (`JSON.parse` makes it an own key): an `ArgumentError` |
| A dotted path (a filter's, an update's, a projection's, a stage's) | 64 segments at most, as deep as a value nests; longer is an `ArgumentError` |
| An array index in an update path (`items.5`) | The elements between it and the array's end are laid as `null`, stored and replicated: 1 000 of them at most for ONE update, every path of it together (a ladder of paths, each past the end the one before left, is one budget). More is an `ArgumentError` naming the path. A number under a field that holds no array is a key of an object |
| How deep a value nests | 64 levels, the bound of every write; deeper is an `ArgumentError` |
| How deep an expression nests | 64 levels, checked once where the projection or the stage is parsed; deeper is an `ArgumentError` |
| How deep a filter nests | 32 levels of `$and`, `$or`, `$nor`, `$not`, `$elemMatch`, a field-level `$not` and an `$elemMatch` over values counted as the others are |
| A key of a stored value named `__proto__` (a peer's, a JSON body's) | Left out of what a projection and a stage hand out: laid on a copy, it would be the copy's prototype |
| How many stages a pipeline has | 100: more is an `ArgumentError` |
| How many letters a value a stage makes holds — an expression's, a `$group`'s array as it grows, a computed field of a `find()` projection | 16 777 216 (MongoDB's 16 MiB a document): a text's own letters, every key's of an array or an object and one each other value, so a value named twice, a stage after a stage, counts each time. A text is held to it as `$concat`, `$toLower` and `$toUpper` make it. Past it, `ALX_ERR_STAGE_LIMIT` with `limit: 'text'` |
| How many rows a stage that holds rows holds | 100 000: a `$sort` (all its rows, or the `$limit` after it), a `$group` (its groups and the values its `$push`/`$addToSet` keep). Past it, `ALX_ERR_STAGE_LIMIT` with `limit: 'stageRows'` |
| How many rows a pipeline hands out | 100 000, the cursor's own rows included (an `$unwind` makes many of one record). Past it, `ALX_ERR_STAGE_LIMIT` with `stage: null` and `limit: 'rowsOut'` |

These bounds hold in every database; a `$regex` from a caller is run as it is — unless the database narrows what
the methods take:

| `createDatabase({ mql })` | Default | What it does |
| --- | --- | --- |
| `regex` | `true` | `false` refuses a pattern — a `RegExp`, a `$regex` — anywhere in a filter, an update (a `$pull`'s condition), a projection (`$elemMatch`, `project()`'s too), a pipeline or a bulk's operations, at every level the translation takes (a call nested deeper than they are walked is refused): an `ArgumentError`, thrown by `find()`, `aggregate()` and `project()`, a rejection of the others. Nothing is read or written |
| `limits.pattern` | 1 000 | How long a pattern may be, in characters; longer is an `ArgumentError`. 1 000 at most: the cursor's own bound |
| `limits.stageRows` | 100 000 | How many rows a stage that holds rows may hold; past it, `ALX_ERR_STAGE_LIMIT` with `max` the limit. 100 000 at most. Lowered, it holds a pipeline's leading `$sort` too — the cursor's, which holds what it sorts |
| `limits.text` | 16 777 216 | How many letters a value a stage makes may hold; past it, `ALX_ERR_STAGE_LIMIT` with `limit: 'text'`. 16 777 216 at most |
| `limits.stages` | 100 | How many stages a pipeline may have; more is an `ArgumentError`. 100 at most |
| `limits.rowsOut` | 100 000 | How many rows a pipeline may hand out; past it, `ALX_ERR_STAGE_LIMIT` with `limit: 'rowsOut'`. 100 000 at most |
| `limits.batch` | none | How many documents one `insertMany()`, and operations one `bulkWrite()`, takes; more is an `ArgumentError` and nothing of the batch lands |

A setting only narrows: a limit is a positive integer at most the bound it lowers, and a setting of another shape or
name is an `ArgumentError` at the open. A pattern and a batch are checked at the methods' doors, before a filter is
translated — and at a cursor's `project()`, which comes after them —, and only in a database that set one: with none,
no call costs anything more; the bounds of a pipeline are its own. A call a setting refused says which in the
`ArgumentError`'s `details` (`{ setting: 'regex' }`, `'pattern'`, `'batch'`, `'stages'`). `maxTimeMS` is taken and not applied: nothing stops a pipeline that runs long but these bounds. On a follower of a shared database
the readers are held to its own instance's settings and the writers to the leader's as well. What a filter may READ
and an update may WRITE is still the application's to authorize (see
[Security](https://github.com/Alexis-Technologies/syncom/blob/main/SECURITY.md)).

## Not supported

`watch()` as a change stream (`select().watch()` is syncom's), `createIndex()`, `listCollections()`,
`db.collection()`, sessions, collations, positional updates and `arrayFilters`, update pipelines, BSON types,
`$where`, `$expr`, `$jsonSchema`, the geospatial and bitwise operators, `$out`, `$merge`, `$lookup`,
`$graphLookup`, `$facet` and window functions.
