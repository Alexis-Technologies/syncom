import { expectError, expectType } from 'tsd';
import { openShared, elect, PROCEDURES, COLLECTION_WRITERS } from '../src/shared/shared.js';
import type {
  Shared,
  SharedDocument,
  LeaderChannel,
  Election,
  SharedCall,
  SharedCollection,
  SharedAttachments,
  SharedLocal,
  SharedStats,
} from '../src/shared/shared.js';
import { createDatabase } from '../index.js';
import { memoryEngine } from '../src/memory/memory.js';
import { createSharedChannel } from '../src/wrpc/wrpc.js';
import type { Database } from '../index.js';

declare const client: { call(method: string, args: unknown): Promise<unknown>; close(): void };
const channel = createSharedChannel(client, { unit: 'syncom-db' });
expectType<LeaderChannel>(channel as LeaderChannel);

const shared = await openShared({
  createDatabase,
  engine: memoryEngine(),
  path: 'data',
  channel: async () => channel,
  election: { locks: navigator.locks, heartbeat: 1000, misses: 3 },
  grace: 50,
  failover: 10_000,
});
expectType<Shared>(shared);
expectType<Database>(shared.db);
expectType<boolean>(shared.leader);
expectType<string>(shared.name);
expectType<'locks' | 'heartbeat' | 'follower' | 'alone'>(shared.mode);
expectType<string>(await shared.insert({ title: 'x' }));
await shared.set('t1', { title: 'y' });
await shared.transact(async (tx) => {
  await tx.update('t1', { done: true });
});
const tasks = shared.collection<{ title: string }>('Task');
expectType<SharedCollection<{ title: string }>>(tasks);
expectType<string>(await tasks.insert({ title: 'x' }));
expectType<string>(await tasks.upsert({ title: 'x' }));
const verdicts = await tasks.bulkInsert([{ title: 'a' }]);
expectType<string[]>(verdicts.success);
expectType<number>(verdicts.error[0].index);
expectType<string | null>(verdicts.error[0].sid);
expectType<Promise<Map<string, { title: string }>>>(tasks.findBySids(['t1']));
await tasks.update('t1', { title: 'y' });
expectType<number>(await tasks.count({}));
expectType<SharedAttachments>(shared.attachments);
expectType<string>((await shared.attachments.put('t1', 'a.txt', new Uint8Array(1))).digest);
await shared.attachments.put('t1', 'b.bin', new Blob(['in pieces']), { onProgress: () => {} });
expectType<AsyncIterable<Uint8Array> | undefined>(
  (await shared.attachments.stream('t1', 'b.bin', { start: 1 }))?.bytes,
);
expectType<string | undefined>((await shared.attachments.url('t1', 'b.bin', { expires: 60 }))?.url);
expectType<'public' | undefined>((await shared.attachments.publish('t1', 'b.bin'))?.access);
// A rule of the call is typed as the plugin's: it is the leader's to take (a follower rejects it).
expectType<boolean | undefined>(
  (await shared.attachments.url('t1', 'b.bin', { isPublic: ({ name }) => name === 'b.bin' }))?.public,
);
await shared.attachments.publish('t1', 'b.bin', { isPublic: () => false });
expectError(shared.attachments.url('t1', 'b.bin', { isPublic: true }));
// The sweep is the plugin's own, options and all: its rule of what is public reaches the leader's.
expectType<number | undefined>(
  (await shared.attachments.sweep({ dryRun: true, tags: false, isPublic: ({ name }) => name === 'b.bin' })).unpublished,
);
expectError(shared.attachments.sweep({ isPublic: 'all' }));
await shared.attachments.unpublish('t1', 'b.bin');
expectType<number>((await shared.attachments.sweep()).removed);
expectType<SharedLocal>(shared.local);
// The named locks over a handle of the engine of their own.
expectType<Promise<number>>(shared.locks.request('nightly', (lock) => lock.token));
expectType<Array<{ name: string; token: number; since: number; expiresAt: number | null }>>(shared.locks.query().held);
expectType<Array<{ name: string; since: number }>>(shared.locks.query().pending);
expectType<SharedLocal>(shared.local.scoped('Task'));
await shared.local.set('k', { v: 1 });
expectType<readonly string[]>(PROCEDURES);
expectType<readonly string[]>(COLLECTION_WRITERS);
const doc = shared.document<{ title: string }>('t1');
expectType<SharedDocument<{ title: string }>>(doc);
expectType<string>(doc.sid);
expectType<{ title: string } | null>(await doc.data());
doc.on('update', (data) => data?.title);
shared.on('leader', ({ generation }) => generation);
const stop = shared.live((db) => {
  const off = () => db.off('transaction', listener);
  const listener = () => {};
  db.on('transaction', listener);
  return off;
});
stop();
await shared.waitForLeadership({ signal: AbortSignal.timeout(1000) });
const procedures = shared.serve({ access: 'public' });
expectType<string>(procedures.set.access);
await shared.close();

const election = elect({ name: 'syncom:leader:data', heartbeat: 500 });
expectType<Election>(election);
const off = election.onLead(() => {});
expectType<boolean>(election.leader);
expectType<'locks' | 'heartbeat' | 'follower' | 'alone'>(election.mode);
election.yield();
election.request();
off();
election.release();
expectType<string>(shared.token);
const counts: SharedStats = shared.stats();
expectType<boolean>(counts.leader);
expectType<number>(counts.forwarded);
expectType<number>(counts.promotions);
const tab = await openShared({ createDatabase, engine: memoryEngine(), path: 'data', election: { follower: true } });
expectType<'locks' | 'heartbeat' | 'follower' | 'alone'>(tab.mode);
expectType<string>(shared.serve().set.access);
const answer = await shared.serve().set.handler({}, { id: 'tok:1', args: ['t1', {}], retry: false });
expectType<boolean>(answer.ok);
const call: SharedCall = { id: 'tok:2', args: [] };
expectType<string>(call.id);
