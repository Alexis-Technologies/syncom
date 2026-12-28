// The sync of ops as a plugin (@alexify/syncom/sync): `createDatabase({ plugins: [sync] })`
// gives the storage its `sync`, the SyncManager — the dialing side (nodes,
// links, pushes, the feed) and `unit()`, the hosting side a wrpc server
// mounts. The options (`createDatabase({ sync })`), the hooks, the link contract and
// the apply path are the core's (index.d.ts); the manager, its events and
// what it reports are declared here. Without the plugin `storage.sync` is
// `ALX_ERR_PLUGIN_MISSING`.

import type {
  Plugin,
  Database,
  SyncOptions,
  SyncLink,
  Node,
  SchemaInfo,
  VersionVector,
  SyncOp,
  PeerRef,
  Principal,
  RecordData,
  AttachmentPublicQuery,
} from '../../index.js';

export type { Plugin, Database, SyncOptions, SyncLink, Node, Principal, SchemaInfo, VersionVector };

/** What the plugin adds to a storage: the manager at `storage.sync`. */
export interface SyncApi {
  readonly sync: SyncManager;
}

/** The plugin: the storage gets its SyncManager once the log is open. */
export declare const sync: Plugin<SyncApi>;

export { isSyncLink } from '../../index.js';

/** Hosting side: a peer with a live `changes` feed on this node. */
export interface HostedPeer {
  node: string;
  /** The scopes the feed serves; `null` for every scope, `['*', '@a']` for every one but `a`. */
  scopes: string[] | null;
  since: number;
  cursor: string | null;
}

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

/** What a node says of itself at hello, as `unit({ scopes })` is handed it: everything but its vector. */
export interface PeerHello {
  node: string;
  version?: number;
  scopes?: string[];
  schema?: SchemaInfo | null;
  kinds?: string[];
  /** Whether the caller has a `sync.scope` of its own: without one a host that scopes its records refuses it (400 `UNSCOPED`), but for a reader. */
  scoped?: boolean;
  /** What its link carries (`addNode({ direction })`); under `'pull'` its pushes and its uploads are refused. */
  direction?: 'both' | 'pull' | 'push';
}

/** The scopes a user may have; what is no list allows nothing. */
export type ScopesAllowed = readonly string[] | null | undefined | false;

