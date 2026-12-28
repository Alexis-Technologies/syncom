// The `@alexify/syncom/testing` subpath: what a test over syncom stands on — the memory engine, an in-process link
// that mimics wrpc at the boundary with the hazards a transport has, a mesh of databases from an adjacency list,
// `settle()` for when it has gone quiet, `waitUntil()`, `withDatabase()`. No framework, no runner: node:test, vitest
// or a browser's harness call these alike.

import type { Database, Node, StorageOptions, SyncLink, SyncLinkWritable, SyncOptions } from '../../index.js';
import type { SyncApi } from '../sync/sync.js';
import type { HostApi, SyncUnit, SyncUnitOptions } from '../host/host.js';
import type { MemoryEngine } from '../memory/memory.js';

export type { SyncLink, SyncUnit, SyncUnitOptions, MemoryEngine };
/** The memory engine (`@alexify/syncom/memory`): a database that lives in the process. */
export { memoryEngine } from '../memory/memory.js';

/** A database with the sync plugin: what a node of the mesh is. */
export type SyncedDatabase = Database & SyncApi & HostApi;

/** What wrpc's `context.client` looks like to a handler of the unit. */
export interface MemoryClient {
  readonly id: string;
  data: Record<string, unknown>;
  /** Whether the link carries binary streams (`streams: true`). */
  readonly binary: boolean;
  readonly rooms: Set<string>;
  join(room: string): void;
  /** Under `streams`: a stream the host announces for the link to read — wrpc's `client.createStream`. */
  createStream?(name: string, size: number): SyncLinkWritable;
  /** Under `streams`: the stream the link announced under `id` — wrpc's `client.getStream`; read once. */
  getStream?(id: string): MemoryReadable;
}

/** The reading end of a link's stream: its chunks in order; `terminate()` lets go of it, what still comes is dropped. */
export interface MemoryReadable extends AsyncIterable<Uint8Array> {
  readonly id: string;
  terminate(): void;
}

/** A room-addressed emit: `server.to(room).except(client).emit(name, data)`. */
export interface MeshTarget {
  to(...rooms: string[]): MeshTarget;
  except(client: MemoryClient): MeshTarget;
  emit(name: string, data: unknown): void;
}

/** What wrpc's `context.server` does for the links of one host: the rooms the clients joined, `sendTo`. */
export interface MeshServer {
  readonly links: Set<MemoryLink>;
  to(...rooms: string[]): MeshTarget;
  except(client: MemoryClient): MeshTarget;
  sendTo(clientId: string, name: string, data: unknown): void;
}

/** The hazards a transport has, chosen per link. */
export interface MemoryLinkOptions {
  /** Milliseconds every call and every event waits. */
  latency?: number;
  /** Whose connection it is, as a server that authenticates would say: every call's `context.principal` (`identify()` changes it). */
  principal?: { id: string; [key: string]: unknown } | null;
  /**
   * A page of a subscription lost on the way: answer true to drop it — the link goes down with it, as a socket that
   * died (`disconnect()`), and `reconnect()` resumes after the last page delivered, so the lost page comes again.
   */
  drop?: (page: unknown) => boolean;
  /** A page delivered twice, as a flaky transport might: answer true to duplicate it. */
  duplicate?: (page: unknown) => boolean;
  /**
   * A binary transport: each end announces streams the other reads (`createStream`, `stream`/`getStream`), as over
   * wrpc on a WebSocket — a snapshot page and an attachment's bytes then cross as bytes, in chunks, with a writer
   * paced by `drain`. Off (the default), the link is text-only: pages inline, bytes as base64.
   */
  streams?: boolean;
  /**
   * The largest message the socket takes, in bytes: a call whose arguments are longer as JSON, or a stream's chunk
   * past it, takes the link down (`disconnect()`), as an engine closes a socket for a message too big.
   */
  maxMessage?: number;
  /**
   * Under `streams`: a stream failed by the transport, as wrpc fails one. Asked at every chunk written, with the
   * stream's id, the bytes sent so far and the size it was announced with; answer a code and the stream fails
   * there — its reader's iteration throws an error with that code, its writer stops — as for a reader that stalled
   * (408) or a sender too far ahead of its reader (413). A stream past its announced size or ended short of it
   * (400), let go of by its sender (499) or cut by `disconnect()` (503) fails without being asked.
   */
  failStream?: (stream: { id: string; received: number; size?: number }) => number | undefined;
  /** The host's server over the links of one host; the mesh sets it. */
  server?: MeshServer | null;
}

export interface SubscriptionHandlers {
  lastEventId?: string;
  onData?: (value: unknown, eventId?: string) => void | Promise<void>;
  onError?: (error: Error & { code?: number }) => void;
  onEnd?: () => void;
}

/**
 * An in-process `SyncLink` over a host's `sync.unit()`: arguments and results cross as JSON, `changes` is driven as
 * an async generator, a `disconnect()` aborts it and `reconnect()` re-opens every subscription from its last event
 * id — what wrpc does at the boundary.
 */
