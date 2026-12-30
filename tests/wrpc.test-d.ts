import { expectAssignable, expectError, expectType } from 'tsd';
import { WrpcClient, connect } from '@alexify/wrpc';
import { createSharedChannel, createWrpcLink, isSyncLink, SYNC_INTROSPECTION } from '../src/wrpc/wrpc.js';
import type { SharedChannel, SyncLink, SyncLinkWritable, WrpcClientLike, WrpcLink } from '../src/wrpc/wrpc.js';

declare const client: WrpcClientLike;
const link = createWrpcLink(client);
expectType<WrpcLink>(link);
expectAssignable<SyncLink>(link);
expectType<Promise<unknown>>(link.call('syncom/hello', { node: 'a' }));
expectType<Promise<unknown>>(link.call('syncom/blobPut', { digest: 'd' }, { timeout: 60_000 }));
expectType<AsyncIterable<Uint8Array>>(link.stream('id'));
expectType<WrpcClientLike>(link.client);
expectType<'subscription'>(SYNC_INTROSPECTION.syncom.changes.kind);
expectType<{}>(SYNC_INTROSPECTION.syncom.blob);
expectType<void>(link.send('syncom/presence', { node: 'a' }));
expectType<SyncLinkWritable>(link.createStream('syncom/blobPut', 3));
expectAssignable<WrpcClientLike>({
  ...client,
  createStream: (name: string, size: number) => link.createStream(name, size),
});
expectAssignable<WrpcClientLike>({ ...client, sendEvent: (event: string, data: unknown) => void [event, data] });
expectType<{}>(SYNC_INTROSPECTION.syncom.blobPut);
createWrpcLink(client, { unit: 'replication' });
expectType<boolean>(createWrpcLink(client, { keepOpen: true }).keepOpen);
expectType<SharedChannel>(createSharedChannel(client, { keepOpen: true }));
expectError(createWrpcLink(client, { keepOpen: 1 }));
expectError(createSharedChannel(client, { keepOpen: 'yes' }));
expectError(createWrpcLink(client, { unit: 1 }));
expectError(createWrpcLink({}));

// The real client, however it was made: what a caller hands in is wrpc's own type, never one shaped by hand.
const url = 'ws://127.0.0.1/api';
expectType<WrpcLink>(createWrpcLink(await WrpcClient.connect(url)));
expectType<WrpcLink>(createWrpcLink(await connect(url, { retry: { attempts: Infinity } })));
expectType<WrpcLink>(createWrpcLink(WrpcClient.start(url)));
expectType<SharedChannel>(createSharedChannel(await connect(url)));
expectType<SharedChannel>(createSharedChannel(WrpcClient.start(url), { unit: 'syncom-db' }));

declare const value: unknown;
if (isSyncLink(value)) expectType<SyncLink>(value);