export interface SyncUnitOptions {
  /** wrpc's access level for the four procedures (default `'session'`). */
  access?: string;
  /** Presence on this host: how long a state is kept for newcomers (`timeout`, 30 000 ms), updates per second per peer (`rate`, 20), states per scope (`max`, 1 024). */
  presence?: { timeout?: number; rate?: number; max?: number };
  /**
   * What a user may have here: the scopes it may read and write, `'*'` among them for every one, and `[]` for the
   * global records alone. `principal` is who calls as the transport knows it (wrpc's `context.principal` under `auth`;
   * null where nobody signs in), `hello` what its node said of itself. A node is granted what it asked for of the list,
   * all of the list where it asked for everything. Asked again while the session lasts (`revalidate`); what is no list
   * is 403, a function that throws takes nothing away and lets nothing through until it answers (503 `UNDECIDED`), one
   * that throws an error with a status of its own (`code` 400 to 599) has answered. `'*'` in place of the function:
   * everybody may have everything. Required where the database scopes its records (`sync.scope`).
   */
  scopes?: '*' | ((principal: Principal | null, hello: PeerHello) => ScopesAllowed | Promise<ScopesAllowed>);
  /** How long an answer of `scopes` stands at most, in ms (up to a tenth less, at random), before it is asked again ahead of the next thing taken or sent: 60 000; 0 for never. */
  revalidate?: number;
  /** How a `changes` value is labelled with its position (wrpc's tracked shape by default). */
  tracked?: (id: string, data: unknown) => unknown;
  pageSize?: number;
  pageBytes?: number;
  /** Per-peer push limits: a page over `opsPerPush`/`bytesPerPush` is refused with 413, a peer over `opsPerSecond` with 429. */
  limits?: SyncLimits;
  /** Copied onto every procedure of the unit — what a wrpc `onRequest` hook reads as `context.procedure.meta`. */
  meta?: Record<string, unknown>;
  /**
   * Whose a node is, where the transport knows its callers: the first user's that greets as it (`'bind'`, the default),
   * the holder's of its key (`'prove'`: turns `prove` on), or the application's to say (`'app'`).
   */
  nodes?: 'bind' | 'prove' | 'app';
  /** The only name an op of a user's node may carry as its author: the principal's `id` by default; false holds it to nobody. */
  actor?: false | ((principal: Principal) => string);
  /**
   * On a hub that cannot write: what of the user goes with a push to the hub that lands it, beside its `id` — the fields
   * that one's `authorizeWrite` reads of `peer.principal` (`({ roles }) => ({ roles })`). They are written to the shared
   * log as they are: never a token. Nothing but the id by default.
   */
  forward?: (principal: Principal) => Record<string, unknown> | null | undefined;
  /**
   * Which procedures this unit serves (every one by default): a peer asking for `push` where it is off is refused
   * with 403 `READ_ONLY`, for `snapshot` or `changes` with 403 `NOT_SERVED`. `blob` is `'named'` (`true`; the
   * default: a digest served to a peer that names a live record in its scopes holding it), `'any'` (by digest alone
   * — a trusted mesh's) or `false`.
   */
  allow?: { push?: boolean; changes?: boolean; snapshot?: boolean; blob?: boolean | 'named' | 'any' };
  /**
   * The host's rule on what a peer may write, asked of every pushed op before it is applied, with the record as it
   * is here (`current`, null for none) and as the op would leave it (`after`): `false` refuses the op — logged as a
   * withheld scrub (skipped, scrubbed, `withheld`), relayed as a no-op that applies nowhere, a purge included, no gap
   * in its stream — and names it in the push's answer (`refused`, `reason: 'rule'`), with the
   * record as it is once the page has landed (`records`), for the pusher to undo it by (`ALX_ERR_WRITE_REFUSED`). A
   * throw fails the page: the pusher offers it again.
   */
  authorizeWrite?: (context: {
    op: SyncOp;
    peer: PeerRef | null;
    current: RecordData | null;
    after: RecordData | null;
  }) => boolean | Promise<boolean>;
  /**
   * Ask every peer to prove it holds the key that is its node id before anything is taken or handed to it: hello
   * answers a `challenge`, the peer signs it (`syncom/prove`), and until then push, snapshot and changes are 403
   * `UNPROVEN`. On by default under `sync.signatures: 'require'`; needs the signing plugin.
   */
  prove?: boolean;
  /**
   * The node ids whose word this host takes, from a push, of what the state they push covers: your own servers that
   * read one host and push to this one. Without it a third node's later ops, pushed by them, are a gap here
   * (`ALX_ERR_GAP` at the pusher). A node named here can have another's ops dropped, so it needs `prove: true`.
   */
  relays?: readonly string[] | null;
  /**
   * Serve `query` and `count` — a thin client's read of this host's records through the query plugin, in its scopes —
   * and whether a `$regex` is taken from the wire: `true` is `{ regex: false }` (refused, 400 `REGEX`); `'safe'` takes
   * a pattern `safeRegex` passes (no nested quantifier, backreference or lookaround); `true` any (a trusted peer's:
   * a pattern runs on this host's event loop).
   */
  query?: boolean | { regex?: false | true | 'safe' };
  /**
   * Whether this host answers a URL its blobs store signed in place of a blob's bytes, to a peer that asks for one
   * (`sync.direct`): the peer then downloads from where the store keeps the blob, and the bytes pass through no
   * host. `true` is both ways at the defaults; off by default. A `TypeError` where the store signs no URLs
   * (`s3Blobs({ presigner })` does). Through the same door as the bytes: a peer is told nothing more.
   */
  direct?: boolean | UnitDirectOptions;
}

