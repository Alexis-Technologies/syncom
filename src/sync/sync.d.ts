// The sync of ops as a plugin (@alexify/syncom/sync): `createDatabase({ plugins: [sync] })`
// gives the storage its `sync`, the SyncManager — the dialing side (nodes,
// links, pushes, the feed). What a node that is dialed adds to it (`unit()`,
// `revoke()`…) is the host plugin's (@alexify/syncom/host), and the log
// several servers share the hubs' (@alexify/syncom/hubs). The options
// (`createDatabase({ sync })`), the hooks, the link contract and the apply
// path are the core's (index.d.ts); the manager, its events and what it
// reports are declared here. Without the plugin `storage.sync` is
// `ALX_ERR_PLUGIN_MISSING`.

import type {
  Plugin,
  Database,
  SyncOptions,
  SyncLink,
  Node,
  SchemaInfo,
  VersionVector,
  Principal,
} from '../../index.js';
import type { ReplicationMethods } from '../replication/replication.js';

export type { Plugin, Database, SyncOptions, SyncLink, Node, Principal, SchemaInfo, VersionVector };

/** What the plugin adds to a storage: the manager at `storage.sync`, and the paths a peer's state comes by (`@alexify/syncom/replication`). */
export interface SyncApi extends ReplicationMethods {
  readonly sync: SyncManager;
}

/** The plugin: the storage gets its SyncManager once the log is open. */
export declare const sync: Plugin<SyncApi>;

export { isSyncLink } from '../../index.js';

/** One dialed peer, as `sync.peers()` reports it. */
export interface PeerView {
  url: string;
  node: string | null;
  connected: boolean;
  subscribed: boolean;
  cursor: string | null;
  lastSync: number | null;
  /**
   * Ops waiting in the outbox, plus one while a push is in flight, an attachment's bytes are going up, or bytes
   * that failed to go up are owed (`uploads.failed`).
   */
  pending: number;
  /**
   * The attachments this node still owes the peer the bytes of: `queued` all of them, `waiting` those whose bytes
   * this node lacks itself (a relay that never read them: no debt it can pay), `failed` those whose upload failed —
   * tried again once they have waited, at the next sign of life on the link or by `sync()`. While any failed one
   * may still go over this link the node is not in sync with the peer (`awaitInSync()`).
   */
  uploads: { queued: number; waiting: number; failed: number };
  /**
   * Whether URLs are asked of this peer for a blob's bytes (`sync.direct`): false without the option, and — a URL
   * of its having failed (`sync.direct.failed`) — until its next hello, the bytes going over the link meanwhile.
   */
  direct: boolean;
  /**
   * A push to this peer failed (or its outbox overflowed `sync.maxOutbox`):
   * what it lacks is pushed from the vector at the next sign of life on the
   * link — a page received from it, an op to relay — or by `sync()`.
   */
  behind: boolean;
  /**
   * A page of this peer's feed failed to apply three times in a row; the
   * subscription is closed and nothing past that page is taken until the
   * application intervenes (`enableNode` off and on, or a bootstrap).
   */
  stuck: boolean;
  /** The host refused this node's feed for good — 403, a handshake loop, a stuck feed, a kinds mismatch: not waited for until a hello succeeds again. */
  terminal: boolean;
  /** The last failure on the way to this peer, or null. */
  lastError: { code: string | number | null; message: string; at: number } | null;
  /**
   * The streams with a gap in them, by key (64 at most a direction): `held` of each on the side that took none of what
   * followed, and the first seq `offered` past it. `pull`: of this peer's feed, here; `push`: of this node's, there. A
   * stream leaves once it goes on. Nothing waits for one — `awaitInSync()` resolves over it — so look here.
   */
  gaps: {
    pull: Record<string, { held: number; offered: number }>;
    push: Record<string, { held: number; offered: number }>;
  };
  direction: 'both' | 'pull' | 'push';
  /**
   * The scopes its last hello granted, where they are less than this node asks for (`['*', '@a']`: every one but `a`,
   * which the host took back); null where it has them all.
   */
  granted: string[] | null;
  /** The host's feed read to its end since the last page with ops (its idle page) — what `awaitInSync()` waits for. */
  caughtUp: boolean;
  /**
   * A snapshot is being joined from this peer: its vector may be adopted already, the cursor saved and the
   * `bootstrap` event told not yet.
   */
  bootstrapping: boolean;
}

