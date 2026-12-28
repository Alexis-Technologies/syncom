import { expectError, expectType } from 'tsd';
import { sync as syncPlugin } from '../src/sync/sync.js';
import type { SyncManager } from '../src/sync/sync.js';
import { host } from '../src/host/host.js';
import type {
  HostApi,
  HostedPeer,
  Hosting,
  Plugin,
  SchemaInfo,
  SyncProcedure,
  SyncUnit,
  SyncUnitOptions,
} from '../src/host/host.js';
import { createDatabase } from '../index.js';

expectType<Plugin<HostApi>>(host);
// Both halves of `storage.sync`: the dialing side and the hosting one.
const storage = await createDatabase({ plugins: [syncPlugin, host] });
expectType<SyncManager & Hosting>(storage.sync);
const sync = storage.sync;
expectType<SyncUnitOptions['authorizeWrite'] | null>(storage.sync.authorizeWrite);
expectType<SyncUnit>(sync.unit({ allow: { push: false } }));
expectType<SyncUnit>(sync.unit({ query: { regex: 'safe' }, limits: { rowsPerQuery: Infinity } }));
expectType<SyncUnit>(sync.unit({ query: true }));
expectType<SyncUnit>(sync.unit({ prove: true, relays: ['node-id'] }));
expectError(sync.unit({ relays: 'node-id' }));
expectType<SyncUnit>(sync.unit({ allow: { blob: 'any' } }));
expectType<SyncUnit>(sync.unit({ limits: { bytesPerBlob: 1 << 20 } }));
expectType<SyncProcedure>(sync.unit().blobPut);
expectError(sync.unit({ limits: { bytesPerBlob: 'big' } }));
expectType<SyncUnit>(sync.unit({ limits: { blobsAtOnce: 16, blobsPerPeer: 4 } }));
expectType<SyncUnit>(sync.unit({ limits: { nodesPerUser: 256 }, forward: ({ id }) => ({ name: id }) }));
expectError(sync.unit({ forward: ['roles'] }));
expectError(sync.unit({ limits: { blobsAtOnce: 'many' } }));
expectError(sync.unit({ allow: { blob: 'maybe' } }));
sync.unit({ direct: true });
sync.unit({ direct: { get: true, put: false, expires: 30, maxExpires: 600 } });
expectError(sync.unit({ direct: { expires: '60' } }));
sync.unit({
  direct: {
    isPublic: ({ sid, name, entry, data, node }) =>
      name === 'avatar' && entry.length < 1e6 && sid !== node && data !== null,
  },
});
expectError(sync.unit({ direct: { isPublic: true } }));
expectError(sync.unit({ query: { regex: 'maybe' } }));
expectError(sync.unit({ allow: { hello: false } }));
sync.on('hello', ({ schema }) => expectType<SchemaInfo | null>(schema));
expectType<SyncUnit>(
  sync.unit({ scopes: (principal, hello) => (hello.schema?.version === 2 ? [`${principal?.id}`] : null) }),
);
expectType<SyncUnit>(
  sync.unit({ access: 'public', scopes: async (principal) => (principal === null ? false : ['*']) }),
);
expectType<SyncUnit>(sync.unit({ scopes: '*', revalidate: 0 }));
expectType<SyncUnit>(sync.unit({ nodes: 'prove', actor: (principal) => principal.email }));
expectType<SyncUnit>(sync.unit({ nodes: 'app', actor: false }));
expectError(sync.unit({ nodes: 'mine' }));
expectType<Promise<boolean>>(sync.release('phone'));
expectType<number>(sync.reauthorize());
expectType<number>(sync.reauthorize(({ node, principal }) => node === 'phone' || principal?.id === 'ann'));
expectError(sync.reauthorize('ann'));
expectError(sync.unit({ scopes: 'design' }));
expectError(sync.unit({ scopes: () => true }));
expectError(sync.unit({ authorize: () => true }));
expectType<string[] | undefined>(sync.sessions()[0].principals);
expectType<string>(sync.unit().hello.access);
expectType<SyncUnit>(
  sync.unit({
    limits: { opsPerPush: 500, bytesPerPush: 1 << 20, opsPerSecond: 200 },
    meta: { rateLimit: { limit: 5 } },
  }),
);

storage.sync.on('refused', (event) => {
  expectType<
    | 'scope'
    | 'rule'
    | 'actor'
    | 'forged'
    | 'unsigned'
    | 'equivocation'
    | 'HELLO'
    | 'PRESENCE_RATE'
    | 'PRESENCE_MALFORMED'
    | 'PRESENCE_SCOPE'
    | 'PRESENCE_FORGED'
    | 'PRESENCE_UNSIGNED'
    | 'PRESENCE_UNPROVEN'
    | 'PRESENCE_UNDECIDED'
  >(event.reason);
  expectType<number>(event.count);
  expectType<string | null>(event.node);
});

expectType<HostedPeer[]>(storage.sync.hosted());
expectType<Array<{ node: string; connections: number; principals?: string[]; undecided?: number }>>(
  storage.sync.sessions(),
);
expectType<Promise<void>>(storage.sync.revoke('node-id', ['a']));
expectType<Promise<string[]>>(storage.sync.unrevoke('node-id', ['a']));
storage.sync.on('unrevoke', ({ node, scopes, via }) => {
  expectType<string>(node);
  expectType<string[]>(scopes);
  expectType<'shared' | undefined>(via);
});
storage.sync.on('session', ({ node, reason, scopes }) => {
  expectType<string>(node);
  expectType<'narrowed' | 'refused' | 'identity' | 'claimed'>(reason);
  expectType<string[]>(scopes);
});
expectType<SyncProcedure>(storage.sync.unit().blob);
expectType<string | null>(storage.sync.hosted()[0].cursor);
sync.on('hello', ({ node, scopes }) => {
  expectType<string>(node);
  expectType<string[]>(scopes);
});
expectType<Record<string, unknown> | undefined>(sync.unit().push.meta);
expectError(sync.unit({ meta: 'x' }));
expectError(sync.unit({ limits: { opsPerMinute: 1 } }));