export interface SyncLimits {
  opsPerPush?: number;
  /** The JSON length of a page's `ops`. */
  bytesPerPush?: number;
  /** A token bucket per peer, refilled at this rate and holding one second's worth. */
  opsPerSecond?: number;
  /**
   * For a peer granted everything, the rows one `query` answers at most; for a scoped peer, the rows one `query` or
   * `count` READS — the walk goes on until the window is full or the budget is spent, and `capped` says when the
   * budget ended it (500 by default; `Infinity` for none).
   */
  rowsPerQuery?: number;
  /**
   * The bytes one `syncom/blobPut` may carry (413 `BYTES_PER_BLOB` past it): 64 MiB where the unit says nothing, and
   * never more than the host's blobs store takes for one blob — `Infinity` leaves that cap alone.
   */
  bytesPerBlob?: number;
  /**
   * How many transfers of a blob's bytes this unit carries at once — an upload being kept, a download being read
   * out, a direct upload being checked. Past it a call is 503 `BUSY`, which a dialer asks again. No default: a unit
   * that names none takes as many as are asked of it, and each holds a part's buffers of the store (over a bucket,
   * `(concurrency + 1) × partSize`: 40 MiB). A whole number, or `Infinity`.
   */
  blobsAtOnce?: number;
  /** The same for one node: how many of those transfers a single peer may hold at once. No default. */
  blobsPerPeer?: number;
  /**
   * How many nodes one user may have (`nodes: 'bind'`): greeting as the next is 429 `NODES_PER_USER` until one is
   * released (`sync.release(node)`). Counted by each instance: several over one database may let a few more through. No
   * default. A whole number, or `Infinity`.
   */
  nodesPerUser?: number;
}

export interface UnitDirectOptions {
  /** Answer a URL to download from. On by default. */
  get?: boolean;
  /** Answer a URL to upload to. On by default. */
  put?: boolean;
  /** Seconds a URL for a transfer is good for: 60 by default, 1 to 604 800 (a week). */
  expires?: number;
  /** The most seconds a URL a reader asked for may be good for: an hour by default, never less than `expires`. */
  maxExpires?: number;
  /**
   * Whether an attachment is public, for a store that publishes (`s3Blobs({ publicUrl })`): the last word for this
   * unit's peers, whatever its register says. Without it the node's rule decides (`attachments({ isPublic })`),
   * and without that the store's own (`publicAccess`). It rules this unit alone: the node's own `url()`, `publish()`
   * and `sweep()` go by the node's rule. A public attachment's link is its published copy's URL, which does not
   * end; what this unit takes of one is published at once.
   */
  isPublic?: (query: AttachmentPublicQuery) => boolean;
}

export interface SyncProcedure {
  access: string;
  handler: (...args: any[]) => unknown;
  meta?: Record<string, unknown>;
}