/** The events a SyncManager emits; listeners are contained. */
export interface SyncEvents {
  /** A link came up (with the host's node id and schema after hello), went down, or came back. */
  peer: (event: {
    url: string;
    connected: boolean;
    node?: string;
    reconnected?: boolean;
    schema?: SchemaInfo | null;
  }) => void;
  /** A push went out (`pushed`) or a page came in (`received` and the apply result). */
  sync: (event: {
    url: string;
    pushed?: number;
    received?: number;
    applied?: number;
    skipped?: number;
    duplicates?: number;
    gaps?: number;
    malformed?: number;
    unsigned?: number;
    forged?: number;
    outOfScope?: number;
    equivocations?: number;
  }) => void;
  /** A host's state was joined: of the scopes granted since alone, or whole (`scopes` null). */
  bootstrap: (event: { url: string; records: number; scopes: string[] | null }) => void;
  /**
   * A blob's bytes on their way to a peer (`upload`) or from one (`download`: a `fetchBlob` into this node's store,
   * a `fetchBytes`), from its start to its end: `phase` is `'start'`, then `'progress'` once a mebibyte at most,
   * then `'end'` — or `'failed'`, with the `error`, where it broke. A transfer that failed and is made again — by
   * another peer, or over the link after a URL — is another transfer, from its own start.
   */
  transfer: (
    event: BlobTransfer & {
      phase: 'start' | 'progress' | 'end' | 'failed';
      /** Why it failed: on `phase: 'failed'` alone. */
      error?: unknown;
    },
  ) => void;
  /**
   * Hosting side: what a peer sent was refused. Ops — out of scope, forged,
   * unsigned under 'require', or a fork of a stream (`equivocation`: another
   * op at a seq this node holds, or a broken chain; `node` the pusher); a
   * presence update — not the peer's own, of a scope it did not ask for,
   * past the rate, malformed or unsigned (`PRESENCE_*`, one each); a presence
   * update before hello (`HELLO`, `node` null).
   */
  refused: (event: {
    node: string | null;
    reason:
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
      | 'PRESENCE_UNDECIDED';
    count: number;
    /** Who was behind the node, where the transport knows its callers. */
    principal?: Principal;
  }) => void;
  /**
   * A failure on the way to a peer; `url` names it. A page of the feed that
   * could not be applied comes as `code: 'ALX_ERR_PAGE_FAILED'` (with `cursor`, the
   * last position saved, and `attempt`), and is retried from that cursor;
   * the third failure in a row is `code: 'ALX_ERR_STUCK'`. A host that answers 428
   * to five fresh hellos in a row is `code: 'ALX_ERR_HANDSHAKE_LOOP'`. A refusal the
   * host answered with comes as the link delivered it: a numeric `code`.
   */
  error: (error: Error & { url: string; code?: string | number; cursor?: string | null; attempt?: number }) => void;
  start: () => void;
  stop: () => void;
  node: (event: { url: string; action: 'add' | 'remove' | 'enable' | 'disable' }) => void;
  /** A link was accepted, before hello. */
  connect: (event: { url: string }) => void;
  /** Hosting side: a peer greeted this node: what it was granted, and who is behind it where the transport knows. */
  hello: (event: { node: string; scopes: string[]; schema: SchemaInfo | null; principal?: Principal }) => void;
  /**
   * Hosting side: a session cut short — its user may have less (`'narrowed'`: `scopes` are what went) or nothing here
   * (`'refused'`), signed out or gave way to another on the connection (`'identity'`), or the node is another user's
   * (`'claimed'`). A socket that closes is none of these.
   */
  session: (event: {
    node: string;
    reason: 'narrowed' | 'refused' | 'identity' | 'claimed';
    scopes: string[];
    principal?: Principal;
  }) => void;
  /** Hosting side: `revoke(node, scopes)` took scopes back from a peer; `via` where another hub of a shared log did. */
  revoke: (event: { node: string; scopes: string[]; via?: 'shared' }) => void;
  /** Hosting side: `unrevoke(node, scopes)` gave scopes back to a peer; `via` where another hub of a shared log did. */
  unrevoke: (event: { node: string; scopes: string[]; via?: 'shared' }) => void;
}

export interface NodeData {
  url: string;
  scopes?: string[];
  /**
   * What the link carries. `'both'` (the default) pushes and subscribes; `'pull'` only subscribes — nothing of this
   * node goes to the peer, and retention does not wait for it; `'push'` only pushes — no feed, no bootstrap.
   */
  direction?: 'both' | 'pull' | 'push';
}

