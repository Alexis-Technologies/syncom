import { expectAssignable, expectError, expectType } from 'tsd';
import { replicate } from '../src/connector/connector.js';
import type {
  Replication,
  ReplicateOptions,
  PullResult,
  PushRow,
  ParkedRow,
  ConnectorDocument,
} from '../src/connector/connector.js';
import { createDatabase } from '../index.js';
import type { MongodbCheckpoint } from '../src/connector/mongodb.js';
import type { SupabaseCheckpoint } from '../src/connector/supabase.js';
import type { FirestoreCheckpoint } from '../src/connector/firestore.js';
import type { AppwriteCheckpoint } from '../src/connector/appwrite.js';

expectAssignable<MongodbCheckpoint>({ at: 1, sid: 'a' });
expectError<MongodbCheckpoint>({ at: 1, id: 'a' });
expectAssignable<SupabaseCheckpoint>({ at: '2026-01-01T00:00:00Z', sid: 'a' });
expectAssignable<FirestoreCheckpoint>({ seconds: 1, nanoseconds: 500, sid: 'a' });
expectError<FirestoreCheckpoint>({ at: 1, sid: 'a' });
// Under a lookback a run under way carries where its next page reads on.
expectAssignable<MongodbCheckpoint>({ at: 2, sid: 'b', from: { at: 1, sid: 'a' } });
expectAssignable<SupabaseCheckpoint>({
  at: '2026-01-01T00:00:01Z',
  sid: 'b',
  from: { at: '2026-01-01T00:00:00Z', sid: 'a' },
});
expectAssignable<FirestoreCheckpoint>({
  seconds: 2,
  nanoseconds: 0,
  sid: 'b',
  from: { seconds: 1, nanoseconds: 500, sid: 'a' },
});
expectAssignable<AppwriteCheckpoint>({
  updatedAt: '2026-01-01T00:00:01.000+00:00',
  sid: 'b',
  from: { updatedAt: '2026-01-01T00:00:00.000+00:00', sid: 'a' },
});
expectError<MongodbCheckpoint>({ at: 2, sid: 'b', from: { at: '1', sid: 'a' } });

const db = await createDatabase({ path: 'data' });

interface Task {
  title: string;
  done?: boolean;
}

const options: ReplicateOptions<Task, number> = {
  name: 'tasks',
  collection: 'Task',
  pull: {
    handler: async (checkpoint, batchSize) => {
      expectType<number | null>(checkpoint);
      expectType<number>(batchSize);
      return { documents: [{ sid: 't1', data: { title: 'a' } }], checkpoint: 1 };
    },
    stream: (emit, { checkpoint }) => {
      expectType<number | null>(checkpoint);
      emit({ documents: [], checkpoint: 2 });
      emit('RESYNC');
      emit('END');
      return () => {};
    },
  },
  push: {
    handler: async (rows) => {
      expectType<PushRow<Task>[]>(rows);
      expectType<Task | null | undefined>(rows[0].assumed);
      return [{ sid: rows[0].sid, data: { title: 'theirs' } }];
    },
  },
  live: true,
  retryTime: 1000,
  maxRetryTime: 30_000,
  safetyTime: 60_000,
  batchSize: 50,
  modifier: { pull: (data) => data, push: (data, sid) => ({ ...data, sid }) },
  resolve: ({ local, remote }) => remote ?? local,
  autoStart: false,
};
const replication = replicate(db, options);
expectType<Replication>(replication);
expectType<string>(replication.name);
expectType<boolean>(replication.active);
expectType<{ pull: unknown; pushed: string | null }>(replication.checkpoint);
expectType<Promise<void>>(replication.start());
expectType<Promise<void>>(replication.awaitInitialReplication());
expectType<Promise<void>>(replication.awaitInSync({ signal: new AbortController().signal }));
expectType<Promise<void>>(replication.reSync());
expectType<Promise<void>>(replication.cancel());
expectType<number>(replication.stats().pending);
expectType<number | null>(replication.stats().lastPull);
expectType<number | null>(replication.stats().lastPush);
replication.on('received', ({ documents, applied }) => expectType<number>(documents + applied));
replication.on('conflict', ({ sid, resolved }) => expectType<string>(sid + String(resolved)));
replication.on('error', (error) => expectType<'ALX_ERR_REPLICATION_FAILED'>(error.code));
replication.on('error', (error) => expectType<number | null>(error.retryIn));
replication.on('error', (error) => expectType<string>(error.connector));
replication.on('refused', ({ direction, sid, reason }) => expectType<string>(direction + sid + reason));
expectType<number>(replication.stats().refused);
expectType<number>(replication.stats().parked);
expectType<ParkedRow[]>(replication.parked);
expectType<{ sid: string; reason: string }>(replication.parked[0]);
expectError((replication.parked = []));
const parking: ReplicateOptions<Task> = {
  name: 'parking',
  collection: 'Task',
  push: { handler: (rows) => [{ sid: rows[0].sid, error: { code: 'bad_id', message: 'no' } }] },
};
expectAssignable<ReplicateOptions<Task>>(parking);
expectAssignable<PullResult>({ documents: [], checkpoint: null });
// A handler that looks back says how many of its documents it read again.
expectAssignable<PullResult<Task, number>>({
  documents: [{ sid: 't1', data: { title: 'a' } }],
  checkpoint: 1,
  reread: 1,
});
expectError<PullResult>({ documents: [], checkpoint: null, reread: '1' });
expectAssignable<ReplicateOptions<Task, number>>({
  name: 'looking',
  collection: 'Task',
  pull: { handler: async (checkpoint) => ({ documents: [], checkpoint: checkpoint ?? 0, reread: 0 }) },
});
expectAssignable<ConnectorDocument>({ sid: 'x', deleted: true });
// A document names its record by `sid`; the backend's own key is the adapter's to map.
expectError<ConnectorDocument>({ id: 'x', deleted: true });
expectError(replicate(db, { collection: 'Task' }));
expectError(replicate(db, { name: 'x', collection: 'Task', pull: { handler: 7 } }));