/** What a host mounts: `defineRouter({ syncom: storage.sync.unit() })`. */
export interface SyncUnit {
  hello: SyncProcedure;
  push: SyncProcedure;
  snapshot: SyncProcedure;
  changes: SyncProcedure;
  /** The challenge hello handed a peer, signed under its key. */
  prove: SyncProcedure;
  /** An attachment's bytes by digest (`syncom/blob { digest, sid, name }`), as `allow.blob` serves them. */
  blob: SyncProcedure;
  /**
   * The bytes of an attachment whose register the peer pushed — `{ digest, sid, name }` with `stream` and `size` (a
   * stream of the transport's the peer announced, read in pieces) or `base64` (where the link carries no stream) —
   * taken where a live record in its scopes names the digest under that name; without bytes a probe answering
   * `{ digest, have, stream }`: whether the host holds them, and whether this connection carries a stream.
   */
  blobPut: SyncProcedure;
  /** `unit({ query: true })`: a query over an entity, its rows in the peer's scopes; a count. */
  query?: SyncProcedure;
  count?: SyncProcedure;
  /** The inbound events (wrpc's `on` block): `presence`, a peer's presence update, relayed to its scope's room. */
  on: { presence: SyncProcedure };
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

export interface SyncManager {
  readonly storage: Database;
  readonly started: boolean;
  /** The host's rule on what a peer may write (`createDatabase({ sync: { authorizeWrite } })`), every unit's default and the writer's over the inbox; null for none. */
  readonly authorizeWrite: SyncUnitOptions['authorizeWrite'] | null;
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
  /** Hosting side: every peer with a live `changes` feed here. */
  hosted(): HostedPeer[];
  /** Hosting side: every peer greeted here with a live session, how many connections hold one — what a `revoke` reaches — and the ids of the users behind them, where the transport knows. */
  sessions(): Array<{ node: string; connections: number; principals?: string[]; undecided?: number }>;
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
   * Hosting side: takes `scopes` back from the peer `node` on every unit of this manager — its live feeds end, it
   * is told at once (`syncom/revoke`), its grant is narrower from here on and its next hello says so (`revoked`).
   * `['*']` takes every scope, by whatever name it was granted: the global records alone are left. Of a grant of
   * everything the rest is left (`['*', '@a']`: every scope but `a`). All of that at the call. Resolves once it is on
   * the medium, so that a restart grants the scopes no more; rejects with `ALX_ERR_UNPERSISTED` where it is not (held
   * back for as long as this process lasts: say it again), and with `ALX_ERR_READ_ONLY` on a hub that cannot write.
   */
  revoke(node: string, scopes: string[]): Promise<void>;
  /**
   * Hosting side: gives `scopes` back to the node `node` that `revoke()` took, every one it lacks for `['*']`: what its
   * user may have of them it is granted again. A node that is connected hears of it at once (`syncom/greet`) and fetches
   * their records anew; one that is away is granted them at its next hello. While `'*'` is held back a scope by its name
   * is not given back. Over a shared log every hub gives them back, but for a revocation of another hub this one has
   * not heard of yet: that one stands. Resolves to the scopes the node lacks no more, once that is on the medium;
   * rejects with `ALX_ERR_UNPERSISTED` where it is not or what was taken does not read — nothing was given back — and
   * with `ALX_ERR_READ_ONLY` on a hub that cannot write.
   */
  unrevoke(node: string, scopes: string[]): Promise<string[]>;
  /**
   * Hosting side: what users may have changed: the unit's `scopes` is asked again now for the sessions `where` picks
   * (every one without it), and nothing more goes by the answer before. Answers how many were asked. On this hub: the
   * servers of an application hear of a user by wrpc's `server.rpc.recheck({ subject })`.
   */
  reauthorize(where?: (session: { node: string; principal: Principal | null }) => boolean): number;
  /**
   * Hosting side: a node nobody's again (`unit({ nodes: 'bind' })`): the next user that greets as it has it. Resolves to
   * whether it was somebody's.
   */
  release(node: string): Promise<boolean>;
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
  /** The shared log as this hub stands to it (`sync.sharedLog`), or null without one. */
  shared(): SharedStats | null;
  /**
   * Carries a presence instance (`@alexify/syncom/presence`): its updates go
   * to every connected host as the `syncom/presence` event, a host's come
   * back to it, a host hands its room's to this node at hello. Returns the
   * function that stops carrying it.
   */
  presence(instance: PresenceCarried): () => void;
  unit(options?: SyncUnitOptions): SyncUnit;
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

/** `sync.shared()`: the topics, the consumer's cursors, the relay's watermark (the last log position every op at or below which is in the topic) and the counts. */
export interface SharedStats {
  topic: string;
  inbox: string | false;
  running: boolean;
  cursor: { topic: string | null; inbox: string | null };
  /** The watermark: the last position of this node's log every op at or below which is in the topic; null while none is. */
  appended: string | null;
  /** Positions above the watermark known to be in the topic, waiting for the run from it to be whole. */
  covered: number;
  /** An append failed: nothing more goes out until the recovery appends what the log holds above `appended`. */
  behind: boolean;
  /** What this hub has to say to the others beside its ops — scopes taken back, whose a node is, what a host refused — and the topic did not take yet: on disk, said again until it does. */
  words: number;
  /** This hub has no place in the topic, asked the others what they keep of the nodes, and has no answer yet (until 3 s after it read the topic up to its question): it may grant what another took back. Send it clients once it is false. */
  asking: boolean;
  /** A topic whose entry a rule refused three times (a hook that throws, a bug): nothing past it is taken until `stop()` and `start()`. */
  stuck: { topic: boolean; inbox: boolean };
  /** A topic whose entry the engine refused: tried again, backed off, until it lands (`ALX_ERR_SHARED_LOG_FAILED` `apply`, once per run). */
  retrying: { topic: boolean; inbox: boolean };
  /** A read-only hub keeps the vector as the log moved it. */
  shadow: boolean;
  /** Ops this hub appended; entries read from the topic and the inbox; ops applied from them; ops forwarded to the inbox; entries that did not read; holes passed (a number whose entry never came, told as `ALX_ERR_SHARED_LOG_FAILED` `hole`). */
  relayed: number;
  entries: number;
  applied: number;
  forwarded: number;
  malformed: number;
  holes: number;
  appendFailures: number;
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
