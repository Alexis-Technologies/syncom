import { expectError, expectType } from 'tsd';
import { sync as syncPlugin, SyncManager, isSyncLink } from '../src/sync/sync.js';
import type { BlobTransfer, SyncUnitOptions } from '../src/sync/sync.js';
import type {
  Plugin,
  SyncApi,
  SyncUnit,
  SyncProcedure,
  HostedPeer,
  Node,
  SchemaInfo,
  SharedStats,
} from '../src/sync/sync.js';
import { createDatabase } from '../index.js';

expectType<Plugin<SyncApi>>(syncPlugin);
expectType<boolean>(isSyncLink({}));
const storage = await createDatabase({ plugins: [syncPlugin] });
expectType<SyncManager>(storage.sync);
expectType<SyncUnitOptions['authorizeWrite'] | null>(storage.sync.authorizeWrite);
// What a ALX_ERR_REWOUND host may move of this node's own streams: on proof, or on its word.
expectType<SyncManager>((await createDatabase({ plugins: [syncPlugin], sync: { rewind: 'adopt' } })).sync);
// A URL in place of the bytes: asked for by a dialer, answered by a host whose store signs.
await createDatabase({ plugins: [syncPlugin], sync: { direct: true } });
await createDatabase({
  plugins: [syncPlugin],
  sync: { direct: { get: true, put: false, origins: ['http://127.0.0.1:9000'], timeout: 5000, fetch } },
});
expectError(createDatabase({ plugins: [syncPlugin], sync: { direct: { origins: 'https://a.example' } } }));
expectError(createDatabase({ plugins: [syncPlugin], sync: { rewind: 'trust' } }));
// The core alone has no sync property in its type.
expectError((await createDatabase()).sync);

// sync
const sync = storage.sync;
expectType<Node[]>(sync.listNodes());
expectType<Promise<void>>(sync.addNode({ url: 'ws://a', scopes: ['*'] }));
expectType<Promise<void>>(sync.addNode({ url: 'ws://a' }));
expectError(sync.addNode({ url: 'ws://a', type: 'uplink' }));
expectError(sync.addNode({ scopes: ['*'] }));
// Who is behind a node is the transport's to say: no credential goes through syncom.
expectError(sync.addNode({ url: 'ws://a', token: 't' }));
expectType<Promise<void>>(sync.start());
expectType<Promise<void>>(sync.stop());
expectType<Promise<void>>(sync.close());
expectType<Promise<SyncManager>>(new SyncManager(storage));