/** The dialing side of replication. `Hosting` (`@alexify/syncom/host`) and `Hubs` (`/hubs`) are what those plugins add to it. */
export interface SyncManager {
  readonly storage: Database;
  readonly started: boolean;
  /** Ops queued for peers over every dialed peer — what the outbox gauge reads. */
  pendingOps(): number;
  on<E extends keyof SyncEvents>(event: E, listener: SyncEvents[E]): void;
  once<E extends keyof SyncEvents>(event: E, listener: SyncEvents[E]): void;
  off<E extends keyof SyncEvents>(event: E, listener?: SyncEvents[E]): void;
  listenerCount(event: keyof SyncEvents): number;
  listeners<E extends keyof SyncEvents>(event: E): SyncEvents[E][];
  eventNames(): (keyof SyncEvents)[];
  /**
   * The next `event`'s first argument; rejected with `signal.reason` where `signal` aborts first, its
   * listener taken off either way.
   */
  toPromise<E extends keyof SyncEvents>(
    event: E,
    options?: { signal?: AbortSignal },
  ): Promise<Parameters<SyncEvents[E]>[0]>;
  /** The application's listeners of `event`, or of every event, dropped; syncom's own (replication…) stay. */
  clear(event?: keyof SyncEvents): void;
  addNode(nodeData: NodeData): Promise<void>;
  removeNode(url: string): Promise<void>;
  enableNode(url: string, enabled?: boolean): Promise<void>;
  listNodes(): Node[];
  start(): Promise<void>;
  stop(): Promise<void>;
  /** `stop()`, and every feed this node hosts ends: what the database's `close()` calls. */
  close(): Promise<void>;
  /** Pushes whatever the connected peers (or one) lack right now. */
  sync(url?: string): Promise<Array<{ url: string; pushed: number }>>;
  peers(): PeerView[];
  /**
   * Resolves once every enabled node is in sync with this one: each link up and greeted, nothing left to push to it
   * and its feed read to its end (the host's idle page); `signal` cuts the wait short.
   */
  awaitInSync(options?: { signal?: AbortSignal | null }): Promise<void>;
  /** Resolves once every enabled node has been in sync at least once since it was dialed — what a client waits for before it reads. */
  awaitInitialReplication(options?: { signal?: AbortSignal | null }): Promise<void>;
  /** Resolves once the newest op this node made for the record is acknowledged by every enabled node it goes to; at once when it made none. */
  awaitDocumentPushed(sid: string, options?: { signal?: AbortSignal | null }): Promise<void>;
  /**
   * A blob fetched from the connected peers INTO this node's blobs store, by digest (`syncom/blob`): over a binary
   * stream its pieces are counted, hashed and written into a session of the store as they come — neither end holds
   * it — and committed only if they are the digest's. Resolves to its bytes and the url of the peer they came from.
   * Whoever asks for a digest while it is being fetched waits for that one transfer, and one peer is asked for six
   * blobs at a time: the rest wait their turn. `ALX_ERR_BLOB_NOT_FOUND` where no peer holds it — or none served it
   * now: `busy` on the error counts the peers that said to wait (429, 503) — `ALX_ERR_BLOB_TOO_LARGE` past what the
   * store takes, `ALX_ERR_BLOBS_UNSUPPORTED` on a node whose engine keeps no blobs.
   */
  fetchBlob(digest: string, named?: { sid: string; name: string }): Promise<{ size: number; via: string }>;
  /**
   * A URL to a blob for a reader, asked of the connected peers (`syncom/blob` with `link: true`): the first host
   * that answers URLs (`unit({ direct })`) signs one, good for `expires` seconds — its own default where none is
   * asked, its `maxExpires` at most. `expires` in the answer is the time it ends, in milliseconds; `via` the url of
   * the peer that signed. The URL is held to what one may be (an origin of `sync.direct.origins` where any is named,
   * else `https:` to a public host);
   * nothing checks the bytes behind it. `ALX_ERR_BLOB_URL_UNAVAILABLE` (`digest`, `asked`, `cause`) where none signs.
   */
  blobLink(
    digest: string,
    options?: { sid?: string; name?: string; expires?: number },
  ): Promise<{ url: string; expires: number | null; public: boolean; size: number; type: string; via: string }>;
  /**
   * The transfers of a blob's bytes under way, to and from the peers this node dials: each as the `transfer` event
   * tells it, with how far it is now. A copy: nothing of it moves.
   */
  transfers(): BlobTransfer[];
  /**
   * The bytes of a blob asked of the connected peers by digest, whole (64 MiB at most), checked and kept in this
   * node's blobs store where it has one; `ALX_ERR_BLOB_NOT_FOUND` where none holds them.
   */
  fetchBytes(digest: string, named?: { sid: string; name: string }): Promise<Uint8Array>;
  /**
   * Carries a presence instance (`@alexify/syncom/presence`): its updates go
   * to every connected host as the `syncom/presence` event, a host's come
   * back to it, a host hands its room's to this node at hello. Returns the
   * function that stops carrying it.
   */
  presence(instance: PresenceCarried): () => void;
}

/** A transfer of a blob's bytes to or from a peer this node dials: what `sync.transfers()` lists and the `transfer` event tells. */
export interface BlobTransfer {
  direction: 'upload' | 'download';
  /** The peer's url, whichever way the bytes go. */
  url: string;
  digest: string;
  /** The record and the attachment the transfer was named by, or null where a fetch named none. */
  sid: string | null;
  attachment: string | null;
  /** How the bytes go: over the link, or straight to or from a URL the host signed (`sync.direct`). */
  via: 'link' | 'direct';
  /** The bytes so far, of `size`. */
  bytes: number;
  size: number;
}

/** What `presence()` carries: the shape of a `Presence` of `@alexify/syncom/presence`. */
export interface PresenceCarried {
  readonly scope: string;
  readonly node: string;
  readonly local: Record<string, unknown> | null;
  apply(update: unknown, options?: { from?: string | null }): Promise<unknown>;
  encode(nodes?: readonly string[] | null): unknown;
  on(event: 'update', listener: (update: any) => void): void;
  off(event: 'update', listener?: (update: any) => void): void;
}

export interface SyncManagerConstructor {
  readonly prototype: SyncManager;
  new (storage: Database, options?: SyncOptions): Promise<SyncManager>;
}

export declare const SyncManager: SyncManagerConstructor;
