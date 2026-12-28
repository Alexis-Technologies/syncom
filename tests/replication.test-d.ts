import { expectError, expectType } from 'tsd';
import { createDatabase } from '../index.js';
import { outbound, replication } from '../src/replication/replication.js';
import type {
  ApplyRemoteResult,
  Plugin,
  ReplicationMethods,
  SnapshotRecord,
  StreamProof,
  SyncOp,
  VersionVector,
} from '../src/replication/replication.js';
import { sync } from '../src/sync/sync.js';

expectType<Plugin<ReplicationMethods>>(replication);
const storage = await createDatabase({ plugins: [replication] });
expectType<{ ops: SyncOp[]; first: Record<string, number> }>(
  outbound(storage.log, { exclude: 'b', vector: { a: 1 }, own: 'a' }),
);
// The sync plugin brings them; the core alone has none.
expectType<Promise<ApplyRemoteResult>>((await createDatabase({ plugins: [sync] })).applyRemote([]));
expectError((await createDatabase()).applyRemote([]));
const proof: StreamProof = [[1, 'a', 1], 'sig'];
expectType<Promise<ApplyRemoteResult>>(storage.applyRemote([], { via: { url: 'ws://x', node: 'n' } }));
expectType<Promise<void>>(storage.mergeSnapshot({} as SnapshotRecord[], { from: 'n' }));
expectType<Promise<ApplyRemoteResult>>(storage.applyRemote([], { peer: { url: null, node: 'n' } }));
expectType<Promise<ApplyRemoteResult>>(storage.applyRemote([], { author: { origin: 'n', actor: 'ann' } }));
expectError(storage.applyRemote([], { author: 'ann' }));
storage.applyRemote([]).then((result) => expectType<number>(result.skipped));
storage
  .applyRemote([])
  .then((result) => expectType<Record<string, { held: number; offered: number }> | undefined>(result.gapped));
storage.applyRemote([]).then((result) => {
  expectType<number>(result.unsigned);
  expectType<number>(result.forged);
});
expectType<Promise<{ ops: SyncOp[]; vector: VersionVector } | null>>(storage.adoptVector({ a: 1 }));
storage
  .applyRemote([])
  .then(({ refused }) => expectType<'rule' | 'actor' | 'scope' | 'ahead' | undefined>(refused?.[0]?.reason));
storage.adoptVector({ a: 1 }, { from: 'b', proofs: [proof] });
expectError(storage.adoptVector({ a: 1 }, { proofs: ['sig'] }));
storage.applyRemote([], { adoptFrom: 'host' }).then((result) => {
  expectType<VersionVector | undefined>(result.adopted);
  expectType<number>(result.malformed);
  expectType<number>(result.gaps);
});
storage.applyRemote([], { bound: ['Doc'] }).then((result) => {
  expectType<number>(result.outOfScope);
  expectType<number>(result.equivocations);
});
expectError(storage.applyRemote([], { bound: 'Doc' }));
