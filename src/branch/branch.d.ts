// The `@alexify/syncom/branch` subpath: a storage forked from another — a
// new identity standing at the parent's state or at a tag of it — merged
// back, or the parent into it, as ops. Platform-neutral; bundles no engine.

import type { Database, StorageOptions, Version, VersionVector } from '../../index.js';

/** What a caller may say of the attachments' bytes on their way. */
export interface CarryOptions {
  /** Stops it between two pages or amid a blob: the call rejects with the signal's reason. */
  signal?: AbortSignal | null;
  /** Told of each blob as it was brought: how many by now, its digest and its size. One that throws stops nothing. */
  onProgress?: ((event: { blobs: number; digest: string; size: number | null }) => void) | null;
}

export interface BranchOptions extends Omit<StorageOptions, 'path'>, CarryOptions {
  /** The branch's directory — a new one. */
  path: string;
  /** Fork at a tag of the parent, or at any version its log can still give exactly (`ALX_ERR_HISTORY_GONE` otherwise), instead of its present. */
  from?: { tag: string } | { at: Version } | null;
  /**
   * Whether the bytes of the attachments are copied with the records (the default). `false` leaves them — a draft over
   * a large store that reads no file: `branchInfo()` names what the branch is without, and a merge still hands over
   * what either side attached since.
   */
  attachments?: boolean;
}

export interface BranchInfo {
  /** The parent's node id. */
  parent: string;
  /** Where the fork stood: the position, the tag or the version it was taken at (`at` as given — a `Date` as its JSON). */
  forkedAt: { eventId: string; vector: VersionVector; ts: number; tag: string | null; at: Version | null };
  createdAt: number;
  /**
   * The attachments the branch was made without — `attachments: false`, or bytes the parent did not hold: how many, and
   * the digests of the first hundred.
   */
  missing: { count: number; sample: string[] };
}

export interface MergeResult {
  /** Ops applied, and the pages they went in. */
  ops: number;
  pages: number;
  /** The source's log no longer held what the other needed: its state was joined instead, and its vector adopted. */
  joined: boolean;
  /** The attachments' blobs brought along: those the other side lacked. */
  blobs: number;
  /** The digests what was handed over names whose bytes neither side holds. */
  missing: string[];
}

/**
 * A storage forked from `parent` at `path`: a new identity standing at the
 * parent's state (or at `from.tag`, or at `from.at`), the attachments' bytes
 * its records name copied with it, opened with the options given (`sync` gets `retention: { ops: 0 }` and `autoStart:
 * false`). Rejects with `ALX_ERR_BRANCH_EXISTS` when `path` holds any files — a
 * branch or another storage is never taken over — `ALX_ERR_TAG_NOT_FOUND` for a
 * `from.tag` the parent lacks, `ALX_ERR_HISTORY_GONE` for a `from.at` its log no
 * longer gives exactly.
 */
export function branch(parent: Database, options: BranchOptions): Promise<Database>;
/**
 * Hands `into` everything `source` has that it lacks — ops through `applyRemote`, or a join of state when the source
 * compacted past it — each page behind the bytes of the attachments it names. Stopped by `signal`, what landed stays, and
 * the same merge goes on from there; a fork that was stopped leaves nothing.
 */
export function merge(source: Database, options: { into: Database } & CarryOptions): Promise<MergeResult>;
/** What a storage opened on a branch's directory was forked from, or `null` for one that is no branch; `ALX_ERR_CORRUPT` for an unreadable `branch.json`. */
export function branchInfo(storage: Database): Promise<BranchInfo | null>;
/** Closes a branch and removes its files (the empty directories stay); a storage that is no branch is a `TypeError`, an unreadable `branch.json` `ALX_ERR_CORRUPT`. */
export function drop(storage: Database): Promise<void>;
