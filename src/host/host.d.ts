// The hosting side of the sync of ops as a plugin (@alexify/syncom/host): `createDatabase({ plugins: [sync, host] })`
// adds to the storage's `sync` what a node that is dialed needs — `unit()`, the router unit a wrpc server mounts, and
// what is done to the nodes greeted here from outside a call. A node that only dials registers `sync` alone; without
// this plugin these methods are `ALX_ERR_PLUGIN_MISSING`, and so is `createDatabase({ sync: { authorizeWrite } })`.

import type { Plugin, SchemaInfo, SyncOp, PeerRef, Principal, RecordData, AttachmentPublicQuery } from '../../index.js';

export type { Plugin, Principal, SchemaInfo };

/** What the plugin adds to a storage: the hosting side of `storage.sync`. */
export interface HostApi {
  readonly sync: Hosting;
}

/** The plugin, registered after `sync`. */
export declare const host: Plugin<HostApi>;

/** A peer with a live `changes` feed on this node. */
export interface HostedPeer {
  node: string;
  /** The scopes the feed serves; `null` for every scope, `['*', '@a']` for every one but `a`. */
  scopes: string[] | null;
  since: number;
  cursor: string | null;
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
  /**
   * A node leaves a connection that stays: `{ node }` → `{ left }`, whether it stood there. A connection holds one node
   * at a time — another is refused at hello, 409 `CONNECTION_TAKEN` — and this frees it.
   */
  bye: SyncProcedure;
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

/** What a node that hosts has of `storage.sync`, beside the dialing side. */
export interface Hosting {
  /** The host's rule on what a peer may write (`createDatabase({ sync: { authorizeWrite } })`), every unit's default and the writer's over the inbox; null for none. */
  readonly authorizeWrite: SyncUnitOptions['authorizeWrite'] | null;
  /** Every peer with a live `changes` feed here. */
  hosted(): HostedPeer[];
  /** Every peer greeted here with a live session, how many connections hold one — what a `revoke` reaches — and the ids of the users behind them, where the transport knows. */
  sessions(): Array<{ node: string; connections: number; principals?: string[]; undecided?: number }>;
  /**
   * Takes `scopes` back from the peer `node` on every unit of this manager — its live feeds end, it
   * is told at once (`syncom/revoke`), its grant is narrower from here on and its next hello says so (`revoked`).
   * `['*']` takes every scope, by whatever name it was granted: the global records alone are left. Of a grant of
   * everything the rest is left (`['*', '@a']`: every scope but `a`). All of that at the call. Resolves once it is on
   * the medium, so that a restart grants the scopes no more; rejects with `ALX_ERR_UNPERSISTED` where it is not (held
   * back for as long as this process lasts: say it again), and with `ALX_ERR_READ_ONLY` on a hub that cannot write.
   */
  revoke(node: string, scopes: string[]): Promise<void>;
  /**
   * Gives `scopes` back to the node `node` that `revoke()` took, every one it lacks for `['*']`: what its
   * user may have of them it is granted again. A node that is connected hears of it at once (`syncom/greet`) and fetches
   * their records anew; one that is away is granted them at its next hello. While `'*'` is held back a scope by its name
   * is not given back. Over a shared log every hub gives them back, but for a revocation of another hub this one has
   * not heard of yet: that one stands. Resolves to the scopes the node lacks no more, once that is on the medium;
   * rejects with `ALX_ERR_UNPERSISTED` where it is not or what was taken does not read — nothing was given back — and
   * with `ALX_ERR_READ_ONLY` on a hub that cannot write.
   */
  unrevoke(node: string, scopes: string[]): Promise<string[]>;
  /**
   * What users may have changed: the unit's `scopes` is asked again now for the sessions `where` picks
   * (every one without it), and nothing more goes by the answer before. Answers how many were asked. On this hub: the
   * servers of an application hear of a user by wrpc's `server.rpc.recheck({ subject })`.
   */
  reauthorize(where?: (session: { node: string; principal: Principal | null }) => boolean): number;
  /**
   * A node nobody's again (`unit({ nodes: 'bind' })`): the next user that greets as it has it. Resolves to
   * whether it was somebody's.
   */
  release(node: string): Promise<boolean>;
  /** The router unit a wrpc server (or anything shaped like one) mounts: `defineRouter({ syncom: storage.sync.unit() })`. */
  unit(options?: SyncUnitOptions): SyncUnit;
}
