import { expectType, expectError, expectAssignable, expectNotAssignable } from 'tsd';
import { mql, WRITERS } from '../src/mql/mql.js';
import type {
  Plugin,
  LocalId,
  MqlDocument,
  FindCursor,
  AggregationCursor,
  InsertOneResult,
  InsertManyResult,
  UpdateResult,
  DeleteResult,
  BulkWriteResult,
  ModifyResult,
  MqlWriteError,
  MqlOptions,
} from '../src/mql/mql.js';
import { query } from '../src/query/query.js';
import { createDatabase } from '../index.js';
import type { SharedCollection } from '../src/shared/shared.js';

expectType<Plugin>(mql);
expectType<readonly string[]>(WRITERS);

type User = { name: string; age: number; tags?: string[] };
const db = await createDatabase({
  plugins: [query, mql],
  schema: { entities: { User: {} } } as { entities: { User: {} }; shapes?: { User: User } },
});

// The readers: a document is the record's data with `_id` and `sid`.
const cursor = db.User.find({ age: { $gte: 18 } }, { sort: { age: -1 }, limit: 10 });
expectType<FindCursor<MqlDocument<User>>>(cursor);
expectType<FindCursor<MqlDocument<User>>>(cursor.sort({ name: 1 }).skip(1).limit(2));
const found = await cursor.toArray();
expectType<LocalId | null>(found[0]._id);
expectType<string>(found[0].sid);
expectType<string>(found[0].name);
expectType<Promise<MqlDocument<User> | null>>(cursor.next());
expectType<Promise<boolean>>(cursor.hasNext());
expectType<FindCursor<string>>(cursor.map((doc) => doc.name));
expectType<FindCursor<{ name: string }>>(cursor.project<{ name: string }>({ name: 1 }));
const iterate = async () => {
  for await (const doc of db.User.find()) expectType<MqlDocument<User>>(doc);
};
expectType<Promise<void>>(iterate());
expectType<Promise<MqlDocument<User> | null>>(db.User.findOne({ sid: 'ada' }));
expectType<Promise<number>>(db.User.countDocuments({ age: { $lt: 30 } }, { limit: 5 }));
expectType<Promise<number>>(db.User.estimatedDocumentCount());
expectType<AggregationCursor<{ _id: string; n: number }>>(
  db.User.aggregate<{ _id: string; n: number }>([{ $group: { _id: '$name', n: { $sum: 1 } } }]),
);

// The writers.
expectType<Promise<InsertOneResult>>(db.User.insertOne({ name: 'Ada', age: 36 }));
const many = await db.User.insertMany([{ name: 'Bob', age: 25 }], { ordered: false });
expectType<InsertManyResult>(many);
expectType<string>(many.insertedSids[0]);
const updated = await db.User.updateOne({ sid: 'ada' }, { $inc: { visits: 1 } }, { upsert: true });
expectType<UpdateResult>(updated);
expectType<string | null>(updated.upsertedSid);
expectType<Promise<UpdateResult>>(db.User.updateMany({}, { $set: { seen: true } }));
// Several writers: how often and for how long the method's transaction is made again after a conflict.
expectType<Promise<UpdateResult>>(db.User.updateMany({}, { $set: { seen: true } }, { retries: 1, retryFor: 200 }));
expectError(db.User.deleteOne({}, { retries: '1' }));
// What the driver syntax takes from a caller, narrowed by the database.
expectAssignable<Parameters<typeof createDatabase>[0]>({ mql: { regex: false, limits: { stageRows: 10, batch: 5 } } });
expectAssignable<Parameters<typeof createDatabase>[0]>({ mql: { limits: { text: 1024, stages: 8, rowsOut: 500 } } });
expectNotAssignable<Parameters<typeof createDatabase>[0]>({ mql: { limits: { rows: 5 } } });
expectAssignable<MqlOptions>({ limits: { pattern: 100 } });
expectError<MqlOptions>({ regex: 'no' });
expectError<MqlOptions>({ limits: { rows: 1 } });
expectType<Promise<UpdateResult>>(db.User.replaceOne({ sid: 'ada' }, { name: 'Ada', age: 37 }));
expectType<Promise<DeleteResult>>(db.User.deleteMany({ age: { $gt: 100 } }));
expectType<Promise<MqlDocument<User> | null>>(
  db.User.findOneAndUpdate({ sid: 'ada' }, { $set: { age: 38 } }, { returnDocument: 'after' }),
);
expectType<Promise<ModifyResult<MqlDocument<User>>>>(
  db.User.findOneAndDelete({ sid: 'ada' }, { includeResultMetadata: true }),
);
expectType<Promise<BulkWriteResult>>(
  db.User.bulkWrite([{ insertOne: { document: { name: 'Cy' } } }, { deleteOne: { filter: { sid: 'x' } } }]),
);
expectAssignable<MqlWriteError>({ index: 0, code: 'ALX_ERR_EXISTS', message: 'exists' });
expectError(db.User.insertOne({ name: 'Ada', age: 'old' }));
expectError(db.User.findOneAndUpdate({}, { $set: {} }, { returnDocument: 'later' }));
expectError(db.User.bulkWrite([{ upsertOne: { filter: {} } }]));

// A collection of the shared database has them too.
declare const shared: SharedCollection<User>;
expectType<FindCursor<MqlDocument<User>>>(shared.find({ name: 'Ada' }));
expectType<Promise<InsertOneResult>>(shared.insertOne({ name: 'Ada', age: 36 }));
