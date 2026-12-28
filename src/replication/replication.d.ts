// What takes another node's state, as a plugin (@alexify/syncom/replication): `applyRemote()`, `mergeSnapshot()` and
// `adoptVector()` on the storage, and `outbound()`, what a push picks of a log. The sync plugin brings the same, so a
// database that syncs registers `sync` alone; this one is for a branch merged back, a dump merged in, a transport of
// the application's own. Without either those methods are `ALX_ERR_PLUGIN_MISSING`.

import type {
  Plugin,
  ApplyRemoteResult,
  OpLog,
  PeerRef,
  RecordData,
  SnapshotRecord,
  StreamProof,
  SyncOp,
  VersionVector,
} from '../../index.js';

export type { Plugin, ApplyRemoteResult, SnapshotRecord, StreamProof, SyncOp, VersionVector };

/** What the plugin adds to a storage. */
export interface ReplicationMethods {
  /**
   * Applies ops received from a peer, each origin's in seq order, and logs them so that they are relayed.
   * `adoptFrom`: the node id whose own `advance` ops may move this node's
   * vector — the host a subscription is read from. Absent, an `advance` is
   * logged and relayed but grants nothing. `bound`: the scopes of the peer
   * that pushed the page — an op writing a record outside them is refused
   * (`outOfScope`); a host's `push` passes the peer's grant.
   */
  applyRemote(
    ops: readonly SyncOp[],
    options?: {
      via?: PeerRef | null;
      scopes?: readonly string[] | null;
      peer?: PeerRef | null;
      adoptFrom?: string | null;
      bound?: readonly string[] | null;
      /** The peer's node and the only `actor` an op of its may name, on a host that knows its users. */
      author?: { origin: string; actor: string | null };
      /** A host's rule on what the peer may write (see `SyncUnitOptions.authorizeWrite`). */
      authorize?: (context: {
        op: SyncOp;
        peer: PeerRef | null;
        current: RecordData | null;
        after: RecordData | null;
      }) => boolean | Promise<boolean>;
    },
  ): Promise<ApplyRemoteResult>;
  /** Records what a joined snapshot covers: the `advance` ops logged, one a scope, and the streams that moved; `null` where none did. */
  adoptVector(
    vector: VersionVector,
    options?: { via?: PeerRef | null; from?: string; proofs?: StreamProof[] | null },
  ): Promise<{ ops: SyncOp[]; vector: VersionVector } | null>;
  /** Joins the records of another database's `snapshot()`, a page a turn: each a `merge` op of this node's own. */
  mergeSnapshot(records: readonly SnapshotRecord[], options?: { via?: PeerRef | null; from?: string }): Promise<void>;
}

/** The plugin: the paths another node's state comes by. */
export declare const replication: Plugin<ReplicationMethods>;

export interface OutboundOptions {
  /** The receiver's node id: its own ops, and the merges made from its snapshot, are left out. */
  exclude: string;
  /** What the receiver holds. */
  vector: VersionVector;
  /** The scopes to select in; `null` (default) is every scope. */
  scopes?: string[] | null;
  /** The sender's node id: `first` reports its own streams… */
  own: string;
  /** …or every origin's (a branch merge). */
  allStreams?: boolean;
}

/**
 * What `log` has that a receiver lacks, by its version vector — the
 * selection a push and a branch merge make — and `first`, the first seq the
 * log retains per stream (`origin` / `origin@scope`): a receiver behind one
 * cannot be caught up from here. With `applyRemote()` on the other side,
 * the updates API of a transport of the application's own, no `sync` plugin
 * needed.
 */
export declare function outbound(
  log: OpLog,
  options: OutboundOptions,
): { ops: SyncOp[]; first: Record<string, number> };
