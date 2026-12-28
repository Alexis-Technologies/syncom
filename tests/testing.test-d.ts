import { expectError, expectType } from 'tsd';
import {
  createMesh,
  settle,
  waitUntil,
  sameVectors,
  prng,
  withDatabase,
  memoryEngine,
  MemoryLink,
} from '../src/testing/testing.js';
import type { Mesh, MemoryEngine, MemoryReadable, SyncedDatabase } from '../src/testing/testing.js';
import type { SyncLinkWritable } from '../index.js';
import { createDatabase } from '../src/all/all.js';

const engine = memoryEngine();
expectType<MemoryEngine>(engine);
const mesh = await createMesh(['A', 'B'], [['A', 'B']], {
  // `/all`'s createDatabase over a spread of StorageOptions (`plugins?: Plugin<any>[]`) answers `any`: the node's
  // type is said here, as an application's factory would.
  createStorage: (name, options): Promise<SyncedDatabase> =>
    createDatabase({ ...options, path: name, engine, lock: false, logger: false }),
  link: {
    latency: 1,
    drop: () => false,
    duplicate: (page) => page === null,
    streams: true,
    maxMessage: 65_536,
    // A stream the transport fails once a megabyte of it was sent, as wrpc fails one whose reader stalled.
    failStream: ({ id, received, size }) => (id !== '' && received > 1_048_576 && size !== 0 ? 408 : undefined),
  },
  unit: { access: 'public' },
  scopes: { A: ['*'] },
});
const a = mesh.get('A');
expectType<string>(a.nodeId);
expectType<Map<string, MemoryLink>>(mesh.links);
// Under `streams` the link and the host's client each announce a stream the other reads.
const wired = mesh.links.get('mem://B')!;
expectType<boolean>(wired.client.binary);
expectType<SyncLinkWritable | undefined>(wired.createStream?.('upload', 3));
expectType<MemoryReadable | undefined>(wired.client.getStream?.('s1'));
expectType<MemoryReadable | undefined>(wired.stream?.('s2'));
expectType<SyncLinkWritable | undefined>(wired.client.createStream?.('download', 3));
await settle(mesh.storages);
await settle([a, mesh.get('B')], { timeout: 1000, step: 5 });
expectType<boolean>(sameVectors(mesh.storages));
await waitUntil(() => a.stats().queue === 0, { timeout: 100 });
expectType<number>(prng(7)());
const link = new MemoryLink(mesh.units.get('A')!, { latency: 5 });
link.disconnect();
await link.reconnect({ freshClient: false });
expectType<string[]>(link.calls);
expectType<boolean>(link.down);
expectType<unknown>(await link.call('syncom/hello', {}));
expectType<void>(link.identify({ id: 'ann' }));
expectType<void>(link.identify(null, { reason: 'expired' }));
expectError(link.identify({ name: 'ann' }));
const count = await withDatabase(
  () => createDatabase({ engine, path: 'solo', lock: false }),
  async (db) => (await db.list()).length,
);
expectType<number>(count);
await mesh.close();
expectType<Mesh<SyncedDatabase>>(mesh);
expectType<SyncedDatabase>(a);