expectType<boolean>(sync.started);
expectType<Promise<void>>(sync.enableNode('ws://a', false));
expectType<Promise<Array<{ url: string; pushed: number }>>>(sync.sync());
expectType<number>(sync.peers()[0].pending);
expectType<{ queued: number; waiting: number; failed: number }>(sync.peers()[0].uploads);
expectType<boolean>(sync.peers()[0].direct);
expectType<boolean>(sync.peers()[0].caughtUp);
expectType<boolean>(sync.peers()[0].bootstrapping);
expectType<'both' | 'pull' | 'push'>(sync.peers()[0].direction);
expectType<Promise<void>>(sync.addNode({ url: 'ws://a', direction: 'pull' }));
expectError(sync.addNode({ url: 'ws://a', direction: 'sideways' }));
expectType<Promise<void>>(sync.awaitInSync());
expectType<Promise<void>>(sync.awaitInitialReplication({ signal: new AbortController().signal }));
expectType<Promise<void>>(sync.awaitDocumentPushed('id'));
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
expectType<Promise<{ size: number; via: string }>>(sync.fetchBlob('a'.repeat(64), { sid: 'r1', name: 'photo.bin' }));
expectType<Promise<{ url: string; expires: number | null; public: boolean; size: number; type: string; via: string }>>(
  sync.blobLink('a'.repeat(64), { sid: 'r1', name: 'photo.bin', expires: 60 }),
);
expectError(sync.blobLink('a'.repeat(64), { expires: '60' }));
sync.unit({
  direct: {
    isPublic: ({ sid, name, entry, data, node }) =>
      name === 'avatar' && entry.length < 1e6 && sid !== node && data !== null,
  },
});
expectError(sync.unit({ direct: { isPublic: true } }));
sync.on('transfer', (event) => {
  expectType<'upload' | 'download'>(event.direction);
  expectType<'link' | 'direct'>(event.via);
  expectType<string>(event.url);
  expectType<string | null>(event.sid);
  expectType<string | null>(event.attachment);
  expectType<number>(event.bytes);
  expectType<number>(event.size);
  expectType<'start' | 'progress' | 'end' | 'failed'>(event.phase);
  expectType<unknown>(event.error);
});
expectType<BlobTransfer[]>(sync.transfers());
expectType<'link' | 'direct'>(sync.transfers()[0].via);
expectType<Promise<Uint8Array>>(sync.fetchBytes('a'.repeat(64), { sid: 'r1', name: 'photo.bin' }));
expectError(sync.unit({ query: { regex: 'maybe' } }));
expectError(sync.unit({ allow: { hello: false } }));
// The shared log as this hub stands to it, or null without one.
expectType<SharedStats | null>(sync.shared());
const shared = sync.shared()!;
expectType<string>(shared.topic);
expectType<string | false>(shared.inbox);
expectType<string | null>(shared.appended);
expectType<number>(shared.covered);
expectType<number>(shared.holes);
expectType<{ topic: boolean; inbox: boolean }>(shared.retrying);
expectType<string | null>(shared.cursor.topic);
expectType<string | null>(shared.appended);
expectType<boolean>(shared.behind);
expectType<boolean>(shared.stuck.inbox);
expectType<number>(shared.relayed);
expectType<string | null>(sync.listNodes()[0].cursor);
expectType<SchemaInfo | null>(sync.listNodes()[0].remote!.schema);
sync.on('hello', ({ schema }) => expectType<SchemaInfo | null>(schema));
sync.on('peer', ({ schema }) => expectType<SchemaInfo | null | undefined>(schema));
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
expectType<string[] | null>(sync.peers()[0].granted);
expectType<string[] | undefined>(sync.listNodes()[0].granted);
expectType<true | string[] | undefined>(sync.listNodes()[0].unjoined);
sync.on('bootstrap', ({ records, scopes }) => {
  expectType<number>(records);
  expectType<string[] | null>(scopes);
});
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
storage.sync.on('sync', (event) => {
  expectType<number | undefined>(event.malformed);
});

expectType<boolean>(storage.sync.peers()[0].stuck);
storage.sync.on('error', (error) => {
  expectType<string | null | undefined>(error.cursor);
  expectType<number | undefined>(error.attempt);
});

expectType<boolean>(storage.sync.peers()[0].behind);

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
expectType<number | undefined>(storage.sync.shared()?.words);
expectType<boolean | undefined>(storage.sync.shared()?.asking);
storage.sync.on('session', ({ node, reason, scopes }) => {
  expectType<string>(node);
  expectType<'narrowed' | 'refused' | 'identity' | 'claimed'>(reason);
  expectType<string[]>(scopes);
});
expectType<SyncProcedure>(storage.sync.unit().blob);
expectType<string | null>(storage.sync.hosted()[0].cursor);
expectType<number | null | string>(storage.sync.peers()[0].lastError!.code);

expectType<Promise<string>>(storage.sync.toPromise('error').then((error) => error.url));

storage.sync.clear();

declare const typedSync: SyncManager;
expectType<number>(typedSync.pendingOps());

sync.on('peer', ({ url, connected, node }) => {
  expectType<string>(url);
  expectType<boolean>(connected);
  expectType<string | undefined>(node);
});
sync.on('sync', (event) => expectType<number | undefined>(event.skipped));
sync.on('node', ({ action }) => expectType<'add' | 'remove' | 'enable' | 'disable'>(action));
sync.on('hello', ({ node, scopes }) => {
  expectType<string>(node);
  expectType<string[]>(scopes);
});
sync.on('error', (error) => expectType<string>(error.url));
expectError(sync.on('nope', () => {}));
expectType<Record<string, unknown> | undefined>(sync.unit().push.meta);
expectError(sync.unit({ meta: 'x' }));
expectError(sync.unit({ limits: { opsPerMinute: 1 } }));
typedSync.on('sync', (event) => expectType<number | undefined>(event.outOfScope));
typedSync.on('sync', (event) => expectType<number | undefined>(event.equivocations));
