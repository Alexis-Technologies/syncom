import { expectError, expectType } from 'tsd';
import { createPipeline } from '../src/pipeline/pipeline.js';
import type { Pipeline } from '../src/pipeline/pipeline.js';
import type { Shared } from '../src/shared/shared.js';
import type { Database } from '../index.js';

declare const db: Database;
const pipeline: Pipeline = createPipeline(db, {
  name: 'totals',
  source: 'Order',
  handler: async ({ sids, changes, replay, eventId }, tx) => {
    expectType<string[]>(sids);
    expectType<boolean>(replay);
    // A position of the log, or with several writers of the shared log's topic (null before its first entry).
    expectType<string | null>(eventId);
    if (changes !== null) expectType<string>(changes[0].sid);
    await tx.set('total', { n: sids.length });
  },
});
expectType<Promise<void>>(pipeline.start());
expectType<string | null>(pipeline.checkpoint);
expectType<boolean>(pipeline.idle());
expectType<Promise<void>>(pipeline.awaitIdle());
expectError(createPipeline(db, { name: 'x', source: 'Order' }));

// `leader`: what openShared() answers, its `db` the database given — a boolean is none.
declare const shared: Shared;
expectType<Pipeline>(createPipeline(shared.db, { name: 'x', source: 'Order', handler: () => {}, leader: shared }));
expectError(createPipeline(db, { name: 'x', source: 'Order', handler: () => {}, leader: true }));
expectError(pipeline.leader);
