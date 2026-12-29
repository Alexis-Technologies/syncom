// The `@alexify/syncom/engines` subpath: an engine served over a message port
// and used from the other side, and a database copied between engines.

import type { Engine, EngineCapabilities, Logger } from '../../index.js';

export type { Engine, EngineCapabilities } from '../../index.js';

/** What the two sides speak over: a `MessagePort` (worker_threads, a browser), or anything with the same two members. */
export interface EnginePort {
  postMessage(message: unknown): void;
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  addEventListener?(type: string, listener: (event: { data: unknown }) => void): void;
  removeEventListener?(type: string, listener: (event: { data: unknown }) => void): void;
  start?(): void;
  close?(): void;
}

export interface ServeEngineOptions {
  /** The paths this port may open and remove; without it a port opens any path and removes only what it opened. */
  allow?: string[];
  /**
   * What the served side says: of its own (`engines.serve.*`), and what the engine it serves says of its files
   * (`log.segment.unreadable`…) — a logger does not cross the port. `warn` and `error` to the console without one,
   * `false` or `null` for silence.
   */
  logger?: Logger | false | null;
}

/**
 * Answers the engine contract over `port` for `engine`; `close()` stops and closes every database opened through it.
 * The served side trusts the port as it trusts the process: every call names a store and a method of the contract,
 * every key, sid, tag and path is checked before a store sees it, and `remove(path)` takes what the port opened.
 */
export function serveEngine(engine: Engine, port: EnginePort, options?: ServeEngineOptions): { close(): Promise<void> };

export interface RemoteEngineOptions {
  name: string;
  /** What the served engine says it can do; a capability left out is its default (`localId` false among them). */
  capabilities: Partial<EngineCapabilities>;
  /** A call waiting longer than this many ms fails as `ALX_ERR_ENGINE_UNREACHABLE` (`reason: 'timeout'`): 30 000 by default, 0 waits for good. */
  timeout?: number;
}

/** The calls over a port: in flight now, the oldest of them in ms, made and failed since the start, and whether the port is gone. */
export interface RemoteEngineStats {
  inflight: number;
  oldestMs: number;
  calls: number;
  failures: number;
  closed: boolean;
}

export type RemoteEngine = Engine & { close(): Promise<void>; stats(): RemoteEngineStats };

/**
 * The engine served over `port`, as `name` and `capabilities` say it is (what the other side was given). A port that
 * closes or a worker that exits fails every call waiting and every call after as `ALX_ERR_ENGINE_UNREACHABLE`.
 */
export function remoteEngine(port: EnginePort, options: RemoteEngineOptions): RemoteEngine;

/** The engine served over `port`, asked what it is first. */
export function connectEngine(port: EnginePort, options?: { timeout?: number }): Promise<RemoteEngine>;

export interface CopyEngineOptions {
  /** The database's path on both engines. */
  path: string;
  /** Records, or log entries, per write set; 500 by default. */
  batch?: number;
  /** Where the copy lands on the target engine; `path` by default. */
  targetPath?: string;
  /**
   * `'verify'` (the default): every blob is hashed as it is copied and kept only where its bytes are its digest's
   * (`ALX_ERR_BLOB_MISMATCH`, `reason: 'digest'`, otherwise — the copy fails and is taken away). `'carry'`: the bytes
   * are copied as they are, counted alone — for an engine whose blobs are sealed below it (one copied from under its
   * `atRest()` wrapper holds ciphertext under a plain blob's digest).
   */
  blobs?: 'verify' | 'carry';
  /**
   * What the copy says, and what the two media say of their files: a segment of the source's log that does not read is
   * not in the copy. `warn` and `error` to the console without one, `false` or `null` for silence.
   */
  logger?: Logger | false | null;
}

/** What `copyEngine` copied. */
export interface CopyEngineResult {
  records: number;
  pieces: number;
  copies: number;
  kv: number;
  entries: number;
  blobs: number;
  /**
   * Whether the source's log held entries that did not read (a damaged segment, a torn row): they are not in the copy,
   * whose `history()` says its past is not whole. Look at it before the source is dropped.
   */
  lost: boolean;
}

/**
 * The database at `path` copied from one engine to another — records with their pieces, a tag's copies, every kv text,
 * the op log with its index — so the node opens on the new engine as itself; both databases closed and held for the
 * copy, the target empty (`ALX_ERR_TARGET_NOT_EMPTY` otherwise). The identity lands last, and a copy that fails takes what it
 * wrote away again (a lease lost on the way is `ALX_ERR_LEASE_LOST`).
 */
export function copyEngine(from: Engine, to: Engine, options: CopyEngineOptions): Promise<CopyEngineResult>;
