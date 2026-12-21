---
title: MongoDB syntax
description: Read and write a collection with the MongoDB driver's methods — find, insertOne, updateMany, bulkWrite, aggregate — and see where syncom's records answer differently.
---

# MongoDB syntax

You know the MongoDB driver, or you are moving code that uses it. The `mql` plugin puts the driver's methods on
every [collection](./collection): `find()` with its cursor, `insertOne()`, `updateMany()`, `findOneAndUpdate()`,
`bulkWrite()`, `aggregate()`. They run over syncom's own query, write path and log, so a document you insert this
way replicates as any other record does, and a filter you pass is planned over the collection's indexes.

## Open a database with the driver's methods

<<< @/examples/mongodb-syntax.mjs#open

`@alexify/syncom/all` registers the plugin, so every collection of a database it opens has the methods. A
collection keeps syncom's own methods beside them (`insert()`, `select()`, `update()`): the two sets write the same
records. With the core alone, register the plugin yourself, as [the last section](#use-it-with-the-core-alone)
shows.

## Insert documents

<<< @/examples/mongodb-syntax.mjs#insert

A document is a plain object. Its `sid` field, where it has one, is the record's [sid](./glossary#sid), the id every
node knows it by; without one, syncom mints a sid. `insertedId` is the record's `_id`: the id its storage gave it,
which the answer waits for (a record's `_id` exists once the record lands in the engine, so a write in the
[deferred window](../reference/api#createdatabase-options) is landed first). The answer carries `insertedSid`
beside it.

You never choose an `_id`: the storage mints it, and an `_id` in a document you insert is an `ArgumentError`.
Name a record by `sid` instead.

## Find documents

<<< @/examples/mongodb-syntax.mjs#find

A filter is MongoDB's: equality, `$gt` and the other comparisons, `$in`, `$nin`, `$exists`, `$type`, `$regex`,
`$size`, `$all`, `$elemMatch`, `$mod`, `$and`, `$or`, `$nor`, a field-level `$not`, dotted paths. syncom translates
it into its own query and runs it there, so an equality on an indexed field is answered from the catalog. MongoDB's
meaning is kept where the two would part: `{ tags: null }` matches a record without `tags`, `$type: 'string'`
matches an array that holds a string, a `Date` compares as the ISO text a record stores.

`find()` answers a cursor in the driver's shape: `sort()`, `skip()`, `limit()` and `project()` shape it before its
first read; `toArray()`, `next()`, `hasNext()`, `forEach()`, `map()`, `rewind()`, `close()` and `for await` read it.
A large result is read a page at a time where its order is an index's (or there is none); an order no index keeps
is one sorted run of the query.

## Find a record by `_id` or by `sid`

<<< @/examples/mongodb-syntax.mjs#ids

A document is `{ _id, sid, ...data }`. Both ids work in a filter, a sort and a projection, and both are answered
from the catalog without reading the collection: `_id` through the catalog's map of storage ids, `sid` through its
rows. The `_id` is the storage's own and is never replicated, so the same record has a different `_id` on another
node; use `sid` for anything that crosses nodes. A projection keeps `_id` unless it says `_id: 0`; `sid` is a field
as any other.

## Update documents

<<< @/examples/mongodb-syntax.mjs#update

`updateOne()`, `updateMany()`, `replaceOne()` and the `findOneAnd…` methods take MongoDB's operators: `$set`,
`$unset`, `$inc`, `$mul`, `$min`, `$max`, `$rename`, `$setOnInsert`, `$currentDate`, `$push` (with `$each`,
`$position`, `$slice` and `$sort`), `$addToSet`, `$pull`, `$pullAll`, `$pop`. Each update runs in a
[transaction](./transactions-conflicts): the records the filter matches are read again inside it and matched again
before they change, and `modifiedCount` counts the records the update actually changed.

An operator over a field of the record (`tags`, `votes`) is laid by the field's [kind](./fields), as
syncom's own `update()` lays it. An operator over a path into a field (`review.by`, `items.0.qty`) changes the
field's value as MongoDB walks it and writes the field whole: two nodes that change two keys of one nested object
at once keep the later of the two objects, as with any value a field holds.

## Count with `$inc`

<<< @/examples/mongodb-syntax.mjs#counter

`$inc` is the [counter](./fields#counters-add-up) of syncom's: increments from every node add up. An upsert makes the
record with the counter in it, and every `$inc` after adds to it. A number you wrote as a value, by `insertOne()` or
`$set`, is a register, and `$inc` over it is refused with `ALX_ERR_FIELD_KIND`, because a register keeps the last
value written while a counter keeps the sum. Start a counter with `$inc`, never with a value.

## Write in bulk

<<< @/examples/mongodb-syntax.mjs#bulk

`insertMany()` and `bulkWrite()` run their writes in order, a run of inserts as one transaction. A write refused on
its own account (a sid that is there, a validator, a unique key) stops an ordered bulk there; with
`ordered: false` the rest still run. Either way the call rejects with `ALX_ERR_BULK_WRITE` once the writes ran:
`writeErrors` names each refusal by its index, `result` counts what the others did, as the driver's
`MongoBulkWriteError` does.

## Aggregate

<<< @/examples/mongodb-syntax.mjs#aggregate

A leading `$match`, and a `$sort`, `$skip` and `$limit` right after it, go to the collection's cursor and its
indexes. The other stages run in memory over the rows the cursor streams: `$match`, `$project`, `$addFields`,
`$set`, `$unset`, `$group`, `$sort`, `$skip`, `$limit`, `$count`, `$unwind`. A stage that holds rows (a `$sort`, a
`$group`) holds 100 000 at most and rejects with `ALX_ERR_STAGE_LIMIT` past it; a `$sort` with a `$limit` after it
holds only the limit.

## Use it with the core alone

<<< @/examples/mongodb-syntax.mjs#lean

The plugin is `@alexify/syncom/mql`. It reads through the [query plugin](./query)'s cursors, so register `query`
before it.

## Use it across tabs and workers

A collection of a [shared database](./storage-shared-worker) (`shared.collection('Task')`) has the same methods.
On a follower, the readers run over the follower's own instance, and every writer goes to the leader, which runs it
and answers it as it would its own: the same `insertedId`, the same `ALX_ERR_BULK_WRITE`. A filter crosses to the
leader as JSON, with a `RegExp` sent as `{ $regex, $options }`.

## Take a filter from a request

<<< @/examples/mongodb-syntax.mjs#caller

`/mql` is built for your own code: by default a `$regex` runs as it is given, and a pattern that backtracks holds
the event loop. When a filter, an update or a pipeline comes from the caller of a request, say so in
`createDatabase({ mql })`. `regex: false` refuses a pattern anywhere in what a method is handed, with an
`ArgumentError` before anything is read; `limits` lowers how many rows a pipeline's stage may hold (`stageRows`),
how many letters a value a stage makes may hold (`text`), how many stages a pipeline may have (`stages`) and rows it
may hand out (`rowsOut`), how long a pattern may be (`pattern`) and how many documents one `insertMany()` or
`bulkWrite()` takes (`batch`). A limit can only be lowered: the bounds of a pipeline hold in every database. What a caller may read and write is still yours to check: a filter matches any record
of the collection.

## Limitations

- **Records are JSON.** There are no BSON types: a `Date` is stored as ISO text, `$type`'s numeric aliases (`int`,
  `double`, `long`, `decimal`) all mean a number, and a type JSON has no value of (`date`, `objectId`) matches
  nothing.
- **A dotted path in a filter does not reach into an array's documents.** `{ 'items.name': 'a' }` reads `items` as an
  object; write `{ items: { $elemMatch: { name: 'a' } } }` for an array of documents. `'items.0'` does read the
  first element.
- **Values sort as syncom sorts them:** nothing, then booleans, numbers, strings, then everything else. MongoDB puts
  booleans after documents and arrays. Without a sort, documents come in sid order, not in the order you inserted
  them.
- **`distinct()` is the collection's own.** It takes the same arguments as the driver's, but its filter is syncom's
  query, an array counts as one value, and a record without the field adds `null`. Use `$unwind` and `$group` for
  MongoDB's answer.
- **Not here:** `watch()` as a change stream ([`select().watch()`](./reactivity) is syncom's), `createIndex()` and
  `listCollections()` ([schemas](./schema) declare indexes), `db.collection()`, sessions (use
  [`transact()`](./transactions-conflicts)), collations, positional updates (`$`, `$[]`, `arrayFilters`), `$where`,
  `$expr`, `$jsonSchema`, geospatial operators, and the `$out`, `$merge`, `$lookup`, `$graphLookup`, `$facet` and
  window stages. An operator, a stage or an option of these is an `ArgumentError` that names it; a method of these is
  not on the collection at all (`db.Task.createIndex` is `undefined`).

Every method, option, operator and stage, and how each is translated, is in the
[MongoDB syntax reference](../reference/mql).