export declare class MemoryLink implements SyncLink {
  constructor(unit: SyncUnit, options?: MemoryLinkOptions);
  /** The server-side client the host sees; `data` is its bag (emptied by a reconnect, so the host greets it again). */
  readonly client: MemoryClient;
  readonly context: { client: MemoryClient; server: MeshServer | null };
  /** The methods called, in order. */
  readonly calls: string[];
  /** The events sent, in order. */
  readonly sent: string[];
  /** Whether the socket is down. */
  readonly down: boolean;
  call(method: string, args: unknown): Promise<unknown>;
  subscribe(
    method: string,
    args: unknown,
    handlers: SubscriptionHandlers,
  ): { unsubscribe(): void; readonly lastEventId?: string };
  /** Under `streams`: the chunks of a stream the host announced. */
  stream?(id: string): MemoryReadable;
  /** Under `streams`: a stream to the host, read there through `client.getStream(id)`. */
  createStream?(name: string, size: number): SyncLinkWritable;
  /** A fire-and-forget event to the host (the unit's `on` block), as wrpc would call it. */
  send(event: string, data: unknown): void;
  /** The host's event to this client — what wrpc's `client.api.syncom.on` hears. */
  deliver(event: string, data: unknown): void;
  /** The socket died: live feeds stop, calls fail (code 503), `close` is announced. */
  disconnect(): void;
  /** wrpc's reconnect: a new server-side client unless `freshClient: false`, every subscription re-opened, `reconnect` announced. */
  reconnect(options?: { freshClient?: boolean }): Promise<void>;
  /**
   * Whose connection it is from here on, as a server that authenticates tells it: `context.principal` of every call
   * after, null for nobody's. The same `id` is the same user, its rights looked at anew; another, or null, ends what
   * was given to the one before — its rooms, its feeds, what the host kept of its hello — with 401 and `reason`
   * (`'revoked'` by default).
   */
  identify(principal: { id: string; [key: string]: unknown } | null, options?: { reason?: string }): void;
  close(): void;
  on(event: string, listener: (...args: any[]) => void): void;
  once(event: string, listener: (...args: any[]) => void): void;
  off(event: string, listener: (...args: any[]) => void): void;
  emit(event: string, ...args: unknown[]): Promise<void>;
}

export interface MeshOptions<D extends SyncedDatabase = SyncedDatabase> {
  /**
   * The database of a node: `options` carries `sync.connect` to the mesh's links and `autoStart: false`, over what
   * `nodes[name]` says for this node and `sync` for every one — spread it into `createDatabase()`'s.
   */
  createStorage(name: string, options: StorageOptions): D | Promise<D>;
  /** Every link's hazards. */
  link?: MemoryLinkOptions;
  /** Sync options for every node, under `connect` and `autoStart`. */
  sync?: SyncOptions;
  /** Options for one node by name. */
  nodes?: Record<string, StorageOptions>;
  /** What every node hosts (`sync.unit(options)`); `{ access: 'public' }` by default. */
  unit?: SyncUnitOptions;
  /** The scopes a node dials for, by its name. */
  scopes?: Record<string, string[]>;
}

export interface Mesh<D extends SyncedDatabase = SyncedDatabase> {
  readonly storages: Map<string, D>;
  /** The links by the url dialed (`mem://<name>`). */
  readonly links: Map<string, MemoryLink>;
  readonly units: Map<string, SyncUnit>;
  readonly servers: Map<string, MeshServer>;
  /** The `sync.connect` the nodes dial with: a link to the host named by `mem://<name>`. */
  connect(node: Node): MemoryLink;
  get(name: string): D;
  /** Every database closed, in the order made. */
  close(): Promise<void>;
}

/**
 * N databases wired by memory links from an adjacency list — `['A', 'B']` means A dials B — every one hosting a unit,
 * every manager started.
 */
export declare function createMesh<D extends SyncedDatabase = SyncedDatabase>(
  names: readonly string[],
  edges: ReadonlyArray<readonly [string, string]>,
  options: MeshOptions<D>,
): Promise<Mesh<D>>;

export interface WaitOptions {
  /** Milliseconds before the wait rejects; 5000 by default. */
  timeout?: number;
  /** Milliseconds between polls; 10 by default. */
  step?: number;
}

/**
 * Resolves once every vector is equal and nothing is in flight — no turn queued, no page pending, no peer
 * `bootstrapping` — three polls in a row; rejects past `timeout`.
 */
export declare function settle(
  storages: Iterable<SyncedDatabase> | Map<string, SyncedDatabase>,
  options?: WaitOptions,
): Promise<void>;
/** Whether every database's vector is the same (a node's bootstrap stream, `@~`, never reaches the node it came from). */
export declare function sameVectors(storages: Iterable<Database> | Map<string, Database>): boolean;
/** Resolves once `predicate()` — a value or a promise — is true, polled every `step` ms; rejects past `timeout`. */
export declare function waitUntil(predicate: () => unknown, options?: WaitOptions): Promise<void>;
/** Deterministic pseudo-random numbers in [0, 1) over `seed`. */
export declare function prng(seed: number): () => number;
/** A database — or what opens one — for `fn`, closed after it whatever `fn` does; `fn`'s answer. */
export declare function withDatabase<D extends { close(): unknown }, T>(
  open: D | Promise<D> | (() => D | Promise<D>),
  fn: (db: D) => T | Promise<T>,
): Promise<T>;
