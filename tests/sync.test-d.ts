import { expectError, expectType } from 'tsd';
import { sync as syncPlugin, SyncManager, isSyncLink } from '../src/sync/sync.js';
import type { BlobTransfer } from '../src/sync/sync.js';
import type { Plugin, SyncApi, Node, SchemaInfo } from '../src/sync/sync.js';
import { createDatabase } from '../index.js';

expectType<Plugin<SyncApi>>(syncPlugin);
expectType<boolean>(isSyncLink({}));
const storage = await createDatabase({ plugins: [syncPlugin] });
expectType<SyncManager>(storage.sync);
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
expectType<Promise<{ size: number; via: string }>>(sync.fetchBlob('a'.repeat(64), { sid: 'r1', name: 'photo.bin' }));
expectType<Promise<{ url: string; expires: number | null; public: boolean; size: number; type: string; via: string }>>(
  sync.blobLink('a'.repeat(64), { sid: 'r1', name: 'photo.bin', expires: 60 }),
);
expectError(sync.blobLink('a'.repeat(64), { expires: '60' }));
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
expectType<string | null>(sync.listNodes()[0].cursor);
expectType<SchemaInfo | null>(sync.listNodes()[0].remote!.schema);
sync.on('peer', ({ schema }) => expectType<SchemaInfo | null | undefined>(schema));
expectType<string[] | null>(sync.peers()[0].granted);
expectType<string[] | undefined>(sync.listNodes()[0].granted);
expectType<true | string[] | undefined>(sync.listNodes()[0].unjoined);
sync.on('bootstrap', ({ records, scopes }) => {
  expectType<number>(records);
  expectType<string[] | null>(scopes);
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
sync.on('error', (error) => expectType<string>(error.url));
expectError(sync.on('nope', () => {}));
typedSync.on('sync', (event) => expectType<number | undefined>(event.outOfScope));
typedSync.on('sync', (event) => expectType<number | undefined>(event.equivocations));

// What a node that is dialed has is the host plugin's, and the log several of them share the hubs'.
expectError(sync.unit());
expectError(sync.revoke('node-id', ['a']));
expectError(sync.shared());
