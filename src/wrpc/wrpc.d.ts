// The `@alexify/syncom/wrpc` subpath: a WrpcClient adapted to the SyncLink
// contract. wrpc itself is injected by the caller and never imported here.

import type { SyncLink, SyncLinkWritable } from '../../index.js';
import type { SharedCall } from '../shared/shared.js';

export type { SyncLink, SyncLinkWritable } from '../../index.js';
export { isSyncLink } from '../../index.js';

/** The part of a WrpcClient the adapter relies on — checked structurally. */
export interface WrpcClientLike {
  call(method: string, args?: unknown, options?: unknown): Promise<unknown>;
  use(introspection: Record<string, Record<string, unknown>>): unknown;
  on(event: string, listener: (...args: unknown[]) => void): void;
  off(event: string, listener: (...args: unknown[]) => void): void;
  close(): void;
  /**
   * The stream of an id: a `WrpcReadable` where the server announced one, which `WrpcLink.stream()` hands on as the
   * bytes it is. wrpc types it as either end of a stream, so nothing more is asked of it here.
   */
  getStream?(id: string): object;
  /** A stream to the server — what `createStream` (an attachment's bytes) goes through. */
  createStream?(name: string, size: number): SyncLinkWritable;
  /** A fire-and-forget event to the server — what `send` (presence) goes through. */
  sendEvent?(event: string, data: unknown): void;
  readonly api?: Record<string, unknown>;
}

export interface WrpcLinkOptions {
  /** The router unit the host mounted `storage.sync.unit()` under. Default `'syncom'`. */
  unit?: string;
  /**
   * Leaves the client open as the link closes: `enableNode(url, false)`, `removeNode(url)`, the database's `close()`. For
   * a client the application calls its server through as well, and closes itself; the node says goodbye to the host
   * (`syncom/bye`), which frees the connection for the next. Default false: the client is the link's.
   */
  keepOpen?: boolean;
}

export interface WrpcLink extends SyncLink {
  stream(id: string): AsyncIterable<Uint8Array>;
  /** The client's `createStream`: a wrpc binary stream to the host. */
  createStream(name: string, size: number): SyncLinkWritable;
  /** The client's `sendEvent` under the unit's name. */
  send(event: 'syncom/presence', data: unknown): void;
  readonly keepOpen: boolean;
  readonly client: WrpcClientLike;
}

export function createWrpcLink(client: WrpcClientLike, options?: WrpcLinkOptions): WrpcLink;

/** The channel a follower of `@alexify/syncom/shared` carries its writes over: a wrpc client to the leader's router unit (`syncom-db`). */
export interface SharedChannel {
  /** A forwarded call as the wire carries it (`{ id, args, retry }`): the leader answers a retry from what it kept. */
  call(method: string, call: SharedCall): Promise<unknown>;
  close(): unknown;
  readonly client: { call(method: string, args: unknown): Promise<unknown>; close(): unknown };
}
export interface SharedChannelOptions {
  /** The router unit the leader's `serve()` is mounted under. Default `'syncom-db'`. */
  unit?: string;
  /**
   * Leaves the client open as the channel closes — after every call that failed, and with the database. For a client the
   * application calls its server through as well, and closes itself. Default false: the client is the channel's.
   */
  keepOpen?: boolean;
}

export function createSharedChannel(
  client: { call(method: string, args: unknown): Promise<unknown>; close(): unknown },
  options?: SharedChannelOptions,
): SharedChannel;

/** What `client.use()` is fed so `client.api.syncom.changes` exists without a `load()`. */
export const SYNC_INTROSPECTION: {
  readonly syncom: {
    readonly hello: {};
    readonly push: {};
    readonly snapshot: {};
    readonly changes: { readonly kind: 'subscription' };
    readonly prove: {};
    readonly bye: {};
    readonly query: {};
    readonly count: {};
    readonly blob: {};
    readonly blobPut: {};
  };
};
